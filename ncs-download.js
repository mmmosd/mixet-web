import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SITE = 'https://ncs.io';
const AUDIO_SITE = 'https://audio.ncs.io';
const GUEST_COOKIE = '__Host-ncs-download-guest=';
const MAX_AUDIO_BYTES = 128 * 1024 * 1024;

export function ncsHost(hostname) { return hostname === 'ncs.io' || hostname === 'www.ncs.io'; }

export function ncsSource(url) {
  try {
    const page = new URL(url);
    if (!ncsHost(page.hostname) || page.protocol !== 'https:' || page.port || page.username || page.password) return null;
    const match = /^\/(playlist\/)?([a-z0-9_-]+)\/?$/i.exec(page.pathname);
    if (!match) return null;
    const playlist = Boolean(match[1]);
    const slug = match[2].toLowerCase();
    return { slug, playlist, url: `${SITE}/${playlist ? 'playlist/' : ''}${slug}` };
  } catch { return null; }
}

export async function listNcsTracks(source, { single = false, signal } = {}) {
  const route = source.playlist ? `/api/playlist-rows/${source.slug}` : `/api/tracks?slugs=${source.slug}`;
  const response = await fetch(`${SITE}${route}`, { signal, redirect: 'error' });
  if (response.status === 404) throw new Error('NCS에서 곡이나 플레이리스트를 찾을 수 없습니다.');
  if (!response.ok) throw new Error(`NCS에서 곡 정보를 불러오지 못했습니다. (HTTP ${response.status})`);
  const rows = await response.json();
  if (!Array.isArray(rows) || !rows.length) throw new Error('NCS에서 받을 곡을 찾을 수 없습니다.');
  return (single ? rows.slice(0, 1) : rows).map((row, index) => {
    const slug = typeof row?.slug === 'string' && /^[a-z0-9_-]+$/i.test(row.slug) ? row.slug.toLowerCase() : '';
    const duration = Number(row?.len ?? row?.facts?.len);
    return {
      sourceId: slug || String(row?.id || ''), sourceUrl: slug ? `${SITE}/${slug}` : '', platform: 'NCS',
      title: String(row?.title || '').slice(0, 240), artist: String(row?.artist || row?.artists || '').slice(0, 180),
      duration: duration > 0 ? duration : null,
      playlistIndex: source.playlist ? index + 1 : null
    };
  });
}

export async function downloadNcsTrack(source, destination, { guestCookiePath, sessionCookie, signal }) {
  let cookie = sessionCookie || await fsp.readFile(guestCookiePath, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const download = new URL(`/api/download/${source.slug}`, SITE);
  let url = download;
  for (let hop = 0; hop < 4; hop += 1) {
    const siteRequest = url.origin === SITE;
    const response = await fetch(url, {
      signal, redirect: 'manual', headers: siteRequest && cookie ? { Cookie: cookie } : {}
    });
    const location = response.headers.get('location');
    if (location && response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      if (siteRequest && !sessionCookie) {
        const guest = response.headers.getSetCookie().find(value => value.startsWith(GUEST_COOKIE));
        if (guest) {
          cookie = guest.split(';', 1)[0];
          await fsp.writeFile(guestCookiePath, cookie, { mode: 0o600 });
        }
      }
      const next = new URL(location, url);
      if (next.origin === SITE && siteRequest && next.pathname === download.pathname && !next.username && !next.password) {
        url = next;
        continue;
      }
      if (next.origin === AUDIO_SITE && siteRequest && next.pathname.startsWith('/dl/') && !next.username && !next.password) {
        url = next;
        continue;
      }
      throw new Error('NCS가 올바른 다운로드 주소를 보내지 않았습니다.');
    }
    if (siteRequest && response.status === 429) {
      const reason = await response.json().catch(() => ({}));
      if (reason?.error === 'daily_download_limit') {
        throw Object.assign(new Error('NCS 일일 다운로드 한도에 도달했습니다.'), { code: 'NCS_DAILY_LIMIT' });
      }
    }
    if (url.origin === AUDIO_SITE && response.ok && response.headers.get('content-type')?.split(';')[0] === 'audio/mpeg' && response.body) {
      const length = Number(response.headers.get('content-length'));
      const range = response.headers.get('content-range');
      if (length > MAX_AUDIO_BYTES || (response.status === 206 && !(length > 0 && range === `bytes 0-${length - 1}/${length}`))) {
        await response.body.cancel();
        throw new Error('NCS가 전체 MP3 파일을 보내지 않았습니다.');
      }
      let bytes = 0;
      const limit = new Transform({ transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_AUDIO_BYTES) callback(new Error('NCS 음원 파일이 너무 큽니다.'));
        else callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body), limit, fs.createWriteStream(destination, { flags: 'wx' }), { signal });
      return;
    }
    if (!response.bodyUsed) await response.body?.cancel();
    if ([401, 403, 404, 410].includes(response.status)) throw new Error('NCS에서 다운로드가 제한되었거나 삭제된 곡입니다.');
    throw new Error(`NCS 다운로드에 실패했습니다. (HTTP ${response.status})`);
  }
  throw new Error('NCS 다운로드 주소를 확인하지 못했습니다.');
}
