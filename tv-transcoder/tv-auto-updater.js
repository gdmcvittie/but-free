// =============================================================================
// TV SHOW AUTO-UPDATER (AUTOMATIC WISH LIST TIE-IN FOR TV-TRANSCODER)
// Automatically treats all TV shows in your Google Drive TV folder as a wish
// list, queries TV RSS feeds every X minutes for 720p (or configured quality)
// new episodes, dispatches matches to the existing downloader server to upload
// with clean names into the show's Google Drive folder, and automatically
// rescans Jellyfin Live TV channels when downloads complete.
// =============================================================================

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const DEFAULT_EZTV_URLS = [
  'https://myrss.org/eztv',
  'https://eztvx.to/ezrss.xml',
  'https://eztv.re/ezrss.xml',
  'https://eztv.wf/ezrss.xml'
];

const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce'
];

const DEFAULT_UPDATER_CONFIG = {
  enabled: false,
  intervalMinutes: 30,
  preferredQuality: '720p', // '720p' | '1080p' | 'any'
  customRssUrl: '',
  tvServerUrl: '',
  tvServerToken: '',
  downloaderUrl: '',
  downloaderApiKey: '',
  transcodeBeforeUpload: true,
  autoRescanOnComplete: true,
  excludedShows: [] // lowercase normalized show names to skip
};

// ---------- Helpers (matching tv/server/server.js logic) ----------
function decodeXmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function normalizeWishTitle(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeMagnet(input, title = '') {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw.toLowerCase().startsWith('magnet:')) return raw;
  if (/^[0-9a-fA-F]{40}$/.test(raw)) {
    const tr = DEFAULT_TRACKERS.map(t => `&tr=${encodeURIComponent(t)}`).join('');
    const dn = title ? `&dn=${encodeURIComponent(title)}` : '';
    return `magnet:?xt=urn:btih:${raw.toUpperCase()}${dn}${tr}`;
  }
  return raw;
}

export function parseTvRssXml(xml) {
  const items = [];
  if (!xml || typeof xml !== 'string') return items;

  const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];

    const titleMatch = itemXml.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i);
    const title = decodeXmlEntities((titleMatch ? (titleMatch[1] || titleMatch[2] || '') : '').trim());
    if (!title) continue;

    // 1. Direct magnet tag
    const magnetMatch = itemXml.match(/<(?:torrent:)?(?:magnetURI|magnetUrl|magnet)><!\[CDATA\[([\s\S]*?)\]\]><\/(?:torrent:)?(?:magnetURI|magnetUrl|magnet)>|<(?:torrent:)?(?:magnetURI|magnetUrl|magnet)>([\s\S]*?)<\/(?:torrent:)?(?:magnetURI|magnetUrl|magnet)>/i);
    let magnet = magnetMatch ? decodeXmlEntities((magnetMatch[1] || magnetMatch[2] || '').trim()) : '';

    // 2. InfoHash tag
    const hashTagMatch = itemXml.match(/<(?:torrent:)?(?:infoHash|hash)>([0-9a-fA-F]{40})<\/(?:torrent:)?(?:infoHash|hash)>/i);
    const infoHash = hashTagMatch ? hashTagMatch[1] : '';

    // 3. Enclosure
    const encMatch = itemXml.match(/<enclosure[^>]*url=["']([^"']+)["'][^>]*(?:length=["'](\d+)["'])?/i);
    const enclosureUrl = encMatch ? decodeXmlEntities(encMatch[1]) : '';

    // 4. Link
    const linkMatch = itemXml.match(/<link><!\[CDATA\[([\s\S]*?)\]\]><\/link>|<link>([\s\S]*?)<\/link>/i);
    const link = linkMatch ? decodeXmlEntities((linkMatch[1] || linkMatch[2] || '').trim()) : '';

    if (!magnet && infoHash) magnet = normalizeMagnet(infoHash, title);
    if (!magnet && enclosureUrl) {
      const hexMatch = enclosureUrl.match(/\/download\/([0-9a-fA-F]{40})/i);
      if (hexMatch) magnet = normalizeMagnet(hexMatch[1], title);
      else if (enclosureUrl.startsWith('magnet:')) magnet = enclosureUrl;
    }
    if (!magnet && link.startsWith('magnet:')) magnet = link;

    const effectiveLink = magnet || enclosureUrl || link;
    if (!effectiveLink) continue;

    const qMatch = title.match(/\b(2160p|4k|1080p|720p|480p)\b/i);
    const quality = qMatch ? qMatch[1].toLowerCase() : '';

    const tvMatch = title.match(/^(.*?)[ ._-]+[sS](\d{1,2})[eE](\d{1,3})/i);
    if (!tvMatch) continue; // TV auto-updater only matches episodic TV releases (SxxEyy)

    const cleanTitle = tvMatch[1].replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const season = parseInt(tvMatch[2], 10);
    const episode = parseInt(tvMatch[3], 10);

    const dateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const pubDate = dateMatch ? dateMatch[1].trim() : '';

    const itemHash = crypto.createHash('sha256').update(`${effectiveLink}|${title}`).digest('hex').slice(0, 20);

    items.push({
      id: `rss_${itemHash}`,
      title,
      cleanTitle,
      magnet: magnet || effectiveLink,
      link: effectiveLink,
      type: 'tv',
      season,
      episode,
      epKey: `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
      quality,
      pubDate
    });
  }

  return items;
}

export function matchRssItemToShow(item, show, preferredQuality, alreadyDownloadedEpsSet) {
  if (!item || !show) return { matched: false };

  const showNorm = normalizeWishTitle(show.name);
  if (!showNorm) return { matched: false };

  const cleanNorm = normalizeWishTitle(item.cleanTitle || '');
  const rawNorm = normalizeWishTitle(item.title || '');

  const titleMatches =
    cleanNorm === showNorm ||
    cleanNorm.startsWith(showNorm + ' ') ||
    rawNorm === showNorm ||
    rawNorm.startsWith(showNorm + ' ');

  if (!titleMatches) return { matched: false };

  // Quality filter (default 720p)
  const prefQ = String(preferredQuality || '720p').toLowerCase();
  if (prefQ !== 'any') {
    const itemQ = `${item.quality || ''} ${item.title || ''}`.toLowerCase();
    if (prefQ === '2160p' || prefQ === '4k') {
      if (!itemQ.includes('2160') && !itemQ.includes('4k')) return { matched: false, reason: 'quality_mismatch' };
    } else if (!itemQ.includes(prefQ)) {
      return { matched: false, reason: 'quality_mismatch' };
    }
  }

  const season = item.season || 1;
  const episode = item.episode || 1;
  const epKey = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
  const globalEpKey = `${showNorm}::${epKey}`;

  if (show.existingEpisodes.has(epKey)) {
    return { matched: false, reason: 'already_in_library', epKey };
  }
  if (alreadyDownloadedEpsSet.has(globalEpKey)) {
    return { matched: false, reason: 'already_queued', epKey };
  }

  return { matched: true, season, episode, epKey, globalEpKey };
}

// ---------- Main Registration ----------
export function registerTvAutoUpdaterRoutes(app, deps) {
  const {
    DATA_DIR,
    MAIN_SERVER_URL,
    TORRENT_SERVER_URL,
    getAccessToken,
    jellyfinChannels
  } = deps;

  const STATE_FILE = path.join(DATA_DIR, 'tv-auto-updater-state.json');

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  function writeJson(file, data) {
    try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch (_) {}
  }

  const saved = readJson(STATE_FILE, {}) || {};
  const envDownloaderKey =
    process.env.TORRENT_NODE_KEY ||
    process.env.DOWNLOADER_SECRET_KEY ||
    process.env.NODE_KEY ||
    process.env.TORRENT_DASHBOARD_KEY ||
    process.env.DASHBOARD_KEY ||
    '';

  let state = {
    config: {
      ...DEFAULT_UPDATER_CONFIG,
      tvServerUrl: MAIN_SERVER_URL || 'https://tv.butfree.online',
      downloaderUrl: TORRENT_SERVER_URL || 'http://download.butfree.online:4000',
      downloaderApiKey: envDownloaderKey,
      ...(saved.config || {})
    },
    downloadedEpisodes: Array.isArray(saved.downloadedEpisodes) ? saved.downloadedEpisodes : [],
    history: Array.isArray(saved.history) ? saved.history : [],
    lastCheckedAt: saved.lastCheckedAt || null,
    nextCheckAt: saved.nextCheckAt || null,
    lastCheckSummary: saved.lastCheckSummary || null
  };

  let isChecking = false;
  let logs = [];
  let checkTimer = null;
  let pollTimer = null;

  function saveState() {
    writeJson(STATE_FILE, state);
  }

  function addLog(msg) {
    const ts = new Date().toTimeString().slice(0, 8);
    const line = `[${ts}] ${msg}`;
    logs.push(line);
    if (logs.length > 80) logs = logs.slice(-80);
    console.log(`[TV Auto-Updater] ${msg}`);
  }

  // Build monitored TV shows list directly from the scanned TV folder
  function getMonitoredShows() {
    const items = jellyfinChannels.getLibraryItems() || [];
    const excluded = new Set((state.config.excludedShows || []).map(s => normalizeWishTitle(s)));
    const showsMap = new Map(); // normName -> { name, normName, episodeCount, existingEpisodes: Set, latestSeason, excluded }

    for (const item of items) {
      if (item.isMovie) continue;
      const name = (item.showName || '').trim();
      if (!name) continue;
      const normName = normalizeWishTitle(name);
      if (!normName) continue;

      if (!showsMap.has(normName)) {
        showsMap.set(normName, {
          name,
          normName,
          episodeCount: 0,
          existingEpisodes: new Set(),
          latestSeason: 0,
          excluded: excluded.has(normName)
        });
      }
      const entry = showsMap.get(normName);
      entry.episodeCount++;
      if (item.season != null && item.episode != null) {
        const epKey = `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`;
        entry.existingEpisodes.add(epKey);
        if (item.season > entry.latestSeason) entry.latestSeason = item.season;
      }
    }

    return Array.from(showsMap.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  // Fetch TV RSS items (tries tv/server API if token provided, then custom RSS URL, then EZTV fallback chain)
  async function fetchTvRssItems() {
    const cfg = state.config;

    // 1. Optional authenticated tv/server /api/rss-feeds?type=tv
    if (cfg.tvServerUrl && cfg.tvServerToken) {
      try {
        const base = cfg.tvServerUrl.replace(/\/$/, '');
        const res = await fetch(`${base}/api/rss-feeds?type=tv&refresh=true`, {
          headers: { Authorization: `Bearer ${cfg.tvServerToken}` },
          signal: AbortSignal.timeout(15000)
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.items) && data.items.length > 0) {
            addLog(`Fetched ${data.items.length} TV releases from tv/server (${base}).`);
            return data.items
              .filter(it => it.type === 'tv' && it.season != null && it.episode != null)
              .map(it => ({
                ...it,
                epKey: `S${String(it.season).padStart(2, '0')}E${String(it.episode).padStart(2, '0')}`
              }));
          }
        }
      } catch (err) {
        addLog(`tv/server RSS fetch skipped (${err.message}); falling back to direct EZTV RSS...`);
      }
    }

    // 2. Direct RSS XML fetch (custom URL first if set, then tv/server's EZTV fallback list)
    const urls = [];
    if (cfg.customRssUrl && cfg.customRssUrl.trim()) {
      urls.push(cfg.customRssUrl.trim());
    }
    urls.push(...DEFAULT_EZTV_URLS);

    let lastErr = null;
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/rss+xml, application/xml, text/xml, */*'
          },
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) {
          lastErr = new Error(`HTTP ${res.status} from ${url}`);
          continue;
        }
        const xml = await res.text();
        const parsed = parseTvRssXml(xml);
        if (parsed.length > 0) {
          addLog(`Fetched ${parsed.length} episodic TV releases from ${url}.`);
          return parsed;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error('Could not fetch any TV RSS feeds.');
  }

  function getDownloaderCandidates() {
    const base = (state.config.downloaderUrl || TORRENT_SERVER_URL || 'http://download.butfree.online:4000').replace(/\/$/, '');
    const list = [];
    if (base.includes(':4000')) list.push(base.replace(':4000', ''));
    list.push(base);
    list.push('http://download.butfree.online');
    list.push('http://download.butfree.online:4000');
    list.push('http://74.208.40.118');
    list.push('http://74.208.40.118:4000');
    return [...new Set(list.filter(Boolean))];
  }

  function getDownloaderHeaders(extra = {}) {
    const key = (state.config.downloaderApiKey || envDownloaderKey || '').trim();
    return {
      Accept: 'application/json',
      ...(key ? { 'x-node-key': key, 'x-dashboard-key': key } : {}),
      ...extra
    };
  }

  // Dispatch a matched torrent to the existing downloader server
  async function dispatchToDownloader({ magnet, title, showName, season, episode, accessToken, rootFolderId }) {
    const servers = getDownloaderCandidates();
    let lastError = null;

    for (const srv of servers) {
      try {
        const res = await fetch(`${srv}/api/torrent/download`, {
          method: 'POST',
          headers: getDownloaderHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            magnet: normalizeMagnet(magnet, title),
            title,
            kind: 'tv',
            meta: {
              showName,
              season,
              episode,
              cleanTitle: showName
            },
            driveConfig: {
              accessToken,
              rootFolderId
            },
            transcodeConfig: {
              enabled: state.config.transcodeBeforeUpload !== false,
              resolution: state.config.preferredQuality === '1080p' ? '1080p' : '720p'
            },
            userId: 'tv-transcoder'
          }),
          signal: AbortSignal.timeout(15000)
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { ok: false, error: `Downloader HTTP ${res.status}: ${errText.slice(0, 200)}`, server: srv };
        }
        const data = await res.json();
        return { ok: true, data, server: srv };
      } catch (err) {
        lastError = err;
      }
    }

    return { ok: false, error: `Could not reach downloader server: ${lastError?.message || 'timeout'}` };
  }

  // Poll in-flight downloader jobs and auto-rescan Jellyfin channels when any completes!
  async function pollInFlightJobs() {
    const pending = state.history.filter(h => h.jobId && !['completed', 'error', 'cancelled'].includes(h.status));
    if (pending.length === 0) return;

    const servers = getDownloaderCandidates();
    let anyCompleted = false;
    let changed = false;

    for (const entry of pending) {
      const candidates = entry.server ? [entry.server, ...servers.filter(s => s !== entry.server)] : servers;
      for (const srv of candidates) {
        try {
          const res = await fetch(`${srv}/api/torrent/download/${encodeURIComponent(entry.jobId)}`, {
            headers: getDownloaderHeaders(),
            signal: AbortSignal.timeout(8000)
          });
          if (!res.ok) continue;
          const data = await res.json();
          const job = data.job || data;
          if (!job || !job.status) break;

          const newStage = job.stage || job.status;
          if (entry.status !== newStage || entry.progress !== job.downloadPercent) {
            entry.status = newStage;
            entry.downloadPercent = job.downloadPercent ?? entry.downloadPercent;
            entry.uploadPercent = job.uploadPercent ?? entry.uploadPercent;
            if (job.error) entry.error = job.error;
            changed = true;
          }
          if (job.status === 'completed' || job.stage === 'completed') {
            entry.status = 'completed';
            entry.completedAt = new Date().toISOString();
            anyCompleted = true;
            addLog(`Download & Drive upload completed: ${entry.showName} ${entry.epKey}`);
          }
          break;
        } catch (_) {}
      }
    }

    if (changed) saveState();

    if (anyCompleted && state.config.autoRescanOnComplete !== false) {
      addLog('New episode landed in Google Drive — rescanning Jellyfin Live TV channels...');
      jellyfinChannels.rescanLibrary().catch(err => addLog(`Auto-rescan error: ${err.message}`));
    }
  }

  // Main check loop: checks all TV shows in Drive against TV RSS
  async function runCheckNow() {
    if (isChecking) {
      return { ok: false, error: 'Check already in progress' };
    }
    isChecking = true;

    try {
      const shows = getMonitoredShows();
      const activeShows = shows.filter(s => !s.excluded);
      if (activeShows.length === 0) {
        const msg = 'No TV shows found in library yet. Scan your Google Drive TV folder in Jellyfin Live TV first.';
        state.lastCheckedAt = new Date().toISOString();
        state.lastCheckSummary = msg;
        saveState();
        return { ok: true, matchedCount: 0, summary: msg };
      }

      const jfConfig = jellyfinChannels.getConfig();
      const rootFolderId = jfConfig.driveTvFolderId;
      if (!rootFolderId) {
        const msg = 'Google Drive TV Shows Folder ID is not set. Configure it in Jellyfin Live TV first.';
        state.lastCheckedAt = new Date().toISOString();
        state.lastCheckSummary = msg;
        saveState();
        return { ok: false, error: msg };
      }

      const accessToken = await getAccessToken();
      if (!accessToken) {
        const msg = 'Google Drive is not connected. Connect Google Drive in Drive & Network first.';
        state.lastCheckedAt = new Date().toISOString();
        state.lastCheckSummary = msg;
        saveState();
        return { ok: false, error: msg };
      }

      const rssItems = await fetchTvRssItems();
      const downloadedSet = new Set(state.downloadedEpisodes);
      const prefQuality = state.config.preferredQuality || '720p';
      let matchedCount = 0;
      const queued = [];

      for (const show of activeShows) {
        for (const item of rssItems) {
          const match = matchRssItemToShow(item, show, prefQuality, downloadedSet);
          if (!match.matched) continue;

          addLog(`Match found: "${item.title}" -> ${show.name} (${match.epKey})`);
          const dispatch = await dispatchToDownloader({
            magnet: item.magnet || item.link,
            title: item.title,
            showName: show.name,
            season: match.season,
            episode: match.episode,
            accessToken,
            rootFolderId
          });

          if (dispatch.ok) {
            matchedCount++;
            downloadedSet.add(match.globalEpKey);
            state.downloadedEpisodes.push(match.globalEpKey);
            if (state.downloadedEpisodes.length > 2000) {
              state.downloadedEpisodes = state.downloadedEpisodes.slice(-2000);
            }

            const record = {
              id: `upd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              showName: show.name,
              epKey: match.epKey,
              season: match.season,
              episode: match.episode,
              releaseTitle: item.title,
              quality: item.quality || prefQuality,
              jobId: dispatch.data?.job?.id || dispatch.data?.id || null,
              server: dispatch.server || null,
              status: 'queued',
              queuedAt: new Date().toISOString()
            };
            state.history.unshift(record);
            if (state.history.length > 100) state.history = state.history.slice(0, 100);
            queued.push(record);
          } else {
            addLog(`Failed to dispatch "${item.title}": ${dispatch.error}`);
          }
        }
      }

      const intervalMin = Math.max(5, parseInt(state.config.intervalMinutes, 10) || 30);
      state.lastCheckedAt = new Date().toISOString();
      state.nextCheckAt = state.config.enabled
        ? new Date(Date.now() + intervalMin * 60 * 1000).toISOString()
        : null;
      state.lastCheckSummary = matchedCount > 0
        ? `Checked ${rssItems.length} RSS releases across ${activeShows.length} shows: queued ${matchedCount} new episode(s).`
        : `Checked ${rssItems.length} RSS releases across ${activeShows.length} shows: all shows up to date.`;
      saveState();
      addLog(state.lastCheckSummary);

      return { ok: true, matchedCount, queued, summary: state.lastCheckSummary };
    } catch (err) {
      addLog(`Check error: ${err.message}`);
      state.lastCheckedAt = new Date().toISOString();
      state.lastCheckSummary = `Error: ${err.message}`;
      saveState();
      return { ok: false, error: err.message };
    } finally {
      isChecking = false;
    }
  }

  function configureSchedule() {
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    const intervalMin = Math.max(5, parseInt(state.config.intervalMinutes, 10) || 30);
    if (!state.config.enabled) {
      state.nextCheckAt = null;
      return;
    }
    state.nextCheckAt = new Date(Date.now() + intervalMin * 60 * 1000).toISOString();
    checkTimer = setInterval(() => {
      if (state.config.enabled && !isChecking) {
        addLog(`Running scheduled TV RSS check (every ${intervalMin}m)...`);
        runCheckNow().catch(() => {});
      }
    }, intervalMin * 60 * 1000);
  }

  // Poll in-flight downloader jobs every 45s
  pollTimer = setInterval(() => {
    pollInFlightJobs().catch(() => {});
  }, 45 * 1000);

  configureSchedule();

  // ---------- Express Endpoints ----------
  app.get('/api/auto-updater/status', (_req, res) => {
    const shows = getMonitoredShows().map(s => ({
      name: s.name,
      normName: s.normName,
      episodeCount: s.episodeCount,
      latestSeason: s.latestSeason,
      excluded: s.excluded
    }));
    const jfConfig = jellyfinChannels.getConfig();
    res.json({
      config: {
        ...state.config,
        hasDownloaderApiKey: Boolean(state.config.downloaderApiKey || envDownloaderKey)
      },
      isChecking,
      lastCheckedAt: state.lastCheckedAt,
      nextCheckAt: state.nextCheckAt,
      lastCheckSummary: state.lastCheckSummary,
      driveTvFolderConfigured: Boolean(jfConfig.driveTvFolderId),
      driveTvFolderName: jfConfig.driveTvFolderName || jfConfig.driveTvFolderId || '',
      monitoredShowsCount: shows.filter(s => !s.excluded).length,
      totalShowsCount: shows.length,
      shows,
      history: state.history.slice(0, 50),
      logs: logs.slice(-25)
    });
  });

  app.post('/api/auto-updater/config', (req, res) => {
    const body = req.body || {};
    const allowed = [
      'enabled', 'intervalMinutes', 'preferredQuality',
      'customRssUrl', 'tvServerUrl', 'tvServerToken',
      'downloaderUrl', 'downloaderApiKey',
      'transcodeBeforeUpload', 'autoRescanOnComplete'
    ];
    for (const k of allowed) {
      if (body[k] !== undefined) state.config[k] = body[k];
    }
    state.config.enabled = Boolean(state.config.enabled);
    state.config.intervalMinutes = Math.max(5, parseInt(state.config.intervalMinutes, 10) || 30);
    if (!['720p', '1080p', 'any'].includes(state.config.preferredQuality)) {
      state.config.preferredQuality = '720p';
    }
    saveState();
    configureSchedule();
    addLog(`Auto-updater ${state.config.enabled ? `enabled (every ${state.config.intervalMinutes}m, ${state.config.preferredQuality})` : 'paused'}.`);
    res.json({ ok: true, config: state.config, nextCheckAt: state.nextCheckAt });
  });

  app.post('/api/auto-updater/toggle-show', (req, res) => {
    const normName = normalizeWishTitle(req.body?.name || req.body?.normName || '');
    if (!normName) return res.status(400).json({ error: 'Missing show name' });
    const list = new Set((state.config.excludedShows || []).map(s => normalizeWishTitle(s)));
    if (list.has(normName)) {
      list.delete(normName);
    } else {
      list.add(normName);
    }
    state.config.excludedShows = Array.from(list);
    saveState();
    res.json({ ok: true, excluded: list.has(normName), excludedShows: state.config.excludedShows });
  });

  app.post('/api/auto-updater/check-now', async (_req, res) => {
    const result = await runCheckNow();
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  });

  app.delete('/api/auto-updater/history', (_req, res) => {
    state.history = [];
    saveState();
    res.json({ ok: true });
  });

  return { runCheckNow, pollInFlightJobs };
}
