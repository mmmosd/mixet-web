/* Desktop app (Electron, window.mixetDesktop) parts of the page, and the web's app download button.

   In the desktop app the mixset page shows the server's mixsets and the PC library together
   (desktopMixsets, used by app.js renderDashboard/renderSidebar): every server mixset says whether it is
   on this PC (PC에 없음 / PC에 있음) and whether the PC has tracks the server lacks (업로드 안 된 곡 N),
   with its transfer state (업로드 대기 / 업로드 중 / 업로드 실패); mixsets only on the PC follow as dimmed
   cards (업로드 안 됨). Each card has 업로드 / 받기 and a menu: the format the mixset is kept in on the PC
   (기본 / rekordbox / Serato / 둘 다, 핫 큐만 / 핫 큐 + 그리드), PC에서만 삭제 (recycle bin), 폴더 열기.
   New mixsets come from folders, ZIPs or files (picked or dropped on the page); server mixsets are
   imported in the chosen format; conflicts are asked per file. Settings shows the app version and updates.
   On the web: the newest release from /api/app/release, offered for the visitor's system. */
const desktop = {
  bridge: window.mixetDesktop || null,
  info: null,
  sync: null,
  items: [],
  libraryScanned: false,
  // Per local mixset name: { status: 'queued' | 'uploading' | 'failed', error, done, total, bytes, totalBytes, rate }
  jobs: new Map(),
  queue: [],
  running: false,
  transfer: null,
  addSources: [],
  conflict: null,
  scanTimer: null,
  scanRequest: 0,
  scanError: '',
  trackSnapshot: null,
  trackRequest: 0,
  // The import dialog used as one mixset's settings (format and analysis it is kept in).
  settingsFor: null,
  version: 0
};

const FORMAT_HINT = {
  basic: '음원 파일만 그대로 받습니다. 분석 정보는 들어가지 않습니다.',
  rekordbox: '음원과 함께 라이브러리 폴더의 rekordbox.xml에 핫 큐를 기록합니다. rekordbox에서 파일 → 라이브러리 가져오기(rekordbox xml)로 불러오세요. rekordbox는 그리드를 스스로 분석하므로 핫 큐만 넣습니다.',
  serato: 'MP3마다 Serato 태그(핫 큐·루프, 그리드를 고르면 고정된 비트 그리드·BPM까지)를 넣습니다. Serato에서 폴더를 추가하면 바로 보입니다. MP3가 아닌 파일은 그대로 받습니다.',
  both: 'Serato에는 태그(핫 큐·루프·그리드)를, rekordbox에는 rekordbox.xml(핫 큐)을 함께 만듭니다. 각 프로그램이 지원하는 정보만 들어갑니다.'
};
const FORMAT_LABEL = { basic: '기본', rekordbox: 'rekordbox', serato: 'Serato', both: 'rekordbox + Serato' };

const SYSTEM_FOLDER = /^(\.|\$|~)|^(system volume information|recycler|recovery|config\.msi|found\.\d+|msocache|perflogs|windows|program files.*|programdata|node_modules|__macosx)$/i;

function desktopRate(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/* ---------- The PC library on the mixset page ---------- */
async function refreshLocal() {
  if (!desktop.bridge) return;
  const request = ++desktop.scanRequest;
  const previous = desktop.info?.libraryPath;
  let changed = false;
  try {
    const info = await desktop.bridge.info();
    const items = (info.libraryPath ? await desktop.bridge.scanLibrary() : [])
      .filter(item => item.folderId || (item.count > 0 && !SYSTEM_FOLDER.test(item.name)));
    if (request !== desktop.scanRequest) return;
    changed = !desktop.libraryScanned || previous !== info.libraryPath || Boolean(desktop.scanError) || JSON.stringify(items) !== JSON.stringify(desktop.items);
    desktop.items = items;
    desktop.info = info;
    desktop.sync ||= info.syncStatus || null;
    desktop.scanError = '';
    if (info.online === false && !desktop.offlineShown) onDesktopEvent({ type: 'connection', online: false });
  } catch {
    if (request !== desktop.scanRequest) return;
    if (!desktop.info) desktop.info = await desktop.bridge.info().catch(() => ({}));
    if (request !== desktop.scanRequest) return;
    changed = !desktop.scanError;
    desktop.scanError = 'PC 저장 경로를 읽을 수 없습니다.';
  }
  desktop.libraryScanned = true;
  if (changed) touchLocal();
  await refreshPcTracks();
}
// Something about the PC library changed: the mixset page and the sidebar draw again.
function touchLocal() {
  desktop.version += 1;
  if (state.cloud) renderApp();
}
function mixsetNameKey(name) {
  const safe = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 200) || 'track';
  return (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? `_${safe}` : safe).normalize('NFC').toLowerCase();
}
function localItemOf(folderId) {
  const items = desktop.items.filter(item => !item.serverOrigin || item.serverOrigin === desktop.info?.serverUrl);
  const linked = items.find(item => item.folderId === folderId);
  if (linked) return linked;
  const folders = state.cloud?.folders || [];
  const folder = folders.find(item => item.id === folderId);
  if (!folder || !desktop.bridge?.openMixsetFolder) return null;
  const key = mixsetNameKey(folder.name);
  const candidates = items.filter(item => !item.folderId && mixsetNameKey(item.name) === key);
  return candidates.length === 1 && folders.filter(item => mixsetNameKey(item.name) === key).length === 1 ? candidates[0] : null;
}
function pcTrackSource(folder = state.folderData?.folder) {
  return folder && (folder.localOnly ? folder.name : localItemOf(folder.id)?.name);
}
function pcTrackFiles(folder = state.folderData?.folder) {
  const source = pcTrackSource(folder);
  return source && desktop.trackSnapshot?.name === source && desktop.trackSnapshot.root === desktop.info?.libraryPath ? desktop.trackSnapshot.files : [];
}
function pcEditPath(file) {
  if (file.local) return file.id;
  if (!desktop.info?.trackCoverSync || desktop.info.autoSync === false) return '';
  return preferredPcTracks(pcTrackFiles()).get(file.id)?.id || '';
}
function preferredPcTracks(files) {
  const best = new Map();
  for (const file of files) {
    if (!file.serverFileId) continue;
    const previous = best.get(file.serverFileId);
    if (!previous || (file.receiptPriority || 0) > (previous.receiptPriority || 0)) best.set(file.serverFileId, file);
  }
  return best;
}
const PC_STATUS = {
  synced: 'PC에 있음', cloud: '서버에만 있음', removed: '이 PC에서 제거됨', waiting: '업로드 대기',
  unlinked: '업로드 안 됨', retained: 'PC에만 보관', copy: 'PC 사본', modified: 'PC 수정본',
  edit: '수정 동기화 대기', conflict: '동기화 충돌', error: '동기화 재시도 대기',
  uploading: '업로드 중', downloading: '받는 중', unavailable: 'PC 상태 확인 불가'
};
function pcSyncCounts(folder, item) {
  const ids = folder.syncFileIds && new Set(folder.syncFileIds);
  if (!ids || !item?.trackRefs) return null;
  const available = new Set();
  let pending = 0;
  let retained = 0;
  for (const [id, valid] of item.trackRefs) {
    if (!id) pending += 1;
    else if (!ids.has(id)) retained += 1;
    else if (valid) available.add(id);
  }
  const recorded = new Set(item.recordedIds || []);
  const present = new Set(item.trackRefs.map(([id]) => id));
  const removed = folder.syncFileIds.filter(id => !present.has(id) && recorded.has(id)).length;
  return { pending, retained, removed, missing: ids.size - available.size };
}
function serverMixsetFor(name) {
  if (desktop.offlineShown && state.folderData?.pcFallback) return null;
  return state.cloud?.folders.find(folder => localItemOf(folder.id)?.name === name);
}
async function refreshPcTracks() {
  if (!desktop.info?.localPlayback || state.view !== 'folder' || !state.folderData) return;
  const { folder } = state.folderData;
  const name = pcTrackSource(folder);
  if (!name || desktop.scanError) return;
  if (folder.localOnly) {
    const remote = serverMixsetFor(name);
    if (remote) {
      navigate(`#/mixset/${encodeURIComponent(remote.id)}`, { replace: true });
      return;
    }
  }
  const request = ++desktop.trackRequest;
  const root = desktop.info.libraryPath;
  const base = `/api/local/mixsets/${encodeURIComponent(name)}/tracks`;
  try {
    const { files } = await api(base);
    if (request !== desktop.trackRequest || state.view !== 'folder' || folder.id !== state.folderData?.folder.id || name !== pcTrackSource() || root !== desktop.info.libraryPath) return;
    desktop.trackSnapshot = { name, root, files: files.map(file => ({ ...file, local: true, pcMixsetName: name, pcFolderId: folder.localOnly ? '' : folder.id })) };
    desktop.trackError = null;
    renderApp();
    refreshPlayingMetadata();
  } catch (error) {
    if (request === desktop.trackRequest && name === pcTrackSource() && root === desktop.info.libraryPath) {
      desktop.trackError = { name, message: error.message };
      renderApp();
    }
  }
}
function showPcMixset(name) {
  if (!desktop.libraryScanned) return refreshLocal().then(() => {
    if (parseRoute().name === name) showPcMixset(name);
  });
  if (!desktop.info.localPlayback) return navigate('#/', { replace: true });
  if (!desktop.items.some(item => item.name === name)) return navigate('#/', { replace: true });
  const remote = serverMixsetFor(name);
  if (remote) return navigate(`#/mixset/${encodeURIComponent(remote.id)}`, { replace: true });
  state.view = 'folder';
  state.activeFolderId = null;
  state.searchText = '';
  $('#fileSearch').value = '';
  state.folderData = { folder: { id: `pc:${name}`, name, localOnly: true }, files: [], activeTasks: [], failedTracks: [] };
  renderApp();
  $('#mainContent').scrollTo({ top: 0 });
  void refreshPcTracks();
}
// Where a mixset stands between this PC and the server. folder: the server mixset (or null); item: the
// PC mixset (or null).
function syncState(folder, item) {
  const job = item && desktop.jobs.get(item.name);
  if (job?.status === 'uploading') {
    const percent = job.totalBytes ? Math.round((job.bytes / job.totalBytes) * 100) : 0;
    return { key: 'uploading', label: '업로드 중', short: `업로드 ${percent}%`, tone: 'busy', percent, detail: `${job.done}/${job.total}곡 · ${desktopRate(job.rate || 0)}` };
  }
  if (job?.status === 'queued') return { key: 'queued', label: '업로드 대기', short: '업로드 대기', tone: 'busy' };
  if (job?.status === 'failed') return { key: 'failed', label: '업로드 실패', short: '업로드 실패', tone: 'bad', detail: job.error || '' };
  if (desktop.scanError || item?.unavailable) return { key: 'unavailable', label: 'PC 상태 확인 불가', short: 'PC 확인 불가', tone: 'muted' };
  if (item && !folder) return { key: 'local', label: '업로드 안 됨', short: '업로드 안 됨', tone: 'warn', detail: '이 PC에만 있는 믹셋' };
  if (!item) return { key: 'remote', label: 'PC에 없음', short: 'PC에 없음', tone: 'muted', detail: '받으면 이 PC에서도 쓸 수 있습니다' };
  const live = desktop.sync?.folders?.[folder.id];
  if (live?.kind === 'conflict') return { key: 'conflict', label: `동기화 충돌 ${live.count}곡`, short: '충돌 확인', tone: 'warn' };
  if (live?.kind === 'error') return { key: 'sync-error', label: '동기화 재시도 예정', short: '동기화 재시도', tone: 'bad', detail: live.message };
  const exact = pcSyncCounts(folder, item);
  const missingUp = exact?.pending ?? Math.max(0, item.count - item.uploaded);
  const missingDown = exact?.missing ?? Math.max(0, (folder.fileCount || 0) - item.uploaded);
  const detail = exact?.retained ? `PC에만 보관 ${exact.retained}곡` : '';
  if (missingUp) return { key: 'pending', label: `업로드 안 된 곡 ${missingUp}`, short: `업로드 안 된 곡 ${missingUp}`, tone: 'warn', detail, missingDown };
  if (live?.kind === 'syncing') return { key: 'syncing', label: '동기화 중', short: '동기화 중', tone: 'busy', detail };
  if (missingDown) return { key: 'behind', label: `PC에 없는 곡 ${missingDown}`, short: `PC에 없는 곡 ${missingDown}`, tone: 'muted', detail };
  return { key: 'synced', label: 'PC에 있음', short: '', tone: 'ok', detail };
}
const ICON_SYNC = {
  remote: '<path d="M6.5 19a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 17.7 8.6 5 5 0 0 1 17.5 19zm5.5-2 4-4h-3V9h-2v4H8z"/>',
  local: '<path d="M6.5 19a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 17.7 8.6 5 5 0 0 1 17.5 19zM12 9l-4 4h3v4h2v-4h3z"/>',
  synced: '<path d="M3 4h18v12H3zm2 2v8h14V6zm3 12h8v2H8z"/>',
  failed: '<path d="M12 2 1 21h22zm-1 7h2v6h-2zm0 8h2v2h-2z"/>'
};
function syncBadge(stateInfo) {
  const icon = ICON_SYNC[stateInfo.key] || ICON_SYNC[stateInfo.key === 'pending' || stateInfo.key === 'queued' || stateInfo.key === 'uploading' ? 'local' : stateInfo.key === 'behind' ? 'remote' : 'synced'];
  return `<span class="sync-badge tone-${stateInfo.tone}" title="${escapeHtml([stateInfo.label, stateInfo.detail].filter(Boolean).join(' · '))}">
    <svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${escapeHtml(stateInfo.label)}</span></span>`;
}
function syncActions(folder, item, info) {
  const id = folder ? escapeHtml(folder.id) : '';
  const name = item ? escapeHtml(item.name) : '';
  const buttons = [];
  if (['local', 'pending', 'failed'].includes(info.key)) buttons.push(`<button class="btn btn-small btn-primary" data-action="desktop" data-desktop="upload-one" data-name="${name}">${info.key === 'failed' ? '다시 시도' : '업로드'}</button>`);
  if (['remote', 'behind', 'conflict', 'sync-error'].includes(info.key) || (info.key === 'pending' && info.missingDown)) buttons.push(`<button class="btn btn-small btn-secondary" data-action="desktop" data-desktop="pull-one" data-id="${id}">${info.key === 'conflict' ? '충돌 확인' : '받기'}</button>`);
  const progress = info.key === 'uploading' ? `<span class="row-progress" title="${escapeHtml(info.detail || '')}"><span data-p="${info.percent}"></span></span>` : '';
  return `<div class="card-sync">${progress}${buttons.join('')}
    <button class="icon-btn card-sync-more" data-action="desktop" data-desktop="card-menu" data-id="${id}" data-name="${name}" title="PC 동기화 메뉴" aria-label="PC 동기화 메뉴">${ICONS.more}</button></div>`;
}
// What app.js renderDashboard / renderSidebar draw for the desktop app (null on the web).
function desktopMixsets(folders) {
  if (!desktop.bridge) return null;
  const associated = new Set(folders.map(folder => localItemOf(folder.id)).filter(Boolean));
  const localOnly = desktop.items.filter(item => !associated.has(item));
  const infoOf = folder => syncState(folder, localItemOf(folder.id));
  return {
    signature: [desktop.version, desktop.info?.libraryPath || '', [...desktop.jobs.entries()].map(([name, job]) => [name, job.status, job.done, Math.round((job.bytes / (job.totalBytes || 1)) * 50)])],
    hasLocalOnly: localOnly.length > 0,
    cardClass: folder => `sync-${infoOf(folder).key}`,
    short: folder => (desktop.info?.libraryPath ? infoOf(folder).short : ''),
    tone: folder => `tone-${infoOf(folder).tone}`,
    badge: folder => (desktop.info?.libraryPath ? syncBadge(infoOf(folder)) : ''),
    actions: folder => (desktop.info?.libraryPath ? syncActions(folder, localItemOf(folder.id), infoOf(folder)) : ''),
    localOnlyCards: () => localOnly.map(item => {
      const info = syncState(null, item);
      const action = desktop.info?.localPlayback ? 'open-local-mixset' : 'open-folder';
      return `
      <div class="card sync-${info.key} local-card" data-action="desktop" data-desktop="${action}" data-name="${escapeHtml(item.name)}" role="button" tabindex="0">
        <div class="card-art"><div class="thumb local-thumb"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h7l2 2h9v12H3z"/></svg></div>${syncBadge(info)}</div>
        <div class="card-title">${escapeHtml(item.name)}</div>
        <div class="card-sub">${item.count}곡 · ${formatBytes(item.bytes)} · 이 PC에만 있음</div>
        ${syncActions(null, item, info)}
      </div>`;
    }).join(''),
    afterRender: () => {
      // Progress bars take their width from data-p (no inline styles under the page's CSP).
      $$('#folderGrid .row-progress span').forEach(bar => { bar.style.width = `${Number(bar.dataset.p) || 0}%`; });
    },
    renderHead: renderLocalHead
  };
}
// Above the cards: the library folder, and what is waiting (upload all / choose a folder first).
function renderLocalHead() {
  const path = desktop.info?.libraryPath;
  $('#localPath').textContent = path ? `내 PC: ${path}` : '내 PC 저장 경로 지정';
  const bar = $('#localBar');
  if (!path) {
    bar.hidden = false;
    bar.innerHTML = '<span>믹셋을 이 PC에 둘 폴더를 정하면, 서버 믹셋과 PC 믹셋이 여기에서 함께 보입니다.</span><button class="btn btn-primary btn-small" data-desktop="choose">저장 경로 지정</button>';
    return;
  }
  const folders = state.cloud?.folders || [];
  const waiting = desktop.items.filter(item => ['local', 'pending', 'failed'].includes(syncState(serverMixsetFor(item.name) || null, item).key));
  const remote = folders.filter(folder => !localItemOf(folder.id)).length;
  const parts = [syncStatusText(), waiting.length ? `업로드할 믹셋 ${waiting.length}개` : '', remote ? `PC에 없는 믹셋 ${remote}개` : ''].filter(Boolean);
  bar.hidden = !parts.length;
  bar.innerHTML = parts.length ? `<span>${escapeHtml(parts.join(' · '))}</span>${waiting.length ? `<button class="btn btn-primary btn-small" data-desktop="upload-waiting">모두 업로드</button>` : ''}` : '';
}
function syncStatusText() {
  if (desktop.scanError) return desktop.scanError;
  if (!desktop.bridge?.setAutoSync || !desktop.info?.autoSync) return '';
  if (desktop.sync?.error) return `동기화 대기 · ${desktop.sync.error}`;
  if (desktop.sync?.running) return '실시간 동기화 중';
  return desktop.sync?.active ? '연결된 믹셋 실시간 동기화 켜짐' : '';
}

/* ---------- Transfers ---------- */
function renderTransfer() {
  const card = $('#localTransfer');
  const t = desktop.transfer;
  if (!t) { card.hidden = true; return; }
  card.hidden = false;
  const percent = t.totalBytes ? Math.min(100, Math.round((t.bytes / t.totalBytes) * 100)) : 0;
  card.innerHTML = `
    <div class="transfer-head"><b>${t.kind === 'upload' ? '업로드' : '가져오기'} · ${escapeHtml(t.mixset || '')}</b><span class="muted small">${t.done ?? 0}/${t.total ?? 0}곡 · ${formatBytes(t.bytes)} / ${formatBytes(t.totalBytes)} · ${desktopRate(t.rate || 0)}</span></div>
    <div class="transfer-bar"><span></span></div>
    ${t.file ? `<p class="muted small">${escapeHtml(t.file)}</p>` : ''}`;
  $('.transfer-bar span', card).style.width = `${percent}%`;
}
function onDesktopEvent(event) {
  if (event.type === 'library-changed') {
    if (!desktop.scanTimer) desktop.scanTimer = setTimeout(() => {
      desktop.scanTimer = null;
      void refreshLocal();
    }, 70);
    if (event.remote) requestSyncRefresh();
  } else if (event.type === 'server-changed') {
    requestSyncRefresh();
  } else if (event.type === 'live-sync') {
    desktop.sync = event;
    renderAutoSyncSetting();
    renderLocalThrottled();
  } else if (event.type === 'progress') {
    if (event.finished) return;
    desktop.transfer = event;
    if (event.kind === 'upload') {
      const job = desktop.jobs.get(event.mixset);
      if (job) Object.assign(job, { done: event.done, total: event.total, bytes: event.bytes, totalBytes: event.totalBytes, rate: event.rate });
    }
    renderTransfer();
    renderLocalThrottled();
  } else if (event.type === 'add-progress') {
    $('#localAddError').textContent = event.file ? `추가하는 중… ${event.done ?? ''}/${event.total ?? ''} ${event.file}` : '';
  } else if (event.type === 'update-available') {
    toast(`데스크톱 앱 새 버전 ${event.version}이 있습니다. 설정에서 받을 수 있습니다.`, 'success');
  } else if (event.type === 'update-progress') {
    $('#appUpdateStatus').textContent = `업데이트 받는 중… ${Math.round(event.percent || 0)}% · ${desktopRate(event.rate || 0)}`;
  } else if (event.type === 'update-ready') {
    $('#appUpdateStatus').textContent = `${event.version} 준비 완료. 재시작하면 설치됩니다 (설정과 라이브러리는 그대로 유지).`;
    $('[data-desktop="update-download"]').hidden = true;
    $('[data-desktop="update-install"]').hidden = false;
  } else if (event.type === 'update-error') {
    $('#appUpdateStatus').textContent = `업데이트 오류: ${event.message}`;
  } else if (event.type === 'connection') {
    // Local first (app 0.3.0+): without the server the page runs on the PC library and the last data.
    document.documentElement.classList.toggle('is-offline', !event.online);
    desktop.offlineShown = !event.online;
    toast(event.online ? '서버에 다시 연결되었습니다.' : '서버에 연결할 수 없습니다. PC에 있는 믹셋과 곡, 마지막으로 받은 정보로 계속 쓸 수 있습니다.', event.online ? 'success' : 'error');
    if (event.online) void refreshAll();
  } else if (event.type === 'ui-updated') {
    void uiConfirm(`서버의 새 화면(${event.version})을 받았습니다. 지금 다시 불러올까요?`, '화면 업데이트', { confirmLabel: '다시 불러오기', cancelLabel: '나중에' })
      .then(ok => { if (ok) void desktop.bridge.reload?.(); });
  }
}
/* The folder page's PC format menu (desktop app): which DJ program the mixset is kept for on this PC.
   A change re-fetches the mixset in that format (only files whose format changed are downloaded again). */
function syncPcFormat(folder) {
  const select = $('#pcFormatSelect');
  if (!desktop.bridge || !select) return;
  const item = localItemOf(folder.id);
  $('#pcFormatField').hidden = Boolean(folder.localOnly || !desktop.info?.libraryPath);
  select.querySelector('option[value="none"]').hidden = Boolean(item);
  if (document.activeElement !== select) select.value = item ? item.options?.format || 'basic' : 'none';
  select.dataset.folderId = folder.id;
}
async function changePcFormat(select) {
  const folderId = select.dataset.folderId;
  const item = localItemOf(folderId);
  const format = select.value;
  const previous = item?.options?.analysis;
  const analysis = format === 'rekordbox' || format === 'basic' ? 'cues' : previous === 'grid' ? 'grid' : 'cues';
  select.blur();
  await runImport([folderId], { format, analysis });
}
let renderLocalPending = false;
function renderLocalThrottled() {
  if (renderLocalPending) return;
  renderLocalPending = true;
  requestAnimationFrame(() => { renderLocalPending = false; touchLocal(); });
}
function queueUploads(names) {
  for (const name of names) {
    const job = desktop.jobs.get(name);
    if (job && (job.status === 'queued' || job.status === 'uploading')) continue;
    desktop.jobs.set(name, { status: 'queued', done: 0, total: 0, bytes: 0, totalBytes: 0, rate: 0 });
    desktop.queue.push(name);
  }
  touchLocal();
  void pumpUploads();
}
// One mixset at a time (each one already sends four files at once), so the bar shows one clear transfer.
async function pumpUploads() {
  if (desktop.running) return;
  desktop.running = true;
  try {
    while (desktop.queue.length) {
      const name = desktop.queue.shift();
      const job = desktop.jobs.get(name);
      job.status = 'uploading';
      touchLocal();
      try {
        const result = await desktop.bridge.upload(name, serverMixsetFor(name)?.id);
        if (result.failed.length) {
          job.status = 'failed';
          job.error = `${result.failed.length}곡 실패: ${result.failed[0].error}`;
          toast(`${name}: ${result.failed.length}곡을 올리지 못했습니다.`, 'error');
        } else {
          desktop.jobs.delete(name);
          toast(`${name}: ${result.uploaded}곡 업로드${result.skipped ? `, ${result.skipped}곡은 이미 있음` : ''} (${desktopRate(result.bytes / Math.max(0.1, result.seconds))})`);
        }
      } catch (error) {
        job.status = 'failed';
        job.error = desktopError(error);
      }
    }
  } finally {
    desktop.running = false;
    desktop.transfer = null;
    renderTransfer();
    await refreshAll().catch(() => {});
    await refreshLocal();
  }
}
function desktopError(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/* ---------- Import from the server ---------- */
function openImport(preselect = [], settingsFor = null) {
  desktop.settingsFor = settingsFor;
  $('#importTitle').textContent = settingsFor ? `PC 형식 · ${settingsFor.name}` : '서버에서 가져오기';
  $('#importIntro').textContent = settingsFor
    ? '이 믹셋을 내 PC에 어떤 형식으로 둘지 정합니다. 저장하면 형식이 바뀐 곡만 다시 받고, 다음에 받을 때도 이 설정을 씁니다.'
    : '고른 믹셋을 내 PC 라이브러리로 받습니다. 이미 받은 곡은 건너뛰고, 바뀐 곡만 다시 받습니다. 형식은 믹셋마다 저장됩니다.';
  $('#importAllRow').hidden = Boolean(settingsFor);
  $('#importList').hidden = Boolean(settingsFor);
  const options = settingsFor?.options || { format: 'basic', analysis: 'cues' };
  $$('input[name="importFormat"]').forEach(input => { input.checked = input.value === options.format; });
  $$('input[name="importAnalysis"]').forEach(input => { input.checked = input.value === options.analysis; });
  const folders = state.cloud?.folders || [];
  $('#importList').innerHTML = folders.length ? folders.map(folder => {
    const local = desktop.items.find(item => item.folderId === folder.id);
    return `<label class="check import-item"><input type="checkbox" value="${escapeHtml(folder.id)}" ${preselect.includes(folder.id) ? 'checked' : ''}>
      <span><b>${escapeHtml(folder.name)}</b><small class="muted">${folder.fileCount}곡${local ? ` · 내 PC에 있음 (${escapeHtml(local.name)})` : ''}</small></span></label>`;
  }).join('') : '<p class="muted">서버에 믹셋이 없습니다.</p>';
  $('#importError').textContent = '';
  updateImportOptions();
  openModal($('#importModal'));
}
// 기본: no analysis. rekordbox: hot cues only (it analyses its own grid). Serato / 둘 다: cues and grid.
function updateImportOptions() {
  const format = $('input[name="importFormat"]:checked').value;
  const cues = $('input[name="importAnalysis"][value="cues"]');
  const grid = $('input[name="importAnalysis"][value="grid"]');
  cues.disabled = format === 'basic';
  grid.disabled = format === 'basic' || format === 'rekordbox';
  if (grid.disabled && grid.checked) cues.checked = true;
  $('#importAnalysis').classList.toggle('is-disabled', format === 'basic');
  $('#importHint').textContent = FORMAT_HINT[format];
  const checked = $$('#importList input:checked').length;
  $('#importAll').checked = checked > 0 && checked === $$('#importList input').length;
  $('#importConfirm').disabled = !checked;
  $('#importConfirm').textContent = desktop.settingsFor ? '저장하고 적용' : checked ? `${checked}개 가져오기` : '가져오기';
}
async function runImport(folderIds, options) {
  closeModal($('#importModal'));
  let pulled = 0;
  let received = false;
  for (const folderId of folderIds) {
    const result = await downloadWithConflicts(folderId, options);
    if (!result) continue;
    received = true;
    pulled += result.downloaded || 0;
    if (result.failed?.length) toast(`${result.failed.length}곡을 받지 못했습니다: ${result.failed[0].error}`, 'error');
    if (result.conflicts?.length) toast(`경로 충돌 ${result.conflicts.length}곡 · 같은 이름의 폴더나 파일을 확인하세요.`, 'error');
  }
  desktop.transfer = null;
  renderTransfer();
  if (received && pulled) toast(`${FORMAT_LABEL[options.format] || ''} 형식으로 ${pulled}곡 받음`);
  await refreshLocal();
}
// A download that hits conflicts asks the user, then runs again with the answers.
async function downloadWithConflicts(folderId, options) {
  try {
    let result = await desktop.bridge.download(folderId, options);
    const conflicts = result.conflicts?.filter(item => !item.blocked);
    if (conflicts?.length) {
      const resolutions = await askConflicts(localItemOf(folderId)?.name || '', conflicts);
      if (!resolutions) return null;
      result = await desktop.bridge.download(folderId, { ...options, resolutions });
    }
    return result;
  } catch (error) {
    toast(desktopError(error), 'error');
    return null;
  }
}
function askConflicts(mixset, conflicts) {
  $('#conflictTitle').textContent = `${mixset ? `${mixset}: ` : ''}같은 이름의 파일 ${conflicts.length}개`;
  $('#conflictList').innerHTML = conflicts.map((item, index) => `
    <div class="conflict-row">
      <span><b>${escapeHtml(item.name)}</b><small class="muted">내 PC ${formatBytes(item.localSize)} · 서버 ${formatBytes(item.serverSize)}</small></span>
      <select class="input input-small" data-index="${index}" aria-label="${escapeHtml(item.name)}">
        <option value="local">내 PC 것 유지</option><option value="server">서버 것으로 교체</option><option value="both">둘 다 보관</option>
      </select>
    </div>`).join('');
  openModal($('#conflictModal'));
  return new Promise(resolve => { desktop.conflict = { conflicts, resolve }; });
}
function finishConflicts(answer) {
  const pending = desktop.conflict;
  desktop.conflict = null;
  closeModal($('#conflictModal'));
  if (!pending) return;
  if (!answer) return pending.resolve(null);
  const resolutions = {};
  $$('#conflictList select').forEach(select => { resolutions[pending.conflicts[Number(select.dataset.index)].name] = select.value; });
  pending.resolve(resolutions);
}

/* ---------- Add a mixset ---------- */
function openAdd(paths = []) {
  desktop.addSources = [];
  $('#localAddName').value = '';
  $('#localAddError').textContent = '';
  addSources(paths);
  openModal($('#localAddModal'));
}
function addSources(paths) {
  for (const item of paths) if (!desktop.addSources.includes(item)) desktop.addSources.push(item);
  $('#localAddSources').innerHTML = desktop.addSources.map(item => `<li title="${escapeHtml(item)}">${escapeHtml(item.split(/[\\/]/).pop())}</li>`).join('');
  // A single folder or ZIP names the mixset; files take the first file's folder name.
  if (!$('#localAddName').value && desktop.addSources.length) {
    const first = desktop.addSources[0].split(/[\\/]/);
    const base = first.pop().replace(/\.zip$/i, '');
    $('#localAddName').value = desktop.addSources.length === 1 && !/\.\w{2,4}$/.test(base) ? base : /\.zip$/i.test(desktop.addSources[0]) ? base : first.pop() || '새 믹셋';
  }
  $('#localAddConfirm').disabled = !desktop.addSources.length;
}
async function submitAdd() {
  const name = $('#localAddName').value.trim();
  if (!name || !desktop.addSources.length) return;
  $('#localAddConfirm').disabled = true;
  try {
    const result = await desktop.bridge.addMixset(name, desktop.addSources);
    closeModal($('#localAddModal'));
    toast(`“${result.name}”에 ${result.added}곡 추가${result.skipped ? ` · 중복 ${result.skipped}곡 건너뜀` : ''} · 업로드하면 서버에도 올라갑니다`);
    await refreshLocal();
  } catch (error) {
    $('#localAddError').textContent = desktopError(error);
  } finally {
    $('#localAddConfirm').disabled = !desktop.addSources.length;
  }
}

/* ---------- One mixset's PC menu ---------- */
function openCardMenu(anchor, folderId, name) {
  const item = name ? desktop.items.find(entry => entry.name === name) : localItemOf(folderId);
  const folder = folderId ? (state.cloud?.folders || []).find(entry => entry.id === folderId) : null;
  const options = item?.options;
  const rows = [];
  if (folder) rows.push(`<button data-desktop="card-settings" data-id="${escapeHtml(folder.id)}">PC 형식 설정…<small class="muted"> ${escapeHtml(options ? `${FORMAT_LABEL[options.format]}${options.format !== 'basic' ? ` · ${options.analysis === 'grid' ? '핫 큐+그리드' : '핫 큐만'}` : ''}` : '기본')}</small></button>`);
  if (folder) rows.push(`<button data-desktop="pull-one" data-id="${escapeHtml(folder.id)}">${item ? '서버에서 다시 받기' : 'PC로 받기'}</button>`);
  if (item) rows.push(`<button data-desktop="upload-one" data-name="${escapeHtml(item.name)}">서버로 업로드</button>`);
  if (item) rows.push(`<button data-desktop="open-folder" data-name="${escapeHtml(item.name)}">PC 폴더 열기</button>`);
  if (item) rows.push(`<button class="danger" data-desktop="remove-local" data-name="${escapeHtml(item.name)}">PC에서만 삭제</button>`);
  openFloatingMenu(anchor, rows.join(''));
}
// Deletes the PC copy only (to the recycle bin); a mixset that is not on the server is warned about.
async function removeLocal(name) {
  const item = desktop.items.find(entry => entry.name === name);
  if (!item) return;
  const folder = item.folderId && (state.cloud?.folders || []).find(entry => entry.id === item.folderId);
  const info = syncState(folder || null, item);
  const message = !folder
    ? `“${name}”은 서버에 올라가지 않은 믹셋입니다. PC에서 지우면 서버에도 남지 않습니다(휴지통에서 복원할 수 있습니다).`
    : info.key === 'pending'
      ? `“${name}”을 이 PC에서만 지웁니다. 서버에 아직 올라가지 않은 곡 ${item.count - item.uploaded}개는 서버에 없습니다(휴지통에서 복원할 수 있습니다).`
      : `“${name}”을 이 PC에서만 지웁니다. 서버의 믹셋은 그대로이고, 언제든 다시 받을 수 있습니다. 폴더는 휴지통으로 갑니다.`;
  if (!await uiConfirm(message, 'PC에서만 삭제', { danger: true, confirmLabel: 'PC에서 삭제' })) return;
  try {
    if (!desktop.bridge.removeLocal) throw new Error('이 기능은 새 데스크톱 앱(0.2.0 이상)에서 됩니다. 설정 → 데스크톱 앱에서 업데이트하세요.');
    await desktop.bridge.removeLocal(name);
    toast(`“${name}”을 PC에서 지웠습니다${folder ? ' (서버에는 그대로 있습니다)' : ''}.`);
    await refreshLocal();
  } catch (error) { toast(desktopError(error), 'error'); }
}

/* ---------- Settings: app version and updates ---------- */
async function renderAppSettings() {
  if (!desktop.bridge) return renderWebApp();
  $('#appSection').hidden = false;
  desktop.info = await desktop.bridge.info();
  desktop.sync = desktop.info.syncStatus || null;
  renderAutoSyncSetting();
  $('#appVersion').textContent = `현재 버전 ${desktop.info.version}${desktop.info.packaged ? '' : ' (개발 빌드 · 업데이트 확인 안 함)'} · ${desktop.info.platform === 'darwin' ? 'macOS' : desktop.info.platform === 'win32' ? 'Windows' : desktop.info.platform} ${desktop.info.arch}`;
}
function renderAutoSyncSetting() {
  const setting = $('#autoSyncSetting');
  if (!setting || !desktop.bridge) return;
  setting.hidden = !desktop.bridge.setAutoSync;
  $('#autoSyncEnabled').checked = Boolean(desktop.info?.autoSync);
  $('#autoSyncStatus').textContent = syncStatusText() || (desktop.info?.autoSync ? '서버 로그인과 PC 저장 경로가 필요합니다.' : '수동으로 업로드하거나 받을 수 있습니다.');
}
async function checkAppUpdate() {
  $('#appUpdateStatus').textContent = '확인하는 중…';
  try {
    const result = await desktop.bridge.checkUpdate();
    if (result.dev) { $('#appUpdateStatus').textContent = '개발 빌드에서는 업데이트를 확인하지 않습니다. 설치판에서 확인하세요.'; return; }
    if (result.unconfigured) { $('#appUpdateStatus').textContent = '자동 업데이트 주소가 설정되지 않았습니다.'; return; }
    $('#appUpdateStatus').textContent = result.available ? `새 버전 ${result.latest}이 있습니다 (현재 ${result.current}).` : `최신 버전입니다 (${result.current}).`;
    $('#appUpdateNotes').hidden = !(result.available && result.notes);
    $('#appUpdateNotes').textContent = String(result.notes || '').replace(/<[^>]+>/g, '');
    $('[data-desktop="update-download"]').hidden = !result.available;
  } catch (error) {
    $('#appUpdateStatus').textContent = `확인하지 못했습니다: ${desktopError(error)}`;
  }
}

/* ---------- Web: the desktop app download ---------- */
function visitorSystem() {
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(ua) && !/iPhone|iPad/i.test(ua)) return 'mac';
  return null;
}
async function macIsArm() {
  try {
    const data = await navigator.userAgentData?.getHighEntropyValues?.(['architecture']);
    if (data?.architecture) return data.architecture === 'arm';
  } catch { /* not offered */ }
  // Safari does not say; Apple silicon Macs report a GPU named "Apple".
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const renderer = gl && gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    return /Apple/i.test(String(renderer)) && !/Intel/i.test(String(renderer));
  } catch { return true; }
}
let webRelease = null;
async function loadWebRelease() {
  if (desktop.bridge || webRelease) return webRelease;
  try { webRelease = await api('/api/app/release'); } catch { webRelease = { available: false }; }
  const system = visitorSystem();
  const link = $('#appDownload');
  if (!webRelease?.available || !system) return webRelease;
  const asset = system === 'windows' ? webRelease.windows : (await macIsArm()) ? webRelease.macArm || webRelease.macIntel : webRelease.macIntel || webRelease.macArm;
  if (!asset) return webRelease;
  link.href = asset.url;
  $('#appDownloadLabel').textContent = system === 'windows' ? 'Windows 앱 받기' : 'macOS 앱 받기';
  $('#appDownloadSub').textContent = `v${webRelease.version} · ${formatBytes(asset.size)}`;
  link.hidden = false;
  return webRelease;
}
async function renderWebApp() {
  $('#webAppSection').hidden = false;
  const release = await loadWebRelease();
  if (!release?.available) {
    $('#webAppInfo').textContent = '아직 공개된 앱 버전이 없습니다.';
    $('#webAppLinks').innerHTML = '';
    return;
  }
  $('#webAppInfo').textContent = `최신 버전 ${release.version}${release.publishedAt ? ` · ${new Date(release.publishedAt).toLocaleDateString('ko-KR')}` : ''}`;
  $('#webAppLinks').innerHTML = [['windows', 'Windows (x64)'], ['macArm', 'macOS (Apple 실리콘)'], ['macIntel', 'macOS (Intel)']]
    .filter(([key]) => release[key])
    .map(([key, label]) => `<a class="btn btn-secondary" href="${escapeHtml(release[key].url)}" target="_blank" rel="noopener">${label}</a>`).join('')
    + (release.page ? `<a class="btn btn-text" href="${escapeHtml(release.page)}" target="_blank" rel="noopener">변경 사항</a>` : '');
}

/* ---------- Wiring ---------- */
async function openCurrentPcFolder() {
  try {
    const folder = state.folderData?.folder;
    if (!folder) return;
    if (!desktop.info?.libraryPath && !await desktop.bridge.chooseLibrary()) return;
    if (folder.localOnly) await desktop.bridge.openLibrary(folder.name);
    else await desktop.bridge.openMixsetFolder(folder.id);
    await refreshLocal();
  } catch (error) { toast(desktopError(error), 'error'); }
}
document.addEventListener('click', async event => {
  if (event.target.closest('[data-action="open-settings"]')) void renderAppSettings();
  const button = event.target.closest('[data-desktop]');
  if (!button || !desktop.bridge && !['close'].includes(button.dataset.desktop)) return;
  const name = button.dataset.name;
  if (button.closest('#trackMenu')) closeTrackMenu();
  switch (button.dataset.desktop) {
    case 'choose': {
      await desktop.bridge.chooseLibrary();
      await refreshLocal();
      return renderAppSettings();
    }
    case 'open-root': return desktop.bridge.openLibrary('');
    case 'open-folder': return desktop.bridge.openLibrary(name);
    case 'open-local-mixset': return navigate(`#/local/${encodeURIComponent(name)}`);
    case 'open-mixset-folder': return openCurrentPcFolder();
    case 'card-menu': return openCardMenu(button, button.dataset.id, name);
    case 'card-settings': {
      const folder = (state.cloud?.folders || []).find(entry => entry.id === button.dataset.id);
      if (!folder) return undefined;
      const item = localItemOf(folder.id);
      return openImport([folder.id], { name: folder.name, options: item?.options || null });
    }
    case 'remove-local': return removeLocal(name);
    case 'upload-one': return queueUploads([name]);
    case 'upload-waiting': return queueUploads(desktop.items.filter(item => ['local', 'pending', 'failed'].includes(syncState(serverMixsetFor(item.name) || null, item).key)).map(item => item.name));
    case 'pull-one': {
      // A mixset is pulled in the format it is kept in on the PC (기본 the first time).
      const options = localItemOf(button.dataset.id)?.options || { format: 'basic', analysis: 'cues' };
      if (button.dataset.id) return runImport([button.dataset.id], options);
      return undefined;
    }
    case 'import': return openImport();
    case 'add': return openAdd();
    case 'pick': {
      const paths = await desktop.bridge.pick(button.dataset.kind);
      return addSources(paths);
    }
    case 'conflict-all': {
      $$('#conflictList select').forEach(select => { select.value = button.dataset.choice; });
      return undefined;
    }
    case 'close': {
      const modal = button.closest('.modal');
      if (modal?.id === 'conflictModal') return finishConflicts(null);
      return closeModal(modal);
    }
    case 'update-check': return checkAppUpdate();
    case 'update-download': {
      button.disabled = true;
      try { await desktop.bridge.downloadUpdate(); } catch (error) { $('#appUpdateStatus').textContent = desktopError(error); } finally { button.disabled = false; }
      return undefined;
    }
    case 'update-install': return desktop.bridge.installUpdate();
    case 'server': return desktop.bridge.showSetup();
    default: return undefined;
  }
});
document.addEventListener('change', event => {
  if (event.target.id === 'autoSyncEnabled') {
    const enabled = event.target.checked;
    event.target.disabled = true;
    void desktop.bridge.setAutoSync(enabled).then(value => { desktop.info.autoSync = value; touchLocal(); })
      .catch(error => toast(desktopError(error), 'error'))
      .finally(() => { event.target.disabled = false; renderAutoSyncSetting(); });
  } else if (event.target.id === 'pcFormatSelect') {
    void changePcFormat(event.target);
  } else if (event.target.id === 'pcSyncFilter') {
    renderTracks();
  } else if (event.target.id === 'importAll') {
    $$('#importList input').forEach(input => { input.checked = event.target.checked; });
    updateImportOptions();
  } else if (event.target.closest('#importForm')) {
    updateImportOptions();
  }
});
document.addEventListener('submit', event => {
  if (event.target.id === 'importForm') {
    event.preventDefault();
    const ids = $$('#importList input:checked').map(input => input.value);
    if (!ids.length) return;
    void runImport(ids, { format: $('input[name="importFormat"]:checked').value, analysis: $('input[name="importAnalysis"]:checked').value });
  } else if (event.target.id === 'localAddForm') {
    event.preventDefault();
    void submitAdd();
  } else if (event.target.id === 'conflictForm') {
    event.preventDefault();
    finishConflicts(true);
  }
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('#conflictModal').hidden) finishConflicts(null);
  closeModal($('#importModal'));
  closeModal($('#localAddModal'));
});

if (desktop.bridge) {
  document.documentElement.classList.add('is-desktop');
  desktop.bridge.on(onDesktopEvent);
  void refreshLocal();
  setInterval(() => { if (state.authenticated && !document.hidden) void refreshLocal(); }, 5000);
  // Drops onto the mixset page (or the add dialog) become a new PC mixset; inside an open mixset the
  // page's own drop handler (upload into that mixset) stays.
  const dropTarget = () => (state.view === 'home' && !state.activeFolderId) || !$('#localAddModal').hidden;
  window.addEventListener('dragover', event => {
    if (!dropTarget(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    $('#localDrop').classList.add('active');
  }, true);
  window.addEventListener('dragleave', event => { if (!event.relatedTarget) $('#localDrop').classList.remove('active'); }, true);
  window.addEventListener('drop', event => {
    if (!dropTarget(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    $('#localDrop').classList.remove('active');
    const paths = desktop.bridge.pathsOf(event.dataTransfer.files);
    if (!paths.length) return;
    if ($('#localAddModal').hidden) openAdd(paths); else addSources(paths);
  }, true);
} else {
  // Web: offer the app once logged in (the release lookup is cached on the server).
  setTimeout(() => { if (state.authenticated) void loadWebRelease(); }, 1500);
}
