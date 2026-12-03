'use strict';
/* mixet DJ tools: precise BPM grid analysis, track edit mode and the track editor (grid, phrases, hot
   cues), the hot cues mix mode places on its own, Serato / rekordbox export with guides, and the
   per-track tempo of mix mode.
   Loaded before app.js; everything here runs only when called, so it may use app.js's and mix.js's
   globals (state, api, mixer, ...). */

const CUE_LETTERS = 'ABCDEFGH';
// Hot cue colours tuned to mixet's violet theme (same lightness and saturation, eight distinct hues).
const CUE_COLORS_UI = ['#8b7bff', '#ff5fa2', '#ff7a59', '#ffb547', '#6fd68a', '#3cc8c8', '#5aa9ff', '#c27bff'];

/* The track editor plays the track decoded in Web Audio, not through an <audio> element: an element's
   MP3 seek can land up to a frame (26 ms) away from where it reports, which would put the playhead and
   the metronome off the music. Decoded, every position is exact to the sample, and the metronome is
   scheduled on the same clock. Same interface as the element where the editor needs it. */
class BufferPlayer {
  constructor(url, volume) {
    const Context = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Context();
    this.gain = this.ctx.createGain();
    this.gain.gain.value = volume;
    this.gain.connect(this.ctx.destination);
    this.offset = 0;
    this.startedAt = 0;
    this.source = null;
    this.buffer = null;
    this.listeners = { play: [], pause: [] };
    this.ready = fetch(url, { credentials: 'same-origin' }).then(response => response.arrayBuffer())
      .then(data => this.ctx.decodeAudioData(data)).then(buffer => { this.buffer = buffer; return buffer; });
  }
  get paused() { return !this.source; }
  get duration() { return this.buffer?.duration || 0; }
  get currentTime() {
    if (!this.source) return this.offset;
    const raw = this.offset + (this.ctx.currentTime - this.startedAt);
    const loop = this.loopRange;
    // Inside a loop the source wraps from its end back to its start by itself.
    if (loop && this.offset < loop.end && raw >= loop.end) return loop.start + ((raw - loop.end) % (loop.end - loop.start));
    return Math.min(this.duration, raw);
  }
  // Loops start-end (seconds) until cleared with null; the playing source restarts where it is.
  setLoop(range) {
    const playing = Boolean(this.source);
    const time = this.currentTime;
    if (playing) this.stopSource();
    this.loopRange = range && range.end > range.start ? { start: range.start, end: range.end } : null;
    this.offset = time;
    if (playing) this.startSource();
  }
  set currentTime(time) {
    const playing = Boolean(this.source);
    if (playing) this.stopSource();
    this.offset = Math.max(0, Math.min(this.duration || time, time));
    if (playing) this.startSource();
  }
  // The AudioContext time at which track time `time` plays (while playing).
  contextTimeOf(time) { return this.startedAt + (time - this.offset); }
  addEventListener(type, handler) { this.listeners[type]?.push(handler); }
  emit(type) { for (const handler of this.listeners[type] || []) handler(); }
  startSource() {
    const source = this.ctx.createBufferSource();
    source.buffer = this.buffer;
    source.connect(this.gain);
    if (this.loopRange) Object.assign(source, { loop: true, loopStart: this.loopRange.start, loopEnd: this.loopRange.end });
    this.startedAt = this.ctx.currentTime + 0.02;
    source.start(this.startedAt, this.offset);
    source.onended = () => {
      if (this.source !== source) return;
      this.offset = this.duration;
      this.source = null;
      this.emit('pause');
    };
    this.source = source;
  }
  stopSource() {
    const source = this.source;
    this.source = null;
    if (source) {
      source.onended = null;
      try { source.stop(); } catch { /* already stopped */ }
    }
  }
  async play() {
    if (this.source) return;
    await this.ready;
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.offset >= this.duration - 0.05) this.offset = 0;
    this.startSource();
    this.emit('play');
  }
  pause() {
    if (!this.source) return;
    this.offset = this.currentTime;
    this.stopSource();
    this.emit('pause');
  }
  dispose() {
    this.stopSource();
    void this.ctx.close().catch(() => {});
  }
}
const PHRASE_COLORS = { intro: '#4f8dff', build: '#ffb02e', drop: '#ff4d5e', break: '#2ec4a5', verse: '#8a8fa3', outro: '#6e5af0' };
// Keyboard in the track editor, laid out like rekordbox's export mode (deck keys for play and hot cues,
// arrows to move and to change track).
const TRACK_SHORTCUTS = [
  ['Space', '재생 / 일시정지'], ['← / →', '1박 이동 (Shift: 1마디, Ctrl: 8마디)'], ['↑ / ↓', '이전 곡 / 다음 곡'],
  ['1 ~ 8', '핫 큐 A~H로 이동해 재생'], ['Shift + 1 ~ 8', '재생 위치에 핫 큐 A~H 지정'], ['Alt + 1 ~ 8', '핫 큐 A~H 지우기'],
  ['Home / End', '곡 처음 / 끝'], ['+ / −', '확대 / 축소'], ['0', '곡 전체 보기'], ['[ / ]', '그리드 1ms 앞/뒤로 (Shift: 10ms)'],
  ['Q', '박자에 맞추기 켜기/끄기'], ['M', '메트로놈 켜기/끄기'], ['Ctrl + Z / Ctrl + Shift + Z', '실행 취소 / 다시 실행'], ['Esc', '닫기']
];
// rekordbox's phrase kinds for dance music; an older "verse" is shown as Up.
const PHRASE_NAMES = { intro: 'Intro', build: 'Up', drop: 'Chorus', break: 'Down', outro: 'Outro' };
const phraseName = label => PHRASE_NAMES[label === 'verse' ? 'build' : label] || label;

function xmlAttributes(fields) {
  return Object.entries(fields).map(([name, value]) => {
    if (value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value))) return '';
    // XML 1.0 forbids some code points even when escaped. Keep attribute whitespace on round trips.
    const text = String(value).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
    return ` ${name}="${escapeHtml(text).replace(/[\t\n\r]/g, char => `&#${char.charCodeAt(0)};`)}"`;
  }).join('');
}

// The versioned mixet format uses the track timeline in seconds, as shown in the editor.
function trackMetadataXml(name, files, scope) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>',
    `<mixet${xmlAttributes({ version: 1, scope, name, timeUnit: 'seconds' })}>`];
  for (const file of files) {
    const bpm = Number(file.grid?.bpm) || Number(file.bpm) || null;
    lines.push(`  <track${xmlAttributes({
      title: file.title, artist: file.artist, filename: file.relative || file.name, duration: file.duration > 0 ? file.duration : null,
      bpm, key: file.key, camelot: file.camelot, energy: file.energy
    })}>`);
    const precise = file.precise;
    if (file.grid || precise?.markers?.length) {
      lines.push(`    <beatGrid${xmlAttributes({ firstBeat: file.grid?.firstBeat, steady: precise?.steady, bpmMin: precise?.bpmMin, bpmMax: precise?.bpmMax })}>`);
      for (const { time, bpm, beat, beats } of precise?.markers || []) {
        lines.push(`      <tempoMarker${xmlAttributes({ time, bpm, beat, beats })}/>`);
      }
      lines.push('    </beatGrid>');
    }
    for (const { slot, time, end, label, color } of file.cues || []) {
      lines.push(`    <cue${xmlAttributes({ slot, time, end, label, color })}/>`);
    }
    for (const { label, start, end, startBar, bars } of precise?.phrases || []) {
      lines.push(`    <phrase${xmlAttributes({ label, start, end, startBar, bars })}/>`);
    }
    lines.push('  </track>');
  }
  return `${lines.join('\n')}\n</mixet>\n`;
}

const dj = {
  /* ---------- Precise grid analysis ---------- */
  // Asks whether phrases (intro, build-up, drop, ...) should be analysed too. Returns true, false or
  // null (cancelled).
  async askPhrases(title, message) {
    const result = await uiPick({
      title, message: message || 'BPM 그리드를 아주 정밀하게 다시 분석합니다. 곡 구조(Intro·Up·Chorus·Down·Outro)를 찾는 프레이즈 분석도 함께 할까요? 프레이즈 분석은 시간이 조금 더 걸립니다.',
      choices: [{ value: 'phrases', label: '그리드 + 프레이즈 분석' }, { value: 'grid', label: '그리드만 분석' }],
      confirmLabel: '분석 시작',
      run: async value => value
    });
    return result == null ? null : result === 'phrases';
  },
  async analyzeFile(id) {
    const file = state.folderData?.files.find(item => item.id === id);
    if (!file) return;
    const phrases = await this.askPhrases('BPM 그리드 정밀 분석', `“${file.title}”의 BPM 그리드를 아주 정밀하게 분석합니다. 곡 구조(Intro·Up·Chorus 등)를 찾는 프레이즈 분석도 함께 할까요?`);
    if (phrases == null) return;
    try {
      await api(`/api/files/${encodeURIComponent(id)}/grid`, { method: 'POST', body: { phrases } });
      mixer.info.delete(id);
      toast('정밀 분석을 시작했습니다. 곡 길이에 따라 몇 초 걸립니다.');
      await refreshAll();
    } catch (error) { toast(error.message, 'error'); }
  },
  async analyzeFolder() {
    const folder = state.folderData?.folder;
    if (!folder) return;
    const phrases = await this.askPhrases('믹셋 전체 BPM 그리드 정밀 분석');
    if (phrases == null) return;
    try {
      const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/grid`, { method: 'POST', body: { phrases } });
      for (const file of state.folderData.files) mixer.info.delete(file.id);
      toast(`${result.count}곡을 정밀 분석합니다. 진행 상황은 믹셋 제목 아래에 표시됩니다.`);
      await refreshAll();
    } catch (error) { toast(error.message, 'error'); }
  },

  /* ---------- Track edit mode ----------
     Analyses every track's beat grid and phrases, shows the hot cues, and opens the track editor
     (grid, phrases, hot cues) from each row. Mix mode includes all of it, so only one is on. */
  async setHotcue(enabled) {
    const folder = state.folderData?.folder;
    if (!folder) return;
    try {
      if (!enabled) {
        await api(`/api/folders/${encodeURIComponent(folder.id)}/hotcue`, { method: 'PATCH', body: { enabled: false } });
        toast('곡 분석/편집 꺼짐 · 진행 중이던 그리드·파형 분석은 멈췄고, 이미 만든 그리드·프레이즈·핫 큐는 남아 있습니다.');
        return refreshAll();
      }
      const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/hotcue`, { method: 'PATCH', body: { enabled: true } });
      if (result.mix) applyMix(folder.id, result.mix);
      toast(`곡 분석/편집 켜짐${result.analyzing ? ` · ${result.analyzing}곡 그리드·프레이즈 분석 중` : ''}. 곡 아래 "곡 편집"으로 엽니다.`);
      await refreshAll();
    } catch (error) {
      toast(error.message, 'error');
      $('#hotcueToggle').checked = !enabled;
    }
    return undefined;
  },
  /* Hot cues placed automatically (unless a track's cues were set by hand), like a DJ prepares a track,
     from the preset and its options (see mixCuesFor). A cue whose point would be before the track's
     start is left out. In mix mode they follow the mix: when a transition changes, its cues move with it. */
  // The folder's hot cue preset: manual, mix (only with mix mode) or phrase.
  cuePreset() {
    const folder = state.folderData?.folder;
    // Older names: "empty" was set by hand; "auto" (4.9) followed the mix in mix mode, the drop otherwise.
    const raw = { empty: 'manual', auto: folder?.mix?.enabled ? 'mix' : 'phrase' }[folder?.hotcue?.preset] || folder?.hotcue?.preset;
    if (raw === 'mix' && !folder?.mix?.enabled) return 'phrase';
    return ['manual', 'mix', 'phrase'].includes(raw) ? raw : (folder?.mix?.enabled ? 'mix' : 'phrase');
  },
  // Every track's cues from the preset again (cues set by hand too).
  async resetCues(fromPreset = false) {
    const folder = state.folderData?.folder;
    if (!folder) return;
    const preset = this.cuePreset();
    if (preset === 'manual') return;
    if (!fromPreset && !await uiConfirm(`모든 곡의 핫 큐를 ${preset === 'mix' ? '믹스 모드' : '프레이즈 모드'} 설정대로 다시 지정합니다. 직접 고친 핫 큐도 바뀝니다.`, '핫 큐 재설정')) return;
    try {
      await api(`/api/folders/${encodeURIComponent(folder.id)}/cues`, { method: 'PUT', body: { cues: this.mixCuesFor(visibleFiles()), force: true } });
      await refreshAll();
      toast(`핫 큐를 ${preset === 'mix' ? '믹스' : '프레이즈'} 기준으로 지정했습니다.`);
    } catch (error) { toast(error.message, 'error'); }
  },
  // The preset's options (hot cue settings dialog), with the defaults the server uses too.
  cueOptions() {
    const raw = state.folderData?.folder?.hotcue?.options || {};
    const bars = (value, fallback) => (Array.isArray(value) && value.length ? value : fallback);
    return {
      mix: { start: raw.mix?.start ?? true, build: raw.mix?.build ?? true, before: raw.mix?.before ?? true, bars: bars(raw.mix?.bars, [16]) },
      phrase: { intro: raw.phrase?.intro ?? true, drop: raw.phrase?.drop ?? true, build: raw.phrase?.build ?? true, before: raw.phrase?.before ?? false, bars: bars(raw.phrase?.bars, [16, 8]) }
    };
  },
  /* The cues of every track from the preset. Points are collected with a priority, merged where two fall
     on the same beat (the higher priority names it), then sorted by time into slots A–H (8 at most).
     Mix preset (each track after the first): the mix start, its build-up start, n bars before the mix
     start. A mix cue on the build-up's start keeps the mix name ("Mix Start", "Mix -16 Bars").
     Phrase preset: the intro, and for every drop its build-up start, n bars before it and the drop. A
     "n bars before the drop" cue that lands on a build-up or the intro is named after it ("Build",
     "Intro"). With several drops they are numbered. Over 8 cues, the least important give way; in the
     phrase preset a point counts less the later it is in the track (up to 1.5 priority at the end), so a
     late drop gives way before an early build-up. */
  mixCuesFor(files) {
    const preset = this.cuePreset();
    const mixing = preset === 'mix' && Boolean(state.folderData?.folder?.mix?.enabled);
    const options = this.cueOptions();
    const cues = {};
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const grid = gridOf(file);
      const points = [];
      if (!grid.bpm) {
        cues[file.id] = [];
        continue;
      }
      const bar = grid.beat * 4;
      const add = (time, label, priority) => { if (time != null && time >= 0) points.push({ time, label, priority }); };
      const before = (point, count) => snapToGrid(point - count * bar, grid.firstBeat, grid.beat, 4);
      const phrases = file.precise?.phrases || [];
      const starts = label => phrases.filter((phrase, i) => phrase.label === label && phrases[i - 1]?.label !== label);
      if (mixing) {
        if (index > 0) {
          const mixStart = transitionInQueue(files, index - 1).bIn;
          if (options.mix.start) add(mixStart, 'Mix Start', 3);
          if (options.mix.before) for (const count of options.mix.bars) add(before(mixStart, count), `Mix -${count} Bars`, 3);
          // The build-up the track comes in on (the last one starting at or before the mix start, else the first).
          const builds = starts('build');
          const build = [...builds].reverse().find(phrase => phrase.start <= mixStart + grid.beat / 2) || builds[0];
          if (options.mix.build && build) add(build.start, 'Build', 1);
        }
      } else if (preset === 'phrase') {
        const intro = phrases[0]?.label === 'intro' ? phrases[0] : null;
        if (options.phrase.intro && intro) add(intro.start, 'Intro', 2);
        const drops = starts('drop');
        drops.forEach((drop, k) => {
          const number = drops.length > 1 ? ` ${k + 1}` : '';
          // Lead-in cues stay after the previous drop has ended (not inside it).
          let previousDrop = -Infinity;
          if (k > 0) {
            let i = phrases.indexOf(drops[k - 1]);
            while (phrases[i + 1]?.label === 'drop') i += 1;
            previousDrop = phrases[i].end - grid.beat / 2;
          }
          // Its build-up: the build phrase right before the drop (between the previous drop and this one).
          const build = phrases.find((phrase, i) => phrase.label === 'build' && phrases[i + 1] === drop && phrase.start >= previousDrop);
          if (options.phrase.build && build) add(build.start, `Build${number}`, 2);
          if (options.phrase.before) {
            for (const count of options.phrase.bars) {
              const time = before(drop.start, count);
              if (time <= previousDrop) continue;
              // On a build-up's or the intro's start it is named after that phrase.
              const on = phrases.find(phrase => (phrase.label === 'build' || phrase.label === 'intro') && Math.abs(phrase.start - time) < grid.beat / 2);
              if (on) add(on.start, on.label === 'intro' ? 'Intro' : `Build${number}`, 2);
              else add(time, `Drop${number} -${count} Bars`, 1);
            }
          }
          if (options.phrase.drop) add(drop.start, `Drop${number}`, 3);
        });
      }
      // Merge points on the same beat (the higher priority's name), then slots by time.
      const merged = [];
      for (const point of points.sort((a, b) => a.time - b.time || b.priority - a.priority)) {
        const same = merged.find(other => Math.abs(other.time - point.time) < grid.beat / 2);
        if (!same) merged.push({ ...point });
        else if (point.priority > same.priority) Object.assign(same, { label: point.label, priority: point.priority });
      }
      // More than 8: the least important points give way (the latest first among equals).
      const length = Number(file.duration) || phrases[phrases.length - 1]?.end || 0;
      const weight = point => (preset === 'phrase' && length > 0 ? point.priority - 1.5 * Math.min(1, point.time / length) : point.priority);
      while (merged.length > 8) {
        let drop = merged.length - 1;
        for (let i = merged.length - 1; i >= 0; i -= 1) if (weight(merged[i]) < weight(merged[drop])) drop = i;
        merged.splice(drop, 1);
      }
      cues[file.id] = merged.map((point, slot) => ({ slot, time: Math.round(point.time * 1000) / 1000, label: point.label, color: CUE_COLORS_UI[slot] }));
    }
    return cues;
  },
  // Hot cue settings dialog: the preset and its options; saving places the cues again.
  openCueSettings() {
    const folder = state.folderData?.folder;
    if (!folder) return;
    const options = this.cueOptions();
    const layer = $('#cueModal');
    const form = $('#cueForm');
    const mixAvailable = Boolean(folder.mix?.enabled);
    form.elements.preset.value = this.cuePreset();
    form.querySelector('[value="mix"]').disabled = !mixAvailable;
    $('#cueMixNote').hidden = mixAvailable;
    for (const [group, values] of Object.entries(options)) {
      for (const [key, value] of Object.entries(values)) {
        if (key === 'bars') for (const box of $$(`[name="${group}-bars"]`, form)) box.checked = value.includes(Number(box.value));
        else if (form.elements[`${group}-${key}`]) form.elements[`${group}-${key}`].checked = value;
      }
    }
    $('#cueError').textContent = '';
    const sync = () => {
      const preset = form.elements.preset.value;
      $('#cueMixOptions').hidden = preset !== 'mix';
      $('#cuePhraseOptions').hidden = preset !== 'phrase';
      for (const group of ['mix', 'phrase']) {
        const enabled = form.elements[`${group}-before`].checked;
        for (const box of $$(`[name="${group}-bars"]`, form)) box.disabled = !enabled;
      }
    };
    form.onchange = event => {
      // Mix: one bar count; phrase: up to two (the oldest choice gives way).
      const box = event.target;
      if (box.name === 'mix-bars' && box.checked) for (const other of $$('[name="mix-bars"]', form)) other.checked = other === box;
      if (box.name === 'phrase-bars' && box.checked) {
        const on = $$('[name="phrase-bars"]', form).filter(other => other.checked);
        if (on.length > 2) on.find(other => other !== box).checked = false;
      }
      if (box.name?.endsWith('-bars') && !box.checked && !$$(`[name="${box.name}"]`, form).some(other => other.checked)) box.checked = true;
      sync();
    };
    sync();
    form.onsubmit = async event => {
      event.preventDefault();
      const read = group => ({
        ...Object.fromEntries(['start', 'build', 'before', 'intro', 'drop'].filter(key => form.elements[`${group}-${key}`]).map(key => [key, form.elements[`${group}-${key}`].checked])),
        bars: $$(`[name="${group}-bars"]`, form).filter(box => box.checked).map(box => Number(box.value))
      });
      const preset = form.elements.preset.value;
      try {
        const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/hotcue`, { method: 'PATCH', body: { enabled: true, preset, options: { mix: read('mix'), phrase: read('phrase') } } });
        folder.hotcue = result.hotcue;
        closeModal(layer);
        if (preset !== 'manual') await this.resetCues(true);
        else toast('핫 큐 직접 지정 · 지금 있는 핫 큐는 그대로 두고 자동으로 바꾸지 않습니다.');
        await refreshAll();
      } catch (error) { $('#cueError').textContent = error.message; }
    };
    openModal(layer);
  },
  // The whole mixset's grids and phrases analysed again from scratch (track edit mode).
  async analyzeAll() {
    const folder = state.folderData?.folder;
    if (!folder) return;
    if (!await uiConfirm('믹셋의 모든 곡의 BPM 그리드와 프레이즈를 처음부터 다시 분석합니다. 직접 조정한 그리드와 프레이즈도 분석 결과로 바뀝니다.', '곡 전체 분석')) return;
    try {
      const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/grid`, { method: 'POST', body: { phrases: true, reset: true } });
      for (const file of state.folderData.files) mixer.info.delete(file.id);
      toast(`${result.count}곡을 분석합니다. 진행 상황은 믹셋 제목 아래에 표시됩니다.`);
      await refreshAll();
    } catch (error) { toast(error.message, 'error'); }
  },
  // Where the track mixes in and out in mix mode (track times), for the track editor.
  mixRanges(file) {
    const folder = state.folderData?.folder;
    if (!folder?.mix?.enabled) return [];
    const files = visibleFiles();
    const index = files.findIndex(item => item.id === file.id);
    if (index < 0) return [];
    const ranges = [];
    if (index > 0) {
      const t = transitionInQueue(files, index - 1);
      ranges.push({ from: t.bIn, to: t.bIn + t.length * tempoPlan(t, files[index - 1], file).rateB, label: `믹스 인 ← ${files[index - 1].title}`, color: '--mix-b' });
    }
    if (index < files.length - 1) {
      const t = transitionInQueue(files, index);
      ranges.push({ from: t.aOut, to: t.aOut + t.length * tempoPlan(t, file, files[index + 1]).rateA, label: `믹스 아웃 → ${files[index + 1].title}`, color: '--mix-a' });
    }
    return ranges;
  },
  // Runs after the mixset is shown: sends only the tracks whose mix cues changed (waits until every
  // track has its grid, so cues are not placed on a grid that is about to change).
  syncMixCues() {
    clearTimeout(this.cueTimer);
    this.cueTimer = setTimeout(async () => {
      const folder = state.folderData?.folder;
      if (!(folder?.mix?.enabled || folder?.hotcue?.enabled) || state.searchText.trim() || this.cuePreset() === 'manual') return;
      const files = visibleFiles();
      // Waits while the server still analyses grids (tracks it cannot analyse, too short or without a
      // beat, do not hold it back).
      if (folder.mixAnalyzing || folder.analyzingCount) return;
      const wanted = this.mixCuesFor(files);
      const changed = {};
      const same = (a, b) => JSON.stringify((a || []).map(cue => [cue.slot, Math.round(cue.time * 100), cue.color, cue.label])) === JSON.stringify((b || []).map(cue => [cue.slot, Math.round(cue.time * 100), cue.color, cue.label]));
      for (const file of files) if (!file.cuesManual && !same(file.cues, wanted[file.id])) changed[file.id] = wanted[file.id];
      // New tracks that came with their own hot cues (from another mixset or Serato's tag): asked once.
      const asking = files.filter(file => file.cuesAsk && !this.cueAsked?.has(file.id));
      if (asking.length) {
        this.cueAsked = this.cueAsked || new Set();
        asking.forEach(file => this.cueAsked.add(file.id));
        const names = asking.slice(0, 5).map(file => `· ${file.title}`).join('\n') + (asking.length > 5 ? `\n외 ${asking.length - 5}곡` : '');
        const apply = await uiConfirm(`새로 들어온 곡 ${asking.length}개에 원래 핫 큐가 있습니다.\n${names}\n\n이 믹셋의 핫 큐 프리셋(${this.cuePreset() === 'mix' ? '믹스 모드' : '프레이즈 모드'})으로 바꿀까요? "원래 핫 큐 유지"를 누르면 그대로 둡니다.`,
          '핫 큐 프리셋 적용', { confirmLabel: '프리셋 적용', cancelLabel: '원래 핫 큐 유지' });
        const body = apply
          ? { cues: Object.fromEntries(asking.map(file => [file.id, wanted[file.id] || []])), force: true }
          : { cues: {}, keep: asking.map(file => file.id) };
        try {
          await api(`/api/folders/${encodeURIComponent(folder.id)}/cues`, { method: 'PUT', body });
          await refreshAll();
          if (apply) toast(`${asking.length}곡에 프리셋 핫 큐를 지정했습니다.`);
        } catch (error) { toast(error.message, 'error'); }
      }
      if (!Object.keys(changed).length) return;
      try {
        await api(`/api/folders/${encodeURIComponent(folder.id)}/cues`, { method: 'PUT', body: { cues: changed } });
        for (const file of state.folderData.files) if (changed[file.id]) file.cues = changed[file.id];
        renderTracks();
      } catch { /* placed again next time */ }
    }, 800);
  },
  // Track edit mode: under each track, the button that opens the track editor with the track's tempo
  // and hot cues (above the transition button when mix mode is on too).
  trackChipHtml(file) {
    const grid = gridOf(file);
    const phrases = file.precise?.phrases?.length || 0;
    const info = [bpmRangeLabel(file) ? `${bpmRangeLabel(file)} BPM` : grid.bpm ? `${grid.bpm.toFixed(2)} BPM` : '', phrases ? `프레이즈 ${phrases}` : (file.precise ? '' : '분석 중')].filter(Boolean).join(' · ');
    return `
      <div class="mix-chip-row track-chip-row">
        <button class="mix-chip track-chip" data-action="edit-cues" data-id="${escapeHtml(file.id)}" title="곡 편집: 그리드·프레이즈·핫 큐">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75zM20.7 7.04a1 1 0 0 0 0-1.41l-2.33-2.33a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z"/></svg>
          <span>곡 편집${info ? ` · ${escapeHtml(info)}` : ''}</span>
        </button>
        ${this.cueChips(file)}
      </div>`;
  },
  cueChips(file) {
    const cues = file.cues || [];
    if (!cues.length) return '';
    return `<div class="cue-chips" aria-label="핫 큐">${cues.map(cue => `
      <button class="cue-chip" data-action="play-cue" data-id="${escapeHtml(file.id)}" data-time="${cue.time}" data-color="${escapeHtml(cue.color)}" title="${escapeHtml(`${CUE_LETTERS[cue.slot]} · ${cue.label || ''} · ${playerTime(cue.time)}`)}">${CUE_LETTERS[cue.slot]}</button>`).join('')}</div>`;
  },
  // The page's security policy blocks inline styles, so cue colours are set through the DOM.
  colorChips(root = document) {
    for (const chip of root.querySelectorAll('.cue-chip[data-color]')) chip.style.setProperty('--cue', chip.dataset.color);
  },
  async playCue(id, time) {
    if (state.playingFileId === id && !mixer.rendered && audio.src) {
      audio.currentTime = time;
      if (audio.paused) await startPlayback();
      return;
    }
    await playFile(id);
    // In a rendered mix the track's part of the mix starts at its entry point; the cue is placed relative to it.
    if (mixer.rendered) {
      const track = mixer.rendered.session.timeline.tracks[mixer.rendered.index];
      return void mixer.renderedStart(track.lifeStart + Math.max(0, time - track.mediaStart));
    }
    if (mixer.active()) return void mixer.seekToTime(time);
    audio.currentTime = time;
    return undefined;
  },

  /* ---------- Track editor ----------
     Per track, like rekordbox's or Serato's track view: a zoomable 3-band waveform with the beat grid
     (bars numbered), the phrases along the bottom and the hot cues. Tabs:
     - 핫 큐: A–H at the playhead (snapped to the beat), with names and colours;
     - 프레이즈: change a phrase's kind, drag the borders between phrases (snapped to bars), split at
       the playhead, merge;
     - 그리드: tempo to 0.001 BPM, nudge the grid by 1 or 10 ms, move the downbeat, set bar 1 at the
       playhead, double/halve, analyse again. A metronome clicks on the grid to check it by ear.
     Nothing is saved until 저장. */
  editor: null,
  async openTrackEditor(id, tab = 'cues') {
    const file = state.folderData?.files.find(item => item.id === id);
    if (!file) return;
    if (this.editor) this.closeTrackEditor();
    const player = new BufferPlayer(`/api/files/${encodeURIComponent(file.id)}/stream`, decks[0].muted ? 0 : decks[0].volume);
    if (!audio.paused) audio.pause();
    const grid = gridOf(file);
    this.editor = {
      file, player, info: null, tab,
      grid: { bpm: grid.bpm, firstBeat: grid.firstBeat }, gridChanged: false,
      phrases: (file.precise?.phrases || []).map(phrase => ({ label: phrase.label, start: phrase.start, end: phrase.end })), phrasesChanged: false,
      cues: (file.cues || []).map(cue => ({ ...cue })), cuesChanged: false,
      view: { start: 0, span: Number(file.duration) || 60 }, playhead: 0, selected: -1, drag: null, frame: 0, click: null,
      mixRanges: this.mixRanges(file),
      // A dynamic grid (music not on a fixed tempo): one marker per bar. Adjusting the grid by hand makes
      // it a steady grid again.
      markers: file.precise && file.precise.steady === false && file.precise.markers?.length > 1 ? file.precise.markers.map(marker => ({ ...marker })) : null
    };
    $('#trackTitle').textContent = `곡 편집 · ${file.title}`;
    $('#teError').textContent = '';
    // Undo history of the editable parts (grid, phrases, cues); every finished edit is saved a moment
    // later, and whatever is left when the editor or the page closes.
    const snapshot = this.trackSnapshot();
    this.editor.history = [snapshot];
    this.editor.future = [];
    this.editor.saved = JSON.parse(snapshot);
    clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => this.watchTrack(), 300);
    this.setSaveState('');
    this.syncTrackHistory();
    if (mixer.editor) mixer.closeEditor();
    dockEditor($('#trackModal'));
    this.setTab(tab);
    // A new editor starts stopped: its play button says so (the previous one may have been playing).
    this.syncPlayButton();
    player.ready.then(() => this.draw()).catch(() => { $('#teError').textContent = '음원을 불러오지 못했습니다.'; });
    const info = await mixer.loadInfo(file);
    if (this.editor?.file !== file) return;
    this.editor.info = info;
    const duration = this.duration();
    if (!this.editor.grid.bpm && info?.bpm) this.editor.grid = { bpm: info.bpm, firstBeat: info.firstBeat || 0 };
    // Starts zoomed on the first 32 bars (or the whole track when shorter), like a DJ deck's view.
    const bar = this.editor.grid.bpm ? (240 / this.editor.grid.bpm) : 2;
    this.editor.view = { start: 0, span: Math.min(duration, Math.max(8, bar * 32)) };
    player.addEventListener('play', () => this.loop());
    player.addEventListener('pause', () => this.syncPlayButton());
    this.draw();
    if (!file.precise) void this.awaitPreciseGrid(file);
  },
  /* A track without a current precise grid (analysed by an older model, or not yet) is analysed now, ahead
     of the queue; the editor then takes the new grid (a variable one with its markers), phrases and
     tempo, unless they were edited meanwhile. */
  async awaitPreciseGrid(file) {
    this.setSaveState('곡 분석 중..');
    try {
      await api(`/api/files/${encodeURIComponent(file.id)}/waveform`);
      await refreshAll();
    } catch { /* the editor keeps the grid it has */ }
    const editor = this.editor;
    const fresh = state.folderData?.files.find(item => item.id === file.id);
    if (!editor || editor.file !== file) return;
    this.setSaveState('');
    if (!fresh?.precise || editor.history.length > 1) return;
    const grid = gridOf(fresh);
    editor.file = fresh;
    editor.grid = { bpm: grid.bpm || editor.grid.bpm, firstBeat: grid.bpm ? grid.firstBeat : editor.grid.firstBeat };
    editor.markers = fresh.precise.steady === false && fresh.precise.markers?.length > 1 ? fresh.precise.markers.map(marker => ({ ...marker })) : null;
    editor.phrases = (fresh.precise.phrases || []).map(phrase => ({ label: phrase.label, start: phrase.start, end: phrase.end }));
    const snapshot = this.trackSnapshot();
    editor.history = [snapshot];
    editor.future = [];
    editor.saved = JSON.parse(snapshot);
    this.syncTrackHistory();
    this.renderPanel?.();
    this.draw();
  },
  openCueEditor(id) { return this.openTrackEditor(id, 'cues'); },
  closeTrackEditor() {
    const editor = this.editor;
    clearInterval(this.watchTimer);
    if (editor) {
      this.watchTrack(true);
      void this.saveTrackNow(editor);
      editor.player.dispose();
      cancelAnimationFrame(editor.frame);
    }
    this.editor = null;
    const play = $('[data-te="play"]');
    if (play) play.textContent = '재생';
    undockEditor($('#trackModal'));
  },
  trackSnapshot(editor = this.editor) {
    return JSON.stringify({ grid: editor.grid, phrases: editor.phrases, cues: editor.cues });
  },
  watchTrack(force = false) {
    const editor = this.editor;
    // A re-analysis preview is not saved until it is applied.
    if (!editor || editor.preview || (editor.drag && !force)) return;
    const now = this.trackSnapshot();
    if (now === editor.history.at(-1)) return;
    editor.history.push(now);
    if (editor.history.length > 200) editor.history.shift();
    editor.future = [];
    this.syncTrackHistory();
    clearTimeout(this.trackSaveTimer);
    this.setSaveState('저장 대기…');
    this.trackSaveTimer = setTimeout(() => void this.saveTrackNow(this.editor), 700);
  },
  undoTrack(direction) {
    const editor = this.editor;
    if (!editor) return;
    this.watchTrack(true);
    if (direction < 0 && editor.history.length > 1) editor.future.push(editor.history.pop());
    else if (direction > 0 && editor.future.length) editor.history.push(editor.future.pop());
    else return;
    const state = JSON.parse(editor.history.at(-1));
    Object.assign(editor, { grid: state.grid, phrases: state.phrases, cues: state.cues });
    this.renderPanel();
    this.draw();
    this.syncTrackHistory();
    clearTimeout(this.trackSaveTimer);
    this.trackSaveTimer = setTimeout(() => void this.saveTrackNow(this.editor), 700);
  },
  syncTrackHistory() {
    const editor = this.editor;
    const undo = $('[data-te="undo"]');
    const redo = $('[data-te="redo"]');
    if (undo) undo.disabled = !editor || editor.history.length < 2;
    if (redo) redo.disabled = !editor || !editor.future.length;
  },
  setSaveState(text) {
    const element = $('#teSaveState');
    if (element) element.textContent = text;
  },
  // Saves the parts that changed since the last save (grid, phrases, cues each have their own route).
  async saveTrackNow(editor, { keepalive = false } = {}) {
    clearTimeout(this.trackSaveTimer);
    // A re-analysis preview left open is not saved (closing the editor discards it).
    if (!editor || editor.preview) return;
    const id = encodeURIComponent(editor.file.id);
    const saved = editor.saved;
    const parts = [];
    if (editor.grid.bpm && JSON.stringify(editor.grid) !== JSON.stringify(saved.grid)) parts.push([`/api/files/${id}/grid`, { ...editor.grid, markers: editor.markers }]);
    if (JSON.stringify(editor.phrases) !== JSON.stringify(saved.phrases)) parts.push([`/api/files/${id}/phrases`, { phrases: editor.phrases }]);
    if (JSON.stringify(editor.cues) !== JSON.stringify(saved.cues)) parts.push([`/api/files/${id}/cues`, { cues: editor.cues }]);
    if (!parts.length) return this.setSaveState(this.editor === editor && editor.history.length > 1 ? '저장됨' : '');
    editor.saved = JSON.parse(this.trackSnapshot(editor));
    if (keepalive) {
      for (const [url, body] of parts) void fetch(url, { method: 'PUT', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
      return undefined;
    }
    if (this.editor === editor) this.setSaveState('저장 중…');
    try {
      for (const [url, body] of parts) {
        const result = await api(url, { method: 'PUT', body });
        // The mixset shows the new grid, phrases and cues at once (and mix mode mixes on them).
        const file = state.folderData?.files.find(item => item.id === editor.file.id);
        if (file && result.file) Object.assign(file, result.file);
        else if (file && result.cues) Object.assign(file, { cues: result.cues, cuesManual: true });
      }
      mixer.info.delete(editor.file.id);
      renderTracks();
      if (this.editor === editor) this.setSaveState('저장됨');
    } catch (error) {
      editor.saved = saved;
      if (this.editor === editor) {
        this.setSaveState('');
        $('#teError').textContent = error.message;
      } else toast(error.message, 'error');
    }
    return undefined;
  },
  flushTrack(keepalive = false) {
    if (!this.editor) return;
    this.watchTrack(true);
    void this.saveTrackNow(this.editor, { keepalive });
  },
  duration() {
    const editor = this.editor;
    return Number(editor?.info?.duration || editor?.file.duration) || 1;
  },
  beat() { return this.editor.grid.bpm ? 60 / this.editor.grid.bpm : 0; },
  /* Beat k of the grid (k = 0 is the first bar's first beat; bars start where k is a multiple of 4).
     A variable grid (music whose tempo changes) has tempo markers, each with the beat it starts on (one
     per steady part, one per bar where the tempo moves; older grids: one per bar); a steady grid is
     firstBeat + k beats. */
  beatAt(k) {
    const editor = this.editor;
    const markers = editor.markers;
    if (!markers) return editor.grid.firstBeat + k * this.beat();
    const startOf = (marker, index) => (Number.isFinite(marker.beat) ? marker.beat : index * 4);
    let index = 0;
    while (index < markers.length - 1 && startOf(markers[index + 1], index + 1) <= k) index += 1;
    const marker = markers[index];
    return marker.time + (k - startOf(marker, index)) * (60 / marker.bpm);
  },
  // The index of the first beat at or after `time`.
  beatIndexAt(time) {
    let k = Math.ceil((time - (this.editor.markers?.[0]?.time ?? this.editor.grid.firstBeat)) / (this.beat() || 0.5) - 1e-6);
    while (this.beatAt(k - 1) >= time - 1e-6) k -= 1;
    while (this.beatAt(k) < time - 1e-6) k += 1;
    return k;
  },
  // The end of a loop of `beats` beats from `time`, along the grid (variable grids too).
  loopEnd(time, beats) {
    if (!this.editor.grid.bpm) return time + beats * 0.5;
    const k = this.beatIndexAt(time);
    return time + (this.beatAt(k + beats) - this.beatAt(k));
  },
  // A loop cue's length in beats (rounded to a quarter beat), for its menu.
  loopBeats(cue) {
    if (!(cue.end > cue.time) || !this.editor.grid.bpm) return 0;
    const k = this.beatIndexAt(cue.time);
    const local = this.beatAt(k + 1) - this.beatAt(k) || this.beat();
    return Math.round(((cue.end - cue.time) / local) * 4) / 4;
  },
  // The loop being played (a loop cue started from its slot), or none.
  setActiveLoop(cue) {
    const editor = this.editor;
    editor.activeLoop = cue && cue.end > cue.time ? cue : null;
    editor.player.setLoop(editor.activeLoop ? { start: editor.activeLoop.time, end: editor.activeLoop.end } : null);
    if (editor.tab === 'cues') this.renderCueSlots();
  },
  // Plays a cue: a loop cue loops (pressing it again while it loops lets the track play on).
  playCueSlot(cue) {
    const editor = this.editor;
    if (cue.end > cue.time && editor.activeLoop === cue && !editor.player.paused) return this.setActiveLoop(null);
    this.setActiveLoop(null);
    this.seek(cue.time);
    if (cue.end > cue.time) this.setActiveLoop(cue);
    void editor.player.play();
  },
  quantize(time, unit = 1) {
    const editor = this.editor;
    if (!$('#teQuantize').checked || !editor.grid.bpm) return time;
    return Math.max(0, snapToGrid(time, editor.grid.firstBeat, this.beat(), unit));
  },
  setTab(tab) {
    this.editor.tab = tab;
    for (const button of $$('[data-te-tab]')) {
      button.classList.toggle('active', button.dataset.teTab === tab);
      button.setAttribute('aria-selected', String(button.dataset.teTab === tab));
    }
    this.renderPanel();
  },
  syncPlayButton() {
    const button = $('[data-te="play"]');
    if (button && this.editor) button.textContent = this.editor.player.paused ? '재생' : '일시정지';
  },
  // While playing: the playhead moves smoothly, the view follows it, the metronome clicks.
  loop() {
    const editor = this.editor;
    if (!editor) return;
    cancelAnimationFrame(editor.frame);
    const step = () => {
      if (this.editor !== editor) return;
      editor.playhead = editor.player.currentTime;
      const { view } = editor;
      if (!editor.drag && (editor.playhead > view.start + view.span * 0.85 || editor.playhead < view.start)) {
        view.start = Math.max(0, Math.min(this.duration() - view.span, editor.playhead - view.span * 0.15));
      }
      this.metronome();
      this.draw();
      if (!editor.player.paused) editor.frame = requestAnimationFrame(step);
      else this.syncPlayButton();
    };
    this.syncPlayButton();
    editor.frame = requestAnimationFrame(step);
  },
  metronome() {
    const editor = this.editor;
    if (!$('#teClick').checked || editor.player.paused || !editor.grid.bpm) return;
    if (!editor.click) editor.click = { ctx: editor.player.ctx, next: null };
    const click = editor.click;
    const now = editor.player.currentTime;
    const beat = this.beat();
    const index = this.beatIndexAt(now);
    // After a seek the schedule starts again from the next beat.
    if (click.next == null || click.next < index - 1 || click.next > index + 2) click.next = index;
    while (true) {
      const time = this.beatAt(click.next);
      if (time > now + 0.12) break;
      if (time >= now - 0.01) {
        // Exactly where the beat plays: the click and the music run on one clock.
        const when = Math.max(click.ctx.currentTime, editor.player.contextTimeOf(time));
        const osc = click.ctx.createOscillator();
        const gain = click.ctx.createGain();
        osc.frequency.value = ((click.next % 4) + 4) % 4 === 0 ? 1760 : 1100;
        gain.gain.setValueAtTime(0.7 * Number($('#teClickVolume').value || 0.5) + 0.0001, when);
        gain.gain.exponentialRampToValueAtTime(0.001, when + 0.03);
        osc.connect(gain).connect(editor.player.gain);
        osc.start(when);
        osc.stop(when + 0.035);
      }
      click.next += 1;
    }
  },
  seek(time) {
    const editor = this.editor;
    if (editor.activeLoop && (time < editor.activeLoop.time - 0.01 || time >= editor.activeLoop.end)) this.setActiveLoop(null);
    editor.playhead = Math.max(0, Math.min(this.duration(), time));
    editor.player.currentTime = editor.playhead;
    if (editor.click) editor.click.next = null;
    this.draw();
  },
  zoom(factor, anchor = null) {
    const editor = this.editor;
    const { view } = editor;
    const duration = this.duration();
    const centre = anchor ?? view.start + view.span / 2;
    const span = Math.max(1.5, Math.min(duration, view.span * factor));
    const ratio = (centre - view.start) / view.span;
    view.span = span;
    view.start = Math.max(0, Math.min(duration - span, centre - ratio * span));
    this.draw();
  },

  /* Keyboard (see TRACK_SHORTCUTS). Returns true when the key was used. */
  trackKey(event) {
    const editor = this.editor;
    const key = event.key;
    const beat = this.beat() || 0.5;
    const slotKey = /^Digit([1-8])$/.exec(event.code);
    if (event.code === 'KeyT' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.tap();
      return true;
    }
    if (key === ' ') {
      if (editor.player.paused) void editor.player.play();
      else editor.player.pause();
      return true;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const beats = event.ctrlKey || event.metaKey ? 32 : event.shiftKey ? 4 : 1;
      const time = this.quantize(editor.player.currentTime) + (key === 'ArrowRight' ? 1 : -1) * beats * beat;
      this.seek(time);
      const { view } = editor;
      if (time < view.start || time > view.start + view.span) view.start = Math.max(0, Math.min(this.duration() - view.span, time - view.span * 0.3));
      this.draw();
      return true;
    }
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      const files = visibleFiles();
      const index = files.findIndex(file => file.id === editor.file.id);
      const next = files[index + (key === 'ArrowDown' ? 1 : -1)];
      if (next) void this.openTrackEditor(next.id, editor.tab);
      return true;
    }
    if (slotKey) {
      const slot = Number(slotKey[1]) - 1;
      const existing = editor.cues.find(cue => cue.slot === slot);
      if (event.altKey) editor.cues = editor.cues.filter(cue => cue.slot !== slot);
      else if (event.shiftKey) {
        const time = this.quantize(editor.player.currentTime);
        if (existing) existing.time = time;
        else editor.cues.push({ slot, time, label: '', color: CUE_COLORS_UI[slot] });
        editor.cues.sort((a, b) => a.slot - b.slot);
      } else if (existing) {
        this.playCueSlot(existing);
        return true;
      } else return true;
      if (editor.tab === 'cues') this.renderCueSlots();
      this.draw();
      return true;
    }
    if (key === 'Home' || key === 'End') {
      this.seek(key === 'Home' ? 0 : this.duration() - 0.05);
      editor.view.start = key === 'Home' ? 0 : Math.max(0, this.duration() - editor.view.span);
      this.draw();
      return true;
    }
    if (key === '+' || key === '=') return this.zoom(0.66), true;
    if (key === '-' || key === '_') return this.zoom(1.5), true;
    if (key === '0') {
      editor.view = { start: 0, span: this.duration() };
      this.draw();
      return true;
    }
    if ((key === '[' || key === ']' || key === '{' || key === '}') && editor.grid.bpm) {
      const step = (event.shiftKey ? 10 : 1) / 1000;
      this.setGrid({ firstBeat: editor.grid.firstBeat + (key === ']' || key === '}' ? step : -step) });
      return true;
    }
    if (key === 'q' || key === 'Q') return ($('#teQuantize').checked = !$('#teQuantize').checked), true;
    if (key === 'm' || key === 'M') {
      $('#teClick').checked = !$('#teClick').checked;
      $('#teClick').dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return false;
  },

  /* Drawing */
  draw() {
    const editor = this.editor;
    if (!editor) return;
    this.drawMain();
    this.drawOverview();
    const grid = editor.grid;
    $('#teReadout').textContent = `${playerTime(editor.playhead)}.${String(Math.floor((editor.playhead % 1) * 100)).padStart(2, '0')} / ${playerTime(this.duration())}`
      + (grid.bpm ? this.positionLabel(editor.playhead) : '');
  },
  // " · tempo · bar n beat m" at a time: a variable grid gives the tempo and beat count of the playhead's place.
  positionLabel(time) {
    const editor = this.editor;
    if (!editor.markers) {
      const grid = editor.grid;
      return ` · ${grid.bpm.toFixed(3)} BPM · ${Math.floor((time - grid.firstBeat) / (this.beat() * 4)) + 1}마디 ${((Math.floor((time - grid.firstBeat) / this.beat()) % 4) + 4) % 4 + 1}박`;
    }
    let k = this.beatIndexAt(time);
    if (this.beatAt(k) > time + 1e-6) k -= 1;
    const bpm = 60 / Math.max(1e-3, this.beatAt(k + 1) - this.beatAt(k));
    return ` · ${bpm.toFixed(2)} BPM (가변) · ${Math.floor(k / 4) + 1}마디 ${((k % 4) + 4) % 4 + 1}박`;
  },
  drawMain() {
    const editor = this.editor;
    const canvas = $('#teCanvas');
    const { context, width, height } = fitCanvas(canvas);
    const { start, span } = editor.view;
    const xOf = time => ((time - start) / span) * width;
    const ruler = 16;
    const strip = 22;
    const waveTop = ruler;
    const waveHeight = height - ruler - strip - 2;
    context.fillStyle = '#121218';
    context.fillRect(0, 0, width, height);
    drawBandWave(context, editor.info, { width, top: waveTop + 2, height: waveHeight - 4, timeAt: x => start + (x / width) * span, step: span / width, mode: waveformMode() });
    // Beat grid: beats faint, bars strong with their number above. Dense views show fewer lines.
    const beat = this.beat();
    if (beat) {
      const beatPixels = (beat / span) * width;
      const every = beatPixels >= 4 ? 1 : beatPixels * 4 >= 4 ? 4 : beatPixels * 16 >= 4 ? 16 : 64;
      const labelEvery = [1, 2, 4, 8, 16, 32, 64].find(bars => bars * 4 * beatPixels >= 34) || 128;
      context.font = '10px system-ui, sans-serif';
      const first = this.beatIndexAt(start);
      for (let k = Math.ceil(first / every) * every; ; k += every) {
        const time = this.beatAt(k);
        if (time > start + span) break;
        const x = xOf(time);
        const bar = ((k % 4) + 4) % 4 === 0;
        context.fillStyle = bar ? 'rgba(255,255,255,0.7)' : 'rgba(255,255,255,0.28)';
        context.fillRect(Math.round(x), waveTop, 1, waveHeight);
        const barNumber = Math.floor(k / 4) + 1;
        if (bar && ((barNumber - 1) % labelEvery === 0)) {
          context.fillStyle = 'rgba(255,255,255,0.65)';
          context.fillText(String(barNumber), x + 2, 11);
        }
      }
      // A variable grid shows where its tempo changes: a teal line and the new tempo, at each marker whose
      // tempo differs from the one before (bar-by-bar ramp markers are labelled every 8 bars).
      if (editor.markers) {
        context.font = 'bold 10px system-ui, sans-serif';
        let shownAt = -Infinity;
        editor.markers.forEach((marker, index) => {
          const previous = editor.markers[index - 1];
          if (previous && Math.abs(marker.bpm - previous.bpm) < 0.05) return;
          const x = xOf(marker.time);
          if (x < -40 || x > width) return;
          context.fillStyle = 'rgba(46,196,165,0.9)';
          context.fillRect(Math.round(x), waveTop, 2, waveHeight);
          if (x - shownAt < 56) return;
          const label = `${marker.bpm.toFixed(1)}`;
          context.fillStyle = 'rgba(46,196,165,0.95)';
          context.fillRect(x + 2, waveTop + 2, context.measureText(label).width + 8, 14);
          context.fillStyle = '#08130f';
          context.fillText(label, x + 6, waveTop + 13);
          shownAt = x;
        });
        context.font = '10px system-ui, sans-serif';
      }
    }
    // Mix mode: where this track mixes in and out, shaded with the transition's colour and named.
    for (const range of editor.mixRanges) {
      const x0 = xOf(range.from);
      const x1 = xOf(range.to);
      if (x1 < 0 || x0 > width) continue;
      const color = cssVar(range.color, '#6e5af0');
      context.globalAlpha = 0.18;
      context.fillStyle = color;
      context.fillRect(x0, waveTop, x1 - x0, waveHeight);
      context.globalAlpha = 1;
      context.fillRect(x0, waveTop, Math.max(1, x1 - x0), 3);
      context.font = '700 11px system-ui, sans-serif';
      context.fillText(range.label.slice(0, 40), Math.max(0, x0) + 4, waveTop + 16);
    }
    // Phrases along the bottom; the selected one outlined.
    const stripTop = height - strip;
    editor.phrases.forEach((phrase, index) => {
      const x0 = xOf(phrase.start);
      const x1 = xOf(phrase.end);
      if (x1 < 0 || x0 > width) return;
      context.fillStyle = PHRASE_COLORS[phrase.label] || '#888';
      context.globalAlpha = index === editor.selected ? 1 : 0.8;
      context.fillRect(x0, stripTop, Math.max(1, x1 - x0 - 1), strip);
      context.globalAlpha = 1;
      if (index === editor.selected) {
        context.strokeStyle = '#ffffff';
        context.lineWidth = 2;
        context.strokeRect(x0 + 1, stripTop + 1, Math.max(1, x1 - x0 - 3), strip - 2);
      }
      if (x1 - x0 > 40) {
        context.fillStyle = '#0d0d12';
        context.font = '700 11px system-ui, sans-serif';
        context.fillText(phraseName(phrase.label), Math.max(x0, 0) + 4, height - 7);
      }
    });
    // Loop cues: their span shaded in the cue's colour, a bar along the top and a handle at the end (the
    // loop playing is brighter); a loop being drawn with Shift shows too.
    const loops = editor.cues.filter(cue => cue.end > cue.time);
    if (editor.drag?.mode === 'newLoop' && editor.drag.to !== undefined) {
      loops.push({ time: Math.min(editor.drag.from, editor.drag.to), end: Math.max(editor.drag.from, editor.drag.to), color: '#ffffff', draft: true });
    }
    for (const cue of loops) {
      const x0 = xOf(cue.time);
      const x1 = xOf(cue.end);
      if (x1 < -10 || x0 > width + 10) continue;
      context.globalAlpha = cue.draft ? 0.16 : editor.activeLoop === cue ? 0.34 : 0.2;
      context.fillStyle = cue.color;
      context.fillRect(x0, waveTop, x1 - x0, waveHeight);
      context.globalAlpha = 1;
      context.fillRect(x0, waveTop + 13, x1 - x0, 3);
      context.fillRect(x1 - 1, waveTop, 2, waveHeight);
      context.fillRect(x1 - 6, waveTop + waveHeight - 16, 6, 16);
    }
    // Cues: a coloured line with the letter on a flag.
    for (const cue of editor.cues) {
      const x = xOf(cue.time);
      if (x < -10 || x > width + 10) continue;
      context.fillStyle = cue.color;
      context.fillRect(x - 1, waveTop, 2, waveHeight);
      context.fillRect(x, waveTop, 14, 13);
      context.fillStyle = '#0d0d12';
      context.font = '700 10px system-ui, sans-serif';
      context.fillText(CUE_LETTERS[cue.slot], x + 3, waveTop + 10);
    }
    context.fillStyle = '#ffffff';
    context.fillRect(xOf(editor.playhead) - 1, 0, 2, height - strip);
  },
  drawOverview() {
    const editor = this.editor;
    const canvas = $('#teOverview');
    const { context, width, height } = fitCanvas(canvas);
    const duration = this.duration();
    context.fillStyle = '#121218';
    context.fillRect(0, 0, width, height);
    drawBandWave(context, editor.info, { width, top: 1, height: height - 2, timeAt: x => (x / width) * duration, step: duration / width });
    for (const phrase of editor.phrases) {
      context.fillStyle = PHRASE_COLORS[phrase.label] || '#888';
      context.fillRect((phrase.start / duration) * width, height - 3, Math.max(1, ((phrase.end - phrase.start) / duration) * width - 1), 3);
    }
    for (const range of editor.mixRanges) {
      context.globalAlpha = 0.35;
      context.fillStyle = cssVar(range.color, '#6e5af0');
      context.fillRect((range.from / duration) * width, 0, Math.max(2, ((range.to - range.from) / duration) * width), height);
      context.globalAlpha = 1;
    }
    for (const cue of editor.cues) {
      context.fillStyle = cue.color;
      if (cue.end > cue.time) {
        context.globalAlpha = 0.35;
        context.fillRect((cue.time / duration) * width, 0, Math.max(2, ((cue.end - cue.time) / duration) * width), height);
        context.globalAlpha = 1;
      }
      context.fillRect((cue.time / duration) * width - 1, 0, 2, height);
    }
    const { start, span } = editor.view;
    context.strokeStyle = 'rgba(255,255,255,0.85)';
    context.lineWidth = 1.5;
    context.strokeRect((start / duration) * width + 0.75, 0.75, Math.max(2, (span / duration) * width - 1.5), height - 1.5);
    context.fillStyle = '#ffffff';
    context.fillRect((editor.playhead / duration) * width - 1, 0, 2, height);
  },

  /* Panels */
  renderPanel() {
    const editor = this.editor;
    const panel = $('#tePanel');
    if (editor.tab === 'cues') {
      panel.innerHTML = `<p class="muted small">파형을 눌러 위치를 정하고(박자에 맞추기를 켜면 박에 붙음) "여기에 지정"을 누르세요. 파형 위의 큐는 깃발이나 선을 끌어 옮깁니다. <b>Shift+끌기</b>로 구간을 그리면 고른 슬롯(목록에서 줄을 눌러 고름)이나 빈 슬롯에 루프 큐가 생기고, 루프 오른쪽 끝 손잡이를 끌면 길이가 바뀝니다. 루프 큐를 재생하면 그 구간을 반복하고, 한 번 더 누르면 빠져나옵니다. 빈 곳을 끌면 화면 이동, 휠로 확대합니다.</p><div id="cueSlots" class="cue-slots"></div>`;
      return this.renderCueSlots();
    }
    if (editor.tab === 'phrases') {
      if (!editor.phrases.length) {
        panel.innerHTML = `<p class="muted">아직 프레이즈가 없습니다. 분석하면 rekordbox처럼 Intro·Up·Chorus·Down·Outro로 나눕니다.</p>
          <button type="button" class="btn btn-primary btn-small" data-te="analyze-phrases">프레이즈 분석</button>`;
        return undefined;
      }
      const bar = this.beat() * 4;
      const barOf = time => (bar ? Math.round((time - editor.grid.firstBeat) / bar) + 1 : 0);
      panel.innerHTML = `
        <div class="te-actions">
          <button type="button" class="btn btn-secondary btn-small" data-te="phrase-split">재생 위치에서 나누기</button>
          <button type="button" class="btn btn-secondary btn-small" data-te="phrase-merge" ${editor.selected >= 0 && editor.selected < editor.phrases.length - 1 ? '' : 'disabled'}>선택한 프레이즈를 다음과 합치기</button>
          <button type="button" class="btn btn-secondary btn-small" data-te="analyze-phrases">다시 분석</button>
        </div>
        <p class="muted small">아래 띠의 경계를 끌어 옮깁니다(박자에 맞추기를 켜면 마디에 붙음). 띠를 눌러 선택합니다.</p>
        <div class="te-phrases">${editor.phrases.map((phrase, index) => `
          <div class="te-phrase${index === editor.selected ? ' on' : ''}" data-te-phrase="${index}">
            <span class="te-swatch" data-color="${PHRASE_COLORS[phrase.label] || '#888'}"></span>
            <select class="input input-small" data-te-label="${index}" aria-label="프레이즈 종류">${Object.entries(PHRASE_NAMES).map(([value, name]) => `<option value="${value}"${value === phrase.label || (phrase.label === 'verse' && value === 'build') ? ' selected' : ''}>${name}</option>`).join('')}</select>
            <span class="te-phrase-range">${bar ? `${barOf(phrase.start)}–${barOf(phrase.end) - 1}마디 · ${Math.max(1, Math.round((phrase.end - phrase.start) / bar))}마디` : ''} <span class="muted">${playerTime(phrase.start)}</span></span>
            <button type="button" class="icon-btn" data-te="phrase-play" data-index="${index}" title="여기부터 재생" aria-label="재생">${ICONS.play}</button>
          </div>`).join('')}</div>`;
      for (const swatch of $$('#tePanel .te-swatch')) swatch.style.setProperty('--swatch', swatch.dataset.color);
      return undefined;
    }
    const precise = editor.file.precise;
    const tap = this.tapResult();
    const low = precise && !precise.manual && (precise.confidence ?? 1) < 0.5;
    panel.innerHTML = `
      ${editor.preview ? `<div class="te-preview" role="status">
        <b>다시 분석한 그리드 미리보기 · ${editor.grid.bpm.toFixed(2)} BPM</b>
        <span>재생하면서 그리드가 실제 박자와 맞는지 확인하세요(메트로놈을 켜면 들립니다). 첫 박이 틀리면 파형에서 첫 강박을 누르고 "재생 위치를 1마디 1박으로"를 누르세요.</span>
        <span class="te-actions"><button type="button" class="btn btn-primary btn-small" data-te="preview-apply">적용</button><button type="button" class="btn btn-secondary btn-small" data-te="preview-cancel">취소</button></span>
      </div>` : ''}
      ${low ? '<p class="te-warn">분석 신뢰도가 낮은 곡입니다. 아래 Tap BPM으로 박자를 알려 주고 다시 분석해 보세요.</p>' : ''}
      <div class="te-tap">
        <button type="button" class="btn btn-secondary tap-button${editor.taps?.length ? ' on' : ''}" data-te="tap" title="박자에 맞춰 누르기 (T 키)">TAP</button>
        <span class="tap-readout"><b>${tap ? `${tap.bpm.toFixed(1)} BPM` : '— BPM'}</b><small>${tap ? `${tap.count}번 탭 · 흔들림 ±${tap.spread.toFixed(1)}` : '곡을 재생하면서 박자에 맞춰 8번 이상 누르세요 (T 키)'}</small></span>
        <input id="teTapBpm" class="input input-small" type="number" min="40" max="250" step="0.1" value="${tap ? tap.bpm.toFixed(1) : ''}" aria-label="다시 분석할 BPM">
        <button type="button" class="btn btn-primary btn-small" data-te="tap-analyze"${editor.analyzingPreview ? ' disabled' : ''}>${editor.analyzingPreview ? '분석 중…' : '이 BPM으로 다시 분석'}</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="tap-reset">초기화</button>
      </div>
      <label class="check small te-tap-first"><input type="checkbox" id="teTapFirst"${editor.tapFirst !== false ? ' checked' : ''}> 첫 탭을 곡의 첫 번째 강박(마디 1박)에 맞췄어요 — 첫 박도 함께 정합니다${editor.taps?.length ? ` (첫 탭 ${playerTime(editor.taps[0].media)})` : ''}</label>
      <div class="te-grid">
        <label class="te-field">BPM <input id="teBpm" class="input input-small" type="number" min="40" max="250" step="0.001" value="${editor.grid.bpm ? editor.grid.bpm.toFixed(3) : ''}"></label>
        <button type="button" class="btn btn-secondary btn-small" data-te="bpm-apply">적용</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="bpm-double">×2</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="bpm-half">÷2</button>
        ${editor.file.bpmEdited || precise?.manual ? '<button type="button" class="btn btn-secondary btn-small" data-te="bpm-reset" title="직접 정한 BPM·그리드를 지우고 분석한 값으로">BPM 초기화</button>' : ''}
      </div>
      <div class="te-grid">
        <span class="te-label">그리드 이동</span>
        <button type="button" class="btn btn-secondary btn-small" data-te="nudge" data-ms="-10">◀ 10ms</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="nudge" data-ms="-1">◀ 1ms</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="nudge" data-ms="1">1ms ▶</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="nudge" data-ms="10">10ms ▶</button>
      </div>
      <div class="te-grid">
        <span class="te-label">다운비트</span>
        <button type="button" class="btn btn-secondary btn-small" data-te="downbeat-here">재생 위치를 1마디 1박으로</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="downbeat" data-beats="-1">◀ 1박</button>
        <button type="button" class="btn btn-secondary btn-small" data-te="downbeat" data-beats="1">1박 ▶</button>
      </div>
      ${editor.markers ? `<p class="muted small">가변 BPM: 템포가 바뀌는 곡이라 일정한 구간은 하나의 BPM, 빨라지거나 느려지는 구간만 마디마다 BPM이 서서히 바뀝니다(${escapeHtml(bpmRangeLabel(editor.file) || editor.grid.bpm.toFixed(2))} BPM, 마커 ${editor.markers.length}개, 파형의 청록색 선이 템포가 바뀌는 곳). ms·박 단위로 옮기면 모든 마커가 함께 움직이고, BPM을 바꾸면 하나의 고정 그리드가 됩니다.</p>` : ''}
      <div class="te-grid">
        <button type="button" class="btn btn-secondary btn-small" data-te="analyze-grid">다시 분석</button>
        <span class="muted small">${editor.history.some(item => JSON.parse(item).grid.firstBeat !== JSON.parse(editor.history[0]).grid.firstBeat || JSON.parse(item).grid.bpm !== JSON.parse(editor.history[0]).grid.bpm) || precise?.manual ? '직접 조정한 그리드 (자동 저장)' : precise ? `분석한 그리드 · 신뢰도 ${Math.round((precise.confidence || 0) * 100)}%${precise.steady ? '' : ' · 템포 변화 마커는 저장하면 하나로 합쳐집니다'}` : '정밀 분석 전'}</span>
      </div>
      <p class="muted small">메트로놈을 켜고 재생하면 그리드에 맞춰 딸깍 소리가 납니다(마디 첫 박은 높은 소리). 킥과 어긋나면 그리드 이동으로 맞추세요.</p>`;
    return undefined;
  },
  /* Tap BPM: taps in time with the music; a pause of more than 2 seconds starts over. The tempo is the
     slope of a straight line through the taps (robust to a single early or late tap), after leaving out
     gaps far from the typical one (a missed or doubled tap). Each tap also records the playing position,
     so the first one can mark bar 1. */
  tap() {
    const editor = this.editor;
    const now = performance.now();
    const last = editor.taps?.at(-1);
    if (!last || now - last.at > 2000) editor.taps = [];
    editor.taps.push({ at: now, media: editor.player.currentTime });
    if (editor.tab !== 'grid') this.setTab('grid');
    else this.renderPanel();
  },
  tapResult() {
    const taps = this.editor?.taps || [];
    if (taps.length < 4) return null;
    const gaps = taps.slice(1).map((tap, index) => tap.at - taps[index].at);
    const typical = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    // Taps counted in beats from the first (a doubled tap is dropped, a missed one counts as two beats).
    const points = [[0, taps[0].at]];
    let beat = 0;
    taps.slice(1).forEach((tap, index) => {
      const steps = Math.round(gaps[index] / typical);
      if (steps < 1 || steps > 2 || Math.abs(gaps[index] / steps - typical) > typical * 0.25) return;
      beat += steps;
      points.push([beat, tap.at]);
    });
    if (points.length < 4) return null;
    const n = points.length;
    const mean = [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
    const slope = points.reduce((s, p) => s + (p[0] - mean[0]) * (p[1] - mean[1]), 0) / points.reduce((s, p) => s + (p[0] - mean[0]) ** 2, 0);
    const bpm = 60000 / slope;
    const spread = Math.sqrt(points.reduce((s, p) => s + (p[1] - (mean[1] + (p[0] - mean[0]) * slope)) ** 2, 0) / n) / slope * bpm;
    return bpm >= 40 && bpm <= 250 ? { bpm, count: taps.length, spread } : null;
  },
  // Re-analysis around the tapped (or typed) tempo: shown as a preview until the user applies it.
  async tapAnalyze() {
    const editor = this.editor;
    const bpm = Number($('#teTapBpm')?.value) || this.tapResult()?.bpm;
    if (!(bpm >= 40 && bpm <= 250)) return toast('먼저 박자에 맞춰 TAP을 누르거나 BPM을 입력하세요.', 'error');
    editor.tapFirst = $('#teTapFirst')?.checked !== false;
    const downbeat = editor.tapFirst && editor.taps?.length ? editor.taps[0].media : null;
    editor.analyzingPreview = true;
    this.renderPanel();
    try {
      const { result } = await api(`/api/files/${encodeURIComponent(editor.file.id)}/grid/preview`, { method: 'POST', body: { bpm, downbeat } });
      if (this.editor !== editor) return;
      editor.preview ??= { grid: { ...editor.grid }, markers: editor.markers, phrases: editor.phrases };
      editor.grid = { bpm: result.bpm, firstBeat: result.firstBeat };
      editor.markers = null;
      if (Array.isArray(result.phrases) && result.phrases.length) editor.phrases = result.phrases.map(phrase => ({ ...phrase }));
      toast(`${result.bpm.toFixed(2)} BPM으로 다시 분석했습니다. 확인하고 "적용"을 누르세요.`);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      editor.analyzingPreview = false;
      if (this.editor === editor) {
        this.renderPanel();
        this.draw();
      }
    }
  },
  previewDone(apply) {
    const editor = this.editor;
    if (!editor?.preview) return;
    if (!apply) Object.assign(editor, { grid: editor.preview.grid, markers: editor.preview.markers, phrases: editor.preview.phrases });
    else {
      editor.gridChanged = true;
      editor.phrasesChanged = true;
    }
    editor.preview = null;
    editor.taps = [];
    if (apply) this.watchTrack(true);
    this.renderPanel();
    this.draw();
  },
  // The loop menu of a slot: none, 1/4 to 32 beats, and the cue's own length when it is none of those.
  loopOptions(cue) {
    const beats = cue ? this.loopBeats(cue) : 0;
    const choices = [0, 0.25, 0.5, 1, 2, 4, 8, 16, 32];
    const name = value => (value ? `↻ ${value < 1 ? `1/${1 / value}` : value}박` : '루프 없음');
    const own = beats && !choices.includes(beats) ? `<option value="${beats}" selected>↻ ${beats}박</option>` : '';
    return own + choices.map(value => `<option value="${value}"${value === beats ? ' selected' : ''}>${name(value)}</option>`).join('');
  },
  renderCueSlots() {
    const editor = this.editor;
    $('#cueSlots').innerHTML = [...CUE_LETTERS].map((letter, slot) => {
      const cue = editor.cues.find(item => item.slot === slot);
      return `
        <div class="cue-slot${cue ? ' set' : ''}${editor.cueSlot === slot ? ' picked' : ''}" data-cue-pick="${slot}">
          <span class="cue-letter" data-color="${escapeHtml(cue?.color || CUE_COLORS_UI[slot])}">${letter}</span>
          <input class="input cue-label" data-cue-label="${slot}" maxlength="40" placeholder="${cue ? '이름 (선택)' : '비어 있음'}" value="${escapeHtml(cue?.label || '')}" ${cue ? '' : 'disabled'}>
          <span class="cue-time">${cue ? playerTime(cue.time) + `.${String(Math.floor((cue.time % 1) * 10))}` : '—'}</span>
          <select class="input cue-loop${cue && editor.activeLoop === cue ? ' active' : ''}" data-cue-loop="${slot}" ${cue ? '' : 'disabled'} title="루프 길이 (파형에서 Shift+끌기로도 만들고, 끝 손잡이를 끌어 바꿈)">${this.loopOptions(cue)}</select>
          <button type="button" class="btn btn-secondary btn-small" data-cue="set" data-slot="${slot}" title="재생 위치에 지정">여기에 지정</button>
          <button type="button" class="icon-btn" data-cue="go" data-slot="${slot}" ${cue ? '' : 'disabled'} title="이 큐부터 재생" aria-label="${letter} 재생">${ICONS.play}</button>
          <button type="button" class="icon-btn danger" data-cue="clear" data-slot="${slot}" ${cue ? '' : 'disabled'} title="지우기" aria-label="${letter} 지우기">${ICONS.close}</button>
        </div>`;
    }).join('');
    for (const letter of $$('#cueSlots .cue-letter')) letter.style.setProperty('--cue', letter.dataset.color);
  },

  /* Edits */
  /* A grid change carries the hot cues and phrases with it: each keeps its place on the beat (its beat
     position on the old grid, put on the new one). Moving the grid by some milliseconds or by whole beats
     moves them as much; a new tempo keeps them on their bar numbers. "Bar 1 here" moves them by its
     offset within a bar, not by the bars between the old and the new first beat. */
  setGrid(changes, { beats: beatMove = null } = {}) {
    const editor = this.editor;
    if (editor.markers && changes.bpm == null && changes.firstBeat != null) return this.moveVariableGrid(changes.firstBeat, beatMove);
    const before = { ...editor.grid };
    const positionOf = time => {
      if (!before.bpm) return null;
      let k = this.beatIndexAt(time);
      while (k > -100000 && this.beatAt(k) > time) k -= 1;
      const at = this.beatAt(k);
      const next = this.beatAt(k + 1);
      return k + (next > at ? (time - at) / (next - at) : 0);
    };
    const moves = [...editor.cues.flatMap(cue => [['cue', cue, 'time'], ...(cue.end > cue.time ? [['cue', cue, 'end']] : [])]), ...editor.phrases.flatMap(phrase => [['phrase', phrase, 'start'], ['phrase', phrase, 'end']])]
      .map(([kind, item, key]) => ({ kind, item, key, position: positionOf(item[key]) }));
    editor.markers = null;
    Object.assign(editor.grid, changes);
    const beat = editor.grid.bpm ? 60 / editor.grid.bpm : 0;
    // Where beat 0 of the old grid now is; the stored first beat is the first bar start at or after 0.
    let anchor = editor.grid.firstBeat;
    if (before.bpm && beat && changes.firstBeat != null) {
      const bar = 4 * beat;
      let offset = editor.grid.firstBeat - before.firstBeat;
      offset -= Math.round(offset / bar) * bar;
      anchor = before.firstBeat + offset;
      editor.grid.firstBeat = ((anchor % bar) + bar) % bar;
    }
    if (beat) {
      const duration = this.duration() || Infinity;
      for (const move of moves) {
        if (move.position == null) continue;
        move.item[move.key] = Math.min(duration, Math.max(0, Math.round((anchor + move.position * beat) * 1000) / 1000));
      }
      editor.phrases.sort((a, b) => a.start - b.start);
      if (moves.some(move => move.kind === 'cue')) editor.cuesChanged = true;
      if (moves.some(move => move.kind === 'phrase')) editor.phrasesChanged = true;
    }
    editor.gridChanged = true;
    if (editor.click) editor.click.next = null;
    this.renderPanel();
    this.draw();
  },
  /* A variable grid moved by hand stays variable: every marker moves together. A move by whole beats
     renumbers the beats (bar 1 moves, the lines stay); a move by milliseconds shifts all markers; "bar 1
     here" does both for the beat at the playhead. Hot cues and phrases keep their beat positions, as on a
     steady grid. A new tempo makes it one steady grid (setGrid). */
  moveVariableGrid(target, beatMove) {
    const editor = this.editor;
    const position = time => {
      let k = this.beatIndexAt(time);
      while (k > -100000 && this.beatAt(k) > time) k -= 1;
      const at = this.beatAt(k);
      const next = this.beatAt(k + 1);
      return k + (next > at ? (time - at) / (next - at) : 0);
    };
    let beats;
    let shift;
    if (beatMove != null) {
      beats = beatMove;
      shift = 0;
    } else {
      const k = Math.round(position(target));
      beats = k;
      shift = target - this.beatAt(k);
    }
    // Bar 1 moves by a bar's share only (the nearest of -2…+1 beats), like on a steady grid.
    beats = ((beats % 4) + 4) % 4;
    if (beats > 1) beats -= 4;
    const items = [...editor.cues.flatMap(cue => [[cue, 'time'], ...(cue.end > cue.time ? [[cue, 'end']] : [])]), ...editor.phrases.flatMap(phrase => [[phrase, 'start'], [phrase, 'end']])]
      .map(([item, key]) => ({ item, key, at: position(item[key]) }));
    const oldBeatAt = k => this.beatAt(k);
    const placed = items.map(entry => ({ ...entry, time: oldBeatAt(entry.at + beats) + shift }));
    editor.markers = editor.markers.map((marker, index) => ({
      ...marker, time: Math.round((marker.time + shift) * 10000) / 10000,
      beat: (Number.isFinite(marker.beat) ? marker.beat : index * 4) - beats
    }));
    const duration = this.duration() || Infinity;
    for (const entry of placed) entry.item[entry.key] = Math.min(duration, Math.max(0, Math.round(entry.time * 1000) / 1000));
    editor.phrases.sort((a, b) => a.start - b.start);
    // Bar 1: the first bar start at or after the track's start.
    let first = this.beatAt(0);
    for (let k = 0; first - (this.beatAt(k) - this.beatAt(k - 4)) >= 0 && k > -100000; k -= 4) first = this.beatAt(k - 4);
    editor.grid.firstBeat = Math.round(this.beatAt(Math.round(position(Math.max(0, first)))) * 10000) / 10000;
    editor.gridChanged = true;
    editor.cuesChanged = true;
    editor.phrasesChanged = true;
    if (editor.click) editor.click.next = null;
    this.renderPanel();
    this.draw();
  },
  // Re-analysis on the server; the editor waits for it and takes the new grid and phrases.
  async reanalyze(phrases) {
    const editor = this.editor;
    const id = editor.file.id;
    try {
      await api(`/api/files/${encodeURIComponent(id)}/grid`, { method: 'POST', body: { phrases: true, resetPhrases: phrases } });
      toast('다시 분석하는 중입니다…');
      await this.waitForGrid(editor, editor.file.precise?.analyzedAt);
    } catch (error) { $('#teError').textContent = error.message; }
  },
  // "BPM 초기화": the BPM and grid set by hand go back to the analysed ones (the grid is analysed again).
  async resetBpm() {
    const editor = this.editor;
    const id = editor.file.id;
    if (!await uiConfirm('직접 정한 BPM과 그리드를 지우고 분석한 값으로 되돌립니다. 그리드와 프레이즈는 다시 분석됩니다(핫 큐는 그대로).', 'BPM 초기화')) return;
    try {
      const before = editor.file.precise?.analyzedAt;
      await api(`/api/files/${encodeURIComponent(id)}/bpm`, { method: 'DELETE' });
      toast('분석한 BPM으로 되돌리는 중입니다…');
      await this.waitForGrid(editor, before);
    } catch (error) { $('#teError').textContent = error.message; }
  },
  // Polls until the track's grid was analysed again, then loads it into the editor.
  async waitForGrid(editor, before) {
    const id = editor.file.id;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (this.editor !== editor) return;
      await refreshAll();
      const file = state.folderData?.files.find(item => item.id === id);
      if (file?.precise?.analyzedAt && file.precise.analyzedAt !== before) {
        editor.file = file;
        const grid = gridOf(file);
        editor.grid = { bpm: grid.bpm, firstBeat: grid.firstBeat };
        editor.phrases = (file.precise.phrases || []).map(phrase => ({ label: phrase.label, start: phrase.start, end: phrase.end }));
        editor.saved = JSON.parse(this.trackSnapshot(editor));
        editor.history = [this.trackSnapshot(editor)];
        editor.future = [];
        this.syncTrackHistory();
        this.renderPanel();
        this.draw();
        toast('분석을 마쳤습니다.');
        return;
      }
    }
  },
  saveTrack() { this.flushTrack(false); },


  /* ---------- Export ---------- */
  downloadMetadata(name, files, scope) {
    if (!files.length) return toast('내보낼 곡이 없습니다.', 'error');
    const xml = trackMetadataXml(name, files, scope);
    const filename = (name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '');
    const url = URL.createObjectURL(new Blob([xml], { type: 'application/xml;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${filename || 'mixet'}-metadata.xml`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  /* Export to rekordbox (hot cues and loops, with the "mixet 적용" script that sets up the playlist) or
     Serato (the tracks, with the grid, waveform overview, hot cues and loops inside each MP3). */
  exportItem(kind, target, id = null) {
    const folder = state.folderData?.folder;
    if (target === 'metadata') {
      const file = kind === 'file' ? knownFile(id) : null;
      if (kind === 'file') return this.downloadMetadata(file?.title, file ? [file] : [], 'track');
      return this.downloadMetadata(folder?.name, state.folderData?.files || [], 'mixset');
    }
    const name = kind === 'file' ? state.folderData?.files.find(item => item.id === id)?.title : folder?.name;
    const link = document.createElement('a');
    link.href = kind === 'file' ? `/api/files/${encodeURIComponent(id)}/export/${target}` : `/api/folders/${encodeURIComponent(folder.id)}/export/${target}`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    this.showGuide(target, name, kind);
  },
  showGuide(target, name, kind) {
    const steps = target === 'serato' ? [
      kind === 'file' ? '받은 음원 파일을 원하는 폴더에 둡니다.' : 'ZIP을 원하는 폴더에 풉니다. 폴더 안에는 음원만 있습니다.',
      'Serato DJ Pro에서 그 파일(폴더)을 라이브러리나 크레이트로 끌어 놓으면 끝입니다. 비트그리드(잠금)·BPM·파형·핫 큐·루프가 음원 안에 들어 있어 따로 설정하거나 분석할 필요가 없습니다.',
      '별점 내보내기가 켜져 있으면 MP3의 Composer 열에 ★가 표시됩니다. 열 머리글을 오른쪽 클릭해 Composer를 켭니다.',
      '이미 넣은 파일은 다시 받은 뒤 Files → Re-scan File Info에서 파일 태그를 갱신할 수 있습니다.'
    ] : [
      'ZIP을 풀고 폴더 안의 "mixet 적용"을 실행합니다. Windows: "mixet 적용 (Windows).bat" 더블클릭 ("Windows의 PC 보호"가 뜨면 추가 정보 → 실행). Mac: "mixet 적용 (Mac).command"를 오른쪽 클릭 → 열기.',
      '곡이 음악 폴더의 mixet 폴더로 복사되고, 안내 창이 rekordbox에서 누를 곳을 알려 주며 rekordbox를 열어 줍니다.',
      '처음 한 번만: 환경설정 → 고급 → 데이터베이스 → rekordbox xml의 "Imported Library"에 붙여 넣기(경로가 복사돼 있음), 보기 → 레이아웃에서 "rekordbox xml" 켜기.',
      `그다음: rekordbox xml → 재생 목록 → "${name || ''}" 오른쪽 클릭 → "컬렉션으로 가져오기". 핫 큐와 같은 위치에 메모리 큐도 들어갑니다. 별점 내보내기가 켜져 있으면 곡 파워도 별점에 표시됩니다.`
    ];
    $('#guideTitle').textContent = `${target === 'serato' ? 'Serato' : 'rekordbox'} 적용 방법`;
    $('#guideBody').innerHTML = `<p class="muted">${escapeHtml(name || '')} 내보내기를 시작했습니다.</p>
      <ol class="guide-steps">${steps.map(step => `<li>${escapeHtml(step)}</li>`).join('')}</ol>`;
    openModal($('#guideModal'));
  },

  /* ---------- Mix mode: tempo per track ---------- */
  mixTempoOf(file) {
    return Number(state.folderData?.folder?.mix?.tempos?.[file.id]) || null;
  },
  async setMixTempo(id, value) {
    const folder = state.folderData?.folder;
    const file = state.folderData?.files.find(item => item.id === id);
    if (!folder || !file) return;
    const current = this.mixTempoOf(file);
    const typed = value ?? await uiPrompt(`믹스 모드에서 이 곡을 재생할 템포(BPM)입니다. 원래 템포: ${gridOf(file).bpm ? gridOf(file).bpm.toFixed(2) : '알 수 없음'}. 비우면 원래 템포로 재생합니다. 다운로드·내보내기에는 적용되지 않습니다.`,
      current ? String(current) : '', { title: '믹스 템포 설정', confirmLabel: '저장' });
    if (typed === null) return;
    try {
      const value = typed.trim() ? Number(typed.replace(',', '.')) : null;
      const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/mix/tempo`, { method: 'PATCH', body: { fileId: id, bpm: value } });
      applyMix(folder.id, result.mix);
      renderTracks();
    } catch (error) {
      toast(error.message, 'error');
      renderTracks();
    }
  },
  // The inline field in mix mode: the track's BPM in the mix (its own BPM when empty).
  mixBpmField(file) {
    const tempo = this.mixTempoOf(file);
    const own = gridOf(file).bpm || file.bpm;
    const range = bpmRangeLabel(file);
    return `<input class="mix-bpm${tempo ? ' set' : ''}${range ? ' variable' : ''}" type="${range ? 'text' : 'number'}" inputmode="decimal" min="40" max="250" step="0.01" data-mix-bpm="${escapeHtml(file.id)}"
      value="${tempo ? tempo.toFixed(2) : ''}" placeholder="${range || (own ? Number(own).toFixed(2) : '')}" title="${range ? `가변 BPM (${range}). ` : ''}믹스에서 재생할 BPM (원래 ${own ? Number(own).toFixed(2) : '?'}). 바꾸면 그만큼 속도가 바뀝니다. 비우면 원래 템포." aria-label="${escapeHtml(file.title)} 믹스 BPM">`;
  }
};

document.addEventListener('DOMContentLoaded', () => {
  /* Track editor: the waveform is dragged to scroll, zoomed with the wheel (or the buttons), and a click
     without dragging moves the playhead. In the phrase strip, a border is dragged to move it and a
     phrase is clicked to select it. */
  const canvas = $('#teCanvas');
  const STRIP = 22;
  const pointAt = event => {
    const rect = canvas.getBoundingClientRect();
    const editor = dj.editor;
    const x = event.clientX - rect.left;
    return { x, y: event.clientY - rect.top, width: rect.width, height: rect.height, time: editor.view.start + (x / rect.width) * editor.view.span };
  };
  /* The hot cue under the pointer in the waveform: a loop's end handle (resizes it), or a cue's line or
     flag (moves it, with its loop). */
  const cueAt = point => {
    const editor = dj.editor;
    if (point.y >= point.height - STRIP) return null;
    const pixels = editor.view.span / point.width;
    const xOfTime = time => (time - editor.view.start) / pixels;
    const end = editor.cues.find(cue => cue.end > cue.time && Math.abs(xOfTime(cue.end) - point.x) <= 6);
    if (end) return { mode: 'loopEnd', cue: end };
    const onFlag = cue => point.y <= 30 && point.x >= xOfTime(cue.time) - 2 && point.x <= xOfTime(cue.time) + 16;
    const cue = editor.cues.find(item => onFlag(item)) || editor.cues.find(item => Math.abs(xOfTime(item.time) - point.x) <= 5);
    return cue ? { mode: 'cue', cue, grab: point.time - cue.time } : null;
  };
  canvas.addEventListener('pointerdown', event => {
    const editor = dj.editor;
    if (!editor) return;
    const point = pointAt(event);
    canvas.setPointerCapture(event.pointerId);
    if (point.y >= point.height - STRIP) {
      const pixels = editor.view.span / point.width;
      const border = editor.phrases.findIndex((phrase, index) => index > 0 && Math.abs(phrase.start - point.time) < pixels * 6);
      if (border > 0) {
        editor.drag = { mode: 'border', index: border };
        return;
      }
      const index = editor.phrases.findIndex(phrase => point.time >= phrase.start && point.time < phrase.end);
      editor.selected = index;
      if (editor.tab !== 'phrases') dj.setTab('phrases');
      else dj.renderPanel();
      dj.draw();
      return;
    }
    const grabbed = cueAt(point);
    if (grabbed) {
      editor.drag = { ...grabbed, x: event.clientX, moved: false };
      return;
    }
    if (event.shiftKey) {
      editor.drag = { mode: 'newLoop', from: dj.quantize(point.time) };
      return;
    }
    editor.drag = { mode: 'pan', x: event.clientX, start: editor.view.start, moved: false };
  });
  canvas.addEventListener('pointermove', event => {
    const editor = dj.editor;
    const drag = editor?.drag;
    if (!drag) {
      if (editor) {
        const point = pointAt(event);
        const pixels = editor.view.span / point.width;
        const onBorder = point.y >= point.height - STRIP && editor.phrases.some((phrase, index) => index > 0 && Math.abs(phrase.start - point.time) < pixels * 6);
        const cue = cueAt(point);
        canvas.style.cursor = onBorder || cue?.mode === 'loopEnd' ? 'ew-resize' : cue ? 'move' : event.shiftKey ? 'crosshair' : 'grab';
      }
      return;
    }
    const point = pointAt(event);
    if (drag.mode === 'pan') {
      const dx = event.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      editor.view.start = Math.max(0, Math.min(dj.duration() - editor.view.span, drag.start - (dx / point.width) * editor.view.span));
      dj.draw();
      return;
    }
    if (drag.mode === 'cue') {
      // The cue (and its loop, same length) follows the pointer, snapped to the grid.
      const length = drag.cue.end > drag.cue.time ? drag.cue.end - drag.cue.time : 0;
      const time = Math.max(0, Math.min(dj.duration() - length, dj.quantize(point.time - drag.grab)));
      if (Math.abs(event.clientX - drag.x) > 3) drag.moved = true;
      if (!drag.moved) return;
      drag.cue.time = Math.round(time * 1000) / 1000;
      if (length) drag.cue.end = Math.round((time + length) * 1000) / 1000;
      editor.cuesChanged = true;
      dj.draw();
      return;
    }
    if (drag.mode === 'loopEnd') {
      const shortest = (dj.beat() || 0.5) / 4;
      drag.cue.end = Math.round(Math.max(drag.cue.time + shortest, Math.min(dj.duration(), dj.quantize(point.time))) * 1000) / 1000;
      drag.moved = true;
      editor.cuesChanged = true;
      dj.draw();
      return;
    }
    if (drag.mode === 'newLoop') {
      drag.to = dj.quantize(point.time);
      dj.draw();
      return;
    }
    // A phrase border moves between its neighbours (at least one bar each), snapped to bars.
    const phrases = editor.phrases;
    const before = phrases[drag.index - 1];
    const after = phrases[drag.index];
    const bar = dj.beat() * 4 || 1;
    const time = Math.max(before.start + bar, Math.min(after.end - bar, dj.quantize(point.time, 4)));
    before.end = time;
    after.start = time;
    editor.phrasesChanged = true;
    dj.draw();
  });
  const endDrag = event => {
    const editor = dj.editor;
    const drag = editor?.drag;
    if (!drag) return;
    editor.drag = null;
    if (drag.mode === 'pan' && !drag.moved) dj.seek(dj.quantize(pointAt(event).time));
    if (drag.mode === 'border') dj.renderPanel();
    // A cue clicked without moving plays from it (a loop cue loops).
    if (drag.mode === 'cue' && !drag.moved) dj.playCueSlot(drag.cue);
    else if (drag.mode === 'cue' || drag.mode === 'loopEnd') {
      if (editor.activeLoop === drag.cue) dj.setActiveLoop(drag.cue);
      if (editor.tab === 'cues') dj.renderCueSlots();
    }
    if (drag.mode === 'newLoop' && drag.to !== undefined && Math.abs(drag.to - drag.from) > 0.05) {
      // The drawn loop goes to the slot picked in the list, else the first free one (else H).
      const free = [0, 1, 2, 3, 4, 5, 6, 7].find(slot => !editor.cues.some(cue => cue.slot === slot));
      const slot = Number.isInteger(editor.cueSlot) ? editor.cueSlot : free ?? 7;
      const time = Math.round(Math.min(drag.from, drag.to) * 1000) / 1000;
      const end = Math.round(Math.max(drag.from, drag.to) * 1000) / 1000;
      const existing = editor.cues.find(cue => cue.slot === slot);
      if (existing) Object.assign(existing, { time, end });
      else editor.cues.push({ slot, time, end, label: '', color: CUE_COLORS_UI[slot] });
      editor.cues.sort((a, b) => a.slot - b.slot);
      editor.cuesChanged = true;
      if (editor.tab !== 'cues') dj.setTab('cues');
      else dj.renderCueSlots();
    }
    dj.draw();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', () => { if (dj.editor) dj.editor.drag = null; });
  canvas.addEventListener('wheel', event => {
    const editor = dj.editor;
    if (!editor) return;
    event.preventDefault();
    const point = pointAt(event);
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey) {
      const delta = (event.deltaX || event.deltaY) / point.width;
      editor.view.start = Math.max(0, Math.min(dj.duration() - editor.view.span, editor.view.start + delta * editor.view.span));
      dj.draw();
      return;
    }
    dj.zoom(event.deltaY > 0 ? 1.25 : 0.8, point.time);
  }, { passive: false });
  $('#teOverview').addEventListener('pointerdown', event => {
    const editor = dj.editor;
    if (!editor) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const time = clamp01((event.clientX - rect.left) / rect.width) * dj.duration();
    editor.view.start = Math.max(0, Math.min(dj.duration() - editor.view.span, time - editor.view.span / 2));
    dj.seek(time);
  });
  document.addEventListener('keydown', event => {
    const editor = dj.editor;
    if (!editor || $('#trackModal').hidden || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (event.ctrlKey && /^[zy]$/i.test(event.key)) return;
    if (dj.trackKey(event)) event.preventDefault();
  });

  // A cue's loop length (beats, or none) from its slot's menu.
  document.addEventListener('change', event => {
    const select = event.target.closest('[data-cue-loop]');
    const editor = dj.editor;
    if (!select || !editor) return;
    const cue = editor.cues.find(item => item.slot === Number(select.dataset.cueLoop));
    if (!cue) return;
    const beats = Number(select.value);
    if (beats > 0) cue.end = Math.round(dj.loopEnd(cue.time, beats) * 1000) / 1000;
    else delete cue.end;
    if (editor.activeLoop === cue) dj.setActiveLoop(beats > 0 ? cue : null);
    editor.cuesChanged = true;
    dj.renderCueSlots();
    dj.draw();
  });
  // Cue names are part of the edit (and of undo) as they are typed.
  $('#trackModal').addEventListener('input', event => {
    const input = event.target.closest('[data-cue-label]');
    const editor = dj.editor;
    if (!input || !editor) return;
    const cue = editor.cues.find(item => item.slot === Number(input.dataset.cueLabel));
    if (cue) cue.label = input.value.trim();
  });
  $('#trackModal').addEventListener('change', event => {
    const editor = dj.editor;
    if (!editor) return;
    const label = event.target.closest('[data-te-label]');
    if (label) {
      editor.phrases[Number(label.dataset.teLabel)].label = label.value;
      editor.phrasesChanged = true;
      dj.draw();
    }
  });
  $('#trackModal').addEventListener('click', event => {
    const editor = dj.editor;
    if (!editor) return undefined;
    if (event.target === $('#trackModal') || event.target.closest('[data-te-close]')) return dj.closeTrackEditor();

    const tab = event.target.closest('[data-te-tab]');
    if (tab) return dj.setTab(tab.dataset.teTab);
    const row = event.target.closest('[data-te-phrase]');
    if (row && !event.target.closest('select, button')) {
      editor.selected = Number(row.dataset.tePhrase);
      dj.renderPanel();
      return dj.draw();
    }
    const picked = event.target.closest('[data-cue-pick]');
    if (picked && !event.target.closest('button, select, input')) {
      editor.cueSlot = editor.cueSlot === Number(picked.dataset.cuePick) ? null : Number(picked.dataset.cuePick);
      return dj.renderCueSlots();
    }
    const cueButton = event.target.closest('[data-cue]');
    if (cueButton) {
      const slot = Number(cueButton.dataset.slot);
      const existing = editor.cues.find(cue => cue.slot === slot);
      if (cueButton.dataset.cue === 'set') {
        const time = dj.quantize(editor.player.currentTime || editor.playhead);
        if (existing) existing.time = time;
        else editor.cues.push({ slot, time, label: '', color: CUE_COLORS_UI[slot] });
        editor.cues.sort((a, b) => a.slot - b.slot);
        editor.cuesChanged = true;
      } else if (cueButton.dataset.cue === 'clear') {
        editor.cues = editor.cues.filter(cue => cue.slot !== slot);
        editor.cuesChanged = true;
      } else if (cueButton.dataset.cue === 'go' && existing) {
        dj.playCueSlot(existing);
      }
      dj.renderCueSlots();
      return dj.draw();
    }
    const button = event.target.closest('[data-te]');
    if (!button) return undefined;
    const beat = dj.beat();
    switch (button.dataset.te) {
      case 'play':
        if (editor.player.paused) void editor.player.play();
        else editor.player.pause();
        return undefined;
      case 'analyze-all': return dj.reanalyze(true);
      case 'shortcuts': {
        const panel = $('#teShortcuts');
        panel.hidden = !panel.hidden;
        button.setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden) panel.innerHTML = `<dl>${TRACK_SHORTCUTS.map(([keys, what]) => `<dt>${escapeHtml(keys)}</dt><dd>${escapeHtml(what)}</dd>`).join('')}</dl>`;
        return undefined;
      }
      case 'undo': return dj.undoTrack(-1);
      case 'redo': return dj.undoTrack(1);
      case 'zoom-in': return dj.zoom(0.66);
      case 'zoom-out': return dj.zoom(1.5);
      case 'fit':
        editor.view = { start: 0, span: dj.duration() };
        return dj.draw();
      case 'bpm-apply': {
        const bpm = Number(String($('#teBpm').value).replace(',', '.'));
        if (!(bpm >= 40 && bpm <= 250)) return void ($('#teError').textContent = 'BPM은 40~250 사이로 입력하세요.');
        $('#teError').textContent = '';
        return dj.setGrid({ bpm });
      }
      case 'bpm-double': return editor.grid.bpm * 2 <= 250 ? dj.setGrid({ bpm: editor.grid.bpm * 2 }) : undefined;
      case 'bpm-half': return editor.grid.bpm / 2 >= 40 ? dj.setGrid({ bpm: editor.grid.bpm / 2 }) : undefined;
      case 'nudge': return beat ? dj.setGrid({ firstBeat: editor.grid.firstBeat + Number(button.dataset.ms) / 1000 }) : undefined;
      case 'downbeat': return beat ? dj.setGrid({ firstBeat: editor.grid.firstBeat + Number(button.dataset.beats) * beat }, { beats: Number(button.dataset.beats) }) : undefined;
      case 'downbeat-here': return beat ? dj.setGrid({ firstBeat: editor.playhead }) : undefined;
      case 'analyze-grid': return dj.reanalyze(false);
      case 'bpm-reset': return dj.resetBpm();
      case 'tap': return dj.tap();
      case 'tap-reset': editor.taps = []; return dj.renderPanel();
      case 'tap-analyze': return dj.tapAnalyze();
      case 'preview-apply': return dj.previewDone(true);
      case 'preview-cancel': return dj.previewDone(false);
      case 'analyze-phrases': return dj.reanalyze(true);
      case 'phrase-play': {
        const phrase = editor.phrases[Number(button.dataset.index)];
        if (!phrase) return undefined;
        editor.view.start = Math.max(0, Math.min(dj.duration() - editor.view.span, phrase.start - editor.view.span * 0.1));
        dj.seek(phrase.start);
        void editor.player.play();
        return undefined;
      }
      case 'phrase-split': {
        const time = dj.quantize(editor.playhead, 4);
        const index = editor.phrases.findIndex(phrase => time > phrase.start + 0.05 && time < phrase.end - 0.05);
        if (index < 0) return void toast('재생 위치를 나눌 프레이즈 안으로 옮기세요.', 'error');
        const phrase = editor.phrases[index];
        editor.phrases.splice(index + 1, 0, { label: phrase.label, start: time, end: phrase.end });
        phrase.end = time;
        editor.selected = index + 1;
        editor.phrasesChanged = true;
        dj.renderPanel();
        return dj.draw();
      }
      case 'phrase-merge': {
        const index = editor.selected;
        if (index < 0 || index >= editor.phrases.length - 1) return undefined;
        editor.phrases[index].end = editor.phrases[index + 1].end;
        editor.phrases.splice(index + 1, 1);
        editor.phrasesChanged = true;
        dj.renderPanel();
        return dj.draw();
      }
      default: return undefined;
    }
  });
  $('#guideModal').addEventListener('click', event => {
    if (event.target === $('#guideModal') || event.target.closest('[data-guide-close]')) closeModal($('#guideModal'));
  });
  document.addEventListener('keydown', event => {
    if (dj.editor && (event.ctrlKey || event.metaKey) && !event.target.closest?.('input, textarea, select')) {
      const key = event.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        event.preventDefault();
        dj.undoTrack(key === 'y' || event.shiftKey ? 1 : -1);
        return;
      }
    }
    if (event.key !== 'Escape') return;
    if (dj.editor) dj.closeTrackEditor();
    if (!$('#guideModal').hidden) closeModal($('#guideModal'));
  });
  window.addEventListener('resize', () => dj.draw());
  // The metronome stays as it was left (on or off, and its volume) until it is changed again.
  const metroVolume = () => {
    $('#teClickVolumeText').textContent = `${Math.round(Number($('#teClickVolume').value) * 100)}%`;
    $('#teClickVolume').style.setProperty('--p', `${Number($('#teClickVolume').value) * 100}%`);
  };
  try {
    $('#teClick').checked = localStorage.getItem('mixet-metronome') === 'on';
    const volume = localStorage.getItem('mixet-metronome-volume');
    if (volume != null) $('#teClickVolume').value = volume;
  } catch { /* optional */ }
  metroVolume();
  $('#teClick').addEventListener('change', () => {
    try { localStorage.setItem('mixet-metronome', $('#teClick').checked ? 'on' : 'off'); } catch { /* optional */ }
    if (dj.editor?.click) dj.editor.click.next = null;
  });
  $('#teClickVolume').addEventListener('input', () => {
    metroVolume();
    try { localStorage.setItem('mixet-metronome-volume', $('#teClickVolume').value); } catch { /* optional */ }
  });
});
