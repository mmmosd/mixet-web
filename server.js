import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import archiver from 'archiver';
import multer from 'multer';
import yauzl from 'yauzl';
import { parseKey, shortKeyName, ANALYSIS_VERSION, ENERGY_VERSION, energyFromScore } from './audio-analysis.js';
import { localBeat, GRID_MODEL_VERSION, PHRASE_LABELS } from './grid-analysis.js';
import { ensureBeatThisModels, beatThisReady } from './beat-this.js';
import { seratoTaggedMp3, seratoOverview, rekordboxFragment, readSeratoCues, withGeobFrames, WINDOWS_LAUNCHER, MAC_LAUNCHER, rekordboxGuide } from './dj-export.js';
import { addAbortSignal, Readable, Transform } from 'node:stream';
import { once } from 'node:events';
import { cleanPlan, buildTimeline, publicTimeline, streamMix } from './mix-render.js';
import { ncsHost, ncsSource, listNcsTracks, downloadNcsTrack } from './ncs-download.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.dirname(__filename);
const app = express();
const PORT = intEnv('PORT', 3000, 1, 65535);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const FILES_DIR = path.join(DATA_DIR, 'cloud', 'files');
// Beat This! models for the analysis accuracy mode (downloaded at start, checked by their SHA-256).
const MODELS_DIR = path.join(DATA_DIR, 'models');
/* All-In-One (music structure) for the accuracy mode: its own Python environment (MIXET_AI_PYTHON, by
   default ~/mixet-ai/bin/python; see UPDATE-UBUNTU-USER.md). Used when that Python can import it (checked
   at start); its results are cached per track version in STRUCTURE_DIR. */
const AI_PYTHON = process.env.MIXET_AI_PYTHON || path.join(os.homedir(), 'mixet-ai', 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
const STRUCTURE_DIR = path.join(DATA_DIR, 'cloud', 'structure');
let structureReady = false;
function checkStructureModel() {
  if (!fs.existsSync(AI_PYTHON)) return;
  const child = spawn(AI_PYTHON, ['-c', 'import allin1'], { shell: false, windowsHide: true, stdio: 'ignore' });
  child.once('error', () => { structureReady = false; });
  child.once('close', code => { structureReady = code === 0; if (structureReady) console.log('All-In-One 구조 분석 사용 가능'); });
}
const COVERS_DIR = path.join(DATA_DIR, 'cloud', 'covers');
const WAVEFORMS_DIR = path.join(DATA_DIR, 'cloud', 'waveforms');
const BEATS_DIR = path.join(DATA_DIR, 'cloud', 'beats');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const UPLOAD_TMP_DIR = path.join(TMP_DIR, 'uploads');
const TASK_TMP_DIR = path.join(TMP_DIR, 'tasks');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const AUTH_SECRET_PATH = path.join(DATA_DIR, 'auth-secret');
// Netscape-format cookies of the user's own YouTube account, used by yt-dlp for age-restricted
// or sign-in-gated uploads. Registered from the web UI or pointed to with YTDLP_COOKIES.
const COOKIES_PATH = path.resolve(process.env.YTDLP_COOKIES || path.join(DATA_DIR, 'youtube-cookies.txt'));
const NCS_GUEST_COOKIE_PATH = path.join(DATA_DIR, 'ncs-guest-cookie');
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || (path.basename(FFMPEG_BIN).toLowerCase().startsWith('ffmpeg')
  ? path.join(path.dirname(FFMPEG_BIN), path.basename(FFMPEG_BIN).replace(/^ffmpeg/i, 'ffprobe'))
  : 'ffprobe');
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const COOKIE_SECURE = /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE || 'false');
// Idle timeout. The cookie itself is a browser-session cookie, so the password is asked again after the browser closes.
const SESSION_TTL_MS = intEnv('SESSION_IDLE_HOURS', 12, 1, 720) * 60 * 60 * 1000;
const APP_VERSION = '4.44.4';
const TAGGABLE_EXTENSIONS = new Set(['.mp3', '.flac', '.ogg', '.opus']);
const COVER_TAG_EXTENSIONS = new Set(['.mp3', '.flac', '.m4a']);
const MAX_ACTIVE_DOWNLOADS = intEnv('MAX_ACTIVE_DOWNLOADS', 3, 1, 8);
// Analyses run side by side in worker threads: by default a quarter of the cores, at most 3, plus one
// slot kept for what the user is waiting on (an editor opened, a re-analysis asked for).
const ANALYSIS_WORKERS = intEnv('ANALYSIS_WORKERS', Math.max(1, Math.min(3, Math.floor(os.cpus().length / 4))), 1, 16);
const ANALYSIS_TIMEOUT_MS = 15 * 60 * 1000;
// The accuracy pass with the structure network splits the track into stems first: more time.
const AI_ANALYSIS_TIMEOUT_MS = 40 * 60 * 1000;
const MAX_UPLOAD_FILES = intEnv('MAX_UPLOAD_FILES', 30, 1, 100);
const MAX_UPLOAD_BYTES = intEnv('MAX_UPLOAD_MB', 2048, 1, 20480) * 1024 * 1024;
const STORAGE_LIMIT_GB = intEnv('STORAGE_LIMIT_GB', 100, 1, 100000);
const STORAGE_LIMIT_BYTES = STORAGE_LIMIT_GB * 1024 * 1024 * 1024;
const ZIP_MAX_ENTRIES = intEnv('ZIP_MAX_ENTRIES', 2000, 1, 20000);
const ZIP_MAX_UNCOMPRESSED_GB = intEnv('ZIP_MAX_UNCOMPRESSED_GB', 8, 1, 1000);
const ZIP_MAX_UNCOMPRESSED_BYTES = ZIP_MAX_UNCOMPRESSED_GB * 1024 * 1024 * 1024;
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.aiff', '.aif', '.wma', '.alac', '.ape', '.mp4']);
const ALLOWED_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtube-nocookie.com',
  'soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com',
  'on.soundcloud.com', 'go.soundcloud.com',
  // Large SoundCloud sets list most tracks only by their API address (api-v2.soundcloud.com/tracks/ID).
  'api.soundcloud.com', 'api-v2.soundcloud.com'
]);

for (const dir of [DATA_DIR, FILES_DIR, COVERS_DIR, WAVEFORMS_DIR, STRUCTURE_DIR, TMP_DIR, UPLOAD_TMP_DIR, TASK_TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

let state = { version: 1, folders: [], files: [], tasks: [], failedTracks: [], trash: [] };
let saveChain = Promise.resolve();
let saveTimer = null;
const activeProcesses = new Map();
// Download jobs running now: one per track, plus one per link while its track list is being read.
const runningJobs = new Set();
const sessions = new Map();
const syncSubscribers = new Set();
const loginAttempts = new Map();
const analysisQueue = [];
let APP_PASSWORD = process.env.APP_PASSWORD || process.env.PASSWORD || '';

function intEnv(name, fallback, min, max) {
  const n = Number.parseInt(process.env[name] || String(fallback), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function nowIso() { return new Date().toISOString(); }
// Increasing counter for the order in which tracks were added (persisted in state.json).
function nextSeq() {
  state.nextSeq = (Number(state.nextSeq) || 0) + 1;
  return state.nextSeq;
}
function uid() { return crypto.randomUUID(); }
function isAudioName(name) { return AUDIO_EXTENSIONS.has(path.extname(name || '').toLowerCase()); }
function bytesToHuman(value) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / (1024 ** index)).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}
function cleanYtDlpName(raw) {
  const input = path.basename(String(raw || 'audio'));
  const ext = path.extname(input);
  const base = path.basename(input, ext).replace(/\s+\[(?:[A-Za-z0-9_-]{11}|[0-9]{6,20})\]$/, '').trim();
  return `${base || 'audio'}${ext}`;
}
function safeThumbnailUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase();
    // YouTube video and channel pictures (yt3.*), SoundCloud artwork and avatars.
    if (host === 'i.ytimg.com' || host === 'img.youtube.com' || host === 'yt3.ggpht.com' || host === 'yt3.googleusercontent.com' || host.endsWith('.sndcdn.com')) return url.toString();
  } catch { /* invalid thumbnail URL */ }
  return '';
}
const ANONYMOUS_ARTIST = 'Anonymous Artist';
// "Artist - Title" (also en/em dash). The left side must look like a name, not a track number.
function splitArtistTitle(rawTitle) {
  const match = String(rawTitle || '').trim().match(/^(.{1,120}?)\s+[-–—]\s+(.{1,240})$/);
  if (!match) return null;
  const artist = match[1].replace(/^[[(【][^\])】]*[\])】]\s*/, '').trim();
  const title = match[2].trim();
  if (!artist || !title || /^\d{1,3}\.?$/.test(artist)) return null;
  return { artist: artist.slice(0, 180), title: title.slice(0, 180) };
}
// Only the musical artist is returned. Playlist owners and YouTube channel names are never used,
// except "Name - Topic" channels which YouTube generates for the artist itself.
function resolveArtistTitle(info) {
  const rawTitle = String(info?.track || info?.title || info?.fulltitle || '').trim();
  const owners = new Set([info?.playlist_uploader, info?.playlist_channel, info?.playlist_creator, info?.playlist_uploader_id]
    .filter(Boolean).map(value => String(value).trim().toLocaleLowerCase()));
  const accept = value => {
    const text = String(value || '').trim();
    return text && !owners.has(text.toLocaleLowerCase()) ? text.slice(0, 180) : '';
  };
  const artists = Array.isArray(info?.artists) ? info.artists.join(', ') : info?.artists;
  const explicit = accept(info?.track_artist) || accept(artists) || accept(info?.artist) || accept(info?.album_artist);
  const split = info?.track ? null : splitArtistTitle(rawTitle);
  if (explicit) {
    const sameArtist = split && split.artist.toLocaleLowerCase() === explicit.toLocaleLowerCase();
    return { artist: explicit, title: (sameArtist ? split.title : rawTitle).slice(0, 180) };
  }
  if (split) return split;
  const channel = String(info?.channel || info?.uploader || '').trim();
  if (/\s-\sTopic$/i.test(channel)) {
    const topicArtist = accept(channel.replace(/\s-\sTopic$/i, ''));
    if (topicArtist) return { artist: topicArtist, title: rawTitle.slice(0, 180) };
  }
  if (platformFromInfo(info, info?.webpage_url || '') === 'SoundCloud') {
    const scArtist = accept(info?.uploader);
    if (scArtist) return { artist: scArtist, title: rawTitle.slice(0, 180) };
  }
  return { artist: ANONYMOUS_ARTIST, title: rawTitle.slice(0, 180) };
}
function trackArtist(info) {
  const { artist } = resolveArtistTitle(info);
  return artist === ANONYMOUS_ARTIST ? '' : artist;
}
function sourceKeyFromInfo(info) {
  const id = info?.id == null ? '' : String(info.id);
  if (!id) return '';
  const platform = platformFromInfo(info, info?.webpage_url || '');
  return platform === '플랫폼 확인 필요' ? '' : `${platform.toLowerCase()}:${id}`;
}
function trackUploader(info) {
  const creators = Array.isArray(info?.creators) ? info.creators.join(', ') : info?.creators;
  const value = info?.uploader || info?.channel || info?.creator || creators || '';
  return String(value || '').trim().slice(0, 180);
}
function platformFromInfo(info, fallbackUrl = '') {
  const extractor = `${info?.extractor || ''} ${info?.extractor_key || ''}`.toLowerCase();
  if (extractor.includes('soundcloud')) return 'SoundCloud';
  if (extractor.includes('youtube')) return 'YouTube';
  try {
    const host = new URL(fallbackUrl).hostname.toLowerCase();
    if (ncsHost(host)) return 'NCS';
    if (host.includes('soundcloud.com')) return 'SoundCloud';
    if (host === 'youtu.be' || host.includes('youtube.com')) return 'YouTube';
  } catch { /* no usable source URL */ }
  return '플랫폼 확인 필요';
}
function isPlaylistTask(task) {
  const ncs = ncsSource(task?.sourceUrl);
  if (ncs) return ncs.playlist;
  if (task?.mode === 'playlist') return true;
  if (task?.mode === 'single') return false;
  try {
    const url = new URL(task?.sourceUrl || '');
    const host = url.hostname.toLowerCase();
    if ((host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') && url.searchParams.has('list')) return true;
    if (host.includes('soundcloud.com') && /\/sets\//i.test(url.pathname)) return true;
  } catch { /* no valid source */ }
  return false;
}
function sanitizeName(raw, fallback = 'audio') {
  const ext = path.extname(String(raw || '')).toLowerCase();
  let base = path.basename(String(raw || ''), path.extname(String(raw || '')));
  base = base.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  base = base.replace(/^\.+|\.+$/g, '').slice(0, 160).trim();
  if (!base) base = fallback;
  const safeExt = AUDIO_EXTENSIONS.has(ext) ? ext : '';
  return `${base}${safeExt}`;
}
function safeDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_').slice(0, 140) || 'download';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
function folderById(id) { return state.folders.find(folder => folder.id === id); }
function fileById(id) { return state.files.find(file => file.id === id); }
function taskById(id) { return state.tasks.find(task => task.id === id); }
function folderFiles(folderId) { return state.files.filter(file => file.folderId === folderId); }
function activeTask(task) { return ['queued', 'downloading'].includes(task.status); }
function folderFailedTracks(folderId) { return state.failedTracks.filter(item => item.folderId === folderId); }
function activeCount() { return runningJobs.size; }
function getUsedBytes() {
  // Mixsets in the trash still take up space until they are deleted for good.
  const trashed = (state.trash || []).reduce((sum, entry) => sum + entry.files.reduce((total, file) => total + fileStorageBytes(file), 0) + (Number(entry.folder?.coverSize) || 0), 0);
  return state.files.reduce((sum, file) => sum + fileStorageBytes(file), 0)
    + state.folders.reduce((sum, folder) => sum + (Number(folder.coverSize) || 0), 0) + trashed;
}
function fileStorageBytes(file) {
  let coverSize = Number(file?.coverSize) || 0;
  if (!coverSize && file?.coverStorageName) {
    try { coverSize = fs.statSync(path.join(COVERS_DIR, file.coverStorageName)).size; } catch { /* missing legacy cover */ }
  }
  return (Number(file?.size) || 0) + coverSize;
}
function hasStorageCapacity(additionalBytes) { return getUsedBytes() + Math.max(0, Number(additionalBytes) || 0) <= STORAGE_LIMIT_BYTES; }
function storageStats() {
  const usedBytes = getUsedBytes();
  return { usedBytes, limitBytes: STORAGE_LIMIT_BYTES, availableBytes: Math.max(0, STORAGE_LIMIT_BYTES - usedBytes), usedLabel: bytesToHuman(usedBytes), limitLabel: bytesToHuman(STORAGE_LIMIT_BYTES), percent: Math.min(100, (usedBytes / STORAGE_LIMIT_BYTES) * 100) };
}

// Earlier versions stored the YouTube channel or the playlist owner as the artist. Such a value shows up
// either as the file's own uploader or as one name repeated over most downloaded tracks of a folder.
function repairLegacyArtists() {
  for (const folder of state.folders) {
    const linked = folderFiles(folder.id).filter(file => file.source === 'link' && (file.artistVersion || 0) < 3 && !file.artistManual);
    const counts = new Map();
    for (const file of linked) {
      const key = String(file.artist || '').toLocaleLowerCase();
      if (key && file.artist !== ANONYMOUS_ARTIST) counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const file of linked) {
      const key = String(file.artist || '').toLocaleLowerCase();
      const isUploader = key && key === String(file.uploader || '').toLocaleLowerCase() && file.platform !== 'SoundCloud';
      const repeated = linked.length >= 4 && (counts.get(key) || 0) / linked.length >= 0.5;
      const split = splitArtistTitle(file.title);
      const splitDiffers = split && split.artist.toLocaleLowerCase() !== key;
      if (isUploader || (repeated && splitDiffers)) {
        file.artist = split?.artist || ANONYMOUS_ARTIST;
        if (split) file.title = split.title;
      } else if (split && split.artist.toLocaleLowerCase() === key) {
        file.title = split.title;
      }
      file.artistVersion = 3;
    }
  }
}

async function loadState() {
  try {
    const text = await fsp.readFile(STATE_PATH, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || !Array.isArray(parsed.folders) || !Array.isArray(parsed.files) || !Array.isArray(parsed.tasks)) {
      throw new Error('state.json 구조가 올바르지 않습니다.');
    }
    state = { version: 1, folders: parsed.folders, files: parsed.files, tasks: parsed.tasks, failedTracks: Array.isArray(parsed.failedTracks) ? parsed.failedTracks : [], nextSeq: Number(parsed.nextSeq) || 0,
      trash: Array.isArray(parsed.trash) ? parsed.trash : [], settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {} };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await persistState();
  }
  // Failed downloads used to live inside failed task records. They are now kept per folder as
  // failedTracks, which stay until the track is fixed or skipped.
  for (const task of state.tasks.filter(item => item.status === 'failed')) {
    const items = Array.isArray(task.failedItems) && task.failedItems.length ? task.failedItems : [fallbackFailedItem(task)];
    for (const item of items) upsertFailedTrack(task, item, item.error || task.error);
  }
  state.tasks = state.tasks.filter(task => {
    // Tracks that were already saved stay saved; only the ones in progress start again.
    for (const item of Array.isArray(task.items) ? task.items : []) if (item.status === 'downloading') item.status = 'pending';
    if (activeTask(task)) {
      task.message = '서버가 재시작되어 이어서 받습니다.';
      if (Number(state.settings.ncsRetryAt) > Date.now() && task.items?.some(isNcsItem)) updateTaskProgress(task);
    }
    return activeTask(task);
  });
  state.failedTracks = state.failedTracks.filter(item => folderById(item.folderId));
  for (const item of state.failedTracks) {
    if (item.retryTaskId && !taskById(item.retryTaskId)) item.retryTaskId = '';
    if (item.error && !/[가-힣]/.test(item.error)) item.error = friendlyDownloadError(item.error);
  }
  state.files = state.files.filter(file => folderById(file.folderId) && file.storageName);
  // Analysis is now automatic per file; the old folder-level job record is obsolete.
  for (const folder of state.folders) delete folder.analysisJob;
  // Migrate older downloaded filenames such as 'Track [YouTubeID].mp3' to a clean name.
  const usedNames = new Map();
  for (const file of state.files) {
    const cleaned = cleanYtDlpName(file.name || 'audio');
    const ext = path.extname(cleaned);
    const base = path.basename(cleaned, ext);
    if (!usedNames.has(file.folderId)) usedNames.set(file.folderId, new Set());
    const used = usedNames.get(file.folderId);
    let candidate = cleaned;
    let suffix = 2;
    while (used.has(candidate.toLocaleLowerCase())) {
      candidate = `${base} (${suffix++})${ext}`;
    }
    file.name = candidate;
    file.artist = String(file.artist || ANONYMOUS_ARTIST).trim() || ANONYMOUS_ARTIST;
    if (file.title) file.title = cleanYtDlpName(file.title);
    used.add(candidate.toLocaleLowerCase());
  }
  repairLegacyArtists();
  // Files from older versions get an add order: by creation time (name as tie-break).
  const unordered = state.files.filter(file => !Number.isFinite(Number(file.batchSeq)))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || a.name.localeCompare(b.name, 'ko', { numeric: true }));
  for (const file of unordered) {
    file.batchSeq = nextSeq();
    file.seq = file.batchSeq;
  }
  state.folders = state.folders.map(folder => {
    const migrated = { ...folder, name: folder.name || '새 믹셋', createdAt: folder.createdAt || nowIso(), orderEnabled: Boolean(folder.orderEnabled) };
    // Remove legacy per-mixset edit passwords from existing state files.
    delete migrated.editPasswordHash;
    delete migrated.editPasswordSalt;
    return migrated;
  });
  await persistState();
}

// Saves made while another save waits share it: the waiting save takes its snapshot when it starts, so
// it is at least as new as every call it answers. A burst of changes (an upload of 30 tracks) writes
// the state a few times instead of once per change.
let saveWaiting = null;
function persistState() {
  if (saveWaiting) return saveWaiting;
  const next = saveChain.catch(() => {}).then(async () => {
    saveWaiting = null;
    const snapshot = JSON.stringify(state);
    const temporary = `${STATE_PATH}.${process.pid}.${uid()}.tmp`;
    await fsp.writeFile(temporary, snapshot, { mode: 0o600 });
    await fsp.rename(temporary, STATE_PATH);
    for (const subscriber of syncSubscribers) subscriber();
  });
  saveWaiting = next;
  saveChain = next;
  return next;
}
function schedulePersist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistState().catch(error => console.error('상태 저장 실패:', error));
  }, 700);
}
const coverVersion = file => [file.coverStorageName, file.coverUpdatedAt].filter(Boolean).join(':');
function trackCoverUrl(file) {
  return file.coverStorageName
    ? `/api/files/${encodeURIComponent(file.id)}/cover?v=${encodeURIComponent(coverVersion(file))}`
    : '';
}
function trackTags(file) {
  return Object.fromEntries(['album', 'genre', 'year'].filter(key => file[key] !== undefined).map(key => [key, file[key]]));
}
function publicFile(file) {
  return {
    id: file.id, folderId: file.folderId, name: file.name, size: file.size, hash: file.hash,
    createdAt: file.createdAt, source: file.source, duration: Number.isFinite(Number(file.duration)) ? Number(file.duration) : null,
    title: file.title || path.basename(file.name, path.extname(file.name)).replace(/^\d{1,4} - /, ''),
    artist: file.artist || ANONYMOUS_ARTIST,
    bpm: file.analysis?.bpm != null && Number.isFinite(Number(file.analysis.bpm)) ? Number(file.analysis.bpm) : null,
    key: file.analysis?.key || '',
    camelot: file.analysis?.camelot || '',
    bpmManual: Boolean(file.analysis?.bpmManual),
    // Energy 1–10 (audio-analysis.js trackEnergy), null until measured.
    energy: fileEnergy(file),
    // A BPM or grid set by hand can be reset to the analysed one.
    bpmEdited: Boolean(file.analysis?.bpmManual || file.gridAnalysis?.manual || file.beatGrid?.manual),
    grid: file.beatGrid ? { bpm: file.beatGrid.bpm, firstBeat: file.beatGrid.firstBeat } : null,
    // Precise grid analysis (grid-analysis.js): confidence, tempo markers and phrases (if analysed).
    precise: file.gridAnalysis?.version === GRID_MODEL_VERSION || file.gridAnalysis?.manual ? {
      confidence: file.gridAnalysis.confidence, steady: file.gridAnalysis.steady, markers: file.gridAnalysis.markers,
      bpmMin: file.gridAnalysis.bpmMin ?? null, bpmMax: file.gridAnalysis.bpmMax ?? null,
      phrases: file.gridAnalysis.phrases || null, analyzedAt: file.gridAnalysis.analyzedAt,
      manual: Boolean(file.gridAnalysis.manual), phrasesManual: Boolean(file.gridAnalysis.phrasesManual), enhanced: Boolean(file.gridAnalysis.enhanced), structure: Boolean(file.gridAnalysis.structure)
    } : null,
    cues: file.hotCues || [],
    cuesManual: Boolean(file.hotCuesManual),
    // The track came with its own cues (another mixset, or Serato's tag): the user decides whether the
    // mixset's preset replaces them.
    cuesAsk: Boolean(file.hotCuesAsk && file.hotCues?.length),
    work: analysisWork(file),
    analysisState: isAnalyzed(file) ? 'done' : file.analysisError ? 'failed' : 'pending',
    orderIndex: Number.isFinite(Number(file.orderIndex)) ? Number(file.orderIndex) : null,
    hasCover: Boolean(file.coverStorageName),
    coverUrl: trackCoverUrl(file),
    extension: path.extname(file.name).slice(1).toUpperCase()
  };
}
function fallbackFailedItem(task) {
  const playlistTask = isPlaylistTask(task);
  return {
    id: task.id,
    sourceId: '',
    metadataVersion: 2,
    title: task.title || task.sourceTitle || '제목 정보를 확인할 수 없는 음원',
    artist: task.artist || '',
    uploader: '',
    album: '',
    duration: null,
    thumbnail: '',
    platform: platformFromInfo({}, task.sourceUrl),
    playlistIndex: null,
    // Playlist-level URLs must not be silently retried as if they were a single track.
    sourceUrl: playlistTask ? '' : task.sourceUrl,
    error: task.error || '다운로드를 완료하지 못했습니다.'
  };
}
function publicTask(task) {
  return {
    id: task.id, folderId: task.folderId, status: task.status, sourceUrl: task.sourceUrl, title: task.title || '',
    mode: task.mode, progress: task.progress || 0, message: task.message || '',
    totalItems: Array.isArray(task.items) ? task.items.length : 0,
    createdAt: task.createdAt, updatedAt: task.updatedAt
  };
}

// Adds (or refreshes) a failed track in the task's folder. Matching is by source track id, then by URL,
// so the same song failing again does not create a second entry.
function upsertFailedTrack(task, item, error) {
  if (!folderById(task.folderId)) return null;
  const playlistLevel = !item.sourceUrl && !item.sourceId && isPlaylistTask(task);
  const sourceUrl = item.sourceUrl || (playlistLevel || !isPlaylistTask(task) ? task.sourceUrl : '');
  const existing = (task.failedTrackId && state.failedTracks.find(entry => entry.id === task.failedTrackId))
    || state.failedTracks.find(entry => entry.folderId === task.folderId && (
      (item.sourceId && entry.sourceId === item.sourceId) || (sourceUrl && entry.sourceUrl === sourceUrl)));
  const fields = {
    title: String(item.title && !item.title.includes('정보를 확인할 수 없는') ? item.title : (existing?.title || '')).slice(0, 240),
    artist: String(item.artist || existing?.artist || '').slice(0, 180),
    duration: Number.isFinite(Number(item.duration)) ? Number(item.duration) : (existing?.duration ?? null),
    thumbnail: safeThumbnailUrl(item.thumbnail) || existing?.thumbnail || '',
    platform: item.platform || existing?.platform || platformFromInfo({}, sourceUrl),
    playlistIndex: Number.isFinite(Number(item.playlistIndex)) ? Number(item.playlistIndex) : (existing?.playlistIndex ?? null),
    sourceUrl: String(sourceUrl || existing?.sourceUrl || '').slice(0, 3000),
    sourceId: item.sourceId || existing?.sourceId || '',
    mode: playlistLevel ? 'playlist' : 'single',
    // Raw yt-dlp text (for example from records of older versions) is turned into a readable reason.
    error: String(/[가-힣]/.test(String(error || '')) ? error : friendlyDownloadError(error)).slice(0, 400),
    batchSeq: existing?.batchSeq ?? task.batchSeq ?? null,
    retryTaskId: '',
    updatedAt: nowIso()
  };
  if (existing) return Object.assign(existing, fields);
  const entry = { id: uid(), folderId: task.folderId, createdAt: nowIso(), ...fields };
  state.failedTracks.push(entry);
  return entry;
}
function resolveFailedTracks(folderId, sourceKey) {
  const [platform, ...parts] = String(sourceKey || '').split(':');
  const sourceId = parts.join(':');
  if (!sourceId) return;
  state.failedTracks = state.failedTracks.filter(entry => !(entry.folderId === folderId && entry.sourceId === sourceId &&
    (!entry.platform || entry.platform.toLowerCase() === platform)));
}
function publicFailedTrack(entry) {
  const retryTask = entry.retryTaskId ? taskById(entry.retryTaskId) : null;
  return {
    id: entry.id, title: entry.title || '', artist: entry.artist || '', duration: entry.duration ?? null,
    thumbnail: safeThumbnailUrl(entry.thumbnail), platform: entry.platform || '', playlistIndex: entry.playlistIndex ?? null,
    sourceUrl: entry.sourceUrl || '', mode: entry.mode || 'single', error: entry.error || '',
    retrying: Boolean(retryTask && activeTask(retryTask)),
    retryProgress: retryTask ? Number(retryTask.progress) || 0 : 0,
    retryMessage: retryTask?.message || ''
  };
}
function publicFolder(folder, { desktopSync = false } = {}) {
  const files = folderFiles(folder.id);
  const tasks = state.tasks.filter(task => task.folderId === folder.id);
  const coverFiles = files.filter(file => file.coverStorageName)
    .sort((a, b) => Number(a.orderIndex || 0) - Number(b.orderIndex || 0)).slice(0, 4);
  return {
    id: folder.id,
    name: folder.name,
    createdAt: folder.createdAt,
    fileCount: files.length,
    ...(desktopSync ? { syncFileIds: files.map(file => file.id) } : {}),
    sizeBytes: files.reduce((sum, file) => sum + file.size, 0),
    activeCount: tasks.filter(activeTask).length,
    failedCount: folderFailedTracks(folder.id).length,
    coverUrl: folder.coverStorageName ? `/api/folders/${encodeURIComponent(folder.id)}/cover?v=${encodeURIComponent(folder.coverUpdatedAt || '')}` : '',
    orderEnabled: Boolean(folder.orderEnabled),
    sort: folderSort(folder),
    mix: publicMix(folder),
    mixAnalyzing: mixAnalyzingCount(folder.id, files),
    storing: uploadPending.get(folder.id) || 0,
    hotcue: { enabled: false, preset: 'empty', ...(folder.hotcue || {}), options: cueOptions(folder.hotcue?.options) },
    gridPhrases: Boolean(folder.gridPhrases),
    analyzingCount: files.filter(file => !isAnalyzed(file) && !file.analysisError).length,
    coverFileIds: coverFiles.map(file => file.id),
    coverFileUrls: coverFiles.map(trackCoverUrl)
  };
}

function validateSourceUrl(rawUrl, { allowNcs = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 3000) return { ok: false, error: 'URL을 입력해 주세요.' };
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, error: '올바른 URL 형식이 아닙니다.' }; }
  if (parsed.protocol !== 'https:') return { ok: false, error: '보안을 위해 HTTPS 링크만 사용할 수 있습니다.' };
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) return { ok: false, error: '로그인 정보 또는 별도 포트가 포함된 URL은 사용할 수 없습니다.' };
  if (allowNcs && ncsHost(parsed.hostname)) {
    const source = ncsSource(parsed);
    if (source) return { ok: true, url: source.url };
    return { ok: false, error: 'NCS 곡 또는 플레이리스트 페이지의 링크를 입력해 주세요.' };
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return {
    ok: false, error: allowNcs ? 'YouTube, SoundCloud 또는 NCS 링크만 사용할 수 있습니다.' : 'YouTube 또는 SoundCloud 링크만 사용할 수 있습니다.'
  };
  parsed.hash = parsed.hash || '';
  return { ok: true, url: parsed.toString() };
}
function sourceMode(value) { return ['auto', 'single', 'playlist'].includes(value) ? value : 'auto'; }

// Browsers send the file name as UTF-8 bytes, which the form parser reads as Latin-1 ("íì¤í¸" for "테스트").
function utf8FileName(name) {
  const raw = String(name || '');
  if (!/[\u0080-\u00ff]/.test(raw) || /[^\u0000-\u00ff]/.test(raw)) return raw.normalize('NFC');
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  return (decoded.includes('\ufffd') ? raw : decoded).normalize('NFC');
}
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, UPLOAD_TMP_DIR),
    filename: (_req, file, callback) => callback(null, `${uid()}${path.extname(file.originalname || '').toLowerCase()}`)
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES },
  fileFilter: (_req, file, callback) => {
    file.originalname = utf8FileName(file.originalname);
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext === '.zip' || AUDIO_EXTENSIONS.has(ext)) return callback(null, true);
    callback(new Error(`지원하지 않는 파일 형식입니다: ${path.basename(file.originalname || '파일')}`));
  }
});

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}
async function moveFile(source, destination) {
  try {
    await fsp.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
    await fsp.unlink(source);
  }
}
function uniqueName(folderId, desiredName, ignoreFileId = null) {
  const clean = sanitizeName(desiredName);
  const ext = path.extname(clean);
  const base = path.basename(clean, ext);
  const folder = folderById(folderId);
  const used = new Set(folderFiles(folderId)
    .filter(file => file.id !== ignoreFileId)
    .map(file => (folder?.orderEnabled ? (file.orderBaseName || file.name) : file.name).toLocaleLowerCase()));
  if (!used.has(clean.toLocaleLowerCase())) return clean;
  let i = 2;
  while (used.has(`${base} (${i})${ext}`.toLocaleLowerCase())) i += 1;
  return `${base} (${i})${ext}`;
}
function isAnalyzed(file) { return Boolean(file?.analysis?.bpm && file?.analysis?.camelot); }
// Results of an older BPM algorithm are redone in the background; tag-imported and hand-set values are kept.
function needsReanalysis(file) {
  const version = file?.analysis?.algorithmVersion;
  return isAnalyzed(file) && !file.analysis.bpmManual && version !== 'tag' && Number(version || 0) < ANALYSIS_VERSION;
}

function runTool(bin, args, { timeoutMs = 120000 } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout, stderr: String(error.message || error) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-1_000_000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-200_000); });
    child.once('error', error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(error.message || error) }); });
    child.once('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

// Hash of the audio packets only (stream copy, no decoding). Tags, cover art and the MP3 Xing frame are
// excluded, so a file keeps the same audioHash after BPM/key tags or a cover are written into it.
async function audioContentHash(filePath) {
  const result = await runTool(FFMPEG_BIN, ['-v', 'error', '-i', filePath, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'], { timeoutMs: 180000 });
  const match = result.stdout.match(/SHA256=([0-9a-f]{64})/i);
  return match ? match[1].toLowerCase() : '';
}
async function probeAudio(filePath) {
  const result = await runTool(FFPROBE_BIN, ['-v', 'error', '-show_entries', 'format=duration:format_tags', '-of', 'json', filePath], { timeoutMs: 60000 });
  try {
    const format = JSON.parse(result.stdout).format || {};
    const tags = Object.fromEntries(Object.entries(format.tags || {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
    const duration = Number(format.duration);
    return { duration: Number.isFinite(duration) && duration > 0 ? duration : null, tags };
  } catch {
    return { duration: null, tags: {} };
  }
}
// Files that already carry BPM and key tags (for example a file exported from mixet earlier) count as analyzed.
function analysisFromTags(tags) {
  const bpm = Number.parseFloat(tags.tbpm || tags.bpm || '');
  const parsedKey = parseKey(tags.tkey || tags.initialkey || tags.key || '');
  if (!Number.isFinite(bpm) || bpm < 40 || bpm > 250 || !parsedKey) return null;
  return { bpm: Math.round(bpm * 10) / 10, key: parsedKey.key, camelot: parsedKey.camelot, analyzedAt: nowIso(), algorithmVersion: 'tag' };
}

function findDuplicate(folderId, candidate, ignoreFileId = null) {
  return folderFiles(folderId).find(file => file.id !== ignoreFileId && (
    (candidate.audioHash && file.audioHash === candidate.audioHash) ||
    (candidate.hash && (file.hash === candidate.hash || file.uploadSha256 === candidate.hash)) ||
    (candidate.sourceKey && file.sourceKey === candidate.sourceKey)
  ));
}

function mergePreferredMetadata(target, incoming) {
  if (!target || !incoming) return;
  const incomingArtist = String(incoming.artist || '').trim();
  if (!target.artistManual && (!target.artist || target.artist === ANONYMOUS_ARTIST) && incomingArtist && incomingArtist !== ANONYMOUS_ARTIST) target.artist = incomingArtist.slice(0, 180);
  if (!target.uploader && incoming.uploader) target.uploader = String(incoming.uploader).slice(0, 180);
  if (!target.sourceKey && incoming.sourceKey) target.sourceKey = incoming.sourceKey;
  if (!target.platform && incoming.platform) target.platform = incoming.platform;
  if (target.duration == null && incoming.duration != null) target.duration = incoming.duration;
  if ((!target.title || target.title === path.basename(target.name, path.extname(target.name))) && incoming.title) target.title = String(incoming.title).slice(0, 180);
}

async function transferStoredFile(source, destination, consume) {
  if (consume) await moveFile(source, destination);
  else await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
}

// `existing` stays in its folder. `incoming` is another stored file with the same audio.
// When only the incoming copy is analyzed, its audio (which carries the BPM/key tags) replaces the existing one.
// With consume=true the incoming file is being removed (merge), so its storage is moved instead of copied.
async function absorbDuplicate(existing, incoming, { consume }) {
  mergePreferredMetadata(existing, incoming);
  const incomingAudio = path.join(FILES_DIR, incoming.storageName);
  if (isAnalyzed(incoming) && !isAnalyzed(existing) && fs.existsSync(incomingAudio)) {
    const storageName = `${uid()}${path.extname(incoming.storageName)}`;
    await transferStoredFile(incomingAudio, path.join(FILES_DIR, storageName), consume);
    await fsp.rm(path.join(FILES_DIR, existing.storageName), { force: true }).catch(() => {});
    Object.assign(existing, {
      storageName, size: incoming.size, hash: incoming.hash, audioHash: incoming.audioHash || existing.audioHash,
      analysis: { ...incoming.analysis }, duration: incoming.duration ?? existing.duration
    });
    delete existing.analysisError;
  } else if (consume) {
    await fsp.rm(incomingAudio, { force: true }).catch(() => {});
  }
  const incomingCover = incoming.coverStorageName ? path.join(COVERS_DIR, incoming.coverStorageName) : '';
  if (incomingCover && !existing.coverStorageName && fs.existsSync(incomingCover)) {
    const coverStorageName = `${existing.id}${path.extname(incoming.coverStorageName)}`;
    await transferStoredFile(incomingCover, path.join(COVERS_DIR, coverStorageName), consume);
    existing.coverStorageName = coverStorageName;
    existing.coverSize = incoming.coverSize || 0;
    existing.coverSquare = Boolean(incoming.coverSquare);
  } else if (consume && incomingCover) {
    await fsp.rm(incomingCover, { force: true }).catch(() => {});
  }
}

async function storeCover(coverPath, fileId) {
  if (!coverPath) return null;
  const coverExt = path.extname(coverPath).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp'].includes(coverExt)) {
    await fsp.rm(coverPath, { force: true }).catch(() => {});
    return null;
  }
  const coverStat = await fsp.stat(coverPath);
  const coverStorageName = `${fileId}${coverExt === '.jpeg' ? '.jpg' : coverExt}`;
  await moveFile(coverPath, path.join(COVERS_DIR, coverStorageName));
  return { coverStorageName, coverSize: coverStat.size, coverSquare: /\.square\.jpg$/i.test(coverPath) };
}

// The picture embedded in an audio file (ID3 APIC, MP4 covr, FLAC picture), squared like other covers;
// '' when it has none.
async function embeddedCoverOf(sourcePath) {
  const raw = path.join(TMP_DIR, `${uid()}.embedded.jpg`);
  const result = await runTool(FFMPEG_BIN, ['-y', '-v', 'error', '-i', sourcePath, '-an', '-map', '0:v:0?', '-frames:v', '1', '-q:v', '2', raw], { timeoutMs: 30000 });
  const size = await fsp.stat(raw).then(item => item.size).catch(() => 0);
  if (result.code !== 0 || size < 200) {
    await fsp.rm(raw, { force: true }).catch(() => {});
    return '';
  }
  const squared = await squareCover(raw, TMP_DIR, `${uid()}`);
  await fsp.rm(raw, { force: true }).catch(() => {});
  return squared || '';
}

function checkAudioReplacement(folderId, replace, hash) {
  const file = fileById(replace.fileId);
  if (file?.folderId !== folderId) throw Object.assign(new Error('교체할 곡을 찾을 수 없습니다.'), { status: 404 });
  if ([file.hash, file.uploadSha256].includes(hash)) return { file, duplicate: true };
  if (file.hash !== replace.base) {
    throw Object.assign(new Error('서버 음원도 변경되었습니다. 기존 곡과 PC 파일을 확인하세요.'), { status: 409 });
  }
  return { file, duplicate: false };
}

async function replaceUploadedAudio(sourcePath, folderId, ext, incoming, tags) {
  const { replace, hash, audioHash } = incoming;
  let storageName;
  let cover;
  let committed = false;
  try {
    const before = checkAudioReplacement(folderId, replace, hash);
    if (before.duplicate) return before;
    if (path.extname(before.file.storageName).toLowerCase() !== ext || !audioHash) throw new Error('같은 음원 형식의 정상 파일로만 교체할 수 있습니다.');
    if (findDuplicate(folderId, incoming, before.file.id)) throw new Error('이 음원은 이미 믹셋의 다른 곡에 있습니다.');
    if (!hasStorageCapacity(incoming.size)) throw new Error('서버 저장 공간이 부족합니다.');
    const revisionId = uid();
    storageName = `${revisionId}${ext}`;
    await moveFile(sourcePath, path.join(FILES_DIR, storageName));
    const coverSize = incoming.coverPath ? await fsp.stat(incoming.coverPath).then(item => item.size, () => 0) : 0;
    if (!hasStorageCapacity(incoming.size + coverSize)) throw new Error('서버 저장 공간이 부족합니다.');
    if (coverSize) cover = await storeCover(incoming.coverPath, revisionId);
    const { file, duplicate } = checkAudioReplacement(folderId, replace, hash);
    if (duplicate) return { file, duplicate };
    if (findDuplicate(folderId, incoming, file.id)) throw new Error('이 음원은 이미 믹셋의 다른 곡에 있습니다.');
    if (!hasStorageCapacity(incoming.size + (cover?.coverSize || 0))) throw new Error('서버 저장 공간이 부족합니다.');

    const original = { ...file };
    const sameAudio = audioHash === file.audioHash;
    // Old audio remains recoverable without adding a second row to the active playlist.
    const previous = { ...original, id: revisionId, coverStorageName: '', coverSize: 0, coverSquare: false };
    const backup = { kind: 'track', id: uid(), deletedAt: nowIso(), folderId, files: [previous] };
    if (!sameAudio) cancelTrackAnalysis([file.id]);
    Object.assign(file, {
      storageName, hash, audioHash, size: incoming.size, duration: incoming.duration,
      uploadSignature: incoming.uploadSignature, uploadSha256: hash, tagsWritten: false,
      ...(cover || {})
    });
    for (const key of ['title', 'artist', 'album', 'genre']) {
      if (Object.hasOwn(tags, key) && (tags[key].trim() || key === 'album' || key === 'genre')) file[key] = tags[key].trim().slice(0, 180);
    }
    if (cover) {
      // Keep the previous cover with its version. Each stored image has a separate path.
      Object.assign(previous, { coverStorageName: original.coverStorageName, coverSize: original.coverSize, coverSquare: original.coverSquare });
      file.coverUpdatedAt = nowIso();
      delete file.coverRemoved;
    }
    if (tags.date || tags.year) file.year = /^(\d{4})/.exec(tags.date || tags.year)?.[1] || '';
    if (!sameAudio) {
      for (const key of ['analysis', 'analysisError', 'gridAnalysis', 'gridFailed', 'beatGrid']) delete file[key];
      if (incoming.analysis) file.analysis = incoming.analysis;
      if (!file.hotCuesManual) delete file.hotCues;
    }
    state.trash.push(backup);
    try { await persistState(); }
    catch (error) {
      if (fileById(file.id) === file && file.storageName === storageName) {
        for (const key of Object.keys(file)) if (!(key in original)) delete file[key];
        Object.assign(file, original);
        state.trash = state.trash.filter(item => item !== backup);
      } else committed = true;
      throw error;
    }
    committed = true;
    if (!isAnalyzed(file)) enqueueAnalysis(file.id);
    else enqueueEnergy(file.id);
    const folder = folderById(folderId);
    if (folder) queueMissingGrids(folder);
    return { file, duplicate: false };
  } finally {
    if (incoming.coverPath) await fsp.rm(incoming.coverPath, { force: true }).catch(() => {});
    if (!committed && storageName) await fsp.rm(path.join(FILES_DIR, storageName), { force: true }).catch(() => {});
    if (!committed && cover) await fsp.rm(path.join(COVERS_DIR, cover.coverStorageName), { force: true }).catch(() => {});
  }
}

async function storeAudioFile(sourcePath, folderId, desiredName, source = 'upload', metadata = {}) {
  const folder = folderById(folderId);
  if (!folder) throw new Error('대상 믹셋 폴더가 존재하지 않습니다.');
  const cleanDesiredName = cleanYtDlpName(desiredName || 'audio');
  const ext = path.extname(cleanDesiredName).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) throw new Error('지원하지 않는 음원 형식입니다.');
  const stat = await fsp.stat(sourcePath);
  if (!stat.isFile() || stat.size <= 0) throw new Error('빈 파일이거나 일반 파일이 아닙니다.');
  // An uploaded file's own cover picture (embedded art) is taken out alongside the hashes and tags.
  const [hash, audioHash, probe, embeddedCover] = await Promise.all([metadata.verifiedUploadHash || hashFile(sourcePath), audioContentHash(sourcePath), probeAudio(sourcePath),
    !metadata.coverPath ? embeddedCoverOf(sourcePath) : null]);
  if (embeddedCover) metadata = { ...metadata, coverPath: embeddedCover };
  const taggedAnalysis = analysisFromTags(probe.tags);
  // Uploaded files without tags: "Artist - Title.mp3" file names still give the artist.
  const nameSplit = !metadata.title && !probe.tags.title ? splitArtistTitle(path.basename(cleanDesiredName, ext)) : null;
  const incoming = {
    ...metadata, hash, audioHash, size: stat.size, duration: probe.duration,
    artist: metadata.artist || probe.tags.artist || (!probe.tags.title && nameSplit?.artist) || '',
    title: metadata.title || probe.tags.title || nameSplit?.title || '',
    analysis: taggedAnalysis
  };
  if (metadata.replace) return replaceUploadedAudio(sourcePath, folderId, ext, incoming, probe.tags);
  const duplicate = findDuplicate(folderId, incoming);
  if (duplicate) {
    mergePreferredMetadata(duplicate, incoming);
    if (metadata.uploadSignature && !duplicate.uploadSha256) duplicate.uploadSha256 = hash;
    if (taggedAnalysis && !isAnalyzed(duplicate)) {
      const storageName = `${uid()}${ext}`;
      await moveFile(sourcePath, path.join(FILES_DIR, storageName));
      await fsp.rm(path.join(FILES_DIR, duplicate.storageName), { force: true }).catch(() => {});
      Object.assign(duplicate, { storageName, size: stat.size, hash, audioHash: audioHash || duplicate.audioHash, analysis: taggedAnalysis });
      delete duplicate.analysisError;
    } else {
      await fsp.rm(sourcePath, { force: true }).catch(() => {});
    }
    if (metadata.coverPath && !duplicate.coverStorageName && hasStorageCapacity(await fsp.stat(metadata.coverPath).then(item => item.size).catch(() => 0))) {
      Object.assign(duplicate, await storeCover(metadata.coverPath, duplicate.id) || {});
      if (isAnalyzed(duplicate)) await writeAudioTags(duplicate);
    } else if (metadata.coverPath) {
      await fsp.rm(metadata.coverPath, { force: true }).catch(() => {});
    }
    resolveFailedTracks(folderId, incoming.sourceKey);
    await persistState();
    return { duplicate: true, file: duplicate };
  }
  const incomingCoverBytes = metadata.coverPath ? await fsp.stat(metadata.coverPath).then(item => item.size).catch(() => 0) : 0;
  if (!hasStorageCapacity(stat.size + incomingCoverBytes)) {
    throw new Error(`클라우드 저장 용량(${bytesToHuman(STORAGE_LIMIT_BYTES)})을 초과합니다. 기존 파일을 삭제하거나 STORAGE_LIMIT_GB를 조정하세요.`);
  }
  const id = uid();
  const storageName = `${id}${ext}`;
  await moveFile(sourcePath, path.join(FILES_DIR, storageName));
  const cover = await storeCover(metadata.coverPath, id);
  const title = String(incoming.title || path.basename(cleanDesiredName, ext)).slice(0, 180);
  const cues = ext === '.mp3' ? await seratoCuesOf(path.join(FILES_DIR, storageName)).catch(() => []) : [];
  const file = {
    id, folderId, storageName,
    name: uniqueName(folderId, cleanDesiredName),
    title,
    artist: String(incoming.artist || ANONYMOUS_ARTIST).trim().slice(0, 180) || ANONYMOUS_ARTIST,
    artistVersion: 3,
    uploader: String(metadata.uploader || '').trim().slice(0, 180),
    platform: metadata.platform || '',
    sourceKey: metadata.sourceKey || '',
    sourceUrl: validateSourceUrl(String(metadata.sourceUrl || ''), { allowNcs: true }).ok ? String(metadata.sourceUrl) : '',
    coverStorageName: cover?.coverStorageName || '',
    coverSize: cover?.coverSize || 0,
    coverSquare: Boolean(cover?.coverSquare),
    album: String(probe.tags.album || '').trim().slice(0, 180),
    genre: String(probe.tags.genre || '').trim().slice(0, 180),
    year: /^(\d{4})/.exec(probe.tags.date || probe.tags.year || '')?.[1] || '',
    size: stat.size,
    hash,
    // FFmpeg can rewrite the stored bytes. Keep the original upload identity separately.
    uploadSignature: metadata.uploadSignature || '',
    uploadSha256: metadata.uploadSignature ? hash : '',
    audioHash,
    duration: probe.duration,
    createdAt: nowIso(),
    source,
    // Default order: by add batch (one link or one upload), then by position in the playlist/upload.
    batchSeq: metadata.batchSeq != null && Number.isFinite(Number(metadata.batchSeq)) ? Number(metadata.batchSeq) : nextSeq(),
    playlistIndex: Number(metadata.playlistIndex) > 0 ? Number(metadata.playlistIndex) : null,
    seq: nextSeq()
  };
  if (taggedAnalysis) file.analysis = taggedAnalysis;
  if (folder.orderEnabled) {
    file.orderBaseName = file.name;
    file.orderIndex = folderFiles(folderId).length + 1;
  }
  if (cues.length) Object.assign(file, { hotCues: cues, hotCuesManual: true, hotCuesAsk: true });
  state.files.push(file);
  if (folder.orderEnabled) reindexFolder(folder);
  resolveFailedTracks(folderId, file.sourceKey);
  await persistState();
  if (!taggedAnalysis) enqueueAnalysis(file.id);
  else enqueueEnergy(file.id);
  return { duplicate: false, file };
}

// Hot cues Serato wrote into an MP3 (times as mixet plays the file: the decoder offset taken off).
async function seratoCuesOf(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const head = Buffer.alloc(10);
    await handle.read(head, 0, 10, 0);
    if (head.toString('latin1', 0, 3) !== 'ID3') return [];
    const length = Math.min(16 * 1024 * 1024, 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]));
    const tag = Buffer.alloc(length);
    await handle.read(tag, 0, length, 0);
    const cues = readSeratoCues(tag);
    if (!cues.length) return [];
    const shift = mp3DecoderOffset(filePath);
    return cleanCues(cues.map(cue => ({ ...cue, time: Math.max(0, cue.time - shift), ...(cue.end ? { end: cue.end - shift } : {}) })));
  } finally { await handle.close(); }
}
// Writes title, artist, BPM, key and the square cover into the audio file itself so that DJ software
// and music players see the same metadata. Audio packets are copied unchanged (audioHash stays the same).
const tagWrites = new Map();
function writeAudioTags(file) {
  const previous = tagWrites.get(file.id) || Promise.resolve();
  const write = previous.catch(() => {}).then(() => writeCurrentAudioTags(file));
  tagWrites.set(file.id, write);
  return write.finally(() => { if (tagWrites.get(file.id) === write) tagWrites.delete(file.id); });
}
async function writeCurrentAudioTags(file) {
  const ext = path.extname(file.storageName).toLowerCase();
  if (!TAGGABLE_EXTENSIONS.has(ext) && !['.wav', '.m4a'].includes(ext)) return false;
  const sourcePath = path.join(FILES_DIR, file.storageName);
  if (!fs.existsSync(sourcePath)) return false;
  const storageName = file.storageName;
  const temporary = path.join(TMP_DIR, `${uid()}${ext}`);
  const supportsCover = COVER_TAG_EXTENSIONS.has(ext);
  const coverPath = supportsCover && file.coverStorageName ? path.join(COVERS_DIR, file.coverStorageName) : '';
  const withCover = Boolean(coverPath && /\.(jpe?g|png)$/i.test(coverPath) && fs.existsSync(coverPath));
  const analyzed = isAnalyzed(file);
  const bpm = analyzed ? String(Math.round(Number(file.analysis.bpm))) : '';
  const key = analyzed ? (shortKeyName(file.analysis.key) || file.analysis.camelot) : '';
  const args = ['-v', 'error', '-y', '-i', sourcePath];
  if (withCover) args.push('-i', coverPath);
  args.push('-map', '0:a');
  if (withCover) args.push('-map', '1:v', '-disposition:v', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  // A removed cover is not copied over from the file either.
  else if (supportsCover && !file.coverRemoved) args.push('-map', '0:v?');
  args.push('-c', 'copy', '-map_metadata', '0',
    '-metadata', `title=${file.title || ''}`,
    '-metadata', `artist=${file.artist && file.artist !== ANONYMOUS_ARTIST ? file.artist : ''}`,
    '-metadata', `comment=${analyzed ? file.analysis.camelot : ''}`);
  // Album, genre and year as edited (left as the file has them when never edited).
  if (file.album !== undefined) args.push('-metadata', `album=${file.album}`);
  if (file.genre !== undefined) args.push('-metadata', `genre=${file.genre}`);
  if (file.year !== undefined) args.push('-metadata', `date=${file.year}`);
  if (ext === '.mp3') args.push('-id3v2_version', '3');
  if (ext === '.m4a') args.push('-f', 'mp4');
  if (analyzed && ext === '.mp3') args.push('-metadata', `TBPM=${bpm}`, '-metadata', `TKEY=${key}`);
  else if (analyzed) args.push('-metadata', `BPM=${bpm}`, '-metadata', `INITIALKEY=${key}`);
  args.push(temporary);
  const result = await runTool(FFMPEG_BIN, args, { timeoutMs: 180000 });
  if (result.code !== 0 || !fs.existsSync(temporary)) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    return false;
  }
  try {
    const size = (await fsp.stat(temporary)).size;
    const hash = await hashFile(temporary);
    const current = fileById(file.id);
    if (!current || current.storageName !== storageName) return false;
    fs.renameSync(temporary, sourcePath);
    Object.assign(current, { size, hash, tagsWritten: true });
    return true;
  } catch {
    return false;
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
  }
}

/* Energy of tracks that have BPM and key but no current energy (analysed before 4.32, from their tags, or
   measured on the pre-4.33 scale): measured one at a time in the background. Until then an old value is
   shown converted to the 4.33 scale. */
function energyCurrent(file) {
  return file.analysis?.energyVersion === ENERGY_VERSION && Number(file.analysis.energy) >= 1;
}
function fileEnergy(file) {
  const energy = Number(file.analysis?.energy);
  if (!(energy >= 1)) return null;
  return energyCurrent(file) ? energy : energyFromScore((energy - 1) / 9);
}
const energyQueue = [];
let energyRunning = false;
function enqueueEnergy(fileId) {
  if (!energyQueue.includes(fileId)) energyQueue.push(fileId);
  void runEnergyQueue();
}
async function runEnergyQueue() {
  if (energyRunning) return;
  energyRunning = true;
  try {
    while (energyQueue.length) {
      const file = fileById(energyQueue.shift());
      if (!file || !isAnalyzed(file) || energyCurrent(file) || file.analysis.energyFailed) continue;
      const filePath = path.join(FILES_DIR, file.storageName);
      if (!fs.existsSync(filePath)) continue;
      try {
        const result = await runInWorker('energy', filePath, { ffmpegPath: FFMPEG_BIN, duration: Number(file.duration) || 0, bpm: Number(file.analysis.bpm) || 0 }, { priority: -URGENT / 8, key: `energy:${file.id}`, fileId: file.id });
        const current = fileById(file.id);
        if (current?.analysis && result?.energy) { current.analysis = { ...current.analysis, energy: result.energy, energyScore: result.score ?? null, energyVersion: ENERGY_VERSION }; schedulePersist(); }
      } catch (error) {
        if (error.cancelled) continue;
        const current = fileById(file.id);
        if (current?.analysis) { current.analysis = { ...current.analysis, energyFailed: true }; schedulePersist(); }
      }
    }
  } finally { energyRunning = false; }
}
function enqueueAnalysis(fileId) {
  if (!analysisQueue.includes(fileId)) analysisQueue.push(fileId);
  runAnalysisQueue();
}

/* ---------- Analysis worker pool ----------
   Every analysis (BPM/key, waveform, beat grid) runs in its own worker thread, ANALYSIS_WORKERS at a time.
   Waiting jobs start in priority order: something the user is looking at first, then mixsets in mix mode,
   then small mixsets before big ones. A new job also waits while the server is short of memory. */
const URGENT = 1e9;
const workerWaiters = [];
let workersBusy = 0;
let workerRetry = null;
const MIN_FREE_MEMORY = 700 * 1024 * 1024;
function pumpWorkers() {
  while (workerWaiters.length) {
    let best = 0;
    for (let i = 1; i < workerWaiters.length; i += 1) if (workerWaiters[i].priority > workerWaiters[best].priority) best = i;
    // Background work fills ANALYSIS_WORKERS slots; one more is only for urgent work.
    const urgent = workerWaiters[best].priority >= URGENT / 4;
    if (workersBusy >= ANALYSIS_WORKERS + (urgent ? 1 : 0)) return;
    if (workersBusy > 0 && os.freemem() < MIN_FREE_MEMORY) {
      if (!workerRetry) workerRetry = setTimeout(() => { workerRetry = null; pumpWorkers(); }, 2000);
      return;
    }
    const [waiter] = workerWaiters.splice(best, 1);
    workersBusy += 1;
    waiter.start();
  }
}
const workerJobs = new Set();
function cancelledError() {
  const error = new Error('분석이 취소되었습니다.');
  error.cancelled = true;
  return error;
}
function runInWorker(task, filePath, options, { priority = URGENT, key = '', fileId = '', onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const start = () => {
      // Each analysis runs in its own process (a crash in native code ends only that analysis, not the
      // server), at a lower CPU priority, with a memory ceiling and a time limit.
      const worker = fork(fileURLToPath(new URL('./analysis-worker.js', import.meta.url)), [], { execArgv: ['--max-old-space-size=768'], serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      try { if (worker.pid) os.setPriority(worker.pid, 5); } catch { /* not permitted: normal priority */ }
      worker.send({ task, filePath, options });
      let settled = false;
      const timer = setTimeout(() => finish(new Error('분석 시간이 너무 오래 걸려 중단했습니다.')), options?.structure ? AI_ANALYSIS_TIMEOUT_MS : ANALYSIS_TIMEOUT_MS);
      const job = { task, fileId, cancel: () => finish(cancelledError()) };
      workerJobs.add(job);
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        workerJobs.delete(job);
        workersBusy -= 1;
        pumpWorkers();
        if (worker.exitCode === null) worker.kill('SIGKILL');
        if (error) reject(error); else resolve(result);
      };
      worker.on('message', message => {
        if (message.progress != null) onProgress?.(message.progress);
        else if (message.error) finish(new Error(message.error));
        else finish(null, message.result);
      });
      worker.on('error', error => finish(error));
      worker.on('exit', (code, signal) => finish(new Error(`분석 작업이 중단되었습니다 (${signal || code}).`)));
    };
    workerWaiters.push({ priority, key, task, fileId, start, cancel: () => reject(cancelledError()) });
    pumpWorkers();
  });
}
// Turning track analysis/edit off stops that mixset's waveform and grid analyses, queued or running
// (the worker is terminated mid-analysis). BPM/key analysis carries on: the list needs it anyway.
function cancelTrackAnalysis(fileIds) {
  const ids = new Set(fileIds);
  for (let i = trackAnalysisQueue.length - 1; i >= 0; i -= 1) {
    if (ids.has(trackAnalysisQueue[i].fileId)) trackAnalysisQueue.splice(i, 1);
  }
  for (let i = workerWaiters.length - 1; i >= 0; i -= 1) {
    const waiter = workerWaiters[i];
    if (waiter.task !== 'audio' && ids.has(waiter.fileId)) {
      workerWaiters.splice(i, 1);
      waiter.cancel();
    }
  }
  for (const job of [...workerJobs]) if (job.task !== 'audio' && ids.has(job.fileId)) job.cancel();
  for (const id of ids) analysisProgress.delete(id);
}
// A job already waiting for a worker moves up when the user asks for the same thing.
function bumpWorker(key, priority) {
  for (const waiter of workerWaiters) if (waiter.key === key && waiter.priority < priority) waiter.priority = priority;
}
// Small mixsets first; mixsets in mix mode count as 8 times smaller. Within a mixset, the list order.
let folderSizeCache = { at: 0, sizes: new Map() };
function analysisPriority(file) {
  if (!file) return -URGENT;
  if (Date.now() - folderSizeCache.at > 2000) {
    const sizes = new Map();
    for (const item of state.files) sizes.set(item.folderId, (sizes.get(item.folderId) || 0) + 1);
    folderSizeCache = { at: Date.now(), sizes };
  }
  const folder = folderById(file.folderId);
  const size = folderSizeCache.sizes.get(file.folderId) || 1;
  const weight = folder?.mix?.enabled ? 8 : folder?.hotcue?.enabled ? 2 : 1;
  return -size / weight - (Number(file.orderIndex || file.playlistIndex) || 0) * 0.001;
}

/* What each track's analysis is doing right now, for the mixset list (dimmed rows with a percentage):
   BPM and key, the waveform, then the beat grid and phrases. */
const analysisProgress = new Map();
function reportProgress(fileId, label) {
  let last = -1;
  analysisProgress.set(fileId, { label, percent: 0 });
  return fraction => {
    const percent = Math.max(0, Math.min(99, Math.round(fraction * 100)));
    if (percent === last) return;
    last = percent;
    analysisProgress.set(fileId, { label, percent });
  };
}
function analysisWork(file) {
  const live = analysisProgress.get(file.id);
  if (live) return live;
  if (!isAnalyzed(file) && !file.analysisError) return { label: 'BPM·키 대기', percent: 0 };
  if (trackAnalysisQueue.some(item => item.fileId === file.id && !item.background)) return { label: '곡 분석 대기', percent: 0 };
  return null;
}
const analysisRunningIds = new Set();
function filesById() { return new Map(state.files.map(file => [file.id, file])); }
function runAnalysisQueue() {
  const byId = analysisQueue.length ? filesById() : null;
  while (analysisQueue.length && analysisRunningIds.size < ANALYSIS_WORKERS) {
    let best = 0;
    let bestPriority = -Infinity;
    analysisQueue.forEach((id, index) => {
      const priority = analysisPriority(byId.get(id));
      if (priority > bestPriority) { best = index; bestPriority = priority; }
    });
    const [id] = analysisQueue.splice(best, 1);
    if (analysisRunningIds.has(id)) continue;
    analysisRunningIds.add(id);
    void analyzeOne(id, bestPriority).finally(() => {
      analysisRunningIds.delete(id);
      runAnalysisQueue();
      runTrackAnalysisQueue();
    });
  }
}
async function analyzeOne(id, priority) {
  const file = fileById(id);
  if (!file || (isAnalyzed(file) && !needsReanalysis(file))) return;
  const storageName = file.storageName;
  try {
    const filePath = path.join(FILES_DIR, storageName);
    if (!fs.existsSync(filePath)) throw new Error('저장된 파일을 찾을 수 없습니다.');
    let analysis;
    try {
      analysis = await runInWorker('audio', filePath, { ffmpegPath: FFMPEG_BIN, duration: Number(file.duration) || 0 }, { priority, key: `audio:${id}`, fileId: id, onProgress: reportProgress(id, 'BPM·키 분석') });
    } finally { analysisProgress.delete(id); }
    if (!analysis.bpm || !analysis.camelot) throw new Error('BPM과 키를 추정하지 못했습니다.');
    // The file may have been deleted or replaced by a merge while it was being analyzed.
    const current = fileById(id);
    if (!current || current.storageName !== storageName) return;
    // A BPM set by hand while this ran is kept.
    current.analysis = current.analysis?.bpmManual ? { ...analysis, bpm: current.analysis.bpm, bpmManual: true, autoBpm: analysis.bpm } : analysis;
    delete current.analysisError;
    await writeAudioTags(current).catch(error => console.error('태그 저장 실패:', error));
  } catch (error) {
    const current = fileById(id);
    if (current?.storageName !== storageName) return;
    if (current && isAnalyzed(current)) {
      // Re-analysis failed: keep the previous result and do not retry it on every start.
      current.analysis.algorithmVersion = ANALYSIS_VERSION;
    } else if (current) {
      current.analysisError = String(error.message || '분석 실패').slice(0, 180);
      if (current.source === 'link') await writeAudioTags(current).catch(() => {});
    }
  } finally {
    const current = fileById(id);
    if (current && current.storageName !== storageName && !isAnalyzed(current) && !analysisQueue.includes(id)) analysisQueue.push(id);
  }
  schedulePersist();
}

// Fills in data that files stored by older versions do not have yet. Runs once in the background after start.
async function backfillLibrary() {
  for (const file of [...state.files]) {
    if (!fileById(file.id)) continue;
    const filePath = path.join(FILES_DIR, file.storageName);
    if (!fs.existsSync(filePath)) continue;
    let changed = false;
    if (!file.audioHash) { file.audioHash = await audioContentHash(filePath); changed = true; }
    if (file.duration == null) { file.duration = (await probeAudio(filePath)).duration; changed = true; }
    if (file.coverStorageName && !file.coverSquare) {
      const coverPath = path.join(COVERS_DIR, file.coverStorageName);
      if (fs.existsSync(coverPath)) {
        const squared = await squareCover(coverPath, TMP_DIR, `${file.id}-${uid()}`);
        if (squared) {
          const coverStorageName = `${file.id}.jpg`;
          await moveFile(squared, path.join(COVERS_DIR, coverStorageName));
          if (coverStorageName !== file.coverStorageName) await fsp.rm(coverPath, { force: true }).catch(() => {});
          file.coverStorageName = coverStorageName;
          file.coverSize = (await fsp.stat(path.join(COVERS_DIR, coverStorageName))).size;
        }
      }
      file.coverSquare = true;
      changed = true;
    }
    if (isAnalyzed(file) && !file.tagsWritten && TAGGABLE_EXTENSIONS.has(path.extname(file.storageName).toLowerCase())) {
      await writeAudioTags(file).catch(() => {});
      file.tagsWritten = true;
      changed = true;
    }
    if (changed) schedulePersist();
  }
  for (const file of state.files) if (!isAnalyzed(file) && !file.analysisError) enqueueAnalysis(file.id);
  for (const file of state.files) if (needsReanalysis(file)) enqueueAnalysis(file.id);
  for (const file of state.files) if (isAnalyzed(file) && !needsReanalysis(file) && !energyCurrent(file) && !file.analysis.energyFailed) enqueueEnergy(file.id);
  // Grids (and phrases) from an older model are analysed again in the background, so every track's grid,
  // tempo changes and phrases come from the current model (grids and phrases edited by hand stay).
  for (const file of state.files) {
    const grid = file.gridAnalysis;
    if (grid && !grid.manual && grid.version !== GRID_MODEL_VERSION && file.gridFailed !== GRID_MODEL_VERSION) enqueueTrackAnalysis(file.id, false, Array.isArray(grid.phrases), true);
  }
}

async function extractZipAudio(zipPath, folderId, order = {}) {
  const zipFile = await new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (error, opened) => error ? reject(error) : resolve(opened));
  });
  let scanned = 0;
  let uncompressedBytes = 0;
  let added = 0;
  let duplicates = 0;
  let skipped = 0;
  let settled = false;

  return new Promise((resolve, reject) => {
    const abort = (error) => {
      if (settled) return;
      settled = true;
      try { zipFile.close(); } catch { /* ignore */ }
      reject(error);
    };
    zipFile.on('error', abort);
    zipFile.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ added, duplicates, skipped });
    });
    zipFile.on('entry', entry => {
      (async () => {
        scanned += 1;
        if (scanned > ZIP_MAX_ENTRIES) throw new Error(`ZIP 안의 파일이 ${ZIP_MAX_ENTRIES}개를 초과합니다.`);
        uncompressedBytes += Number(entry.uncompressedSize || 0);
        if (uncompressedBytes > ZIP_MAX_UNCOMPRESSED_BYTES) throw new Error(`ZIP 압축 해제 예상 용량이 ${bytesToHuman(ZIP_MAX_UNCOMPRESSED_BYTES)}를 초과합니다.`);

        const normalized = String(entry.fileName || '').replace(/\\/g, '/');
        const segments = normalized.split('/');
        if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || segments.includes('..') || segments.includes('.')) {
          skipped += 1;
          zipFile.readEntry();
          return;
        }
        if (normalized.endsWith('/')) {
          zipFile.readEntry();
          return;
        }
        const mode = (entry.externalFileAttributes >>> 16) & 0xF000;
        if (mode && mode !== 0x8000) {
          skipped += 1;
          zipFile.readEntry();
          return;
        }
        const leafName = path.posix.basename(normalized);
        // Audio files are taken from any folder depth; macOS metadata copies (__MACOSX, ._name) are not audio.
        if (!isAudioName(leafName) || segments.includes('__MACOSX') || leafName.startsWith('._')) {
          skipped += 1;
          zipFile.readEntry();
          return;
        }
        if (!Number.isFinite(entry.uncompressedSize) || entry.uncompressedSize <= 0 || entry.uncompressedSize > ZIP_MAX_UNCOMPRESSED_BYTES) {
          skipped += 1;
          zipFile.readEntry();
          return;
        }
        const tempPath = path.join(UPLOAD_TMP_DIR, `${uid()}${path.extname(leafName).toLowerCase()}`);
        const stream = await new Promise((resolveStream, rejectStream) => zipFile.openReadStream(entry, (error, readStream) => error ? rejectStream(error) : resolveStream(readStream)));
        try {
          await pipeline(stream, fs.createWriteStream(tempPath, { flags: 'wx' }));
          const result = await storeAudioFile(tempPath, folderId, leafName, 'zip', { batchSeq: order.batchSeq, playlistIndex: order.next?.() });
          if (result.duplicate) duplicates += 1;
          else added += 1;
        } catch (error) {
          await fsp.rm(tempPath, { force: true }).catch(() => {});
          throw error;
        }
        zipFile.readEntry();
      })().catch(abort);
    });
    zipFile.readEntry();
  });
}

function taskAppendLog(task, line) {
  const trimmed = String(line).trim();
  if (!trimmed) return;
  task.logTail = `${task.logTail || ''}${trimmed}\n`.slice(-5000);
  task.updatedAt = nowIso();
  const percent = trimmed.match(/__PROGRESS__\s+([0-9]+(?:\.[0-9]+)?)%/);
  const itemProgress = trimmed.match(/Downloading item (\d+) of (\d+)/i);
  const announced = trimmed.match(/Downloading (\d+) (?:items|videos|tracks)/i);
  if (itemProgress) task.totalItems = Number(itemProgress[2]);
  else if (announced && !task.totalItems) task.totalItems = Number(announced[1]);
  // A track counts as finished once yt-dlp has converted it (or skipped it with an error).
  const itemError = trimmed.match(/^ERROR: \[[^\]]+\] ([^:\s]+): (.+)$/);
  if (itemError) {
    task.itemErrors = { ...(task.itemErrors || {}), [itemError[1]]: friendlyDownloadError(itemError[2]) };
  }
  if (/^\[ExtractAudio\] (Destination|Not converting)/.test(trimmed)) task.doneItems = (task.doneItems || 0) + 1;
  else if (/^ERROR:/.test(trimmed) && task.totalItems > 1) task.failedItemsSoFar = (task.failedItemsSoFar || 0) + 1;
  else if (percent) task.currentPercent = Math.min(100, Math.max(0, Number(percent[1])));
  const total = Number(task.totalItems) || 0;
  const done = Number(task.doneItems) || 0;
  if (total > 1) {
    const processed = Math.min(total, done + (Number(task.failedItemsSoFar) || 0));
    task.progress = Math.min(99, (processed / total) * 100);
    task.message = `${done}/${total}곡 다운로드 완료`;
  } else if (done) {
    task.progress = 99;
    task.message = '저장하는 중';
  } else if (task.currentPercent != null) {
    task.progress = Math.min(95, task.currentPercent);
    task.message = `다운로드 중 · ${Math.floor(task.currentPercent)}%`;
  }
  task.onProgress?.();
  schedulePersist();
}
function attachTaskReader(stream, task) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/[\r\n]+/);
    buffer = lines.pop() || '';
    for (const line of lines) taskAppendLog(task, line);
  });
  stream.on('end', () => { if (buffer) taskAppendLog(task, buffer); });
}

// The cookie file belongs to the user's own YouTube account. Each yt-dlp run gets a private copy
// because yt-dlp writes cookies back to the file it was given.
async function cookieArgs(directory) {
  if (!fs.existsSync(COOKIES_PATH)) return [];
  const copy = path.join(directory, `cookies-${uid()}.txt`);
  await fsp.copyFile(COOKIES_PATH, copy);
  await fsp.chmod(copy, 0o600).catch(() => {});
  return ['--cookies', copy];
}

// Alternate YouTube player clients for the second attempt; yt-dlp ignores names it does not know.
const FALLBACK_PLAYER_CLIENTS = 'youtube:player_client=default,tv,web_safari,mweb';

async function runYtDlp(task, workDir, { fallback = false } = {}) {
  const args = [
    '--newline', '--ignore-errors', '--no-warnings',
    '--retries', '10', '--fragment-retries', '10', '--extractor-retries', '3',
    // Tracks already saved in the first attempt are skipped by the second one.
    '--download-archive', path.join(workDir, 'archive.txt'),
    ...(await cookieArgs(workDir)),
    ...(fallback ? ['--extractor-args', FALLBACK_PLAYER_CLIENTS] : []),
    '--progress-template', 'download:__PROGRESS__ %(progress._percent_str)s',
    '--progress-template', 'postprocess:__POSTPROCESS__ %(progress._percent_str)s',
    '--output', '%(title).180B [%(id)s].%(ext)s',
    '--trim-filenames', '200',
    '--write-info-json', '--write-thumbnail', '--convert-thumbnails', 'jpg',
    '--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0',
    // Tags and the square cover are written by mixet itself (writeAudioTags), so yt-dlp does not embed
    // its own metadata, which would put the channel name into the artist tag.
    '--js-runtimes', 'node'
  ];
  if (task.mode === 'single') args.push('--no-playlist');
  if (task.mode === 'playlist') args.push('--yes-playlist');
  args.push(task.sourceUrl);

  const child = spawn(YTDLP_BIN, args, { cwd: workDir, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  activeProcesses.set(task.id, child);
  attachTaskReader(child.stdout, task);
  attachTaskReader(child.stderr, task);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', exitCode => resolve(exitCode ?? 1));
  }).finally(() => activeProcesses.delete(task.id));
  return code;
}

// Turns a yt-dlp error into a short Korean reason with what the user can do about it.
function friendlyDownloadError(message) {
  const text = String(message || '');
  const hasCookies = fs.existsSync(COOKIES_PATH);
  const needCookies = hasCookies
    ? '등록된 쿠키로도 접근하지 못했습니다. 쿠키를 다시 내보내 등록하세요(성인 인증된 계정 필요).'
    : '설정에서 YouTube 쿠키를 등록하면 받을 수 있습니다.';
  if (/confirm your age|age[- ]restricted|inappropriate for some users/i.test(text)) return `연령 제한 곡입니다. ${needCookies}`;
  if (/not a bot|Sign in to confirm/i.test(text)) return `YouTube가 로그인 확인을 요구합니다. ${needCookies}`;
  if (/Music Premium|members[- ]only|Join this channel|requires payment|purchase/i.test(text)) return '유료(프리미엄·멤버십·구매) 전용 곡이라 받을 수 없습니다. 파일로 대체하세요.';
  if (/Private video|This video is private/i.test(text)) return '비공개 영상입니다. 공개 또는 일부 공개로 바꾼 뒤 다시 받으세요.';
  if (/not (made )?available in your country|blocked it in your country|geo.?restrict/i.test(text)) return '서버 지역에서 막힌 곡입니다. 파일로 대체하세요.';
  if (/copyright/i.test(text)) return '저작권 신고로 차단된 영상입니다. 파일로 대체하세요.';
  if (/unavailable|has been removed|account .*terminated|does not exist|404/i.test(text)) return '삭제되었거나 볼 수 없는 영상입니다. 다른 링크로 수정하세요.';
  if (/HTTP Error 429|Too Many Requests/i.test(text)) return '요청이 너무 많아 잠시 막혔습니다. 나중에 다시 받으세요.';
  if (/HTTP Error 403|Forbidden/i.test(text)) return `접근이 거부되었습니다(403). 서버의 yt-dlp를 최신으로 업데이트하세요. ${hasCookies ? '' : '쿠키 등록도 도움이 됩니다.'}`.trim();
  if (/Unsupported URL/i.test(text)) return '지원하지 않는 링크입니다.';
  if (/ffmpeg|ffprobe/i.test(text) && /not found|not installed/i.test(text)) return 'FFmpeg를 찾지 못했습니다. 서버에서 ffmpeg -version을 확인하세요.';
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || '다운로드하지 못했습니다.';
}
function conciseDownloadError(task, code) {
  const log = String(task.logTail || '');
  if (log.includes('ENOENT')) return 'yt-dlp를 찾지 못했습니다. 서버 설치와 YTDLP_PATH를 확인하세요.';
  const lastError = log.trim().split('\n').reverse().find(line => /^ERROR:/.test(line));
  if (lastError) return friendlyDownloadError(lastError.replace(/^ERROR: (\[[^\]]+\] [^:\s]+: )?/, ''));
  return `다운로드하지 못했습니다 (종료 코드 ${code}). 링크와 서버의 yt-dlp 버전을 확인하세요.`;
}

function normalizeMetadataEntry(entry, task, index, isPlaylist) {
  const sourceId = entry?.id == null ? '' : String(entry.id);
  const candidates = [entry?.webpage_url, entry?.permalink_url, entry?.original_url, entry?.url]
    .filter(value => typeof value === 'string' && value.startsWith('https://'));
  let sourceUrl = candidates.find(value => validateSourceUrl(value).ok && (!isPlaylist || value !== task.sourceUrl)) || '';
  const taskHost = (() => { try { return new URL(task.sourceUrl).hostname.toLowerCase(); } catch { return ''; } })();
  if (!sourceUrl && sourceId && /(^|\.)youtu(?:be\.com|\.be)$/.test(taskHost)) {
    sourceUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(sourceId)}`;
  }
  if (!sourceUrl && !isPlaylist) sourceUrl = task.sourceUrl;

  const thumbnailCandidates = [
    ...(entry?.thumbnail ? [{ url: entry.thumbnail }] : []),
    ...(Array.isArray(entry?.thumbnails) ? entry.thumbnails : [])
  ].filter(item => item?.url && safeThumbnailUrl(item.url));
  thumbnailCandidates.sort((a, b) =>
    ((Number(b.width) || 0) * (Number(b.height) || 0)) - ((Number(a.width) || 0) * (Number(a.height) || 0))
  );
  const thumbnail = thumbnailCandidates[0]?.url || '';
  const title = String(entry?.track || entry?.title || entry?.fulltitle || '제목 정보를 확인할 수 없는 음원').slice(0, 240);
  const artist = trackArtist(entry);
  const uploader = trackUploader(entry);
  const duration = entry?.duration == null ? NaN : Number(entry.duration);
  const playlistIndex = Number(entry?.playlist_index ?? (isPlaylist ? index + 1 : NaN));
  return {
    id: uid(),
    sourceId,
    metadataVersion: 2,
    title,
    artist,
    uploader,
    album: String(entry?.album || entry?.release_title || '').trim().slice(0, 180),
    duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
    thumbnail: safeThumbnailUrl(thumbnail),
    platform: platformFromInfo(entry, sourceUrl || task.sourceUrl),
    playlistIndex: Number.isFinite(playlistIndex) && playlistIndex > 0 ? playlistIndex : null,
    sourceUrl: String(sourceUrl).slice(0, 3000)
  };
}

function parseYtDlpJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* try line-delimited JSON below */ }
  for (const line of text.split(/\r?\n/).reverse()) {
    try { return JSON.parse(line); } catch { /* continue */ }
  }
  return null;
}

async function runMetadataProbe(task, { flat = false, timeoutMs = 60000 } = {}) {
  const cookies = await cookieArgs(TMP_DIR);
  const args = ['--dump-single-json', '--skip-download', '--no-warnings', '--ignore-errors', '--js-runtimes', 'node', ...cookies];
  if (task.mode === 'single') args.push('--no-playlist');
  else if (flat) args.push('--flat-playlist');
  args.push(task.sourceUrl);

  return new Promise(resolve => {
    let stdout = '';
    let settled = false;
    let timer;
    let child;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (cookies.length) fsp.rm(cookies[1], { force: true }).catch(() => {});
      resolve(value);
    };
    try {
      child = spawn(YTDLP_BIN, args, { cwd: ROOT, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return finish([]);
    }
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish([]);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 32 * 1024 * 1024) {
        child.kill('SIGTERM');
        finish([]);
      }
    });
    child.once('error', () => finish([]));
    child.once('close', () => {
      try {
        const parsed = parseYtDlpJson(stdout);
        if (!parsed || typeof parsed !== 'object') return finish([]);
        const isPlaylist = Array.isArray(parsed.entries) || isPlaylistTask(task);
        const entries = isPlaylist ? parsed.entries : [parsed];
        const items = entries
          .filter(entry => entry && typeof entry === 'object')
          .slice(0, 1500)
          .map((entry, index) => normalizeMetadataEntry(entry, task, index, isPlaylist));
        finish(items);
      } catch {
        finish([]);
      }
    });
  });
}

async function probeTaskMetadata(task) {
  // First request complete per-track metadata. --flat-playlist is intentionally not used
  // here because it can omit the artist, uploader, duration and cover fields needed by the UI.
  const completeItems = await runMetadataProbe(task, { flat: false, timeoutMs: 75000 });
  const needsFallback = !completeItems.length || completeItems.some(item =>
    !item.title || item.title.includes('정보를 확인할 수 없는') || (!item.artist && !item.uploader) || !item.thumbnail
  );
  if (!needsFallback) return completeItems;

  // If a full extraction was partial, merge a faster flat listing so that titles/IDs
  // and playlist positions are still shown for entries the full extractor could not resolve.
  const flatItems = await runMetadataProbe(task, { flat: true, timeoutMs: 25000 });
  if (!completeItems.length) return flatItems;
  if (!flatItems.length) return completeItems;

  const detailedById = new Map(completeItems.filter(item => item.sourceId).map(item => [item.sourceId, item]));
  const merged = flatItems.map(flatItem => {
    const detailed = detailedById.get(flatItem.sourceId);
    if (!detailed) return flatItem;
    return {
      ...flatItem,
      ...detailed,
      title: detailed.title && !detailed.title.includes('정보를 확인할 수 없는') ? detailed.title : flatItem.title,
      artist: detailed.artist || flatItem.artist,
      uploader: detailed.uploader || flatItem.uploader,
      album: detailed.album || flatItem.album,
      duration: detailed.duration ?? flatItem.duration,
      thumbnail: detailed.thumbnail || flatItem.thumbnail,
      platform: detailed.platform || flatItem.platform,
      playlistIndex: detailed.playlistIndex ?? flatItem.playlistIndex,
      sourceUrl: detailed.sourceUrl || flatItem.sourceUrl
    };
  });
  const flatIds = new Set(flatItems.map(item => item.sourceId).filter(Boolean));
  for (const detailed of completeItems) {
    if (!detailed.sourceId || !flatIds.has(detailed.sourceId)) merged.push(detailed);
  }
  return merged;
}

// Which tracks of a task did not end up saved. Uses the metadata probe when it worked, otherwise
// the per-track ERROR lines of yt-dlp, otherwise one entry for the whole link.
function failedItemsFromMetadata(task, metadataItems, outputs) {
  const outputIds = new Set(outputs.map(filePath => (path.basename(filePath).match(/\[([^\]]+)\]\.mp3$/i) || [])[1]).filter(Boolean));
  if (metadataItems.length) {
    const missing = metadataItems.filter(item => !item.sourceId || !outputIds.has(item.sourceId));
    if (missing.length || outputs.length) return missing;
  }
  const errorIds = Object.keys(task.itemErrors || {}).filter(id => !outputIds.has(id));
  if (errorIds.length) {
    const youtube = /youtu\.?be/i.test(task.sourceUrl);
    return errorIds.map(id => ({ sourceId: id, title: '', sourceUrl: youtube ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : (isPlaylistTask(task) ? '' : task.sourceUrl) }));
  }
  return outputs.length ? [] : [fallbackFailedItem(task)];
}

async function squareCover(sourcePath, workDir, stem) {
  const outputPath = path.join(workDir, `${stem}.square.jpg`);
  const detect = await runTool(FFMPEG_BIN, ['-hide_banner', '-i', sourcePath, '-vf', 'cropdetect=limit=0.1:round=2:skip=0', '-f', 'null', '-'], { timeoutMs: 30000 });
  const size = detect.stderr.match(/, (\d{2,5})x(\d{2,5})/);
  const crop = [...detect.stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].pop();
  let preCrop = '';
  if (size && crop) {
    const [iw, ih] = [Number(size[1]), Number(size[2])];
    const [cw, chh, cx, cy] = crop.slice(1).map(Number);
    // Only trim real letterbox/pillarbox bars: one side intact and most of the picture kept.
    const barsOnly = cw >= iw * 0.95 || chh >= ih * 0.95;
    if (barsOnly && cw * chh >= iw * ih * 0.35 && (cw < iw || chh < ih)) preCrop = `crop=${cw}:${chh}:${cx}:${cy},`;
  }
  const result = await runTool(FFMPEG_BIN, ['-y', '-v', 'error', '-i', sourcePath, '-vf', `${preCrop}crop='min(iw,ih)':'min(iw,ih)',scale=640:640`, '-frames:v', '1', '-q:v', '3', outputPath], { timeoutMs: 30000 });
  return result.code === 0 && fs.existsSync(outputPath) ? outputPath : '';
}

async function readDownloadedMetadata(workDir, outputPath) {
  const stem = path.basename(outputPath, path.extname(outputPath));
  let info = {};
  try {
    info = JSON.parse(await fsp.readFile(path.join(workDir, `${stem}.info.json`), 'utf8'));
  } catch { /* metadata sidecar may be absent for a partially failed download */ }
  let coverPath = '';
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
    const candidate = path.join(workDir, `${stem}${ext}`);
    if (fs.existsSync(candidate)) { coverPath = candidate; break; }
  }
  const hasInfo = Boolean(Object.keys(info).length);
  const resolved = hasInfo ? resolveArtistTitle(info) : { artist: ANONYMOUS_ARTIST, title: '' };
  const title = String(resolved.title || cleanYtDlpName(path.basename(outputPath, path.extname(outputPath)))).slice(0, 180);
  const squareCoverPath = coverPath ? await squareCover(coverPath, workDir, stem) : '';
  if (squareCoverPath && coverPath) await fsp.rm(coverPath, { force: true }).catch(() => {});
  return {
    title, artist: resolved.artist, uploader: trackUploader(info), hasInfo,
    playlistIndex: Number(info.playlist_index) > 0 ? Number(info.playlist_index) : null,
    platform: hasInfo ? platformFromInfo(info, info.webpage_url || '') : '',
    sourceKey: sourceKeyFromInfo(info),
    sourceUrl: info.webpage_url || '',
    coverPath: squareCoverPath || coverPath
  };
}

/* ---------- Link downloads ----------
   A link is split into one job per track: a playlist is listed first (flat, fast), then every track is
   downloaded on its own. Jobs start in order — link after link, and inside a playlist track after
   track — with up to MAX_ACTIVE_DOWNLOADS at once. Where a track lands in the mixset comes from its
   link (batchSeq) and its playlist position, so tracks finishing out of order still show in order.
   Finished tracks are recorded on the task, so a restart continues where it stopped. */
function folderTrackKeys(folderId) {
  const files = folderFiles(folderId);
  return { keys: new Set(files.map(file => file.sourceKey).filter(Boolean)), urls: new Set(files.map(file => file.sourceUrl).filter(Boolean)) };
}
async function expandTask(task) {
  Object.assign(task, { status: 'downloading', progress: 0, message: '곡 목록을 확인하는 중', updatedAt: nowIso() });
  let items = [];
  const ncs = ncsSource(task.sourceUrl);
  // SoundCloud share links (on.soundcloud.com/...) do not show whether they point to a set or to one
  // track, so they are always listed first. Treating a set behind such a link as one track used to
  // download it in a single yt-dlp run, which stopped for good at the first broken track.
  const shareLink = /^(on|go)\.soundcloud\.com$/i.test((() => { try { return new URL(task.sourceUrl).hostname; } catch { return ''; } })());
  if (ncs || isPlaylistTask(task) || shareLink) {
    // Long playlists take a while to list (SoundCloud pages through its API), hence the long timeout.
    let listed;
    try {
      listed = ncs
        ? await runNcsRequest(task.id, signal => listNcsTracks(ncs, { signal, single: task.mode === 'single' }))
        : await runMetadataProbe({ ...task, mode: task.mode === 'playlist' ? 'playlist' : 'auto' }, { flat: true, timeoutMs: 600000 });
    } catch (error) {
      if (activeTask(task)) {
        upsertFailedTrack(task, fallbackFailedItem(task), error.message);
        task.items = [];
      }
      return;
    }
    if (!activeTask(task)) return;
    // One entry is a single track: it keeps the plain single-link handling below.
    const entries = ncs || listed.length > 1 || isPlaylistTask(task) ? listed : [];
    const known = folderTrackKeys(task.folderId);
    items = entries.map((entry, index) => ({
      key: String(index + 1), url: entry.sourceUrl, mode: 'single', sourceId: entry.sourceId,
      title: entry.title.includes('정보를 확인할 수 없는') ? '' : entry.title, artist: entry.artist || '',
      thumbnail: entry.thumbnail || '', duration: entry.duration, platform: entry.platform,
      playlistIndex: ncs ? entry.playlistIndex ?? task.playlistIndex ?? null : entry.playlistIndex ?? index + 1,
      status: entry.sourceUrl ? 'pending' : 'failed'
    }));
    // Tracks already in the mixset (for example when the same playlist is added again to fetch what
    // was missing) are not downloaded again.
    for (const item of items) {
      const key = item.sourceId && item.platform ? `${item.platform.toLowerCase()}:${item.sourceId}` : '';
      if (item.status === 'pending' && ((key && known.keys.has(key)) || known.urls.has(item.url))) {
        item.status = 'done';
        item.skipped = true;
        if (ncs) {
          state.failedTracks = state.failedTracks.filter(entry => !(entry.folderId === task.folderId &&
            (entry.id === task.failedTrackId || entry.sourceUrl === item.url)));
        }
      }
    }
    // A listed track without any address cannot be downloaded; it is kept as a failed track
    // instead of being dropped silently.
    for (const item of items.filter(entry => entry.status === 'failed')) {
      upsertFailedTrack({ ...task, mode: 'single' }, { ...item, sourceUrl: '' }, '곡 주소를 확인하지 못했습니다. 링크로 다시 받거나 파일로 대체하세요.');
    }
  }
  // A single track, or a playlist that could not be listed: one job for the whole link (yt-dlp then
  // handles the playlist itself, in one run).
  if (!items.length) items = [{ key: '1', url: task.sourceUrl, mode: task.mode, whole: true, playlistIndex: task.playlistIndex ?? null, status: 'pending' }];
  if (!activeTask(task)) return;
  // A retried failed entry that turned out to be a whole playlist becomes an ordinary playlist
  // download: it shows in the download queue, and each track that fails gets its own entry.
  if (items.length > 1 && task.failedTrackId) {
    state.failedTracks = state.failedTracks.filter(entry => entry.id !== task.failedTrackId);
    delete task.failedTrackId;
    delete task.playlistIndex;
  }
  task.items = items;
  updateTaskProgress(task);
  await persistState();
}

function updateTaskProgress(task) {
  const items = task.items || [];
  const count = status => items.filter(item => item.status === status).length;
  const running = items.filter(item => item.status === 'downloading');
  const done = count('done');
  const failed = count('failed');
  const partial = running.reduce((sum, item) => sum + (Number(item.progress) || 0) / 100, 0);
  task.progress = items.length ? Math.min(99, ((done + failed + partial) / items.length) * 100) : 0;
  task.totalItems = items.length;
  task.doneItems = done;
  const paused = soundcloudPaused() && items.some(item => item.status === 'pending' && isSoundcloudItem(item));
  const ncsRetryAt = Number(state.settings?.ncsRetryAt);
  const ncsPaused = ncsRetryAt > Date.now() && items.some(item => item.status === 'pending' && isNcsItem(item));
  const pauseNote = ncsPaused ? `NCS 일일 한도에 도달해 ${new Date(ncsRetryAt).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })}에 이어서 받습니다` :
    paused ? `SoundCloud가 요청을 막아 ${soundcloudResumeLabel()}에 자동으로 이어서 받습니다` : '';
  if (items.length === 1) task.message = running[0]?.message || pauseNote || (failed ? '실패' : '대기 중');
  else task.message = [`${done}/${items.length}곡 완료`, failed ? `실패 ${failed}곡` : '', running.length ? `${running.length}곡 받는 중` : (pauseNote || '대기 중')].filter(Boolean).join(' · ');
  task.updatedAt = nowIso();
}

/* SoundCloud blocks an address that sends too many requests in a short time (its firewall answers
   403 even for the front page). So SoundCloud tracks are downloaded one at a time with a short gap,
   and when SoundCloud starts refusing, every SoundCloud track waits (it is not marked failed) and the
   queue tries again later: after 10, 20, 40, then every 60 minutes. YouTube tracks keep going. */
const SOUNDCLOUD_GAP_MS = 4000;
const SOUNDCLOUD_PAUSES_MIN = [10, 20, 40, 60];
const soundcloudThrottle = { lastStart: 0, pauseUntil: 0, level: 0, timer: null };
const NCS_DAILY_WAIT_MS = 24 * 60 * 60 * 1000;
let ncsDownloading = false;
let ncsRetryTimer = null;
function isNcsItem(item) { return item.platform === 'NCS' || Boolean(ncsSource(item.url)); }
function ncsMayStart() {
  if (ncsDownloading) return false;
  const remaining = Number(state.settings?.ncsRetryAt) - Date.now();
  if (!(remaining > 0)) return true;
  if (!ncsRetryTimer) ncsRetryTimer = setTimeout(() => {
    ncsRetryTimer = null;
    pumpQueue();
  }, remaining + 500).unref();
  return false;
}
async function runNcsRequest(id, request) {
  const controller = new AbortController();
  activeProcesses.set(id, { kill: () => controller.abort() });
  try {
    return await request(AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]));
  } finally { activeProcesses.delete(id); }
}
function isSoundcloudItem(item) {
  return item.platform === 'SoundCloud' || /(^|\.)soundcloud\.com$/i.test((() => { try { return new URL(item.url).hostname; } catch { return ''; } })());
}
function soundcloudPaused() { return soundcloudThrottle.pauseUntil > Date.now(); }
function soundcloudResumeLabel() {
  return new Date(soundcloudThrottle.pauseUntil).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'Asia/Seoul' });
}
function soundcloudBlocked(log) {
  return /HTTP Error (403|429)|Too Many Requests|Request blocked|Unable to download (webpage|JSON metadata)/i.test(String(log || ''));
}
// One request to the front page tells whether SoundCloud refuses this server as a whole (its
// firewall then answers 403/429 there too). Network errors count as "not blocked".
async function soundcloudServerBlocked() {
  try {
    const response = await fetch('https://soundcloud.com/', { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000) });
    return response.status === 403 || response.status === 429;
  } catch {
    return false;
  }
}
function pauseSoundcloud() {
  const minutes = SOUNDCLOUD_PAUSES_MIN[Math.min(soundcloudThrottle.level, SOUNDCLOUD_PAUSES_MIN.length - 1)];
  soundcloudThrottle.level += 1;
  soundcloudThrottle.pauseUntil = Date.now() + minutes * 60000;
  console.warn(`SoundCloud가 요청을 거부해 ${minutes}분 동안 SoundCloud 다운로드를 멈춥니다.`);
  for (const task of state.tasks) if (Array.isArray(task.items)) updateTaskProgress(task);
  schedulePump(minutes * 60000 + 1000);
}
function schedulePump(delayMs) {
  clearTimeout(soundcloudThrottle.timer);
  soundcloudThrottle.timer = setTimeout(pumpQueue, delayMs);
  soundcloudThrottle.timer.unref?.();
}
// Whether a SoundCloud track may start now; otherwise the queue is woken up when it may.
function soundcloudMayStart() {
  if (soundcloudPaused()) return false;
  const running = state.tasks.some(task => (task.items || []).some(item => item.status === 'downloading' && isSoundcloudItem(item)));
  if (running) return false;
  const wait = soundcloudThrottle.lastStart + SOUNDCLOUD_GAP_MS - Date.now();
  if (wait > 0) {
    schedulePump(wait + 50);
    return false;
  }
  return true;
}

// One yt-dlp run with its own log, progress and process, for one track (or one whole link).
function trackRun(task, item) {
  const run = {
    id: `${task.id}:${item.key}`, folderId: task.folderId, sourceUrl: item.url, mode: item.mode,
    batchSeq: item.batchSeq ?? task.batchSeq, playlistIndex: item.playlistIndex ?? null, failedTrackId: task.failedTrackId,
    logTail: '', itemErrors: {}, totalItems: 0, doneItems: 0, failedItemsSoFar: 0, currentPercent: null,
    onProgress() {
      item.progress = run.progress;
      item.message = run.message;
      updateTaskProgress(task);
    }
  };
  Object.defineProperty(run, 'status', { get: () => task.status });
  return run;
}

async function downloadItem(task, item) {
  item.status = 'downloading';
  item.progress = 0;
  item.message = '다운로드를 준비하고 있습니다.';
  updateTaskProgress(task);
  schedulePersist();
  const run = trackRun(task, item);
  const ncs = ncsSource(run.sourceUrl);
  if (ncs && folderFiles(task.folderId).some(file => file.sourceKey === `ncs:${ncs.slug}` || file.sourceUrl === ncs.url)) {
    if (task.failedTrackId) state.failedTracks = state.failedTracks.filter(entry => entry.id !== task.failedTrackId);
    item.status = 'done';
    delete item.message;
    delete item.progress;
    return;
  }
  const workDir = path.join(TASK_TMP_DIR, task.id, item.key);
  const ncsOutput = path.join(workDir, 'track.mp3');
  await fsp.rm(workDir, { recursive: true, force: true });
  await fsp.mkdir(workDir, { recursive: true });
  let exitCode = 1;
  let startupError = null;
  let outputs = [];
  const completedOutputPaths = new Set();
  try {
    if (ncs) {
      await runNcsRequest(run.id, signal => downloadNcsTrack(ncs, ncsOutput, {
        signal, guestCookiePath: NCS_GUEST_COOKIE_PATH, sessionCookie: process.env.NCS_DOWNLOAD_COOKIE
      }));
      exitCode = 0;
    } else exitCode = await runYtDlp(run, workDir);
    // Second attempt for YouTube with other player clients. The download archive makes it skip
    // every track that already succeeded, so only the failed ones are tried again.
    if (!ncs && exitCode !== 0 && activeTask(task) && /youtu\.?be/i.test(run.sourceUrl)) {
      run.failedItemsSoFar = 0;
      item.message = '다른 방식으로 다시 시도하는 중';
      exitCode = await runYtDlp(run, workDir, { fallback: true });
    }
  } catch (error) {
    startupError = error;
  }
  if (!activeTask(task)) {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    return;
  }
  if (startupError?.code === 'NCS_DAILY_LIMIT') {
    state.settings ||= {};
    state.settings.ncsRetryAt = Date.now() + NCS_DAILY_WAIT_MS;
    item.status = 'pending';
    delete item.message;
    delete item.progress;
    for (const pending of state.tasks.filter(activeTask)) updateTaskProgress(pending);
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    return;
  }
  let fatalError = '';
  try {
    if (startupError) {
      if (ncs) throw startupError;
      throw new Error(startupError.code === 'ENOENT'
        ? 'yt-dlp 실행 파일을 찾을 수 없습니다. yt-dlp 설치와 YTDLP_PATH를 확인하세요.'
        : `다운로드 프로세스 실행 실패: ${startupError.message}`);
    }
    outputs = (await fsp.readdir(workDir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.mp3')
      .map(entry => path.join(workDir, entry.name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    let probedMetadata = null;
    const prepared = [];
    for (const output of outputs) {
      if (!activeTask(task)) break;
      const metadata = ncs ? {
        title: item.title, artist: item.artist, platform: 'NCS', sourceUrl: ncs.url, sourceKey: `ncs:${ncs.slug}`
      } : await readDownloadedMetadata(workDir, output);
      if (!ncs && !metadata.hasInfo) {
        if (!probedMetadata) probedMetadata = await probeTaskMetadata(run);
        const outputId = (path.basename(output).match(/\[([^\]]+)\]\.mp3$/i) || [])[1] || '';
        const fromProbe = probedMetadata.find(entry => entry.sourceId === outputId);
        if (fromProbe) {
          if (fromProbe.artist) metadata.artist = fromProbe.artist;
          if (fromProbe.title && !fromProbe.title.includes('정보를 확인할 수 없는')) metadata.title = fromProbe.title;
          metadata.uploader = metadata.uploader || fromProbe.uploader || '';
          metadata.platform = fromProbe.platform || '';
          if (fromProbe.sourceId && fromProbe.platform) metadata.sourceKey = `${fromProbe.platform.toLowerCase()}:${fromProbe.sourceId}`;
          if (fromProbe.playlistIndex != null) metadata.playlistIndex = fromProbe.playlistIndex;
        }
      }
      if (!ncs) metadata.artist = metadata.artist || ANONYMOUS_ARTIST;
      prepared.push({ output, metadata });
    }
    // Save in playlist order, so the default order of the mixset follows the YouTube/SoundCloud playlist.
    prepared.sort((a, b) => (a.metadata.playlistIndex ?? 1e9) - (b.metadata.playlistIndex ?? 1e9) || a.output.localeCompare(b.output));
    for (const { output, metadata } of prepared) {
      if (!activeTask(task)) break;
      if (!folderById(task.folderId)) throw new Error('대상 믹셋 폴더가 삭제되었습니다.');
      // The position comes from the playlist listing (or, for a retried failed track, its original place).
      metadata.batchSeq = run.batchSeq;
      if (run.playlistIndex != null) metadata.playlistIndex = run.playlistIndex;
      item.message = '저장하는 중';
      const name = ncs ? sanitizeName(`${[metadata.artist, metadata.title].filter(Boolean).join(' - ') || ncs.slug}.mp3`) : cleanYtDlpName(path.basename(output));
      await storeAudioFile(output, task.folderId, name, 'link', metadata);
      completedOutputPaths.add(output);
    }
  } catch (error) {
    fatalError = error.message || '음원을 저장하지 못했습니다.';
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
  if (!activeTask(task)) return;
  const saved = fatalError ? [...completedOutputPaths] : outputs;
  const ok = !fatalError && exitCode === 0 && saved.length > 0;
  if (isSoundcloudItem(item)) {
    if (ok) soundcloudThrottle.level = 0;
    // A 403/429 can belong to this one track (removed, restricted) or mean that SoundCloud blocks the
    // whole server. Only the latter makes every SoundCloud track wait; otherwise the track simply fails
    // (with the usual retries) and the next tracks go on right away.
    else if (!saved.length && !fatalError && soundcloudBlocked(run.logTail) && (soundcloudPaused() || await soundcloudServerBlocked())) {
      // Refused by SoundCloud: the track waits for the pause to end instead of counting as failed.
      item.status = 'pending';
      delete item.message;
      delete item.progress;
      if (!soundcloudPaused()) pauseSoundcloud();
      return;
    }
  }
  if (!ok && (!item.whole || !isPlaylistTask(run)) && !saved.length) {
    // Many tracks in a row (large SoundCloud sets especially) can hit rate limits or network hiccups.
    // Such a track goes back into the queue, with a pause, up to three more times before it counts as
    // failed. Errors that another try cannot fix (private, removed, paid, blocked) fail at once.
    const reason = run.itemErrors?.[item.sourceId] || fatalError || conciseDownloadError(run, exitCode);
    const permanent = /비공개|삭제되었거나|삭제된 곡|유료|저작권|지역에서|지원하지 않는|연령 제한/.test(reason);
    if (!permanent && (item.attempts || 0) < 3) {
      item.attempts = (item.attempts || 0) + 1;
      item.retryAt = Date.now() + item.attempts * 30000;
      item.status = 'pending';
      delete item.message;
      delete item.progress;
      setTimeout(pumpQueue, item.attempts * 30000 + 500).unref();
      return;
    }
  }
  if (!ok) {
    const generic = fatalError || conciseDownloadError(run, exitCode);
    if (item.whole) {
      item.message = '실패한 곡 정보를 확인하는 중';
      const metadataItems = await probeTaskMetadata(run);
      for (const failedItem of failedItemsFromMetadata(run, metadataItems, saved)) {
        failedItem.playlistIndex ??= run.playlistIndex;
        upsertFailedTrack(run, failedItem, run.itemErrors?.[failedItem.sourceId] || generic);
      }
    } else if (!saved.length) {
      // The listing already has the title and cover; anything missing is filled in later (enrichFailedTracks).
      upsertFailedTrack(run, {
        sourceId: item.sourceId || '', sourceUrl: item.url, title: item.title || '', artist: item.artist || '',
        thumbnail: item.thumbnail || '', duration: item.duration ?? null, platform: item.platform || '', playlistIndex: item.playlistIndex
      }, run.itemErrors?.[item.sourceId] || generic);
    }
  }
  if (task.failedTrackId && ok) state.failedTracks = state.failedTracks.filter(entry => entry.id !== task.failedTrackId);
  // A failed entry of the same address is cleared too (entries without a track id, bulk retries).
  if (ok && !item.whole) state.failedTracks = state.failedTracks.filter(entry => !(entry.folderId === task.folderId && entry.sourceUrl === item.url));
  item.status = ok || (!item.whole && saved.length) ? 'done' : 'failed';
  delete item.message;
  delete item.progress;
}

function finishTaskIfDone(task) {
  if (!state.tasks.includes(task) || !Array.isArray(task.items)) return;
  if (task.items.some(item => item.status === 'pending' || item.status === 'downloading')) return;
  state.tasks = state.tasks.filter(item => item !== task);
  void fsp.rm(path.join(TASK_TMP_DIR, task.id), { recursive: true, force: true }).catch(() => {});
}

// Fills in title/cover for failed tracks that were stored without them (for example by older versions).
async function enrichFailedTracks() {
  const pending = state.failedTracks.filter(entry => entry.sourceUrl && !ncsSource(entry.sourceUrl) && entry.mode !== 'playlist' && (!entry.title || !entry.thumbnail));
  for (const entry of pending) {
    const [item] = await runMetadataProbe({ sourceUrl: entry.sourceUrl, mode: 'single' }, { timeoutMs: 45000 });
    if (!item || !state.failedTracks.includes(entry)) continue;
    if (!entry.title && item.title && !item.title.includes('정보를 확인할 수 없는')) entry.title = item.title;
    if (!entry.artist && item.artist) entry.artist = item.artist;
    if (!entry.thumbnail && item.thumbnail) entry.thumbnail = item.thumbnail;
    if (entry.duration == null && item.duration != null) entry.duration = item.duration;
    if (!entry.sourceId && item.sourceId) entry.sourceId = item.sourceId;
    schedulePersist();
  }
}

function pumpQueue() {
  for (const task of [...state.tasks]) {
    if (runningJobs.size >= MAX_ACTIVE_DOWNLOADS) return;
    if (!activeTask(task)) continue;
    if (!folderById(task.folderId)) {
      state.tasks = state.tasks.filter(item => item !== task);
      schedulePersist();
      continue;
    }
    if (!Array.isArray(task.items)) {
      startJob(task.id, task, () => expandTask(task));
      continue;
    }
    for (const item of task.items) {
      if (runningJobs.size >= MAX_ACTIVE_DOWNLOADS) return;
      if (item.status !== 'pending' || item.retryAt > Date.now()) continue;
      const ncs = isNcsItem(item);
      if (ncs && !ncsMayStart()) continue;
      if (isSoundcloudItem(item)) {
        if (!soundcloudMayStart()) continue;
        soundcloudThrottle.lastStart = Date.now();
      }
      if (ncs) ncsDownloading = true;
      startJob(`${task.id}:${item.key}`, task, async () => {
        try { await downloadItem(task, item); } finally { if (ncs) ncsDownloading = false; }
      });
    }
  }
}
function startJob(key, task, work) {
  if (runningJobs.has(key)) return;
  runningJobs.add(key);
  void Promise.resolve()
    .then(work)
    .catch(error => console.error(`작업 ${key} 실패:`, error))
    .finally(async () => {
      runningJobs.delete(key);
      if (activeTask(task)) {
        // A job that ended without a result (for example after an unexpected error) is not retried forever.
        for (const item of task.items || []) if (item.status === 'downloading' && !runningJobs.has(`${task.id}:${item.key}`)) item.status = 'failed';
        updateTaskProgress(task);
        finishTaskIfDone(task);
      }
      await persistState().catch(() => {});
      pumpQueue();
    });
}
function enqueue() {
  pumpQueue();
}
function killTaskProcesses(taskId) {
  for (const [key, child] of activeProcesses) if (key === taskId || key.startsWith(`${taskId}:`)) child.kill('SIGTERM');
}

function requireFolderEdit(_req, res, folder) {
  if (!folder) {
    res.status(404).json({ error: '믹셋 폴더를 찾을 수 없습니다.' });
    return false;
  }
  return true;
}

function parseCookies(header = '') {
  return Object.fromEntries(String(header).split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf('=');
    if (index < 0) return [part, ''];
    let value = part.slice(index + 1);
    try { value = decodeURIComponent(value); } catch { /* ignore malformed cookie value */ }
    return [part.slice(0, index), value];
  }));
}
function sessionMiddleware(req, res, next) {
  if (['/login', '/session', '/logout'].includes(req.path)) return next();
  const token = parseCookies(req.headers.cookie).mixet_session;
  const session = token && sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: '로그인이 필요합니다.' });
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  next();
}
async function loadAppPassword() {
  if (APP_PASSWORD) return;
  try {
    APP_PASSWORD = (await fsp.readFile(AUTH_SECRET_PATH, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    APP_PASSWORD = crypto.randomBytes(18).toString('base64url');
    await fsp.writeFile(AUTH_SECRET_PATH, APP_PASSWORD, { mode: 0o600, flag: 'wx' });
    console.log(`\n[SECURITY] APP_PASSWORD가 설정되지 않아 임시 접속 비밀번호를 생성했습니다: ${APP_PASSWORD}\n.env에 APP_PASSWORD를 설정한 뒤 안전하게 보관하세요.\n`);
  }
}

app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', intEnv('TRUST_PROXY', 1, 1, 5));
app.use(helmet({
  strictTransportSecurity: COOKIE_SECURE,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https://i.ytimg.com', 'https://img.youtube.com', 'https://yt3.ggpht.com', 'https://yt3.googleusercontent.com', 'https://*.sndcdn.com'],
      connectSrc: ["'self'"],
      mediaSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null
    }
  }
}));
// Large enough for thousands of links in one request (there is no limit on how many links are added).
app.use(express.json({ limit: '5mb' }));
app.use('/api', sessionMiddleware);
// index.html is never cached and references app.js/styles.css with ?v=<version>, so a browser can not
// keep running an old app.js against a new page after an update.
const revisionPath = path.join(ROOT, '.mixet-revision');
const revision = fs.existsSync(revisionPath) ? fs.readFileSync(revisionPath, 'utf8').trim() : '';
const assetVersion = /^[0-9a-f]{40}$/.test(revision) ? `${APP_VERSION}-${revision.slice(0, 12)}` : APP_VERSION;
const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replaceAll('__APP_VERSION__', assetVersion);
app.get(['/', '/index.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(indexHtml);
});
app.use(express.static(path.join(ROOT, 'public'), { index: false, maxAge: process.env.NODE_ENV === 'production' ? '7d' : 0 }));
app.get('/healthz', (_req, res) => res.json({ ok: true, activeDownloads: activeCount(), maxActiveDownloads: MAX_ACTIVE_DOWNLOADS }));

// Desktop clients reconnect after a short stream. Events carry only an invalidation, and the
// authenticated manifest remains the source of truth after dropped connections or a restart.
app.get('/api/sync/events', (req, res) => {
  if (req.method === 'HEAD') return res.status(200).end();
  if (syncSubscribers.size >= 32) return res.sendStatus(503);
  const token = parseCookies(req.headers.cookie).mixet_session;
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  let changeTimer;
  function write(frame) {
    const session = sessions.get(token);
    if (!session || session.expiresAt <= Date.now() || res.writableEnded) return res.end();
    if (!res.write(frame)) res.destroy();
  }
  function changed() {
    if (changeTimer) return;
    changeTimer = setTimeout(() => {
      changeTimer = null;
      write('event: sync\ndata: changed\n\n');
    }, 60);
  }
  syncSubscribers.add(changed);
  const heartbeat = setInterval(() => write(': keepalive\n\n'), 15000);
  const end = setTimeout(() => res.end(), 60000);
  res.once('close', () => {
    syncSubscribers.delete(changed);
    clearTimeout(changeTimer);
    clearTimeout(end);
    clearInterval(heartbeat);
  });
  write('event: sync\ndata: ready\n\n');
});
app.get('/api/sync/folders', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ folders: state.folders.map(({ id, name }) => ({ id, name })) });
});

app.get('/api/session', (req, res) => {
  const token = parseCookies(req.headers.cookie).mixet_session;
  const session = token && sessions.get(token);
  res.json({ authenticated: Boolean(session && session.expiresAt > Date.now()) });
});
app.post('/api/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const attempts = loginAttempts.get(ip) || { count: 0, until: 0 };
  if (attempts.until > Date.now() && attempts.count >= 8) return res.status(429).json({ error: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.' });
  const supplied = Buffer.from(String(req.body?.password || ''));
  const expected = Buffer.from(APP_PASSWORD);
  const valid = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  if (!valid) {
    const next = attempts.until > Date.now() ? attempts : { count: 0, until: Date.now() + 15 * 60 * 1000 };
    next.count += 1;
    loginAttempts.set(ip, next);
    return res.status(401).json({ error: '비밀번호가 올바르지 않습니다.' });
  }
  loginAttempts.delete(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
  // No Max-Age: a browser-session cookie, so the password is asked again after the browser is closed.
  res.setHeader('Set-Cookie', `mixet_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${COOKIE_SECURE ? '; Secure' : ''}`);
  res.json({ authenticated: true });
});
app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).mixet_session;
  if (token) sessions.delete(token);
  res.setHeader('Set-Cookie', `mixet_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${COOKIE_SECURE ? '; Secure' : ''}`);
  res.json({ ok: true });
});

app.get('/api/cloud', (req, res) => {
  const desktopSync = req.query.desktopSync === '1';
  const folders = state.folders.map(folder => publicFolder(folder, { desktopSync })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const tasks = state.tasks;
  res.json({ folders, storage: storageStats(), totalFiles: state.files.length, failedCount: state.failedTracks.length, activeCount: tasks.filter(activeTask).length, maxActiveDownloads: MAX_ACTIVE_DOWNLOADS });
});

app.post('/api/folders', async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim().normalize('NFC');
    if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) return res.status(400).json({ error: '폴더 이름은 1~60자여야 합니다.' });
    const folder = { id: uid(), name, createdAt: nowIso() };
    state.folders.push(folder);
    await persistState();
    res.status(201).json({ folder: publicFolder(folder, req) });
  } catch (error) { next(error); }
});
app.patch('/api/folders/:id', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const name = String(req.body?.name || '').trim().normalize('NFC');
    if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) return res.status(400).json({ error: '폴더 이름은 1~60자여야 합니다.' });
    folder.name = name;
    await persistState();
    res.json({ folder: publicFolder(folder, req) });
  } catch (error) { next(error); }
});
app.delete('/api/folders/:id', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const relatedTasks = state.tasks.filter(task => task.folderId === folder.id);
    for (const task of relatedTasks) {
      task.status = 'cancelled';
      killTaskProcesses(task.id);
      await fsp.rm(path.join(TASK_TMP_DIR, task.id), { recursive: true, force: true }).catch(() => {});
    }
    // The mixset goes to the trash with its tracks (files stay on disk) for TRASH_DAYS days.
    state.trash.push({
      id: folder.id, deletedAt: nowIso(), folder,
      files: folderFiles(folder.id), failedTracks: state.failedTracks.filter(entry => entry.folderId === folder.id)
    });
    state.files = state.files.filter(file => file.folderId !== folder.id);
    state.tasks = state.tasks.filter(task => task.folderId !== folder.id);
    state.failedTracks = state.failedTracks.filter(entry => entry.folderId !== folder.id);
    state.folders = state.folders.filter(item => item.id !== folder.id);
    await persistState();
    res.json({ ok: true, trashDays: TRASH_DAYS });
  } catch (error) { next(error); }
});
/* ---------- Trash ----------
   A deleted mixset, or a track deleted from a mixset (kind "track"), waits here TRASH_DAYS days (restore
   or delete for good), then is deleted. */
const TRASH_DAYS = 30;
function trashExpiry(entry) { return new Date(Date.parse(entry.deletedAt) + TRASH_DAYS * 86400000).toISOString(); }
function publicTrashEntry(entry) {
  const files = entry.files || [];
  return {
    id: entry.id, kind: entry.kind === 'track' ? 'track' : 'mixset',
    name: entry.kind === 'track' ? (files[0]?.title || files[0]?.name || '곡') : entry.folder?.name || '믹셋',
    artist: entry.kind === 'track' ? files[0]?.artist || '' : '', folderName: entry.kind === 'track' ? (folderById(entry.folderId)?.name || entry.folderName || '') : '',
    deletedAt: entry.deletedAt, expiresAt: trashExpiry(entry),
    fileCount: files.length, sizeBytes: files.reduce((sum, file) => sum + fileStorageBytes(file), 0),
    duration: files.reduce((sum, file) => sum + (Number(file.duration) || 0), 0)
  };
}
async function deleteTrashEntry(entry) {
  for (const file of entry.files || []) await removeStoredFile(file);
  await removeFolderCover(entry.folder || {});
  state.trash = state.trash.filter(item => item !== entry);
}
async function purgeTrash() {
  const expired = state.trash.filter(entry => Date.parse(trashExpiry(entry)) <= Date.now());
  for (const entry of expired) await deleteTrashEntry(entry);
  if (expired.length) await persistState();
}
setInterval(() => { void purgeTrash().catch(error => console.error('휴지통 정리 실패:', error)); }, 60 * 60 * 1000).unref();
app.get('/api/trash', (_req, res) => {
  res.json({ days: TRASH_DAYS, items: [...state.trash].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)).map(publicTrashEntry) });
});
app.post('/api/trash/:id/restore', async (req, res, next) => {
  try {
    const entry = state.trash.find(item => item.id === req.params.id);
    if (!entry) return res.status(404).json({ error: '휴지통에서 찾을 수 없습니다.' });
    if (entry.kind === 'track') {
      // Back into its mixset, at its old place in a numbered order.
      const folder = folderById(entry.folderId);
      if (!folder) return res.status(409).json({ error: '이 곡이 있던 믹셋이 없습니다. 믹셋을 먼저 복원하세요.' });
      const [file] = entry.files;
      if (fileById(file.id)) file.id = uid();
      file.folderId = folder.id;
      if (folder.orderEnabled) file.orderIndex = Number(file.orderIndex || 0) - 0.5;
      state.files.push(file);
      if (folder.orderEnabled) reindexFolder(folder);
      state.trash = state.trash.filter(item => item !== entry);
      if (!isAnalyzed(file) && !file.analysisError) enqueueAnalysis(file.id);
      queueMissingGrids(folder);
      await persistState();
      return res.json({ ok: true, kind: 'track', file: { id: file.id, title: file.title }, folder: publicFolder(folder, req) });
    }
    if (folderById(entry.folder.id)) entry.folder.id = uid();
    for (const file of entry.files) file.folderId = entry.folder.id;
    for (const failed of entry.failedTracks || []) failed.folderId = entry.folder.id;
    state.folders.push(entry.folder);
    state.files.push(...entry.files);
    state.failedTracks.push(...(entry.failedTracks || []));
    state.trash = state.trash.filter(item => item !== entry);
    await persistState();
    res.json({ ok: true, folder: publicFolder(entry.folder, req) });
  } catch (error) { next(error); }
});
app.delete('/api/trash/:id', async (req, res, next) => {
  try {
    const entry = state.trash.find(item => item.id === req.params.id);
    if (!entry) return res.status(404).json({ error: '휴지통에서 찾을 수 없습니다.' });
    await deleteTrashEntry(entry);
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.delete('/api/trash', async (_req, res, next) => {
  try {
    for (const entry of [...state.trash]) await deleteTrashEntry(entry);
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});
function folderSortFiles(folderId) {
  return folderFiles(folderId).sort((a, b) => Number(a.orderIndex || 0) - Number(b.orderIndex || 0));
}
function orderPrefix(index, total) {
  return String(index).padStart(Math.max(2, String(total).length), '0');
}
// In order mode a file is named "<index> - <original name>". The original name is kept in orderBaseName.
function reindexFolder(folder) {
  const files = folderSortFiles(folder.id);
  files.forEach((file, index) => {
    file.orderIndex = index + 1;
    if (!file.orderBaseName) file.orderBaseName = file.name.replace(/^\d{1,4} - /, '');
    const ext = path.extname(file.orderBaseName);
    const base = path.basename(file.orderBaseName, ext).trim() || 'audio';
    file.name = `${orderPrefix(index + 1, files.length)} - ${base}${ext}`;
  });
}
function setOrderMode(folder, enabled) {
  if (enabled && !folder.orderEnabled) {
    const files = folderFiles(folder.id).sort(addedOrder);
    files.forEach((file, index) => {
      file.orderBaseName = file.name;
      file.orderIndex = index + 1;
    });
    folder.orderEnabled = true;
    reindexFolder(folder);
  } else if (!enabled && folder.orderEnabled) {
    for (const file of folderFiles(folder.id)) {
      if (file.orderBaseName) file.name = file.orderBaseName;
      delete file.orderBaseName;
      delete file.orderIndex;
    }
    folder.orderEnabled = false;
  }
}
// Order in which tracks were added; inside one link or upload, the playlist/upload position.
function addedOrder(a, b) {
  return (Number(a.batchSeq) || 0) - (Number(b.batchSeq) || 0)
    || (a.playlistIndex ?? 1e9) - (b.playlistIndex ?? 1e9)
    || (Number(a.seq) || 0) - (Number(b.seq) || 0);
}
function sortedFolderFiles(folder) {
  return folderFiles(folder.id).sort((a, b) => folder.orderEnabled
    ? Number(a.orderIndex || 0) - Number(b.orderIndex || 0)
    : addedOrder(a, b));
}
async function removeStoredFile(file) {
  await fsp.rm(path.join(FILES_DIR, file.storageName), { force: true }).catch(() => {});
  for (const name of await fsp.readdir(WAVEFORMS_DIR).catch(() => [])) {
    if (name.startsWith(`${file.id}-`)) await fsp.rm(path.join(WAVEFORMS_DIR, name), { force: true }).catch(() => {});
  }
  if (file.coverStorageName) await fsp.rm(path.join(COVERS_DIR, file.coverStorageName), { force: true }).catch(() => {});
  state.files = state.files.filter(item => item.id !== file.id);
}

app.patch('/api/folders/:id/order-mode', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    setOrderMode(folder, req.body?.enabled === true);
    await persistState();
    res.json({ folder: publicFolder(folder, req) });
  } catch (error) { next(error); }
});
// Each mixset keeps its own sort (default order, name, key, BPM or time; ascending or descending).
const FOLDER_SORT_KEYS = new Set(['default', 'name', 'key', 'bpm', 'time']);
function folderSort(folder) {
  const key = FOLDER_SORT_KEYS.has(folder.sort?.key) ? folder.sort.key : 'default';
  return { key, dir: folder.sort?.dir === -1 ? -1 : 1 };
}
app.patch('/api/folders/:id/sort', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    folder.sort = folderSort({ sort: { key: String(req.body?.key || ''), dir: Number(req.body?.dir) } });
    await persistState();
    res.json({ sort: folder.sort });
  } catch (error) { next(error); }
});
/* ---------- Mix mode ----------
   Like Spotify's mixed playlists: with mix mode on, consecutive tracks blend into each other with a
   transition. Every pair of tracks (from -> to) has an automatic transition; one saved here replaces
   it. Unlike Spotify, a transition may start anywhere in the outgoing track, enter the incoming track
   anywhere, and be of any length. */
const MIX_PRESETS = new Set(['auto', 'fade', 'rise', 'blend', 'wave', 'melt', 'slam', 'echo', 'afterglow', 'custom']);
const MIX_VOLUME = new Set(['smooth', 'overlap', 'fadeInFadeOut', 'cutInFadeOut', 'fadeInCutOut', 'centerCut', 'crossfade', 'fadeInFastOut']);
const MIX_EQ = new Set(['centerBassSwap', 'endBassSwap', 'startBassSwap', 'threeBandFade', 'quickBassCut', 'longBassCut', 'bassFadeOut', 'none']);
const MIX_FILTER_OUT = new Set(['none', 'lowpassOut', 'highpassOut', 'highpassHalfOut']);
const MIX_FILTER_IN = new Set(['none', 'lowpassIn', 'highpassIn']);
const MIX_EFFECT = new Set(['none', 'echoHalf', 'echoThreeQuarter', 'echoBeat', 'delayHalf', 'delayThreeQuarter', 'reverbOut', 'reverbCutEnd']);
const MIX_SYNC = new Set(['auto', 'off', 'matchB', 'matchA', 'both']);
const MIX_LOOPS = new Set([0, 1, 2, 4, 8, 16]);
// Automation lanes that can be drawn by hand (volume, 3-band EQ and filter of each track, effect send of A).
const MIX_CURVE_LANES = new Set(['volA', 'volB', 'lowA', 'midA', 'highA', 'lowB', 'midB', 'highB', 'filterA', 'filterB', 'fxA']);
const MAX_MIX_TRANSITIONS = 5000;
function publicMix(folder) {
  return { enabled: Boolean(folder.mix?.enabled), transitions: folder.mix?.transitions || {}, tempos: folder.mix?.tempos || {} };
}
// A drawn curve: 2 to 64 points [position 0..1, level 0..1], starting at 0 and ending at 1.
function cleanCurve(raw) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 64) return null;
  const points = raw.map(point => (Array.isArray(point) ? [Number(point[0]), Number(point[1])] : [NaN, NaN]))
    .filter(([p, v]) => Number.isFinite(p) && Number.isFinite(v))
    .map(([p, v]) => [Math.min(1, Math.max(0, p)), Math.min(1, Math.max(0, v))])
    .sort((a, b) => a[0] - b[0]);
  if (points.length < 2) return null;
  points[0][0] = 0;
  points[points.length - 1][0] = 1;
  return points.map(([p, v]) => [Math.round(p * 10000) / 10000, Math.round(v * 10000) / 10000]);
}
function cleanTransition(raw) {
  const number = (value, min, max) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : null;
  };
  const pick = (set, value, fallback) => (set.has(value) ? value : fallback);
  const preset = pick(MIX_PRESETS, raw?.preset, 'custom');
  const aOut = number(raw?.aOut, 0, 86400);
  const bIn = number(raw?.bIn, 0, 86400);
  const length = number(raw?.length, 0.05, 86400);
  if (aOut == null || bIn == null || length == null) return null;
  const curves = {};
  if (raw?.curves && typeof raw.curves === 'object') {
    for (const [lane, points] of Object.entries(raw.curves)) {
      if (!MIX_CURVE_LANES.has(lane)) continue;
      const cleaned = cleanCurve(points);
      if (cleaned) curves[lane] = cleaned;
    }
  }
  return {
    preset, aOut, bIn, length,
    bars: raw?.bars == null ? null : number(raw.bars, 0.25, 4096),
    volume: pick(MIX_VOLUME, raw?.volume, 'smooth'),
    eq: pick(MIX_EQ, raw?.eq, 'centerBassSwap'),
    filterOut: pick(MIX_FILTER_OUT, raw?.filterOut, 'none'),
    filterIn: pick(MIX_FILTER_IN, raw?.filterIn, 'none'),
    effect: pick(MIX_EFFECT, raw?.effect, 'none'),
    loop: MIX_LOOPS.has(Number(raw?.loop)) ? Number(raw.loop) : 0,
    effectAmount: raw?.effectAmount == null ? null : number(raw.effectAmount, 0, 1),
    sync: pick(MIX_SYNC, raw?.sync, 'auto'),
    keylock: raw?.keylock !== false,
    curves: Object.keys(curves).length ? curves : null,
    updatedAt: nowIso()
  };
}
app.patch('/api/folders/:id/mix', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const enabled = req.body?.enabled === true;
    folder.mix = { ...publicMix(folder), enabled };
    if (!enabled && folder.hotcue?.preset === 'mix') folder.hotcue = { ...folder.hotcue, preset: 'phrase' };
    if (enabled) {
      folder.gridPhrases = true;
      // Mix mode turns track analysis on and its cues follow the mix.
      folder.hotcue = { ...(folder.hotcue || {}), enabled: true, preset: 'mix' };
    }
    await persistState();
    // Turning mix mode on analyses every track's beat grid and phrases (once; grids and phrases set by
    // hand are kept).
    if (enabled) for (const file of sortedFolderFiles(folder)) if (!hasPreciseGrid(file, true)) enqueueTrackAnalysis(file.id, false, true);
    res.json({ mix: publicMix(folder), analyzing: mixAnalyzingCount(folder.id) });
  } catch (error) { next(error); }
});
// Saves (or, with transition = null, resets to automatic) the transition from one track to the next.
app.put('/api/folders/:id/mix/transition', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const from = fileById(String(req.body?.from || ''));
    const to = fileById(String(req.body?.to || ''));
    if (!from || !to || from.folderId !== folder.id || to.folderId !== folder.id || from.id === to.id) return res.status(400).json({ error: '같은 믹셋의 서로 다른 두 곡을 고르세요.' });
    const transitions = { ...publicMix(folder).transitions };
    const key = `${from.id}>${to.id}`;
    if (req.body?.transition == null) delete transitions[key];
    else {
      const cleaned = cleanTransition(req.body.transition);
      if (!cleaned) return res.status(400).json({ error: '전환 위치와 길이를 확인하세요.' });
      if (!transitions[key] && Object.keys(transitions).length >= MAX_MIX_TRANSITIONS) return res.status(400).json({ error: '저장할 수 있는 전환 수를 넘었습니다.' });
      transitions[key] = cleaned;
    }
    folder.mix = { ...publicMix(folder), transitions };
    await persistState();
    res.json({ mix: publicMix(folder) });
  } catch (error) { next(error); }
});

/* Track analysis for mix mode (waveform.js): 3-band waveform plus a precise beat grid. The result is kept
   on disk per file version; the grid is also stored on the file (beatGrid), and unless the BPM was set
   by hand it replaces the BPM shown, being the more precise value. */
const trackAnalysisJobs = new Map();
const trackAnalysisQueue = [];
function waveformCacheKey(file) {
  const hint = Math.round(Number(file.analysis?.bpm) || 0);
  return `${file.id}-${String(file.hash || '').slice(0, 16)}-w4-${hint}`;
}
// Waveform data (overall, 3 bands, raw min/max) of a file version, computed once and kept on disk.
async function waveformData(file, force = false, priority = URGENT) {
  const cacheKey = waveformCacheKey(file);
  const cachePath = path.join(WAVEFORMS_DIR, `${cacheKey}.json`);
  if (!force) {
    const cached = await fsp.readFile(cachePath, 'utf8').then(JSON.parse).catch(() => null);
    if (cached) return cached;
  }
  if (trackAnalysisJobs.has(cacheKey)) bumpWorker(`wave:${cacheKey}`, priority);
  else {
    const job = runInWorker('waveform', path.join(FILES_DIR, file.storageName), { ffmpegPath: FFMPEG_BIN, bpmHint: Number(file.analysis?.bpm) || null, duration: Number(file.duration) || 0 },
      { priority, key: `wave:${cacheKey}`, fileId: file.id, onProgress: reportProgress(file.id, '파형 분석') })
      .finally(() => analysisProgress.delete(file.id))
      .then(async result => {
        for (const name of await fsp.readdir(WAVEFORMS_DIR).catch(() => [])) {
          if (name.startsWith(`${file.id}-`) && name !== `${cacheKey}.json`) await fsp.rm(path.join(WAVEFORMS_DIR, name), { force: true }).catch(() => {});
        }
        await fsp.writeFile(cachePath, JSON.stringify(result));
        return result;
      })
      .finally(() => trackAnalysisJobs.delete(cacheKey));
    trackAnalysisJobs.set(cacheKey, job);
  }
  return trackAnalysisJobs.get(cacheKey);
}
/* Precise beat grid (grid-analysis.js), optionally with phrases. Stored on the file (gridAnalysis);
   beatGrid is what playback uses. Unless the BPM was set by hand, the precise BPM replaces it. */
const gridJobs = new Map();
/* Analysis settings (Settings → 곡 분석), for the whole library:
   variable: a track whose tempo really changes (15 BPM or more) may get a variable grid; off (the default),
     every track gets one fixed grid (on the longest steady part of a track whose tempo moves).
   enhanced: accuracy mode. Every track first gets the usual fast analysis; a second pass with the neural
     beat tracker (Beat This!, see grid-analysis.js) follows after all other analysis (lowest priority) and
     replaces it. A grid made with other settings counts as out of date and is analysed again. */
function analysisSettings() {
  const raw = state.settings?.analysis || {};
  return { variable: raw.variable === true, enhanced: raw.enhanced === true };
}
function hasPreciseGrid(file, phrases = false) {
  const grid = file.gridAnalysis;
  const current = grid?.manual || (grid?.version === GRID_MODEL_VERSION && Boolean(grid.variable) === analysisSettings().variable);
  return Boolean(current) && (!phrases || Array.isArray(grid.phrases));
}
// A current grid that still waits for the accuracy pass (when it is on and the models are there).
function wantsEnhanced(file) {
  const grid = file.gridAnalysis;
  return analysisSettings().enhanced && beatThisReady(MODELS_DIR) && Boolean(grid) && !grid.manual && (!grid.enhanced || (structureReady && !grid.structure && (Number(grid.structureFailed) || 0) < 2)) && (Number(grid.enhancedFailed) || 0) < 2;
}
async function preciseGrid(file, { force = false, phrases = false, priority = URGENT, enhanced = false } = {}) {
  if (!force && hasPreciseGrid(file, phrases) && !(enhanced && wantsEnhanced(file))) return file.gridAnalysis;
  if (force && file.gridAnalysis?.manual) file.gridAnalysis = { ...file.gridAnalysis, manual: false };
  const settings = analysisSettings();
  // The accuracy pass: asked for (the low-priority second pass), or any analysis the user asked for again.
  const neural = settings.enhanced && (enhanced || force) && beatThisReady(MODELS_DIR);
  const key = `${file.id}:${phrases ? 'p' : 'g'}${neural ? ':ai' : ''}`;
  if (gridJobs.has(key)) bumpWorker(`grid:${key}`, priority);
  else {
    // Phrases found earlier are kept when the grid is analysed again.
    const withPhrases = phrases || Array.isArray(file.gridAnalysis?.phrases);
    gridJobs.set(key, runInWorker('grid', path.join(FILES_DIR, file.storageName), { ffmpegPath: FFMPEG_BIN, bpmHint: Number(file.analysis?.bpm) || null, fixedTempo: Boolean(file.analysis?.bpmManual), phrases: withPhrases, duration: Number(file.duration) || 0,
      variable: settings.variable, beatThisDir: neural ? MODELS_DIR : null,
      structure: neural && structureReady ? { python: AI_PYTHON, script: path.join(ROOT, 'ai-structure.py'), cache: path.join(STRUCTURE_DIR, `${file.id}-${String(file.hash || '').slice(0, 16)}.json`) } : null },
      { priority, key: `grid:${key}`, fileId: file.id, onProgress: reportProgress(file.id, '곡 분석 중..') })
      .then(result => {
        const current = fileById(file.id);
        // The attack events go to their own cache file (not the state): the mix aligns on them.
        const events = result.events;
        delete result.events;
        if (events) void saveBeatEvents(file.id, events);
        if (!current) return result;
        // Phrases edited by hand survive a new analysis of the grid; so does a grid set by hand that was
        // edited while the (slow) accuracy pass ran.
        if (current.gridAnalysis?.manual && !force) return current.gridAnalysis;
        const keptPhrases = current.gridAnalysis?.phrasesManual ? current.gridAnalysis.phrases : null;
        current.gridAnalysis = { ...result, variable: settings.variable, analyzedAt: nowIso(), ...(neural && !result.enhanced ? { enhancedFailed: (Number(current.gridAnalysis?.enhancedFailed) || 0) + 1 } : {}),
          ...(neural && structureReady && !result.structure ? { structureFailed: (Number(current.gridAnalysis?.structureFailed) || 0) + 1 } : {}),
          ...(keptPhrases ? { phrases: keptPhrases, phrasesManual: true } : {}) };
        current.beatGrid = { bpm: result.bpm, firstBeat: result.firstBeat, version: GRID_MODEL_VERSION, analyzedAt: nowIso() };
        if (current.analysis && !current.analysis.bpmManual) current.analysis.bpm = result.bpm;
        applyPresetCues(current);
        schedulePersist();
        return result;
      })
      // A track the model cannot analyse (too short, no beat) is not queued again until the model changes.
      .catch(error => {
        const current = fileById(file.id);
        if (current && !error.cancelled) current.gridFailed = GRID_MODEL_VERSION;
        throw error;
      })
      .finally(() => {
        gridJobs.delete(key);
        analysisProgress.delete(file.id);
      }));
  }
  return gridJobs.get(key);
}
// The waveform and the beat grid are independent, so they run at the same time.
async function trackAnalysis(file, { force = false, phrases = false, grid = true, priority = URGENT, enhanced = false } = {}) {
  const [data] = await Promise.all([
    waveformData(file, force, priority),
    grid ? preciseGrid(file, { force, phrases, priority, enhanced }).catch(error => { if (!error.cancelled) console.error('박자 정밀 분석 실패:', error.message); }) : null
  ]);
  const current = fileById(file.id) || file;
  return { ...data, grid: current.beatGrid ? { bpm: current.beatGrid.bpm, firstBeat: current.beatGrid.firstBeat } : data.grid };
}
// force: asked for by the user (re-analyse), so it goes first. background: the library being brought up
// to the current model, after everything else and not shown as waiting in the lists. enhanced: the
// accuracy pass, after all of that (the lowest priority) and also not shown as waiting.
function enqueueTrackAnalysis(fileId, force = false, phrases = false, background = false, enhanced = false) {
  const queued = trackAnalysisQueue.find(item => item.fileId === fileId && !item.running);
  if (queued) {
    queued.force ||= force;
    queued.phrases ||= phrases;
    queued.background &&= background;
    queued.enhanced &&= enhanced;
  } else trackAnalysisQueue.push({ fileId, force, phrases, background, enhanced, running: false });
  runTrackAnalysisQueue();
}
let trackQueueRetry = null;
function runTrackAnalysisQueue() {
  const byId = trackAnalysisQueue.length ? filesById() : null;
  for (;;) {
    if (trackAnalysisQueue.filter(item => item.running).length >= ANALYSIS_WORKERS) return;
    // The beat grid builds on the regular analysis (its BPM decides half/double tempo), so it waits for it.
    let best = null;
    let bestPriority = -Infinity;
    let waiting = false;
    for (const item of trackAnalysisQueue) {
      if (item.running) continue;
      const file = byId.get(item.fileId);
      if (file && !isAnalyzed(file) && !file.analysisError) { waiting = true; continue; }
      // The accuracy pass with the structure network takes 1.5-2 GB and several cores: one at a time.
      if (item.enhanced && structureReady && trackAnalysisQueue.some(other => other.running && other.enhanced)) continue;
      const priority = item.force ? URGENT / 2 : analysisPriority(file) - (item.enhanced ? URGENT / 4 : item.background ? URGENT / 8 : 0);
      if (priority > bestPriority) { best = item; bestPriority = priority; }
    }
    if (!best) {
      if (waiting && !trackQueueRetry) trackQueueRetry = setTimeout(() => { trackQueueRetry = null; runTrackAnalysisQueue(); }, 3000);
      return;
    }
    const file = fileById(best.fileId);
    if (!file || !isAnalyzed(file)) {
      trackAnalysisQueue.splice(trackAnalysisQueue.indexOf(best), 1);
      continue;
    }
    best.running = true;
    const item = best;
    void trackAnalysis(file, { force: item.force, phrases: item.phrases, priority: bestPriority, enhanced: item.enhanced })
      .catch(error => { if (!error.cancelled) console.error('믹스 분석 실패:', error.message); })
      .finally(() => {
        const index = trackAnalysisQueue.indexOf(item);
        if (index >= 0) trackAnalysisQueue.splice(index, 1);
        runTrackAnalysisQueue();
      });
  }
}
// Tracks of the mixset waiting for or in waveform/grid analysis. Linear in the mixset's tracks (the list
// polls this for every mixset every few seconds, while the queue may hold the whole library).
function mixAnalyzingCount(folderId, files = folderFiles(folderId)) {
  if (!trackAnalysisQueue.length) return 0;
  const queued = new Set(trackAnalysisQueue.filter(item => !item.background && !item.enhanced).map(item => item.fileId));
  return files.filter(file => queued.has(file.id)).length;
}
// Tracks added to a mixset in mix mode or hot cue mode get the precise grid too (with phrases when
// that mixset uses phrases).
function queueMissingGrids(folder) {
  if (!folder.mix?.enabled && !folder.hotcue?.enabled) return;
  const phrases = Boolean(folder.gridPhrases);
  for (const file of folderFiles(folder.id)) {
    if (!isAnalyzed(file) || file.gridFailed === GRID_MODEL_VERSION || trackAnalysisQueue.some(item => item.fileId === file.id)) continue;
    if (!hasPreciseGrid(file, phrases)) enqueueTrackAnalysis(file.id, false, phrases);
    else if (wantsEnhanced(file)) enqueueTrackAnalysis(file.id, false, phrases, false, true);
  }
}
/* Re-analysis around a tapped tempo (and optionally a marked first beat), returned without saving: the
   editor shows it as a preview, and the user's "적용" saves it as a grid set by hand. */
app.post('/api/files/:id/grid/preview', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const bpm = Number(req.body?.bpm);
    if (!(bpm >= 40 && bpm <= 250)) return res.status(400).json({ error: 'BPM은 40~250 사이로 입력하세요.' });
    const downbeat = req.body?.downbeat === null || req.body?.downbeat === undefined ? null : Number(req.body.downbeat);
    const result = await runInWorker('grid', path.join(FILES_DIR, file.storageName), {
      ffmpegPath: FFMPEG_BIN, bpmHint: bpm, tapTempo: true, phrases: true, duration: Number(file.duration) || 0, variable: false,
      downbeatHint: Number.isFinite(downbeat) && downbeat >= 0 ? downbeat : null
    }, { priority: URGENT, key: `grid-preview:${file.id}`, fileId: file.id, onProgress: reportProgress(file.id, '다시 분석 중..') })
      .finally(() => analysisProgress.delete(file.id));
    delete result.events;
    res.json({ result });
  } catch (error) { next(error); }
});
app.post('/api/files/:id/grid', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (!isAnalyzed(file)) return res.status(409).json({ error: 'BPM·키 분석이 끝난 뒤 정밀 분석할 수 있습니다.' });
    // resetPhrases: phrases edited by hand are analysed again too.
    if (req.body?.resetPhrases === true && file.gridAnalysis?.phrasesManual) file.gridAnalysis = { ...file.gridAnalysis, phrasesManual: false };
    enqueueTrackAnalysis(file.id, true, req.body?.phrases === true);
    res.status(202).json({ ok: true });
  } catch (error) { next(error); }
});
app.post('/api/folders/:id/grid', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const phrases = req.body?.phrases === true;
    if (phrases) folder.gridPhrases = true;
    // reset: grids and phrases set by hand are analysed again too.
    for (const file of sortedFolderFiles(folder)) {
      if (req.body?.reset === true && file.gridAnalysis) file.gridAnalysis = { ...file.gridAnalysis, manual: false, phrasesManual: false };
      if (req.body?.reset === true) delete file.gridFailed;
      enqueueTrackAnalysis(file.id, true, phrases);
    }
    await persistState();
    res.status(202).json({ ok: true, count: mixAnalyzingCount(folder.id) });
  } catch (error) { next(error); }
});

/* ---------- Hot cues ----------
   Up to 8 hot cues per track (A-H), each a point or a loop (with `end`), exported to Serato and rekordbox. A mixset's hot cue mode has a
   preset: empty (set them yourself), linked to mix mode (16 and 8 bars before each mix starts, computed
   in the browser where transitions are resolved), or from phrases (16 and 8 bars before each drop). */
const CUE_COLORS = ['#8b7bff', '#ff5fa2', '#ff7a59', '#ffb547', '#6fd68a', '#3cc8c8', '#5aa9ff', '#c27bff'];
function cleanCues(raw) {
  if (!Array.isArray(raw)) return [];
  const used = new Set();
  const cues = [];
  for (const cue of raw.slice(0, 8)) {
    const slot = Number(cue?.slot);
    const time = Number(cue?.time);
    if (!Number.isInteger(slot) || slot < 0 || slot > 7 || used.has(slot) || !Number.isFinite(time) || time < 0 || time > 86400) continue;
    used.add(slot);
    cues.push({ slot, time: Math.round(time * 1000) / 1000, label: String(cue.label || '').replace(/[\u0000-\u001f]/g, '').slice(0, 40),
      color: /^#[0-9a-f]{6}$/i.test(String(cue.color || '')) ? String(cue.color).toLowerCase() : CUE_COLORS[slot],
      // A loop cue also has the time its loop ends (exported as a rekordbox loop / Serato saved loop).
      ...(Number.isFinite(Number(cue.end)) && Number(cue.end) > time + 0.01 && Number(cue.end) <= 86400 ? { end: Math.round(Number(cue.end) * 1000) / 1000 } : {}) });
  }
  return cues.sort((a, b) => a.slot - b.slot);
}
// Hot cue presets are placed by the browser (it resolves the mix and the phrases; see dj.js mixCuesFor),
// so the server leaves cues alone here.
function applyPresetCues() {}
// Presets: manual (set by hand), mix (mix start and 16 / 8 bars before it), phrase (the drop and 16 / 8
// bars before it). Older names are read as their new ones.
function cuePreset(value, mixing) {
  const preset = { empty: 'manual', auto: mixing ? 'mix' : 'phrase' }[value] || value;
  if (preset === 'mix' && !mixing) return 'phrase';
  return ['manual', 'mix', 'phrase'].includes(preset) ? preset : (mixing ? 'mix' : 'phrase');
}
/* Options of the automatic presets (the hot cue settings dialog):
   mix: the mix start, the build-up start, and n bars before the mix start (n one of 8, 16, 32);
   phrase: the intro, each drop's start, its build-up start, and n bars before each drop (up to two of 8,
   16, 32). */
const CUE_BARS = [8, 16, 32];
function cueOptions(raw) {
  const flag = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const bars = (value, fallback, max) => {
    const list = Array.isArray(value) ? [...new Set(value.map(Number).filter(n => CUE_BARS.includes(n)))].slice(0, max) : null;
    return list?.length ? list.sort((a, b) => b - a) : fallback;
  };
  return {
    mix: { start: flag(raw?.mix?.start, true), build: flag(raw?.mix?.build, true), before: flag(raw?.mix?.before, true), bars: bars(raw?.mix?.bars, [16], 1) },
    phrase: { intro: flag(raw?.phrase?.intro, true), drop: flag(raw?.phrase?.drop, true), build: flag(raw?.phrase?.build, true), before: flag(raw?.phrase?.before, false), bars: bars(raw?.phrase?.bars, [16, 8], 2) }
  };
}
app.patch('/api/folders/:id/hotcue', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const enabled = req.body?.enabled === true;
    if (!enabled && folder.mix?.enabled) return res.status(400).json({ error: '믹스 모드에서는 곡 편집 모드를 끌 수 없습니다. 믹스 모드를 먼저 끄세요.' });
    const preset = cuePreset(req.body?.preset ?? folder.hotcue?.preset, Boolean(folder.mix?.enabled));
    const phrases = true;
    folder.hotcue = { enabled, preset, options: cueOptions(req.body?.options ?? folder.hotcue?.options) };
    if (enabled) {
      folder.gridPhrases = true;
      for (const file of sortedFolderFiles(folder)) if (!hasPreciseGrid(file, phrases)) enqueueTrackAnalysis(file.id, false, phrases);
    } else cancelTrackAnalysis(folderFiles(folder.id).map(file => file.id));
    await persistState();
    res.json({ hotcue: folder.hotcue, mix: publicMix(folder), analyzing: mixAnalyzingCount(folder.id) });
  } catch (error) { next(error); }
});
/* Track edit: the beat grid adjusted by hand (tempo and the first downbeat), like moving the grid in
   rekordbox or Serato. It replaces the analysed grid (one steady marker) and is kept when the track is
   analysed again automatically; "다시 분석" analyses it from scratch. Phrases keep their times. */
function phraseBars(phrases, bpm, firstBeat) {
  const bar = (4 * 60) / bpm;
  return phrases.map(phrase => ({ ...phrase, name: PHRASE_LABELS[phrase.label === 'verse' ? 'build' : phrase.label] || phrase.label,
    startBar: Math.round((phrase.start - firstBeat) / bar) + 1, bars: Math.max(1, Math.round((phrase.end - phrase.start) / bar)) }));
}
app.put('/api/files/:id/grid', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const bpm = Number(req.body?.bpm);
    const firstBeat = Number(req.body?.firstBeat);
    if (!Number.isFinite(bpm) || bpm < 40 || bpm > 250) return res.status(400).json({ error: 'BPM은 40~250 사이여야 합니다.' });
    if (!Number.isFinite(firstBeat) || firstBeat < 0 || firstBeat > 86400) return res.status(400).json({ error: '첫 박 위치를 확인하세요.' });
    const beat = 60 / bpm;
    // The grid starts at the first bar line at or after 0 (bars of 4 beats).
    const first = ((firstBeat % (beat * 4)) + beat * 4) % (beat * 4);
    const rounded = { bpm: Math.round(bpm * 1000) / 1000, firstBeat: Math.round(first * 10000) / 10000 };
    const previous = file.gridAnalysis || {};
    // Phrases are bars of the grid: they move with it. Same tempo: by the nudge (the shortest way round a
    // beat); a new tempo: each phrase stays on its bar numbers of the new grid.
    let phrases = Array.isArray(previous.phrases) ? previous.phrases : null;
    if (phrases && Number(previous.bpm) > 0) {
      const oldBeat = 60 / Number(previous.bpm);
      if (Math.abs(Number(previous.bpm) - rounded.bpm) < 1e-6) {
        const raw = (rounded.firstBeat - Number(previous.firstBeat || 0)) / oldBeat;
        const shift = (raw - Math.round(raw)) * oldBeat;
        phrases = phrases.map(phrase => ({ ...phrase, start: Math.max(0, phrase.start + shift), end: Math.max(0, phrase.end + shift) }));
      } else {
        const bar = (4 * 60) / rounded.bpm;
        phrases = phrases.map(phrase => {
          const startBar = Number(phrase.startBar) || Math.round((phrase.start - Number(previous.firstBeat || 0)) / (oldBeat * 4)) + 1;
          const bars = Number(phrase.bars) || 1;
          return { ...phrase, start: Math.max(0, rounded.firstBeat + (startBar - 1) * bar), end: Math.max(0, rounded.firstBeat + (startBar - 1 + bars) * bar) };
        });
      }
    }
    // A variable grid moved by hand comes with its tempo markers (time, tempo, beat number): it stays
    // variable. Its phrases come from the editor as well.
    const markers = Array.isArray(req.body?.markers) && req.body.markers.length > 1
      ? req.body.markers.slice(0, 5000).map(marker => ({ time: Number(marker?.time), bpm: Number(marker?.bpm), beat: Number(marker?.beat) }))
        .filter(marker => Number.isFinite(marker.time) && marker.bpm >= 20 && marker.bpm <= 400 && Number.isFinite(marker.beat))
        .map(marker => ({ time: Math.round(marker.time * 10000) / 10000, bpm: Math.round(marker.bpm * 1000) / 1000, beat: Math.round(marker.beat) }))
      : null;
    const variable = markers && markers.length > 1;
    const tempos = variable ? markers.map(marker => marker.bpm) : [];
    file.gridAnalysis = {
      ...previous, version: GRID_MODEL_VERSION, manual: true, bpm: rounded.bpm, firstBeat: variable ? Math.round(firstBeat * 10000) / 10000 : rounded.firstBeat,
      steady: !variable, dynamic: Boolean(variable),
      markers: variable ? markers : [{ time: rounded.firstBeat, bpm: rounded.bpm, beats: null }],
      ...(variable ? { bpmMin: Math.min(...tempos), bpmMax: Math.max(...tempos) } : { bpmMin: undefined, bpmMax: undefined }),
      confidence: previous.confidence ?? 1, analyzedAt: nowIso(),
      ...(phrases ? { phrases: phraseBars(phrases, rounded.bpm, variable ? firstBeat : rounded.firstBeat) } : {})
    };
    file.beatGrid = { ...rounded, version: GRID_MODEL_VERSION, analyzedAt: nowIso(), manual: true };
    file.analysis = { ...(file.analysis || {}), bpm: rounded.bpm, bpmManual: true, autoBpm: file.analysis?.bpmManual ? file.analysis.autoBpm : file.analysis?.bpm };
    await persistState();
    res.json({ file: publicFile(file) });
  } catch (error) { next(error); }
});
app.put('/api/files/:id/phrases', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const grid = file.gridAnalysis;
    if (!grid?.bpm) return res.status(400).json({ error: '먼저 BPM 그리드를 분석하세요.' });
    const duration = Number(file.duration) || 86400;
    const list = (Array.isArray(req.body?.phrases) ? req.body.phrases : []).slice(0, 200)
      .map(phrase => ({ label: String(phrase?.label || ''), start: Number(phrase?.start), end: Number(phrase?.end) }))
      // An older "verse" is saved as Up (rekordbox's kinds have no verse).
      .map(phrase => (phrase?.label === 'verse' ? { ...phrase, label: 'build' } : phrase))
      .filter(phrase => PHRASE_LABELS[phrase.label] && Number.isFinite(phrase.start) && Number.isFinite(phrase.end) && phrase.end > phrase.start)
      .map(phrase => ({ ...phrase, start: Math.max(0, Math.min(duration, phrase.start)), end: Math.max(0, Math.min(duration, phrase.end)) }))
      .sort((a, b) => a.start - b.start);
    file.gridAnalysis = { ...grid, phrases: phraseBars(list, grid.bpm, grid.firstBeat), phrasesManual: true };
    applyPresetCues(file);
    await persistState();
    res.json({ file: publicFile(file) });
  } catch (error) { next(error); }
});
// Cues of one track (set by hand), or of many tracks at once (the mix-linked preset, from the browser).
app.put('/api/files/:id/cues', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    file.hotCues = cleanCues(req.body?.cues);
    file.hotCuesManual = true;
    await persistState();
    res.json({ cues: file.hotCues });
  } catch (error) { next(error); }
});
app.put('/api/folders/:id/cues', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const entries = req.body?.cues && typeof req.body.cues === 'object' ? Object.entries(req.body.cues) : [];
    // force: cues set by hand are replaced too (and follow the mix again from then on).
    const force = req.body?.force === true;
    for (const [fileId, cues] of entries) {
      const file = fileById(fileId);
      if (!file || file.folderId !== folder.id || (file.hotCuesManual && !force)) continue;
      file.hotCues = cleanCues(cues);
      if (force) { file.hotCuesManual = false; delete file.hotCuesAsk; }
    }
    for (const fileId of Array.isArray(req.body?.keep) ? req.body.keep.slice(0, 5000) : []) {
      const file = fileById(String(fileId));
      if (file && file.folderId === folder.id) delete file.hotCuesAsk;
    }
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});
// Mix mode: the tempo each track plays at (its starting BPM); null plays it at its own tempo.
app.patch('/api/folders/:id/mix/tempo', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const file = fileById(String(req.body?.fileId || ''));
    if (!file || file.folderId !== folder.id) return res.status(400).json({ error: '이 믹셋의 곡이 아닙니다.' });
    const tempos = { ...(folder.mix?.tempos || {}) };
    const bpm = Number(req.body?.bpm);
    if (req.body?.bpm == null || req.body.bpm === '') delete tempos[file.id];
    else if (Number.isFinite(bpm) && bpm >= 40 && bpm <= 250) tempos[file.id] = Math.round(bpm * 100) / 100;
    else return res.status(400).json({ error: '템포는 40~250 BPM 사이여야 합니다.' });
    folder.mix = { ...publicMix(folder), tempos };
    await persistState();
    res.json({ mix: publicMix(folder) });
  } catch (error) { next(error); }
});
app.get('/api/files/:id/waveform', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const data = await trackAnalysis(file);
    const grid = file.beatGrid || data.grid;
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.json({ ...data, bpm: Number(grid?.bpm) || Number(file.analysis?.bpm) || null, firstBeat: Number(grid?.firstBeat) || data.firstBeat || 0 });
  } catch (error) { next(error); }
});

/* ---------- Server-rendered mix (phones) ----------
   See mix-render.js. The browser fetches every track's beat grid at once (no waveforms, so it is light
   on phones), resolves the transitions itself and sends the plan; the server renders the stream. */
app.get('/api/folders/:id/mix/grids', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const grids = {};
    const files = folderFiles(folder.id);
    // Only what is already analysed (cached): tracks still waiting are queued and use their BPM grid for now.
    const results = await Promise.all(files.map(async file => {
      const cached = await fsp.readFile(path.join(WAVEFORMS_DIR, `${waveformCacheKey(file)}.json`), 'utf8').then(JSON.parse).catch(() => null);
      if (!cached) void waveformData(file, false, analysisPriority(file)).catch(() => {});
      return cached;
    }));
    files.forEach((file, index) => {
      const data = results[index];
      const grid = file.beatGrid || data?.grid;
      grids[file.id] = {
        bpm: Number(grid?.bpm) || Number(file.analysis?.bpm) || 0, firstBeat: Number(grid?.firstBeat) || 0,
        duration: Number(data?.duration) || Number(file.duration) || 0, soundStart: Number(data?.soundStart) || 0, soundEnd: Number(data?.soundEnd) || 0
      };
    });
    res.json({ grids });
  } catch (error) { next(error); }
});
const mixSessions = new Map();
const MIX_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/* ---------- Beat alignment at the mix points ----------
   The grid is the track's beat overall; at a mix point the music itself decides. Around each transition
   the attacks of A (where it starts going out) and of B (where it comes in) are looked at: when the real
   beat there is clearly found and a little off the grid (up to 50 ms), the point is moved onto it, and
   when both tracks' local tempos are clearly measured, B's rate is corrected so their beats stay together
   for the whole transition. Like an automix that listens to both tracks, not only to their grids. */
const beatEventsCache = new Map();
async function saveBeatEvents(fileId, events) {
  try {
    await fsp.mkdir(BEATS_DIR, { recursive: true });
    await fsp.writeFile(path.join(BEATS_DIR, `${fileId}.json`), JSON.stringify({ version: GRID_MODEL_VERSION, ...events }));
    beatEventsCache.delete(fileId);
  } catch (error) { console.error('박 정보 저장 실패:', error.message); }
}
async function beatEvents(fileId) {
  if (beatEventsCache.has(fileId)) return beatEventsCache.get(fileId);
  const events = await fsp.readFile(path.join(BEATS_DIR, `${fileId}.json`), 'utf8').then(JSON.parse).catch(() => null);
  beatEventsCache.set(fileId, events);
  if (beatEventsCache.size > 200) beatEventsCache.delete(beatEventsCache.keys().next().value);
  return events;
}
async function alignPlan(plan) {
  for (let index = 0; index < plan.transitions.length; index += 1) {
    const t = plan.transitions[index];
    if (!(t.bpmA > 0) || !(t.bpmB > 0)) continue;
    const [eventsA, eventsB] = await Promise.all([beatEvents(plan.tracks[index]), beatEvents(plan.tracks[index + 1])]);
    const a = localBeat(eventsA, t.aOut, t.bpmA);
    const b = localBeat(eventsB, t.bIn, t.bpmB);
    if (a && a.r >= 0.4 && Math.abs(a.offset) <= 0.05) t.aOut = Math.max(0, t.aOut + a.offset);
    if (b && b.r >= 0.4 && Math.abs(b.offset) <= 0.05) t.bIn = Math.max(0, t.bIn + b.offset);
    // Both tempos clearly measured there: B's rate follows the real ratio (unless matching is off).
    if (t.sync !== 'off' && a && b && a.r >= 0.5 && b.r >= 0.5) {
      const factor = (a.bpm / t.bpmA) / (b.bpm / t.bpmB);
      if (Math.abs(factor - 1) > 0.0005 && Math.abs(factor - 1) < 0.01) t.rateB = Math.min(4, Math.max(0.25, t.rateB * factor));
    }
  }
  return plan;
}
app.post('/api/mix/session', express.json({ limit: '8mb' }), async (req, res, next) => {
  try {
    const folder = folderById(String(req.body?.folderId || ''));
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const durations = new Map(folderFiles(folder.id).map(file => [file.id, Number(file.duration) || 0]));
    const plan = cleanPlan(req.body, durations);
    if (!plan) return res.status(400).json({ error: '믹스 계획을 확인하지 못했습니다.' });
    await alignPlan(plan);
    const timeline = buildTimeline(plan, durations);
    const id = uid();
    mixSessions.set(id, { id, folderId: folder.id, timeline, expires: Date.now() + MIX_SESSION_TTL_MS });
    for (const [key, session] of mixSessions) if (session.expires < Date.now()) mixSessions.delete(key);
    res.json({ id, timeline: publicTimeline(timeline) });
  } catch (error) { next(error); }
});
app.get('/api/mix/stream/:id', async (req, res, next) => {
  try {
    const session = mixSessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: '믹스 재생 정보가 만료되었습니다. 다시 재생해 주세요.' });
    session.expires = Date.now() + MIX_SESSION_TTL_MS;
    const at = Math.max(0, Math.min(session.timeline.total, Number(req.query.at) || 0));
    res.status(200);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'none');
    await streamMix({
      timeline: session.timeline, at, ffmpegPath: FFMPEG_BIN, workRoot: TMP_DIR, output: res,
      filePath: id => path.join(FILES_DIR, fileById(id)?.storageName || 'missing'),
      onError: error => console.error('믹스 렌더링 실패:', error.message)
    });
  } catch (error) {
    if (!res.headersSent) next(error);
    else res.destroy();
  }
});

// Accepts the complete new order as a list of file ids.
app.post('/api/folders/:id/reorder', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    if (!folder.orderEnabled) return res.status(400).json({ error: '순서 조정을 먼저 켜세요.' });
    const files = folderSortFiles(folder.id);
    const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
    const byId = new Map(files.map(file => [file.id, file]));
    if (order.length !== files.length || new Set(order).size !== order.length || order.some(id => !byId.has(id))) {
      return res.status(409).json({ error: '목록이 변경되었습니다. 새로고침 후 다시 시도하세요.' });
    }
    order.forEach((id, index) => { byId.get(id).orderIndex = index + 1; });
    reindexFolder(folder);
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});
// Manual BPM (for example x2 / half when a half-time track was read the other way). Kept on re-analysis.
app.patch('/api/files/:id/bpm', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '음원을 찾을 수 없습니다.' });
    if (!isAnalyzed(file)) return res.status(409).json({ error: '분석이 끝난 뒤 수정할 수 있습니다.' });
    const bpm = Math.round(Number(req.body?.bpm) * 10) / 10;
    if (!Number.isFinite(bpm) || bpm < 40 || bpm > 250) return res.status(400).json({ error: 'BPM은 40~250 사이여야 합니다.' });
    file.analysis = { ...file.analysis, bpm, bpmManual: true, autoBpm: file.analysis.bpmManual ? file.analysis.autoBpm : file.analysis.bpm };
    // The beat grid is searched around the BPM, so a corrected BPM gets a new grid.
    delete file.beatGrid;
    delete file.gridAnalysis;
    const owner = folderById(file.folderId);
    if (owner?.mix?.enabled || owner?.hotcue?.enabled) enqueueTrackAnalysis(file.id, true, Boolean(owner.gridPhrases));
    await writeAudioTags(file);
    await persistState();
    res.json({ file: publicFile(file) });
  } catch (error) { next(error); }
});
/* "BPM 초기화": the BPM and grid set by hand (BPM field, Tap BPM, grid editor) go back to the analysed
   ones. The analysed BPM is restored at once when it was kept (since 4.32), else the track's BPM is
   analysed again; the grid (and its phrases) is analysed again where the mixset uses grids. Hot cues stay. */
app.delete('/api/files/:id/bpm', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '음원을 찾을 수 없습니다.' });
    const analysis = { ...(file.analysis || {}) };
    const auto = Number(analysis.autoBpm);
    const manualGrid = Boolean(file.gridAnalysis?.manual || file.beatGrid?.manual);
    if (!analysis.bpmManual && !manualGrid) return res.json({ file: publicFile(file), reanalyzing: false });
    delete analysis.bpmManual;
    delete analysis.autoBpm;
    let reanalyzing = false;
    if (Number.isFinite(auto) && auto > 0) analysis.bpm = auto;
    else if (file.analysis?.bpmManual) { analysis.algorithmVersion = 0; reanalyzing = true; }
    file.analysis = analysis;
    delete file.beatGrid;
    delete file.gridAnalysis;
    if (reanalyzing) enqueueAnalysis(file.id);
    const owner = folderById(file.folderId);
    if (owner?.mix?.enabled || owner?.hotcue?.enabled) enqueueTrackAnalysis(file.id, true, Boolean(owner.gridPhrases));
    if (!reanalyzing) await writeAudioTags(file).catch(() => {});
    await persistState();
    res.json({ file: publicFile(file), reanalyzing });
  } catch (error) { next(error); }
});
app.post('/api/files/:id/analyze', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '음원을 찾을 수 없습니다.' });
    delete file.analysisError;
    delete file.analysis;
    enqueueAnalysis(file.id);
    await persistState();
    res.status(202).json({ ok: true });
  } catch (error) { next(error); }
});
app.post('/api/folders/:id/duplicate', async (req, res, next) => {
  const createdPaths = [];
  let cloneId = '';
  try {
    const source = folderById(req.params.id);
    if (!source) return res.status(404).json({ error: '복제할 믹셋 폴더를 찾을 수 없습니다.' });
    const sourceFiles = folderFiles(source.id);
    const additionalBytes = sourceFiles.reduce((sum, file) => sum + fileStorageBytes(file), 0);
    if (!hasStorageCapacity(additionalBytes)) return res.status(507).json({ error: `믹셋 복제에 ${bytesToHuman(additionalBytes)}가 필요합니다. 저장 공간을 확보한 뒤 다시 시도하세요.` });
    const clone = { id: uid(), name: `${source.name} (복사본)`.slice(0, 60), createdAt: nowIso(), orderEnabled: Boolean(source.orderEnabled), sort: folderSort(source) };
    cloneId = clone.id;
    const clonedFiles = [];
    const idMap = new Map();
    for (const file of sourceFiles) {
      const id = uid();
      idMap.set(file.id, id);
      const storageName = `${id}${path.extname(file.storageName)}`;
      const audioPath = path.join(FILES_DIR, storageName);
      await fsp.copyFile(path.join(FILES_DIR, file.storageName), audioPath, fs.constants.COPYFILE_EXCL);
      createdPaths.push(audioPath);
      let coverStorageName = '';
      if (file.coverStorageName && fs.existsSync(path.join(COVERS_DIR, file.coverStorageName))) {
        coverStorageName = `${id}${path.extname(file.coverStorageName)}`;
        const coverPath = path.join(COVERS_DIR, coverStorageName);
        await fsp.copyFile(path.join(COVERS_DIR, file.coverStorageName), coverPath, fs.constants.COPYFILE_EXCL);
        createdPaths.push(coverPath);
      }
      clonedFiles.push({ ...file, id, folderId: clone.id, storageName, coverStorageName, analysis: file.analysis ? { ...file.analysis } : undefined });
    }
    if (source.coverStorageName && fs.existsSync(path.join(COVERS_DIR, source.coverStorageName))) {
      const coverStorageName = `folder-${clone.id}-${uid().slice(0, 8)}.jpg`;
      await fsp.copyFile(path.join(COVERS_DIR, source.coverStorageName), path.join(COVERS_DIR, coverStorageName), fs.constants.COPYFILE_EXCL);
      createdPaths.push(path.join(COVERS_DIR, coverStorageName));
      Object.assign(clone, { coverStorageName, coverSize: source.coverSize, coverUpdatedAt: nowIso() });
    }
    // The mix (mode and saved transitions) is copied too, pointing at the copied tracks.
    const sourceMix = publicMix(source);
    clone.mix = { enabled: sourceMix.enabled, transitions: {} };
    for (const [key, transition] of Object.entries(sourceMix.transitions)) {
      const [from, to] = key.split('>');
      if (idMap.has(from) && idMap.has(to)) clone.mix.transitions[`${idMap.get(from)}>${idMap.get(to)}`] = { ...transition };
    }
    state.files.push(...clonedFiles);
    state.folders.push(clone);
    state.failedTracks.push(...folderFailedTracks(source.id).map(entry => ({ ...entry, id: uid(), folderId: clone.id, retryTaskId: '' })));
    if (clone.orderEnabled) reindexFolder(clone);
    await persistState();
    for (const file of clonedFiles) if (!isAnalyzed(file) && !file.analysisError) enqueueAnalysis(file.id);
    res.status(201).json({ folder: publicFolder(clone, req) });
  } catch (error) {
    if (cloneId) {
      state.files = state.files.filter(file => file.folderId !== cloneId);
      state.folders = state.folders.filter(folder => folder.id !== cloneId);
    }
    await Promise.all(createdPaths.map(filePath => fsp.rm(filePath, { force: true }).catch(() => {})));
    next(error);
  }
});
app.post('/api/files/:id/copy', async (req, res, next) => {
  const createdPaths = [];
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '음원을 찾을 수 없습니다.' });
    const targetFolder = folderById(String(req.body?.targetFolderId || ''));
    if (!targetFolder) return res.status(404).json({ error: '대상 믹셋 폴더를 찾을 수 없습니다.' });
    if (file.folderId === targetFolder.id) return res.status(400).json({ error: '이미 같은 믹셋 폴더에 있는 음원입니다.' });
    const duplicate = findDuplicate(targetFolder.id, file);
    if (duplicate) {
      await absorbDuplicate(duplicate, file, { consume: false });
      await persistState();
      return res.json({ ok: true, duplicate: true });
    }
    const additionalBytes = fileStorageBytes(file);
    if (!hasStorageCapacity(additionalBytes)) return res.status(507).json({ error: `복사할 음원에 ${bytesToHuman(additionalBytes)}가 필요합니다. 저장 공간을 확보한 뒤 다시 시도하세요.` });
    const id = uid();
    const storageName = `${id}${path.extname(file.storageName)}`;
    const audioPath = path.join(FILES_DIR, storageName);
    await fsp.copyFile(path.join(FILES_DIR, file.storageName), audioPath, fs.constants.COPYFILE_EXCL);
    createdPaths.push(audioPath);
    let coverStorageName = '';
    if (file.coverStorageName && fs.existsSync(path.join(COVERS_DIR, file.coverStorageName))) {
      coverStorageName = `${id}${path.extname(file.coverStorageName)}`;
      const coverPath = path.join(COVERS_DIR, coverStorageName);
      await fsp.copyFile(path.join(COVERS_DIR, file.coverStorageName), coverPath, fs.constants.COPYFILE_EXCL);
      createdPaths.push(coverPath);
    }
    const copy = { ...file, id, folderId: targetFolder.id, storageName, coverStorageName, analysis: file.analysis ? { ...file.analysis } : undefined };
    if (copy.hotCues?.length) Object.assign(copy, { hotCuesManual: true, hotCuesAsk: true });
    delete copy.orderIndex;
    delete copy.orderBaseName;
    copy.name = uniqueName(targetFolder.id, file.orderBaseName || file.name);
    Object.assign(copy, { batchSeq: nextSeq(), playlistIndex: null, seq: nextSeq() });
    if (targetFolder.orderEnabled) {
      copy.orderBaseName = copy.name;
      copy.orderIndex = folderFiles(targetFolder.id).length + 1;
    }
    state.files.push(copy);
    if (targetFolder.orderEnabled) reindexFolder(targetFolder);
    await persistState();
    if (!isAnalyzed(copy) && !copy.analysisError) enqueueAnalysis(copy.id);
    res.status(201).json({ ok: true, duplicate: false });
  } catch (error) {
    await Promise.all(createdPaths.map(filePath => fsp.rm(filePath, { force: true }).catch(() => {})));
    next(error);
  }
});

/* ---------- Recommendations ----------
   Songs already in the mixset are the seeds. For a YouTube seed, YouTube's own related-songs mix
   (watch?v=ID&list=RDID) is read; for a SoundCloud seed, its /recommended list. Local uploads without a
   link are looked up on YouTube first. Songs that show up for several seeds rank first. */
const RECOMMEND_COUNT = 5;
const recommendationCache = new Map();

function shuffled(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
async function flatList(target, limit) {
  const result = await runTool(YTDLP_BIN, ['--flat-playlist', '--dump-single-json', '--playlist-end', String(limit), '--no-warnings', '--ignore-errors', '--js-runtimes', 'node', target], { timeoutMs: 60000 });
  const data = parseYtDlpJson(result.stdout);
  return Array.isArray(data?.entries) ? data.entries.filter(entry => entry && typeof entry === 'object') : [];
}
// AI-generated music is never recommended or listed (titles, channels, descriptions and tags that say so).
const AI_MUSIC = /\b(suno|udio|ai[\s-]*(generated|music|song|cover|remix|version|vocals?|voice|made)|made (with|by) ai|generated (with|by) ai|riffusion|mubert|boomy|aiva|soundraw)\b|\(ai\)|\[ai\]|#ai\b|인공지능|ai\s*(노래|커버|음악|작곡)|에이아이/i;
function looksAiMade(...values) {
  return values.some(value => {
    const text = Array.isArray(value) ? value.join(' ') : String(value || '');
    return text && AI_MUSIC.test(text);
  });
}
function recommendationFromEntry(entry, platform, { anyLength = false } = {}) {
  const id = String(entry.id || '');
  if (looksAiMade(entry.title, entry.channel, entry.uploader, entry.description, entry.tags, entry.genre)) return null;
  const url = platform === 'YouTube'
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`
    : [entry.webpage_url, entry.url].find(value => /^https:\/\/soundcloud\.com\//.test(String(value || ''))) || '';
  if (!id || !url || !validateSourceUrl(url).ok) return null;
  const duration = Number(entry.duration);
  // Leave out shorts/clips and long DJ mixes.
  if (!anyLength && Number.isFinite(duration) && (duration < 90 || duration > 720)) return null;
  const thumbnails = (Array.isArray(entry.thumbnails) ? entry.thumbnails : []).filter(item => item?.url);
  thumbnails.sort((a, b) => (Number(a.width) || 0) - (Number(b.width) || 0));
  const thumbnail = String(thumbnails.find(item => Number(item.width) >= 300)?.url || thumbnails.at(-1)?.url || entry.thumbnail || '')
    .replace(/-original\.(jpg|png)$/i, '-t300x300.$1');
  // Shown as on the platform: the original title and the channel/account name.
  return {
    key: `${platform.toLowerCase()}:${id}`, url, platform,
    title: String(entry.title || '').slice(0, 200),
    artist: String(entry.channel || entry.uploader || '').replace(/\s-\sTopic$/i, '').slice(0, 120),
    thumbnail: safeThumbnailUrl(thumbnail),
    duration: Number.isFinite(duration) ? duration : null
  };
}
const normalizedTitle = value => String(value || '').toLocaleLowerCase().replace(/\(.*?\)|\[.*?\]|official|video|audio|lyrics?|mv|m\/v|4k|hd/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
// Keys/titles already in the folder, failed there, or being downloaded into it.
function folderKnown(folder) {
  const files = folderFiles(folder.id);
  const keys = new Set(files.map(file => file.sourceKey).filter(Boolean));
  for (const entry of folderFailedTracks(folder.id)) if (entry.sourceId && entry.platform) keys.add(`${entry.platform.toLowerCase()}:${entry.sourceId}`);
  const urls = new Set(state.tasks.filter(task => task.folderId === folder.id && activeTask(task)).map(task => task.sourceUrl));
  const titles = new Set(files.map(file => normalizedTitle(file.title)).filter(Boolean));
  return { keys, urls, titles };
}
function isKnown(item, known) {
  return known.keys.has(item.key) || known.urls.has(item.url) || known.titles.has(normalizedTitle(item.title));
}
// Each seed song is looked up on both platforms, so the result mixes YouTube and SoundCloud no matter
// where the mixset's songs came from: its YouTube mix (or a YouTube search for it) and its SoundCloud
// recommendations (or a SoundCloud search for it).
async function buildRecommendationPool(folder) {
  const files = folderFiles(folder.id);
  const nameOf = file => [file.artist !== ANONYMOUS_ARTIST ? file.artist : '', file.title].join(' ').trim();
  const seeds = shuffled(files.filter(file => nameOf(file))).slice(0, 3);
  const seedKeys = new Set(files.map(file => file.sourceKey).filter(Boolean));
  const youtubeMix = async id => (await flatList(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&list=RD${encodeURIComponent(id)}`, 50))
    .map(entry => recommendationFromEntry(entry, 'YouTube'));
  const soundcloudRelated = async url => (await flatList(`${url.replace(/[?#].*$/, '').replace(/\/$/, '')}/recommended`, 30))
    .map(entry => recommendationFromEntry(entry, 'SoundCloud'));
  const youtubeFor = async file => {
    const id = (String(file.sourceKey || '').match(/^youtube:(.+)$/) || [])[1];
    if (id) {
      const mix = await youtubeMix(id);
      if (mix.some(Boolean)) return mix;
    }
    // Not from YouTube, or not a song video (no mix): the first search hit is usually the song itself.
    const hits = await flatList(`ytsearch6:${nameOf(file)}`, 6);
    if (!hits[0]?.id) return [];
    seedKeys.add(`youtube:${hits[0].id}`);
    const mix = await youtubeMix(String(hits[0].id));
    return [...mix, ...hits.slice(1).map(entry => recommendationFromEntry(entry, 'YouTube'))];
  };
  const soundcloudFor = async file => {
    if (/^https:\/\/soundcloud\.com\/[^/]+\/[^/?#]+/.test(String(file.sourceUrl || ''))) return soundcloudRelated(file.sourceUrl);
    const hits = await flatList(`scsearch3:${nameOf(file)}`, 3);
    const first = hits.map(entry => recommendationFromEntry(entry, 'SoundCloud')).find(Boolean);
    if (!first) return [];
    seedKeys.add(first.key);
    return [...await soundcloudRelated(first.url), ...hits.slice(1).map(entry => recommendationFromEntry(entry, 'SoundCloud'))];
  };
  const jobs = seeds.flatMap(file => [youtubeFor(file), soundcloudFor(file)]);
  const merged = new Map();
  const mergeLists = lists => {
    for (const list of lists) {
      for (const item of list) {
        if (!item || seedKeys.has(item.key)) continue;
        const existing = merged.get(item.key);
        if (existing) existing.hits += 1;
        else merged.set(item.key, { ...item, hits: 1 });
      }
    }
  };
  mergeLists(await Promise.all(jobs.map(job => job.catch(() => []))));
  // Both platforms always take part: a platform that found too few songs is searched for the seed
  // artists (and titles) on that platform, both platforms at the same time.
  const artistsOf = seeds.map(file => (file.artist !== ANONYMOUS_ARTIST ? file.artist : '') || nameOf(file)).filter(Boolean);
  const fallbacks = [['YouTube', 'ytsearch'], ['SoundCloud', 'scsearch']]
    .filter(([platform]) => [...merged.values()].filter(item => item.platform === platform).length < RECOMMEND_COUNT * 2)
    .flatMap(([platform, prefix]) => [...new Set(artistsOf)].map(query =>
      flatList(`${prefix}10:${query}`, 10).then(hits => hits.map(entry => recommendationFromEntry(entry, platform)))));
  if (fallbacks.length) mergeLists(await Promise.all(fallbacks.map(job => job.catch(() => []))));
  return shuffled([...merged.values()]).sort((a, b) => b.hits - a.hits);
}
// Next batch from the pool: unseen and not in the folder, alternating YouTube and SoundCloud,
// one song per artist first, then any.
function takeRecommendations(cache, known) {
  const batch = [];
  const artists = new Set();
  const usable = item => !batch.includes(item) && !cache.shown.has(item.key) && !isKnown(item, known);
  const platforms = cache.turn % 2 ? ['SoundCloud', 'YouTube'] : ['YouTube', 'SoundCloud'];
  cache.turn = (cache.turn || 0) + 1;
  for (const varied of [true, false]) {
    let progress = true;
    while (batch.length < RECOMMEND_COUNT && progress) {
      progress = false;
      for (const platform of platforms) {
        if (batch.length >= RECOMMEND_COUNT) break;
        const item = cache.pool.find(candidate => candidate.platform === platform && usable(candidate)
          && !(varied && candidate.artist && artists.has(candidate.artist.toLocaleLowerCase())));
        if (!item) continue;
        batch.push(item);
        if (item.artist) artists.add(item.artist.toLocaleLowerCase());
        progress = true;
      }
    }
  }
  for (const item of batch) cache.shown.add(item.key);
  return batch;
}
// Flat SoundCloud lists often have no artwork or account name; oEmbed fills them in. YouTube artwork
// can be built from the video id.
async function fillRecommendationDetails(items) {
  await Promise.all(items.map(async item => {
    if (item.thumbnail && item.artist) return;
    if (item.platform === 'YouTube') {
      const id = item.key.split(':')[1];
      item.thumbnail ||= `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`;
      return;
    }
    const data = await oembed('SoundCloud', item.url);
    if (!data) return;
    item.thumbnail ||= safeThumbnailUrl(String(data.thumbnail_url || '').replace(/-t500x500\./, '-t300x300.'));
    item.artist ||= String(data.author_name || '').slice(0, 120);
    if (looksAiMade(data.title, data.author_name, data.description)) item.ai = true;
  }));
  return items.filter(item => !item.ai);
}
app.get('/api/folders/:id/recommendations', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!folderFiles(folder.id).length) return res.json({ items: [], reason: 'empty' });
    let cache = recommendationCache.get(folder.id);
    if (!cache) {
      cache = { pool: [], shown: new Set(), current: [], building: null, turn: 0 };
      recommendationCache.set(folder.id, cache);
    }
    const known = folderKnown(folder);
    if (req.query.refresh !== '1' && cache.current.length) {
      const items = cache.current.filter(item => !isKnown(item, known));
      prefetchPreviews([], items);
      return res.json({ items });
    }
    const previous = cache.current;
    let batch = takeRecommendations(cache, known);
    if (batch.length < RECOMMEND_COUNT) {
      // Seeds are picked at random, so an empty result is retried once with other seeds.
      cache.building ||= buildRecommendationPool(folder)
        .then(pool => (pool.length ? pool : buildRecommendationPool(folder)))
        .finally(() => { cache.building = null; });
      const pool = await cache.building;
      // Keep earlier songs at the end of the new pool so a small pool can still fill a batch.
      cache.pool = [...pool, ...cache.pool.filter(item => !pool.some(other => other.key === item.key))];
      if (pool.length) cache.shown = new Set(batch.map(item => item.key));
      batch = [...batch, ...takeRecommendations(cache, { ...known, keys: new Set([...known.keys, ...batch.map(item => item.key)]) })].slice(0, RECOMMEND_COUNT);
    }
    cache.current = await fillRecommendationDetails(batch);
    prefetchPreviews(previous, batch);
    res.json({ items: batch, reason: batch.length ? '' : 'none' });
  } catch (error) { next(error); }
});

/* ---------- Genre picks (sidebar) ----------
   Ready-made playlists and albums per genre: YouTube playlist search (YouTube Music albums show up
   there as playlists) and the genre playlists of SoundCloud's own curator accounts. A pick can be
   opened to preview its tracks and imported into a mixset as a whole. */
// DJ genres only: club and festival music that is mixed by beat (no K-POP, ballads, lo-fi, classical…).
const DISCOVER_GENRES = [
  { id: 'house', label: '하우스', youtube: ['house music dj playlist', 'club house mix playlist'], soundcloud: ['soundcloud-the-peak', 'soundcloud-pulse'], keywords: /house|club|dance/i },
  { id: 'deephouse', label: '딥 하우스', youtube: ['deep house playlist', 'organic house playlist'], soundcloud: ['soundcloud-pulse'], keywords: /deep|organic|house/i },
  { id: 'techhouse', label: '테크 하우스', youtube: ['tech house playlist', 'tech house club playlist'], soundcloud: ['soundcloud-the-peak', 'soundcloud-pulse'], keywords: /tech|house|club/i },
  { id: 'techno', label: '테크노', youtube: ['techno playlist', 'peak time techno playlist'], soundcloud: ['soundcloud-pulse', 'soundcloud-the-peak'], keywords: /techno|rave|warehouse/i },
  { id: 'melodic', label: '멜로딕 테크노', youtube: ['melodic techno playlist', 'afterlife melodic techno playlist'], soundcloud: ['soundcloud-pulse'], keywords: /melodic|techno|progressive/i },
  { id: 'progressive', label: '프로그레시브', youtube: ['progressive house playlist', 'progressive trance playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /progressive|melodic/i },
  { id: 'trance', label: '트랜스', youtube: ['trance playlist', 'uplifting trance playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /trance|uplifting/i },
  { id: 'edm', label: '빅룸 · 페스티벌', youtube: ['big room edm playlist', 'edm festival playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /edm|festival|big ?room|electro/i },
  { id: 'dnb', label: '드럼앤베이스', youtube: ['drum and bass playlist', 'liquid drum and bass playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /drum|dnb|jungle|liquid/i },
  { id: 'dubstep', label: '덥스텝 · 베이스', youtube: ['dubstep playlist', 'bass house playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /dubstep|bass|riddim/i },
  { id: 'futurebass', label: '퓨처 베이스', youtube: ['future bass playlist', 'melodic dubstep playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /future|melodic|bass/i },
  { id: 'hardstyle', label: '하드스타일 · 하드 테크노', youtube: ['hardstyle playlist', 'hard techno playlist'], soundcloud: ['soundcloud-the-peak'], keywords: /hard|rave/i },
  { id: 'ukg', label: 'UK 개러지 · 브레이크', youtube: ['uk garage playlist', 'breakbeat playlist'], soundcloud: ['soundcloud-pulse'], keywords: /garage|ukg|break|2.?step/i },
  { id: 'afro', label: '아프로 하우스', youtube: ['afro house playlist', 'amapiano playlist'], soundcloud: ['soundcloud-pulse'], keywords: /afro|amapiano/i },
  { id: 'disco', label: '디스코 · 누디스코', youtube: ['nu disco playlist', 'disco house playlist'], soundcloud: ['soundcloud-pulse'], keywords: /disco|funk|house/i },
  { id: 'trap', label: '트랩 · 클럽 힙합', youtube: ['edm trap playlist', 'club hip hop dj playlist'], soundcloud: ['soundcloud-hustle'], keywords: /trap|club|hip.?hop/i }
];
const discoverCache = new Map();
const DISCOVER_TTL_MS = 6 * 60 * 60 * 1000;
function bestThumbnail(entry) {
  const thumbnails = (Array.isArray(entry.thumbnails) ? entry.thumbnails : []).filter(item => item?.url);
  thumbnails.sort((a, b) => (Number(a.width) || 0) - (Number(b.width) || 0));
  return safeThumbnailUrl(String(thumbnails.find(item => Number(item.width) >= 300)?.url || thumbnails.at(-1)?.url || entry.thumbnail || '')
    .replace(/-original\.(jpg|png)$/i, '-t300x300.$1'));
}
async function youtubePlaylists(query) {
  // sp=EgIQAw== limits the YouTube search to playlists.
  const entries = await flatList(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAw%253D%253D`, 12);
  return entries.filter(entry => String(entry.url || '').includes('list=') && !looksAiMade(entry.title, entry.channel, entry.uploader)).map(entry => {
    const id = String(entry.id || '');
    return {
      key: `youtube:${id}`, platform: 'YouTube', kind: id.startsWith('OLAK5uy_') ? 'album' : 'playlist',
      title: String(entry.title || '').slice(0, 200), owner: String(entry.channel || entry.uploader || '').trim().slice(0, 120),
      url: `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`, thumbnail: bestThumbnail(entry),
      count: Number(entry.playlist_count) || null
    };
  });
}
async function soundcloudCuratorSets(user) {
  const entries = await flatList(`https://soundcloud.com/${user}/sets`, 24);
  return entries.map(entry => {
    const url = [entry.webpage_url, entry.url].find(value => /^https:\/\/soundcloud\.com\/[^/]+\/sets\//.test(String(value || '')));
    if (!url || looksAiMade(entry.title)) return null;
    return {
      key: `soundcloud:${entry.id || url}`, platform: 'SoundCloud', kind: 'playlist',
      title: String(entry.title || url.split('/').pop().replace(/-/g, ' ')).slice(0, 200), owner: 'SoundCloud',
      url, thumbnail: bestThumbnail(entry), count: Number(entry.playlist_count || entry.track_count) || null
    };
  }).filter(Boolean);
}
async function buildDiscover(genre) {
  const [youtubeLists, soundcloudLists] = await Promise.all([
    Promise.all(genre.youtube.map(query => youtubePlaylists(query).catch(() => []))),
    Promise.all(genre.soundcloud.map(user => soundcloudCuratorSets(user).catch(() => [])))
  ]);
  let soundcloud = soundcloudLists.flat();
  if (genre.keywords) {
    const matching = soundcloud.filter(item => genre.keywords.test(item.title));
    soundcloud = matching.length ? matching : soundcloud.slice(0, 6);
  }
  const youtube = youtubeLists.flat();
  // Interleaved (YouTube, SoundCloud, ...) and without duplicates.
  const seen = new Set();
  const items = [];
  for (let index = 0; index < Math.max(youtube.length, soundcloud.length); index += 1) {
    for (const item of [youtube[index], soundcloud[index]]) {
      if (item && !seen.has(item.key)) {
        seen.add(item.key);
        items.push(item);
      }
    }
  }
  // SoundCloud sets listed flat have no artwork; oEmbed gives it (a few at a time).
  await Promise.all(items.filter(item => item.platform === 'SoundCloud' && !item.thumbnail).slice(0, 12).map(async item => {
    const data = await oembed('SoundCloud', item.url);
    if (!data) return;
    item.thumbnail = safeThumbnailUrl(String(data.thumbnail_url || '').replace(/-t500x500\./, '-t300x300.'));
    if (data.title && /sets/.test(item.url) && item.title === item.url.split('/').pop().replace(/-/g, ' ')) item.title = String(data.title).slice(0, 200);
  }));
  return items;
}
app.get('/api/discover/genres', (_req, res) => res.json({ genres: DISCOVER_GENRES.map(({ id, label }) => ({ id, label })) }));
app.get('/api/discover/genre/:id', async (req, res, next) => {
  try {
    const genre = DISCOVER_GENRES.find(item => item.id === req.params.id);
    if (!genre) return res.status(404).json({ error: '장르를 찾을 수 없습니다.' });
    let cached = discoverCache.get(genre.id);
    if (!cached || cached.expires < Date.now() || req.query.refresh === '1') {
      const promise = buildDiscover(genre);
      cached = { promise, expires: Date.now() + DISCOVER_TTL_MS };
      discoverCache.set(genre.id, cached);
      promise.then(items => { if (!items.length) discoverCache.delete(genre.id); }, () => discoverCache.delete(genre.id));
    }
    res.json({ genre: { id: genre.id, label: genre.label }, items: await cached.promise });
  } catch (error) { next(error); }
});
// Tracks of one playlist/album, for previewing before importing it.
const discoverListCache = new Map();
app.get('/api/discover/list', async (req, res, next) => {
  try {
    const validation = validateSourceUrl(String(req.query.url || ''));
    if (!validation.ok) return res.status(400).json({ error: validation.error });
    const cached = discoverListCache.get(validation.url);
    if (cached && cached.expires > Date.now()) return res.json(cached.data);
    const result = await runTool(YTDLP_BIN, ['--flat-playlist', '--dump-single-json', '--playlist-end', '500', '--no-warnings', '--ignore-errors', '--js-runtimes', 'node', validation.url], { timeoutMs: 180000 });
    const info = parseYtDlpJson(result.stdout);
    if (!info || !Array.isArray(info.entries)) return res.status(502).json({ error: '플레이리스트를 불러오지 못했습니다.' });
    const platform = platformFromInfo(info, validation.url);
    const tracks = info.entries.filter(entry => entry && typeof entry === 'object').map((entry, index) => {
      const item = normalizeMetadataEntry(entry, { sourceUrl: validation.url }, index, true);
      const preview = platform === 'YouTube' && item.sourceId ? `https://www.youtube.com/watch?v=${encodeURIComponent(item.sourceId)}` : item.sourceUrl;
      // Flat SoundCloud lists often carry only the track address: its path gives a readable title.
      const slug = String(preview || '').match(/^https:\/\/soundcloud\.com\/([^/]+)\/([^/?#]+)/);
      const fromSlug = text => decodeURIComponent(text).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
      const unknown = item.title.includes('정보를 확인할 수 없는');
      return {
        title: unknown ? (slug ? fromSlug(slug[2]) : `${index + 1}번 트랙`) : item.title,
        artist: item.artist || (unknown && slug ? fromSlug(slug[1]) : (platform === 'SoundCloud' ? '' : item.uploader)) || '', duration: item.duration, thumbnail: item.thumbnail,
        platform, url: preview
      };
    }).filter(track => track.url);
    const data = {
      title: String(info.title || '').slice(0, 200), owner: String(info.channel || info.uploader || '').slice(0, 120),
      platform, url: validation.url, thumbnail: bestThumbnail(info) || tracks.find(track => track.thumbnail)?.thumbnail || '',
      count: Number(info.playlist_count) || info.entries.length, tracks
    };
    discoverListCache.set(validation.url, { data, expires: Date.now() + DISCOVER_TTL_MS });
    for (const [key, value] of discoverListCache) if (value.expires < Date.now()) discoverListCache.delete(key);
    res.json(data);
  } catch (error) { next(error); }
});

/* ---------- Search (YouTube and SoundCloud at the same time) ----------
   Both platforms are searched in parallel and the results are interleaved: YouTube, SoundCloud, ... */
// Results are kept for 30 minutes, and each platform can be asked for on its own (?platform=youtube or
// soundcloud), so the page shows whichever answers first instead of waiting for both.
const searchCache = new Map();
const SEARCH_TTL_MS = 30 * 60 * 1000;
// How well a result matches the query: the share of query words found in title and artist, with a
// bonus when the whole query appears as written. Coarse buckets keep the platforms' own order within.
const searchWords = value => String(value || '').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function relevance(item, query) {
  const words = searchWords(query);
  if (!words.length) return 0;
  const haystack = `${item.title || ''} ${item.artist || item.name || ''}`.toLocaleLowerCase();
  const found = words.filter(word => haystack.includes(word)).length / words.length;
  const exact = haystack.replace(/[^\p{L}\p{N}]+/gu, '').includes(words.join('')) ? 1 : 0;
  return Math.round(found * 4) + exact;
}
function searchPlatform(query, platform) {
  const key = `${platform}|${query.toLocaleLowerCase()}`;
  const cached = searchCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise;
  const prefix = platform === 'YouTube' ? 'ytsearch' : 'scsearch';
  const promise = flatList(`${prefix}12:${query}`, 12)
    .then(entries => fillRecommendationDetails(entries.map(entry => recommendationFromEntry(entry, platform, { anyLength: true })).filter(Boolean)));
  searchCache.set(key, { promise, expires: Date.now() + SEARCH_TTL_MS });
  promise.then(items => { if (!items.length) searchCache.delete(key); }, () => searchCache.delete(key));
  if (searchCache.size > 500) for (const [entryKey, entry] of searchCache) if (entry.expires < Date.now()) searchCache.delete(entryKey);
  return promise;
}
app.get('/api/search', async (req, res, next) => {
  try {
    const query = String(req.query.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    if (!query) return res.status(400).json({ error: '검색어를 입력하세요.' });
    const wanted = String(req.query.platform || '').toLowerCase();
    const platforms = wanted === 'youtube' ? ['YouTube'] : wanted === 'soundcloud' ? ['SoundCloud'] : ['YouTube', 'SoundCloud'];
    const [first, second = []] = await Promise.all(platforms.map(platform => searchPlatform(query, platform).catch(() => [])));
    const merged = [];
    for (let index = 0; index < Math.max(first.length, second.length); index += 1) {
      if (first[index]) merged.push(first[index]);
      if (second[index]) merged.push(second[index]);
    }
    const items = merged.map((item, index) => ({ item, index, score: relevance(item, query) }))
      .sort((a, b) => b.score - a.score || a.index - b.index).map(entry => entry.item);
    const folder = folderById(String(req.query.folderId || ''));
    const known = folder ? folderKnown(folder) : null;
    res.json({ items: items.map(item => ({ ...item, inFolder: Boolean(known && isKnown(item, known)) })) });
  } catch (error) { next(error); }
});

/* ---------- Artist and album search, artist pages ----------
   Like a streaming service: artists (YouTube channels, SoundCloud accounts) and albums can be
   searched, and an artist page lists the artist's tracks and albums.
   - YouTube artists come from channel search; official albums from a channel's "Releases" tab
     (YouTube Music albums, OLAK5uy_ playlists) and from playlist search.
   - yt-dlp cannot search SoundCloud accounts, so SoundCloud artists are the uploaders of the tracks
     that match the query; their albums come from their /albums page.
   Results are kept for 30 minutes. Pictures missing from the listings come from oEmbed. */
const browseCache = new Map();
function cached(key, ttlMs, build) {
  const entry = browseCache.get(key);
  if (entry && entry.expires > Date.now()) return entry.promise;
  const promise = build();
  browseCache.set(key, { promise, expires: Date.now() + ttlMs });
  promise.catch(() => browseCache.delete(key));
  if (browseCache.size > 400) for (const [entryKey, value] of browseCache) if (value.expires < Date.now()) browseCache.delete(entryKey);
  return promise;
}
// oEmbed answers are remembered for a day; a slow one is given up after 3 s (pictures are optional).
const oembedCache = new Map();
function oembed(platform, url) {
  const key = `${platform}|${url}`;
  const hit = oembedCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const endpoint = platform === 'YouTube' ? 'https://www.youtube.com/oembed?format=json&url=' : 'https://soundcloud.com/oembed?format=json&url=';
  const promise = fetch(endpoint + encodeURIComponent(url), { signal: AbortSignal.timeout(3000) })
    .then(response => (response.ok ? response.json() : null))
    .catch(() => null);
  oembedCache.set(key, { promise, expires: Date.now() + 24 * 3600 * 1000 });
  promise.then(data => { if (!data) oembedCache.delete(key); });
  if (oembedCache.size > 3000) for (const [entryKey, value] of oembedCache) if (value.expires < Date.now() || oembedCache.size > 2500) oembedCache.delete(entryKey);
  return promise;
}
async function fillPictures(items, limit = 16) {
  await Promise.all(items.filter(item => !item.thumbnail).slice(0, limit).map(async item => {
    const data = await oembed(item.platform, item.url);
    item.thumbnail = safeThumbnailUrl(String(data?.thumbnail_url || '').replace(/-t500x500\./, '-t300x300.'));
  }));
  return items;
}
const sameName = (a, b) => String(a || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === String(b || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
async function youtubeArtists(query) {
  const entries = await flatList(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAg%253D%253D`, 10);
  const seen = new Set();
  const artists = [];
  for (const entry of entries) {
    const id = String(entry.id || '');
    if (!/^UC[\w-]{20,}$/.test(id)) continue;
    const name = String(entry.title || entry.channel || '').trim();
    if (looksAiMade(name, entry.description)) continue;
    // "Name - Topic" and "NameVEVO" are extra channels of the same artist (same picture).
    const thumbnail = bestThumbnail(entry);
    if (/ - Topic$/i.test(name) || (thumbnail && seen.has(thumbnail))) continue;
    if (thumbnail) seen.add(thumbnail);
    artists.push({
      key: `youtube:${id}`, platform: 'YouTube', name: name.slice(0, 120), url: `https://www.youtube.com/channel/${id}`,
      thumbnail: thumbnail.startsWith('//') ? `https:${thumbnail}` : thumbnail, followers: Number(entry.channel_follower_count) || null
    });
  }
  return artists.slice(0, 6);
}
async function soundcloudArtists(query) {
  const entries = await flatList(`scsearch24:${query}`, 24);
  const byUser = new Map();
  for (const entry of entries) {
    const url = String(entry.uploader_url || '').replace(/\/$/, '');
    if (!/^https:\/\/soundcloud\.com\/[^/]+$/.test(url) || looksAiMade(entry.uploader, entry.title)) continue;
    const current = byUser.get(url) || { url, name: String(entry.uploader || url.split('/').pop()).slice(0, 120), count: 0, thumbnail: '' };
    current.count += 1;
    current.thumbnail ||= bestThumbnail(entry);
    byUser.set(url, current);
  }
  // Accounts named like the query first, then the ones with the most matching tracks.
  const artists = [...byUser.values()]
    .sort((a, b) => Number(sameName(b.name, query)) - Number(sameName(a.name, query)) || b.count - a.count)
    .slice(0, 6)
    .map(artist => ({ key: `soundcloud:${artist.url}`, platform: 'SoundCloud', name: artist.name, url: artist.url, thumbnail: '', trackThumbnail: artist.thumbnail, followers: null }));
  // The account picture (oEmbed of the profile); a track cover when there is none.
  await Promise.all(artists.map(async artist => {
    const data = await oembed('SoundCloud', artist.url);
    artist.thumbnail = safeThumbnailUrl(String(data?.thumbnail_url || '')) || safeThumbnailUrl(artist.trackThumbnail);
    delete artist.trackThumbnail;
  }));
  return artists;
}
function albumFromEntry(entry, platform, owner = '') {
  const id = String(entry.id || '');
  if (looksAiMade(entry.title, entry.channel, entry.uploader, entry.description)) return null;
  if (platform === 'YouTube') {
    const list = id || (String(entry.url || '').match(/[?&]list=([\w-]+)/) || [])[1];
    if (!list) return null;
    return { key: `youtube:${list}`, platform, kind: list.startsWith('OLAK5uy_') ? 'album' : 'playlist', title: String(entry.title || '').slice(0, 200),
      owner: String(entry.channel || entry.uploader || owner).replace(/ - Topic$/i, '').trim().slice(0, 120),
      url: `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`, thumbnail: bestThumbnail(entry), count: Number(entry.playlist_count) || null };
  }
  const url = [entry.webpage_url, entry.url].find(value => /^https:\/\/soundcloud\.com\/[^/]+\/sets\//.test(String(value || '')));
  if (!url) return null;
  return { key: `soundcloud:${entry.id || url}`, platform, kind: 'album', title: String(entry.title || url.split('/').pop().replace(/-/g, ' ')).slice(0, 200),
    owner: owner || String(entry.uploader || '').slice(0, 120), url, thumbnail: bestThumbnail(entry), count: Number(entry.playlist_count || entry.track_count) || null };
}
async function youtubeReleases(channelUrl, owner, limit = 24) {
  const entries = await flatList(`${channelUrl}/releases`, limit).catch(() => []);
  return entries.map(entry => albumFromEntry(entry, 'YouTube', owner)).filter(Boolean).map(album => ({ ...album, kind: 'album' }));
}
async function soundcloudAlbums(userUrl, owner, limit = 24) {
  const entries = await flatList(`${userUrl}/albums`, limit).catch(() => []);
  return entries.map(entry => albumFromEntry(entry, 'SoundCloud', owner)).filter(Boolean);
}
async function searchAlbums(query) {
  const [playlists, ytArtists, scArtists] = await Promise.all([
    flatList(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAw%253D%253D`, 16).catch(() => []),
    cached(`artists|yt|${query.toLocaleLowerCase()}`, SEARCH_TTL_MS, () => youtubeArtists(query)).catch(() => []),
    cached(`artists|sc|${query.toLocaleLowerCase()}`, SEARCH_TTL_MS, () => soundcloudArtists(query)).catch(() => [])
  ]);
  // Releases of the artist that matches the query best (by name, else the first result).
  const ytArtist = ytArtists.find(artist => sameName(artist.name, query)) || ytArtists[0];
  const scArtist = scArtists.find(artist => sameName(artist.name, query)) || scArtists[0];
  const [releases, scAlbums] = await Promise.all([
    ytArtist ? youtubeReleases(ytArtist.url, ytArtist.name, 16) : [],
    scArtist ? soundcloudAlbums(scArtist.url, scArtist.name, 12) : []
  ]);
  const searched = playlists.map(entry => albumFromEntry(entry, 'YouTube')).filter(Boolean)
    .sort((a, b) => Number(b.kind === 'album') - Number(a.kind === 'album'));
  const seen = new Set();
  const items = [];
  for (const album of [...searched.filter(item => item.kind === 'album'), ...releases, ...scAlbums, ...searched.filter(item => item.kind !== 'album')]) {
    if (seen.has(album.key)) continue;
    seen.add(album.key);
    items.push(album);
  }
  return fillPictures(items.slice(0, 30), 30);
}
app.get('/api/search/artists', async (req, res, next) => {
  try {
    const query = String(req.query.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    if (!query) return res.status(400).json({ error: '검색어를 입력하세요.' });
    // Like song search, each platform can be asked for on its own (?platform=youtube or soundcloud).
    const wanted = String(req.query.platform || '').toLowerCase();
    const [youtube, soundcloud] = await Promise.all([
      wanted === 'soundcloud' ? [] : cached(`artists|yt|${query.toLocaleLowerCase()}`, SEARCH_TTL_MS, () => youtubeArtists(query)).catch(() => []),
      wanted === 'youtube' ? [] : cached(`artists|sc|${query.toLocaleLowerCase()}`, SEARCH_TTL_MS, () => soundcloudArtists(query)).catch(() => [])
    ]);
    const items = [];
    for (let index = 0; index < Math.max(youtube.length, soundcloud.length); index += 1) {
      if (youtube[index]) items.push(youtube[index]);
      if (soundcloud[index]) items.push(soundcloud[index]);
    }
    res.json({ items });
  } catch (error) { next(error); }
});
app.get('/api/search/albums', async (req, res, next) => {
  try {
    const query = String(req.query.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    if (!query) return res.status(400).json({ error: '검색어를 입력하세요.' });
    res.json({ items: await cached(`albums|${query.toLocaleLowerCase()}`, SEARCH_TTL_MS, () => searchAlbums(query)) });
  } catch (error) { next(error); }
});
// Artist page: the artist's tracks (newest first, as the platforms list them) and albums.
function artistPageUrl(raw) {
  const validation = validateSourceUrl(String(raw || ''));
  if (!validation.ok) return null;
  const url = new URL(validation.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (/youtube\.com$/.test(url.hostname) && parts[0] === 'channel' && /^UC[\w-]{20,}$/.test(parts[1] || '')) {
    return { platform: 'YouTube', url: `https://www.youtube.com/channel/${parts[1]}` };
  }
  if (/youtube\.com$/.test(url.hostname) && /^@[\w.-]+$/.test(parts[0] || '')) return { platform: 'YouTube', url: `https://www.youtube.com/${parts[0]}` };
  if (/(^|\.)soundcloud\.com$/.test(url.hostname) && parts.length >= 1 && !/^(search|discover|charts|stream)$/.test(parts[0])) {
    return { platform: 'SoundCloud', url: `https://soundcloud.com/${parts[0]}` };
  }
  return null;
}
async function buildArtist({ platform, url }) {
  const tracksUrl = platform === 'YouTube' ? `${url}/videos` : `${url}/tracks`;
  const [tracksResult, albums, profile] = await Promise.all([
    runTool(YTDLP_BIN, ['--flat-playlist', '--dump-single-json', '--playlist-end', '60', '--no-warnings', '--ignore-errors', '--js-runtimes', 'node', tracksUrl], { timeoutMs: 90000 }),
    platform === 'YouTube' ? youtubeReleases(url, '', 30) : soundcloudAlbums(url, '', 30),
    oembed(platform === 'YouTube' ? 'YouTube' : 'SoundCloud', url)
  ]);
  const info = parseYtDlpJson(tracksResult.stdout) || {};
  const name = String(info.channel || info.uploader || profile?.author_name || profile?.title || info.title || '')
    .replace(/ - (Videos|Tracks)$/i, '').replace(/ \((Tracks)\)$/i, '').trim().slice(0, 120);
  const tracks = (Array.isArray(info.entries) ? info.entries : [])
    .map(entry => recommendationFromEntry(entry, platform, { anyLength: true }))
    .filter(Boolean)
    .map(track => ({ ...track, artist: track.artist || name }));
  for (const album of albums) album.owner ||= name;
  const thumbnail = safeThumbnailUrl(String(profile?.thumbnail_url || '')) || bestThumbnail(info);
  await Promise.all([fillRecommendationDetails(tracks.slice(0, 24)), fillPictures(albums, 30)]);
  return {
    platform, url, name: name || '아티스트', thumbnail: thumbnail.startsWith('//') ? `https:${thumbnail}` : thumbnail,
    followers: Number(info.channel_follower_count) || null, tracksUrl, tracks, albums
  };
}
app.get('/api/artist', async (req, res, next) => {
  try {
    const target = artistPageUrl(req.query.url);
    if (!target) return res.status(400).json({ error: 'YouTube 채널 또는 SoundCloud 아티스트 주소가 아닙니다.' });
    res.json(await cached(`artist|${target.url}`, SEARCH_TTL_MS, () => buildArtist(target)));
  } catch (error) { next(error); }
});

/* ---------- Preview (listen to a recommendation without adding it) ----------
   The platform's stream URLs cannot be fetched outside yt-dlp (YouTube answers 403), so yt-dlp
   downloads the audio into a temporary folder and it is served from there, with seeking. Nothing is
   added to the library; temporary files are removed 30 minutes after they were last played. */
const PREVIEW_DIR = path.join(TMP_DIR, 'previews');
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const PREVIEW_TYPES = { '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.mp3': 'audio/mpeg', '.webm': 'audio/webm', '.opus': 'audio/ogg', '.ogg': 'audio/ogg' };
const previewCache = new Map();
fs.rmSync(PREVIEW_DIR, { recursive: true, force: true });
fs.mkdirSync(PREVIEW_DIR, { recursive: true });
function sweepPreviews() {
  for (const [key, entry] of previewCache) {
    if (entry.lastUsed + PREVIEW_TTL_MS > Date.now()) continue;
    previewCache.delete(key);
    void fsp.rm(entry.dir, { recursive: true, force: true }).catch(() => {});
  }
}
setInterval(sweepPreviews, 5 * 60 * 1000).unref();
/* Previews start as soon as possible: yt-dlp writes the file as it downloads (--no-part, no fixups)
   and a request for a preview still downloading gets the part that exists and then the rest as it
   arrives. Downloads run at most PREVIEW_PARALLEL at a time; one somebody presses play on jumps the queue,
   prefetches (hovered items, the first results of a list) wait their turn. */
const PREVIEW_PARALLEL = 4;
let previewRunning = 0;
const previewWaiting = [];
function previewSlot(entry, priority) {
  return new Promise(resolve => {
    if (previewRunning < PREVIEW_PARALLEL) {
      previewRunning += 1;
      return resolve();
    }
    entry.startNow = resolve;
    if (priority) previewWaiting.unshift(resolve);
    else previewWaiting.push(resolve);
  });
}
function releasePreviewSlot() {
  const next = previewWaiting.shift();
  if (next) next();
  else previewRunning -= 1;
}
function previewFileIn(dir) {
  return fsp.readdir(dir).then(names => names.find(name => name.startsWith('preview.') && PREVIEW_TYPES[path.extname(name).toLowerCase()]) || null).catch(() => null);
}
function resolvePreview(sourceUrl, { priority = false } = {}) {
  const cached = previewCache.get(sourceUrl);
  if (cached) {
    cached.lastUsed = Date.now();
    // Asked to play while still waiting for a download slot: move to the front.
    if (priority && cached.startNow && previewWaiting.includes(cached.startNow)) {
      previewWaiting.splice(previewWaiting.indexOf(cached.startNow), 1);
      previewWaiting.unshift(cached.startNow);
    }
    return cached;
  }
  const dir = path.join(PREVIEW_DIR, uid());
  const entry = { dir, lastUsed: Date.now(), settled: false, startNow: null, promise: null };
  entry.promise = (async () => {
    await previewSlot(entry, priority);
    entry.startNow = null;
    try {
      await fsp.mkdir(dir, { recursive: true });
      const result = await runTool(YTDLP_BIN, ['--no-playlist', '--no-warnings', '--no-part', '--fixup', 'never', '--js-runtimes', 'node',
        '--retries', '5', '--fragment-retries', '5', ...(await cookieArgs(dir)),
        '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio/best', '--max-filesize', '200M',
        '-o', path.join(dir, 'preview.%(ext)s'), sourceUrl], { timeoutMs: 240000 });
      const name = await previewFileIn(dir);
      if (!name || result.code !== 0) throw new Error(friendlyDownloadError(result.stderr.split(/\r?\n/).reverse().find(line => /ERROR/.test(line)) || '미리듣기를 불러오지 못했습니다.'));
      return { filePath: path.join(dir, name), type: PREVIEW_TYPES[path.extname(name).toLowerCase()] };
    } finally {
      entry.settled = true;
      releasePreviewSlot();
    }
  })();
  previewCache.set(sourceUrl, entry);
  entry.promise.catch(() => {
    if (previewCache.get(sourceUrl) === entry) previewCache.delete(sourceUrl);
    void fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return entry;
}
function discardPreview(sourceUrl) {
  const entry = previewCache.get(sourceUrl);
  if (!entry) return;
  previewCache.delete(sourceUrl);
  if (entry.startNow && previewWaiting.includes(entry.startNow)) {
    // Never started: give its place back without downloading.
    previewWaiting.splice(previewWaiting.indexOf(entry.startNow), 1);
    entry.startNow();
  }
  void entry.promise.catch(() => {}).finally(() => fsp.rm(entry.dir, { recursive: true, force: true }).catch(() => {}));
}
// The audio of the shown recommendations is fetched as soon as they are shown, so a preview starts at
// once. A new batch (refresh) deletes the previous batch's files.
function prefetchPreviews(previous, items) {
  for (const item of previous) if (!items.some(other => other.url === item.url)) discardPreview(item.url);
  for (const item of items) resolvePreview(item.url).promise.catch(() => {});
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// Sends a preview file that is still being written: what exists now, then the rest as it arrives.
async function streamGrowingFile(req, res, entry, filePath, type) {
  res.status(200);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Accept-Ranges', 'none');
  let closed = false;
  req.on('close', () => { closed = true; });
  const handle = await fsp.open(filePath, 'r');
  let position = 0;
  try {
    while (!closed) {
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead) {
        position += bytesRead;
        // Waits for the connection to take more (or to close); the other listener is removed each time.
        if (!res.write(buffer.subarray(0, bytesRead))) {
          await new Promise(resolve => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done);
            res.once('close', done);
          });
        }
        continue;
      }
      if (entry.settled) {
        // Written completely: one more read catches the last bytes.
        const last = await handle.read(buffer, 0, buffer.length, position);
        if (!last.bytesRead) break;
        position += last.bytesRead;
        res.write(buffer.subarray(0, last.bytesRead));
        continue;
      }
      await wait(120);
    }
  } finally {
    await handle.close().catch(() => {});
    res.end();
  }
}
app.get('/api/preview/prefetch', (req, res) => {
  const validation = validateSourceUrl(String(req.query.url || ''));
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  resolvePreview(validation.url).promise.catch(() => {});
  res.status(204).end();
});
app.get('/api/preview', async (req, res, next) => {
  try {
    const validation = validateSourceUrl(String(req.query.url || ''));
    if (!validation.ok) return res.status(400).json({ error: validation.error });
    const entry = resolvePreview(validation.url, { priority: true });
    // Wait until the download has produced enough to start playing (or has finished).
    let name = null;
    for (let tries = 0; tries < 2000 && !entry.settled; tries += 1) {
      name = await previewFileIn(entry.dir);
      if (name && (await fsp.stat(path.join(entry.dir, name)).then(stat => stat.size, () => 0)) >= 96 * 1024) break;
      await wait(100);
    }
    if (!entry.settled && name) return await streamGrowingFile(req, res, entry, path.join(entry.dir, name), PREVIEW_TYPES[path.extname(name).toLowerCase()]);
    const preview = await entry.promise;
    res.type(preview.type);
    res.sendFile(preview.filePath, { headers: { 'Cache-Control': 'no-store' } }, error => {
      if (error && !res.headersSent) res.status(error.status || 500).json({ error: '미리듣기를 불러오지 못했습니다.' });
    });
  } catch (error) {
    if (!res.headersSent) res.status(502).json({ error: error.message || '미리듣기를 불러오지 못했습니다.' });
    else next(error);
  }
});

app.get('/api/folders/:id', (req, res) => {
  const folder = folderById(req.params.id);
  if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
  queueMissingGrids(folder);
  const files = sortedFolderFiles(folder).map(publicFile);
  const tasks = state.tasks.filter(task => task.folderId === folder.id);
  res.json({
    folder: publicFolder(folder, req), files,
    // Queue order: the order the links were given, which is also the order they are downloaded in.
    activeTasks: tasks.filter(task => activeTask(task) && !task.failedTrackId).map(publicTask),
    failedTracks: folderFailedTracks(folder.id)
      .sort((a, b) => (Number(a.batchSeq) || 0) - (Number(b.batchSeq) || 0) || (a.playlistIndex ?? 1e9) - (b.playlistIndex ?? 1e9) || a.createdAt.localeCompare(b.createdAt))
      .map(publicFailedTrack)
  });
});

app.post('/api/folders/:id/links', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const links = String(req.body?.links || '').split(/[\r\n]+/).map(link => link.trim()).filter(Boolean);
    if (!links.length) return res.status(400).json({ error: '링크를 한 개 이상 입력하세요.' });
    const mode = sourceMode(req.body?.mode);
    const validated = links.map((link, index) => ({ index, result: validateSourceUrl(link, { allowNcs: true }) }));
    const invalid = validated.filter(item => !item.result.ok);
    if (invalid.length) return res.status(400).json({ error: invalid.map(item => `${item.index + 1}번째 링크: ${item.result.error}`).join('\n') });
    const created = validated.map(item => ({
      batchSeq: nextSeq(),
      id: uid(), folderId: folder.id, type: 'link', sourceUrl: item.result.url, mode,
      status: 'queued', progress: 0, message: '대기 중', error: '', logTail: '',
      createdAt: nowIso(), updatedAt: nowIso(), resultCount: 0, duplicateCount: 0
    }));
    state.tasks.push(...created);
    await persistState();
    for (const task of created) enqueue(task);
    res.status(202).json({ ok: true, count: created.length, tasks: created.map(publicTask) });
  } catch (error) { next(error); }
});

// A name and size alone do not establish that a file is already stored.
function uploadSignature(name, size) { return `${String(name || '').normalize('NFC')}:${Number(size) || 0}`; }
app.post('/api/folders/:id/uploads/check', (req, res) => {
  const folder = folderById(req.params.id);
  if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
  if (!requireFolderEdit(req, res, folder)) return;
  const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 5000) : [];
  const known = new Set(folderFiles(folder.id).flatMap(file => [file.hash, file.uploadSha256]).filter(Boolean));
  res.json({ existing: files.map((item, index) => known.has(item?.sha256) ? index : -1).filter(index => index >= 0) });
});
// Parallel requests of one upload share its add batch, and each says where its files start in the
// upload, so the mixset keeps the order of the upload whichever request finishes first.
const uploadBatches = new Map();
function uploadBatchSeq(key) {
  if (!key) return nextSeq();
  for (const [name, entry] of uploadBatches) if (Date.now() - entry.at > 6 * 3600000) uploadBatches.delete(name);
  if (!uploadBatches.has(key)) uploadBatches.set(key, { seq: nextSeq(), at: Date.now() });
  return uploadBatches.get(key).seq;
}
/* Uploaded files are stored in the background (hash, tags, embedded cover, duplicate check), up to eight
   at a time (half the CPU cores), so an upload request is answered as soon as its bytes are on disk and the next one starts at once.
   Each upload (its id, shared by its parallel requests) keeps a tally the browser reads when it is done. */
const UPLOAD_CONCURRENCY = Math.max(4, Math.min(8, Math.floor(os.cpus().length / 2)));
const uploadQueue = [];
const uploadPending = new Map(); // folder id -> files waiting or being stored
const uploadTallies = new Map(); // upload id -> { added, duplicates, skipped, errors, pending, at }
let uploadWorkers = 0;
function uploadTally(uploadId) {
  if (!uploadTallies.has(uploadId)) uploadTallies.set(uploadId, { added: 0, duplicates: 0, skipped: 0, errors: [], pending: 0, at: Date.now() });
  return uploadTallies.get(uploadId);
}
function queueUpload(job) {
  uploadQueue.push(job);
  uploadPending.set(job.folderId, (uploadPending.get(job.folderId) || 0) + 1);
  uploadTally(job.uploadId).pending += 1;
  pumpUploads();
}
function pumpUploads() {
  while (uploadWorkers < UPLOAD_CONCURRENCY && uploadQueue.length) {
    const job = uploadQueue.shift();
    uploadWorkers += 1;
    void storeUpload(job).finally(() => {
      uploadWorkers -= 1;
      uploadPending.set(job.folderId, Math.max(0, (uploadPending.get(job.folderId) || 1) - 1));
      const tally = uploadTally(job.uploadId);
      tally.pending = Math.max(0, tally.pending - 1);
      tally.at = Date.now();
      schedulePersist();
      pumpUploads();
    });
  }
  // Tallies of finished uploads are dropped after an hour.
  for (const [id, tally] of uploadTallies) if (!tally.pending && Date.now() - tally.at > 3600000) uploadTallies.delete(id);
}
async function storeUpload({ item, folderId, uploadId, batch, index }) {
  const tally = uploadTally(uploadId);
  try {
    if (!folderById(folderId)) throw new Error('믹셋이 없어졌습니다.');
    if (/\.zip$/i.test(item.originalname || '')) {
      let next = index - 1;
      const result = await extractZipAudio(item.path, folderId, { batchSeq: batch, next: () => ++next });
      tally.added += result.added;
      tally.duplicates += result.duplicates;
      tally.skipped += result.skipped;
    } else {
      const result = await storeAudioFile(item.path, folderId, item.originalname, 'upload', {
        batchSeq: batch, playlistIndex: index, uploadSignature: uploadSignature(item.originalname, item.size),
        verifiedUploadHash: item.verifiedUploadHash, replace: item.replace
      });
      tally.fileId = result.file.id;
      tally.serverSha256 = result.file.hash;
      tally.audioHash = result.file.audioHash;
      if (result.duplicate) tally.duplicates += 1;
      else tally.added += 1;
    }
  } catch (error) {
    tally.errors.push(`${path.basename(item.originalname || '파일')}: ${error.message || '처리 실패'}`);
  } finally {
    await fsp.rm(item.path, { force: true }).catch(() => {});
  }
}
/* ---------- Desktop app: sync ----------
   The desktop app keeps mixsets as folders on the user's computer and syncs them with the server:
   - GET  /api/folders/:id/manifest       the mixset's files (name, size, SHA-256, length) for comparing;
   - POST /api/folders/:id/upload-sessions  start or resume one file's upload: { name, size, sha256? } →
       { duplicate, fileId } when the declared SHA-256 is already stored, else { id, offset };
   - PUT  /api/upload-sessions/:id?offset=n  the next bytes (raw body, any size), appended at `offset`;
   - POST /api/upload-sessions/:id/complete { sha256 } checks size and SHA-256, then queues storage.
     The upload tally confirms storage and returns the resulting file ID.
   A session's id comes from the mixset, name, size and hash, and its bytes wait in a temporary file under
   that id, so an interrupted upload resumes where it stopped, even after the server restarted. Several
   files upload in parallel, each as one streamed request (no multipart, no per-file copy in memory). */
const SESSION_DIR = path.join(UPLOAD_TMP_DIR, 'sessions');
fs.mkdirSync(SESSION_DIR, { recursive: true });
const uploadSessions = new Map(); // id -> { folderId, name, size, sha256, path, busy }
function sessionId(folderId, name, size, sha256, replace) {
  const target = replace ? `\n${replace.fileId}\n${replace.base}` : '';
  return crypto.createHash('sha1').update(`${folderId}\n${name}\n${size}${sha256 ? `\n${sha256}` : ''}${target}`).digest('hex');
}
app.get('/api/folders/:id/manifest', (req, res) => {
  const folder = folderById(req.params.id);
  if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
  const files = sortedFolderFiles(folder);
  const rekordboxRevision = crypto.createHash('sha256').update(JSON.stringify([
    folder.name, files.map(file => [file.id, file.hash, rekordboxTrack(file), file.hotCues || []])
  ])).digest('hex');
  res.json({
    folder: { id: folder.id, name: folder.name },
    rekordboxRevision,
    supportsAudioReplace: true,
    files: files.map(file => ({
      id: file.id, name: file.name, size: file.size, sha256: file.hash || '', duration: Number(file.duration) || 0,
      title: file.title || '', artist: file.artist || '', tags: trackTags(file), coverUrl: trackCoverUrl(file),
      uploadSignature: file.uploadSignature || '', uploadSha256: file.uploadSha256 || '', audioHash: file.audioHash || '',
      serato: /\.mp3$/i.test(file.name) ? seratoRevisions(file) : undefined,
      analyzing: analysisRunningIds.has(file.id) || analysisQueue.includes(file.id), createdAt: file.createdAt
    }))
  });
});
app.post('/api/folders/:id/upload-sessions', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const name = String(req.body?.name || '').normalize('NFC').trim();
    const size = Number(req.body?.size);
    const sha256 = String(req.body?.sha256 || '').toLowerCase();
    if (!name || name.length > 240 || /[\u0000-\u001f/\\]/.test(name) || !isAudioName(name) && !/\.zip$/i.test(name)) return res.status(400).json({ error: '올릴 수 없는 파일 이름입니다.' });
    if (!Number.isInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) return res.status(400).json({ error: '파일 크기가 올바르지 않습니다.' });
    if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) return res.status(400).json({ error: 'SHA-256 형식이 올바르지 않습니다.' });
    let replace;
    let same;
    if (req.body?.replace !== undefined) {
      const { fileId, base } = req.body.replace || {};
      if (!sha256 || typeof fileId !== 'string' || !/^[0-9a-f]{64}$/.test(base || '') || !isAudioName(name)) {
        return res.status(400).json({ error: '교체할 곡과 파일 버전을 확인할 수 없습니다.' });
      }
      replace = { fileId, base };
      let result;
      try { result = checkAudioReplacement(folder.id, replace, sha256); }
      catch (error) {
        if (!error.status) throw error;
        return res.status(error.status).json({ error: error.message });
      }
      if (result.duplicate) same = result.file;
    } else same = sha256 && folderFiles(folder.id).find(file => file.hash === sha256 || file.uploadSha256 === sha256);
    if (same) return res.json({ duplicate: true, fileId: same.id, sha256, serverSha256: same.hash, audioHash: same.audioHash });
    if (!hasStorageCapacity(size)) return res.status(507).json({ error: '서버 저장 공간이 부족합니다.' });
    const id = sessionId(folder.id, name, size, sha256, replace);
    const filePath = path.join(SESSION_DIR, id);
    const offset = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    if (!uploadSessions.has(id)) uploadSessions.set(id, { folderId: folder.id, name, size, sha256, replace, path: filePath, busy: false });
    res.json({ id, offset: Math.min(offset, size) });
  } catch (error) { next(error); }
});
app.put('/api/upload-sessions/:id', async (req, res) => {
  const session = uploadSessions.get(String(req.params.id));
  if (!session) return res.status(404).json({ error: '업로드 세션이 없습니다. 다시 시작하세요.' });
  const current = fs.existsSync(session.path) ? fs.statSync(session.path).size : 0;
  const offset = Number(req.query.offset);
  // The client sends from where the server is; anything else is answered with the right offset.
  if (session.busy || offset !== current) return res.status(409).json({ error: '오프셋이 맞지 않습니다.', offset: current });
  session.busy = true;
  try {
    let received = current;
    const limit = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length;
        if (received > session.size) return callback(new Error('파일이 선언한 크기보다 큽니다.'));
        return callback(null, chunk);
      }
    });
    await pipeline(req, limit, fs.createWriteStream(session.path, { flags: 'a' }));
    res.json({ offset: received });
  } catch (error) {
    const offsetNow = fs.existsSync(session.path) ? fs.statSync(session.path).size : 0;
    if (!res.headersSent) res.status(400).json({ error: error.message || '전송이 끊겼습니다.', offset: offsetNow });
  } finally {
    session.busy = false;
  }
});
app.post('/api/upload-sessions/:id/complete', async (req, res, next) => {
  let locked;
  try {
    const id = String(req.params.id);
    const session = uploadSessions.get(id);
    if (!session) return res.status(404).json({ error: '업로드 세션이 없습니다.' });
    const size = fs.existsSync(session.path) ? fs.statSync(session.path).size : 0;
    if (session.busy || size !== session.size) return res.status(409).json({ error: '아직 다 받지 못했습니다.', offset: size });
    const supplied = String(req.body?.sha256 || '').toLowerCase();
    if (supplied && (!/^[0-9a-f]{64}$/.test(supplied) || (session.sha256 && supplied !== session.sha256))) return res.status(400).json({ error: '업로드의 SHA-256이 일치하지 않습니다.' });
    const expected = session.sha256 || supplied;
    session.busy = true;
    locked = session;
    const hash = await hashFile(session.path);
    if (expected && hash !== expected) {
      await fsp.rm(session.path, { force: true });
      uploadSessions.delete(id);
      return res.status(422).json({ error: '받은 파일이 손상되었습니다. 처음부터 다시 올립니다.', offset: 0 });
    }
    // From here on it is an ordinary upload (tags, cover, duplicates, analysis): the upload queue stores it.
    const stored = path.join(UPLOAD_TMP_DIR, uid());
    await fsp.rename(session.path, stored);
    uploadSessions.delete(id);
    const uploadId = String(req.body?.uploadId || '').slice(0, 64) || uid();
    const batchId = String(req.body?.batchId || uploadId).slice(0, 64);
    const index = Math.max(0, Math.min(1e9, Number(req.body?.index) || 0)) * 1000 + 1;
    queueUpload({ item: { path: stored, originalname: session.name, size, verifiedUploadHash: hash, replace: session.replace }, folderId: session.folderId, uploadId, batch: uploadBatchSeq(batchId), index });
    res.status(202).json({ ok: true, uploadId });
  } catch (error) { next(error); } finally {
    if (locked) locked.busy = false;
  }
});
// Leftover session files (abandoned uploads) are removed after two days.
setInterval(() => {
  for (const name of fs.readdirSync(SESSION_DIR)) {
    const filePath = path.join(SESSION_DIR, name);
    try { if (Date.now() - fs.statSync(filePath).mtimeMs > 2 * 86400000) fs.rmSync(filePath, { force: true }); } catch { /* gone */ }
  }
}, 3600000).unref();
// The rekordbox fragment for the desktop app, which writes rekordbox.xml itself.
app.get('/api/folders/:id/rekordbox-fragment', (req, res) => {
  const folder = folderById(req.params.id);
  if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
  const tracks = sortedFolderFiles(folder).map(file => ({ ...rekordboxTrack(file), cues: exportTrackData(file).cues }));
  res.type('text/plain; charset=utf-8').send(rekordboxFragment(tracks, folder.name));
});

/* ---------- Desktop app: releases ----------
   The latest desktop release on GitHub (MIXET_APP_REPO = owner/name), for the download button: version,
   notes and the installer for each system. Cached for ten minutes; a newer release shows up by itself. */
const APP_REPO = String(process.env.MIXET_APP_REPO || '').trim();
let appRelease = { at: 0, data: null };
app.get('/api/app/release', async (_req, res) => {
  if (!/^[\w.-]+\/[\w.-]+$/.test(APP_REPO)) return res.json({ available: false, reason: 'MIXET_APP_REPO가 설정되지 않았습니다.' });
  if (appRelease.data && Date.now() - appRelease.at < 600000) return res.json(appRelease.data);
  try {
    const response = await fetch(`https://api.github.com/repos/${APP_REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'mixet' }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    const release = await response.json();
    const assets = (release.assets || []).map(asset => ({ name: asset.name, url: asset.browser_download_url, size: asset.size }));
    const pick = test => assets.find(asset => test(asset.name.toLowerCase())) || null;
    appRelease = {
      at: Date.now(),
      data: {
        available: true, version: String(release.tag_name || '').replace(/^desktop-v|^v/, ''), name: release.name || '', notes: release.body || '',
        publishedAt: release.published_at, page: release.html_url,
        windows: pick(name => name.endsWith('.exe') && !name.includes('blockmap')),
        macArm: pick(name => name.endsWith('.dmg') && name.includes('arm64')),
        macIntel: pick(name => name.endsWith('.dmg') && !name.includes('arm64'))
      }
    };
    res.json(appRelease.data);
  } catch (error) {
    res.json(appRelease.data || { available: false, reason: `릴리스 정보를 가져오지 못했습니다 (${error.message}).` });
  }
});

app.get('/api/uploads/:id', (req, res) => {
  const tally = uploadTallies.get(String(req.params.id));
  if (!tally) return res.status(404).json({ error: '업로드를 찾을 수 없습니다.' });
  res.json({ added: tally.added, duplicates: tally.duplicates, skipped: tally.skipped, errors: tally.errors.slice(0, 50), pending: tally.pending,
    fileId: tally.fileId, serverSha256: tally.serverSha256, audioHash: tally.audioHash });
});
app.post('/api/folders/:id/uploads', (req, res, next) => {
  upload.array('files', MAX_UPLOAD_FILES)(req, res, async uploadError => {
    const uploadedFiles = req.files || [];
    try {
      if (uploadError) throw uploadError;
      const folder = folderById(req.params.id);
      if (!folder) {
        await Promise.all(uploadedFiles.map(file => fsp.rm(file.path, { force: true }).catch(() => {})));
        return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
      }
      if (!requireFolderEdit(req, res, folder)) {
        await Promise.all(uploadedFiles.map(file => fsp.rm(file.path, { force: true }).catch(() => {})));
        return;
      }
      if (!uploadedFiles.length) return res.status(400).json({ error: '업로드할 음원 또는 ZIP 파일을 선택하세요.' });
      const uploadId = String(req.body?.uploadId || '').slice(0, 64) || uid();
      const uploadBatch = uploadBatchSeq(uploadId);
      // Each file of the upload has room for 1000 entries (a ZIP's tracks).
      let uploadIndex = Math.max(0, Math.min(1e9, Number(req.body?.startIndex) || 0)) * 1000;
      for (const item of uploadedFiles) {
        const index = uploadIndex + 1;
        uploadIndex += /\.zip$/i.test(item.originalname || '') ? 1000 : 1;
        queueUpload({ item, folderId: folder.id, uploadId, batch: uploadBatch, index });
      }
      res.status(202).json({ ok: true, received: uploadedFiles.length, uploadId });
    } catch (error) {
      await Promise.all(uploadedFiles.map(file => fsp.rm(file.path, { force: true }).catch(() => {})));
      const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 400;
      res.status(status).json({ error: error.message || '파일 업로드에 실패했습니다.' });
    }
  });
});

app.post('/api/folders/:id/merge', async (req, res, next) => {
  try {
    const target = folderById(req.params.id);
    const source = folderById(String(req.body?.sourceFolderId || ''));
    if (!target || !source) return res.status(404).json({ error: '대상 또는 원본 폴더를 찾을 수 없습니다.' });
    if (target.id === source.id) return res.status(400).json({ error: '같은 폴더는 병합할 수 없습니다.' });
    let moved = 0;
    let duplicates = 0;
    for (const file of sortedFolderFiles(source)) {
      // Duplicates are matched by audio content (tags excluded), file hash or source track id,
      // so a renamed, re-numbered or BPM/key-tagged copy is still recognized. The analyzed copy wins.
      const existing = findDuplicate(target.id, file);
      if (existing) {
        await absorbDuplicate(existing, file, { consume: true });
        state.files = state.files.filter(item => item.id !== file.id);
        duplicates += 1;
        continue;
      }
      const originalName = file.orderBaseName || file.name;
      file.folderId = target.id;
      if (file.hotCues?.length) Object.assign(file, { hotCuesManual: true, hotCuesAsk: true });
      delete file.orderBaseName;
      delete file.orderIndex;
      file.name = uniqueName(target.id, originalName, file.id);
      if (target.orderEnabled) {
        file.orderBaseName = file.name;
        file.orderIndex = 1e9 + moved;
      }
      moved += 1;
    }
    for (const task of state.tasks.filter(item => item.folderId === source.id)) task.folderId = target.id;
    for (const entry of folderFailedTracks(source.id)) {
      const same = folderFailedTracks(target.id).some(other => (entry.sourceId && other.sourceId === entry.sourceId) || (entry.sourceUrl && other.sourceUrl === entry.sourceUrl));
      if (same) state.failedTracks = state.failedTracks.filter(item => item.id !== entry.id);
      else entry.folderId = target.id;
    }
    if (!target.coverStorageName && source.coverStorageName) {
      Object.assign(target, { coverStorageName: source.coverStorageName, coverSize: source.coverSize, coverUpdatedAt: nowIso() });
    } else {
      await removeFolderCover(source);
    }
    if (target.orderEnabled) reindexFolder(target);
    state.folders = state.folders.filter(item => item.id !== source.id);
    await persistState();
    res.json({ ok: true, moved, duplicates, deletedFolder: source.name, target: publicFolder(target, req) });
  } catch (error) { next(error); }
});

const AUDIO_CONTENT_TYPES = new Map([
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'], ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'], ['.aiff', 'audio/aiff'], ['.aif', 'audio/aiff'],
  ['.wma', 'audio/x-ms-wma'], ['.alac', 'audio/mp4'], ['.ape', 'audio/ape'],
  ['.mp4', 'audio/mp4']
]);

app.get('/api/files/:id/stream', (req, res) => {
  const file = fileById(req.params.id);
  if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
  const filePath = path.join(FILES_DIR, file.storageName);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: '저장 파일이 존재하지 않습니다.' });
  const ext = path.extname(file.name).toLowerCase();
  const mimeType = AUDIO_CONTENT_TYPES.get(ext);
  if (!mimeType) return res.status(415).json({ error: '재생을 지원하지 않는 음원 형식입니다.' });
  const fallbackName = path.basename(file.name).replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_').slice(0, 140) || `audio${ext}`;
  const encodedName = encodeURIComponent(path.basename(file.name)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', `inline; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(filePath, error => { if (error && !res.headersSent) res.status(500).end(); });
});

app.get('/api/files/:id/download', (req, res) => {
  const file = fileById(req.params.id);
  if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
  const filePath = path.join(FILES_DIR, file.storageName);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: '저장 파일이 존재하지 않습니다.' });
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', safeDisposition(file.name));
  const rated = req.query.rating === '1' && ratedDownload(file, filePath);
  if (rated) {
    if (req.method === 'HEAD') return res.end();
    return pipeline(rated, res).catch(() => res.destroy());
  }
  res.setHeader('Content-Length', file.size);
  res.sendFile(filePath, error => { if (error && !res.headersSent) res.status(500).end(); });
});
app.get('/api/files/:id/cover', (req, res) => {
  const file = fileById(req.params.id);
  if (!file?.coverStorageName) return res.status(404).end();
  if (req.query.v && req.query.v !== coverVersion(file) && req.query.v !== file.coverUpdatedAt) return res.status(404).end();
  const coverPath = path.join(COVERS_DIR, file.coverStorageName);
  if (!fs.existsSync(coverPath)) return res.status(404).end();
  const ext = path.extname(coverPath).toLowerCase();
  const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(coverPath, error => { if (error && !res.headersSent) res.status(500).end(); });
});
app.patch('/api/files/:id', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folderById(file.folderId))) return;
    if (req.body?.expectedName !== undefined && req.body.expectedName !== file.name) {
      return res.status(409).json({ error: '서버에서 파일 이름이 바뀌었습니다.' });
    }
    // Any field may be sent on its own: the name (file name and title), the artist, and the album, genre
    // and year (track metadata, written into the file's tags as well).
    const hasName = req.body?.name !== undefined;
    const hasArtist = req.body?.artist !== undefined;
    const extra = ['album', 'genre', 'year'].filter(key => req.body?.[key] !== undefined);
    if (!hasName && !hasArtist && !extra.length) return res.status(400).json({ error: '바꿀 내용을 입력하세요.' });
    for (const key of extra) {
      const value = String(req.body[key] ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
      if (value.length > 180) return res.status(400).json({ error: '180자 이하로 입력하세요.' });
      if (key === 'year' && value && !/^\d{4}$/.test(value)) return res.status(400).json({ error: '발매 연도는 네 자리 숫자로 입력하세요.' });
    }
    const artist = String(req.body?.artist ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
    if (hasArtist && artist.length > 180) return res.status(400).json({ error: '아티스트 이름은 180자 이하여야 합니다.' });
    let tagsChanged = false;
    if (hasName) {
      const proposed = String(req.body.name || '').trim();
      if (!proposed || proposed.length > 180 || /[\u0000-\u001f]/.test(proposed)) return res.status(400).json({ error: '파일 이름은 1~180자여야 합니다.' });
      const currentExt = path.extname(file.name).toLowerCase();
      const typedExt = path.extname(proposed).toLowerCase();
      const newName = sanitizeName(typedExt ? proposed : `${proposed}${currentExt}`);
      if (path.extname(newName).toLowerCase() !== currentExt) return res.status(400).json({ error: '파일 확장자는 변경할 수 없습니다.' });
      if (folderById(file.folderId)?.orderEnabled) {
        file.orderBaseName = uniqueName(file.folderId, newName, file.id);
        reindexFolder(folderById(file.folderId));
      } else file.name = uniqueName(file.folderId, newName, file.id);
      // The name is also the title shown in the list and written into the file's tags.
      const title = path.basename(newName, path.extname(newName)).replace(/^\d{1,4} - /, '').trim();
      if (title && title !== file.title) {
        file.title = title.slice(0, 240);
        tagsChanged = true;
      }
    }
    for (const key of extra) {
      const value = String(req.body[key] ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
      if (value !== (file[key] || '')) {
        file[key] = value;
        tagsChanged = true;
      }
    }
    // An empty artist means "unknown" (Anonymous Artist); it is written into the artist tag as well.
    if (hasArtist && (artist || ANONYMOUS_ARTIST) !== file.artist) {
      file.artist = artist || ANONYMOUS_ARTIST;
      file.artistManual = true;
      tagsChanged = true;
    }
    await persistState();
    if (tagsChanged) void writeAudioTags(file).then(written => written && schedulePersist()).catch(() => {});
    res.json({ file: publicFile(file) });
  } catch (error) { next(error); }
});
// The file's own tags (album, genre, year…) for the metadata dialog, for files never edited in mixet.
app.get('/api/files/:id/tags', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const result = await runTool(FFPROBE_BIN, ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', path.join(FILES_DIR, file.storageName)], { timeoutMs: 20000 });
    let tags = {};
    try { tags = JSON.parse(result.stdout || '{}').format?.tags || {}; } catch { /* no tags */ }
    const tag = name => String(Object.entries(tags).find(([key]) => key.toLowerCase() === name)?.[1] || '').trim();
    res.json({
      album: file.album ?? tag('album'), genre: file.genre ?? tag('genre'),
      year: file.year ?? (tag('date') || tag('year') || tag('tdrc')).slice(0, 4)
    });
  } catch (error) { next(error); }
});
// Track cover: an uploaded image (cropped square, re-encoded as JPEG) replaces the cover in the list,
// the player and the file's own tags. Removing it also removes the picture from the file.
app.post('/api/files/:id/cover', (req, res) => {
  imageUpload.single('image')(req, res, async uploadError => {
    const uploaded = req.file;
    try {
      if (uploadError) throw uploadError;
      const file = fileById(req.params.id);
      if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
      if (!requireFolderEdit(req, res, folderById(file.folderId))) return;
      if (!uploaded) return res.status(400).json({ error: '이미지를 선택하세요.' });
      const squared = await squareCover(uploaded.path, UPLOAD_TMP_DIR, uid());
      if (!squared) return res.status(400).json({ error: '이미지를 읽지 못했습니다.' });
      const size = (await fsp.stat(squared)).size;
      if (!hasStorageCapacity(size - (Number(file.coverSize) || 0))) {
        await fsp.rm(squared, { force: true });
        return res.status(507).json({ error: '저장 공간이 부족합니다.' });
      }
      const coverStorageName = `${file.id}-${uid().slice(0, 8)}.jpg`;
      await moveFile(squared, path.join(COVERS_DIR, coverStorageName));
      const previousCover = file.coverStorageName;
      Object.assign(file, { coverStorageName, coverSize: size, coverSquare: true, coverUpdatedAt: nowIso() });
      delete file.coverRemoved;
      if (previousCover) await fsp.rm(path.join(COVERS_DIR, previousCover), { force: true }).catch(() => {});
      await persistState();
      await writeAudioTags(file).catch(() => false);
      await persistState();
      res.json({ file: publicFile(file) });
    } catch (error) {
      const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 400;
      res.status(status).json({ error: error.code === 'LIMIT_FILE_SIZE' ? '이미지는 20MB 이하여야 합니다.' : (error.message || '커버를 저장하지 못했습니다.') });
    } finally {
      if (uploaded) await fsp.rm(uploaded.path, { force: true }).catch(() => {});
    }
  });
});
app.delete('/api/files/:id/cover', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folderById(file.folderId))) return;
    const previousCover = file.coverStorageName;
    file.coverStorageName = '';
    file.coverSize = 0;
    file.coverRemoved = true;
    file.coverUpdatedAt = nowIso();
    if (previousCover) await fsp.rm(path.join(COVERS_DIR, previousCover), { force: true }).catch(() => {});
    await persistState();
    await writeAudioTags(file).catch(() => false);
    await persistState();
    res.json({ file: publicFile(file) });
  } catch (error) { next(error); }
});
app.delete('/api/files/:id', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folderById(file.folderId))) return;
    // The track goes to the trash (its file stays on disk) and can be put back where it was.
    const folder = folderById(file.folderId);
    const entry = { id: uid(), kind: 'track', deletedAt: nowIso(), folderId: file.folderId, folderName: folder?.name || '', files: [file] };
    state.trash.push(entry);
    state.files = state.files.filter(item => item.id !== file.id);
    if (folder?.orderEnabled) reindexFolder(folder);
    await persistState();
    res.json({ ok: true, trashId: entry.id, trashDays: TRASH_DAYS });
  } catch (error) { next(error); }
});

function failedTrackById(id) { return state.failedTracks.find(entry => entry.id === id); }

// Download a failed track again, from its own link or from a new one.
app.post('/api/failed/:id/retry', async (req, res, next) => {
  try {
    const entry = failedTrackById(req.params.id);
    if (!entry) return res.status(404).json({ error: '실패한 곡을 찾을 수 없습니다.' });
    if (!folderById(entry.folderId)) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const current = entry.retryTaskId ? taskById(entry.retryTaskId) : null;
    if (current && activeTask(current)) return res.status(409).json({ error: '이미 다시 받는 중입니다.' });
    const validation = validateSourceUrl(String(req.body?.url || entry.sourceUrl || '').trim(), { allowNcs: true });
    if (!validation.ok) return res.status(400).json({ error: validation.error });
    const changedUrl = validation.url !== entry.sourceUrl;
    const task = {
      id: uid(), folderId: entry.folderId, type: 'link', sourceUrl: validation.url,
      mode: changedUrl ? 'auto' : (entry.mode === 'playlist' ? 'playlist' : 'single'),
      failedTrackId: entry.id, status: 'queued', progress: 0, message: '대기 중', logTail: '',
      // The track goes back to its place in the original playlist when it succeeds.
      batchSeq: entry.batchSeq ?? nextSeq(), playlistIndex: entry.mode === 'playlist' ? null : entry.playlistIndex ?? null,
      createdAt: nowIso(), updatedAt: nowIso()
    };
    entry.sourceUrl = validation.url;
    if (changedUrl) entry.sourceId = '';
    entry.retryTaskId = task.id;
    state.tasks.push(task);
    await persistState();
    enqueue(task);
    res.status(202).json({ ok: true });
  } catch (error) { next(error); }
});

// Retry every failed track of a mixset as one queued job, track by track in mixset order. Each track
// returns to its original place; tracks that fail again stay in the failed list.
app.post('/api/folders/:id/failed/retry-all', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const retrying = new Set(state.tasks.filter(activeTask).flatMap(task => [
      ...(task.items || []).filter(item => item.status === 'pending' || item.status === 'downloading').map(item => item.url),
      task.sourceUrl
    ]));
    const entries = folderFailedTracks(folder.id)
      .filter(entry => entry.sourceUrl && entry.mode !== 'playlist' && validateSourceUrl(entry.sourceUrl, { allowNcs: true }).ok && !retrying.has(entry.sourceUrl))
      .filter(entry => !(entry.retryTaskId && activeTask(taskById(entry.retryTaskId) || {})))
      .sort((a, b) => (Number(a.batchSeq) || 0) - (Number(b.batchSeq) || 0) || (a.playlistIndex ?? 1e9) - (b.playlistIndex ?? 1e9));
    if (!entries.length) return res.status(400).json({ error: '다시 받을 수 있는 실패한 곡이 없습니다.' });
    const task = {
      id: uid(), folderId: folder.id, type: 'link', sourceUrl: '', mode: 'single', title: `실패한 곡 다시 받기 (${entries.length}곡)`,
      status: 'queued', progress: 0, message: '대기 중', logTail: '', batchSeq: nextSeq(),
      items: entries.map((entry, index) => ({
        key: String(index + 1), url: entry.sourceUrl, mode: 'single', sourceId: entry.sourceId || '',
        title: entry.title || '', artist: entry.artist || '', thumbnail: entry.thumbnail || '', duration: entry.duration ?? null,
        platform: entry.platform || '', playlistIndex: entry.playlistIndex ?? null, batchSeq: entry.batchSeq ?? null, status: 'pending'
      })),
      createdAt: nowIso(), updatedAt: nowIso()
    };
    updateTaskProgress(task);
    state.tasks.push(task);
    await persistState();
    enqueue(task);
    res.status(202).json({ ok: true, count: entries.length });
  } catch (error) { next(error); }
});

// Replace a failed track with a local audio file.
app.post('/api/failed/:id/replace', (req, res) => {
  upload.single('file')(req, res, async uploadError => {
    const uploaded = req.file;
    const discard = () => uploaded ? fsp.rm(uploaded.path, { force: true }).catch(() => {}) : Promise.resolve();
    try {
      if (uploadError) throw uploadError;
      const entry = failedTrackById(req.params.id);
      if (!entry || !folderById(entry.folderId)) {
        await discard();
        return res.status(404).json({ error: '실패한 곡을 찾을 수 없습니다.' });
      }
      if (!uploaded) return res.status(400).json({ error: '음원 파일을 선택하세요.' });
      const ext = path.extname(uploaded.originalname || '').toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) {
        await discard();
        return res.status(400).json({ error: '지원하는 음원 파일 하나를 선택하세요.' });
      }
      const title = String(entry.title || path.basename(uploaded.originalname, ext)).slice(0, 180);
      const result = await storeAudioFile(uploaded.path, entry.folderId, `${title}${ext}`, 'replacement', {
        title, artist: entry.artist || '', platform: entry.platform || '',
        batchSeq: entry.batchSeq ?? undefined, playlistIndex: entry.playlistIndex ?? undefined,
        sourceKey: entry.sourceId && entry.platform ? `${entry.platform.toLowerCase()}:${entry.sourceId}` : ''
      });
      state.failedTracks = state.failedTracks.filter(item => item.id !== entry.id);
      await persistState();
      res.json({ ok: true, duplicate: result.duplicate });
    } catch (error) {
      await discard();
      const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 400;
      res.status(status).json({ error: error.message || '파일을 저장하지 못했습니다.' });
    }
  });
});

// Skip: remove the failed track from the folder.
app.delete('/api/failed/:id', async (req, res, next) => {
  try {
    const entry = failedTrackById(req.params.id);
    if (!entry) return res.status(404).json({ error: '실패한 곡을 찾을 수 없습니다.' });
    const retryTask = entry.retryTaskId ? taskById(entry.retryTaskId) : null;
    if (retryTask && activeTask(retryTask)) {
      retryTask.status = 'cancelled';
      killTaskProcesses(retryTask.id);
      state.tasks = state.tasks.filter(item => item.id !== retryTask.id);
    }
    state.failedTracks = state.failedTracks.filter(item => item.id !== entry.id);
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});
// Skip all: removes every failed track of the mixset (their retries, if running, are stopped).
app.delete('/api/folders/:id/failed', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folder)) return;
    const entries = folderFailedTracks(folder.id);
    for (const entry of entries) {
      const retryTask = entry.retryTaskId ? taskById(entry.retryTaskId) : null;
      if (retryTask && activeTask(retryTask)) {
        retryTask.status = 'cancelled';
        killTaskProcesses(retryTask.id);
        state.tasks = state.tasks.filter(item => item.id !== retryTask.id);
      }
    }
    state.failedTracks = state.failedTracks.filter(item => item.folderId !== folder.id);
    await persistState();
    res.json({ ok: true, count: entries.length });
  } catch (error) { next(error); }
});

/* ---------- Settings: YouTube cookies ---------- */
let ytdlpVersion = '';
async function readYtdlpVersion() {
  const result = await runTool(YTDLP_BIN, ['--version'], { timeoutMs: 20000 });
  ytdlpVersion = result.code === 0 ? result.stdout.trim().split('\n')[0] : '';
}
async function cookieStatus() {
  try {
    const stat = await fsp.stat(COOKIES_PATH);
    const text = await fsp.readFile(COOKIES_PATH, 'utf8');
    const now = Date.now() / 1000;
    const rows = text.split(/\r?\n/).filter(line => line && (!line.startsWith('#') || line.startsWith('#HttpOnly_'))).map(line => line.split('\t'));
    const youtube = rows.filter(cols => cols.length >= 7 && /(^|\.)youtube\.com$/i.test(cols[0].replace(/^#HttpOnly_/, '')));
    const loggedIn = youtube.some(cols => /^(SAPISID|__Secure-3PAPISID|LOGIN_INFO)$/.test(cols[5]) && (Number(cols[4]) === 0 || Number(cols[4]) > now));
    return { present: true, updatedAt: stat.mtime.toISOString(), loggedIn };
  } catch {
    return { present: false, updatedAt: '', loggedIn: false };
  }
}
app.get('/api/settings', async (_req, res, next) => {
  try {
    res.json({ cookies: await cookieStatus(), ytdlpVersion, fromEnv: Boolean(process.env.YTDLP_COOKIES), analysis: { ...analysisSettings(), modelReady: beatThisReady(MODELS_DIR), structureReady }, export: exportSettings() });
  } catch (error) { next(error); }
});
// Analysis settings: changing them makes the grids made with the old ones out of date (analysed again in
// the background, tracks edited by hand excepted).
app.put('/api/settings/analysis', async (req, res, next) => {
  try {
    const previous = analysisSettings();
    state.settings = { ...(state.settings || {}), analysis: { variable: req.body?.variable === true, enhanced: req.body?.enhanced === true } };
    await persistState();
    const now = analysisSettings();
    if (now.enhanced && !beatThisReady(MODELS_DIR)) void ensureBeatThisModels(MODELS_DIR).catch(error => console.error('Beat This! 모델 준비 실패:', error.message));
    // A track whose accuracy pass failed gets another chance when the mode is turned on again.
    if (now.enhanced && !previous.enhanced) for (const file of state.files) if (file.gridAnalysis?.enhancedFailed) delete file.gridAnalysis.enhancedFailed;
    res.json({ analysis: { ...now, modelReady: beatThisReady(MODELS_DIR), structureReady } });
  } catch (error) { next(error); }
});
// Export energy as 1–5 stars by default and keep any explicit opt-out.
function exportSettings() {
  return { energyRating: state.settings?.export?.energyRating !== false };
}
app.put('/api/settings/export', async (req, res, next) => {
  try {
    state.settings = { ...(state.settings || {}), export: { energyRating: req.body?.energyRating === true } };
    await persistState();
    res.json({ export: exportSettings() });
  } catch (error) { next(error); }
});
app.put('/api/settings/cookies', express.json({ limit: '3mb' }), async (req, res, next) => {
  try {
    const content = String(req.body?.content || '').replace(/^﻿/, '');
    const rows = content.split(/\r?\n/).filter(line => line && (!line.startsWith('#') || line.startsWith('#HttpOnly_')));
    const valid = rows.length && rows.every(line => line.split('\t').length >= 7);
    if (!valid || !/youtube\.com/i.test(content)) {
      return res.status(400).json({ error: 'Netscape 형식(cookies.txt)의 YouTube 쿠키 파일이 아닙니다.' });
    }
    const temporary = `${COOKIES_PATH}.${uid()}.tmp`;
    await fsp.writeFile(temporary, content.endsWith('\n') ? content : `${content}\n`, { mode: 0o600 });
    await fsp.rename(temporary, COOKIES_PATH);
    const status = await cookieStatus();
    res.json({ cookies: status });
  } catch (error) { next(error); }
});
app.delete('/api/settings/cookies', async (_req, res, next) => {
  try {
    await fsp.rm(COOKIES_PATH, { force: true });
    res.json({ cookies: await cookieStatus() });
  } catch (error) { next(error); }
});

/* ---------- Mixset cover ---------- */
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, UPLOAD_TMP_DIR),
    filename: (_req, file, callback) => callback(null, `${uid()}${path.extname(file.originalname || '').toLowerCase()}`)
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (/^image\/(jpeg|png|webp|gif|bmp)$/i.test(file.mimetype || '') || /\.(jpe?g|png|webp|gif|bmp)$/i.test(file.originalname || '')) return callback(null, true);
    callback(new Error('JPG, PNG, WEBP 이미지만 사용할 수 있습니다.'));
  }
});
async function removeFolderCover(folder) {
  if (folder.coverStorageName) await fsp.rm(path.join(COVERS_DIR, folder.coverStorageName), { force: true }).catch(() => {});
  delete folder.coverStorageName;
  delete folder.coverSize;
  delete folder.coverUpdatedAt;
}
app.post('/api/folders/:id/cover', (req, res) => {
  imageUpload.single('image')(req, res, async uploadError => {
    const uploaded = req.file;
    try {
      if (uploadError) throw uploadError;
      const folder = folderById(req.params.id);
      if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
      if (!uploaded) return res.status(400).json({ error: '이미지를 선택하세요.' });
      // Same square crop as track covers, re-encoded as JPEG (which also drops EXIF data).
      const squared = await squareCover(uploaded.path, UPLOAD_TMP_DIR, uid());
      if (!squared) return res.status(400).json({ error: '이미지를 읽지 못했습니다.' });
      const size = (await fsp.stat(squared)).size;
      if (!hasStorageCapacity(size - (Number(folder.coverSize) || 0))) {
        await fsp.rm(squared, { force: true });
        return res.status(507).json({ error: '저장 공간이 부족합니다.' });
      }
      await removeFolderCover(folder);
      const coverStorageName = `folder-${folder.id}-${uid().slice(0, 8)}.jpg`;
      await moveFile(squared, path.join(COVERS_DIR, coverStorageName));
      Object.assign(folder, { coverStorageName, coverSize: size, coverUpdatedAt: nowIso() });
      await persistState();
      res.json({ folder: publicFolder(folder) });
    } catch (error) {
      const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 400;
      res.status(status).json({ error: error.code === 'LIMIT_FILE_SIZE' ? '이미지는 20MB 이하여야 합니다.' : (error.message || '커버를 저장하지 못했습니다.') });
    } finally {
      if (uploaded) await fsp.rm(uploaded.path, { force: true }).catch(() => {});
    }
  });
});
app.delete('/api/folders/:id/cover', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    await removeFolderCover(folder);
    await persistState();
    res.json({ folder: publicFolder(folder) });
  } catch (error) { next(error); }
});
app.get('/api/folders/:id/cover', (req, res) => {
  const folder = folderById(req.params.id);
  const coverPath = folder?.coverStorageName ? path.join(COVERS_DIR, folder.coverStorageName) : '';
  if (!coverPath || !fs.existsSync(coverPath)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(coverPath, error => { if (error && !res.headersSent) res.status(500).end(); });
});

app.post('/api/tasks/:id/cancel', async (req, res, next) => {
  try {
    const task = taskById(req.params.id);
    if (!task || !activeTask(task)) return res.status(404).json({ error: '취소할 작업을 찾을 수 없습니다.' });
    if (!requireFolderEdit(req, res, folderById(task.folderId))) return;
    task.status = 'cancelled';
    task.message = '취소됨';
    task.updatedAt = nowIso();
    killTaskProcesses(task.id);
    state.tasks = state.tasks.filter(item => item.id !== task.id);
    await persistState();
    res.json({ ok: true });
  } catch (error) { next(error); }
});

function streamZip(res, archive, downloadName, build) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', safeDisposition(downloadName));
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => {
    controller.abort();
    archive.abort();
  };
  const fail = error => {
    if (signal.aborted) return;
    abort();
    console.error('ZIP 생성 실패:', error);
    if (!res.headersSent) res.status(500).json({ error: 'ZIP 파일을 생성하지 못했습니다.' });
    else res.destroy(error);
  };
  res.once('close', () => { if (!res.writableFinished && !signal.aborted) abort(); });
  archive.on('warning', error => { if (error.code !== 'ENOENT') console.error('ZIP 경고:', error); });
  archive.on('error', fail);
  archive.pipe(res);
  void (async () => {
    await build(signal);
    if (!signal.aborted) await archive.finalize();
  })().catch(fail);
}
// Archive one audio stream at a time; Archiver pipes sources as soon as they are appended.
function appendTrackStream(archive, stream, name, signal) {
  signal.throwIfAborted();
  const entry = once(archive, 'entry', { signal });
  stream.once('error', error => { if (!signal.aborted) archive.emit('error', error); });
  archive.append(addAbortSignal(signal, stream), { name });
  return entry;
}
function appendDownload(archive, file, name, rating, signal) {
  const filePath = path.join(FILES_DIR, file.storageName);
  if (!fs.existsSync(filePath)) return;
  const rated = rating && ratedDownload(file, filePath);
  return appendTrackStream(archive, rated || fs.createReadStream(filePath), name, signal);
}
app.get('/api/folders/:id/export.zip', (req, res) => {
  const folder = folderById(req.params.id);
  if (!folder) return res.status(404).json({ error: '폴더를 찾을 수 없습니다.' });
  const archive = archiver('zip', { zlib: { level: 0 } });
  streamZip(res, archive, `${sanitizeName(folder.name, 'mixset')}.zip`, async signal => {
    for (const file of sortedFolderFiles(folder)) await appendDownload(archive, file, file.name, req.query.rating === '1', signal);
  });
});
/* ---------- Serato / rekordbox export ----------
   Beat grid (precise one when analysed), hot cues and phrases of each track, for Serato (inside the
   MP3s' tags) or rekordbox (rekordbox.xml pointing at the folder the user unzips to). See dj-export.js. */
/* MP3 timing in DJ software. mixet (FFmpeg) and browsers trim an MP3's encoder delay as its LAME/Lavc
   tag states (encoder delay + 529 samples of decoder delay: 1105 samples, 25.06 ms, for files made by
   FFmpeg), so the music starts at 0. Serato and rekordbox do not trim it, so in them every position is
   that much later (Mixxx measured Serato at 26 ms for 44.1 kHz MP3s decoded with FFmpeg). Exported grids
   and cues are shifted by it, so they land on the same sound in Serato and rekordbox. */
function mp3DecoderOffset(filePath) {
  if (path.extname(filePath).toLowerCase() !== '.mp3') return 0;
  let handle;
  try {
    handle = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(10);
    fs.readSync(handle, head, 0, 10, 0);
    const start = head.toString('latin1', 0, 3) === 'ID3' ? 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) + (head[5] & 0x10 ? 10 : 0) : 0;
    const frame = Buffer.alloc(4096);
    const length = fs.readSync(handle, frame, 0, frame.length, start);
    // First MPEG audio frame header: its sample rate.
    let at = 0;
    while (at < length - 4 && !(frame[at] === 0xff && (frame[at + 1] & 0xe0) === 0xe0)) at += 1;
    if (at >= length - 4) return 0;
    const version = (frame[at + 1] >> 3) & 3;
    const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }[version];
    const sampleRate = rates?.[(frame[at + 2] >> 2) & 3];
    const body = frame.subarray(at, Math.min(length, at + 2048));
    const xing = Math.max(body.indexOf('Xing'), body.indexOf('Info'));
    if (!sampleRate || xing < 0) return 0;
    const lame = [body.indexOf('LAME', xing), body.indexOf('Lavc', xing), body.indexOf('Lavf', xing)].filter(index => index > 0).sort((x, y) => x - y)[0];
    if (!lame || lame + 24 > body.length) return 0;
    const delay = (body[lame + 21] << 4) | (body[lame + 22] >> 4);
    return delay > 0 && delay < 3000 ? (delay + 529) / sampleRate : 0;
  } catch {
    return 0;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}
function energyStars(file) {
  const energy = fileEnergy(file);
  return exportSettings().energyRating && energy >= 1 ? Math.max(1, Math.min(5, Math.ceil(energy / 2))) : 0;
}
function rekordboxTrack(file) {
  return {
    name: file.name, ext: path.extname(file.name).toLowerCase(), title: file.title || file.name,
    artist: file.artist && file.artist !== ANONYMOUS_ARTIST ? file.artist : '', ...trackTags(file),
    size: file.size, duration: Number(file.duration) || 0, bpm: exportGridSource(file).bpm,
    key: file.analysis?.key ? shortKeyName(file.analysis.key) : '', stars: energyStars(file)
  };
}
function exportGridSource(file) {
  const precise = file.gridAnalysis?.version === GRID_MODEL_VERSION || file.gridAnalysis?.manual ? file.gridAnalysis : null;
  const bpm = Number(precise?.bpm || file.beatGrid?.bpm || file.analysis?.bpm) || 0;
  return { precise, bpm, firstBeat: precise?.firstBeat ?? file.beatGrid?.firstBeat ?? 0 };
}
function seratoRevisions(file) {
  const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const stars = energyStars(file);
  // Rating exports made before Composer tags were added must be downloaded again.
  const cues = digest([file.hotCues || [], stars ? `composer:${stars}` : 0]);
  const { precise, bpm, firstBeat } = exportGridSource(file);
  return { cues, grid: digest([cues, bpm, firstBeat, precise?.markers ?? null, waveformCacheKey(file)]) };
}
function exportTrackData(file) {
  const { precise, bpm, firstBeat } = exportGridSource(file);
  const shift = mp3DecoderOffset(path.join(FILES_DIR, file.storageName));
  const later = time => Math.round((Number(time) + shift) * 10000) / 10000;
  return {
    grid: bpm ? { bpm, firstBeat: later(firstBeat), markers: precise?.markers ? precise.markers.map(marker => ({ ...marker, time: later(marker.time) })) : null } : null,
    precise: Boolean(precise), shift, stars: energyStars(file),
    // A loop cue's end moves with it (before 4.32 only the start did: loops ended 25 ms early).
    cues: (file.hotCues || []).map(cue => ({ ...cue, time: later(cue.time), ...(cue.end ? { end: later(cue.end) } : {}) })),
    phrases: (precise?.phrases || []).map(phrase => ({ ...phrase, start: later(phrase.start), end: later(phrase.end) }))
  };
}
// Read just the tag, then stream the audio straight from disk.
function taggedMp3Stream(filePath, editTag) {
  return Readable.from((async function* () {
    const handle = await fsp.open(filePath, 'r');
    let tagLength = 0;
    let tag;
    try {
      const head = Buffer.alloc(10);
      await handle.read(head, 0, 10, 0);
      if (head.toString('latin1', 0, 3) === 'ID3') tagLength = 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) + (head[5] & 0x10 ? 10 : 0);
      tag = Buffer.alloc(tagLength);
      if (tagLength) await handle.read(tag, 0, tagLength, 0);
    } finally { await handle.close(); }
    yield editTag(tag);
    for await (const chunk of fs.createReadStream(filePath, { start: tagLength })) yield chunk;
  })());
}
function ratedDownload(file, filePath) {
  const stars = energyStars(file);
  if (!stars || path.extname(filePath).toLowerCase() !== '.mp3') return null;
  return taggedMp3Stream(filePath, tag => withGeobFrames(tag, [], { stars }));
}
/* DJ program export of `files`.
   Serato: the tracks themselves, with Serato's beat grid (locked), BPM, overview waveform, hot cues and
   loops inside each MP3; Serato reads them when the files are added, so nothing else is needed.
   rekordbox: hot and memory cues and loops (rekordbox analyses the grid and waveform), as the tracks, the
   two "mixet 적용" launchers and a hidden .mixet folder with the apply scripts and the playlist's part of
   the rekordbox.xml (see dj-export.js and dj-scripts). */
async function buildDjExport(archive, files, { target, folderName, playlistName, signal }) {
  const present = files.filter(file => fs.existsSync(path.join(FILES_DIR, file.storageName)));
  const tracks = present.map(file => ({
    file, data: exportTrackData(file), name: file.name, title: file.title || file.name,
    artist: file.artist && file.artist !== ANONYMOUS_ARTIST ? file.artist : '', duration: Number(file.duration) || 0
  }));
  const at = name => `${folderName}/${name}`;
  if (target === 'serato') {
    const waves = new Map();
    await Promise.all(present.map(async file => waves.set(file.id, await waveformData(file).catch(() => null))));
    for (const track of tracks) {
      signal.throwIfAborted();
      await appendTrackStream(archive, seratoTrack(track, waves.get(track.file.id)), at(track.name), signal);
    }
    return;
  }
  const hidden = name => at(`.mixet/${name}`);
  const script = name => fs.readFileSync(path.join(ROOT, 'dj-scripts', name), 'utf8');
  const manifest = { app: 'mixet', version: APP_VERSION, playlist: playlistName, folder: folderName, tracks: tracks.map(track => ({ name: track.title, file: track.name })) };
  const xmlTracks = tracks.map(track => ({
    ...rekordboxTrack(track.file), name: track.name, title: track.title, artist: track.artist,
    duration: track.duration, cues: track.data.cues
  }));
  for (const track of tracks) archive.file(path.join(FILES_DIR, track.file.storageName), { name: at(track.name) });
  archive.append(WINDOWS_LAUNCHER, { name: at('mixet 적용 (Windows).bat') });
  archive.append(MAC_LAUNCHER, { name: at('mixet 적용 (Mac).command'), mode: 0o755 });
  archive.append(JSON.stringify(manifest, null, 2), { name: hidden('manifest.json') });
  archive.append(`﻿${script('apply.ps1')}`, { name: hidden('apply.ps1') });
  archive.append(script('apply.pl'), { name: hidden('apply.pl'), mode: 0o755 });
  archive.append(rekordboxFragment(xmlTracks, playlistName), { name: hidden('rekordbox-tracks.xml') });
  archive.append(rekordboxGuide(playlistName), { name: hidden('안내.txt') });
}
// Without a grid, export the MP3's cues and Composer rating so Serato can still analyse it.
function seratoTrack(track, wave, mode = 'full') {
  const filePath = path.join(FILES_DIR, track.file.storageName);
  if (path.extname(track.file.storageName).toLowerCase() !== '.mp3') return fs.createReadStream(filePath);
  if (mode === 'cues' || !track.data.grid) return taggedMp3Stream(filePath, tag => seratoTaggedMp3(tag, track.data, 'cues'));
  const data = { ...track.data, overview: seratoOverview(wave, track.duration, track.data.shift) };
  return taggedMp3Stream(filePath, tag => seratoTaggedMp3(tag, data));
}
async function sendDjExport(req, res, files, folderName, playlistName, downloadBase, singleTrack = false) {
  const target = req.params.target;
  if (!['serato', 'rekordbox'].includes(target)) return res.status(404).json({ error: '지원하지 않는 형식입니다.' });
  // A single track for Serato is just its file.
  if (target === 'serato' && singleTrack) {
    const [file] = files;
    const track = { file, data: exportTrackData(file), name: file.name, duration: Number(file.duration) || 0 };
    const mode = req.query.mode === 'cues' ? 'cues' : 'full';
    const wave = mode === 'full' && track.data.grid && /\.mp3$/i.test(file.storageName) ? await waveformData(file).catch(() => null) : null;
    const stream = seratoTrack(track, wave, mode);
    res.setHeader('Content-Type', path.extname(file.name).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'application/octet-stream');
    res.setHeader('Content-Disposition', safeDisposition(file.name));
    return pipeline(stream, res).catch(() => res.destroy());
  }
  const archive = archiver('zip', { zlib: { level: 0 } });
  return streamZip(res, archive, `${downloadBase} (${target === 'serato' ? 'Serato' : 'rekordbox'}).zip`,
    signal => buildDjExport(archive, files, { target, folderName, playlistName, signal }));
}
app.get('/api/files/:id/export/:target', async (req, res, next) => {
  try {
    const file = fileById(req.params.id);
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    const title = sanitizeName(file.title || file.name, 'track');
    await sendDjExport(req, res, [file], title, file.title || file.name, title, true);
  } catch (error) { next(error); }
});
app.get('/api/folders/:id/export/:target', async (req, res, next) => {
  try {
    const folder = folderById(req.params.id);
    if (!folder) return res.status(404).json({ error: '믹셋을 찾을 수 없습니다.' });
    const folderName = sanitizeName(folder.name, 'mixset');
    await sendDjExport(req, res, sortedFolderFiles(folder), folderName, folder.name, folderName);
  } catch (error) { next(error); }
});
app.get('/api/export/all.zip', (req, res) => {
  const archive = archiver('zip', { zlib: { level: 0 } });
  streamZip(res, archive, 'mixet-all-mixsets.zip', async signal => {
    const nameCounts = new Map();
    for (const folder of state.folders) {
      const base = sanitizeName(folder.name, 'mixset');
      const key = base.toLocaleLowerCase();
      const count = (nameCounts.get(key) || 0) + 1;
      nameCounts.set(key, count);
      const folderName = count > 1 ? `${base} (${count})` : base;
      for (const file of sortedFolderFiles(folder)) await appendDownload(archive, file, `${folderName}/${file.name}`, req.query.rating === '1', signal);
    }
  });
});

app.use((error, _req, res, _next) => {
  console.error('요청 오류:', error);
  if (res.headersSent) return;
  if (error instanceof multer.MulterError) {
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `파일 하나의 최대 업로드 크기는 ${bytesToHuman(MAX_UPLOAD_BYTES)}입니다.` : '업로드 파일 수 또는 요청 크기 제한을 초과했습니다.' });
  }
  res.status(500).json({ error: '서버에서 요청을 처리하지 못했습니다.' });
});

// SFTP inbox: files copied into data/inbox over SSH/SFTP are imported once they stop changing.
// A file in a subfolder goes into the mixset of that name (created if missing); root files go to "SFTP 업로드".
const INBOX_DIR = path.resolve(process.env.INBOX_DIR || path.join(DATA_DIR, 'inbox'));
const INBOX_ROOT_FOLDER = 'SFTP 업로드';
const inboxSeen = new Map();
let inboxBusy = false;
function inboxPartial(name) { return name.startsWith('.') || /(\.part|\.partial|\.filepart|\.crdownload|\.tmp|~)$/i.test(name); }
async function inboxFiles(dir, top = null) {
  const found = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (inboxPartial(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await inboxFiles(full, top ?? entry.name.normalize('NFC')));
    else if (entry.isFile()) found.push({ full, name: entry.name.normalize('NFC'), folder: top || INBOX_ROOT_FOLDER });
  }
  return found;
}
function inboxFolder(name) {
  const clean = name.trim().slice(0, 60) || INBOX_ROOT_FOLDER;
  let folder = state.folders.find(item => item.name === clean && !item.deletedAt);
  if (!folder) {
    folder = { id: uid(), name: clean, createdAt: nowIso() };
    state.folders.push(folder);
  }
  return folder;
}
async function scanInbox() {
  if (inboxBusy) return;
  inboxBusy = true;
  try {
    const ready = [];
    const present = new Set();
    for (const item of await inboxFiles(INBOX_DIR)) {
      const stat = await fsp.stat(item.full).catch(() => null);
      if (!stat) continue;
      present.add(item.full);
      const mark = `${stat.size}:${stat.mtimeMs}`;
      if (inboxSeen.get(item.full) === mark && Date.now() - stat.mtimeMs > 5000) ready.push(item);
      else inboxSeen.set(item.full, mark);
    }
    for (const key of inboxSeen.keys()) if (!present.has(key)) inboxSeen.delete(key);
    if (!ready.length) return;
    const batch = nextSeq();
    let index = 0;
    for (const item of ready) {
      const ext = path.extname(item.name).toLowerCase();
      inboxSeen.delete(item.full);
      try {
        if (ext !== '.zip' && !AUDIO_EXTENSIONS.has(ext)) continue;
        const folder = inboxFolder(item.folder);
        if (ext === '.zip') await extractZipAudio(item.full, folder.id, { batchSeq: batch, next: () => ++index });
        else await storeAudioFile(item.full, folder.id, item.name, 'upload', { batchSeq: batch, playlistIndex: ++index });
        console.log(`SFTP 가져오기: ${item.folder}/${item.name}`);
        await fsp.rm(item.full, { force: true }).catch(() => {});
      } catch (error) {
        console.error(`SFTP 가져오기 실패 ${item.name}:`, error.message);
        await fsp.rename(item.full, `${item.full}.failed`).catch(() => {});
      }
    }
    await persistState();
    for (const dir of await fsp.readdir(INBOX_DIR, { withFileTypes: true }).catch(() => [])) {
      if (dir.isDirectory()) await fsp.rmdir(path.join(INBOX_DIR, dir.name)).catch(() => {});
    }
  } catch (error) {
    console.error('SFTP 받은 편지함 확인 실패:', error);
  } finally {
    inboxBusy = false;
  }
}

await loadAppPassword();
await loadState();
await fsp.mkdir(INBOX_DIR, { recursive: true });
app.listen(PORT, HOST, () => {
  console.log(`mixet listening on http://${HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
  pumpQueue();
  void readYtdlpVersion();
  void enrichFailedTracks().catch(error => console.error('실패 곡 정보 조회 실패:', error));
  void backfillLibrary().catch(error => console.error('라이브러리 정보 보완 실패:', error));
  if (analysisSettings().enhanced) void ensureBeatThisModels(MODELS_DIR).catch(error => console.error('Beat This! 모델 준비 실패:', error.message));
  checkStructureModel();
  void purgeTrash().catch(error => console.error('휴지통 정리 실패:', error));
  setInterval(() => void scanInbox(), 10000);
  console.log(`SFTP inbox: ${INBOX_DIR}`);
});

process.on('SIGTERM', () => {
  for (const child of activeProcesses.values()) child.kill('SIGTERM');
  persistState().finally(() => process.exit(0));
});
process.on('SIGINT', () => {
  for (const child of activeProcesses.values()) child.kill('SIGTERM');
  persistState().finally(() => process.exit(0));
});
