// =============================================================================
// JELLYFIN LIVE TV CHANNELS ENGINE (M3U TUNER + XMLTV EPG + MPEG-TS STREAMER)
// Ported from JellyChannels (C:\_code\jelly-drive) into tv-transcoder so Live TV
// channels stream through tv-transcoder's resilient Google Drive proxy and local
// FFmpeg pipeline without rclone buffering.
// =============================================================================

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, execFileSync } from 'child_process';

const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.ts', '.m2ts',
  '.webm', '.flv', '.mpg', '.mpeg', '.ogv', '.3gp'
]);

const DEFAULT_EPISODE_DURATION_SEC = 24 * 60; // 24 min fallback until probed
const DEFAULT_MOVIE_DURATION_SEC = 105 * 60;  // 1h 45m fallback until probed

const DEFAULT_CONFIG = {
  sourceMode: 'drive', // 'drive' | 'local' | 'both'
  driveTvFolderId: '',
  driveTvFolderName: '',
  driveMoviesFolderId: '',
  driveMoviesFolderName: '',
  tvShowsFolder: '',
  moviesFolder: '',
  rotationHours: 12,
  autoScanHours: 6,
  manualSeedOffset: 0,
  streamMode: 'DirectRemux', // 'DirectRemux' | 'Transcode'
  initialBurstSeconds: 15,
  probeDurationsInBackground: true
};

// ---------- Deterministic PRNG (matches ScheduleEngine.cs behavior) ----------
function createDeterministicRng(channelId, blockIndex, manualSeedOffset) {
  const key = `${channelId}|${blockIndex}|${manualSeedOffset}`;
  const hash = crypto.createHash('sha256').update(key, 'utf8').digest();
  // Mulberry32 seeded from first 32 bits of SHA-256
  let state = hash.readUInt32LE(0);
  return {
    nextInt(maxExclusive) {
      if (maxExclusive <= 1) return 0;
      state = (state + 0x6D2B79F5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const val = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      return Math.floor(val * maxExclusive);
    }
  };
}

// ---------- Title & Episode Parsing ----------
const SEASON_EPISODE_RE = /[sS](\d{1,2})[eE](\d{1,3})/;
const ALT_SEASON_EPISODE_RE = /(?:^|[\s._-])(\d{1,2})[xX](\d{1,3})(?:$|[\s._-])/;
const SEASON_FOLDER_RE = /\b[sS]eason[\s._-]*(\d{1,2})\b/;

function cleanTitle(raw) {
  return String(raw || '')
    .replace(/[._]/g, ' ')
    .replace(/^[\s\-–—]+|[\s\-–—]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function inferShowNameFromFile(stem) {
  const m = stem.match(SEASON_EPISODE_RE);
  if (m && m.index > 0) {
    return cleanTitle(stem.slice(0, m.index));
  }
  return cleanTitle(stem);
}

function channelIdFromName(name) {
  const id = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/^_+|_+$/g, '');
  return id || 'channel';
}

function getDisplayTitle(item) {
  if (!item.isMovie && item.showName) {
    if (item.season != null && item.episode != null) {
      const s = String(item.season).padStart(2, '0');
      const e = String(item.episode).padStart(2, '0');
      return `${item.showName} — S${s}E${e}${item.title ? ` · ${item.title}` : ''}`;
    }
    return item.title ? `${item.showName} — ${item.title}` : item.showName;
  }
  if (item.title) return item.title;
  return path.parse(item.fileName || '').name || 'Untitled';
}

function parseMediaMetadata({ fileName, relPath, isMovie, showName, genre }) {
  const stem = path.parse(fileName).name;
  let season = null;
  let episode = null;
  let title = cleanTitle(stem);

  if (!isMovie) {
    const seMatch = stem.match(SEASON_EPISODE_RE);
    if (seMatch) {
      season = parseInt(seMatch[1], 10);
      episode = parseInt(seMatch[2], 10);
      const after = stem.slice(seMatch.index + seMatch[0].length);
      title = cleanTitle(after);
    } else {
      const xMatch = stem.match(ALT_SEASON_EPISODE_RE);
      if (xMatch) {
        season = parseInt(xMatch[1], 10);
        episode = parseInt(xMatch[2], 10);
        const after = stem.slice(xMatch.index + xMatch[0].length);
        title = cleanTitle(after);
      } else if (relPath) {
        const folderSeason = relPath.match(SEASON_FOLDER_RE);
        if (folderSeason) {
          season = parseInt(folderSeason[1], 10);
        }
      }
    }
  }

  return {
    title,
    showName: isMovie ? null : (showName || inferShowNameFromFile(stem) || 'TV Shows'),
    season,
    episode,
    genre: isMovie ? (genre || null) : null
  };
}

function sortEpisodes(episodes) {
  return episodes.slice().sort((a, b) => {
    const sA = a.season ?? Number.MAX_SAFE_INTEGER;
    const sB = b.season ?? Number.MAX_SAFE_INTEGER;
    if (sA !== sB) return sA - sB;
    const eA = a.episode ?? Number.MAX_SAFE_INTEGER;
    const eB = b.episode ?? Number.MAX_SAFE_INTEGER;
    if (eA !== eB) return eA - eB;
    return (a.fileName || '').localeCompare(b.fileName || '', undefined, { sensitivity: 'base' });
  });
}

// ---------- Channel Builder (matches MediaLibraryScanner.BuildChannelsFromItems) ----------
function buildChannelsFromItems(items) {
  const channels = [];
  const showsByName = new Map(); // lowercase -> { name, items: [] }
  const allMovies = [];
  const moviesByGenre = new Map(); // lowercase -> { name, items: [] }

  for (const item of items) {
    if (item.isMovie) {
      allMovies.push(item);
      if (item.genre && item.genre.trim()) {
        const key = item.genre.trim().toLowerCase();
        if (!moviesByGenre.has(key)) {
          moviesByGenre.set(key, { name: item.genre.trim(), items: [] });
        }
        moviesByGenre.get(key).items.push(item);
      }
    } else {
      const showName = (item.showName && item.showName.trim()) ? item.showName.trim() : 'TV Shows';
      const key = showName.toLowerCase();
      if (!showsByName.has(key)) {
        showsByName.set(key, { name: showName, items: [] });
      }
      showsByName.get(key).items.push(item);
    }
  }

  // 1. "New Episodes" channel (most recently updated shows first, up to 100 shows)
  if (showsByName.size > 0) {
    const recentShows = Array.from(showsByName.values())
      .map(s => ({
        showName: s.name,
        latestWrite: Math.max(...s.items.map(e => e.lastWriteMs || 0)),
        episodes: sortEpisodes(s.items)
      }))
      .sort((a, b) => b.latestWrite - a.latestWrite)
      .slice(0, 100);

    const newEpisodes = recentShows.flatMap(s => s.episodes);
    if (newEpisodes.length > 0) {
      channels.push({
        id: 'new_episodes',
        name: 'New Episodes',
        groupTitle: 'Featured',
        channelType: 'new_episodes',
        items: newEpisodes
      });
    }

    // 1b. "All Shows" channel
    const allShowEpisodes = Array.from(showsByName.values())
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .flatMap(s => sortEpisodes(s.items));

    if (allShowEpisodes.length > 0) {
      channels.push({
        id: 'shows_all',
        name: 'All Shows',
        groupTitle: 'Featured',
        channelType: 'shows_all',
        items: allShowEpisodes
      });
    }
  }

  // 2. "All Movies" channel
  if (allMovies.length > 0) {
    channels.push({
      id: 'movies_all',
      name: 'All Movies',
      groupTitle: 'Movies',
      channelType: 'movies',
      items: allMovies.slice().sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }))
    });
  }

  // 3. Per-genre movie channels (when a subfolder under Movies has 2+ movies)
  const sortedGenres = Array.from(moviesByGenre.values())
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  for (const g of sortedGenres) {
    if (g.items.length < 2 || showsByName.has(g.name.toLowerCase())) continue;
    const genreId = `genre_${channelIdFromName(g.name)}`;
    const displayName = /movies$/i.test(g.name) ? g.name : `${g.name} Movies`;
    channels.push({
      id: genreId,
      name: displayName,
      groupTitle: 'Movies',
      channelType: 'genre',
      items: g.items.slice().sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }))
    });
  }

  // 4. One 24/7 channel per TV show
  const seenIds = new Set(channels.map(c => c.id.toLowerCase()));
  const sortedShows = Array.from(showsByName.values())
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  for (const s of sortedShows) {
    const sorted = sortEpisodes(s.items);
    if (sorted.length === 0) continue;
    const showId = `show_${channelIdFromName(s.name)}`;
    if (seenIds.has(showId.toLowerCase())) continue;
    seenIds.add(showId.toLowerCase());
    channels.push({
      id: showId,
      name: s.name,
      groupTitle: 'TV Shows',
      channelType: 'show',
      items: sorted
    });
  }

  // Assign channel numbers starting at 101
  for (let i = 0; i < channels.length; i++) {
    channels[i].number = 101 + i;
  }

  return channels;
}

// ---------- Schedule Engine (12-hour rotation blocks) ----------
function getBlockSeconds(rotationHours) {
  return Math.max(1, parseInt(rotationHours, 10) || 12) * 3600;
}

function getBlockIndex(utcMs, rotationHours) {
  const blockSec = getBlockSeconds(rotationHours);
  return Math.floor(Math.floor(utcMs / 1000) / blockSec);
}

function getBlockBounds(blockIndex, rotationHours) {
  const blockSec = getBlockSeconds(rotationHours);
  const startMs = blockIndex * blockSec * 1000;
  const endMs = startMs + blockSec * 1000;
  return { startMs, endMs };
}

function getTimeUntilNextRotationSec(utcMs, rotationHours) {
  const currentBlock = getBlockIndex(utcMs, rotationHours);
  const { endMs } = getBlockBounds(currentBlock, rotationHours);
  return Math.max(0, Math.floor((endMs - utcMs) / 1000));
}

function buildBlockSchedule(channel, blockIndex, rotationHours, manualSeedOffset) {
  const programs = [];
  if (!channel.items || channel.items.length === 0) return programs;

  const { startMs, endMs } = getBlockBounds(blockIndex, rotationHours);
  const rng = createDeterministicRng(channel.id, blockIndex, manualSeedOffset);

  let orderedItems;
  if (channel.channelType === 'show') {
    const startIdx = rng.nextInt(channel.items.length);
    orderedItems = [];
    for (let i = 0; i < channel.items.length; i++) {
      orderedItems.push(channel.items[(startIdx + i) % channel.items.length]);
    }
  } else {
    orderedItems = channel.items.slice();
    for (let i = orderedItems.length - 1; i > 0; i--) {
      const j = rng.nextInt(i + 1);
      const tmp = orderedItems[i];
      orderedItems[i] = orderedItems[j];
      orderedItems[j] = tmp;
    }
  }

  let cursorMs = startMs;
  let idx = 0;
  while (cursorMs < endMs) {
    const item = orderedItems[idx % orderedItems.length];
    const durationSec = Math.max(60, Number(item.durationSeconds) || (item.isMovie ? DEFAULT_MOVIE_DURATION_SEC : DEFAULT_EPISODE_DURATION_SEC));
    let progEndMs = cursorMs + Math.round(durationSec * 1000);
    if (progEndMs > endMs) progEndMs = endMs;

    programs.push({
      channelId: channel.id,
      item,
      startMs: cursorMs,
      endMs: progEndMs,
      blockIndex
    });

    cursorMs = progEndMs;
    idx++;
  }

  return programs;
}

function buildScheduleWindow(channel, utcMs, rotationHours, manualSeedOffset, blocksAhead = 3) {
  const startBlock = getBlockIndex(utcMs, rotationHours);
  const all = [];
  const count = Math.max(1, blocksAhead);
  for (let b = 0; b < count; b++) {
    all.push(...buildBlockSchedule(channel, startBlock + b, rotationHours, manualSeedOffset));
  }
  return all;
}

function getNowPlaying(channel, utcMs, rotationHours, manualSeedOffset) {
  const window = buildScheduleWindow(channel, utcMs, rotationHours, manualSeedOffset, 2);
  for (let i = 0; i < window.length; i++) {
    const prog = window[i];
    if (utcMs >= prog.startMs && utcMs < prog.endMs) {
      const seekOffsetSec = (utcMs - prog.startMs) / 1000;
      const upNext = i + 1 < window.length ? window[i + 1] : null;
      return { current: prog, seekOffsetSec, upNext };
    }
  }
  return { current: null, seekOffsetSec: 0, upNext: null };
}

// ---------- M3U & XMLTV Generators ----------
function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatXmlTvTimestamp(utcMs) {
  const d = new Date(utcMs);
  const yyyy = d.getUTCFullYear();
  const MM = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${MM}${dd}${HH}${mm}${ss} +0000`;
}

function buildM3u(channels, baseUrl) {
  const normalizedBase = String(baseUrl || '').replace(/\/$/, '');
  const lines = [`#EXTM3U url-tvg="${normalizedBase}/epg.xml"`];
  for (const ch of channels) {
    const safeName = String(ch.name || '').replace(/[,\r\n]/g, ' ');
    const safeGroup = String(ch.groupTitle || 'Live TV').replace(/"/g, '');
    lines.push(
      `#EXTINF:-1 tvg-id="${ch.id}" tvg-name="${safeName}" tvg-chno="${ch.number}" group-title="${safeGroup}",${safeName}`
    );
    lines.push(`${normalizedBase}/stream/${encodeURIComponent(ch.id)}.ts`);
  }
  return lines.join('\n') + '\n';
}

function buildXmlTv(channels, utcMs, rotationHours, manualSeedOffset, blocksAhead = 3) {
  const parts = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<tv generator-info-name="TV Transcoder JellyChannels" source-info-name="TV Transcoder">'
  ];

  for (const ch of channels) {
    parts.push(
      `  <channel id="${escapeXml(ch.id)}">`,
      `    <display-name lang="en">${escapeXml(ch.name)}</display-name>`,
      `    <display-name>${ch.number}</display-name>`,
      '  </channel>'
    );
  }

  for (const ch of channels) {
    const schedule = buildScheduleWindow(ch, utcMs, rotationHours, manualSeedOffset, blocksAhead);
    for (const prog of schedule) {
      const item = prog.item;
      const displayTitle = getDisplayTitle(item);
      const title = (!item.isMovie && item.showName) ? item.showName : displayTitle;

      parts.push(
        `  <programme start="${formatXmlTvTimestamp(prog.startMs)}" stop="${formatXmlTvTimestamp(prog.endMs)}" channel="${escapeXml(ch.id)}">`,
        `    <title lang="en">${escapeXml(title)}</title>`
      );

      if (!item.isMovie) {
        const subtitle = (item.season != null && item.episode != null)
          ? `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}${item.title ? ` - ${item.title}` : ''}`
          : item.title;
        if (subtitle) {
          parts.push(`    <sub-title lang="en">${escapeXml(subtitle)}</sub-title>`);
        }
        if (item.season != null && item.episode != null && item.season > 0 && item.episode > 0) {
          parts.push(`    <episode-num system="xmltv_ns">${item.season - 1}.${item.episode - 1}.</episode-num>`);
        }
        parts.push('    <category lang="en">Series</category>');
      } else {
        parts.push('    <category lang="en">Movie</category>');
        if (item.genre) {
          parts.push(`    <category lang="en">${escapeXml(item.genre)}</category>`);
        }
      }

      const desc = item.isMovie
        ? `Movie on ${ch.name}: ${displayTitle}`
        : `Now airing on ${ch.name}: ${displayTitle}`;
      parts.push(
        `    <desc lang="en">${escapeXml(desc)}</desc>`,
        '  </programme>'
      );
    }
  }

  parts.push('</tv>');
  return parts.join('\n') + '\n';
}

// ---------- Main Registration Function ----------
export function registerJellyfinChannelsRoutes(app, deps) {
  const {
    DATA_DIR,
    PORT,
    FFMPEG,
    FFPROBE,
    getOrigin,
    getAccessToken,
    driveInputSessions,
    killProcessTree
  } = deps;

  const CONFIG_FILE = path.join(DATA_DIR, 'jellyfin-channels-config.json');
  const LIBRARY_CACHE_FILE = path.join(DATA_DIR, 'jellyfin-library-cache.json');
  const DURATION_CACHE_FILE = path.join(DATA_DIR, 'jellyfin-duration-cache.json');

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  function writeJson(file, data) {
    try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch (_) {}
  }

  let config = { ...DEFAULT_CONFIG, ...(readJson(CONFIG_FILE, {}) || {}) };
  let durationCache = readJson(DURATION_CACHE_FILE, {}) || {};
  let libraryItems = readJson(LIBRARY_CACHE_FILE, []) || [];
  let channels = [];
  let isScanning = false;
  let scanProgress = null;
  let lastScanUtc = null;
  let autoScanTimer = null;
  let activeStreams = new Map(); // streamKey -> { channelId, channelName, channelNumber, startedAt, currentTitle, mode }
  let logs = [];
  let probeAbort = null;

  // Check once whether bundled FFmpeg supports -readrate_initial_burst
  let supportsReadrateBurst = false;
  if (FFMPEG) {
    try {
      const helpOut = execFileSync(FFMPEG, ['-hide_banner', '-h'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
      supportsReadrateBurst = helpOut.includes('readrate_initial_burst');
    } catch (_) {
      supportsReadrateBurst = false;
    }
  }

  function addLog(msg) {
    const ts = new Date().toTimeString().slice(0, 8);
    const line = `[${ts}] ${msg}`;
    logs.push(line);
    if (logs.length > 80) logs = logs.slice(-80);
    console.log(`[Jellyfin Channels] ${msg}`);
  }

  // Instant startup from local cache
  if (Array.isArray(libraryItems) && libraryItems.length > 0) {
    channels = buildChannelsFromItems(libraryItems);
    addLog(`Loaded ${channels.length} channel(s) (${libraryItems.length} videos) from local cache.`);
  }

  function saveConfig() {
    writeJson(CONFIG_FILE, config);
  }

  function getCachedDuration(cacheKey, fileSize, lastWriteMs) {
    const entry = durationCache[cacheKey];
    if (entry && entry.fileSize === fileSize && entry.lastWriteMs === lastWriteMs && entry.durationSeconds > 5) {
      return entry.durationSeconds;
    }
    return null;
  }

  function setCachedDuration(cacheKey, fileSize, lastWriteMs, durationSeconds) {
    if (!durationSeconds || durationSeconds <= 5) return;
    durationCache[cacheKey] = { fileSize, lastWriteMs, durationSeconds };
  }

  // ---------- Local Folder Scanner ----------
  function enumerateLocalVideos(rootDir, onDir) {
    const results = [];
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop();
      if (onDir) onDir(current);
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      const subDirs = [];
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          subDirs.push(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (VIDEO_EXTENSIONS.has(ext)) {
            try {
              const stat = fs.statSync(fullPath);
              results.push({ fullPath, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
            } catch (_) {}
          }
        }
      }
      for (let i = subDirs.length - 1; i >= 0; i--) {
        stack.push(subDirs[i]);
      }
    }
    return results;
  }

  // ---------- Google Drive Folder Scanner (Fast + Direct Duration Metadata) ----------
  async function listDriveChildren(folderId, token) {
    const all = [];
    let pageToken = null;
    do {
      const q = `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`;
      const params = new URLSearchParams({
        q,
        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, videoMediaMetadata(durationMillis))',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Google Drive API HTTP ${res.status}: ${txt.slice(0, 200)}`);
      }
      const data = await res.json();
      if (Array.isArray(data.files)) all.push(...data.files);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    return all;
  }

  async function scanDriveTree(rootFolderId, isMovie, phaseLabel) {
    const token = await getAccessToken();
    if (!token) throw new Error('Google Drive is not connected. Connect Google Drive first.');

    const discovered = [];
    const queue = [{ id: rootFolderId, relParts: [] }];
    let foldersVisited = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      foldersVisited++;
      scanProgress = {
        phase: phaseLabel,
        foldersScanned: foldersVisited,
        videosFound: discovered.length,
        currentFolder: current.relParts.join('/') || phaseLabel
      };

      const children = await listDriveChildren(current.id, token);
      for (const child of children) {
        if (child.mimeType === 'application/vnd.google-apps.folder') {
          queue.push({ id: child.id, relParts: [...current.relParts, child.name] });
        } else {
          const ext = path.extname(child.name || '').toLowerCase();
          const isVideo = (child.mimeType && child.mimeType.startsWith('video/')) || VIDEO_EXTENSIONS.has(ext);
          if (!isVideo) continue;

          const relPath = [...current.relParts, child.name].join('/');
          const topSubfolder = current.relParts.length > 0 ? current.relParts[0].trim() : null;
          const fileSize = parseInt(child.size, 10) || 0;
          const lastWriteMs = child.modifiedTime ? Date.parse(child.modifiedTime) : Date.now();
          const metaDurMs = parseInt(child.videoMediaMetadata?.durationMillis, 10);
          const cacheKey = `drive:${child.id}`;

          let durationSeconds = (metaDurMs && metaDurMs > 5000)
            ? metaDurMs / 1000
            : getCachedDuration(cacheKey, fileSize, lastWriteMs);

          if (!durationSeconds) {
            durationSeconds = isMovie ? DEFAULT_MOVIE_DURATION_SEC : DEFAULT_EPISODE_DURATION_SEC;
          } else {
            setCachedDuration(cacheKey, fileSize, lastWriteMs, durationSeconds);
          }

          const meta = parseMediaMetadata({
            fileName: child.name,
            relPath,
            isMovie,
            showName: isMovie ? null : topSubfolder,
            genre: isMovie ? topSubfolder : null
          });

          discovered.push({
            source: 'drive',
            fileId: child.id,
            filePath: `drive://${child.id}`,
            fileName: child.name,
            title: meta.title,
            showName: meta.showName,
            season: meta.season,
            episode: meta.episode,
            genre: meta.genre,
            isMovie,
            durationSeconds,
            fileSize,
            lastWriteMs
          });
        }
      }
    }

    return discovered;
  }

  // ---------- Background FFprobe for Local Files ----------
  function probeLocalDurationAsync(filePath) {
    if (!FFPROBE) return Promise.resolve(null);
    return new Promise((resolve) => {
      const proc = spawn(FFPROBE, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath
      ], { stdio: ['ignore', 'pipe', 'ignore'] });

      let out = '';
      const timer = setTimeout(() => {
        try { killProcessTree(proc); } catch (_) {}
        resolve(null);
      }, 12000);

      proc.stdout.on('data', (d) => { out += d.toString(); });
      proc.on('error', () => { clearTimeout(timer); resolve(null); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return resolve(null);
        const val = parseFloat(out.trim());
        resolve(Number.isFinite(val) && val > 5 ? val : null);
      });
    });
  }

  function startBackgroundLocalProbe(items) {
    if (!config.probeDurationsInBackground || !FFPROBE) return;
    if (probeAbort) probeAbort.aborted = true;
    const token = { aborted: false };
    probeAbort = token;

    const toProbe = items.filter(it =>
      it.source === 'local' &&
      !getCachedDuration(it.filePath, it.fileSize, it.lastWriteMs)
    );
    if (toProbe.length === 0) return;

    addLog(`Probing exact durations for ${toProbe.length} local file(s) in the background...`);

    (async () => {
      let probed = 0;
      for (const item of toProbe) {
        if (token.aborted) break;
        const dur = await probeLocalDurationAsync(item.filePath);
        if (dur) {
          item.durationSeconds = dur;
          setCachedDuration(item.filePath, item.fileSize, item.lastWriteMs, dur);
          probed++;
          if (probed % 15 === 0) {
            writeJson(DURATION_CACHE_FILE, durationCache);
            writeJson(LIBRARY_CACHE_FILE, libraryItems);
          }
        }
      }
      if (probed > 0 && !token.aborted) {
        writeJson(DURATION_CACHE_FILE, durationCache);
        writeJson(LIBRARY_CACHE_FILE, libraryItems);
        addLog(`Background duration probe finished (${probed} local file(s) cached).`);
      }
    })();
  }

  // ---------- Unified Rescan ----------
  async function rescanLibrary() {
    if (isScanning) {
      addLog('A scan is already in progress.');
      return { channelsCount: channels.length, videosCount: libraryItems.length };
    }
    isScanning = true;
    scanProgress = { phase: 'Starting', foldersScanned: 0, videosFound: 0, currentFolder: '' };

    try {
      const discovered = [];
      const seenKeys = new Set();
      const useDrive = config.sourceMode === 'drive' || config.sourceMode === 'both';
      const useLocal = config.sourceMode === 'local' || config.sourceMode === 'both';

      // 1. Google Drive scanning
      if (useDrive) {
        if (config.driveTvFolderId) {
          addLog(`Scanning Google Drive TV Shows folder (${config.driveTvFolderName || config.driveTvFolderId})...`);
          const tvItems = await scanDriveTree(config.driveTvFolderId, false, 'Drive TV Shows');
          for (const it of tvItems) {
            if (!seenKeys.has(it.filePath)) {
              seenKeys.add(it.filePath);
              discovered.push(it);
            }
          }
        }
        if (config.driveMoviesFolderId) {
          addLog(`Scanning Google Drive Movies folder (${config.driveMoviesFolderName || config.driveMoviesFolderId})...`);
          const movItems = await scanDriveTree(config.driveMoviesFolderId, true, 'Drive Movies');
          for (const it of movItems) {
            if (!seenKeys.has(it.filePath)) {
              seenKeys.add(it.filePath);
              discovered.push(it);
            }
          }
        }
      }

      // 2. Local folders scanning
      if (useLocal) {
        const cachedByPath = new Map(libraryItems.filter(i => i.source === 'local').map(i => [i.filePath.toLowerCase(), i]));

        if (config.tvShowsFolder && fs.existsSync(config.tvShowsFolder)) {
          const rootTv = path.resolve(config.tvShowsFolder.trim());
          addLog(`Scanning local TV Shows folder: ${rootTv}`);
          let foldersCount = 0;
          const files = enumerateLocalVideos(rootTv, (dir) => {
            foldersCount++;
            scanProgress = { phase: 'Local TV Shows', foldersScanned: foldersCount, videosFound: discovered.length, currentFolder: path.relative(rootTv, dir) || rootTv };
          });
          for (const fi of files) {
            if (seenKeys.has(fi.fullPath)) continue;
            seenKeys.add(fi.fullPath);
            const cached = cachedByPath.get(fi.fullPath.toLowerCase());
            if (cached && !cached.isMovie && cached.fileSize === fi.size && cached.lastWriteMs === fi.mtimeMs) {
              const probed = getCachedDuration(fi.fullPath, fi.size, fi.mtimeMs);
              if (probed) cached.durationSeconds = probed;
              discovered.push(cached);
              continue;
            }
            const relPath = path.relative(rootTv, fi.fullPath);
            const parts = relPath.split(/[\\/]/);
            const topSub = parts.length > 1 ? parts[0].trim() : null;
            const meta = parseMediaMetadata({ fileName: fi.name, relPath, isMovie: false, showName: topSub, genre: null });
            const dur = getCachedDuration(fi.fullPath, fi.size, fi.mtimeMs) || DEFAULT_EPISODE_DURATION_SEC;
            discovered.push({
              source: 'local',
              fileId: null,
              filePath: fi.fullPath,
              fileName: fi.name,
              title: meta.title,
              showName: meta.showName,
              season: meta.season,
              episode: meta.episode,
              genre: null,
              isMovie: false,
              durationSeconds: dur,
              fileSize: fi.size,
              lastWriteMs: fi.mtimeMs
            });
          }
        }

        if (config.moviesFolder && fs.existsSync(config.moviesFolder)) {
          const rootMovies = path.resolve(config.moviesFolder.trim());
          addLog(`Scanning local Movies folder: ${rootMovies}`);
          let foldersCount = 0;
          const files = enumerateLocalVideos(rootMovies, (dir) => {
            foldersCount++;
            scanProgress = { phase: 'Local Movies', foldersScanned: foldersCount, videosFound: discovered.length, currentFolder: path.relative(rootMovies, dir) || rootMovies };
          });
          for (const fi of files) {
            if (seenKeys.has(fi.fullPath)) continue;
            seenKeys.add(fi.fullPath);
            const cached = cachedByPath.get(fi.fullPath.toLowerCase());
            if (cached && cached.isMovie && cached.fileSize === fi.size && cached.lastWriteMs === fi.mtimeMs) {
              const probed = getCachedDuration(fi.fullPath, fi.size, fi.mtimeMs);
              if (probed) cached.durationSeconds = probed;
              discovered.push(cached);
              continue;
            }
            const relPath = path.relative(rootMovies, fi.fullPath);
            const parts = relPath.split(/[\\/]/);
            const topSub = parts.length > 1 ? parts[0].trim() : null;
            const meta = parseMediaMetadata({ fileName: fi.name, relPath, isMovie: true, showName: null, genre: topSub });
            const dur = getCachedDuration(fi.fullPath, fi.size, fi.mtimeMs) || DEFAULT_MOVIE_DURATION_SEC;
            discovered.push({
              source: 'local',
              fileId: null,
              filePath: fi.fullPath,
              fileName: fi.name,
              title: meta.title,
              showName: null,
              season: null,
              episode: null,
              genre: meta.genre,
              isMovie: true,
              durationSeconds: dur,
              fileSize: fi.size,
              lastWriteMs: fi.mtimeMs
            });
          }
        }
      }

      libraryItems = discovered;
      channels = buildChannelsFromItems(libraryItems);
      lastScanUtc = new Date().toISOString();

      writeJson(LIBRARY_CACHE_FILE, libraryItems);
      writeJson(DURATION_CACHE_FILE, durationCache);

      addLog(`Scan complete: ${channels.length} channel(s) from ${libraryItems.length} video(s).`);

      if (useLocal) {
        startBackgroundLocalProbe(libraryItems);
      }

      return { channelsCount: channels.length, videosCount: libraryItems.length };
    } finally {
      isScanning = false;
      scanProgress = null;
    }
  }

  function configureAutoScan() {
    if (autoScanTimer) {
      clearInterval(autoScanTimer);
      autoScanTimer = null;
    }
    const hours = parseInt(config.autoScanHours, 10) || 0;
    if (hours <= 0) return;
    autoScanTimer = setInterval(() => {
      const hasAnySource = config.driveTvFolderId || config.driveMoviesFolderId || config.tvShowsFolder || config.moviesFolder;
      if (hasAnySource && !isScanning) {
        addLog(`Starting scheduled auto-scan (every ${hours}h)...`);
        rescanLibrary().catch(err => addLog(`Auto-scan error: ${err.message}`));
      }
    }, hours * 3600 * 1000);
  }
  configureAutoScan();

  // ---------- Live MPEG-TS Streaming Engine ----------
  function streamSingleItemWithFfmpeg({
    inputUrl,
    seekSeconds,
    maxDurationSeconds,
    useDirectRemux,
    burstSeconds,
    res,
    isClientClosed
  }) {
    return new Promise((resolve) => {
      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-analyzeduration', '2000000',
        '-probesize', '3000000',
        '-thread_queue_size', '1024',
        '-fflags', '+genpts+discardcorrupt'
      ];

      if (/^https?:/i.test(inputUrl)) {
        args.push(
          '-reconnect', '1',
          '-reconnect_streamed', '1',
          '-reconnect_delay_max', '5',
          '-reconnect_on_http_error', '1',
          '-reconnect_on_network_error', '1'
        );
      }

      // Build an initial buffer cushion in Jellyfin, then pace at 1.0x realtime
      if (supportsReadrateBurst && burstSeconds > 0) {
        args.push('-readrate', '1.0', '-readrate_initial_burst', String(burstSeconds));
      } else {
        args.push('-re');
      }

      if (seekSeconds > 1.0) {
        if (useDirectRemux) {
          args.push('-noaccurate_seek');
        }
        args.push('-ss', seekSeconds.toFixed(3));
      }

      args.push('-i', inputUrl);
      args.push('-t', Math.max(5, maxDurationSeconds).toFixed(3));
      args.push('-map', '0:v:0', '-map', '0:a:0?');

      if (useDirectRemux) {
        args.push('-c:v', 'copy');
      } else {
        args.push(
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-tune', 'fastdecode',
          '-threads', '4',
          '-crf', '22',
          '-maxrate', '3500k',
          '-bufsize', '7000k',
          '-vf', "scale='min(1280,iw)':-2:flags=bilinear",
          '-pix_fmt', 'yuv420p',
          '-profile:v', 'main',
          '-level', '3.1',
          '-g', '48',
          '-keyint_min', '48',
          '-sc_threshold', '0',
          '-x264-params', 'repeat-headers=1:threads=2:sliced-threads=1:sync-lookahead=0:rc-lookahead=0:subme=0:me=dia'
        );
      }

      args.push(
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ac', '2',
        '-ar', '48000',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '2048',
        '-f', 'mpegts',
        '-mpegts_flags', '+resend_headers',
        '-muxdelay', '0',
        '-muxpreload', '0',
        'pipe:1'
      );

      const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let totalBytes = 0;
      let stderrTail = '';
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        res.removeListener('close', onClientClose);
        resolve({ streamedAnyBytes: totalBytes > 0, stderr: stderrTail });
      };

      const onClientClose = () => {
        try { killProcessTree(proc); } catch (_) {}
        finish();
      };

      res.once('close', onClientClose);

      proc.stderr.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-1500);
      });

      proc.stdout.on('data', (chunk) => {
        if (isClientClosed() || res.destroyed || res.writableEnded) {
          try { killProcessTree(proc); } catch (_) {}
          return;
        }
        totalBytes += chunk.length;
        const ok = res.write(chunk);
        if (!ok) {
          proc.stdout.pause();
          res.once('drain', () => {
            if (!isClientClosed() && !res.destroyed) {
              try { proc.stdout.resume(); } catch (_) {}
            }
          });
        }
      });

      proc.on('error', (err) => {
        stderrTail += `\n${err.message}`;
        finish();
      });

      proc.on('close', () => {
        finish();
      });
    });
  }

  function findChannel(rawId) {
    const cleanId = String(rawId || '').replace(/\.ts$/i, '').trim().toLowerCase();
    return channels.find(c => c.id.toLowerCase() === cleanId) || null;
  }

  // ---------- Express Routes (all disjoint from existing tv-transcoder routes) ----------

  // 1. Jellyfin M3U Tuner Playlist
  app.get('/channels.m3u', (req, res) => {
    const baseUrl = getOrigin(req);
    const m3u = buildM3u(channels, baseUrl);
    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.send(m3u);
  });

  // 2. Jellyfin XMLTV Guide
  app.get('/epg.xml', (req, res) => {
    const xml = buildXmlTv(
      channels,
      Date.now(),
      config.rotationHours,
      config.manualSeedOffset,
      3
    );
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.send(xml);
  });

  // 3. HEAD handler for Jellyfin tuner probes
  app.head('/stream/:channelId', (req, res) => {
    const ch = findChannel(req.params.channelId);
    if (!ch || !ch.items || ch.items.length === 0) {
      return res.status(404).end();
    }
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'no-store, no-cache');
    res.status(200).end();
  });

  // 4. Live Continuous MPEG-TS Stream (/stream/:channelId.ts or /stream/:channelId)
  app.get('/stream/:channelId', async (req, res) => {
    const ch = findChannel(req.params.channelId);
    if (!ch || !ch.items || ch.items.length === 0) {
      return res.status(404).send(`Channel '${req.params.channelId}' not found.`);
    }
    if (!FFMPEG) {
      addLog(`Stream failed for '${ch.name}': FFmpeg not found.`);
      return res.status(500).send('FFmpeg executable not found.');
    }

    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    if (req.socket && typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0);

    res.status(200);
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'no-store, no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let closed = false;
    const isClientClosed = () => closed || res.destroyed || res.writableEnded;
    req.on('close', () => { closed = true; });
    res.on('close', () => { closed = true; });

    const streamKey = crypto.randomUUID();
    const streamMeta = {
      id: streamKey,
      channelId: ch.id,
      channelNumber: ch.number,
      channelName: ch.name,
      mode: config.streamMode,
      currentTitle: '',
      startedAt: Date.now()
    };
    activeStreams.set(streamKey, streamMeta);
    addLog(`Tuned into Ch ${ch.number} (${ch.name}) [${config.streamMode}]`);

    try {
      let consecutiveFailures = 0;
      let isFirstItem = true;

      while (!isClientClosed()) {
        const nowMs = Date.now();
        const { current, seekOffsetSec } = getNowPlaying(ch, nowMs, config.rotationHours, config.manualSeedOffset);
        if (!current) break;

        const remainingSec = (current.endMs - nowMs) / 1000;
        if (remainingSec < 2) {
          await new Promise(r => setTimeout(r, Math.max(250, (remainingSec + 0.2) * 1000)));
          continue;
        }

        const item = current.item;
        const displayTitle = getDisplayTitle(item);
        streamMeta.currentTitle = displayTitle;

        // Resolve input URL: Google Drive items go through tv-transcoder's resilient Range-resuming proxy!
        let inputUrl = '';
        let proxySessionId = null;

        if (item.source === 'drive' && item.fileId) {
          const googleToken = await getAccessToken();
          if (!googleToken) {
            addLog(`Ch ${ch.number}: Google Drive not authenticated; cannot stream ${item.fileName}`);
            consecutiveFailures++;
            if (consecutiveFailures >= 3) break;
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          proxySessionId = `jch_${crypto.randomUUID()}`;
          driveInputSessions.set(proxySessionId, {
            sessionId: proxySessionId,
            fileId: item.fileId,
            googleToken,
            callerAuthToken: '',
            userId: ''
          });
          inputUrl = `http://127.0.0.1:${PORT}/api/stream/drive-hls-input/${proxySessionId}/${item.fileId}`;
        } else {
          if (!fs.existsSync(item.filePath)) {
            addLog(`Missing local file on Ch ${ch.number}: ${item.filePath}`);
            consecutiveFailures++;
            if (consecutiveFailures >= 5) break;
            await new Promise(r => setTimeout(r, 500));
            continue;
          }
          inputUrl = item.filePath;
        }

        const useDirectRemux = String(config.streamMode || 'DirectRemux').toLowerCase() !== 'transcode';
        const burstSeconds = isFirstItem ? Math.max(0, Math.min(30, parseInt(config.initialBurstSeconds, 10) || 15)) : 4;

        const hh = String(Math.floor(seekOffsetSec / 3600)).padStart(2, '0');
        const mm = String(Math.floor((seekOffsetSec % 3600) / 60)).padStart(2, '0');
        const ss = String(Math.floor(seekOffsetSec % 60)).padStart(2, '0');
        addLog(`Ch ${ch.number} (${ch.name}) -> ${displayTitle} @ ${hh}:${mm}:${ss}`);

        let result;
        try {
          result = await streamSingleItemWithFfmpeg({
            inputUrl,
            seekSeconds: seekOffsetSec,
            maxDurationSeconds: remainingSec,
            useDirectRemux,
            burstSeconds,
            res,
            isClientClosed
          });

          // Recovery 1: If seekOffset was past real EOF, restart from 00:00:00
          if (!result.streamedAnyBytes && seekOffsetSec > 1.0 && !isClientClosed()) {
            addLog(`Ch ${ch.number}: Seek @ ${hh}:${mm}:${ss} returned no data; retrying '${item.fileName}' from 00:00:00...`);
            result = await streamSingleItemWithFfmpeg({
              inputUrl,
              seekSeconds: 0,
              maxDurationSeconds: remainingSec,
              useDirectRemux,
              burstSeconds,
              res,
              isClientClosed
            });
          }

          // Recovery 2: If Direct Remux failed with 0 bytes, automatically fall back to H.264 transcode
          if (!result.streamedAnyBytes && useDirectRemux && !isClientClosed()) {
            addLog(`Ch ${ch.number}: Direct Remux incompatible for '${item.fileName}', falling back to H.264 transcode...`);
            result = await streamSingleItemWithFfmpeg({
              inputUrl,
              seekSeconds: 0,
              maxDurationSeconds: remainingSec,
              useDirectRemux: false,
              burstSeconds,
              res,
              isClientClosed
            });
          }
        } finally {
          if (proxySessionId) {
            driveInputSessions.delete(proxySessionId);
          }
        }

        isFirstItem = false;

        if (result.streamedAnyBytes) {
          consecutiveFailures = 0;
        } else {
          const firstErrLine = (result.stderr || '').split('\n').map(s => s.trim()).find(Boolean);
          if (firstErrLine) addLog(`FFmpeg error: ${firstErrLine}`);
          consecutiveFailures++;
          if (consecutiveFailures >= 3) break;
          await new Promise(r => setTimeout(r, 250));
        }
      }
    } catch (err) {
      if (!isClientClosed()) {
        addLog(`Stream error on Ch ${ch.number} (${ch.name}): ${err.message}`);
      }
    } finally {
      activeStreams.delete(streamKey);
      addLog(`Closed stream for Ch ${ch.number} (${ch.name})`);
      if (!res.writableEnded) {
        try { res.end(); } catch (_) {}
      }
    }
  });

  // 5. Status & Channels JSON API (both /api/jellyfin/channels and /api/channels for JellyChannels compatibility)
  app.get(['/api/jellyfin/channels', '/api/channels'], (req, res) => {
    const nowMs = Date.now();
    const origin = getOrigin(req);
    const list = channels.map(ch => {
      const { current, seekOffsetSec, upNext } = getNowPlaying(ch, nowMs, config.rotationHours, config.manualSeedOffset);
      return {
        id: ch.id,
        number: ch.number,
        name: ch.name,
        groupTitle: ch.groupTitle,
        channelType: ch.channelType,
        itemCount: ch.items.length,
        nowPlaying: current ? getDisplayTitle(current.item) : null,
        elapsedSeconds: Math.floor(seekOffsetSec),
        upNext: upNext ? getDisplayTitle(upNext.item) : null,
        streamUrl: `${origin}/stream/${encodeURIComponent(ch.id)}.ts`
      };
    });

    res.json({
      m3uUrl: `${origin}/channels.m3u`,
      epgUrl: `${origin}/epg.xml`,
      rotationHours: config.rotationHours,
      nextRotationSeconds: getTimeUntilNextRotationSec(nowMs, config.rotationHours),
      manualSeedOffset: config.manualSeedOffset,
      activeStreamsCount: activeStreams.size,
      activeStreams: Array.from(activeStreams.values()),
      streamMode: config.streamMode,
      isScanning,
      scanProgress,
      lastScanUtc,
      totalVideos: libraryItems.length,
      config,
      logs: logs.slice(-25),
      channels: list
    });
  });

  // 6. Get / Update Jellyfin Channels Config
  app.get('/api/jellyfin/config', (_req, res) => {
    res.json({ config });
  });

  app.post('/api/jellyfin/config', (req, res) => {
    const body = req.body || {};
    const allowed = [
      'sourceMode', 'driveTvFolderId', 'driveTvFolderName',
      'driveMoviesFolderId', 'driveMoviesFolderName',
      'tvShowsFolder', 'moviesFolder',
      'rotationHours', 'autoScanHours',
      'streamMode', 'initialBurstSeconds', 'probeDurationsInBackground'
    ];
    for (const k of allowed) {
      if (body[k] !== undefined) {
        config[k] = body[k];
      }
    }
    config.rotationHours = Math.max(1, parseInt(config.rotationHours, 10) || 12);
    config.autoScanHours = Math.max(0, parseInt(config.autoScanHours, 10) || 0);
    config.initialBurstSeconds = Math.max(0, Math.min(30, parseInt(config.initialBurstSeconds, 10) || 15));
    saveConfig();
    configureAutoScan();
    addLog('Updated Jellyfin Live TV configuration.');
    res.json({ ok: true, config });
  });

  // 7. Browse Google Drive folders (so user can pick TV Shows & Movies folders easily)
  app.get('/api/jellyfin/drive-folders', async (req, res) => {
    try {
      const token = await getAccessToken();
      if (!token) {
        return res.status(401).json({ error: 'Google Drive not connected. Connect Google Drive above first.' });
      }
      const parentId = (req.query.parentId || '').trim();
      const qParts = ["mimeType = 'application/vnd.google-apps.folder'", 'trashed = false'];
      if (parentId) {
        qParts.push(`'${parentId.replace(/'/g, "\\'")}' in parents`);
      } else {
        qParts.push("'root' in parents");
      }
      const params = new URLSearchParams({
        q: qParts.join(' and '),
        fields: 'files(id, name)',
        orderBy: 'name',
        pageSize: '200',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      });
      const r = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000)
      });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json(data);
      res.json({ folders: data.files || [] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 8. Rescan library now
  app.post('/api/jellyfin/rescan', async (_req, res) => {
    try {
      const summary = await rescanLibrary();
      res.json({ ok: true, ...summary });
    } catch (err) {
      addLog(`Scan failed: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // 9. Shuffle schedule now (increments seed offset)
  app.post('/api/jellyfin/shuffle', (_req, res) => {
    config.manualSeedOffset = (parseInt(config.manualSeedOffset, 10) || 0) + 1;
    saveConfig();
    addLog(`Schedule regenerated (seed #${config.manualSeedOffset}). Refresh Guide Data in Jellyfin to apply immediately.`);
    res.json({ ok: true, manualSeedOffset: config.manualSeedOffset });
  });

  return {
    getLibraryItems: () => libraryItems,
    getChannels: () => channels,
    getConfig: () => config,
    rescanLibrary,
    addLog
  };
}
