// directDownloadManager.js - "Direct to user" download pipeline.
//
// Mirrors the Drive-based downloadManager, but instead of uploading the finished
// files to Google Drive it keeps them on the node so the requesting app can
// download them over HTTP (see /api/direct/file/:jobId/* in torrent-node.js).
//
// This module is deliberately separate from downloadManager.js: the Drive
// pipeline is production-critical for the web apps and must not be touched.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import WebTorrent from 'webtorrent';
import { buildMagnet, enrichMagnet, infoHashOf } from './util.js';
import { ensureYtDlp, runProcess, resolveFfmpegDir, getCookiesFile } from './youtubeDownloader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIRECT_DIR = path.resolve(process.env.DIRECT_DOWNLOADS_DIR || path.join(__dirname, 'direct-downloads'));
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.DIRECT_MAX_CONCURRENT || '2', 10) || 2);
const ORPHAN_MAX_AGE_MS = (parseInt(process.env.DIRECT_MAX_AGE_MINUTES || '180', 10) || 180) * 60 * 1000;
const STALL_MS = 45 * 60 * 1000;

fs.mkdirSync(DIRECT_DIR, { recursive: true });

const jobs = new Map();
const claimed = new Map();
const queue = [];
const active = new Map();

let client = null;
function getClient() {
  if (client) return client;
  const enableDht = process.env.ENABLE_DHT === 'true';
  client = new WebTorrent({ dht: enableDht, tracker: true, lsd: false, maxConns: 80 });
  client.on('error', (err) => console.warn('[DirectDownloader] client error:', err?.message || err));
  return client;
}

function maybeDestroyClient() {
  if (queue.length === 0 && active.size === 0 && client) {
    try { client.destroy(); } catch (_) {}
    client = null;
  }
}

function update(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
}

/** Never leak the job directory or the cookies we were handed by the client. */
function serialize(job) {
  const { dir, torrent, cookiesFile, ...rest } = job;
  return {
    ...rest,
    files: (job.files || []).map((f) => ({ ...f })),
  };
}

export function getJobs(userId = null) {
  pump();
  const all = Array.from(jobs.values());
  const filtered = userId ? all.filter((j) => j.userId === userId) : all;
  return filtered.map((job) => {
    const index = queue.findIndex((q) => q.id === job.id);
    return {
      ...serialize(job),
      queuePosition: job.status === 'queued' && index >= 0 ? index + 1 : null,
    };
  }).sort((a, b) => b.createdAt - a.createdAt);
}

export function getJob(id) {
  pump();
  const job = jobs.get(id);
  return job ? serialize(job) : null;
}

/** Resolve a served file path back to an absolute path inside the job dir. */
export function resolveJobFile(id, relativePath) {
  const job = jobs.get(id);
  if (!job || !relativePath) return null;
  const jobRoot = path.resolve(job.dir);
  const full = path.resolve(jobRoot, String(relativePath).replace(/\\/g, '/'));
  if (!full.startsWith(jobRoot + path.sep)) return null;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return full;
}

function removeJobDir(job) {
  try {
    if (job.dir && fs.existsSync(job.dir)) fs.rmSync(job.dir, { recursive: true, force: true });
  } catch (_) {}
}

function releaseClaim(job) {
  const hash = job.infoHash || infoHashOf(job.source);
  if (hash && claimed.get(hash) === job.id) claimed.delete(hash);
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (['completed', 'error', 'cancelled'].includes(job.status)) return false;

  job.cancelled = true;
  update(job, { status: 'cancelled', stage: 'cancelled', error: 'Cancelled' });

  const qi = queue.findIndex((q) => q.id === id);
  if (qi >= 0) queue.splice(qi, 1);

  const entry = active.get(id);
  if (entry) {
    if (entry.torrent) {
      try { entry.torrent.destroy({ destroyStore: false }); } catch (_) {}
    }
    if (entry.stallTimer) clearTimeout(entry.stallTimer);
    if (entry.abort) {
      try { entry.abort(); } catch (_) {}
    }
    active.delete(id);
  }

  removeJobDir(job);
  releaseClaim(job);
  pump();
  return true;
}

/** Called by the client once every file has been fetched successfully. */
export function acknowledgeJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  removeJobDir(job);
  if (job.status === 'completed') {
    update(job, { delivered: true });
  }
  return true;
}

export function deleteJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  const wasActive = active.has(id);
  if (wasActive) cancelJob(id);
  removeJobDir(job);
  releaseClaim(job);
  jobs.delete(id);
  return true;
}

export function clearHistory(userId = null) {
  let cleared = 0;
  for (const [id, job] of jobs.entries()) {
    if (!['completed', 'error', 'cancelled'].includes(job.status)) continue;
    if (userId && job.userId !== userId) continue;
    removeJobDir(job);
    jobs.delete(id);
    cleared += 1;
  }
  return cleared;
}

export function nodeStatus() {
  return {
    directDownloads: {
      queued: queue.length,
      active: active.size,
      cacheDir: DIRECT_DIR,
    },
  };
}

// -------------------------------------------------------------
// Queueing
// -------------------------------------------------------------

export function addDirectJob(options = {}) {
  const kind = String(options.kind || 'audiobook').toLowerCase();
  if (!['audiobook', 'music', 'youtube', 'bandcamp'].includes(kind)) {
    throw new Error(`Unsupported download kind: ${kind}`);
  }

  const id = options.id || `dr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const isTorrent = kind === 'audiobook' || kind === 'music';
  let infoHash = options.infoHash || infoHashOf(options.magnet) || infoHashOf(options.source) || null;

  let source = null;
  let entries = [];
  if (isTorrent) {
    source = options.magnet || options.source || buildMagnet(infoHash, options.title || 'Audiobook');
    if (!source) throw new Error('A magnet URI or info hash is required');
    if (!infoHash) infoHash = infoHashOf(source);
    source = enrichMagnet(source, options.title || '');
  } else {
    entries = Array.isArray(options.entries) ? options.entries.filter((e) => e && (e.videoId || e.url || e.sourceUrl)) : [];
    if (!entries.length) {
      const url = options.sourceUrl || (options.videoId ? `https://www.youtube.com/watch?v=${options.videoId}` : null);
      if (!url) throw new Error('A source URL or videoId is required');
      entries = [{ videoId: options.videoId || null, url, title: options.title || '', trackNumber: options.trackNumber || 1 }];
    }
  }

  if (infoHash && claimed.has(infoHash)) {
    const existing = jobs.get(claimed.get(infoHash));
    if (existing && !['completed', 'error', 'cancelled'].includes(existing.status)) {
      throw new Error(`This release is already queued or downloading (job ${existing.id})`);
    }
    claimed.delete(infoHash);
  }

  const dir = path.join(DIRECT_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  // The desktop app sends its own Netscape cookie jar so purchased/private
  // Bandcamp releases and age-gated YouTube tracks work on the VPS as well.
  let cookiesFile = null;
  const cookieContent = typeof options.cookiesContent === 'string' ? options.cookiesContent.trim() : '';
  if (cookieContent.length > 50) {
    cookiesFile = path.join(dir, 'cookies.txt');
    fs.writeFileSync(cookiesFile, cookieContent + '\n', 'utf8');
  } else {
    cookiesFile = getCookiesFile();
  }

  const job = {
    id,
    userId: options.userId || 'default',
    kind,
    source,
    infoHash,
    title: options.title || (kind === 'music' ? 'Music Release' : kind === 'audiobook' ? 'Audiobook' : 'Audio'),
    artist: options.artist || options.author || '',
    album: options.album || '',
    author: options.author || options.artist || '',
    coverUrl: options.coverUrl || null,
    format: options.format === 'm4a' ? 'm4a' : 'mp3',
    quality: String(options.quality || '320'),
    tagArtist: options.tagArtist || null,
    tagAlbum: options.tagAlbum || null,
    entries,
    dir,
    cookiesFile,
    status: 'queued',
    stage: 'queued',
    percent: 0,
    downloadSpeed: 0,
    numPeers: 0,
    message: 'Queued',
    files: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    cancelled: false,
    delivered: false,
    torrent: null,
  };

  jobs.set(id, job);
  if (infoHash) claimed.set(infoHash, id);
  queue.push(job);
  pump();
  return job;
}

// -------------------------------------------------------------
// Processing
// -------------------------------------------------------------

function pump() {
  while (active.size < MAX_CONCURRENT && queue.length > 0) {
    const job = queue.shift();
    if (!job || job.cancelled || !jobs.has(job.id)) continue;
    active.set(job.id, {});
    update(job, { status: 'active', stage: 'starting', message: 'Starting download...' });
    processJob(job)
      .catch((err) => {
        if (job.cancelled) return;
        console.warn(`[DirectDownloader] ${job.id} failed:`, err.message);
        update(job, {
          status: 'error',
          stage: 'error',
          error: err.message || 'Download failed',
          message: 'Failed',
        });
        removeJobDir(job);
      })
      .finally(() => {
        const entry = active.get(job.id);
        if (entry) {
          if (entry.stallTimer) clearTimeout(entry.stallTimer);
        }
        active.delete(job.id);
        releaseClaim(job);
        maybeDestroyClient();
        pump();
      });
  }
}

function collectFiles(job) {
  const out = [];
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.name === 'cookies.txt') continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        out.push({
          name: entry.name,
          path: path.relative(job.dir, full).replace(/\\/g, '/'),
          size: fs.statSync(full).size,
        });
      }
    }
  };
  walk(job.dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function finishJob(job) {
  const files = collectFiles(job);
  const audio = files.filter((f) => /\.(mp3|m4a|m4b|aac|ogg|opus|flac|wma)$/i.test(f.name));
  if (!audio.length) throw new Error('Download finished but no audio files were found');
  update(job, {
    status: 'completed',
    stage: 'completed',
    percent: 100,
    downloadSpeed: 0,
    message: `Ready to download (${files.length} file${files.length === 1 ? '' : 's'})`,
    files,
  });
}

function processTorrentJob(job, entry) {
  return new Promise((resolve, reject) => {
    const wt = getClient();
    const torrent = wt.add(job.source, {
      path: job.dir,
      announce: undefined, // enrichMagnet already added reliable trackers
    });
    job.torrent = torrent;
    entry.torrent = torrent;

    let settled = false;
    const settle = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
      if (err) {
        try { torrent.destroy({ destroyStore: false }); } catch (_) {}
        reject(err);
      } else {
        resolve();
      }
    };
    const stall = () => {
      if (job.cancelled || settled) return;
      try { torrent.destroy({ destroyStore: false }); } catch (_) {}
      settle(new Error('No download progress after 45 minutes'));
    };
    const armStall = () => {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = setTimeout(stall, STALL_MS);
      if (typeof entry.stallTimer.unref === 'function') entry.stallTimer.unref();
    };
    armStall();

    torrent.on('download', () => {
      if (job.cancelled) return;
      armStall();
      update(job, {
        percent: Math.min(90, Math.round((torrent.progress || 0) * 90)),
        downloadSpeed: torrent.downloadSpeed || 0,
        numPeers: torrent.numPeers || 0,
        message: `Downloading torrent (${torrent.numPeers || 0} peers)`,
      });
    });

    torrent.on('metadata', () => {
      const hasAudio = (torrent.files || []).some((f) => /\.(mp3|m4a|m4b|aac|ogg|opus|flac|wma)$/i.test(f.name || ''));
      if (!hasAudio) settle(new Error('Torrent contains no playable audio files'));
    });

    torrent.on('done', () => settle());
    torrent.on('error', (err) => {
      const msg = err?.message || String(err);
      if (/duplicate/i.test(msg)) return;
      settle(new Error(msg));
    });
  });
}

function buildYtDlpArgs(job, trackDir, url, cookiesFile) {
  const isDirectCopy = job.format === 'm4a';
  const qualityArg = isDirectCopy
    ? '0'
    : (job.quality === '128' ? '128k' : job.quality === '192' ? '192k' : '0');
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--retries', '3',
    '-f', isDirectCopy ? 'ba[ext=m4a]/ba' : 'ba/b',
    '-x',
    '--audio-format', job.format,
    '--audio-quality', qualityArg,
    '-o', path.join(trackDir, '%(title)s.%(ext)s'),
  ];
  const ffmpegDir = resolveFfmpegDir();
  if (ffmpegDir) args.push('--ffmpeg-location', ffmpegDir);
  if (cookiesFile && fs.existsSync(cookiesFile)) args.push('--cookies', cookiesFile);
  args.push(url);
  return args;
}

async function processAudioUrlJob(job, entry) {
  const bin = await ensureYtDlp();
  const trackDir = path.join(job.dir, String(job.entries.indexOf(entry) + 1).padStart(2, '0'));
  fs.mkdirSync(trackDir, { recursive: true });

  const url = entry.url || entry.sourceUrl
    || (entry.videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}` : null);
  if (!url) throw new Error('No URL for this track');

  // Datacenter IPs are frequently challenged on one YouTube hostname but not
  // the other, so mirror the Drive pipeline's www/music fallback.
  const urls = [url];
  if (/youtube\.com/i.test(url)) {
    urls.push(url.includes('music.youtube.com')
      ? url.replace('music.youtube.com', 'www.youtube.com')
      : url.replace('www.youtube.com', 'music.youtube.com'));
  }
  let lastErr = null;
  for (const target of urls) {
    try {
      await runProcess(bin, buildYtDlpArgs(job, trackDir, target, job.cookiesFile), {
        cwd: trackDir,
        timeoutMs: 600000,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      console.warn(`[DirectDownloader] yt-dlp attempt failed for ${target}:`, err.message);
    }
  }
  if (lastErr) throw lastErr;

  const found = fs.readdirSync(trackDir).find((f) => /\.(mp3|m4a|aac|ogg|opus|flac)$/i.test(f));
  if (!found) throw new Error(`No audio file was produced for "${entry.title || url}"`);
}

async function processJob(job) {
  const entry = active.get(job.id) || {};
  if (job.cancelled) return;

  if (job.kind === 'audiobook' || job.kind === 'music') {
    update(job, { stage: 'downloading', message: 'Connecting to torrent swarm...' });
    await processTorrentJob(job, entry);
  } else {
    update(job, { stage: 'downloading', message: 'Downloading audio...', percent: 5 });
    const total = job.entries.length;
    for (let i = 0; i < total; i += 1) {
      if (job.cancelled) return;
      update(job, {
        stage: `downloading ${i + 1} of ${total}`,
        message: `Downloading "${job.entries[i].title || `Track ${i + 1}`}"...`,
        percent: Math.round(5 + (80 * i) / total),
      });
      await processAudioUrlJob(job, job.entries[i]);
    }
  }

  if (job.cancelled) return;
  update(job, { stage: 'finalizing', percent: 95, message: 'Preparing files...' });
  finishJob(job);
}

// Drop completed/error job directories after a while so a client that never
// acknowledges its download cannot leave files on the VPS forever.
setInterval(() => {
  const cutoff = Date.now() - ORPHAN_MAX_AGE_MS;
  for (const job of jobs.values()) {
    if (!['completed', 'error', 'cancelled'].includes(job.status)) continue;
    if (job.updatedAt > cutoff) continue;
    removeJobDir(job);
  }
}, 10 * 60 * 1000).unref();
