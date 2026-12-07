// Export of beat grids, hot cues and phrases to Serato DJ and rekordbox.
//
// Serato reads its data from GEOB frames in the MP3's ID3 tag ("Serato BeatGrid", "Serato Markers2",
// "Serato Analysis", "Serato Autotags"); the layouts follow the reverse-engineered documentation
// used by Mixxx (github.com/Holzhaus/serato-tags). rekordbox imports grids and cues from its XML
// collection format (rekordbox.xml), which points at the audio files on the user's computer.

/* ---------- ID3v2 ---------- */
const syncsafe = value => Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]);
const readSyncsafe = (buffer, offset) => (buffer[offset] << 21) | (buffer[offset + 1] << 14) | (buffer[offset + 2] << 7) | buffer[offset + 3];
function geobFrame(version, description, data) {
  const body = Buffer.concat([Buffer.from([0]), Buffer.from('application/octet-stream\0', 'latin1'), Buffer.from('\0', 'latin1'),
    Buffer.from(`${description}\0`, 'latin1'), data]);
  const header = Buffer.alloc(10);
  header.write('GEOB', 0, 'latin1');
  if (version === 4) syncsafe(body.length).copy(header, 4);
  else header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}
// Composer (TCOM) is visible in Serato's library. UTF-16 with a BOM works in ID3v2.3 and v2.4.
function composerFrame(version, value) {
  const body = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(value, 'utf16le')]);
  const header = Buffer.alloc(10);
  header.write('TCOM', 0, 'latin1');
  if (version === 4) syncsafe(body.length).copy(header, 4);
  else header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

function composerText(body) {
  const text = body.subarray(1);
  const encoding = body[0];
  let value;
  if (encoding === 1) {
    const bigEndian = text[0] === 0xfe && text[1] === 0xff;
    value = new TextDecoder(bigEndian ? 'utf-16be' : 'utf-16le').decode(text);
  } else if (encoding === 2) value = new TextDecoder('utf-16be').decode(text);
  else value = text.toString(encoding === 3 ? 'utf8' : 'latin1');
  // Replace the stars when a previously exported file is uploaded and exported again.
  return value.replace(/^★{1,5}(?: · |(?=\u0000*$))/u, '').replace(/\u0000+$/u, '');
}

// Adds or replaces Serato's GEOB frames and prefixes Composer when a 1–5 star rating is given.
export function withGeobFrames(mp3, frames, { stars = 0 } = {}) {
  let version = 3;
  let kept = [];
  let audioStart = 0;
  const rated = Number.isInteger(stars) && stars >= 1 && stars <= 5;
  let composer = '';
  if (mp3.length >= 10 && mp3.toString('latin1', 0, 3) === 'ID3' && (mp3[3] === 3 || mp3[3] === 4) && !(mp3[5] & 0xc0)) {
    version = mp3[3];
    const size = readSyncsafe(mp3, 6);
    audioStart = 10 + size + (mp3[5] & 0x10 ? 10 : 0);
    let offset = 10;
    while (offset + 10 <= 10 + size) {
      const id = mp3.toString('latin1', offset, offset + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const frameSize = version === 4 ? readSyncsafe(mp3, offset + 4) : mp3.readUInt32BE(offset + 4);
      const end = offset + 10 + frameSize;
      if (end > 10 + size) break;
      const frame = mp3.subarray(offset, end);
      // Older Serato frames are replaced by the new ones.
      const isSerato = frames.length && id === 'GEOB' && frame.subarray(10).toString('latin1').includes('Serato ');
      if (rated && id === 'TCOM') composer = composerText(frame.subarray(10));
      else if (!isSerato) kept.push(frame);
      offset = end;
    }
  } else if (mp3.length >= 10 && mp3.toString('latin1', 0, 3) === 'ID3') {
    if (!frames.length) return mp3;
    // An ID3 tag this writer does not handle (ID3v2.2, unsynchronised): it is replaced.
    audioStart = 10 + readSyncsafe(mp3, 6);
    kept = [];
  }
  const newFrames = frames.map(({ description, data }) => geobFrame(version, description, data));
  if (rated) newFrames.push(composerFrame(version, '★'.repeat(stars) + (composer ? ` · ${composer}` : '')));
  const padding = Buffer.alloc(1024);
  const body = Buffer.concat([...kept, ...newFrames, padding]);
  const header = Buffer.from([0x49, 0x44, 0x33, version, 0, 0, ...syncsafe(body.length)]);
  return Buffer.concat([header, body, mp3.subarray(audioStart)]);
}

/* ---------- Serato data ---------- */
function seratoBeatGrid(grid) {
  const markers = grid.markers?.length ? grid.markers : [{ time: grid.firstBeat, bpm: grid.bpm }];
  const parts = [Buffer.from([0x01, 0x00]), Buffer.alloc(4)];
  parts[1].writeUInt32BE(markers.length);
  markers.forEach((marker, index) => {
    const entry = Buffer.alloc(8);
    entry.writeFloatBE(Math.max(0, marker.time), 0);
    if (index < markers.length - 1) {
      // Beats until the next marker.
      const next = markers[index + 1];
      entry.writeUInt32BE(Math.max(1, Math.round((next.time - marker.time) / (60 / marker.bpm))), 4);
    } else entry.writeFloatBE(marker.bpm, 4);
    parts.push(entry);
  });
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}
function seratoEntry(name, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([Buffer.from(`${name}\0`, 'latin1'), length, data]);
}
const hexColor = hex => {
  const value = String(hex || '#cc0000').replace('#', '');
  return [0, 2, 4].map(offset => parseInt(value.slice(offset, offset + 2), 16) || 0);
};
function seratoMarkers2(cues, { lock = true } = {}) {
  const entries = [seratoEntry('COLOR', Buffer.from([0x00, 0xff, 0xff, 0xff]))];
  for (const cue of cues) {
    const label = Buffer.from(`${cue.label || ''}\0`, 'utf8');
    const data = Buffer.alloc(12);
    data[0] = 0;
    data[1] = cue.slot;
    data.writeUInt32BE(Math.max(0, Math.round(cue.time * 1000)), 2);
    data[6] = 0;
    Buffer.from(hexColor(cue.color)).copy(data, 7);
    data.writeUInt16BE(0, 10);
    entries.push(seratoEntry('CUE', Buffer.concat([data, label])));
  }
  // A loop cue is also a saved loop in the same slot (Serato keeps loops apart from cues).
  for (const cue of cues.filter(item => item.end > item.time)) {
    const label = Buffer.from(`${cue.label || ''}\0`, 'utf8');
    const data = Buffer.alloc(20);
    data[1] = cue.slot;
    data.writeUInt32BE(Math.max(0, Math.round(cue.time * 1000)), 2);
    data.writeUInt32BE(Math.max(0, Math.round(cue.end * 1000)), 6);
    data.writeUInt32BE(0xffffffff, 10);
    Buffer.from([0, ...hexColor(cue.color)]).copy(data, 14);
    entries.push(seratoEntry('LOOP', Buffer.concat([data, label])));
  }
  // With the grid exported it is locked, so Serato does not re-analyse it.
  entries.push(seratoEntry('BPMLOCK', Buffer.from([lock ? 0x01 : 0x00])));
  const payload = Buffer.concat([Buffer.from([0x01, 0x01]), ...entries, Buffer.from([0x00])]);
  const base64 = payload.toString('base64').replace(/=+$/, '');
  const lines = base64.match(/.{1,72}/g).join('\n');
  const data = Buffer.concat([Buffer.from([0x01, 0x01]), Buffer.from(lines, 'latin1')]);
  return data.length >= 470 ? data : Buffer.concat([data, Buffer.alloc(470 - data.length)]);
}
function seratoAutotags(bpm) {
  return Buffer.concat([Buffer.from([0x01, 0x01]), Buffer.from(`${bpm.toFixed(2)}\0-3.000\0${'0.000'}\0`, 'latin1')]);
}
/* Serato's overview waveform: 240 columns of 16 cells, top to bottom; a cell is 1 outside the waveform and
   brighter towards its middle (as Serato writes it). peaks: the overall level, `rate` per second. */
export function seratoOverview(wave, duration, shift = 0) {
  const peaks = Buffer.from(wave?.peaks || '', 'base64');
  const rate = Number(wave?.rate) || 100;
  const total = Math.max(1, duration + shift);
  const data = Buffer.alloc(2 + 240 * 16, 1);
  data[0] = 0x01;
  data[1] = 0x05;
  for (let column = 0; column < 240; column += 1) {
    const from = Math.max(0, Math.floor(((column * total) / 240 - shift) * rate));
    const to = Math.min(peaks.length, Math.ceil((((column + 1) * total) / 240 - shift) * rate));
    let level = 0;
    for (let index = from; index < to; index += 1) level = Math.max(level, (peaks[index] / 255) * 0.85);
    for (let cell = 0; cell < 16; cell += 1) {
      const distance = Math.abs(cell - 7.5) / 8;
      data[2 + column * 16 + cell] = distance < level * 0.6 ? 129 : distance < level ? 86 : 1;
    }
  }
  return data;
}
/* The MP3 with Serato's data. mode 'full': beat grid (locked), BPM, analysis flag, overview waveform and the
   hot cues and loops; mode 'cues': only the hot cues and loops (Serato analyses the rest itself). */
export function seratoTaggedMp3(mp3, { grid, cues, overview = null, stars = 0 }, mode = 'full') {
  if (mode === 'cues' || !grid) return withGeobFrames(mp3, [{ description: 'Serato Markers2', data: seratoMarkers2(cues || [], { lock: false }) }], { stars });
  const frames = [
    { description: 'Serato Analysis', data: Buffer.from([0x02, 0x01]) },
    { description: 'Serato Autotags', data: seratoAutotags(grid.bpm) },
    { description: 'Serato BeatGrid', data: seratoBeatGrid(grid) },
    ...(overview ? [{ description: 'Serato Overview', data: overview }] : []),
    { description: 'Serato Markers2', data: seratoMarkers2(cues || []) }
  ];
  return withGeobFrames(mp3, frames, { stars });
}
/* The hot cues and saved loops Serato stored in an MP3's tag ("Serato Markers2"), so a track that arrives
   with cues keeps them: [{ slot, time, label, color, end? }] in seconds of the file as Serato plays it. */
export function readSeratoCues(tag) {
  if (!tag || tag.length < 10 || tag.toString('latin1', 0, 3) !== 'ID3' || !(tag[3] === 3 || tag[3] === 4) || (tag[5] & 0xc0)) return [];
  const version = tag[3];
  const size = Math.min(tag.length - 10, readSyncsafe(tag, 6));
  let offset = 10;
  let data = null;
  while (offset + 10 <= 10 + size) {
    const id = tag.toString('latin1', offset, offset + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = version === 4 ? readSyncsafe(tag, offset + 4) : tag.readUInt32BE(offset + 4);
    const body = tag.subarray(offset + 10, offset + 10 + frameSize);
    offset += 10 + frameSize;
    if (id !== 'GEOB') continue;
    // encoding, MIME , file name , description , data (latin1 strings in Serato's frames).
    let at = 1;
    const field = () => { const end = body.indexOf(0, at); const text = body.toString('latin1', at, end < 0 ? body.length : end); at = end < 0 ? body.length : end + 1; return text; };
    field(); field();
    if (field() === 'Serato Markers2') { data = body.subarray(at); break; }
  }
  if (!data || data.length < 3) return [];
  const text = data.subarray(2).toString('latin1').replace(/[^A-Za-z0-9+/]/g, '');
  const payload = Buffer.from(text, 'base64');
  const cues = new Map();
  const loops = [];
  let at = 2;
  while (at < payload.length) {
    const nameEnd = payload.indexOf(0, at);
    if (nameEnd <= at || nameEnd + 5 > payload.length) break;
    const name = payload.toString('latin1', at, nameEnd);
    const length = payload.readUInt32BE(nameEnd + 1);
    const entry = payload.subarray(nameEnd + 5, nameEnd + 5 + length);
    at = nameEnd + 5 + length;
    const label = start => { const end = entry.indexOf(0, start); return entry.toString('utf8', start, end < 0 ? entry.length : end); };
    const hex = (from) => `#${[...entry.subarray(from, from + 3)].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
    if (name === 'CUE' && entry.length >= 12) cues.set(entry[1], { slot: entry[1], time: entry.readUInt32BE(2) / 1000, color: hex(7), label: label(12) });
    else if (name === 'LOOP' && entry.length >= 20) loops.push({ slot: entry[1], time: entry.readUInt32BE(2) / 1000, end: entry.readUInt32BE(6) / 1000, color: hex(15), label: label(20) });
  }
  // A saved loop in a slot without a cue becomes a loop cue there; one on a cue's slot gives it its end.
  for (const loop of loops) {
    const cue = cues.get(loop.slot);
    if (cue && Math.abs(cue.time - loop.time) < 0.01) cue.end = loop.end;
    else if (!cue) cues.set(loop.slot, loop);
  }
  return [...cues.values()].filter(cue => cue.slot >= 0 && cue.slot <= 7).sort((a, b) => a.slot - b.slot);
}
/* ---------- rekordbox XML ----------
   rekordbox gets the hot cues and loops (it analyses the grid and the waveform itself). The package
   carries the playlist's tracks as a fragment of rekordbox's XML collection format (a "PLAYLIST\t<name>"
   line, then a <TRACK> block per track whose TrackID and folder are placeholders). The apply script keeps
   one fragment per playlist and writes from all of them the one rekordbox.xml that rekordbox is pointed at
   once (Music/mixet/rekordbox.xml), numbering the tracks and pointing each at its file where the script
   put it. */
const escapeXml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const XML_DIR_PLACEHOLDER = '__MIXET_DIR__';
const KINDS = { '.mp3': 'MP3 File', '.wav': 'WAV File', '.flac': 'FLAC File', '.m4a': 'M4A File', '.aac': 'M4A File', '.aiff': 'AIFF File', '.aif': 'AIFF File', '.ogg': 'OGG File' };
export function rekordboxFragment(tracks, playlistName) {
  const lines = [`PLAYLIST\t${escapeXml(playlistName)}`];
  for (const track of tracks) {
    lines.push(`    <TRACK TrackID="__ID__" Name="${escapeXml(track.title)}" Artist="${escapeXml(track.artist)}" Kind="${KINDS[track.ext] || 'MP3 File'}" Size="${track.size || 0}"`
      + ` TotalTime="${Math.round(track.duration || 0)}"${track.key ? ` Tonality="${escapeXml(track.key)}"` : ''}`
      + ` Album="${escapeXml(track.album)}" Genre="${escapeXml(track.genre)}"`
      + (track.year ? ` Year="${escapeXml(track.year)}"` : '')
      + (track.bpm ? ` AverageBpm="${Number(track.bpm).toFixed(2)}"` : '')
      // rekordbox's rating: 0, 51, 102, 153, 204, 255 for 0–5 stars.
      + (track.stars ? ` Rating="${[0, 51, 102, 153, 204, 255][track.stars]}"` : '')
      + ` Location="${XML_DIR_PLACEHOLDER}/${escapeXml(encodeURIComponent(track.name))}">`);
    for (const cue of track.cues || []) {
      const [red, green, blue] = hexColor(cue.color);
      const start = cue.time.toFixed(3);
      const position = cue.end > cue.time ? `Type="4" Start="${start}" End="${cue.end.toFixed(3)}"` : `Type="0" Start="${start}"`;
      const mark = `      <POSITION_MARK Name="${escapeXml(cue.label)}" ${position}`;
      lines.push(`${mark} Num="${cue.slot}" Red="${red}" Green="${green}" Blue="${blue}"/>`, `${mark} Num="-1"/>`);
    }
    lines.push('    </TRACK>');
  }
  return `${lines.join('\n')}\n`;
}

/* ---------- rekordbox package ----------
     <playlist>/
       <the tracks>
       mixet 적용 (Windows).bat
       mixet 적용 (Mac).command
       .mixet/   manifest, the apply scripts (PowerShell, Perl), the rekordbox fragment, the guide
   The script copies the tracks to Music/mixet/<playlist> (unless they already are in the Music folder),
   writes rekordbox.xml and ends with a dialog that says what to click in rekordbox and opens it. */
export const WINDOWS_LAUNCHER = '@echo off\r\nattrib +h "%~dp0.mixet" >nul 2>&1\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0.mixet\\apply.ps1"\r\nif errorlevel 1 pause\r\n';
export const MAC_LAUNCHER = '#!/bin/bash\ncd "$(dirname "$0")" || exit 1\n/usr/bin/perl .mixet/apply.pl || read -n 1 -s -r -p "오류가 있습니다. 아무 키나 누르세요."\n';
export function rekordboxGuide(name) {
  return [
    `mixet → rekordbox: ${name} (핫 큐·메모리 큐)`,
    '',
    '1. ZIP을 풀고 "mixet 적용"을 실행합니다.',
    '   Windows: "mixet 적용 (Windows).bat" 더블클릭. "Windows의 PC 보호" 창이 뜨면 "추가 정보" → "실행".',
    '   Mac: "mixet 적용 (Mac).command"를 오른쪽 클릭 → "열기" (처음 한 번. 막히면 시스템 설정 → 개인정보 보호 및 보안 → "그래도 열기").',
    '2. 곡이 음악 폴더의 mixet/<재생 목록> 폴더로 복사되고(압축을 푼 폴더는 지워도 됨), 안내 창이 뜹니다.',
    '3. 처음 한 번만: rekordbox 환경설정 → 고급 → 데이터베이스 → rekordbox xml의 "Imported Library"에 붙여 넣기',
    '   (음악 폴더/mixet/rekordbox.xml, 경로가 클립보드에 복사돼 있음), 환경설정 → 보기 → 레이아웃에서 "rekordbox xml" 켜기.',
    `4. 왼쪽 rekordbox xml(새로 고침) → 재생 목록 → "${name}" 오른쪽 클릭 → "컬렉션으로 가져오기". 이미 있는 곡이면 덮어쓰기.`,
    '   핫 큐마다 이름과 위치가 같은 메모리 큐가 들어갑니다. 핫 루프는 같은 구간의 메모리 루프로도 저장됩니다.',
    ''
  ].join('\r\n');
}
