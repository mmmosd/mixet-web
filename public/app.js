const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = {
  authenticated: false,
  cloud: null,
  folderData: null,
  activeFolderId: null,
  addTab: 'links',
  uploading: false,
  pollTimer: null,
  searchText: '',
  pendingFiles: [],
  playQueue: [],
  playIndex: -1,
  playingFileId: null,
  shuffle: false,
  repeat: 'off',
  lastVolume: 0.8,
  dragging: false,
  pointerDown: false,
  rendered: {},
  sort: { key: 'default', dir: 1 },
  recommend: { folderId: null, items: [], loading: false, error: '', reason: '', added: new Set() },
  search: { items: [], loading: false, error: '', done: false, added: new Set() },
  view: 'home',
  lastFolderId: null,
  pageSearch: { query: '', type: 'all', items: [], loading: false, error: '', done: false, added: new Set(),
    albums: { query: '', items: [], loading: false, error: '' }, artists: { query: '', items: [], loading: false, error: '' } },
  artist: null,
  discover: { genres: [], genreId: '', items: [], loading: false, error: '', list: null }
};


const ICONS = {
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18.5a3.5 3.5 0 1 1-2-3.16V4.5l12-2v12a3.5 3.5 0 1 1-2-3.16V6.86l-8 1.33z"/></svg>',
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.7a.7.7 0 0 1 1.05-.6l10.6 6.3a.7.7 0 0 1 0 1.2L4.05 14.9A.7.7 0 0 1 3 14.3z"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.7 1a.7.7 0 0 0-.7.7v12.6a.7.7 0 0 0 .7.7h2.6a.7.7 0 0 0 .7-.7V1.7a.7.7 0 0 0-.7-.7zm8 0a.7.7 0 0 0-.7.7v12.6a.7.7 0 0 0 .7.7h2.6a.7.7 0 0 0 .7-.7V1.7a.7.7 0 0 0-.7-.7z"/></svg>',
  playBig: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 3h2v10.2l3.6-3.6 1.4 1.4-6 6-6-6 1.4-1.4 3.6 3.6zM4 19h16v2H4z"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3h11a2 2 0 0 1 2 2v11h-2V5H8zM5 7h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zm0 2v10h10V9z"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15.6 3.6 4.8 4.8L9 19.8H4.2V15zm0 2.8L6.2 15.8v2h2l9.4-9.4z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4zM6 9h12l-1 12H7zm2.2 2 .7 8h6.2l.7-8z"/></svg>',
  external: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7h-2V6.4l-8.3 8.3-1.4-1.4L17.6 5H14zM5 5h6v2H7v10h10v-4h2v6H5z"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  grip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v2H4zm0 4h16v2H4zm0 4h16v2H4z"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.3 2.2 8 6.9l4.7-4.7 1.1 1.1L9.1 8l4.7 4.7-1.1 1.1L8 9.1l-4.7 4.7-1.1-1.1L6.9 8 2.2 3.3z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10zM11 1h2v3h-2zm0 19h2v3h-2zM1 11h3v2H1zm19 0h3v2h-3zM4.2 2.8l2.1 2.1-1.4 1.4-2.1-2.1zm14.9 14.9 2.1 2.1-1.4 1.4-2.1-2.1zM2.8 19.8l2.1-2.1 1.4 1.4-2.1 2.1zM17.7 4.9l2.1-2.1 1.4 1.4-2.1 2.1z"/></svg>',
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>',
  volume: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.74 2.13A.75.75 0 0 1 10.5 2.8v10.4a.75.75 0 0 1-1.18.62L5.6 11H2.75A1.75 1.75 0 0 1 1 9.25v-2.5C1 5.78 1.78 5 2.75 5H5.6l3.72-2.82a.75.75 0 0 1 .42-.05zM12.2 4.6a4.5 4.5 0 0 1 0 6.8l-.98-1.13a3 3 0 0 0 0-4.54z"/></svg>',
  muted: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.74 2.13A.75.75 0 0 1 10.5 2.8v10.4a.75.75 0 0 1-1.18.62L5.6 11H2.75A1.75 1.75 0 0 1 1 9.25v-2.5C1 5.78 1.78 5 2.75 5H5.6l3.72-2.82a.75.75 0 0 1 .42-.05zM12 5.9l1.5 1.5L15 5.9l.9.9-1.5 1.5 1.5 1.5-.9.9-1.5-1.5-1.5 1.5-.9-.9 1.5-1.5-1.5-1.5z"/></svg>'
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / (1024 ** i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function formatDuration(value) {
  const seconds = Math.floor(Number(value));
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes}:${String(rest).padStart(2, '0')}`;
}
function totalDurationLabel(files) {
  const seconds = files.reduce((sum, file) => sum + (Number(file.duration) || 0), 0);
  if (!seconds) return '';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours ? `${hours}시간 ${minutes}분` : `${minutes}분`;
}
function failedMetadataLine(item) {
  const parts = [];
  if (item.platform) parts.push(item.platform);
  if (Number(item.playlistIndex) > 0) parts.push(`#${item.playlistIndex}`);
  if (item.artist) parts.push(item.artist);
  const duration = formatDuration(item.duration);
  if (duration) parts.push(duration);
  return parts.join(' · ');
}
function friendlyUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^www\./, '')}${parsed.pathname}`.slice(0, 150);
  } catch { return String(url || '').slice(0, 150); }
}
// action: { label, run } adds a button (e.g. undo) and keeps the toast up longer.
function toast(message, type = 'success', action = null) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => { el.remove(); action.run(); });
    el.append(button);
  }
  $('#toastRegion').append(el);
  setTimeout(() => el.remove(), action ? 8000 : 4000);
}
function coverThumb(urls, className = '') {
  const list = urls.filter(Boolean);
  // No referrer: some image hosts (YouTube channel pictures) refuse requests coming from other sites.
  if (list.length >= 4) return `<div class="thumb mosaic ${className}">${list.slice(0, 4).map(url => `<img src="${escapeHtml(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">`).join('')}</div>`;
  if (list.length) return `<div class="thumb ${className}"><img src="${escapeHtml(list[0])}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>`;
  return `<div class="thumb ${className}">${ICONS.note}</div>`;
}
// An uploaded mixset cover wins; otherwise a mosaic of the first track covers.
function folderCoverUrls(folder) {
  if (folder.coverUrl) return [folder.coverUrl];
  if (folder.coverFileUrls) return folder.coverFileUrls;
  return (folder.coverFileIds || []).map(id => `/api/files/${encodeURIComponent(id)}/cover`);
}
function setSliderFill(slider) {
  const min = Number(slider.min) || 0;
  const max = Number(slider.max) || 1;
  slider.style.setProperty('--p', `${((Number(slider.value) - min) / (max - min)) * 100}%`);
}

/* ---------- Theme ---------- */
function applyTheme(theme, persist = true) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = normalized;
  $('meta[name="theme-color"]')?.setAttribute('content', normalized === 'dark' ? '#0d0d12' : '#ebebf1');
  const button = $('#themeToggle');
  button.innerHTML = normalized === 'dark' ? ICONS.sun : ICONS.moon;
  const label = normalized === 'dark' ? '라이트 모드' : '다크 모드';
  button.title = label;
  button.setAttribute('aria-label', label);
  if (persist) {
    try { localStorage.setItem('mixet-theme', normalized); } catch { /* storage may be disabled */ }
  }
}
function initTheme() {
  let stored = '';
  try { stored = localStorage.getItem('mixet-theme') || ''; } catch { /* storage may be disabled */ }
  applyTheme(stored || 'dark', false);
}

/* ---------- API & session ---------- */
/* The server sits behind a Cloudflare tunnel: while it restarts or the tunnel reconnects, requests come
   back as 502 (the tunnel cannot reach the server) or 530 (Cloudflare error 1033: the tunnel is down),
   and briefly 503/504. Those requests never reached the server, so they are sent again (for up to about
   40 seconds, with a notice), instead of failing whatever the user was doing. A request that may have
   reached it (a timeout, a dropped connection) is repeated only when repeating it is harmless. */
const TUNNEL_DOWN = new Set([502, 530]);
const MAYBE_DOWN = new Set([503, 504, 520, 521, 522, 523, 524]);
let reconnectNotice = 0;
function showReconnecting(on) {
  reconnectNotice = Math.max(0, reconnectNotice + (on ? 1 : -1));
  let banner = $('#reconnectBanner');
  if (!banner && reconnectNotice) {
    banner = document.createElement('div');
    banner.id = 'reconnectBanner';
    banner.className = 'reconnect-banner';
    banner.setAttribute('role', 'status');
    banner.textContent = '서버 연결이 잠시 끊겼습니다. 다시 연결하는 중…';
    document.body.append(banner);
  }
  if (banner) banner.hidden = !reconnectNotice;
}
async function fetchRetrying(url, opts) {
  const repeatable = !opts.method || ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH'].includes(String(opts.method).toUpperCase());
  const started = Date.now();
  let waiting = false;
  try {
    for (let attempt = 0; ; attempt += 1) {
      let response = null;
      try {
        response = await fetch(url, opts);
      } catch (error) {
        if (!repeatable || Date.now() - started > 40000) throw new Error('서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.');
      }
      if (response && !TUNNEL_DOWN.has(response.status) && !(repeatable && MAYBE_DOWN.has(response.status))) return response;
      if (Date.now() - started > 40000) return response || fetch(url, opts);
      if (!waiting) { waiting = true; showReconnecting(true); }
      await new Promise(resolve => setTimeout(resolve, Math.min(5000, 600 * 2 ** attempt)));
    }
  } finally {
    if (waiting) showReconnecting(false);
  }
}
async function api(url, options = {}) {
  const opts = { credentials: 'same-origin', ...options, headers: { ...(options.headers || {}) } };
  if (opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const response = await fetchRetrying(url, opts);
  let data = {};
  try { data = await response.json(); } catch { /* empty response */ }
  if (response.status === 401 && url !== '/api/login') showLogin();
  if (!response.ok) throw new Error(data.error || (TUNNEL_DOWN.has(response.status) || MAYBE_DOWN.has(response.status) ? '서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.' : `요청 실패 (${response.status})`));
  return data;
}

function showLogin(message = '') {
  if (!$('#playerBar').hidden) closePlayer();
  state.authenticated = false;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.syncFeed?.close();
  state.syncFeed = null;
  $('#appView').hidden = true;
  $('#loginView').hidden = false;
  $('#loginError').textContent = message;
  $('#loginPassword').value = '';
  setTimeout(() => $('#loginPassword')?.focus(), 0);
}
function showAuthenticated() {
  state.authenticated = true;
  $('#loginView').hidden = true;
  $('#appView').hidden = false;
  if (!state.pollTimer) state.pollTimer = setInterval(pollRefresh, 2500);
  if (!window.mixetDesktop && !state.syncFeed) {
    state.syncFeed = new EventSource('/api/sync/events');
    state.syncFeed.addEventListener('sync', requestSyncRefresh);
  }
}
async function checkSession() {
  initTheme();
  try {
    const session = await (await fetchRetrying('/api/session', { credentials: 'same-origin' })).json();
    if (!session.authenticated) return showLogin();
    showAuthenticated();
    // Opened on a mixset's address: load that mixset straight away, without showing Home first.
    const route = parseRoute();
    if (route.view === 'folder') {
      state.view = 'folder';
      state.activeFolderId = route.id;
    }
    await refreshAll();
    await applyRoute();
  } catch (error) { showLogin(error.message || ''); }
}

async function refreshAll() {
  if (!state.authenticated) return;
  const id = state.activeFolderId;
  const folderRequest = id && api(`/api/folders/${encodeURIComponent(id)}`).then(data => ({ data }), error => ({ error }));
  const cloud = await api(desktop.info?.trackInventory ? '/api/cloud?desktopSync=1' : '/api/cloud');
  state.cloud = cloud;
  if (id && state.activeFolderId === id) {
    if (!cloud.folders.some(folder => folder.id === id) && !desktop.offlineShown && !cloud.offline) {
      const local = localItemOf(id);
      state.activeFolderId = null;
      state.folderData = null;
      if (state.view === 'folder') navigate(local?.count ? `#/local/${encodeURIComponent(local.name)}` : '#/', { replace: true });
    } else {
      const result = await folderRequest;
      if (state.activeFolderId === id) {
        if (result.error) throw result.error;
        state.folderData = result.data;
      }
    }
  }
  renderApp();
  refreshPlayingMetadata();
  if (pcTrackSource() !== desktop.trackSnapshot?.name) void refreshPcTracks();
}
function anyModalOpen() { return $$('.modal').some(modal => !modal.hidden); }
// One poll at a time (while the server is unreachable a poll waits for it instead of piling up).
let polling = false;
let syncRefreshTimer = null;
let syncRefreshPending = false;
function requestSyncRefresh() {
  if (!state.authenticated || syncRefreshTimer) return;
  if (polling) { syncRefreshPending = true; return; }
  syncRefreshTimer = setTimeout(() => {
    syncRefreshTimer = null;
    void pollRefresh();
  }, 60);
}
async function pollRefresh() {
  if (polling || !state.authenticated || state.dragging || state.pointerDown || anyModalOpen() || document.hidden) return;
  polling = true;
  try { await refreshAll(); } catch { /* retried on the next poll */ }
  finally {
    polling = false;
    if (syncRefreshPending) { syncRefreshPending = false; requestSyncRefresh(); }
  }
}

/* ---------- Rendering ---------- */
// Each region is replaced only when its data changed. Re-creating rows on every poll used to swallow
// clicks that landed during a re-render (the cause of "play does nothing").
function renderIfChanged(key, signature, render) {
  if (state.rendered[key] === signature) return false;
  state.rendered[key] = signature;
  render();
  return true;
}

function renderApp() {
  if (!state.cloud) return;
  renderSidebar();
  const view = state.view === 'folder' && state.folderData ? 'folder'
    : ['search', 'discover', 'discoverList', 'artist', 'trash'].includes(state.view) ? state.view : 'home';
  $('#artistView').hidden = view !== 'artist';
  $('#trashView').hidden = view !== 'trash';
  $('#dashboardView').hidden = view !== 'home';
  $('#folderView').hidden = view !== 'folder';
  $('#searchView').hidden = view !== 'search';
  $('#discoverView').hidden = view !== 'discover' && view !== 'discoverList';
  $('#discoverGenres').hidden = view !== 'discover';
  $('#discoverList').hidden = view !== 'discoverList';
  if (view === 'folder') renderFolder();
  else if (view === 'home') renderDashboard();
}

function renderSidebar() {
  const folders = state.cloud.folders || [];
  // Desktop app: where each mixset stands against the PC library (desktop.js), shown next to its count.
  const local = typeof desktopMixsets === 'function' ? desktopMixsets(folders) : null;
  renderIfChanged('sidebar', JSON.stringify([folders, state.activeFolderId, local?.signature]), () => {
    $('#sidebarFolders').innerHTML = folders.map(folder => `
      <button class="library-item ${folder.id === state.activeFolderId ? 'active' : ''}" data-action="open-folder" data-id="${escapeHtml(folder.id)}" title="${escapeHtml(folder.name)}">
        ${coverThumb(folderCoverUrls(folder).slice(0, 1))}
        <span class="text"><span class="name">${escapeHtml(folder.name)}</span><br><span class="sub">${folder.fileCount}곡${local?.short(folder) ? ` · <span class="sync-note ${local.tone(folder)}">${escapeHtml(local.short(folder))}</span>` : ''}</span></span>
      </button>`).join('');
  });
  $('#navHome').classList.toggle('active', state.view === 'home');
  $('#navSearch').classList.toggle('active', state.view === 'search');
  $('#navTrash').classList.toggle('active', state.view === 'trash');
  $('#navDiscover').classList.toggle('active', state.view === 'discover' || state.view === 'discoverList');
  $('#storageText').textContent = `${state.cloud.storage.usedLabel} / ${state.cloud.storage.limitLabel}`;
  $('#storageBar').style.width = `${state.cloud.storage.percent}%`;
}

function renderDashboard() {
  const folders = state.cloud.folders || [];
  // Desktop app: server mixsets and the PC library on one page (desktop.js): each card says whether the
  // mixset is on this PC and uploaded; mixsets only on the PC follow as their own cards.
  const local = typeof desktopMixsets === 'function' ? desktopMixsets(folders) : null;
  renderIfChanged('grid', JSON.stringify([folders, local?.signature]), () => {
    $('#folderGrid').innerHTML = folders.map(folder => `
      <div class="card${local ? ` ${local.cardClass(folder)}` : ''}" data-action="open-folder" data-id="${escapeHtml(folder.id)}" role="button" tabindex="0">
        <div class="card-art">
          ${coverThumb(folderCoverUrls(folder))}
          ${folder.fileCount ? `<button class="play-button" data-action="play-folder" data-id="${escapeHtml(folder.id)}" title="재생" aria-label="${escapeHtml(folder.name)} 재생">${ICONS.playBig}</button>` : ''}
          ${local ? local.badge(folder) : ''}
        </div>
        <div class="card-title">${escapeHtml(folder.name)}</div>
        <div class="card-sub">${folder.fileCount}곡${folder.activeCount ? ` · 다운로드 중` : ''}${folder.failedCount ? ` · 실패 ${folder.failedCount}` : ''}</div>
        ${local ? local.actions(folder) : ''}
      </div>`).join('') + (local ? local.localOnlyCards() : '');
    $('#emptyFolders').hidden = folders.length !== 0 || Boolean(local?.hasLocalOnly);
    local?.afterRender();
  });
  if (local) local.renderHead();
}

function renderFolder() {
  const data = state.folderData;
  const folder = data.folder;
  const shown = filesWithPcTracks(data);
  const count = shown.length;
  const bytes = shown.reduce((sum, file) => sum + (file.size || 0), 0);
  $('#folderView').classList.toggle('pc-only-folder', Boolean(folder.localOnly || data.pcFallback));
  $('#pcSyncFilter').hidden = !desktop.info?.trackInventory || !desktop.info.libraryPath;
  $('#folderArt').disabled = Boolean(folder.localOnly);
  $('#pcOpenMixset').hidden = !desktop.bridge?.openMixsetFolder && !folder.localOnly;
  const upload = $('#pcUploadMixset');
  upload.hidden = !folder.localOnly || !desktop.info?.serverUrl;
  upload.dataset.name = folder.name;
  upload.disabled = desktop.jobs.get(folder.name)?.status === 'uploading' || desktop.jobs.get(folder.name)?.status === 'queued';
  if (folder.localOnly) $('#recommendSection').hidden = true;
  // Mix mode: the length of the whole mix, not the sum of the tracks.
  const mixLength = folder.mix?.enabled && !state.searchText.trim() ? mixTimes(visibleFiles().filter(file => file.duration)).total : null;
  const pcWarning = desktop.scanError || (pcTrackSource(folder) && desktop.trackError?.name === pcTrackSource(folder) ? desktop.trackError.message : '');
  const subtitle = [`${count}곡`, pcWarning || (data.pcFallback ? '오프라인 · PC 파일 표시 중' : ''), mixLength != null ? `믹스 ${totalDurationLabel([{ duration: mixLength }])}` : totalDurationLabel(shown), formatBytes(bytes),
    folder.storing ? `업로드 정리 중 ${folder.storing}곡` : '', folder.analyzingCount ? `BPM·키 분석 중 ${folder.analyzingCount}곡` : '', folder.mixAnalyzing ? `곡 분석 중 ${folder.mixAnalyzing}곡` : '', folder.failedCount ? `다운로드 실패 ${folder.failedCount}곡` : '']
    .filter(Boolean).join(' · ');
  const coverUrls = folderCoverUrls(folder);
  renderIfChanged('folderHead', JSON.stringify([folder.id, folder.name, coverUrls, subtitle]), () => {
    $('#folderTitle').textContent = folder.name;
    $('#folderSubtitle').textContent = subtitle;
    $('#folderArt').innerHTML = `${coverThumb(coverUrls)}<span class="folder-art-edit">커버 변경</span>`;
    $('[data-action="remove-cover"]').hidden = !folder.coverUrl;
  });
  $('#orderToggle').checked = Boolean(folder.orderEnabled);
  $('#mixToggle').checked = Boolean(folder.mix?.enabled);
  syncPcFormat(folder);
  // Mix mode includes track edit mode: it is on and cannot be turned off while mixing.
  $('#hotcueToggle').checked = Boolean(folder.hotcue?.enabled || folder.mix?.enabled);
  $('#hotcueToggle').disabled = Boolean(folder.mix?.enabled);
  $('#hotcueSwitch').classList.toggle('locked', Boolean(folder.mix?.enabled));
  const analysing = Boolean(folder.hotcue?.enabled || folder.mix?.enabled);
  $('#analyzeAllButton').hidden = !analysing;
  $('#cuePresetButton').hidden = !analysing;
  $('#cuePresetLabel').textContent = { manual: '직접 지정', mix: '믹스 모드', phrase: '프레이즈 모드' }[dj.cuePreset()];
  $('#mixCuesButton').hidden = !analysing || dj.cuePreset() === 'manual';
  $('#modeMenuRule').hidden = !analysing;
  syncPlaybackLocks();
  if (state.sortFolderId !== folder.id) {
    state.sortFolderId = folder.id;
    $('#pcSyncFilter').value = 'all';
    state.sort = { key: SORTERS[folder.sort?.key] ? folder.sort.key : 'default', dir: folder.sort?.dir === -1 ? -1 : 1 };
    syncSortControls();
  }
  renderTasks();
  renderTracks();
}

function renderTasks() {
  const active = state.folderData.activeTasks || [];
  renderIfChanged('tasks', JSON.stringify(active), () => {
    $('#taskList').innerHTML = active.map(task => `
      <div class="task">
        <div class="thumb">${ICONS.download}</div>
        <div>
          <div class="task-title">${escapeHtml(task.title || friendlyUrl(task.sourceUrl))}</div>
          <div class="task-sub">${escapeHtml(task.message || (task.status === 'queued' ? '대기 중' : '다운로드 중'))}</div>
          <div class="meter"><span data-progress="${Math.min(100, Math.max(0, Number(task.progress) || 0))}"></span></div>
        </div>
        <button class="icon-btn" data-action="cancel-task" data-id="${escapeHtml(task.id)}" title="취소" aria-label="취소">${ICONS.close}</button>
      </div>`).join('');
    // The CSP blocks inline style attributes, so widths are set through the DOM.
    $$('[data-progress]', $('#taskList')).forEach(bar => { bar.style.width = `${bar.dataset.progress}%`; });
    // Up to four links are shown at once; the rest of the queue scrolls.
    const list = $('#taskList');
    const fourth = list.children[3];
    list.classList.toggle('scrolling', list.children.length > 4);
    list.style.maxHeight = list.children.length > 4 ? `${fourth.offsetTop + fourth.offsetHeight - list.children[0].offsetTop}px` : '';
  });
}

function matchesSearch(text) {
  const search = state.searchText.trim().toLocaleLowerCase();
  return !search || text.toLocaleLowerCase().includes(search);
}
// Sort keys: missing values (not analyzed yet, unknown length) always go last.
const SORTERS = {
  name: file => file.title.toLocaleLowerCase(),
  key: file => {
    const match = String(file.camelot || '').match(/^(\d+)([AB])$/);
    return match ? Number(match[1]) * 2 + (match[2] === 'B' ? 1 : 0) : null;
  },
  bpm: file => (file.bpm ? Math.round(file.bpm) : null),
  time: file => (file.duration ? file.duration : null)
};
function sortFiles(files) {
  const getter = SORTERS[state.sort.key];
  if (!getter) return files;
  return [...files].sort((a, b) => {
    const x = getter(a);
    const y = getter(b);
    if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1;
    const order = typeof x === 'string' ? x.localeCompare(y, 'ko', { numeric: true }) : x - y;
    return (order || a.title.localeCompare(b.title, 'ko', { numeric: true })) * state.sort.dir;
  });
}
function filesWithPcTracks(data) {
  if (!desktop.bridge || !desktop.info?.libraryPath) return data.files;
  const local = pcTrackFiles(data.folder);
  const { folder } = data;
  const item = localItemOf(folder.id);
  const live = desktop.sync?.folders?.[folder.id];
  const ids = new Set(data.files.map(file => file.id));
  const recorded = new Set(item?.recordedIds || []);
  const present = new Set(local.map(file => file.recordedFileId));
  const preferred = preferredPcTracks(local);
  const matched = new Set();
  const unavailable = desktop.scanError || item?.unavailable || (item && desktop.trackError?.name === item.name);
  const loading = item && desktop.trackSnapshot?.name !== item.name;
  const linked = data.files.map(file => {
    const pc = preferred.get(file.id);
    const activity = live?.remote?.[file.id];
    if (pc) matched.add(pc.id);
    const pcKind = unavailable || loading ? 'unavailable' : activity?.kind ||
      (pc?.editPending ? 'edit' : pc ? 'synced' : recorded.has(file.id) && !present.has(file.id) ? 'removed' : 'cloud');
    const row = { ...file, pcKind, pcStatus: PC_STATUS[pcKind], pcDetail: activity?.message, pcAvailable: Boolean(pc) && !unavailable };
    if (pc?.editPending) {
      const fields = pc.fields || {};
      if (Object.hasOwn(fields, 'name')) Object.assign(row, { name: pc.name, title: pc.title });
      if (Object.hasOwn(fields, 'artist')) row.artist = pc.artist;
      if (pc.coverEdited) row.coverUrl = pc.coverUrl;
    }
    return row;
  });
  const pcRows = local.filter(file => !matched.has(file.id)).map(file => {
    const activity = live?.local?.[file.relative];
    let pcKind;
    if (unavailable) pcKind = 'unavailable';
    else if (activity) pcKind = activity.kind;
    else if (data.pcFallback && file.recordedFileId) pcKind = 'synced';
    else if (file.recordedFileId && !ids.has(file.recordedFileId)) pcKind = 'retained';
    else if (file.serverFileId) pcKind = 'copy';
    else if (file.recordedFileId) pcKind = 'modified';
    else if (!file.size) pcKind = 'error';
    else if (folder.localOnly || desktop.info.autoSync === false) pcKind = 'unlinked';
    else pcKind = 'waiting';
    return { ...file, pcKind, pcStatus: PC_STATUS[pcKind], pcDetail: activity?.message || (!file.size ? '파일이 비어 있습니다.' : file.relative), pcAvailable: !unavailable && file.size > 0,
      canTrashLocal: pcKind === 'retained' && Boolean(desktop.bridge?.trashRetainedTrack) };
  });
  return [...linked, ...pcRows];
}
function visibleFiles({ includeLocal = false } = {}) {
  const data = state.folderData;
  const files = data ? (includeLocal ? filesWithPcTracks(data) : data.files) : [];
  return sortFiles(files.filter(file => matchesSearch(`${file.title} ${file.artist || ''} ${file.relative || file.name} ${file.camelot || ''} ${file.key || ''}`)));
}
function setSort(key, dir) {
  state.sort = { key: SORTERS[key] ? key : 'default', dir: dir === -1 ? -1 : 1 };
  // Saved per mixset on the server, so every mixset (and every device) keeps its own sort.
  const folder = state.folderData?.folder;
  if (folder && !folder.localOnly) {
    folder.sort = { ...state.sort };
    api(`/api/folders/${encodeURIComponent(folder.id)}/sort`, { method: 'PATCH', body: state.sort }).catch(error => toast(error.message, 'error'));
  }
  syncSortControls();
  if (state.folderData) renderTracks();
}
const SORT_LABELS = { default: '기본 순서', name: '이름', key: '키', bpm: 'BPM', time: '시간' };
function syncSortControls() {
  const label = SORT_LABELS[state.sort.key] || SORT_LABELS.default;
  $('#sortLabel').textContent = state.sort.key === 'default' ? label : `${label} ${state.sort.dir === 1 ? '↑' : '↓'}`;
  $$('#sortMenu [data-sort]').forEach(item => item.setAttribute('aria-checked', String(item.dataset.sort === state.sort.key)));
  $$('#sortMenu [data-dir]').forEach(item => {
    item.hidden = state.sort.key === 'default';
    item.setAttribute('aria-checked', String(Number(item.dataset.dir) === state.sort.dir));
  });
  $('#sortMenu hr').hidden = state.sort.key === 'default';
}
// Clicking a column header sorts by it; clicking it again reverses the order.
function toggleSort(key) {
  if (state.sort.key === key) setSort(key, -state.sort.dir);
  else setSort(key, 1);
}
function visibleFailedTracks() {
  return (state.folderData?.failedTracks || []).filter(item => matchesSearch(`${item.title} ${item.artist} ${item.sourceUrl}`));
}

function keyCell(file) {
  if (file.camelot) {
    return `<span class="key" data-camelot="${escapeHtml(file.camelot)}" title="${escapeHtml(file.key)}">${escapeHtml(file.camelot)}</span>`;
  }
  if (file.analysisState === 'failed') return `<button class="key failed" data-action="reanalyze" data-id="${escapeHtml(file.id)}" title="분석 실패 · 눌러서 다시 분석">?</button>`;
  return '<span class="key pending" title="BPM·키 분석 중">…</span>';
}
// A variable grid (tempo changes in the track): "lowest–highest" BPM, else null.
function bpmRangeOf(file) {
  const precise = file?.precise;
  if (!precise || precise.steady !== false || !(precise.bpmMin > 0) || !(precise.bpmMax / precise.bpmMin >= 1.01)) return null;
  return { min: precise.bpmMin, max: precise.bpmMax };
}
function bpmRangeLabel(file) {
  const range = bpmRangeOf(file);
  return range ? `${Math.round(range.min)}–${Math.round(range.max)}` : '';
}
// Energy (1–10) left of the BPM: a short gauge filled to the energy (colour by level) and the number.
function energyMeter(file) {
  const energy = Number(file.energy);
  if (!(energy >= 1)) return '<span class="energy none" aria-hidden="true"></span>';
  const level = energy >= 8 ? 'high' : energy >= 5 ? 'mid' : 'low';
  const word = level === 'high' ? '강함' : level === 'mid' ? '보통' : '약함';
  return `<span class="energy e${energy} ${level}" title="에너지 ${energy}/10 · ${word}" aria-label="에너지 ${energy}/10"><span class="energy-gauge"><i></i></span><b>${energy}</b></span>`;
}
function bpmCell(file) {
  if (!file.bpm) return '';
  // In mix mode a track can play at its own set tempo: shown after the arrow.
  const mixTempo = state.folderData?.folder?.mix?.enabled ? dj.mixTempoOf(file) : null;
  const range = bpmRangeLabel(file);
  const label = mixTempo ? `${range || Math.round(file.bpm)}→${Math.round(mixTempo)}` : range || String(Math.round(file.bpm));
  return `<button class="bpm-btn${file.bpmManual ? ' manual' : ''}${range ? ' variable' : ''}" data-action="bpm-menu" data-id="${escapeHtml(file.id)}" title="${range ? `가변 BPM (${range}) · ` : ''}${file.bpmManual ? '직접 수정한 BPM · ' : ''}눌러서 BPM 수정">${range ? '<span class="var-badge">VAR</span>' : ''}${escapeHtml(label)}</button>`;
}

// Failed downloads stay in the folder (below the tracks) until they are fixed or skipped.
function failedRow(item) {
  const meta = item.retrying
    ? `다시 받는 중${item.retryProgress ? ` · ${Math.floor(item.retryProgress)}%` : ''}`
    : item.error;
  return `
    <div class="failed-row${item.retrying ? ' retrying' : ''}" data-failed-id="${escapeHtml(item.id)}">
      <div class="num" aria-hidden="true">!</div>
      <div class="t-main">
        ${item.thumbnail ? `<div class="thumb"><img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>` : `<div class="thumb">${ICONS.note}</div>`}
        <div class="t-text">
          <div class="t-title" title="${escapeHtml(item.sourceUrl)}">${escapeHtml(item.title || friendlyUrl(item.sourceUrl) || '알 수 없는 곡')}</div>
          <div class="failed-reason">${escapeHtml(meta)}</div>
        </div>
      </div>
      <div class="failed-actions">
        <button class="btn btn-secondary btn-small" data-action="retry-failed" data-id="${escapeHtml(item.id)}" ${item.retrying ? 'disabled' : ''}>다시 받기</button>
        <label class="btn btn-secondary btn-small${item.retrying ? ' disabled' : ''}">파일로 대체<input type="file" data-replace-failed="${escapeHtml(item.id)}" accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.aiff,.aif,.wma,.alac,.ape,.mp4" hidden ${item.retrying ? 'disabled' : ''}></label>
        <button class="btn btn-text btn-small" data-action="skip-failed" data-id="${escapeHtml(item.id)}">건너뛰기</button>
      </div>
    </div>`;
}

function sortHeader(key, label, extra = '') {
  const active = state.sort.key === key;
  return `<button class="sort-head ${extra}${active ? ' active' : ''}" data-action="sort-by" data-sort="${key}" aria-sort="${active ? (state.sort.dir === 1 ? 'ascending' : 'descending') : 'none'}">${label}${active ? (state.sort.dir === 1 ? ' ↑' : ' ↓') : ''}</button>`;
}
function renderTracks() {
  const data = state.folderData;
  const ordering = Boolean(data.folder.orderEnabled);
  const filter = desktop.info?.trackInventory ? $('#pcSyncFilter').value : 'all';
  const files = visibleFiles({ includeLocal: true }).filter(file => filter === 'all' ||
    (filter === 'pc' ? file.pcAvailable : filter === 'cloud' ? ['cloud', 'removed', 'downloading'].includes(file.pcKind)
      : filter === 'pending' ? ['waiting', 'unlinked', 'uploading', 'edit'].includes(file.pcKind)
        : filter === 'retained' ? ['retained', 'copy'].includes(file.pcKind)
          : ['error', 'conflict', 'modified', 'unavailable'].includes(file.pcKind)));
  const failed = filter === 'all' ? visibleFailedTracks() : [];
  const canDrag = filter === 'all' && ordering && !state.searchText.trim() && state.sort.key === 'default';
  // Mix mode shows the transition between each track and the next (in the order shown, which is also
  // the playback order). Not while searching, since then neighbours in the list are not neighbours.
  const mixing = filter === 'all' && Boolean(data.folder.mix?.enabled) && !state.searchText.trim();
  // Mix mode: each track's time is how long it plays in the mix.
  const times = mixing ? mixTimes(visibleFiles().filter(file => file.duration)) : null;
  const layout = files.map(({ pcKind, pcStatus, pcDetail, pcAvailable, ...file }) => file);
  renderIfChanged('tracks', JSON.stringify([data.folder.id, filter, layout, failed, ordering, canDrag, state.sort, mixing && data.folder.mix, times && [...times.spans.values()].map(item => Math.round(item.span))]), () => {
    const list = $('#trackList');
    list.classList.toggle('ordering', canDrag);
    if (!files.length && !failed.length) {
      list.innerHTML = '';
      const empty = $('#emptyFiles');
      empty.hidden = false;
      empty.innerHTML = state.searchText.trim() || filter !== 'all'
        ? '<p>검색 결과가 없습니다.</p>'
        : `<p>아직 곡이 없습니다.</p>${data.folder.localOnly ? '' : '<button class="btn btn-primary" data-action="open-add">곡 추가</button>'}`;
      return;
    }
    $('#emptyFiles').hidden = true;
    const rows = files.map((file, index) => {
      const number = ordering ? (file.orderIndex || index + 1) : index + 1;
      return `
      <div class="track${file.local ? ' pc-track' : ''}${file.work ? ' is-working' : ''}" data-file-id="${escapeHtml(file.id)}"${file.pcKind ? ` data-sync-state="${escapeHtml(file.pcKind)}"` : ''} tabindex="0" role="button" aria-label="${escapeHtml(file.title)} 재생${file.work ? ` (${escapeHtml(file.work.label)} ${file.work.percent}%)` : ''}">
        <div class="num"><span class="index">${number}</span><span class="play-glyph">${ICONS.play}</span><span class="eq"><i></i><i></i><i></i></span></div>
        <div class="t-main">
          ${coverThumb(file.coverUrl ? [file.coverUrl] : [])}
          <div class="t-text">
            <div class="t-title" title="${escapeHtml(file.name)}">${escapeHtml(file.title)}</div>
            <div class="t-artist${file.pcStatus ? ' pc-track-meta' : ''}">${file.pcStatus ? `${file.artist ? `<span class="pc-track-artist">${escapeHtml(file.artist)}</span>` : ''}<span class="pc-track-status" title="${escapeHtml(file.pcDetail || file.pcStatus)}">${escapeHtml(file.pcStatus)}</span>` : escapeHtml(file.artist || 'Anonymous Artist')}</div>
            ${file.work ? `<div class="work-progress" data-percent="${file.work.percent}"><span class="work-bar"><i></i></span><span class="work-label">${escapeHtml(file.work.label)} ${file.work.percent}%</span></div>` : ''}
          </div>
        </div>
        <div>${file.local ? '' : keyCell(file)}</div>
        <div class="t-bpm right">${energyMeter(file)}${data.folder.mix?.enabled && !file.local ? dj.mixBpmField(file) : bpmCell(file)}</div>
        <div class="t-time right"${times?.spans.get(file.id) ? ` title="믹스에서 재생되는 길이 (원곡 ${escapeHtml(formatDuration(file.duration))})"` : ''}>${escapeHtml(formatDuration(times?.spans.get(file.id)?.span ?? file.duration))}</div>
        <div class="t-actions">
          ${file.local ? '' : `<a class="icon-btn" href="/api/files/${encodeURIComponent(file.id)}/download?rating=1" download title="다운로드" aria-label="다운로드">${ICONS.download}</a>
          <button class="icon-btn" data-action="copy-file" data-id="${escapeHtml(file.id)}" title="다른 믹셋으로 복사" aria-label="다른 믹셋으로 복사">${ICONS.copy}</button>
          <button class="icon-btn danger" data-action="delete-file" data-id="${escapeHtml(file.id)}" title="삭제" aria-label="삭제">${ICONS.trash}</button>`}
          ${!file.local || desktop.bridge?.openMixsetFolder ? `<button class="icon-btn" data-action="edit-file" data-id="${escapeHtml(file.id)}" title="곡 메타데이터 수정" aria-label="곡 메타데이터 수정">${ICONS.edit}</button>` : ''}
          ${file.canTrashLocal ? `<button class="icon-btn danger" data-action="delete-retained-track" data-id="${escapeHtml(file.id)}" title="PC에서 삭제" aria-label="PC에서 삭제">${ICONS.trash}</button>` : ''}
          <button class="icon-btn more" data-action="track-menu" data-id="${escapeHtml(file.id)}" title="더 보기" aria-label="더 보기">${ICONS.more}</button>
        </div>
        ${canDrag && !file.local ? `<button class="handle" data-drag-handle title="끌어서 순서 변경" aria-label="${escapeHtml(file.title)} 순서 변경 (위/아래 화살표)">${ICONS.grip}</button>` : ''}
      </div>${!file.local && (data.folder.hotcue?.enabled || data.folder.mix?.enabled) ? dj.trackChipHtml(file) : ''}${mixing && !file.local && files[index + 1] && !files[index + 1].local ? mixer.chipHtml(data.folder, file, files[index + 1]) : ''}`;
    }).join('');
    const failedSection = failed.length ? `
      <div class="failed-head"><span>다운로드 실패 ${failed.length}곡 <span class="muted">· 다시 받거나 파일로 대체할 때까지 여기에 남습니다.</span></span>
        ${failed.length > 1 ? `<span class="failed-actions"><button class="btn btn-secondary btn-small" data-action="retry-all-failed">모두 다시 받기</button>
        <button class="btn btn-danger btn-small" data-action="skip-all-failed">모두 건너뛰기</button></span>` : ''}</div>
      ${failed.map(failedRow).join('')}` : '';
    list.innerHTML = `
      ${files.length ? `<div class="track-head">
        <span class="num">#</span>${sortHeader('name', '제목')}${sortHeader('key', '키')}${sortHeader('bpm', 'BPM', 'right')}${sortHeader('time', '시간', 'right h-time')}<span></span>${canDrag ? '<span></span>' : ''}
      </div>` : ''}${rows}${failedSection}`;
    dj.colorChips(list);
  });
  if (desktop.bridge) {
    const updated = new Map(files.map(file => [file.id, file]));
    for (const row of $$('#trackList .track[data-sync-state]')) {
      const file = updated.get(row.dataset.fileId);
      const status = row.querySelector('.pc-track-status');
      if (!file?.pcStatus || !status) continue;
      const title = file.pcDetail || file.pcStatus;
      if (row.dataset.syncState !== file.pcKind) {
        row.dataset.syncState = file.pcKind;
        status.textContent = file.pcStatus;
      }
      if (status.title !== title) status.title = title;
    }
  }
  updatePlayingState();
  // Mix mode keeps the hot cues on the mix (after analysis, and whenever a transition changes).
  // Progress bars: their width is set through the DOM (the page's policy blocks inline styles).
  for (const bar of $$('#trackList .work-progress[data-percent]')) bar.style.setProperty('--work', `${bar.dataset.percent}%`);
  if (data.folder.mix?.enabled || data.folder.hotcue?.enabled) dj.syncMixCues();
  renderSidePanel();
}

/* ---------- Player ----------
   Two audio elements ("decks"). `audio` is the deck on air; the other one is used by mix mode
   (mix.js) for the incoming track during a transition, after which the two swap roles. Events of the
   deck that is not on air are ignored by the player. */
let audio = $('#audioPlayer');
// decks[2] plays server-rendered mix streams and is never connected to Web Audio, so it keeps playing on
// phones with the screen off even after the browser's own mixing has been used.
const decks = [audio, $('#audioPlayerB'), $('#audioStream')];
function onAirDeck(type, handler) {
  for (const deck of decks) deck.addEventListener(type, event => { if (event.target === audio) handler(event); });
}

function updatePlayerTrack(file) {
  state.playerMetadata = JSON.stringify([file.id, file.title, file.name, file.artist, file.coverUrl, state.previewLoading]);
  $('#playerBar').hidden = false;
  $('#playerTitle').textContent = file.title || file.name;
  $('#playerArtist').textContent = file.preview
    ? `${state.previewLoading ? '미리듣기 준비 중…' : '미리듣기'} · ${file.artist || file.platform}`
    : (file.artist || (file.local ? 'PC 음원' : 'Anonymous Artist'));
  const cover = $('#playerCover');
  if (file.coverUrl) {
    cover.src = file.coverUrl;
    cover.hidden = false;
    cover.onerror = () => { cover.hidden = true; };
  } else {
    cover.removeAttribute('src');
    cover.hidden = true;
  }
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: file.title || file.name,
      artist: file.artist || 'Anonymous Artist',
      album: file.preview ? 'mixet 추천 미리듣기' : state.cloud?.folders.find(folder => folder.id === file.folderId)?.name || 'mixet',
      artwork: file.coverUrl ? [{ src: file.coverUrl, sizes: '640x640', type: 'image/jpeg' }] : []
    });
  }
}
function refreshPlayingMetadata() {
  if (!state.playingFileId) return;
  const data = state.folderData;
  const id = state.playingFileId;
  const pc = pcTrackFiles().find(file => file.id === id || file.serverFileId === id && file.editPending);
  const rows = data ? filesWithPcTracks(data) : [];
  const file = rows.find(item => item.id === (pc?.id || id)) || rows.find(item => item.id === pc?.serverFileId);
  if (!file || JSON.stringify([file.id, file.title, file.name, file.artist, file.coverUrl, state.previewLoading]) === state.playerMetadata) return;
  updatePlayerTrack(file);
}

function updatePlayingState() {
  syncPlaybackLocks();
  const playing = Boolean(state.playingFileId && !audio.paused);
  const toggle = $('#playerToggle');
  toggle.innerHTML = playing ? ICONS.pause : ICONS.play;
  toggle.title = playing ? '일시정지' : '재생';
  toggle.setAttribute('aria-label', toggle.title);
  const playingPc = pcTrackFiles().find(file => file.id === state.playingFileId);
  $$('.track[data-file-id]').forEach(row => {
    const current = row.dataset.fileId === state.playingFileId || row.dataset.fileId === playingPc?.serverFileId;
    row.classList.toggle('current', current);
    row.classList.toggle('playing', current && playing);
  });
  $$('.recommend-row[data-preview-id]').forEach(row => {
    const current = row.dataset.previewId === state.playingFileId;
    row.classList.toggle('current', current);
    const button = row.querySelector('.preview-button');
    button.innerHTML = current && playing ? ICONS.pause : ICONS.play;
    button.setAttribute('aria-label', current && playing ? '미리듣기 일시정지' : '미리듣기');
  });
  const folderPlaying = playing && state.folderData && state.playQueue.some(file => file.folderId === state.folderData.folder.id);
  const playAll = $('[data-action="play-all"]');
  playAll.innerHTML = folderPlaying ? ICONS.pause.replace('viewBox="0 0 16 16"', 'viewBox="-4 -4 24 24"') : ICONS.playBig;
  playAll.title = folderPlaying ? '일시정지' : '재생';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state.playingFileId ? (playing ? 'playing' : 'paused') : 'none';
}

function playerTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
// A new track: the bar starts at 0 with the track's known length, never the previous track's state.
function resetTimeline(file) {
  state.seeking = false;
  state.pendingSeek = null;
  const seek = $('#playerSeek');
  seek.value = '0';
  setSliderFill(seek);
  $('#playerCurrentTime').textContent = '0:00';
  $('#playerDuration').textContent = playerTime(Number(file?.duration) || 0);
  $('#playerBar').classList.add('buffering');
}
// The length of the on-air track: the element's once known, else the library's.
function currentDuration() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  return Number(state.playQueue[state.playIndex]?.duration) || 0;
}
function updatePlayerTimeline() {
  const seek = $('#playerSeek');
  // A rendered mix stream: the bar shows the on-air track's part of the mix.
  if (mixer.rendered) {
    mixer.renderedTick();
    const clock = mixer.renderedClock();
    seek.classList.remove('ranged');
    if (!state.seeking) {
      $('#playerCurrentTime').textContent = playerTime(clock.current);
      seek.value = String(Math.round((clock.current / clock.duration) * 1000));
      setSliderFill(seek);
    }
    $('#playerDuration').textContent = playerTime(clock.duration);
    return;
  }
  const duration = currentDuration();
  const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  if (!state.seeking) {
    $('#playerCurrentTime').textContent = playerTime(current);
    seek.value = duration ? String(Math.round((current / duration) * 1000)) : '0';
    setSliderFill(seek);
  }
  $('#playerDuration').textContent = playerTime(duration);
  // A mix mixset plays only part of each track: the rest of the bar is shaded.
  const range = duration ? mixer.rangeOf() : null;
  seek.classList.toggle('ranged', Boolean(range));
  if (range) {
    seek.style.setProperty('--rs', `${(range.start / duration) * 100}%`);
    seek.style.setProperty('--re', `${(Math.min(range.end, duration) / duration) * 100}%`);
  }
}

async function startPlayback() {
  try {
    await mixer.prepare();
    await audio.play();
  } catch (error) {
    if (error?.name === 'AbortError') return;
    toast(error?.name === 'NotAllowedError' ? '브라우저가 자동 재생을 막았습니다. 재생 버튼을 눌러 주세요.' : '재생을 시작하지 못했습니다.', 'error');
  }
  updatePlayingState();
}

/* ---------- Play queue ----------
   As streaming services do it:
   - context: the list playback started from (state.playQueue; mix mode works on it directly);
   - order: the context's tracks in play order (ids). Shuffle builds it once, the current track first and
     the rest shuffled, so "next" follows it and nothing repeats before every track has played; turning
     shuffle off goes back to the list order from the current track, which keeps playing;
   - up next: tracks the user queued ("다음에 재생" puts them first, "대기열에 추가" last), played before the
     order continues;
   - history: the tracks actually played, so "previous" goes back to what was heard; "next" after going
     back returns the same way (forward).
   A mixset in mix mode keeps its own fixed order (no shuffle, repeat or queue: see mix.js). */
const queue = { order: [], pos: -1, upNext: [], history: [], forward: [] };
const HISTORY_LIMIT = 200;
function shuffledIds(ids) {
  const list = [...ids];
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}
function contextIds() { return state.playQueue.filter(file => !file.queued).map(file => file.id); }
function rebuildOrder(currentId = state.playingFileId) {
  const ids = contextIds();
  if (state.shuffle && !mixer.active()) {
    queue.order = shuffledIds(ids.filter(id => id !== currentId));
    if (currentId && ids.includes(currentId)) queue.order.unshift(currentId);
  } else queue.order = ids;
  queue.pos = currentId ? queue.order.indexOf(currentId) : -1;
}
function queueFile(id) { return state.playQueue.find(file => file.id === id) || queue.upNext.find(file => file.id === id) || null; }
// A new context (a mixset, a search result list…): the queue and history the user built stay.
async function startContext(files, index) {
  state.playQueue = [...files];
  queue.forward = [];
  rebuildOrder(files[index]?.id ?? null);
  if (state.shuffle && !mixer.active() && index < 0) queue.pos = -1;
  const first = index >= 0 ? files[index] : queueFile(queue.order[0]);
  if (first) await playTrack(first);
}
// Plays `file` (from the context, the up-next queue or the history) and records the history.
async function playTrack(file, { fromHistory = false } = {}) {
  let index = state.playQueue.findIndex(item => item.id === file.id);
  if (index < 0) {
    // A queued track from another list joins the context (marked, so the order ignores it).
    state.playQueue.push({ ...file, queued: true });
    index = state.playQueue.length - 1;
  }
  const current = state.playQueue[state.playIndex];
  if (!fromHistory && current && current.id !== file.id) {
    queue.history.push(current.id);
    if (queue.history.length > HISTORY_LIMIT) queue.history.shift();
  }
  const inOrder = queue.order.indexOf(file.id);
  if (inOrder >= 0) queue.pos = inOrder;
  await loadQueueTrack(index);
}
let loadToken = 0;
async function loadQueueTrack(index) {
  const file = state.playQueue[index];
  if (!file) return;
  // Each load has a token: a later choice (fast skipping) makes the earlier one stop at its next step.
  const token = ++loadToken;
  state.playIndex = index;
  state.playingFileId = file.id;
  // A preview is first fetched to a temporary file on the server, which takes a few seconds.
  state.previewLoading = Boolean(file.preview);
  mixer.cancel();
  resetTimeline(file);
  updatePlayerTrack(file);
  renderQueue();
  // On phones a mix mixset plays as one stream rendered by the server (keeps playing with the screen off).
  if (mixer.useRendered(file)) {
    await mixer.prepare();
    if (token !== loadToken) return;
    await mixer.playRendered(index);
    updatePlayingState();
    return;
  }
  audio.src = file.streamUrl || `/api/files/${encodeURIComponent(file.id)}/stream`;
  // In a mix mixset a track chosen directly starts at its entry point, inside the transition from the
  // previous track, which then plays mixed in: what is heard is the same as in the continuous mix.
  await mixer.prepare();
  if (token !== loadToken) return;
  const joined = await mixer.enterAt();
  if (token !== loadToken || state.playQueue[state.playIndex] !== file) return;
  updatePlayingState();
  if (joined) return;
  await startPlayback();
  if (token !== loadToken) return;
  mixer.trackStarted();
}

async function playFile(id) {
  const playingPc = pcTrackFiles().find(file => file.id === state.playingFileId);
  if ((state.playingFileId === id || playingPc?.serverFileId === id) && audio.src) return togglePlayback();
  let files = visibleFiles({ includeLocal: true });
  if (state.folderData?.folder.mix?.enabled) {
    files = files.some(file => file.local && file.id === id) ? files.filter(file => file.local) : visibleFiles();
  }
  const index = files.findIndex(file => file.id === id);
  if (index < 0) return;
  await startContext(files, index);
}
async function playList(files) {
  if (!files.length) return;
  const mixed = Boolean(folderOf(files[0])?.mix?.enabled);
  // Shuffle starts on a random track (mix mode always from the first).
  await startContext(files, state.shuffle && !mixed ? Math.floor(Math.random() * files.length) : 0);
}
async function playAll() {
  const folderId = state.folderData?.folder.id;
  const folder = state.folderData?.folder;
  if (state.playingFileId && state.playQueue.some(file => file.folderId === folderId || file.local && (file.pcFolderId === folderId || folder?.localOnly && file.pcMixsetName === folder.name))) return togglePlayback();
  const files = visibleFiles({ includeLocal: true });
  await playList(folder?.mix?.enabled && state.folderData.files.length ? visibleFiles() : files);
}
async function playFolder(id) {
  try {
    const data = await api(`/api/folders/${encodeURIComponent(id)}`);
    await playList(data.files);
  } catch (error) { toast(error.message, 'error'); }
}

async function togglePlayback() {
  // The transition editor's preview stops (it is not a track that can be resumed).
  if (mixer.preview) return mixer.stopPreview();
  if (!audio.src) {
    if (state.playQueue.length) await loadQueueTrack(Math.max(0, state.playIndex));
    return;
  }
  if (mixer.isRunning()) await mixer.toggle();
  else if (audio.paused) await startPlayback();
  else audio.pause();
  updatePlayingState();
}
// The track "next" plays (and moves the queue to it), or null at the end.
function takeNext() {
  if (queue.forward.length) return queueFile(queue.forward.pop());
  if (queue.upNext.length) return queue.upNext.shift();
  if (queue.order.length && !queue.order.includes(state.playingFileId) && state.playQueue[state.playIndex] && !state.playQueue[state.playIndex].queued) rebuildOrder();
  if (queue.pos + 1 < queue.order.length) return queueFile(queue.order[queue.pos + 1]);
  if (state.repeat === 'all' && queue.order.length) {
    // A new round: shuffled again (not starting on the track that just ended).
    if (state.shuffle) {
      queue.order = shuffledIds(contextIds());
      if (queue.order.length > 1 && queue.order[0] === state.playingFileId) queue.order.push(queue.order.shift());
    }
    queue.pos = -1;
    return queueFile(queue.order[0]);
  }
  return null;
}
async function skipToNextTrack(fromEnded = false) {
  // A rendered mix: the end of the stream is the end of the mixset.
  if (mixer.rendered) {
    if (fromEnded || !mixer.renderedJump(1)) {
      audio.pause();
      updatePlayingState();
    }
    return undefined;
  }
  // During a transition "next" completes it at once (the next track is already playing).
  if (mixer.isRunning()) return fromEnded ? undefined : mixer.finishNow();
  mixer.followLiveOrder();
  if (fromEnded && state.repeat === 'one' && !mixer.active()) {
    audio.currentTime = 0;
    return startPlayback();
  }
  // A mixset in mix mode plays in its order, once through.
  if (mixer.active()) {
    const index = state.playIndex + 1;
    if (index < state.playQueue.length) return loadQueueTrack(index);
    audio.pause();
    updatePlayingState();
    return undefined;
  }
  const file = takeNext();
  if (!file) {
    audio.pause();
    audio.currentTime = 0;
    updatePlayingState();
    return undefined;
  }
  await playTrack(file);
}
async function skipToPreviousTrack() {
  if (mixer.rendered) return void mixer.renderedJump(-1);
  // In a mix mixset "back to the start" is the track's entry point.
  const start = mixer.rangeOf()?.start || 0;
  if (audio.src && audio.currentTime > start + 3) {
    if (mixer.active()) return mixer.seekToTime(start);
    mixer.cancel();
    audio.currentTime = start;
    return undefined;
  }
  mixer.cancel();
  if (mixer.active()) {
    if (state.playIndex > 0) return loadQueueTrack(state.playIndex - 1);
    return mixer.seekToTime(start);
  }
  // Back to the track heard before this one; "next" then comes back here.
  while (queue.history.length) {
    const file = queueFile(queue.history.pop());
    if (!file) continue;
    if (state.playingFileId) queue.forward.push(state.playingFileId);
    return playTrack(file, { fromHistory: true });
  }
  // Nothing played before: the previous track of the list (without shuffle), else the start.
  if (!state.shuffle && queue.pos > 0) return playTrack(queueFile(queue.order[queue.pos - 1]), { fromHistory: true });
  if (audio.src) audio.currentTime = start;
  return undefined;
}
function toggleShuffle() {
  if ($('#shuffleButton').disabled) return toast('믹스 모드에서는 셔플을 쓸 수 없습니다. 믹셋 순서대로 이어서 재생합니다.');
  state.shuffle = !state.shuffle;
  $('#shuffleButton').setAttribute('aria-pressed', String(state.shuffle));
  // The current track keeps playing; only what comes after it changes.
  rebuildOrder();
  queue.forward = [];
  renderQueue();
  try { localStorage.setItem('mixet-shuffle', state.shuffle ? '1' : '0'); } catch { /* optional */ }
}
// While a mix-mode mixset plays, shuffle and repeat are shown off and cannot be turned on.
function syncPlaybackLocks() {
  const idle = !state.playingFileId || !state.playQueue.length;
  const locked = mixer.active() || (idle && Boolean(state.folderData?.folder?.mix?.enabled));
  for (const [button, on] of [[$('#shuffleButton'), state.shuffle], [$('#repeatButton'), state.repeat !== 'off']]) {
    button.disabled = locked;
    button.setAttribute('aria-pressed', String(!locked && on));
    button.classList.toggle('locked', locked);
  }
  $('#repeatButton').classList.toggle('repeat-one-on', !locked && state.repeat === 'one');
  if (locked) {
    $('#shuffleButton').title = '믹스 모드에서는 셔플을 쓸 수 없습니다';
    $('#repeatButton').title = '믹스 모드에서는 반복을 쓸 수 없습니다';
  } else {
    $('#shuffleButton').title = '셔플';
    $('#repeatButton').title = state.repeat === 'off' ? '반복' : state.repeat === 'all' ? '전체 반복' : '한 곡 반복';
  }
}
function toggleRepeat() {
  if ($('#repeatButton').disabled) return toast('믹스 모드에서는 반복을 쓸 수 없습니다.');
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  const button = $('#repeatButton');
  button.setAttribute('aria-pressed', String(state.repeat !== 'off'));
  button.classList.toggle('repeat-one-on', state.repeat === 'one');
  button.title = state.repeat === 'off' ? '반복' : state.repeat === 'all' ? '전체 반복' : '한 곡 반복';
  try { localStorage.setItem('mixet-repeat', state.repeat); } catch { /* optional */ }
  renderQueue();
}
// Queue editing: "다음에 재생" (first in up next) and "대기열에 추가" (last).
function queueTrack(id, { next = false } = {}) {
  if (mixer.active()) return toast('믹스 모드로 재생 중에는 믹셋 순서대로만 재생합니다.');
  const file = knownFile(id);
  if (!file) return undefined;
  const item = { ...file };
  if (next) queue.upNext.unshift(item);
  else queue.upNext.push(item);
  renderQueue();
  toast(next ? `다음에 재생: ${file.title || file.name}` : `대기열에 추가: ${file.title || file.name}`);
  if (!state.playingFileId) void playTrack(queue.upNext.shift());
  return undefined;
}
// A track removed from the library leaves the queue and history too.
function queueForget(id) {
  queue.upNext = queue.upNext.filter(file => file.id !== id);
  queue.history = queue.history.filter(item => item !== id);
  queue.forward = queue.forward.filter(item => item !== id);
  const at = queue.order.indexOf(id);
  if (at >= 0) {
    queue.order.splice(at, 1);
    if (at < queue.pos) queue.pos -= 1;
  }
  renderQueue();
}
/* The queue panel: now playing, up next (reorder, remove), what follows from the list (play from here) and
   the recent history. */
function renderQueue() {
  const panel = $('#queuePanel');
  if (!panel || panel.hidden) return;
  const row = (file, kind, index) => `<li class="queue-row${kind === 'now' ? ' now' : ''}" data-queue-kind="${kind}" data-queue-index="${index}" data-id="${escapeHtml(file.id)}">
      <span class="queue-title"><b>${escapeHtml(file.title || file.name)}</b><small>${escapeHtml(file.artist || '')}</small></span>
      ${kind === 'next' ? `<span class="queue-actions"><button class="icon-btn" data-queue="up" title="위로" aria-label="위로">↑</button><button class="icon-btn" data-queue="down" title="아래로" aria-label="아래로">↓</button><button class="icon-btn" data-queue="remove" title="대기열에서 빼기" aria-label="대기열에서 빼기">${ICONS.close}</button></span>` : ''}
    </li>`;
  const now = state.playQueue[state.playIndex];
  const later = queue.order.slice(queue.pos + 1, queue.pos + 51).map(queueFile).filter(Boolean);
  const wrap = state.repeat === 'all' && queue.pos + 1 >= queue.order.length ? queue.order.slice(0, 50).map(queueFile).filter(Boolean) : [];
  const history = queue.history.slice(-20).reverse().map(queueFile).filter(Boolean);
  const section = (title, items, kind) => (items.length ? `<h4>${title}</h4><ol>${items.map((file, index) => row(file, kind, index)).join('')}</ol>` : '');
  $('#queueBody').innerHTML = (now ? section('지금 재생 중', [now], 'now') : '<p class="muted">재생 중인 곡이 없습니다.</p>')
    + section('다음 곡 (내가 추가한 곡)', queue.upNext, 'next')
    + section(state.shuffle ? '이어서 재생 (셔플 순서)' : '이어서 재생', later.length ? later : wrap, 'later')
    + section('최근 재생', history, 'history')
    + (mixer.active() ? '<p class="muted small">믹스 모드: 믹셋 순서대로 이어서 재생합니다.</p>' : '');
}
function toggleQueuePanel(open = $('#queuePanel').hidden) {
  $('#queuePanel').hidden = !open;
  $('[data-action="toggle-queue"]').setAttribute('aria-pressed', String(open));
  renderQueue();
}

function updateVolumeUi() {
  const muted = audio.muted || audio.volume === 0;
  const button = $('#playerVolumeButton');
  button.innerHTML = muted ? ICONS.muted : ICONS.volume;
  button.title = muted ? '음소거 해제' : '음소거';
  button.setAttribute('aria-label', button.title);
  const slider = $('#playerVolume');
  slider.value = String(muted ? 0 : audio.volume);
  setSliderFill(slider);
}
function togglePlayerMute() {
  if (audio.muted || audio.volume === 0) {
    audio.muted = false;
    audio.volume = state.lastVolume || 0.8;
  } else {
    state.lastVolume = audio.volume;
    audio.muted = true;
  }
}
function closePlayer() {
  mixer.cancel();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.playQueue = [];
  state.playIndex = -1;
  state.playingFileId = null;
  queue.order = [];
  queue.pos = -1;
  queue.forward = [];
  $('#playerBar').hidden = true;
  toggleQueuePanel(false);
  updatePlayingState();
}

/* ---------- Navigation ----------
   Every view has its own address (#/ home, #/mixset/<id>, #/search?q=...), so the browser's back and
   forward buttons move between views instead of leaving the site, and a view can be bookmarked. */
function navigate(hash, { replace = false } = {}) {
  if (location.hash === hash || (hash === '#/' && !location.hash)) return applyRoute();
  if (replace) location.replace(hash);
  else location.hash = hash;
}
function parseRoute() {
  const [pathPart, queryPart = ''] = (location.hash.replace(/^#/, '') || '/').split('?');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'mixset' && parts[1]) return { view: 'folder', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'search') {
    const params = new URLSearchParams(queryPart);
    return { view: 'search', query: params.get('q') || '', type: ['songs', 'albums', 'artists'].includes(params.get('type')) ? params.get('type') : 'all' };
  }
  if (parts[0] === 'artist') return { view: 'artist', url: new URLSearchParams(queryPart).get('url') || '' };
  if (parts[0] === 'trash') return { view: 'trash' };
  if (parts[0] === 'local' && parts[1] && desktop.bridge) return { view: 'pcMixset', name: decodeURIComponent(parts[1]) };
  if (parts[0] === 'discover' && parts[1] === 'list') return { view: 'discoverList', url: new URLSearchParams(queryPart).get('url') || '' };
  if (parts[0] === 'discover') return { view: 'discover', genre: decodeURIComponent(parts[1] || '') };
  return { view: 'home' };
}
// Leaving a view closes its dialogs and menus (the same as pressing Esc).
function closeOpenDialogs() {
  if (anyModalOpen() || !$('#sortMenu').hidden || !$('#folderMenu').hidden || $('#trackMenu')) {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
}
async function applyRoute() {
  if (!state.authenticated) return;
  closeOpenDialogs();
  const route = parseRoute();
  if (route.view === 'folder') return showFolder(route.id);
  if (route.view === 'pcMixset') return showPcMixset(route.name);
  if (route.view === 'search') return showSearchPage(route.query, route.type);
  if (route.view === 'artist') return showArtist(route.url);
  if (route.view === 'trash') return showTrash();
  if (route.view === 'discover') return showDiscover(route.genre);
  if (route.view === 'discoverList') return showPick(route.url);
  return showHome();
}
window.addEventListener('hashchange', () => { void applyRoute(); });
function openFolder(id) { navigate(`#/mixset/${encodeURIComponent(id)}`); }
function goHome() { navigate('#/'); }
function searchHash(query, type = state.pageSearch.type) {
  if (!query) return '#/search';
  return `#/search?q=${encodeURIComponent(query)}${type && type !== 'all' ? `&type=${type}` : ''}`;
}
function openSearchPage() { navigate(searchHash(state.pageSearch.query)); }

async function showFolder(id) {
  const changed = state.activeFolderId !== id || state.view !== 'folder';
  state.view = 'folder';
  state.activeFolderId = id;
  state.lastFolderId = id;
  if (changed) {
    state.folderData = null;
    state.searchText = '';
    $('#fileSearch').value = '';
  }
  try {
    const data = await api(`/api/folders/${encodeURIComponent(id)}`);
    if (state.activeFolderId !== id) return;
    state.folderData = data;
    renderApp();
    void refreshPcTracks();
    if (changed) $('#mainContent').scrollTo({ top: 0 });
    void loadRecommendations(false);
  } catch (error) {
    if (state.activeFolderId !== id) return;
    if (desktop.offlineShown && state.folderData?.folder.id === id) return;
    const local = localItemOf(id);
    if (local?.count) return navigate(`#/local/${encodeURIComponent(local.name)}`, { replace: true });
    toast(error.message, 'error');
    state.activeFolderId = null;
    state.folderData = null;
    navigate('#/', { replace: true });
  }
}

/* ---------- Recommendations (bottom of a mixset) ---------- */
async function loadRecommendations(refresh) {
  const folderId = state.activeFolderId;
  if (!folderId) return;
  const rec = state.recommend;
  if (rec.loading && rec.folderId === folderId) return;
  Object.assign(rec, { folderId, loading: true, error: '', items: refresh && rec.folderId === folderId ? rec.items : [] });
  renderRecommendations();
  try {
    const result = await api(`/api/folders/${encodeURIComponent(folderId)}/recommendations${refresh ? '?refresh=1' : ''}`);
    if (state.recommend.folderId !== folderId) return;
    Object.assign(rec, { items: result.items || [], reason: result.reason || '' });
  } catch (error) {
    if (state.recommend.folderId === folderId) rec.error = error.message;
  } finally {
    if (state.recommend.folderId === folderId) rec.loading = false;
    renderRecommendations();
  }
}
function renderRecommendations() {
  const rec = state.recommend;
  const section = $('#recommendSection');
  section.hidden = !state.folderData || rec.folderId !== state.activeFolderId || (!state.folderData.files.length && !rec.loading);
  $('[data-action="refresh-recommend"]').disabled = rec.loading;
  let body;
  if (rec.loading && !rec.items.length) body = '<p class="muted recommend-note">믹셋에 어울리는 곡을 찾는 중…</p>';
  else if (rec.error) body = `<p class="form-error recommend-note">${escapeHtml(rec.error)}</p>`;
  else if (!rec.items.length) body = '<p class="muted recommend-note">추천할 곡을 찾지 못했습니다. YouTube·SoundCloud에서 받은 곡이 있으면 더 잘 찾습니다.</p>';
  else {
    body = rec.items.map(item => previewRowHtml(item, 'recommend', rec.added.has(item.url) ? '추가됨' : '', rec.loading)).join('');
  }
  $('#recommendList').innerHTML = body;
  updatePlayingState();
}
// One row of the recommendations or of the search results: cover with a preview button, title,
// artist · platform · length, a link to the platform and the add button. `done` replaces "추가".
function previewRowHtml(item, kind, done, loading) {
  return `
      <div class="recommend-row${loading ? ' loading' : ''}" data-preview-id="${escapeHtml(previewId(item))}">
        <div class="thumb">
          ${item.thumbnail ? `<img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ICONS.note}
          <button class="preview-button" type="button" data-action="preview-${kind}" data-url="${escapeHtml(item.url)}" title="미리듣기 (믹셋에 넣지 않음)" aria-label="미리듣기">${ICONS.play}</button>
        </div>
        <div class="t-text">
          <div class="t-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
          <div class="t-artist">${escapeHtml([item.artist, item.platform, formatDuration(item.duration)].filter(Boolean).join(' · '))}</div>
        </div>
        <a class="icon-btn" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.platform)}에서 듣기" aria-label="${escapeHtml(item.platform)}에서 듣기">${ICONS.external}</a>
        <button class="btn ${done ? 'btn-secondary' : 'btn-primary'} btn-small" type="button" data-action="add-${kind}" data-url="${escapeHtml(item.url)}" ${done ? 'disabled' : ''}>${done || '추가'}</button>
      </div>`;
}

/* ---------- Search (add dialog): YouTube and SoundCloud at the same time ---------- */
function renderSearchResults() {
  const search = state.search;
  let body = '';
  if (search.loading && !search.items.length) body = '<p class="muted recommend-note">YouTube · SoundCloud에서 찾는 중…</p>';
  else if (search.error) body = `<p class="form-error recommend-note">${escapeHtml(search.error)}</p>`;
  else if (search.done && !search.items.length) body = '<p class="muted recommend-note">검색 결과가 없습니다.</p>';
  else body = search.items.map(item => previewRowHtml(item, 'search', search.added.has(item.url) ? '추가됨' : item.inFolder ? '있음' : '')).join('')
    + (search.loading ? '<p class="muted recommend-note">다른 플랫폼에서 더 찾는 중…</p>' : '');
  $('#searchResults').innerHTML = body;
  updatePlayingState();
}
// YouTube and SoundCloud are asked separately and shown as each answers (interleaved), so results
// appear as soon as the faster platform is done.
async function searchBothPlatforms(query, folderId, onUpdate) {
  const lists = { youtube: [], soundcloud: [] };
  let failures = 0;
  const merge = () => {
    const items = [];
    for (let index = 0; index < Math.max(lists.youtube.length, lists.soundcloud.length); index += 1) {
      if (lists.youtube[index]) items.push(lists.youtube[index]);
      if (lists.soundcloud[index]) items.push(lists.soundcloud[index]);
    }
    return items;
  };
  await Promise.all(['youtube', 'soundcloud'].map(async platform => {
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}&platform=${platform}${folderId ? `&folderId=${encodeURIComponent(folderId)}` : ''}`);
      lists[platform] = data.items || [];
    } catch { failures += 1; }
    onUpdate(merge());
  }));
  if (failures === 2) throw new Error('검색하지 못했습니다. 잠시 후 다시 시도하세요.');
  return merge();
}
async function runSearch(event) {
  event.preventDefault();
  const query = $('#searchInput').value.trim();
  if (!query || state.search.loading) return;
  Object.assign(state.search, { loading: true, error: '', items: [], done: false });
  renderSearchResults();
  try {
    await searchBothPlatforms(query, state.activeFolderId, items => {
      state.search.items = items;
      renderSearchResults();
      prefetchPreviews(items.slice(0, 4));
    });
  } catch (error) { state.search.error = error.message; }
  finally {
    state.search.loading = false;
    state.search.done = true;
    renderSearchResults();
  }
}
async function addSearchResult(url, button) {
  button.disabled = true;
  try {
    await api(`/api/folders/${encodeURIComponent(state.activeFolderId)}/links`, { method: 'POST', body: { links: url, mode: 'single' } });
    state.search.added.add(url);
    renderSearchResults();
    await refreshAll();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
}

// Previews start faster when the server has begun fetching them before play is pressed: the first
// results of a list, and any row the pointer moves onto (or a finger touches).
const prefetchedPreviews = new Set();
function prefetchPreviews(items) {
  for (const item of items) {
    if (!item?.url || prefetchedPreviews.has(item.url)) continue;
    prefetchedPreviews.add(item.url);
    fetch(`/api/preview/prefetch?url=${encodeURIComponent(item.url)}`, { credentials: 'same-origin' }).catch(() => prefetchedPreviews.delete(item.url));
  }
}
for (const type of ['pointerover', 'touchstart', 'focusin']) {
  document.addEventListener(type, event => {
    const row = event.target.closest?.('.recommend-row');
    const url = row?.querySelector('.preview-button')?.dataset.url;
    if (url) prefetchPreviews([{ url }]);
  }, { passive: true });
}

// A recommendation as a player item. It streams through /api/preview and is never saved.
function previewId(item) { return `preview:${item.url}`; }
function previewItem(item) {
  return {
    id: previewId(item), preview: true, title: item.title, artist: item.artist, platform: item.platform,
    coverUrl: item.thumbnail, streamUrl: `/api/preview?url=${encodeURIComponent(item.url)}`
  };
}
async function previewRecommendation(url, items = state.recommend.items) {
  const index = items.findIndex(item => item.url === url);
  if (index < 0) return;
  if (state.playingFileId === previewId(items[index]) && audio.src) return togglePlayback();
  // The other recommendations follow as the queue, so next/previous move through them.
  await startContext(items.map(previewItem), index);
}
async function addRecommendation(url, button) {
  button.disabled = true;
  try {
    await api(`/api/folders/${encodeURIComponent(state.activeFolderId)}/links`, { method: 'POST', body: { links: url, mode: 'single' } });
    state.recommend.added.add(url);
    renderRecommendations();
    await refreshAll();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
}

/* ---------- Drag & drop upload onto a mixset ---------- */
let dragDepth = 0;
const draggingFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
function canDropHere() { return Boolean(state.activeFolderId && state.folderData && $('#addModal').hidden && !state.uploading); }
document.addEventListener('dragenter', event => {
  if (!draggingFiles(event)) return;
  dragDepth += 1;
  if (canDropHere()) {
    $('#dropFolderName').textContent = state.folderData.folder.name;
    $('#dropOverlay').hidden = false;
  }
});
document.addEventListener('dragleave', event => {
  if (!draggingFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('#dropOverlay').hidden = true;
});
// Without this the browser would open a file dropped anywhere outside the upload area.
document.addEventListener('dragover', event => { if (draggingFiles(event)) event.preventDefault(); });
document.addEventListener('drop', event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  $('#dropOverlay').hidden = true;
  if (event.target.closest('.dropzone') || !canDropHere()) return;
  void (async () => {
    const files = await droppedFiles(event.dataTransfer);
    if (!files.length) return toast('끌어놓은 항목에서 음원 파일이나 ZIP을 찾지 못했습니다.', 'error');
    showAddModal();
    setAddTab('upload');
    appendPendingFiles(files);
    submitUploads({ preventDefault() {} });
  })();
});
// Dropped files and folders: every audio file and ZIP inside, at any depth of subfolders, in path
// order (folder by folder, file names in natural order). Other files are left out.
const UPLOADABLE = /\.(mp3|wav|flac|m4a|aac|ogg|opus|aiff?|wma|alac|ape|mp4|zip)$/i;
async function droppedFiles(dataTransfer) {
  const entries = [...(dataTransfer?.items || [])].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...(dataTransfer?.files || [])].filter(file => UPLOADABLE.test(file.name));
  const found = [];
  const readAll = reader => new Promise(resolve => {
    const all = [];
    const next = () => reader.readEntries(batch => {
      if (!batch.length) return resolve(all);
      all.push(...batch);
      next();
    }, () => resolve(all));
    next();
  });
  // Every subfolder (album) and file is read at the same time; the order is restored by path below.
  const walk = async entry => {
    if (entry.isFile) {
      if (!UPLOADABLE.test(entry.name)) return;
      const file = await new Promise(resolve => entry.file(resolve, () => resolve(null)));
      if (file) found.push({ file, path: entry.fullPath || file.name });
    } else if (entry.isDirectory) {
      await Promise.all((await readAll(entry.createReader())).map(walk));
    }
  };
  await Promise.all(entries.map(walk));
  found.sort((a, b) => a.path.localeCompare(b.path, 'ko', { numeric: true }));
  return found.map(item => {
    item.file.relativePath = item.path.replace(/^\//, '');
    return item.file;
  });
}
async function showHome() {
  state.view = 'home';
  state.activeFolderId = null;
  state.folderData = null;
  state.searchText = '';
  await refreshAll();
  $('#mainContent').scrollTo({ top: 0 });
}

/* ---------- Trash (#/trash) ----------
   Deleted mixsets and tracks stay 30 days: restore, delete for good, or empty the trash. */
async function showTrash() {
  state.view = 'trash';
  state.activeFolderId = null;
  state.folderData = null;
  renderApp();
  $('#trashList').innerHTML = '<p class="muted recommend-note">불러오는 중…</p>';
  try {
    const data = await api('/api/trash');
    state.trash = data.items || [];
  } catch (error) {
    $('#trashList').innerHTML = `<p class="form-error recommend-note">${escapeHtml(error.message)}</p>`;
    return;
  }
  renderTrash();
}
function renderTrash() {
  const items = state.trash || [];
  $('[data-action="empty-trash"]').disabled = !items.length;
  if (!items.length) {
    $('#trashList').innerHTML = '<p class="muted recommend-note">휴지통이 비어 있습니다.</p>';
    return;
  }
  $('#trashList').innerHTML = items.map(item => {
    const days = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 86400000));
    return `
      <div class="trash-row">
        <div class="thumb">${ICONS.note}</div>
        <div class="t-text">
          <div class="t-title">${escapeHtml(item.name)}</div>
          <div class="t-artist">${escapeHtml((item.kind === 'track'
            ? [item.artist, item.folderName ? `믹셋 “${item.folderName}”의 곡` : '곡', formatDuration(item.duration), formatBytes(item.sizeBytes), `${days}일 뒤 영구 삭제`]
            : [`${item.fileCount}곡`, totalDurationLabel([{ duration: item.duration }]), formatBytes(item.sizeBytes), `${days}일 뒤 영구 삭제`]).filter(Boolean).join(' · '))}</div>
        </div>
        <button class="btn btn-secondary btn-small" data-action="restore-trash" data-id="${escapeHtml(item.id)}">복원</button>
        <button class="btn btn-danger btn-small" data-action="delete-trash" data-id="${escapeHtml(item.id)}">영구 삭제</button>
      </div>`;
  }).join('');
}
async function restoreTrash(id) {
  try {
    const result = await api(`/api/trash/${encodeURIComponent(id)}/restore`, { method: 'POST', body: {} });
    toast(result.kind === 'track' ? `“${result.file.title}”을 믹셋 “${result.folder.name}”에 복원했습니다.` : `“${result.folder.name}”을 복원했습니다.`);
    await refreshAll();
    await showTrash();
  } catch (error) { toast(error.message, 'error'); }
}
async function deleteTrash(id) {
  const item = (state.trash || []).find(entry => entry.id === id);
  if (!item || !await uiConfirm(item.kind === 'track' ? `“${item.name}”을 영구 삭제합니다. 되돌릴 수 없습니다.` : `“${item.name}”과 안의 곡 ${item.fileCount}개를 영구 삭제합니다. 되돌릴 수 없습니다.`, '영구 삭제', { danger: true, confirmLabel: '영구 삭제' })) return;
  try {
    await api(`/api/trash/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await showTrash();
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function emptyTrash() {
  const items = state.trash || [];
  if (!items.length || !await uiConfirm(`휴지통의 항목 ${items.length}개(믹셋·곡)를 모두 영구 삭제합니다. 되돌릴 수 없습니다.`, '휴지통 비우기', { danger: true, confirmLabel: '모두 영구 삭제' })) return;
  try {
    await api('/api/trash', { method: 'DELETE' });
    await showTrash();
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- Artist page (#/artist?url=...) ----------
   Like a streaming service: the artist's picture and name, their tracks (preview, add) and albums. */
async function showArtist(url) {
  state.view = 'artist';
  state.activeFolderId = null;
  state.folderData = null;
  renderApp();
  if (state.artist?.url === url && (state.artist.data || state.artist.loading)) return renderArtist();
  const artist = { url, data: null, loading: true, error: '', added: new Set() };
  state.artist = artist;
  renderArtist();
  $('#mainContent').scrollTo({ top: 0 });
  try {
    artist.data = await api(`/api/artist?url=${encodeURIComponent(url)}`);
    prefetchPreviews(artist.data.tracks.slice(0, 3));
  } catch (error) {
    artist.error = error.message;
  } finally {
    artist.loading = false;
    if (state.artist === artist) renderArtist();
  }
}
function renderArtist() {
  const artist = state.artist;
  if (!artist) return;
  const data = artist.data;
  const back = '<button type="button" class="btn btn-text" data-action="go-back">← 뒤로</button>';
  if (!data) {
    $('#artistHead').innerHTML = `<div>${back}<p class="${artist.error ? 'form-error' : 'muted'} recommend-note">${escapeHtml(artist.error || '아티스트 정보를 불러오는 중…')}</p></div>`;
    $('#artistTracks').innerHTML = '';
    $('#artistAlbums').innerHTML = '';
    $('#artistAlbumsTitle').hidden = true;
    return;
  }
  const meta = [data.platform, data.followers ? `구독자 ${formatCount(data.followers)}` : '', `${data.tracks.length}곡${data.tracks.length >= 60 ? '+' : ''}`, data.albums.length ? `앨범 ${data.albums.length}` : ''];
  $('#artistHead').innerHTML = `
    <div class="pick-art artist-art">${data.thumbnail ? `<img src="${escapeHtml(data.thumbnail)}" alt="" referrerpolicy="no-referrer">` : ICONS.note}</div>
    <div>
      ${back}
      <div class="muted artist-kind">아티스트</div>
      <h1>${escapeHtml(data.name)}</h1>
      <p class="muted">${escapeHtml(meta.filter(Boolean).join(' · '))}</p>
      <div class="pick-actions">
        <button class="btn btn-primary" data-action="import-artist" data-mode="new">모든 곡 새 믹셋으로</button>
        <button class="btn btn-secondary" data-action="import-artist" data-mode="existing">기존 믹셋에 추가</button>
        <a class="btn btn-text" href="${escapeHtml(data.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(data.platform)}에서 열기</a>
      </div>
    </div>`;
  $('#artistTracks').innerHTML = data.tracks.length
    ? data.tracks.map(track => previewRowHtml(track, 'artist', '')).join('')
    : '<p class="muted recommend-note">곡을 찾지 못했습니다.</p>';
  $('#artistAlbumsTitle').hidden = !data.albums.length;
  $('#artistAlbums').innerHTML = data.albums.map(albumCardHtml).join('');
  updatePlayingState();
}
// All of the artist's tracks (their channel's videos / SoundCloud tracks) as one playlist download.
async function importArtist(mode) {
  const data = state.artist?.data;
  if (!data) return;
  const links = data.tracksUrl;
  try {
    if (mode === 'new') {
      const created = await api('/api/folders', { method: 'POST', body: { name: data.name.slice(0, 60) } });
      await api(`/api/folders/${encodeURIComponent(created.folder.id)}/links`, { method: 'POST', body: { links, mode: 'playlist' } });
      toast(`“${created.folder.name}” 믹셋을 만들고 다운로드를 시작했습니다.`);
      await refreshAll();
      return openFolder(created.folder.id);
    }
    const folders = state.cloud?.folders || [];
    if (!folders.length) return importArtist('new');
    const result = await uiPick({
      title: '믹셋에 아티스트 곡 추가', message: `${data.name}의 모든 곡`, choices: folderChoices(folders), confirmLabel: '추가', multiple: true,
      run: ids => addLinksTo(ids, links, 'playlist')
    });
    if (!result) return;
    toast(addedMessage(result, folders, '다운로드를 시작했습니다.'));
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- Genre picks (sidebar) ----------
   Ready-made YouTube / SoundCloud playlists and albums per genre (#/discover/<genre>); one can be
   opened (#/discover/list?url=...) to preview its tracks and imported into a mixset as a whole. */
function openDiscover() { navigate(state.discover.genreId ? `#/discover/${encodeURIComponent(state.discover.genreId)}` : '#/discover'); }
async function showDiscover(genreId, refresh = false) {
  state.view = 'discover';
  state.activeFolderId = null;
  state.folderData = null;
  renderApp();
  const discover = state.discover;
  try {
    if (!discover.genres.length) discover.genres = (await api('/api/discover/genres')).genres || [];
  } catch (error) {
    discover.error = error.message;
  }
  const genre = discover.genres.find(item => item.id === genreId) || discover.genres[0];
  if (!genre) return renderDiscover();
  if (genre.id !== genreId) return navigate(`#/discover/${encodeURIComponent(genre.id)}`, { replace: true });
  if (discover.genreId === genre.id && discover.items.length && !refresh) return renderDiscover();
  Object.assign(discover, { genreId: genre.id, items: [], loading: true, error: '' });
  renderDiscover();
  try {
    const data = await api(`/api/discover/genre/${encodeURIComponent(genre.id)}${refresh ? '?refresh=1' : ''}`);
    if (discover.genreId === genre.id) discover.items = data.items || [];
  } catch (error) {
    if (discover.genreId === genre.id) discover.error = error.message;
  } finally {
    if (discover.genreId === genre.id) {
      discover.loading = false;
      renderDiscover();
    }
  }
}
function pickArt(url) { return coverThumb(url ? [url] : []); }
function renderDiscover() {
  const discover = state.discover;
  $('#genreChips').innerHTML = discover.genres.map(genre => `
    <a class="genre-chip${genre.id === discover.genreId ? ' active' : ''}" href="#/discover/${encodeURIComponent(genre.id)}" role="tab" aria-selected="${genre.id === discover.genreId}">${escapeHtml(genre.label)}</a>`).join('');
  let body;
  if (discover.loading) body = '<p class="muted recommend-note">YouTube · SoundCloud에서 플레이리스트를 찾는 중…</p>';
  else if (discover.error) body = `<p class="form-error recommend-note">${escapeHtml(discover.error)}</p>`;
  else if (!discover.items.length) body = '<p class="muted recommend-note">찾은 플레이리스트가 없습니다. 새로고침해 보세요.</p>';
  else body = discover.items.map(item => `
      <a class="card pick-card" href="#/discover/list?url=${encodeURIComponent(item.url)}">
        <div class="card-art">${pickArt(item.thumbnail)}</div>
        <div class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
        <div class="card-sub"><span class="pick-badge">${item.kind === 'album' ? '앨범' : '플리'}</span>${escapeHtml([item.platform, item.owner].filter(Boolean).join(' · '))}</div>
      </a>`).join('');
  $('#pickGrid').innerHTML = body;
}
async function showPick(url) {
  state.view = 'discoverList';
  state.activeFolderId = null;
  state.folderData = null;
  renderApp();
  const current = state.discover.list;
  if (current?.url === url && (current.data || current.loading)) return renderPick();
  const list = { url, data: null, loading: true, error: '', added: new Set() };
  state.discover.list = list;
  renderPick();
  $('#mainContent').scrollTo({ top: 0 });
  try {
    list.data = await api(`/api/discover/list?url=${encodeURIComponent(url)}`);
    prefetchPreviews(list.data.tracks.slice(0, 3));
  } catch (error) {
    list.error = error.message;
  } finally {
    list.loading = false;
    if (state.discover.list === list) renderPick();
  }
}
function renderPick() {
  const list = state.discover.list;
  if (!list) return;
  const data = list.data;
  const back = '<button type="button" class="btn btn-text" data-action="go-back">← 뒤로</button>';
  if (!data) {
    $('#pickHead').innerHTML = `<div>${back}<p class="${list.error ? 'form-error' : 'muted'} recommend-note">${escapeHtml(list.error || '플레이리스트를 불러오는 중…')}</p></div>`;
    $('#pickTracks').innerHTML = '';
    return;
  }
  $('#pickHead').innerHTML = `
    <div class="pick-art">${data.thumbnail ? `<img src="${escapeHtml(data.thumbnail)}" alt="" referrerpolicy="no-referrer">` : ICONS.note}</div>
    <div>
      ${back}
      <h1>${escapeHtml(data.title || '플레이리스트')}</h1>
      <p class="muted">${escapeHtml([data.platform, data.owner, `${data.count}곡`].filter(Boolean).join(' · '))}</p>
      <div class="pick-actions">
        <button class="btn btn-primary" data-action="import-pick" data-mode="new">새 믹셋으로 가져오기</button>
        <button class="btn btn-secondary" data-action="import-pick" data-mode="existing">기존 믹셋에 추가</button>
        <a class="btn btn-text" href="${escapeHtml(data.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(data.platform)}에서 열기</a>
      </div>
    </div>`;
  $('#pickTracks').innerHTML = data.tracks.map(track => previewRowHtml(track, 'pick', '')).join('');
  updatePlayingState();
}
// Imports the whole playlist/album: into a new mixset named after it, or into a chosen one. Tracks are
// downloaded in playlist order like any playlist link.
async function importPick(mode) {
  const data = state.discover.list?.data;
  if (!data) return;
  try {
    if (mode === 'new') {
      const created = await api('/api/folders', { method: 'POST', body: { name: (data.title || '새 믹셋').slice(0, 60) } });
      await api(`/api/folders/${encodeURIComponent(created.folder.id)}/links`, { method: 'POST', body: { links: data.url, mode: 'playlist' } });
      toast(`“${created.folder.name}” 믹셋을 만들고 ${data.count}곡 다운로드를 시작했습니다.`);
      await refreshAll();
      return openFolder(created.folder.id);
    }
    const folders = state.cloud?.folders || [];
    if (!folders.length) return importPick('new');
    const result = await uiPick({
      title: '믹셋에 플레이리스트 추가', message: `${data.title} · ${data.count}곡`, choices: folderChoices(folders), confirmLabel: '추가', multiple: true,
      run: ids => addLinksTo(ids, data.url, 'playlist')
    });
    if (!result) return;
    toast(addedMessage(result, folders, '플레이리스트 다운로드를 시작했습니다.'));
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- Search page (below Home) ----------
   The query is part of the address (#/search?q=...), so back returns to the previous search. */
// Search page: everything (top results of each kind), or only songs, albums or artists (?type=). Each
// kind is kept per query, so switching between them is instant.
function showSearchPage(query, type = 'all') {
  state.view = 'search';
  state.activeFolderId = null;
  state.folderData = null;
  state.pageSearch.type = type;
  $('#pageSearchInput').value = query;
  renderApp();
  const search = state.pageSearch;
  if (!query) {
    renderPageSearch();
    return $('#pageSearchInput').focus();
  }
  const kinds = type === 'all' ? ['songs', 'artists', 'albums'] : [type];
  for (const kind of kinds) {
    if (kind === 'songs') {
      if (query !== search.query || search.error) void runPageSearch(query);
    } else if (query !== search[kind].query || search[kind].error) void runBrowseSearch(kind, query);
  }
  return renderPageSearch();
}
async function runBrowseSearch(type, query) {
  const slot = state.pageSearch[type];
  Object.assign(slot, { query, items: [], loading: true, error: '' });
  renderPageSearch();
  try {
    if (type === 'albums') {
      const data = await api(`/api/search/albums?q=${encodeURIComponent(query)}`);
      if (slot.query === query) slot.items = data.items || [];
    } else {
      // Artists: each platform answers on its own and is shown as soon as it does.
      const lists = { youtube: [], soundcloud: [] };
      await Promise.all(['youtube', 'soundcloud'].map(async platform => {
        const data = await api(`/api/search/artists?q=${encodeURIComponent(query)}&platform=${platform}`).catch(() => ({ items: [] }));
        lists[platform] = data.items || [];
        if (slot.query !== query) return;
        slot.items = [];
        for (let index = 0; index < Math.max(lists.youtube.length, lists.soundcloud.length); index += 1) {
          if (lists.youtube[index]) slot.items.push(lists.youtube[index]);
          if (lists.soundcloud[index]) slot.items.push(lists.soundcloud[index]);
        }
        renderPageSearch();
      }));
    }
  } catch (error) {
    if (slot.query === query) slot.error = error.message;
  } finally {
    if (slot.query === query) {
      slot.loading = false;
      renderPageSearch();
    }
  }
}
function albumCardHtml(item) {
  return `
      <a class="card pick-card" href="#/discover/list?url=${encodeURIComponent(item.url)}">
        <div class="card-art">${pickArt(item.thumbnail)}</div>
        <div class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
        <div class="card-sub"><span class="pick-badge">${item.kind === 'album' ? '앨범' : '플리'}</span>${escapeHtml([item.platform, item.owner].filter(Boolean).join(' · '))}</div>
      </a>`;
}
function artistCardHtml(item) {
  const followers = item.followers ? `구독자 ${formatCount(item.followers)}` : '';
  return `
      <a class="card artist-card" href="#/artist?url=${encodeURIComponent(item.url)}">
        <div class="card-art">${pickArt(item.thumbnail)}</div>
        <div class="card-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
        <div class="card-sub">${escapeHtml(['아티스트', item.platform, followers].filter(Boolean).join(' · '))}</div>
      </a>`;
}
function formatCount(value) {
  if (value >= 1e8) return `${(value / 1e8).toFixed(1).replace(/\.0$/, '')}억`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1).replace(/\.0$/, '')}만`;
  return String(value);
}
function renderPageSearch() {
  const search = state.pageSearch;
  for (const button of $$('[data-search-type]')) {
    const on = button.dataset.searchType === search.type;
    button.classList.toggle('on', on);
    button.setAttribute('aria-selected', String(on));
  }
  const songs = search.type === 'songs';
  const all = search.type === 'all';
  $('#pageSearchResults').hidden = !songs;
  $('#pageSearchGrid').hidden = songs || all;
  $('#pageSearchAll').hidden = !all;
  $('#pageSearchNote').textContent = songs || all ? '커버를 누르면 믹셋에 넣지 않고 미리 들을 수 있습니다. 추가를 누르면 넣을 믹셋을 고릅니다.'
    : search.type === 'albums' ? '앨범을 열어 곡을 미리 듣고, 통째로 믹셋에 가져올 수 있습니다.' : '아티스트를 누르면 곡과 앨범을 볼 수 있습니다.';
  if (all) return renderSearchAll();
  if (!songs) {
    const slot = search[search.type];
    const empty = $('#pageSearchInput').value.trim() ? (slot.loading ? '' : '검색 결과가 없습니다.') : '';
    const cards = slot.items.map(search.type === 'albums' ? albumCardHtml : artistCardHtml).join('');
    $('#pageSearchGrid').innerHTML = slot.error ? `<p class="form-error recommend-note">${escapeHtml(slot.error)}</p>`
      : cards + (slot.loading ? `<p class="muted recommend-note">${slot.items.length ? '더 찾는 중…' : 'YouTube · SoundCloud에서 찾는 중…'}</p>` : (!cards && empty ? `<p class="muted recommend-note">${empty}</p>` : ''));
    return;
  }
  let body = '';
  if (search.loading && !search.items.length) body = '<p class="muted recommend-note">YouTube · SoundCloud에서 찾는 중…</p>';
  else if (search.error) body = `<p class="form-error recommend-note">${escapeHtml(search.error)}</p>`;
  else if (search.done && !search.items.length) body = '<p class="muted recommend-note">검색 결과가 없습니다.</p>';
  else body = search.items.map(item => previewRowHtml(item, 'page', '')).join('')
    + (search.loading ? '<p class="muted recommend-note">다른 플랫폼에서 더 찾는 중…</p>' : '');
  $('#pageSearchResults').innerHTML = body;
  updatePlayingState();
}
// "전체": the first results of each kind in sections (artists, songs, albums), each with "모두 보기".
function renderSearchAll() {
  const search = state.pageSearch;
  const query = $('#pageSearchInput').value.trim();
  if (!query) {
    $('#pageSearchAll').innerHTML = '';
    return;
  }
  const status = (slot, count) => slot.error ? `<p class="form-error recommend-note">${escapeHtml(slot.error)}</p>`
    : slot.loading && !count ? '<p class="muted recommend-note">찾는 중…</p>'
      : !count ? '<p class="muted recommend-note">결과가 없습니다.</p>' : '';
  const section = (type, title, body, count, total) => `
    <section class="search-section">
      <div class="search-section-head"><h2 class="section-title">${title}</h2>
        ${total > count ? `<button type="button" class="btn btn-text btn-small" data-search-type="${type}">모두 보기</button>` : ''}</div>
      ${body}
    </section>`;
  const artists = search.artists.items.slice(0, 6);
  const songs = search.items.slice(0, 6);
  const albums = search.albums.items.slice(0, 6);
  const songSlot = { error: search.error, loading: search.loading };
  $('#pageSearchAll').innerHTML =
    section('artists', '아티스트', status(search.artists, artists.length) + `<div class="card-grid search-row-grid">${artists.map(artistCardHtml).join('')}</div>`, artists.length, search.artists.items.length)
    + section('songs', '곡', status(songSlot, songs.length) + `<div class="recommend-list">${songs.map(item => previewRowHtml(item, 'page', '')).join('')}</div>`, songs.length, search.items.length)
    + section('albums', '앨범', status(search.albums, albums.length) + `<div class="card-grid search-row-grid">${albums.map(albumCardHtml).join('')}</div>`, albums.length, search.albums.items.length);
  updatePlayingState();
}
async function runPageSearch(query) {
  const search = state.pageSearch;
  Object.assign(search, { query, loading: true, error: '', items: [], done: false });
  renderPageSearch();
  try {
    await searchBothPlatforms(query, '', items => {
      if (search.query !== query) return;
      search.items = items;
      renderPageSearch();
      prefetchPreviews(items.slice(0, 4));
    });
  } catch (error) {
    if (search.query === query) search.error = error.message;
  } finally {
    if (search.query === query) {
      search.loading = false;
      search.done = true;
      renderPageSearch();
    }
  }
}
// Adding from the search page (or a genre pick) asks which mixset to add to (the last opened one first).
// Mixsets to pick from, the last one used first.
function folderChoices(folders) {
  return [...folders]
    .sort((a, b) => (b.id === state.lastFolderId) - (a.id === state.lastFolderId))
    .map(folder => ({ value: folder.id, label: `${folder.name} · ${folder.fileCount}곡`, folder }));
}
async function addLinksTo(ids, links, mode) {
  for (const id of ids) await api(`/api/folders/${encodeURIComponent(id)}/links`, { method: 'POST', body: { links, mode } });
  state.lastFolderId = ids[0];
  return ids;
}
function addedMessage(ids, folders, tail) {
  const names = ids.map(id => folders.find(folder => folder.id === id)?.name || '믹셋');
  return `${names.length > 1 ? `${names.length}개 믹셋(${names.join(', ')})` : `“${names[0]}”`}에 ${tail}`;
}
async function addPageSearchResult(url, items = state.pageSearch.items) {
  const item = items.find(entry => entry.url === url);
  const folders = state.cloud?.folders || [];
  if (!item) return;
  if (!folders.length) return toast('먼저 믹셋을 만드세요.', 'error');
  const result = await uiPick({
    title: '믹셋에 추가', message: `${item.title} · ${item.platform}`, choices: folderChoices(folders), confirmLabel: '추가', multiple: true,
    run: ids => addLinksTo(ids, url, 'single')
  });
  if (!result) return;
  toast(addedMessage(result, folders, '추가했습니다. 다운로드가 시작됩니다.'));
  await refreshAll();
}

/* ---------- Dialogs ---------- */
function openModal(modal) {
  modal.hidden = false;
}
function closeModal(modal) {
  modal.hidden = true;
}
function showAddModal() {
  if (!state.activeFolderId) return;
  $('#linksInput').value = '';
  $('#linkFormError').textContent = '';
  $('#uploadFormError').textContent = '';
  state.pendingFiles = [];
  updateSelectedFiles();
  $('#uploadProgressWrap').hidden = true;
  $('#uploadSubmit').disabled = false;
  setAddTab('links');
  openModal($('#addModal'));
  setTimeout(() => $('#linksInput').focus(), 30);
}
function closeAddModal() {
  if (state.uploading) return toast('업로드가 끝난 뒤 닫아 주세요.', 'error');
  closeModal($('#addModal'));
}
function setAddTab(tab) {
  state.addTab = tab;
  $$('.tab').forEach(button => {
    const selected = button.dataset.addTab === tab;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-selected', String(selected));
  });
  $('#linksForm').hidden = tab !== 'links';
  $('#uploadForm').hidden = tab !== 'upload';
  $('#searchForm').hidden = tab !== 'search';
  $('#otherForm').hidden = tab !== 'other';
  if (tab === 'search') $('#searchInput').focus();
  if (tab === 'other') {
    state.other = { folderId: '', files: [], selected: new Set(), loading: false };
    $('#otherFilter').value = '';
    renderOther();
  }
}

/* ---------- Add from another mixset ----------
   The add dialog's "다른 믹셋" tab: choose a mixset (cover grid), tick its tracks and copy them into
   the open mixset. Tracks already in it are marked and cannot be ticked. */
function renderOther() {
  const other = state.other;
  const target = state.activeFolderId;
  $('#otherError').textContent = '';
  if (!other.folderId) {
    const folders = (state.cloud?.folders || []).filter(folder => folder.id !== target && folder.fileCount);
    $('#otherHead').innerHTML = '<span class="muted">곡을 가져올 믹셋을 고르세요.</span>';
    $('#otherFilter').hidden = true;
    $('#otherBody').innerHTML = folders.length
      ? `<div class="folder-pick-grid">${folders.map(folder => folderTile(folder, `data-other-folder="${escapeHtml(folder.id)}"`)).join('')}</div>`
      : '<p class="muted">곡이 있는 다른 믹셋이 없습니다.</p>';
    $('#otherSubmit').disabled = true;
    $('#otherSubmit').textContent = '추가';
    return;
  }
  const folder = (state.cloud?.folders || []).find(item => item.id === other.folderId);
  const keyOf = file => file.sourceKey || String(file.title || '').toLocaleLowerCase();
  const known = new Set((state.folderData?.files || []).map(keyOf));
  const has = file => known.has(keyOf(file));
  const query = $('#otherFilter').value.trim().toLocaleLowerCase();
  const shown = other.files.filter(file => !query || `${file.title} ${file.artist || ''}`.toLocaleLowerCase().includes(query));
  const selectable = shown.filter(file => !has(file));
  const allOn = selectable.length && selectable.every(file => other.selected.has(file.id));
  $('#otherHead').innerHTML = `<button type="button" class="btn btn-secondary btn-small" data-other-back>← 믹셋 목록</button>
    <strong class="other-name">${escapeHtml(folder?.name || '')}</strong>
    <label class="mix-check"><input type="checkbox" data-other-all ${allOn ? 'checked' : ''} ${selectable.length ? '' : 'disabled'}> 모두 선택</label>`;
  $('#otherFilter').hidden = false;
  $('#otherBody').innerHTML = other.loading ? '<p class="muted">불러오는 중…</p>' : shown.length ? shown.map(file => {
    const inside = has(file);
    return `<label class="other-track${inside ? ' is-in' : ''}">
      <input type="checkbox" data-other-file="${escapeHtml(file.id)}" ${other.selected.has(file.id) ? 'checked' : ''} ${inside ? 'disabled' : ''}>
      ${coverThumb(file.coverUrl ? [file.coverUrl] : [], 'other-track-cover')}
      <span class="other-track-text"><span class="other-track-title">${escapeHtml(file.title)}</span><span class="muted">${escapeHtml(file.artist || 'Anonymous Artist')}${file.bpm ? ` · ${Math.round(file.bpm)} BPM` : ''}${inside ? ' · 이미 있음' : ''}</span></span>
    </label>`;
  }).join('') : '<p class="muted">곡이 없습니다.</p>';
  $('#otherSubmit').disabled = !other.selected.size;
  $('#otherSubmit').textContent = other.selected.size ? `${other.selected.size}곡 추가` : '추가';
}
async function openOtherFolder(folderId) {
  const other = state.other;
  Object.assign(other, { folderId, files: [], selected: new Set(), loading: true });
  $('#otherFilter').value = '';
  renderOther();
  try {
    const data = await api(`/api/folders/${encodeURIComponent(folderId)}`);
    if (state.other !== other || other.folderId !== folderId) return;
    other.files = data.files || [];
  } catch (error) {
    $('#otherError').textContent = error.message;
  }
  other.loading = false;
  renderOther();
}
async function submitOther() {
  const other = state.other;
  const target = state.activeFolderId;
  const ids = other.files.filter(file => other.selected.has(file.id)).map(file => file.id);
  if (!ids.length || !target) return;
  const button = $('#otherSubmit');
  button.disabled = true;
  let added = 0;
  let duplicates = 0;
  try {
    for (const [index, id] of ids.entries()) {
      button.textContent = `추가 중 ${index + 1}/${ids.length}`;
      const result = await api(`/api/files/${encodeURIComponent(id)}/copy`, { method: 'POST', body: { targetFolderId: target } });
      if (result.duplicate) duplicates += 1;
      else added += 1;
    }
  } catch (error) {
    $('#otherError').textContent = error.message;
    button.disabled = false;
    button.textContent = '다시 시도';
    await refreshAll();
    return;
  }
  closeModal($('#addModal'));
  await refreshAll();
  toast(`${added}곡을 추가했습니다.${duplicates ? ` 이미 있던 ${duplicates}곡은 건너뛰었습니다.` : ''}`);
}
document.addEventListener('DOMContentLoaded', () => {
  $('#otherForm').addEventListener('submit', event => {
    event.preventDefault();
    void submitOther();
  });
  $('#otherFilter').addEventListener('input', () => renderOther());
  $('#otherForm').addEventListener('click', event => {
    const tile = event.target.closest('[data-other-folder]');
    if (tile) return void openOtherFolder(tile.dataset.otherFolder);
    if (event.target.closest('[data-other-back]')) {
      Object.assign(state.other, { folderId: '', files: [], selected: new Set() });
      renderOther();
    }
  });
  $('#otherForm').addEventListener('change', event => {
    const other = state.other;
    const box = event.target.closest('[data-other-file]');
    if (box) {
      if (box.checked) other.selected.add(box.dataset.otherFile);
      else other.selected.delete(box.dataset.otherFile);
      return renderOther();
    }
    if (event.target.closest('[data-other-all]')) {
      for (const input of $$('#otherBody [data-other-file]:not(:disabled)')) {
        if (event.target.checked) other.selected.add(input.dataset.otherFile);
        else other.selected.delete(input.dataset.otherFile);
      }
      renderOther();
    }
  });
});

// Generic text input / confirmation dialog. `danger` turns the confirm button red.
function uiPrompt(message, value = '', options = {}) {
  return new Promise(resolve => {
    const layer = $('#inputDialog');
    const form = $('#inputDialogForm');
    const input = $('#inputDialogValue');
    const confirmButton = $('#inputDialogConfirm');
    $('#inputDialogTitle').textContent = options.title || '';
    $('#inputDialogMessage').textContent = message;
    $('#inputDialogMessage').hidden = !message;
    input.hidden = Boolean(options.confirm);
    input.value = value ?? '';
    confirmButton.textContent = options.confirmLabel || '확인';
    $('#inputDialogForm [data-dialog-cancel]').textContent = options.cancelLabel || '취소';
    confirmButton.className = `btn ${options.danger ? 'btn-danger' : 'btn-primary'}`;
    openModal(layer);
    const finish = result => {
      closeModal(layer);
      form.removeEventListener('submit', submit);
      layer.removeEventListener('click', click);
      document.removeEventListener('keydown', keydown);
      resolve(result);
    };
    const submit = event => { event.preventDefault(); finish(options.confirm ? true : input.value); };
    const click = event => { if (event.target === layer || event.target.closest('[data-dialog-cancel]')) finish(null); };
    const keydown = event => { if (event.key === 'Escape') finish(null); };
    form.addEventListener('submit', submit);
    layer.addEventListener('click', click);
    document.addEventListener('keydown', keydown);
    requestAnimationFrame(() => { if (options.confirm) confirmButton.focus(); else { input.focus(); input.select(); } });
  });
}
async function uiConfirm(message, title, options = {}) {
  return (await uiPrompt(message, '', { ...options, title, confirm: true })) === true;
}
// Select dialog. `run(value)` performs the action; a thrown error is shown in the dialog and it stays open.
// Select dialog. `run(value)` performs the action (with `multiple`, `run(values)` gets every mixset
// picked); a thrown error is shown in the dialog and it stays open. Mixsets are a grid of covers: a tap
// selects (or, with `multiple`, toggles) a mixset and nothing happens until the confirm button.
function uiPick({ title, message, choices, confirmLabel, danger, run, multiple = false }) {
  return new Promise(resolve => {
    const layer = $('#pickModal');
    const form = $('#pickForm');
    const confirmButton = $('#pickConfirm');
    $('#pickTitle').textContent = title;
    $('#pickMessage').textContent = message + (multiple ? ' · 여러 믹셋을 고를 수 있습니다.' : '');
    $('#pickError').textContent = '';
    $('#pickSelect').innerHTML = choices.map(choice => `<option value="${escapeHtml(choice.value)}">${escapeHtml(choice.label)}</option>`).join('');
    const grid = choices.some(choice => choice.folder);
    const selected = new Set(grid && !multiple && choices[0] ? [choices[0].value] : []);
    $('#pickSelect').hidden = grid;
    $('#pickFolders').hidden = !grid;
    $('#pickFolders').setAttribute('aria-multiselectable', String(multiple));
    $('#pickFolders').innerHTML = grid ? choices.map(choice => folderTile(choice.folder, `data-pick-value="${escapeHtml(choice.value)}" role="option" aria-selected="${selected.has(choice.value)}"`, selected.has(choice.value))).join('') : '';
    form.classList.toggle('dialog-grid', grid);
    confirmButton.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    const sync = () => {
      for (const tile of $$('#pickFolders [data-pick-value]')) {
        const on = selected.has(tile.dataset.pickValue);
        tile.classList.toggle('on', on);
        tile.setAttribute('aria-selected', String(on));
      }
      confirmButton.textContent = multiple && selected.size > 1 ? `${selected.size}개 믹셋에 ${confirmLabel}` : confirmLabel;
      confirmButton.disabled = grid && !selected.size;
    };
    sync();
    openModal(layer);
    const finish = result => {
      closeModal(layer);
      form.removeEventListener('submit', submit);
      layer.removeEventListener('click', click);
      document.removeEventListener('keydown', keydown);
      resolve(result);
    };
    const submit = async event => {
      event.preventDefault();
      confirmButton.disabled = true;
      try {
        const values = grid ? [...selected] : [$('#pickSelect').value];
        const result = await run(multiple ? values : values[0]);
        finish(result);
      } catch (error) {
        $('#pickError').textContent = error.message;
        confirmButton.disabled = false;
      }
    };
    const click = event => {
      if (event.target === layer || event.target.closest('[data-pick-cancel]')) return finish(null);
      const tile = event.target.closest('[data-pick-value]');
      if (!tile) return;
      const value = tile.dataset.pickValue;
      if (multiple) {
        if (selected.has(value)) selected.delete(value);
        else selected.add(value);
      } else {
        selected.clear();
        selected.add(value);
      }
      sync();
    };
    const keydown = event => { if (event.key === 'Escape') finish(null); };
    form.addEventListener('submit', submit);
    layer.addEventListener('click', click);
    document.addEventListener('keydown', keydown);
    requestAnimationFrame(() => (grid ? $('#pickFolders [data-pick-value]') : $('#pickSelect'))?.focus());
  });
}
// A mixset as a tile: cover, name and track count.
function folderTile(folder, attributes = '', selected = false) {
  return `<button type="button" class="folder-tile${selected ? ' on' : ''}" ${attributes}>
    ${coverThumb(folderCoverUrls(folder), 'folder-tile-cover')}
    <span class="folder-tile-name">${escapeHtml(folder.name)}</span>
    <span class="folder-tile-meta">${folder.fileCount}곡</span>
  </button>`;
}
function otherFolderChoices(excludeId) {
  return (state.cloud?.folders || []).filter(folder => folder.id !== excludeId)
    .map(folder => ({ value: folder.id, label: `${folder.name} · ${folder.fileCount}곡`, folder }));
}

/* ---------- Folder actions ---------- */
async function createFolder() {
  const name = await uiPrompt('', '', { title: '새 믹셋', confirmLabel: '만들기' });
  if (name === null || !name.trim()) return;
  try {
    const result = await api('/api/folders', { method: 'POST', body: { name: name.trim() } });
    await refreshAll();
    await openFolder(result.folder.id);
  } catch (error) { toast(error.message, 'error'); }
}
async function renameFolder() {
  const folder = state.folderData?.folder;
  if (!folder) return;
  const name = await uiPrompt('', folder.name, { title: '이름 변경', confirmLabel: '저장' });
  if (name === null || !name.trim()) return;
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}`, { method: 'PATCH', body: { name: name.trim() } });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function deleteFolder() {
  const folder = state.folderData?.folder;
  if (!folder) return;
  if (!await uiConfirm(`“${folder.name}”과 안의 곡 ${folder.fileCount}개를 휴지통으로 옮깁니다. 30일 안에 휴지통에서 복원할 수 있습니다.`, '믹셋 삭제', { danger: true, confirmLabel: '휴지통으로 이동' })) return;
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}`, { method: 'DELETE' });
    if (state.playQueue.some(file => file.folderId === folder.id)) closePlayer();
    state.activeFolderId = null;
    state.folderData = null;
    navigate('#/', { replace: true });
    toast('믹셋을 휴지통으로 옮겼습니다. 30일 안에 복원할 수 있습니다.');
  } catch (error) { toast(error.message, 'error'); }
}
async function duplicateFolder() {
  const folder = state.folderData?.folder;
  if (!folder) return;
  try {
    const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/duplicate`, { method: 'POST', body: {} });
    await refreshAll();
    await openFolder(result.folder.id);
    toast('믹셋을 복제했습니다.');
  } catch (error) { toast(error.message, 'error'); }
}
async function mergeFolder() {
  const target = state.folderData?.folder;
  if (!target) return;
  const choices = otherFolderChoices(target.id);
  if (!choices.length) return toast('병합할 다른 믹셋이 없습니다.', 'error');
  const result = await uiPick({
    title: '다른 믹셋 병합',
    message: `선택한 믹셋의 곡을 “${target.name}”으로 옮긴 뒤 선택한 믹셋을 삭제합니다. 같은 곡은 하나만 남기며, BPM·키가 분석된 파일을 우선 유지합니다.`,
    choices, confirmLabel: '병합', danger: true,
    run: sourceFolderId => api(`/api/folders/${encodeURIComponent(target.id)}/merge`, { method: 'POST', body: { sourceFolderId } })
  });
  if (!result) return;
  await refreshAll();
  toast(`병합 완료 · ${result.moved}곡 추가, 중복 ${result.duplicates}곡 정리`);
}
async function copyFile(id) {
  const file = knownFile(id);
  if (!file) return;
  const choices = otherFolderChoices(file.folderId);
  if (!choices.length) return toast('복사할 다른 믹셋이 없습니다.', 'error');
  const result = await uiPick({
    title: '다른 믹셋으로 복사', message: file.title, choices, confirmLabel: '복사',
    run: targetFolderId => api(`/api/files/${encodeURIComponent(id)}/copy`, { method: 'POST', body: { targetFolderId } })
  });
  if (!result) return;
  await refreshAll();
  toast(result.duplicate ? '이미 같은 곡이 있어 복사하지 않았습니다.' : '복사했습니다.');
}
async function setOrderMode(enabled) {
  const folder = state.folderData?.folder;
  if (!folder) return;
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}/order-mode`, { method: 'PATCH', body: { enabled } });
    await refreshAll();
    toast(enabled ? '순서 조정 켜짐 · 파일명 앞에 번호가 붙습니다.' : '순서 조정 꺼짐 · 원래 파일명으로 돌아갑니다.');
  } catch (error) {
    $('#orderToggle').checked = !enabled;
    toast(error.message, 'error');
  }
}
async function saveOrder(ids) {
  const folderId = state.folderData.folder.id;
  // Apply locally first so the list does not jump back while the request is in flight.
  const byId = new Map(state.folderData.files.map(file => [file.id, file]));
  state.folderData.files = ids.map((id, index) => ({ ...byId.get(id), orderIndex: index + 1 }));
  state.playQueue = state.playQueue.map(file => byId.get(file.id) || file);
  renderTracks();
  try {
    await api(`/api/folders/${encodeURIComponent(folderId)}/reorder`, { method: 'POST', body: { order: ids } });
  } catch (error) { toast(error.message, 'error'); }
  await refreshAll();
}

/* ---------- File actions ---------- */
/* ---------- Track edit (name and cover) ---------- */
// A track by id: in the open mixset, or the one playing (which may be from another mixset).
function knownFile(id) { return state.folderData?.files.find(item => item.id === id) || pcTrackFiles().find(item => item.id === id) || queueFile(id); }
function editingFile() { return state.editFile; }
function editableName(file) { return !file.local && folderOf(file)?.orderEnabled ? file.name.replace(/^\d{1,4} - /, '') : file.name; }
function renderEditCover(file) {
  $('#editTrackCover').innerHTML = file.coverUrl ? `<img src="${escapeHtml(file.coverUrl)}" alt="">` : ICONS.note;
  $('[data-action="edit-cover-remove"]').disabled = !file.coverUrl;
}
function editFile(id) {
  const file = knownFile(id);
  if (!file) return;
  state.editFile = file;
  state.editPcPath = pcEditPath(file);
  $('#editTrackName').value = editableName(file);
  $('#editTrackArtist').value = file.artist && file.artist !== 'Anonymous Artist' ? file.artist : '';
  $('#editTrackError').textContent = '';
  // Album, genre and year come from the file's tags (or what was saved in mixet).
  const setTags = (tags, initial = false) => {
    if (state.editFile !== file) return;
    const values = { album: tags.album || '', genre: tags.genre || '', year: tags.year || '' };
    for (const key of Object.keys(values)) {
      const input = $(`#editTrack${key[0].toUpperCase()}${key.slice(1)}`);
      if (initial || input.value === state.editTags?.[key]) input.value = values[key];
    }
    state.editTags = values;
  };
  const pc = pcTrackFiles().find(track => track.id === state.editPcPath);
  setTags(file.tags || pc?.tags || {}, true);
  $('#editTrackHelp').textContent = state.editPcPath ? '곡 정보와 커버 변경은 PC에 저장되고 서버로 동기화됩니다.'
    : '곡의 정보와 커버입니다. 박자·그리드·프레이즈·핫 큐는 “곡 편집”에서 바꿉니다. 저장하면 음원 파일의 태그에도 기록됩니다.';
  $('#editTrackForm .edit-cover').hidden = file.local && !desktop.info?.trackCoverSync;
  if (!file.local && pc?.tags?.album === undefined) {
    void api(`/api/files/${encodeURIComponent(id)}/tags`).then(setTags).catch(() => {});
  }
  renderEditCover(file);
  openModal($('#editTrackModal'));
  $('#editTrackName').focus();
}
function closeEditFile() {
  if (state.editBusy) return;
  closeModal($('#editTrackModal'));
  state.editFile = null;
  state.editPcPath = '';
}
async function saveEditFile(event) {
  event.preventDefault();
  const file = editingFile();
  if (!file) return closeEditFile();
  const name = $('#editTrackName').value.trim();
  if (!name) {
    $('#editTrackError').textContent = '이름을 입력하세요.';
    return;
  }
  const artist = $('#editTrackArtist').value.trim();
  const body = {};
  if (name !== editableName(file)) body.name = name;
  if (artist !== (file.artist && file.artist !== 'Anonymous Artist' ? file.artist : '')) body.artist = artist;
  for (const key of ['album', 'genre', 'year']) {
    const value = $(`#editTrack${key[0].toUpperCase()}${key.slice(1)}`).value.trim();
    if (value !== (state.editTags?.[key] || '')) body[key] = value;
  }
  try {
    const pc = state.editPcPath;
    if (Object.keys(body).length) await api(pc || `/api/files/${encodeURIComponent(file.id)}`, { method: 'PATCH', body });
    closeEditFile();
    if (pc) await refreshPcTracks();
    else await refreshAll();
  } catch (error) { $('#editTrackError').textContent = error.message; }
}
// The cover changes right away (it is also written into the file), independent of the name.
async function changeEditCover(request) {
  const file = editingFile();
  if (!file || state.editBusy || file.local && !desktop.info?.trackCoverSync) return;
  state.editBusy = true;
  $('#editTrackError').textContent = '';
  $('#editTrackCover').classList.add('loading');
  try {
    const pc = state.editPcPath;
    const result = await request(`${pc || `/api/files/${encodeURIComponent(file.id)}`}/cover`);
    renderEditCover(result.file);
    if (pc) await refreshPcTracks();
    else await refreshAll();
  } catch (error) { $('#editTrackError').textContent = error.message; }
  finally {
    state.editBusy = false;
    $('#editTrackCover').classList.remove('loading');
  }
}
function uploadEditCover(image) {
  const formData = new FormData();
  formData.append('image', image);
  return changeEditCover(url => api(url, { method: 'POST', body: formData }));
}
function removeEditCover() {
  return changeEditCover(url => api(url, { method: 'DELETE' }));
}
/* Deleted tracks go to the trash; the last deletions of this session can be undone with the toast's
   button or Ctrl+Z in the mixset (newest first). */
const deletedTracks = [];
function forgetDeletedTrack(id) {
  if (state.playingFileId === id) { closePlayer(); return; }
  queueForget(id);
  const queued = state.playQueue.findIndex(item => item.id === id);
  if (queued < 0) return;
  state.playQueue.splice(queued, 1);
  if (queued < state.playIndex) state.playIndex -= 1;
}
function retainedPcTrack(id) {
  return state.folderData && filesWithPcTracks(state.folderData).find(file => file.id === id && file.canTrashLocal);
}
async function deleteRetainedTrack(id) {
  const file = retainedPcTrack(id);
  if (!file || !await uiConfirm(`“${file.title}”을 PC 휴지통으로 보냅니다.`, 'PC에서 곡 삭제', { danger: true, confirmLabel: '삭제' })) return;
  try {
    await desktop.bridge.trashRetainedTrack({ name: file.pcMixsetName, relative: file.relative, fileId: file.recordedFileId, version: file.version });
    forgetDeletedTrack(id);
    toast('PC 휴지통으로 이동했습니다.', 'success');
    await refreshPcTracks();
  } catch (error) { toast(desktopError(error), 'error'); }
}
async function deleteFile(id) {
  const file = state.folderData?.files.find(item => item.id === id);
  if (!file || !await uiConfirm(`“${file.title}”을 삭제합니다. 휴지통에서 30일 동안 복원할 수 있습니다.`, '곡 삭제', { danger: true, confirmLabel: '삭제' })) return;
  try {
    const result = await api(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (result.trashId) {
      deletedTracks.push({ trashId: result.trashId, title: file.title, folderId: file.folderId });
      toast(`“${file.title}”을 삭제했습니다.`, 'success', { label: '되돌리기', run: () => undoDelete(result.trashId) });
    }
    forgetDeletedTrack(id);
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function undoDelete(trashId = deletedTracks[deletedTracks.length - 1]?.trashId) {
  const index = deletedTracks.findIndex(item => item.trashId === trashId);
  if (index < 0) return;
  const [item] = deletedTracks.splice(index, 1);
  try {
    await api(`/api/trash/${encodeURIComponent(item.trashId)}/restore`, { method: 'POST', body: {} });
    toast(`“${item.title}”을 되돌렸습니다.`);
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function reanalyze(id) {
  try {
    await api(`/api/files/${encodeURIComponent(id)}/analyze`, { method: 'POST', body: {} });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
function positionMenu(menu, anchor, align) {
  const edge = 8;
  const gap = 6;
  const rect = anchor.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  const height = window.innerHeight;
  menu.style.maxHeight = '';
  const above = Math.max(0, rect.top - edge - gap);
  const below = Math.max(0, height - rect.bottom - edge - gap);
  const openBelow = menu.offsetHeight <= below || below >= above;
  menu.style.maxHeight = `${openBelow ? below : above}px`;
  const left = align === 'left' ? rect.left : rect.right - menu.offsetWidth;
  menu.style.left = `${Math.max(edge, Math.min(left, width - menu.offsetWidth - edge))}px`;
  menu.style.top = `${openBelow ? rect.bottom + gap : rect.top - gap - menu.offsetHeight}px`;
}
function toggleToolbarMenu(menu, anchor, align = 'right') {
  menu.hidden = !menu.hidden;
  if (!menu.hidden) positionMenu(menu, anchor, align);
}

// One floating menu at a time, anchored to the clicked button.
function openFloatingMenu(anchor, html, align = 'right') {
  closeTrackMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.id = 'trackMenu';
  menu.innerHTML = html;
  document.body.append(menu);
  positionMenu(menu, anchor, align);
}
// The player bar's menu for the track playing.
function openPlayerMenu(anchor) {
  const file = knownFile(state.playingFileId);
  if (!file) return;
  if (file.local) return openPcTrackMenu(file, anchor, true);
  const folder = folderOf(file);
  const editable = Boolean(folder?.hotcue?.enabled || folder?.mix?.enabled);
  openFloatingMenu(anchor, `
    <div class="menu-label">${escapeHtml(file.title)}</div>
    <button data-action="queue-next" data-id="${escapeHtml(file.id)}">다음에 재생</button>
    <button data-action="queue-add" data-id="${escapeHtml(file.id)}">대기열에 추가</button>
    <button data-action="download-file" data-id="${escapeHtml(file.id)}">다운로드</button>
    <button data-action="copy-file" data-id="${escapeHtml(file.id)}">다른 믹셋에 복사</button>
    <button data-action="edit-file" data-id="${escapeHtml(file.id)}">곡 메타데이터 수정</button>
    ${editable ? `<button data-action="player-edit-cues" data-id="${escapeHtml(file.id)}">곡 편집 (그리드·프레이즈·핫 큐)</button>` : ''}
    <button data-action="player-open-folder" data-id="${escapeHtml(file.folderId)}">믹셋으로 가기</button>`, 'left');
}
// The track editor works inside the track's own mixset: that mixset is opened first.
async function editPlayingTrack(id) {
  const file = knownFile(id);
  if (!file) return;
  if (state.activeFolderId !== file.folderId || state.view !== 'folder') {
    openFolder(file.folderId);
    await new Promise(resolve => setTimeout(resolve, 0));
    await showFolder(file.folderId);
  }
  return dj.openTrackEditor(id);
}
function openTrackMenu(id, anchor) {
  const file = knownFile(id);
  if (file?.local) return openPcTrackMenu(file, anchor);
  const folder = state.folderData?.folder;
  openFloatingMenu(anchor, `
    <button data-action="queue-next" data-id="${escapeHtml(id)}">다음에 재생</button>
    <button data-action="queue-add" data-id="${escapeHtml(id)}">대기열에 추가</button>
    <button data-action="download-file" data-id="${escapeHtml(id)}">다운로드</button>
    <button data-action="copy-file" data-id="${escapeHtml(id)}">다른 믹셋으로 복사</button>
    <button data-action="edit-file" data-id="${escapeHtml(id)}">곡 메타데이터 수정</button>
    <hr>
    <button data-action="grid-file" data-id="${escapeHtml(id)}">BPM 그리드 정밀 분석</button>
    <button data-action="edit-cues" data-id="${escapeHtml(id)}">곡 편집 (그리드·프레이즈·핫 큐)</button>
    ${folder?.mix?.enabled ? `<button data-action="mix-tempo" data-id="${escapeHtml(id)}">믹스 템포 설정</button>` : ''}
    <button data-action="export-file" data-target="serato" data-id="${escapeHtml(id)}">Serato로 내보내기</button>
    <button data-action="export-file" data-target="rekordbox" data-id="${escapeHtml(id)}">rekordbox로 내보내기</button>
    <hr><button class="danger" data-action="delete-file" data-id="${escapeHtml(id)}">삭제</button>`);
}
function openPcTrackMenu(file, anchor, fromPlayer = false) {
  const id = escapeHtml(file.id);
  openFloatingMenu(anchor, `
    <button data-action="queue-next" data-id="${id}">다음에 재생</button>
    <button data-action="queue-add" data-id="${id}">대기열에 추가</button>
    ${desktop.bridge?.openMixsetFolder ? `<button data-action="edit-file" data-id="${id}">곡 메타데이터 수정</button>` : ''}
    ${fromPlayer ? `<button data-desktop="open-local-mixset" data-name="${escapeHtml(file.pcMixsetName)}">믹셋으로 가기</button>` : ''}
    ${retainedPcTrack(file.id) ? `<hr><button class="danger" data-action="delete-retained-track" data-id="${id}">PC에서 삭제</button>` : ''}`, fromPlayer ? 'left' : 'right');
}
function closeTrackMenu() { $('#trackMenu')?.remove(); }
function closeMenus() {
  closeTrackMenu();
  for (const menu of $$('#folderMenu, #sortMenu, #exportMenu')) menu.hidden = true;
}
window.addEventListener('resize', closeMenus);
window.addEventListener('scroll', event => {
  if (!event.target.closest?.('.menu')) closeMenus();
}, true);

/* ---------- Drag to reorder (handle at the right end of a row) ---------- */
function moveId(ids, from, to) {
  const next = [...ids];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
function startDrag(event, handle) {
  const list = $('#trackList');
  const main = $('#mainContent');
  const row = handle.closest('.track');
  const rows = $$('.track:not(.pc-track)', list);
  const ids = rows.map(item => item.dataset.fileId);
  const startIndex = rows.indexOf(row);
  const mids = rows.map(item => { const box = item.getBoundingClientRect(); return box.top + box.height / 2; });
  const step = rows.length > 1 ? mids[1] - mids[0] : row.getBoundingClientRect().height;
  const startY = event.clientY;
  const startScroll = main.scrollTop;
  let pointerY = event.clientY;
  let target = startIndex;
  let frame = 0;
  state.dragging = true;
  handle.setPointerCapture(event.pointerId);
  row.classList.add('dragging');
  list.classList.add('is-dragging');
  document.body.classList.add('drag-active');

  const layout = () => {
    const delta = pointerY - startY + (main.scrollTop - startScroll);
    row.style.transform = `translateY(${delta}px)`;
    const center = mids[startIndex] + delta;
    target = rows.reduce((count, item, index) => count + (index !== startIndex && mids[index] < center ? 1 : 0), 0);
    rows.forEach((item, index) => {
      if (index === startIndex) return;
      let shift = 0;
      if (index > startIndex && index <= target) shift = -step;
      else if (index < startIndex && index >= target) shift = step;
      item.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const autoScroll = () => {
    const box = main.getBoundingClientRect();
    if (pointerY < box.top + 60) main.scrollTop -= 10;
    else if (pointerY > box.bottom - 60) main.scrollTop += 10;
    layout();
    frame = requestAnimationFrame(autoScroll);
  };
  const move = moveEvent => { pointerY = moveEvent.clientY; };
  const end = () => {
    cancelAnimationFrame(frame);
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    rows.forEach(item => { item.style.transform = ''; });
    row.classList.remove('dragging');
    list.classList.remove('is-dragging');
    document.body.classList.remove('drag-active');
    state.dragging = false;
    if (target !== startIndex) void saveOrder(moveId(ids, startIndex, target));
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  frame = requestAnimationFrame(autoScroll);
}

/* ---------- Adding tracks ---------- */
async function submitLinks(event) {
  event.preventDefault();
  $('#linkFormError').textContent = '';
  const links = $('#linksInput').value.trim();
  if (!links) return;
  const button = $('#linksForm button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api(`/api/folders/${encodeURIComponent(state.activeFolderId)}/links`, { method: 'POST', body: { links, mode: $('#linkMode').value } });
    closeAddModal();
    await refreshAll();
    toast(`링크 ${result.count}개를 추가했습니다.`);
  } catch (error) {
    $('#linkFormError').textContent = error.message;
  } finally { button.disabled = false; }
}
function filePathLabel(file) { return file.relativePath || file.webkitRelativePath || file.name; }
function appendPendingFiles(fileList) {
  const keys = new Set(state.pendingFiles.map(file => `${filePathLabel(file)}::${file.size}::${file.lastModified}`));
  const files = [...(fileList || [])].filter(file => UPLOADABLE.test(file.name))
    .sort((a, b) => filePathLabel(a).localeCompare(filePathLabel(b), 'ko', { numeric: true }));
  for (const file of files) {
    const key = `${filePathLabel(file)}::${file.size}::${file.lastModified}`;
    if (!keys.has(key)) { state.pendingFiles.push(file); keys.add(key); }
  }
  $('#uploadFiles').value = '';
  $('#uploadFolder').value = '';
  updateSelectedFiles();
}
const PENDING_SHOWN = 300;
let pendingFrame = 0;
function updateSelectedFiles() {
  if (pendingFrame) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    drawSelectedFiles();
  });
}
function drawSelectedFiles() {
  const more = state.pendingFiles.length - PENDING_SHOWN;
  $('#selectedFiles').innerHTML = state.pendingFiles.slice(0, PENDING_SHOWN).map((file, index) => `
    <div class="pending-file"><span title="${escapeHtml(filePathLabel(file))}">${escapeHtml(filePathLabel(file))}</span><span class="muted">${formatBytes(file.size)}</span>
    <button type="button" class="icon-btn" data-action="remove-pending-file" data-index="${index}" aria-label="제외">${ICONS.close}</button></div>`).join('')
    + (more > 0 ? `<div class="pending-file muted">외 ${more}개</div>` : '');
  $('#uploadFormError').textContent = '';
  $('#uploadCount').textContent = state.pendingFiles.length ? `${state.pendingFiles.length}개 · ${formatBytes(state.pendingFiles.reduce((sum, file) => sum + file.size, 0))}` : '';
}
/* Uploads: files the mixset already got from an earlier upload (same name and size) are skipped, the
   rest go in small groups over 6 requests at once (the browser's limit of connections to one server). A
   few files go one per request so every connection is busy; groups are sent biggest first, so the last
   connections do not wait on one large file at the end. The server answers each request as soon as its bytes
   are on disk and stores the files in the background (hash, tags, cover, duplicates), so the transfer never
   waits; the dialog closes when the last byte is sent and the result is shown once the server is done.
   Each group says where its files start, which keeps the upload's order. */
const UPLOAD_GROUP_FILES = 4;
const UPLOAD_GROUP_BYTES = 32 * 1024 * 1024;
const UPLOAD_PARALLEL = 6;
function uploadGroups(files) {
  const groups = [];
  let current = null;
  const perGroup = Math.max(1, Math.min(UPLOAD_GROUP_FILES, Math.floor(files.length / (UPLOAD_PARALLEL * 3))));
  files.forEach((file, index) => {
    if (!current || current.files.length >= perGroup || current.bytes + file.size > UPLOAD_GROUP_BYTES) {
      current = { start: index, files: [], bytes: 0 };
      groups.push(current);
    }
    current.files.push(file);
    current.bytes += file.size;
  });
  return groups;
}
function uploadBatch(folderId, files, extra, onProgress) {
  return new Promise(resolve => {
    const formData = new FormData();
    Object.entries(extra).forEach(([key, value]) => formData.append(key, String(value)));
    files.forEach(file => formData.append('files', file, file.name));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/folders/${encodeURIComponent(folderId)}/uploads`);
    xhr.upload.addEventListener('progress', progress => { if (progress.lengthComputable) onProgress(progress.loaded); });
    xhr.addEventListener('load', () => {
      let result = {};
      try { result = JSON.parse(xhr.responseText || '{}'); } catch { /* no JSON */ }
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, result });
    });
    xhr.addEventListener('error', () => resolve({ ok: false, status: 0, result: { error: '서버에 연결할 수 없습니다.' } }));
    xhr.send(formData);
  });
}
async function submitUploads(event) {
  event.preventDefault();
  $('#uploadFormError').textContent = '';
  const chosen = [...state.pendingFiles];
  if (!chosen.length) { $('#uploadFormError').textContent = '파일을 선택하세요.'; return; }
  const folderId = state.activeFolderId;
  const button = $('#uploadSubmit');
  const setProgress = (label, percent) => {
    $('#uploadStatus').textContent = label;
    $('#uploadPercent').textContent = `${percent}%`;
    $('#uploadProgressBar').style.width = `${percent}%`;
  };
  state.uploading = true;
  button.disabled = true;
  $('#uploadProgressWrap').hidden = false;
  const totalBytes = chosen.reduce((sum, file) => sum + file.size, 0) || 1;
  const groups = uploadGroups(chosen).sort((a, b) => b.bytes - a.bytes);
  const loaded = new Map();
  const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let failure = '';
  let nextGroup = 0;
  let done = 0;
  const showProgress = () => {
    const sent = [...loaded.values()].reduce((sum, value) => sum + value, 0);
    const percent = Math.min(100, Math.round((sent / totalBytes) * 100));
    setProgress(sent >= totalBytes ? '서버에서 정리하는 중' : `업로드 중 (${done}/${groups.length}묶음 완료)`, percent);
  };
  const worker = async () => {
    while (!failure && nextGroup < groups.length) {
      const group = groups[nextGroup++];
      // A group the tunnel dropped (502/530, or no answer) never reached the server: it is sent again.
      let outcome;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        outcome = await uploadBatch(folderId, group.files, { uploadId, startIndex: group.start }, value => { loaded.set(group, value); showProgress(); });
        if (outcome.ok || !(outcome.status === 0 || TUNNEL_DOWN.has(outcome.status))) break;
        loaded.set(group, 0);
        showProgress();
        await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
      }
      loaded.set(group, group.bytes);
      if (!outcome.ok) {
        failure ||= outcome.result.error || (outcome.result.errors || []).join('\n') || `업로드 실패 (${outcome.status})`;
        return;
      }
      done += 1;
      // Uploaded groups leave the list, so a failure later can be retried with what is left.
      const sent = new Set(group.files);
      state.pendingFiles = state.pendingFiles.filter(file => !sent.has(file));
      updateSelectedFiles();
      showProgress();
    }
  };
  if (groups.length) {
    showProgress();
    await Promise.all(Array.from({ length: Math.min(UPLOAD_PARALLEL, groups.length) }, worker));
  }
  state.uploading = false;
  button.disabled = false;
  if (failure) {
    $('#uploadFormError').textContent = `${failure}${done ? '\n(올라간 파일은 서버에서 정리 중입니다. 남은 파일은 다시 업로드할 수 있습니다)' : ''}`;
    setProgress('업로드 실패', 0);
    await refreshAll();
    return;
  }
  closeAddModal();
  await refreshAll();
  toast(`${chosen.length}개 파일을 올렸습니다. 서버에서 정리하는 중…`);
  void reportUpload(uploadId);
}
// Waits for the server to finish storing an upload, then tells what came of it.
async function reportUpload(uploadId) {
  for (let attempt = 0; attempt < 900; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, attempt < 10 ? 700 : 2000));
    let result;
    try { result = await api(`/api/uploads/${encodeURIComponent(uploadId)}`); } catch { return; }
    if (result.pending) continue;
    await refreshAll();
    const message = `${result.added}곡 추가 · 중복 ${result.duplicates}곡 제외${result.skipped ? ` · ${result.skipped}개 건너뜀` : ''}`;
    return toast(result.errors.length ? `${message}\n${result.errors.join('\n')}` : message, result.errors.length ? 'error' : 'success');
  }
}

/* ---------- Failed downloads ---------- */
function failedTrack(id) { return state.folderData?.failedTracks?.find(item => item.id === id); }
// Removes every failed track of the mixset from the list (after confirming).
async function skipAllFailed() {
  const folder = state.folderData?.folder;
  const count = state.folderData?.failedTracks?.length || 0;
  if (!folder || !count) return;
  if (!await uiConfirm(`다운로드에 실패한 ${count}곡을 목록에서 모두 지웁니다. 나중에 다시 받으려면 링크를 다시 추가해야 합니다.`, '실패한 곡 모두 건너뛰기', { danger: true, confirmLabel: '모두 건너뛰기' })) return;
  try {
    const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/failed`, { method: 'DELETE' });
    toast(`실패한 곡 ${result.count}개를 건너뛰었습니다.`);
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
// Every failed track of the mixset goes back into the queue as one job, in mixset order.
async function retryAllFailed(button) {
  const folder = state.folderData?.folder;
  if (!folder) return;
  button.disabled = true;
  try {
    const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/failed/retry-all`, { method: 'POST', body: {} });
    toast(`실패한 곡 ${result.count}곡을 다시 받습니다.`);
    await refreshAll();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
}
async function retryFailed(id) {
  const item = failedTrack(id);
  if (!item) return;
  const url = await uiPrompt('같은 링크로 다시 받거나, 다른 YouTube · SoundCloud · NCS 링크로 바꿔 받을 수 있습니다.', item.sourceUrl, { title: '다시 받기', confirmLabel: '다시 받기' });
  if (url === null || !url.trim()) return;
  try {
    await api(`/api/failed/${encodeURIComponent(id)}/retry`, { method: 'POST', body: { url: url.trim() } });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function replaceFailed(id, file, input) {
  const formData = new FormData();
  formData.append('file', file);
  try {
    const result = await api(`/api/failed/${encodeURIComponent(id)}/replace`, { method: 'POST', body: formData });
    await refreshAll();
    toast(result.duplicate ? '같은 곡이 이미 있어 실패 항목만 정리했습니다.' : `저장했습니다: ${file.name}`);
  } catch (error) {
    toast(error.message, 'error');
    input.value = '';
  }
}
async function skipFailed(id) {
  try {
    await api(`/api/failed/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function cancelTask(id) {
  const task = (state.folderData?.activeTasks || []).find(item => item.id === id);
  if (task?.totalItems > 1 && !await uiConfirm('이 플레이리스트의 남은 곡 다운로드를 취소할까요? 이미 받은 곡은 그대로 남습니다.', '다운로드 취소', { danger: true, confirmLabel: '다운로드 취소' })) return;
  try {
    await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- Mixset cover ---------- */
async function uploadCover(file) {
  const folder = state.folderData?.folder;
  if (!folder || !file) return;
  const formData = new FormData();
  formData.append('image', file);
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}/cover`, { method: 'POST', body: formData });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
  finally { $('#coverInput').value = ''; }
}
async function removeCover() {
  const folder = state.folderData?.folder;
  if (!folder) return;
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}/cover`, { method: 'DELETE' });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- BPM correction ---------- */
function openBpmMenu(id, anchor) {
  const file = state.folderData?.files.find(item => item.id === id);
  if (!file?.bpm) return;
  const round = value => Math.round(value);
  openFloatingMenu(anchor, `
    <button data-action="set-bpm" data-id="${escapeHtml(id)}" data-bpm="${round(file.bpm * 2)}">×2 · ${round(file.bpm * 2)} BPM</button>
    <button data-action="set-bpm" data-id="${escapeHtml(id)}" data-bpm="${round(file.bpm / 2)}">÷2 · ${round(file.bpm / 2)} BPM</button>
    <button data-action="set-bpm" data-id="${escapeHtml(id)}">직접 입력</button>
    ${file.bpmEdited ? `<button data-action="reset-bpm" data-id="${escapeHtml(id)}">BPM 초기화 (분석한 값으로)</button>` : ''}`);
}
async function resetBpm(id) {
  if (!await uiConfirm('직접 정한 BPM과 그리드를 지우고 분석한 값으로 되돌립니다. 그리드와 프레이즈는 다시 분석됩니다(핫 큐는 그대로).', 'BPM 초기화')) return;
  try {
    const result = await api(`/api/files/${encodeURIComponent(id)}/bpm`, { method: 'DELETE' });
    toast(result.reanalyzing ? 'BPM을 다시 분석합니다.' : `분석한 BPM ${Math.round(result.file.bpm)}으로 되돌렸습니다.`);
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}
async function setBpm(id, value) {
  const file = state.folderData?.files.find(item => item.id === id);
  if (!file) return;
  let bpm = value;
  if (bpm == null) {
    const typed = await uiPrompt('파일의 BPM 태그도 함께 바뀝니다.', String(file.bpm), { title: 'BPM 수정', confirmLabel: '저장' });
    if (typed === null) return;
    bpm = Number(typed.replace(',', '.'));
  }
  try {
    await api(`/api/files/${encodeURIComponent(id)}/bpm`, { method: 'PATCH', body: { bpm } });
    await refreshAll();
  } catch (error) { toast(error.message, 'error'); }
}

/* ---------- Settings ---------- */
async function openSettings() {
  openModal($('#settingsModal'));
  $('#settingsError').textContent = '';
  let tab = 'analysis';
  try { tab = localStorage.getItem('mixet-settings-tab') || tab; } catch { /* optional */ }
  showSettingsTab(tab);
  try { $('#mixRenderMode').value = localStorage.getItem('mixet-mix-render') || 'auto'; } catch { /* optional */ }
  await renderSettings();
}
async function renderSettings(settings) {
  try {
    const data = settings || await api('/api/settings');
    const cookies = data.cookies;
    $('#cookieStatus').textContent = !cookies.present
      ? '등록된 쿠키가 없습니다.'
      : `등록됨 · ${new Date(cookies.updatedAt).toLocaleString('ko-KR')}${cookies.loggedIn ? ' · 로그인 확인됨' : ' · 로그인 정보가 없거나 만료된 쿠키입니다'}`;
    $('#cookieStatus').classList.toggle('warn', cookies.present && !cookies.loggedIn);
    $('[data-action="delete-cookies"]').hidden = !cookies.present || data.fromEnv;
    $('#ytdlpVersion').textContent = data.ytdlpVersion ? `서버 yt-dlp ${data.ytdlpVersion}` : '서버에서 yt-dlp 버전을 확인하지 못했습니다.';
    renderAnalysisSettings(data.analysis);
    $('#exportEnergyRating').checked = Boolean(data.export?.energyRating);
  } catch (error) { $('#settingsError').textContent = error.message; }
}
// Settings tabs: one topic at a time; the last one opened is opened again.
function showSettingsTab(tab) {
  const dialog = $('#settingsModal .settings-dialog');
  const valid = $$('[data-settings-tab]', dialog).some(button => button.dataset.settingsTab === tab) ? tab : 'analysis';
  dialog.dataset.tab = valid;
  for (const button of $$('[data-settings-tab]', dialog)) button.setAttribute('aria-selected', String(button.dataset.settingsTab === valid));
  try { localStorage.setItem('mixet-settings-tab', valid); } catch { /* optional */ }
}
async function saveExportSettings() {
  try {
    const result = await api('/api/settings/export', { method: 'PUT', body: { energyRating: $('#exportEnergyRating').checked } });
    $('#exportEnergyRating').checked = result.export.energyRating;
    toast(result.export.energyRating ? '내보낼 때 에너지를 별점으로 넣습니다.' : '내보낼 때 별점을 넣지 않습니다.');
  } catch (error) { $('#settingsError').textContent = error.message; }
}
// Analysis settings (fixed / variable BPM, accuracy mode): saved as soon as they change.
function renderAnalysisSettings(analysis) {
  if (!analysis) return;
  for (const input of $$('[name="analysisTempo"]')) input.checked = input.value === (analysis.variable ? 'variable' : 'fixed');
  $('#analysisEnhanced').checked = analysis.enhanced;
  $('#analysisStatus').textContent = !analysis.enhanced ? ''
    : !analysis.modelReady ? 'AI 모델을 서버에 내려받는 중입니다(약 11 MB). 받는 동안은 빠른 분석만 합니다.'
    : analysis.structureReady ? 'AI: Beat This!(박·첫 박) + All-In-One(곡 구조·프레이즈) 사용 중. 곡당 1~3분 더 걸립니다.'
    : 'AI: Beat This!(박·첫 박) 사용 중. 곡 구조 모델(All-In-One)은 서버에 설치되지 않았습니다.';
}
async function saveAnalysisSettings() {
  const variable = $$('[name="analysisTempo"]').some(input => input.checked && input.value === 'variable');
  const enhanced = $('#analysisEnhanced').checked;
  try {
    const result = await api('/api/settings/analysis', { method: 'PUT', body: { variable, enhanced } });
    renderAnalysisSettings(result.analysis);
    toast('곡 분석 설정을 저장했습니다. 이미 분석된 곡은 뒤에서 차례로 다시 분석합니다 (직접 고친 곡은 그대로).');
    await refreshAll();
  } catch (error) { $('#settingsError').textContent = error.message; }
}
async function uploadCookies(file) {
  $('#settingsError').textContent = '';
  try {
    if (file.size > 3 * 1024 * 1024) throw new Error('쿠키 파일이 너무 큽니다.');
    const content = await file.text();
    const result = await api('/api/settings/cookies', { method: 'PUT', body: { content } });
    await renderSettings({ ...(await api('/api/settings')), cookies: result.cookies });
    toast('쿠키를 등록했습니다. 실패한 곡을 다시 받아 보세요.');
  } catch (error) { $('#settingsError').textContent = error.message; }
  finally { $('#cookieInput').value = ''; }
}
async function deleteCookies() {
  if (!await uiConfirm('등록된 YouTube 쿠키를 서버에서 삭제합니다.', '쿠키 삭제', { danger: true, confirmLabel: '삭제' })) return;
  try {
    await api('/api/settings/cookies', { method: 'DELETE' });
    await renderSettings();
  } catch (error) { $('#settingsError').textContent = error.message; }
}

async function logout() {
  try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* clear the view anyway */ }
  showLogin();
}

/* ---------- Event wiring ---------- */
$('#loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#loginSubmit');
  button.disabled = true;
  $('#loginError').textContent = '';
  try {
    const response = await fetch('/api/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#loginPassword').value }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '로그인하지 못했습니다.');
    showAuthenticated();
    await refreshAll();
    await applyRoute();
  } catch (error) { $('#loginError').textContent = error.message; }
  finally { button.disabled = false; }
});
$('#linksForm').addEventListener('submit', submitLinks);
$('#searchForm').addEventListener('submit', runSearch);
$('#pageSearchForm').addEventListener('submit', event => {
  event.preventDefault();
  const query = $('#pageSearchInput').value.trim();
  if (query) navigate(searchHash(query));
});
$('#pageSearchAll').addEventListener('click', event => {
  const button = event.target.closest('[data-search-type]');
  if (!button) return;
  const query = $('#pageSearchInput').value.trim();
  state.pageSearch.type = button.dataset.searchType;
  if (query) navigate(searchHash(query, button.dataset.searchType));
});
$('#searchTypes').addEventListener('click', event => {
  const button = event.target.closest('[data-search-type]');
  if (!button) return;
  const query = $('#pageSearchInput').value.trim();
  state.pageSearch.type = button.dataset.searchType;
  if (query) navigate(searchHash(query, button.dataset.searchType));
  else renderPageSearch();
});
$('#editTrackForm').addEventListener('submit', saveEditFile);
$('#editTrackModal').addEventListener('click', event => {
  if (event.target === event.currentTarget || event.target.closest('[data-edit-cancel]')) closeEditFile();
});
$('#uploadForm').addEventListener('submit', submitUploads);
$('#uploadFiles').addEventListener('change', event => appendPendingFiles(event.target.files));
// A chosen folder (with its album subfolders) starts uploading at once, like a dropped one.
$('#uploadFolder').addEventListener('change', event => {
  appendPendingFiles(event.target.files);
  event.target.value = '';
  if (state.pendingFiles.length && !state.uploading) void submitUploads({ preventDefault() {} });
});
$('#orderToggle').addEventListener('change', event => { void setOrderMode(event.target.checked); });
$('#mixRenderMode').addEventListener('change', event => {
  try { localStorage.setItem('mixet-mix-render', event.target.value); } catch { /* optional */ }
  toast('다음에 믹스 믹셋을 재생할 때부터 적용됩니다.');
});
$('#mixToggle').addEventListener('change', event => { void mixer.setEnabled(event.target.checked); });
for (const input of [...$$('[name="analysisTempo"]'), $('#analysisEnhanced')]) input.addEventListener('change', () => { void saveAnalysisSettings(); });
$('#exportEnergyRating').addEventListener('change', () => { void saveExportSettings(); });
$('#settingsModal .settings-tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-settings-tab]');
  if (button) showSettingsTab(button.dataset.settingsTab);
});
$('#hotcueToggle').addEventListener('change', event => { void dj.setHotcue(event.target.checked); });
$('#cueModal').addEventListener('click', event => { if (event.target === $('#cueModal') || event.target.closest('[data-cue-cancel]')) closeModal($('#cueModal')); });
// Mix mode's BPM field: saved when it is left (or Enter), a blank field plays the track at its own tempo.
document.addEventListener('change', event => {
  const field = event.target.closest('[data-mix-bpm]');
  if (field) void dj.setMixTempo(field.dataset.mixBpm, field.value.trim());
});
document.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.closest('[data-mix-bpm]')) event.target.blur();
});
$('#fileSearch').addEventListener('input', event => {
  state.searchText = event.target.value;
  renderTracks();
});
document.addEventListener('change', event => {
  const input = event.target.closest('[data-replace-failed]');
  const file = input?.files?.[0];
  if (file) void replaceFailed(input.dataset.replaceFailed, file, input);
  if (event.target.id === 'coverInput' && event.target.files?.[0]) void uploadCover(event.target.files[0]);
  if (event.target.id === 'editTrackCoverInput' && event.target.files?.[0]) {
    void uploadEditCover(event.target.files[0]);
    event.target.value = '';
  }
  if (event.target.id === 'cookieInput' && event.target.files?.[0]) void uploadCookies(event.target.files[0]);
});

const dropzone = $('.dropzone');
for (const name of ['dragenter', 'dragover']) dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.add('dragover'); });
for (const name of ['dragleave', 'drop']) dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.remove('dragover'); });
dropzone.addEventListener('drop', event => { void droppedFiles(event.dataTransfer).then(files => appendPendingFiles(files)); });

onAirDeck('play', updatePlayingState);
onAirDeck('pause', updatePlayingState);
onAirDeck('timeupdate', updatePlayerTimeline);
onAirDeck('loadedmetadata', updatePlayerTimeline);
onAirDeck('durationchange', updatePlayerTimeline);
onAirDeck('volumechange', updateVolumeUi);
onAirDeck('ended', () => { void skipToNextTrack(true); });
onAirDeck('canplay', () => {
  if (!state.previewLoading) return;
  state.previewLoading = false;
  const file = state.playQueue[state.playIndex];
  if (file) updatePlayerTrack(file);
});
onAirDeck('error', () => {
  if (!state.playingFileId || !audio.getAttribute('src')) return;
  if (mixer.rendered && mixer.renderedRecover()) return;
  const code = audio.error?.code;
  const current = state.playQueue[state.playIndex];
  state.previewLoading = false;
  if (current?.preview) {
    updatePlayerTrack(current);
    toast('이 곡은 미리듣기를 불러오지 못했습니다. 다른 곡을 들어 보세요.', 'error');
    updatePlayingState();
    return;
  }
  toast(code === 4 ? '이 브라우저에서 재생할 수 없는 형식입니다.' : '곡을 불러오지 못했습니다. 연결 상태를 확인하세요.', 'error');
  updatePlayingState();
});
/* Seek bar: while it is held (pointer or keys) the time shows where it will jump; on release the jump is
   made. A jump asked for before the track's length is known waits for it (pendingSeek). Changing track
   always releases the bar (resetTimeline), so it never stays frozen. */
// Queue panel: reorder or remove queued tracks, play any listed track from there.
$('#queuePanel').addEventListener('click', event => {
  const row = event.target.closest('.queue-row');
  if (!row) return;
  const index = Number(row.dataset.queueIndex);
  const kind = row.dataset.queueKind;
  const button = event.target.closest('[data-queue]');
  if (button && kind === 'next') {
    const move = button.dataset.queue;
    if (move === 'remove') queue.upNext.splice(index, 1);
    else {
      const target = index + (move === 'up' ? -1 : 1);
      if (target >= 0 && target < queue.upNext.length) [queue.upNext[index], queue.upNext[target]] = [queue.upNext[target], queue.upNext[index]];
    }
    return renderQueue();
  }
  if (kind === 'now') return undefined;
  if (kind === 'next') {
    const [file] = queue.upNext.splice(index, 1);
    return file ? playTrack(file) : undefined;
  }
  const file = queueFile(row.dataset.id);
  return file ? playTrack(file, { fromHistory: kind === 'history' }) : undefined;
});
const seek = $('#playerSeek');
seek.addEventListener('pointerdown', () => { state.seeking = true; });
seek.addEventListener('input', () => {
  state.seeking = true;
  setSliderFill(seek);
  const duration = currentDuration();
  if (duration) $('#playerCurrentTime').textContent = playerTime(duration * (Number(seek.value) / 1000));
});
function applySeek(fraction) {
  if (mixer.rendered) return mixer.renderedSeek(fraction);
  if (mixer.active()) return void mixer.seekTo(fraction);
  mixer.cancel();
  if (Number.isFinite(audio.duration) && audio.duration > 0) audio.currentTime = audio.duration * fraction;
  else state.pendingSeek = fraction;
  return undefined;
}
seek.addEventListener('change', () => {
  applySeek(Number(seek.value) / 1000);
  state.seeking = false;
  updatePlayerTimeline();
});
for (const type of ['pointerup', 'pointercancel', 'blur']) seek.addEventListener(type, () => { if (state.seeking) setTimeout(() => { state.seeking = false; }, 0); });
onAirDeck('loadedmetadata', () => {
  if (state.pendingSeek == null) return;
  const fraction = state.pendingSeek;
  state.pendingSeek = null;
  if (Number.isFinite(audio.duration)) audio.currentTime = audio.duration * fraction;
});
// Buffering: the bar shows it until the track actually plays.
onAirDeck('waiting', () => $('#playerBar').classList.add('buffering'));
for (const type of ['playing', 'canplay', 'pause', 'error']) onAirDeck(type, () => $('#playerBar').classList.remove('buffering'));
const volume = $('#playerVolume');
volume.addEventListener('input', () => {
  audio.volume = Number(volume.value);
  audio.muted = false;
  if (audio.volume > 0) state.lastVolume = audio.volume;
  setSliderFill(volume);
});
try { audio.volume = Number(localStorage.getItem('mixet-volume') ?? 0.8); } catch { audio.volume = 0.8; }
// Both decks share one volume setting.
onAirDeck('volumechange', () => {
  for (const deck of decks) {
    if (deck === audio) continue;
    deck.volume = audio.volume;
    deck.muted = audio.muted;
  }
  try { localStorage.setItem('mixet-volume', String(audio.volume)); } catch { /* optional */ }
});
for (const deck of decks.slice(1)) deck.volume = audio.volume;
try {
  state.shuffle = localStorage.getItem('mixet-shuffle') === '1';
  state.repeat = ['off', 'all', 'one'].includes(localStorage.getItem('mixet-repeat')) ? localStorage.getItem('mixet-repeat') : 'off';
} catch { /* optional */ }
$('#shuffleButton').setAttribute('aria-pressed', String(state.shuffle));
updateVolumeUi();
updatePlayerTimeline();

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => { void togglePlayback(); });
  navigator.mediaSession.setActionHandler('pause', () => { if (mixer.isRunning() || !audio.paused) void togglePlayback(); });
  navigator.mediaSession.setActionHandler('previoustrack', () => { void skipToPreviousTrack(); });
  navigator.mediaSession.setActionHandler('nexttrack', () => { void skipToNextTrack(); });
}

document.addEventListener('pointerdown', event => {
  state.pointerDown = true;
  const handle = event.target.closest('[data-drag-handle]');
  if (handle && event.button === 0) {
    event.preventDefault();
    startDrag(event, handle);
  }
});
document.addEventListener('pointerup', () => { state.pointerDown = false; });
document.addEventListener('pointercancel', () => { state.pointerDown = false; });

document.addEventListener('click', async event => {
  if (event.target.closest('[data-drag-handle]')) return;
  if (!event.target.closest('#trackMenu, [data-action="track-menu"], [data-action="bpm-menu"], [data-action="player-menu"]')) closeTrackMenu();
  if (!event.target.closest('.menu-wrap:not(.sort-control)')) $('#folderMenu').hidden = true;
  if (!event.target.closest('.sort-control')) $('#sortMenu').hidden = true;
  if (!event.target.closest('.export-control [data-action="export-menu"]')) $('#exportMenu').hidden = true;
  const row = event.target.closest('.track[data-file-id]');
  if (row && !event.target.closest('a, button, input, label')) {
    await playFile(row.dataset.fileId);
    return;
  }
  const tab = event.target.closest('[data-add-tab]');
  if (tab) return setAddTab(tab.dataset.addTab);
  if (event.target === $('#addModal')) return closeAddModal();
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl) return;
  const { action, id } = actionEl.dataset;
  if (action !== 'folder-menu') $('#folderMenu').hidden = true;
  if (['download-file', 'copy-file', 'edit-file', 'delete-file', 'delete-retained-track', 'grid-file', 'edit-cues', 'mix-tempo', 'export-file', 'player-edit-cues', 'player-open-folder'].includes(action)) closeTrackMenu();
  switch (action) {
    case 'home': return goHome();
    case 'open-search': return openSearchPage();
    case 'grid-file': return dj.analyzeFile(id);
    case 'grid-folder': return dj.analyzeFolder();
    case 'edit-cues': return dj.openTrackEditor(id);
    case 'player-menu': return openPlayerMenu(actionEl);
    case 'player-edit-cues': return editPlayingTrack(id);
    case 'player-open-folder': return openFolder(id);
    case 'play-cue': return dj.playCue(id, Number(actionEl.dataset.time));
    case 'mix-tempo': return dj.setMixTempo(id);
    case 'mix-cues': return dj.resetCues();
    case 'analyze-all': return dj.analyzeAll();
    case 'export-file': return dj.exportItem('file', actionEl.dataset.target, id);
    case 'export-folder':
      // Serato / rekordbox (with a target), or the mixset as a plain ZIP.
      if (actionEl.dataset.target) return dj.exportItem('folder', actionEl.dataset.target);
      if (state.activeFolderId) window.location.href = `/api/folders/${encodeURIComponent(state.activeFolderId)}/export.zip?rating=1`;
      return undefined;
    case 'open-trash': return navigate('#/trash');
    case 'restore-trash': return restoreTrash(id);
    case 'delete-trash': return deleteTrash(id);
    case 'empty-trash': return emptyTrash();
    case 'go-back': return history.length > 1 ? history.back() : goHome();
    case 'import-artist': return importArtist(actionEl.dataset.mode);
    case 'preview-artist': return previewRecommendation(actionEl.dataset.url, state.artist?.data?.tracks || []);
    case 'add-artist': return addPageSearchResult(actionEl.dataset.url, state.artist?.data?.tracks || []);
    case 'skip-all-failed': return skipAllFailed();
    case 'open-discover': return openDiscover();
    case 'refresh-discover': return showDiscover(state.discover.genreId, true);
    case 'import-pick': return importPick(actionEl.dataset.mode);
    case 'preview-pick': return previewRecommendation(actionEl.dataset.url, state.discover.list?.data?.tracks || []);
    case 'add-pick': return addPageSearchResult(actionEl.dataset.url, state.discover.list?.data?.tracks || []);
    case 'preview-page': return previewRecommendation(actionEl.dataset.url, state.pageSearch.items);
    case 'add-page': return addPageSearchResult(actionEl.dataset.url);
    case 'new-folder': return createFolder();
    case 'open-folder': return openFolder(id);
    case 'play-folder': event.stopPropagation(); return playFolder(id);
    case 'play-all': return playAll();
    case 'open-add': return showAddModal();
    case 'close-modal': return closeAddModal();
    case 'cue-settings': return dj.openCueSettings();
    case 'toggle-theme': return applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    case 'logout': return logout();
    case 'toggle-playback': return togglePlayback();
    case 'next-track': return skipToNextTrack();
    case 'toggle-queue': return toggleQueuePanel();
    case 'queue-next': closeTrackMenu(); return queueTrack(id, { next: true });
    case 'queue-add': closeTrackMenu(); return queueTrack(id);
    case 'previous-track': return skipToPreviousTrack();
    case 'toggle-shuffle': return toggleShuffle();
    case 'toggle-repeat': return toggleRepeat();
    case 'toggle-player-mute': return togglePlayerMute();
    case 'close-player': return closePlayer();
    case 'remove-pending-file': {
      const index = Number(actionEl.dataset.index);
      if (Number.isInteger(index)) { state.pendingFiles.splice(index, 1); updateSelectedFiles(); }
      return;
    }
    case 'export-all': window.location.href = '/api/export/all.zip?rating=1'; return;
    case 'toggle-sidebar': {
      const collapsed = $('#appView').classList.toggle('sidebar-collapsed');
      try { localStorage.setItem('mixet-sidebar', collapsed ? 'collapsed' : 'open'); } catch { /* optional */ }
      return;
    }
    case 'close-workspace': return closeWorkspace();
    case 'folder-menu': return toggleToolbarMenu($('#folderMenu'), actionEl);
    case 'export-menu': return toggleToolbarMenu($('#exportMenu'), actionEl);
    case 'rename-folder': return renameFolder();
    case 'duplicate-folder': return duplicateFolder();
    case 'merge-folder': return mergeFolder();
    case 'delete-folder': return deleteFolder();
    case 'track-menu': return openTrackMenu(id, actionEl);
    case 'download-file': window.location.href = `/api/files/${encodeURIComponent(id)}/download?rating=1`; return;
    case 'copy-file': return copyFile(id);
    case 'edit-file': return editFile(id);
    case 'edit-cover-pick': $('#editTrackCoverInput').click(); return;
    case 'edit-cover-remove': return removeEditCover();
    case 'delete-file': return deleteFile(id);
    case 'delete-retained-track': return deleteRetainedTrack(id);
    case 'reanalyze': return reanalyze(id);
    case 'retry-failed': return retryFailed(id);
    case 'edit-transition': return mixer.openEditor(actionEl.dataset.from, actionEl.dataset.to);
    case 'retry-all-failed': return retryAllFailed(actionEl);
    case 'skip-failed': return skipFailed(id);
    case 'change-cover': $('#coverInput').click(); return;
    case 'remove-cover': return removeCover();
    case 'bpm-menu': return openBpmMenu(id, actionEl);
    case 'set-bpm': closeTrackMenu(); return setBpm(id, actionEl.dataset.bpm ? Number(actionEl.dataset.bpm) : null);
    case 'reset-bpm': closeTrackMenu(); return resetBpm(id);
    case 'open-settings': return openSettings();
    case 'sort-by': return toggleSort(actionEl.dataset.sort);
    case 'sort-menu': return toggleToolbarMenu($('#sortMenu'), actionEl, 'left');
    case 'sort-pick': $('#sortMenu').hidden = true; return actionEl.dataset.dir ? setSort(state.sort.key, Number(actionEl.dataset.dir)) : setSort(actionEl.dataset.sort, state.sort.key === actionEl.dataset.sort ? state.sort.dir : 1);
    case 'refresh-recommend': return loadRecommendations(true);
    case 'preview-recommend': return previewRecommendation(actionEl.dataset.url);
    case 'add-recommend': return addRecommendation(actionEl.dataset.url, actionEl);
    case 'preview-search': return previewRecommendation(actionEl.dataset.url, state.search.items);
    case 'add-search': return addSearchResult(actionEl.dataset.url, actionEl);
    case 'close-settings': closeModal($('#settingsModal')); return;
    case 'delete-cookies': return deleteCookies();
    case 'cancel-task': return cancelTask(id);
    default: return undefined;
  }
});

document.addEventListener('keydown', event => {
  const typing = event.target.closest('input, textarea, select, [contenteditable]');
  const handle = event.target.closest('[data-drag-handle]');
  if (handle && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    const ids = $$('.track:not(.pc-track)', $('#trackList')).map(item => item.dataset.fileId);
    const from = ids.indexOf(handle.closest('.track').dataset.fileId);
    const to = from + (event.key === 'ArrowUp' ? -1 : 1);
    if (to >= 0 && to < ids.length) {
      void saveOrder(moveId(ids, from, to)).then(() => $(`.track[data-file-id="${CSS.escape(ids[from])}"] [data-drag-handle]`)?.focus());
    }
    return;
  }
  if (event.key === 'Escape') {
    closeMenus();
    if (!$('#addModal').hidden) closeAddModal();
    if (!$('#editTrackModal').hidden) closeEditFile();
    closeModal($('#settingsModal'));
    closeModal($('#cueModal'));
    return;
  }
  const row = event.target.closest('.track[data-file-id], .card[data-action="open-folder"], .card.local-card');
  if (row && (event.key === 'Enter' || event.key === ' ') && event.target === row) {
    event.preventDefault();
    if (row.classList.contains('local-card')) row.click();
    else if (row.classList.contains('card')) void openFolder(row.dataset.id);
    else void playFile(row.dataset.fileId);
    return;
  }
  // Ctrl+Z in the mixset (no editor or dialog open): undo the last track deletion of this mixset.
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z' && !typing && !dj.editor && !mixer.editor?.transition && !anyModalOpen()
    && state.view === 'folder' && deletedTracks.some(item => item.folderId === state.activeFolderId)) {
    event.preventDefault();
    void undoDelete([...deletedTracks].reverse().find(item => item.folderId === state.activeFolderId).trashId);
    return;
  }
  // In the track or transition editor, Space plays the editor (its own handler), never the player.
  if (event.code === 'Space' && (dj.editor || mixer.editor?.transition)) return;
  if (event.code === 'Space' && !typing && !event.target.closest('button, a') && state.playingFileId) {
    event.preventDefault();
    void togglePlayback();
  }
});

syncSortControls();
checkSession();

/* ---------- Editing workspace ----------
   The transition editor and the track editor open docked in the main area (not as dialogs), with the
   open mixset's tracks on the right: a track opens its track editor, a transition its mix editor. Only
   one editor is open at a time; switching saves the one that was open (both save on their own). */
function dockEditor(modal) {
  const workspace = $('#workspace');
  if (window.matchMedia('(max-width: 768px)').matches) {
    if (modal.parentElement === workspace) document.body.append(modal);
    return openModal(modal);
  }
  for (const other of [$('#mixModal'), $('#trackModal')]) if (other !== modal && !other.hidden) other.hidden = true;
  if (modal.parentElement !== workspace) workspace.append(modal);
  modal.hidden = false;
  workspace.hidden = false;
  $('#sidePanel').hidden = false;
  $('#appView').classList.add('workspace-mode');
  renderSidePanel();
}
function undockEditor(modal) {
  modal.hidden = true;
  if ([$('#mixModal'), $('#trackModal')].some(other => !other.hidden)) return renderSidePanel();
  $('#workspace').hidden = true;
  $('#sidePanel').hidden = true;
  $('#appView').classList.remove('workspace-mode');
}
function renderSidePanel() {
  if ($('#sidePanel').hidden || !state.folderData) return;
  const folder = state.folderData.folder;
  const files = visibleFiles();
  const mixing = Boolean(folder.mix?.enabled);
  const editingTrack = dj.editor?.file.id;
  const editingMix = mixer.editor ? `${mixer.editor.a.id}>${mixer.editor.b.id}` : '';
  $('#sideTitle').textContent = folder.name;
  $('#sideList').innerHTML = files.map((file, index) => {
    const bpm = gridOf(file).bpm || file.bpm;
    const next = files[index + 1];
    return `<button type="button" class="side-track${editingTrack === file.id ? ' on' : ''}" data-action="edit-cues" data-id="${escapeHtml(file.id)}" title="곡 편집">
        <span class="n">${index + 1}</span>
        <span class="t"><b>${escapeHtml(file.title)}</b><small>${escapeHtml(file.artist || 'Anonymous Artist')}</small></span>
        <span class="k"><span class="side-bpm${bpmRangeOf(file) ? ' variable' : ''}" title="${bpmRangeOf(file) ? '가변 BPM' : ''}">${bpmRangeOf(file) ? bpmRangeLabel(file) : bpm ? Number(bpm).toFixed(1) : '—'}</span>${file.camelot ? `<span class="key side-key" data-camelot="${escapeHtml(file.camelot)}" title="${escapeHtml(file.key || '')}">${escapeHtml(file.camelot)}</span>` : ''}</span>
      </button>${mixing && next ? `<button type="button" class="side-mix${editingMix === `${file.id}>${next.id}` ? ' on' : ''}" data-action="edit-transition" data-from="${escapeHtml(file.id)}" data-to="${escapeHtml(next.id)}" title="전환 편집">⇅ 믹스</button>` : ''}`;
  }).join('');
}
function closeWorkspace() {
  if (dj.editor) dj.closeTrackEditor();
  if (mixer.editor) mixer.closeEditor();
}
try { if (localStorage.getItem('mixet-sidebar') === 'collapsed') $('#appView').classList.add('sidebar-collapsed'); } catch { /* optional */ }
