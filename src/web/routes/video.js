/**
 * Video frame extraction API (ffmpeg based).
 *
 * Used by the FE Frame Extractor when the browser cannot decode a video itself
 * (10-bit H.264, HEVC on Chrome/Linux, ProRes, ...).
 *
 * Flow:
 *   1. Upload the file with the chunked upload API (/api/upload/*).
 *   2. POST /api/video/open            -> move upload into a session dir + ffprobe
 *   3. POST /api/video/:id/overview    -> job: keyframe-only low-res video of the whole file
 *   4. POST /api/video/:id/proxy       -> job: low-res H.264 8-bit proxy of one segment
 *      GET  /api/video/:id/jobs/:jobId -> job status / progress
 *      GET  /api/video/:id/jobs/:jobId/file -> resulting mp4 (supports Range)
 *   5. GET  /api/video/:id/frame?t=&format= -> exact frame from the ORIGINAL file
 *   6. DELETE /api/video/:id           -> remove the session
 *
 * All times are seconds relative to the start of the file, exactly like
 * ffmpeg's input -ss and the browser's currentTime.
 */

const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { log } = require('../../logger');

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, '../../..', 'uploads');
const TEMP_DIR = path.join(UPLOAD_DIR, 'temp');
const VIDEO_DIR = path.join(UPLOAD_DIR, 'video');

const SESSION_TTL_MS = (Number(process.env.VIDEO_TTL_HOURS) || 6) * 60 * 60 * 1000;
const MAX_SEGMENT_SECONDS = 120;
const PROXY_HEIGHTS = [360, 480, 720];
const MAX_JOBS = 2; // concurrent heavy transcodes
const MAX_FRAME_PROCS = 4; // concurrent frame extractions
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);

fsp.mkdir(VIDEO_DIR, { recursive: true }).catch(() => {});

// ---------- helpers ----------

const ID_RE = /^[a-f0-9]{32}$/;
const SAFE_NAME_RE = /^[a-zA-Z0-9_\-.\s]+$/;

function sessionDir(id) {
  const dir = path.resolve(VIDEO_DIR, id);
  if (!dir.startsWith(path.resolve(VIDEO_DIR) + path.sep)) throw httpError(403, 'Access denied');
  return dir;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function validId(req) {
  const { id } = req.params;
  if (!ID_RE.test(id)) throw httpError(400, 'Invalid video id');
  return id;
}

async function loadSession(id) {
  const dir = sessionDir(id);
  let meta;
  try {
    meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf-8'));
  } catch {
    throw httpError(404, 'Video session not found or expired');
  }
  // Touch so the sweeper keeps active sessions
  const now = new Date();
  fsp.utimes(dir, now, now).catch(() => {});
  return { dir, meta, source: path.join(dir, meta.sourceName) };
}

function run(cmd, args, { onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    proc.stdout.on('data', (d) => (onStdout ? onStdout(d) : out.push(d)));
    proc.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-20000);
    });
    if (signal) {
      if (signal.aborted) proc.kill('SIGKILL');
      signal.addEventListener('abort', () => proc.kill('SIGKILL'), { once: true });
    }
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with ${code}`));
    });
  });
}

function parseRate(r) {
  if (!r || r === '0/0') return 0;
  const [n, d] = r.split('/').map(Number);
  return d ? n / d : n;
}

async function probe(file) {
  const buf = await run('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries',
    'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,bits_per_raw_sample,color_transfer,color_primaries,color_space:stream_side_data=rotation:stream_tags=rotate:format=duration,start_time',
    '-of', 'json',
    file,
  ]);
  const info = JSON.parse(buf.toString());
  const s = info.streams?.[0];
  if (!s) throw httpError(400, 'No video stream found');

  let rotation = 0;
  const sd = (s.side_data_list || []).find((x) => x.rotation !== undefined);
  if (sd) rotation = Number(sd.rotation) || 0;
  else if (s.tags?.rotate) rotation = Number(s.tags.rotate) || 0;
  const swap = Math.abs(rotation) % 180 === 90;

  const pixDepth = Number(s.bits_per_raw_sample) || (/(10|12|16)(le|be)/.exec(s.pix_fmt || '')?.[1] ?? 8);

  return {
    codec: s.codec_name,
    profile: s.profile || null,
    pixFmt: s.pix_fmt,
    bitDepth: Number(pixDepth) || 8,
    width: swap ? s.height : s.width,
    height: swap ? s.width : s.height,
    rotation,
    fps: parseRate(s.avg_frame_rate) || parseRate(s.r_frame_rate) || 30,
    duration: Number(info.format?.duration) || 0,
    startTime: Number(info.format?.start_time) || 0,
    colorTransfer: s.color_transfer || null,
    hdr: HDR_TRANSFERS.has(s.color_transfer),
  };
}

/**
 * Exact (file-relative) timestamp of the first frame at or after `t`.
 * Reads packet timestamps only (no decoding), so it is fast even for 4K HEVC.
 * Starting the proxy exactly on a frame keeps proxy time + start == original time.
 */
async function firstFrameAtOrAfter(file, meta, t) {
  try {
    const abs = t + (meta.startTime || 0);
    const buf = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-read_intervals', `${Math.max(0, abs - 1).toFixed(6)}%+3`,
      '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file,
    ]);
    const times = buf.toString().split('\n').map(Number).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    const hit = times.find((x) => x >= abs - 1e-6);
    return hit === undefined ? t : Math.max(0, hit - (meta.startTime || 0));
  } catch {
    return t;
  }
}

// HDR (PQ / HLG) -> SDR bt709 tone mapping so captures don't look washed out
const TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

function filterChain(meta, parts, { tonemap = true } = {}) {
  const chain = [];
  if (meta.hdr && tonemap) chain.push(TONEMAP);
  chain.push(...parts);
  return chain.join(',');
}

// Simple counting semaphore
function semaphore(max) {
  let active = 0;
  const queue = [];
  const release = () => {
    active--;
    const next = queue.shift();
    if (next) next();
  };
  return async () => {
    if (active >= max) await new Promise((r) => queue.push(r));
    active++;
    return release;
  };
}
const acquireJob = semaphore(MAX_JOBS);
const acquireFrame = semaphore(MAX_FRAME_PROCS);

// ---------- jobs ----------

const jobs = new Map(); // jobId -> job

function createJob(id, kind, outFile, buildArgs, duration) {
  const jobId = crypto.randomBytes(8).toString('hex');
  const job = { jobId, id, kind, status: 'queued', progress: 0, error: null, outFile, controller: new AbortController() };
  jobs.set(jobId, job);

  (async () => {
    const release = await acquireJob();
    if (job.controller.signal.aborted) return release();
    job.status = 'running';
    const exec = (args) =>
      run('ffmpeg', args, {
        signal: job.controller.signal,
        onStdout: (d) => {
          const m = /out_time_us=(\d+)/g;
          let x;
          let last = null;
          while ((x = m.exec(d.toString()))) last = Number(x[1]);
          if (last !== null && duration > 0) job.progress = Math.min(99, Math.round((last / 1e6 / duration) * 100));
        },
      });
    try {
      try {
        await exec(buildArgs({ tonemap: true }));
      } catch (err) {
        if (job.controller.signal.aborted) throw err;
        // Tone mapping needs colour metadata; retry without it if it fails
        log('warn', 'Video job failed, retrying without tonemap', { jobId, error: err.message });
        await exec(buildArgs({ tonemap: false }));
      }
      job.status = 'done';
      job.progress = 100;
      log('info', 'Video job done', { jobId, id, kind });
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
      log('error', 'Video job failed', { jobId, id, kind, error: err.message });
    } finally {
      release();
    }
  })();

  return job;
}

function publicJob(job) {
  return { jobId: job.jobId, kind: job.kind, status: job.status, progress: job.progress, error: job.error, start: job.start ?? 0 };
}

// ---------- routes ----------

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// POST /api/video/open { uploadId, filename }
router.post('/open', wrap(async (req, res) => {
  const { uploadId, filename } = req.body || {};
  if (!ID_RE.test(uploadId || '')) throw httpError(400, 'Invalid uploadId');
  if (!filename || !SAFE_NAME_RE.test(filename) || filename.includes('..')) throw httpError(400, 'Invalid filename');

  const uploaded = path.join(TEMP_DIR, `${uploadId}_${path.basename(filename)}`);
  const dir = sessionDir(uploadId);
  const sourceName = `source${path.extname(filename).toLowerCase()}`;
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.rename(uploaded, path.join(dir, sourceName));
  } catch {
    throw httpError(404, 'Uploaded file not found');
  }

  let info;
  try {
    info = await probe(path.join(dir, sourceName));
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw httpError(400, `Cannot read video: ${err.message}`);
  }

  const meta = { id: uploadId, filename, sourceName, ...info, createdAt: new Date().toISOString() };
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  log('info', 'Video opened', { id: uploadId, codec: info.codec, pixFmt: info.pixFmt, size: `${info.width}x${info.height}` });
  res.json(meta);
}));

// POST /api/video/:id/overview  — keyframes only, 240p: fast to make, lets the user pick a segment
router.post('/:id/overview', wrap(async (req, res) => {
  const id = validId(req);
  const { dir, meta, source } = await loadSession(id);
  const out = path.join(dir, 'overview.mp4');
  const job = createJob(id, 'overview', out, ({ tonemap }) => [
    '-hide_banner', '-loglevel', 'error', '-y', '-nostats', '-progress', 'pipe:1',
    '-skip_frame', 'nokey', '-i', source,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filterChain(meta, ['scale=-2:240:flags=bilinear', 'format=yuv420p'], { tonemap }),
    '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '1',
    '-movflags', '+faststart', out,
  ], meta.duration);
  res.json(publicJob(job));
}));

// POST /api/video/:id/proxy { start, end, height }
router.post('/:id/proxy', wrap(async (req, res) => {
  const id = validId(req);
  const { dir, meta, source } = await loadSession(id);
  const start = Number(req.body?.start);
  const end = Number(req.body?.end);
  const height = PROXY_HEIGHTS.includes(Number(req.body?.height)) ? Number(req.body.height) : 480;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw httpError(400, 'Invalid segment');
  if (end - start > MAX_SEGMENT_SECONDS + 0.01) throw httpError(400, `Segment too long (max ${MAX_SEGMENT_SECONDS}s)`);

  // Keep frames 1:1 with the original (passthrough) so proxy time + start = original time
  const h = Math.min(height, meta.height - (meta.height % 2));
  const exactStart = await firstFrameAtOrAfter(source, meta, start);
  // Seek a hair before the frame so floating point rounding can't skip it
  const seekAt = Math.max(0, exactStart - 0.0005);
  const out = path.join(dir, `proxy-${crypto.randomBytes(6).toString('hex')}.mp4`);
  const job = createJob(id, 'proxy', out, ({ tonemap }) => [
    '-hide_banner', '-loglevel', 'error', '-y', '-nostats', '-progress', 'pipe:1',
    '-ss', seekAt.toFixed(6), '-i', source, '-t', (end - seekAt).toFixed(6),
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filterChain(meta, [`scale=-2:${h}:flags=bicubic`, 'format=yuv420p'], { tonemap }),
    '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', '15', '-bf', '0',
    '-movflags', '+faststart', out,
  ], end - seekAt);
  job.start = seekAt;
  res.json(publicJob(job));
}));

// GET /api/video/:id/jobs/:jobId
router.get('/:id/jobs/:jobId', wrap(async (req, res) => {
  const id = validId(req);
  const job = jobs.get(req.params.jobId);
  if (!job || job.id !== id) throw httpError(404, 'Job not found');
  res.json(publicJob(job));
}));

// GET /api/video/:id/jobs/:jobId/file
router.get('/:id/jobs/:jobId/file', wrap(async (req, res) => {
  const id = validId(req);
  const job = jobs.get(req.params.jobId);
  if (!job || job.id !== id || job.status !== 'done') throw httpError(404, 'File not ready');
  await loadSession(id);
  res.sendFile(job.outFile, { headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'private, max-age=3600' } });
}));

// GET /api/video/:id/frame?t=12.345&format=png|png16|jpeg|preview
router.get('/:id/frame', wrap(async (req, res) => {
  const id = validId(req);
  const { meta, source } = await loadSession(id);
  const t = Number(req.query.t);
  if (!Number.isFinite(t) || t < 0) throw httpError(400, 'Invalid time');
  const format = ['png', 'png16', 'jpeg', 'preview'].includes(req.query.format) ? req.query.format : 'png';

  const outArgs = {
    png: ['-pix_fmt', 'rgb24', '-c:v', 'png', '-f', 'image2pipe'],
    png16: ['-pix_fmt', 'rgb48be', '-c:v', 'png', '-f', 'image2pipe'],
    jpeg: ['-pix_fmt', 'yuvj444p', '-c:v', 'mjpeg', '-q:v', '1', '-f', 'image2pipe'],
    preview: ['-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe'],
  }[format];
  const mime = format.startsWith('png') ? 'image/png' : 'image/jpeg';

  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  // Accurate input seek: ffmpeg returns the first frame with pts >= t
  const args = (tonemap) => [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', t.toFixed(6), '-i', source,
    '-map', '0:v:0', '-frames:v', '1',
    ...(meta.hdr && tonemap ? ['-vf', TONEMAP] : []),
    ...outArgs, '-',
  ];

  const release = await acquireFrame();
  let buf;
  try {
    try {
      buf = await run('ffmpeg', args(true), { signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted || !meta.hdr) throw err;
      buf = await run('ffmpeg', args(false), { signal: controller.signal });
    }
  } finally {
    release();
  }
  if (controller.signal.aborted) return;
  if (!buf.length) throw httpError(404, 'No frame at this time');
  res.set({ 'Content-Type': mime, 'Cache-Control': 'private, max-age=3600' });
  res.send(buf);
}));

// DELETE /api/video/:id
router.delete('/:id', wrap(async (req, res) => {
  const id = validId(req);
  for (const job of jobs.values()) {
    if (job.id === id) {
      job.controller.abort();
      jobs.delete(job.jobId);
    }
  }
  await fsp.rm(sessionDir(id), { recursive: true, force: true });
  log('info', 'Video session deleted', { id });
  res.json({ message: 'Deleted' });
}));

// ---------- sweeper ----------

async function sweep() {
  try {
    const entries = await fsp.readdir(VIDEO_DIR, { withFileTypes: true });
    const now = Date.now();
    for (const e of entries) {
      if (!e.isDirectory() || !ID_RE.test(e.name)) continue;
      const dir = path.join(VIDEO_DIR, e.name);
      const st = await fsp.stat(dir);
      if (now - st.mtimeMs > SESSION_TTL_MS) {
        for (const job of jobs.values()) if (job.id === e.name) { job.controller.abort(); jobs.delete(job.jobId); }
        await fsp.rm(dir, { recursive: true, force: true });
        log('info', 'Expired video session removed', { id: e.name });
      }
    }
    // Forget finished jobs older than the TTL
    for (const [jobId, job] of jobs) {
      if (!fs.existsSync(sessionDir(job.id))) jobs.delete(jobId);
    }
  } catch (err) {
    log('error', 'Video sweep failed', { error: err.message });
  }
}
setInterval(sweep, 30 * 60 * 1000).unref();
sweep();

module.exports = router;
