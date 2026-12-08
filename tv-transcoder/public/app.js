const $ = (id) => document.getElementById(id);

let selectedFileId = null;

// ---------- Photoshop Sidebar Navigation ----------
const VIEW_META = {
  jellyfin: {
    title: 'Jellyfin Live TV',
    sub: '24/7 M3U tuner & XMLTV guide powered by tv-transcoder'
  },
  updater: {
    title: 'TV Auto-Updater',
    sub: 'Automatically monitors all TV shows in Drive via TV RSS and queues 720p episodes'
  },
  streams: {
    title: 'Active Streams',
    sub: 'Live Roku HLS sessions and Jellyfin Live TV tuners'
  },
  transcode: {
    title: 'Transcode & Jobs',
    sub: 'Manual Google Drive to HLS transcoding queue'
  },
  network: {
    title: 'Drive & Network',
    sub: 'Google Drive OAuth, local LAN IP, SSDP discovery & FFmpeg status'
  }
};

function switchView(viewId) {
  const target = VIEW_META[viewId] ? viewId : 'jellyfin';
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.view === target);
  });
  document.querySelectorAll('.view-panel').forEach(el => {
    el.classList.toggle('active', el.id === `view-${target}`);
  });
  if ($('topbarTitle')) $('topbarTitle').textContent = VIEW_META[target].title;
  if ($('topbarSub')) $('topbarSub').textContent = VIEW_META[target].sub;
  try { localStorage.setItem('tvTranscoderView', target); } catch (_) {}
}

document.querySelectorAll('.nav-item').forEach(el => {
  el.onclick = () => switchView(el.dataset.view);
});

if ($('sidebarAccountCard')) {
  $('sidebarAccountCard').onclick = () => switchView('network');
}

try {
  const saved = localStorage.getItem('tvTranscoderView');
  if (saved && VIEW_META[saved]) switchView(saved);
} catch (_) {}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

async function refreshAuth() {
  const s = await api('/api/auth/status');
  const el = $('authStatus');
  const dot = $('sidebarAccountDot');
  const titleEl = $('sidebarAccountTitle');
  const subEl = $('sidebarAccountSub');
  if (s.authenticated) {
    const email = s.user?.email || 'Google account';
    el.textContent = `Connected: ${email}`;
    $('loginBtn').style.display = 'none';
    $('logoutBtn').style.display = '';
    if (dot) dot.classList.add('connected');
    if (titleEl) titleEl.textContent = s.user?.name || 'Google Drive';
    if (subEl) subEl.textContent = email;
  } else if (s.configured) {
    el.textContent = 'Not connected. Click to connect Google Drive.';
    $('loginBtn').style.display = '';
    $('logoutBtn').style.display = 'none';
    if (dot) dot.classList.remove('connected');
    if (titleEl) titleEl.textContent = 'Google Drive';
    if (subEl) subEl.textContent = 'Click to connect';
  } else {
    el.textContent = 'Google OAuth not configured. Set GOOGLE_CLIENT_ID/SECRET in .env (or paste a public Drive file ID).';
    $('loginBtn').style.display = 'none';
    $('logoutBtn').style.display = 'none';
    if (dot) dot.classList.remove('connected');
    if (titleEl) titleEl.textContent = 'Google Drive';
    if (subEl) subEl.textContent = 'Not configured';
  }
}

$('loginBtn').onclick = () => { window.location.href = '/auth/google'; };
$('logoutBtn').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); refreshAuth(); };

function extractFileId(input) {
  input = (input || '').trim();
  const m = input.match(/\/d\/([a-zA-Z0-9_-]+)/) || input.match(/id=([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(input)) return input;
  return null;
}

$('loadFileBtn').onclick = async () => {
  const id = extractFileId($('fileId').value);
  if (!id) { $('fileInfo').textContent = 'Could not parse file ID.'; return; }
  selectedFileId = id;
  try {
    const f = await api('/api/drive/file/' + id);
    $('fileInfo').textContent = `${f.name} (${f.mimeType}, ${f.size ? Math.round(f.size/1024/1024)+'MB' : ''})`;
  } catch (e) {
    $('fileInfo').textContent = 'Could not load metadata (maybe not authenticated). File ID set: ' + id;
  }
};

$('browseBtn').onclick = async () => {
  const list = $('fileList');
  list.style.display = '';
  list.innerHTML = 'Loading...';
  try {
    const data = await api('/api/drive/files');
    if (!data.files || !data.files.length) { list.innerHTML = '<div class="file">No video files found.</div>'; return; }
    list.innerHTML = '';
    for (const f of data.files) {
      const div = document.createElement('div');
      div.className = 'file';
      div.textContent = `${f.name} (${Math.round((f.size||0)/1024/1024)}MB)`;
      div.onclick = () => {
        document.querySelectorAll('.file').forEach(x=>x.classList.remove('selected'));
        div.classList.add('selected');
        selectedFileId = f.id;
        $('fileId').value = f.id;
        $('fileInfo').textContent = `${f.name} (${f.mimeType})`;
      };
      list.appendChild(div);
    }
  } catch (e) {
    list.innerHTML = '<div class="file">Error: ' + e.message + '</div>';
  }
};

$('startBtn').onclick = async () => {
  const id = extractFileId($('fileId').value) || selectedFileId;
  if (!id) { alert('Select or enter a Google Drive file first.'); return; }
  const url = $('fileId').value.trim();
  const isUrl = url.startsWith('http') && !extractFileId(url);
  const body = {
    fileId: isUrl ? null : id,
    url: isUrl ? url : null,
    title: $('title').value.trim() || null,
    setting: $('setting').value,
  };
  try {
    await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    $('fileId').value = '';
    $('title').value = '';
    loadJobs();
  } catch (e) { alert('Failed: ' + e.message); }
};

async function loadJobs() {
  try {
    const data = await api('/api/jobs');
    if ($('navPillJobs')) $('navPillJobs').textContent = String((data.jobs || []).length);
    const container = $('jobs');
    container.innerHTML = '';
    if (!data.jobs.length) { container.innerHTML = '<p class="muted">No jobs yet.</p>'; return; }
    for (const j of data.jobs) {
      const div = document.createElement('div');
      div.className = 'job';
      const origin = location.origin;
      const streamUrl = origin + j.streamUrl;
      div.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>${escapeHtml(j.title)}</strong>
          <span class="badge ${j.status}">${j.status}</span>
        </div>
        <div class="muted">${j.setting} &middot; ${j.progress ? j.progress.toFixed(1) : 0}%${j.error ? ' &middot; ' + escapeHtml(j.error) : ''}</div>
        <div class="progress"><div style="width:${j.progress||0}%"></div></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="secondary" data-copy="${streamUrl}">Copy Stream URL</button>
          <button class="secondary" data-open="${streamUrl}">Open</button>
          <button class="danger" data-del="${j.id}">Delete</button>
        </div>
        <div class="muted" style="margin-top:6px;"><code>${streamUrl}</code></div>
      `;
      container.appendChild(div);
    }
    container.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy); b.textContent='Copied!'; setTimeout(()=>b.textContent='Copy Stream URL',1500); });
    container.querySelectorAll('[data-open]').forEach(b => b.onclick = () => window.open(b.dataset.open, '_blank'));
    container.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => { if (confirm('Delete job?')) { await api('/api/jobs/'+b.dataset.del, { method:'DELETE' }); loadJobs(); } });
  } catch (e) { console.error(e); }
}

function escapeHtml(s){ return String(s).replace(/[&<>"']/g, c=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

async function refreshHealth() {
  try {
    const h = await api('/api/health');
    const primary = (h.localIps && h.localIps.length) ? `http://${h.localIps[0]}:${h.port}` : `http://${location.hostname}:${h.port}`;
    if ($('localIpDisplay')) {
      const ips = (h.localIps && h.localIps.length) ? h.localIps.map(ip => `http://${ip}:${h.port}`).join(' | ') : primary;
      $('localIpDisplay').textContent = ips;
    }
    if ($('topbarIpPill')) {
      $('topbarIpPill').textContent = primary;
    }
    if ($('ffmpegHealthStatus')) {
      $('ffmpegHealthStatus').textContent = `${h.ffmpeg ? 'FFmpeg OK' : 'FFmpeg Missing'} · ${h.ffprobe ? 'FFprobe OK' : 'FFprobe Missing'}`;
    }
  } catch (_) {}
}

let lastRokuStreamsCount = 0;
let lastJfStreamsCount = 0;
function updateStreamsNavPill() {
  const pill = $('navPillStreams');
  if (!pill) return;
  const total = lastRokuStreamsCount + lastJfStreamsCount;
  pill.textContent = String(total);
  pill.classList.toggle('live', total > 0);
}

async function refreshActiveStreams() {
  try {
    const data = await api('/api/stream/drive-hls/status');
    lastRokuStreamsCount = (data.activeSessions || []).length;
    updateStreamsNavPill();
    const container = $('activeStreams');
    if (!container) return;
    if (!data.activeSessions || !data.activeSessions.length) {
      container.innerHTML = '<span class="muted">No active streams right now. Roku will appear here when playing.</span>';
      return;
    }
    let html = '';
    for (const s of data.activeSessions) {
      const activeFor = Math.round((Date.now() - s.startedAt) / 1000);
      html += `
        <div class="job" style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <strong>Google Drive Video (${escapeHtml(s.fileId)})</strong>
            <div class="muted">Offset: ${s.offset}s &middot; Active: ${activeFor}s &middot; Transcoding on this PC</div>
          </div>
          <div>
            <button class="danger" onclick="stopStream('${escapeHtml(s.fileId)}')">Stop Stream</button>
          </div>
        </div>
      `;
    }
    container.innerHTML = html;
  } catch (_) {}
}

window.stopStream = async (fileId) => {
  try {
    await api('/api/stream/drive-hls/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId })
    });
    refreshActiveStreams();
  } catch (e) { alert(e.message); }
};

refreshAuth();
refreshHealth();
refreshActiveStreams();
loadJobs();
setInterval(() => {
  loadJobs();
  refreshActiveStreams();
}, 3000);
setInterval(refreshHealth, 10000);

// ---------- Jellyfin Live TV Channels UI ----------
let jfConfigLoaded = false;

function updateJfSourceVisibility() {
  const mode = $('jfSourceMode')?.value || 'drive';
  if ($('jfDriveInputs')) $('jfDriveInputs').style.display = (mode === 'drive' || mode === 'both') ? '' : 'none';
  if ($('jfLocalInputs')) $('jfLocalInputs').style.display = (mode === 'local' || mode === 'both') ? '' : 'none';
}

function formatSecondsShort(sec) {
  sec = Math.max(0, parseInt(sec, 10) || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

async function refreshJellyfinChannels() {
  if (!$('jellyfinChannelsCard')) return;
  try {
    const data = await api('/api/jellyfin/channels');

    if ($('jfM3uUrl')) $('jfM3uUrl').textContent = data.m3uUrl || `${location.origin}/channels.m3u`;
    if ($('jfEpgUrl')) $('jfEpgUrl').textContent = data.epgUrl || `${location.origin}/epg.xml`;
    if ($('jfChannelCount')) $('jfChannelCount').textContent = `${(data.channels || []).length} channels (${data.totalVideos || 0} videos)`;
    if ($('navPillChannels')) $('navPillChannels').textContent = String((data.channels || []).length);
    lastJfStreamsCount = data.activeStreamsCount || 0;
    updateStreamsNavPill();
    if ($('jfActiveCount')) {
      $('jfActiveCount').textContent = `${data.activeStreamsCount || 0} active stream${data.activeStreamsCount === 1 ? '' : 's'}`;
      $('jfActiveCount').className = data.activeStreamsCount > 0 ? 'badge running' : 'badge';
    }
    if ($('jfActiveStreamsList')) {
      if (data.activeStreams && data.activeStreams.length > 0) {
        $('jfActiveStreamsList').innerHTML = data.activeStreams.map(s => {
          const activeFor = Math.round((Date.now() - s.startedAt) / 1000);
          return `
            <div class="job" style="display:flex; justify-content:space-between; align-items:center;">
              <div>
                <strong>Ch ${s.channelNumber} &middot; ${escapeHtml(s.channelName)}</strong>
                <div class="muted">${escapeHtml(s.currentTitle || 'Starting...')} &middot; ${escapeHtml(s.mode)} &middot; Active ${activeFor}s</div>
              </div>
              <span class="badge running">LIVE</span>
            </div>
          `;
        }).join('');
      } else {
        $('jfActiveStreamsList').innerHTML = '<span class="muted">No active Jellyfin Live TV streams right now.</span>';
      }
    }
    if ($('jfRotationTimer')) $('jfRotationTimer').textContent = `Next rotation: ${formatSecondsShort(data.nextRotationSeconds)}`;

    if (!jfConfigLoaded && data.config) {
      jfConfigLoaded = true;
      const c = data.config;
      if ($('jfSourceMode')) $('jfSourceMode').value = c.sourceMode || 'drive';
      if ($('jfStreamMode')) $('jfStreamMode').value = c.streamMode || 'DirectRemux';
      if ($('jfRotationHours')) $('jfRotationHours').value = String(c.rotationHours ?? 12);
      if ($('jfAutoScanHours')) $('jfAutoScanHours').value = String(c.autoScanHours ?? 6);
      if ($('jfBurstSeconds')) $('jfBurstSeconds').value = String(c.initialBurstSeconds ?? 15);
      if ($('jfDriveTvFolderId')) $('jfDriveTvFolderId').value = c.driveTvFolderId || '';
      if ($('jfDriveMoviesFolderId')) $('jfDriveMoviesFolderId').value = c.driveMoviesFolderId || '';
      if ($('jfDriveTvName')) $('jfDriveTvName').textContent = c.driveTvFolderName ? `(${c.driveTvFolderName})` : '';
      if ($('jfDriveMoviesName')) $('jfDriveMoviesName').textContent = c.driveMoviesFolderName ? `(${c.driveMoviesFolderName})` : '';
      if ($('jfTvShowsFolder')) $('jfTvShowsFolder').value = c.tvShowsFolder || '';
      if ($('jfMoviesFolder')) $('jfMoviesFolder').value = c.moviesFolder || '';
      updateJfSourceVisibility();
    }

    if ($('jfStatusMsg')) {
      if (data.isScanning && data.scanProgress) {
        const p = data.scanProgress;
        $('jfStatusMsg').textContent = `Scanning ${p.phase}: ${p.foldersScanned} folders, ${p.videosFound} videos (${p.currentFolder || ''})...`;
      } else if (data.isScanning) {
        $('jfStatusMsg').textContent = 'Scanning library...';
      }
    }

    const listEl = $('jfChannelsList');
    const emptyEl = $('jfChannelsEmpty');
    if (listEl) {
      if (data.channels && data.channels.length > 0) {
        if (emptyEl) emptyEl.style.display = 'none';
        listEl.style.display = '';
        listEl.innerHTML = data.channels.map(ch => `
          <div class="file" style="cursor:default; display:flex; justify-content:space-between; gap:12px; align-items:center;">
            <div style="min-width:0; flex:1;">
              <div><strong>${ch.number} &middot; ${escapeHtml(ch.name)}</strong> <span class="badge">${escapeHtml(ch.groupTitle)}</span> <span class="muted">(${ch.itemCount} items)</span></div>
              <div class="muted" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Now: ${escapeHtml(ch.nowPlaying || '—')}${ch.upNext ? ' &middot; Next: ' + escapeHtml(ch.upNext) : ''}</div>
            </div>
          </div>
        `).join('');
      } else {
        if (emptyEl) emptyEl.style.display = '';
        listEl.style.display = 'none';
      }
    }

    const logsEl = $('jfLogs');
    if (logsEl && data.logs && data.logs.length > 0) {
      logsEl.style.display = '';
      logsEl.textContent = data.logs.slice(-8).join('\n');
    }
  } catch (_) {}
}

if ($('jfSourceMode')) {
  $('jfSourceMode').onchange = updateJfSourceVisibility;
}

if ($('jfCopyM3uBtn')) {
  $('jfCopyM3uBtn').onclick = () => {
    navigator.clipboard.writeText($('jfM3uUrl').textContent);
    $('jfCopyM3uBtn').textContent = 'Copied!';
    setTimeout(() => { $('jfCopyM3uBtn').textContent = 'Copy M3U'; }, 1500);
  };
}

if ($('jfCopyEpgBtn')) {
  $('jfCopyEpgBtn').onclick = () => {
    navigator.clipboard.writeText($('jfEpgUrl').textContent);
    $('jfCopyEpgBtn').textContent = 'Copied!';
    setTimeout(() => { $('jfCopyEpgBtn').textContent = 'Copy XMLTV'; }, 1500);
  };
}

async function saveJfConfig() {
  const tvNameText = ($('jfDriveTvName')?.textContent || '').replace(/^\(|\)$/g, '').trim();
  const movNameText = ($('jfDriveMoviesName')?.textContent || '').replace(/^\(|\)$/g, '').trim();
  const body = {
    sourceMode: $('jfSourceMode').value,
    streamMode: $('jfStreamMode').value,
    rotationHours: parseInt($('jfRotationHours').value, 10) || 12,
    autoScanHours: parseInt($('jfAutoScanHours').value, 10) || 0,
    initialBurstSeconds: parseInt($('jfBurstSeconds').value, 10) || 15,
    driveTvFolderId: $('jfDriveTvFolderId').value.trim(),
    driveTvFolderName: tvNameText,
    driveMoviesFolderId: $('jfDriveMoviesFolderId').value.trim(),
    driveMoviesFolderName: movNameText,
    tvShowsFolder: $('jfTvShowsFolder').value.trim(),
    moviesFolder: $('jfMoviesFolder').value.trim()
  };
  await api('/api/jellyfin/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

if ($('jfSaveBtn')) {
  $('jfSaveBtn').onclick = async () => {
    try {
      await saveJfConfig();
      $('jfStatusMsg').textContent = 'Settings saved.';
      refreshJellyfinChannels();
    } catch (e) {
      $('jfStatusMsg').textContent = 'Save failed: ' + e.message;
    }
  };
}

if ($('jfRescanBtn')) {
  $('jfRescanBtn').onclick = async () => {
    try {
      $('jfRescanBtn').disabled = true;
      $('jfStatusMsg').textContent = 'Saving & starting scan...';
      await saveJfConfig();
      const res = await api('/api/jellyfin/rescan', { method: 'POST' });
      $('jfStatusMsg').textContent = `Scan complete: ${res.channelsCount} channels (${res.videosCount} videos).`;
      refreshJellyfinChannels();
    } catch (e) {
      $('jfStatusMsg').textContent = 'Scan failed: ' + e.message;
    } finally {
      $('jfRescanBtn').disabled = false;
    }
  };
}

if ($('jfShuffleBtn')) {
  $('jfShuffleBtn').onclick = async () => {
    try {
      const res = await api('/api/jellyfin/shuffle', { method: 'POST' });
      $('jfStatusMsg').textContent = `Schedule shuffled (seed #${res.manualSeedOffset}). Refresh Guide Data in Jellyfin.`;
      refreshJellyfinChannels();
    } catch (e) {
      $('jfStatusMsg').textContent = 'Shuffle failed: ' + e.message;
    }
  };
}

let jfFolderTrail = [{ id: '', name: 'My Drive' }];

async function loadJfDriveFoldersAt(trail) {
  const picker = $('jfDriveFolderPicker');
  if (!picker) return;
  jfFolderTrail = trail;
  const current = trail[trail.length - 1];
  picker.style.display = '';
  picker.innerHTML = `<div class="file">Loading folders in ${escapeHtml(current.name)}...</div>`;

  try {
    const qs = current.id ? `?parentId=${encodeURIComponent(current.id)}` : '';
    const data = await api('/api/jellyfin/drive-folders' + qs);
    picker.innerHTML = '';

    // Breadcrumb + Up navigation bar
    const nav = document.createElement('div');
    nav.className = 'file';
    nav.style.display = 'flex';
    nav.style.justifyContent = 'space-between';
    nav.style.alignItems = 'center';
    nav.style.gap = '8px';
    nav.style.background = '#161920';
    nav.style.cursor = 'default';

    const crumbsHtml = trail.map((c, idx) =>
      `<a href="#" data-crumb="${idx}" style="color:#60a5fa; text-decoration:none; font-weight:${idx === trail.length - 1 ? '700' : '400'};">${escapeHtml(c.name)}</a>`
    ).join(' <span class="muted">/</span> ');

    nav.innerHTML = `
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0;">
        ${trail.length > 1 ? '<button class="secondary" style="padding:3px 8px; font-size:12px;" data-nav-up="1">⬆ Up</button>' : ''}
        <span style="font-size:13px;">${crumbsHtml}</span>
      </div>
      ${current.id ? `
        <span style="display:flex; gap:6px; flex-shrink:0;">
          <button class="secondary" style="padding:3px 8px; font-size:11.5px;" data-set-tv="${escapeHtml(current.id)}" data-name="${escapeHtml(current.name)}">Use This for TV</button>
          <button class="secondary" style="padding:3px 8px; font-size:11.5px;" data-set-mov="${escapeHtml(current.id)}" data-name="${escapeHtml(current.name)}">Use This for Movies</button>
        </span>
      ` : ''}
    `;
    picker.appendChild(nav);

    const upBtn = nav.querySelector('[data-nav-up]');
    if (upBtn) {
      upBtn.onclick = (e) => {
        e.stopPropagation();
        loadJfDriveFoldersAt(trail.slice(0, -1));
      };
    }
    nav.querySelectorAll('[data-crumb]').forEach(a => {
      a.onclick = (e) => {
        e.preventDefault();
        const idx = parseInt(a.dataset.crumb, 10);
        loadJfDriveFoldersAt(trail.slice(0, idx + 1));
      };
    });

    if (!data.folders || !data.folders.length) {
      const empty = document.createElement('div');
      empty.className = 'file muted';
      empty.style.cursor = 'default';
      empty.textContent = 'No subfolders inside this folder.';
      picker.appendChild(empty);
    } else {
      for (const f of data.folders) {
        const row = document.createElement('div');
        row.className = 'file';
        row.style.display = 'flex';
        row.style.justifyContent = 'space-between';
        row.style.alignItems = 'center';
        row.style.gap = '8px';
        row.innerHTML = `
          <span style="flex:1; min-width:0; cursor:pointer;" data-open-id="${escapeHtml(f.id)}" data-open-name="${escapeHtml(f.name)}" title="Click to open subfolder">
            📁 <strong>${escapeHtml(f.name)}</strong> <span class="muted">(${escapeHtml(f.id)})</span>
          </span>
          <span style="display:flex; gap:6px; flex-shrink:0;">
            <button class="secondary" style="padding:4px 8px; font-size:12px;" data-open-id="${escapeHtml(f.id)}" data-open-name="${escapeHtml(f.name)}">Open ▸</button>
            <button class="secondary" style="padding:4px 8px; font-size:12px;" data-set-tv="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Set as TV Shows</button>
            <button class="secondary" style="padding:4px 8px; font-size:12px;" data-set-mov="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Set as Movies</button>
          </span>
        `;
        picker.appendChild(row);
      }
    }

    picker.querySelectorAll('[data-open-id]').forEach(el => {
      el.onclick = (e) => {
        e.stopPropagation();
        loadJfDriveFoldersAt([...trail, { id: el.dataset.openId, name: el.dataset.openName }]);
      };
    });
    picker.querySelectorAll('[data-set-tv]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        $('jfDriveTvFolderId').value = btn.dataset.setTv;
        $('jfDriveTvName').textContent = `(${btn.dataset.name})`;
        $('jfStatusMsg').textContent = `Selected "${btn.dataset.name}" for TV Shows. Click Rescan Library.`;
      };
    });
    picker.querySelectorAll('[data-set-mov]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        $('jfDriveMoviesFolderId').value = btn.dataset.setMov;
        $('jfDriveMoviesName').textContent = `(${btn.dataset.name})`;
        $('jfStatusMsg').textContent = `Selected "${btn.dataset.name}" for Movies. Click Rescan Library.`;
      };
    });
  } catch (e) {
    picker.innerHTML = `<div class="file">Error: ${escapeHtml(e.message)}</div>`;
  }
}

if ($('jfBrowseDriveFoldersBtn')) {
  $('jfBrowseDriveFoldersBtn').onclick = () => {
    loadJfDriveFoldersAt([{ id: '', name: 'My Drive' }]);
  };
}

refreshJellyfinChannels();
setInterval(refreshJellyfinChannels, 5000);

// ---------- TV Show Auto-Updater UI ----------
let auConfigLoaded = false;

async function refreshAutoUpdater() {
  if (!$('view-updater')) return;
  try {
    const data = await api('/api/auto-updater/status');
    const cfg = data.config || {};

    if (!auConfigLoaded) {
      auConfigLoaded = true;
      if ($('auEnabled')) $('auEnabled').checked = Boolean(cfg.enabled);
      if ($('auIntervalMinutes')) $('auIntervalMinutes').value = String(cfg.intervalMinutes ?? 30);
      if ($('auPreferredQuality')) $('auPreferredQuality').value = cfg.preferredQuality || '720p';
      if ($('auDownloaderUrl')) $('auDownloaderUrl').value = cfg.downloaderUrl || '';
      if ($('auDownloaderKey')) $('auDownloaderKey').value = cfg.downloaderApiKey || '';
      if ($('auCustomRssUrl')) $('auCustomRssUrl').value = cfg.customRssUrl || '';
      if ($('auTranscodeBeforeUpload')) $('auTranscodeBeforeUpload').checked = cfg.transcodeBeforeUpload !== false;
      if ($('auAutoRescan')) $('auAutoRescan').checked = cfg.autoRescanOnComplete !== false;
    }

    const pill = $('navPillUpdater');
    if (pill) {
      pill.textContent = cfg.enabled ? `${data.monitoredShowsCount || 0}` : 'OFF';
      pill.classList.toggle('live', Boolean(cfg.enabled));
    }

    if ($('auShowsBadge')) {
      $('auShowsBadge').textContent = `${data.monitoredShowsCount || 0} / ${data.totalShowsCount || 0} shows monitored`;
    }
    if ($('auNextCheckBadge')) {
      if (data.isChecking) {
        $('auNextCheckBadge').textContent = 'Checking RSS...';
        $('auNextCheckBadge').className = 'badge running';
      } else if (cfg.enabled && data.nextCheckAt) {
        const mins = Math.max(1, Math.round((Date.parse(data.nextCheckAt) - Date.now()) / 60000));
        $('auNextCheckBadge').textContent = `Next check: ${mins}m`;
        $('auNextCheckBadge').className = 'badge completed';
      } else {
        $('auNextCheckBadge').textContent = 'Paused';
        $('auNextCheckBadge').className = 'badge';
      }
    }

    if ($('auStatusMsg') && data.lastCheckSummary) {
      const when = data.lastCheckedAt ? new Date(data.lastCheckedAt).toLocaleTimeString() : '';
      $('auStatusMsg').textContent = `${when ? `[${when}] ` : ''}${data.lastCheckSummary}`;
    }

    const showsList = $('auShowsList');
    const showsEmpty = $('auShowsEmpty');
    if (showsList) {
      if (data.shows && data.shows.length > 0) {
        if (showsEmpty) showsEmpty.style.display = 'none';
        showsList.style.display = '';
        showsList.innerHTML = data.shows.map(s => `
          <div class="file" style="cursor:default; display:flex; justify-content:space-between; align-items:center; gap:10px;">
            <div style="min-width:0; flex:1;">
              <strong>${escapeHtml(s.name)}</strong>
              <span class="muted">&middot; ${s.episodeCount} ep${s.episodeCount === 1 ? '' : 's'}${s.latestSeason ? ` (up to S${String(s.latestSeason).padStart(2, '0')})` : ''}</span>
            </div>
            <button class="${s.excluded ? 'secondary' : ''}" style="padding:3px 9px; font-size:11.5px;" data-toggle-show="${escapeHtml(s.normName)}">
              ${s.excluded ? 'Paused' : 'Monitoring'}
            </button>
          </div>
        `).join('');
        showsList.querySelectorAll('[data-toggle-show]').forEach(btn => {
          btn.onclick = async () => {
            await api('/api/auto-updater/toggle-show', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ normName: btn.dataset.toggleShow })
            });
            refreshAutoUpdater();
          };
        });
      } else {
        if (showsEmpty) showsEmpty.style.display = '';
        showsList.style.display = 'none';
      }
    }

    const histEl = $('auHistoryList');
    if (histEl) {
      if (data.history && data.history.length > 0) {
        histEl.innerHTML = data.history.map(h => {
          const stClass = h.status === 'completed' ? 'completed' : (h.status === 'error' ? 'failed' : 'running');
          const pct = h.status === 'uploading' && h.uploadPercent != null
            ? ` (${Math.round(h.uploadPercent)}%)`
            : (h.status === 'downloading' && h.downloadPercent != null ? ` (${Math.round(h.downloadPercent)}%)` : '');
          return `
            <div class="job" style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
              <div style="min-width:0; flex:1;">
                <strong>${escapeHtml(h.showName)} &middot; ${escapeHtml(h.epKey)}</strong>
                <span class="badge">${escapeHtml(h.quality || '720p')}</span>
                <div class="muted" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(h.releaseTitle)}${h.error ? ' · ' + escapeHtml(h.error) : ''}</div>
              </div>
              <span class="badge ${stClass}">${escapeHtml(h.status || 'queued')}${pct}</span>
            </div>
          `;
        }).join('');
      } else {
        histEl.innerHTML = '<span class="muted">No automatic downloads queued yet.</span>';
      }
    }

    const logsEl = $('auLogs');
    if (logsEl && data.logs && data.logs.length > 0) {
      logsEl.style.display = '';
      logsEl.textContent = data.logs.slice(-10).join('\n');
    }
  } catch (_) {}
}

async function saveAutoUpdaterConfig() {
  const body = {
    enabled: Boolean($('auEnabled')?.checked),
    intervalMinutes: parseInt($('auIntervalMinutes')?.value, 10) || 30,
    preferredQuality: $('auPreferredQuality')?.value || '720p',
    downloaderUrl: ($('auDownloaderUrl')?.value || '').trim(),
    downloaderApiKey: ($('auDownloaderKey')?.value || '').trim(),
    customRssUrl: ($('auCustomRssUrl')?.value || '').trim(),
    transcodeBeforeUpload: Boolean($('auTranscodeBeforeUpload')?.checked),
    autoRescanOnComplete: Boolean($('auAutoRescan')?.checked)
  };
  await api('/api/auto-updater/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

if ($('auSaveBtn')) {
  $('auSaveBtn').onclick = async () => {
    try {
      await saveAutoUpdaterConfig();
      $('auStatusMsg').textContent = 'Auto-updater settings saved.';
      refreshAutoUpdater();
    } catch (e) {
      $('auStatusMsg').textContent = 'Save failed: ' + e.message;
    }
  };
}

if ($('auCheckNowBtn')) {
  $('auCheckNowBtn').onclick = async () => {
    try {
      $('auCheckNowBtn').disabled = true;
      $('auStatusMsg').textContent = 'Saving & checking TV RSS feeds...';
      await saveAutoUpdaterConfig();
      const res = await api('/api/auto-updater/check-now', { method: 'POST' });
      $('auStatusMsg').textContent = res.summary || 'Check complete.';
      refreshAutoUpdater();
    } catch (e) {
      $('auStatusMsg').textContent = 'Check failed: ' + e.message;
    } finally {
      $('auCheckNowBtn').disabled = false;
    }
  };
}

if ($('auClearHistoryBtn')) {
  $('auClearHistoryBtn').onclick = async () => {
    await api('/api/auto-updater/history', { method: 'DELETE' });
    refreshAutoUpdater();
  };
}

refreshAutoUpdater();
setInterval(refreshAutoUpdater, 8000);
