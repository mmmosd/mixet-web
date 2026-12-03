'use strict';
/* mixet mix mode: DJ-style transitions between consecutive tracks of a mixset, modelled on Spotify's
   mixed playlists. Spotify's presets (Fade, Rise, Blend, Wave, Melt, Slam) and custom Volume / EQ /
   Effects settings, colour-coded like Spotify's editor (volume blue, EQ yellow, effects purple), on
   two overlapping 3-band waveforms. Beyond Spotify: every automation curve can be reshaped by hand
   (drag, add and delete nodes like an EQ plug-in), tracks are beat-matched (three methods), and a
   transition may start anywhere in the outgoing track (A), enter the incoming track (B) anywhere and
   last any length.

   This file is loaded before app.js; everything here runs only when called, so it may use app.js's
   globals (state, audio, decks, api, ...).

   Audio graph per deck: element -> low shelf -> mid peak -> high shelf -> filter -> fader -> master,
   with pre-fader sends from the filter into an echo/delay line and a reverb. During a transition the
   fader, EQ, filter and sends follow curves scheduled on the AudioContext clock, and the decks'
   playback rates follow the tempo plan. */

const MIX_PRESET_LIST = [
  { id: 'auto', label: '자동' },
  { id: 'fade', label: 'Fade', volume: 'smooth', eq: 'centerBassSwap', filterOut: 'none', filterIn: 'none', effect: 'none' },
  { id: 'rise', label: 'Rise', volume: 'overlap', eq: 'endBassSwap', filterOut: 'highpassOut', filterIn: 'lowpassIn', effect: 'none' },
  { id: 'blend', label: 'Blend', volume: 'overlap', eq: 'threeBandFade', filterOut: 'none', filterIn: 'none', effect: 'none' },
  { id: 'wave', label: 'Wave', volume: 'overlap', eq: 'centerBassSwap', filterOut: 'lowpassOut', filterIn: 'lowpassIn', effect: 'none' },
  { id: 'melt', label: 'Melt', volume: 'crossfade', eq: 'centerBassSwap', filterOut: 'highpassOut', filterIn: 'highpassIn', effect: 'none' },
  { id: 'slam', label: 'Slam', volume: 'centerCut', eq: 'none', filterOut: 'none', filterIn: 'none', effect: 'none' },
  { id: 'echo', label: 'Echo out', volume: 'fadeInFastOut', eq: 'centerBassSwap', filterOut: 'highpassOut', filterIn: 'none', effect: 'echoHalf' },
  { id: 'afterglow', label: 'Afterglow', volume: 'fadeInFastOut', eq: 'bassFadeOut', filterOut: 'none', filterIn: 'none', effect: 'reverbOut' },
  { id: 'custom', label: '사용자 지정' }
];
const MIX_OPTIONS = {
  volume: [['smooth', '부드러운 크로스페이드'], ['overlap', '오버랩'], ['fadeInFadeOut', '페이드 인 · 페이드 아웃'], ['cutInFadeOut', '컷 인 · 페이드 아웃'],
    ['fadeInCutOut', '페이드 인 · 컷 아웃'], ['centerCut', '센터 컷'], ['crossfade', '크로스페이드'], ['fadeInFastOut', '페이드 인 · 빠른 아웃']],
  eq: [['centerBassSwap', '센터 베이스 스왑'], ['endBassSwap', '끝 베이스 스왑'], ['startBassSwap', '시작 베이스 스왑'], ['threeBandFade', '3밴드 페이드'],
    ['quickBassCut', '빠른 베이스 컷'], ['longBassCut', '긴 베이스 컷'], ['bassFadeOut', '베이스 페이드 아웃'], ['none', '없음']],
  filterOut: [['none', '없음'], ['lowpassOut', '로우패스 아웃'], ['highpassOut', '하이패스 아웃'], ['highpassHalfOut', '하이패스 절반 아웃']],
  filterIn: [['none', '없음'], ['lowpassIn', '로우패스 인'], ['highpassIn', '하이패스 인']],
  effect: [['none', '없음'], ['echoHalf', '에코 ½박'], ['echoThreeQuarter', '에코 ¾박'], ['echoBeat', '에코 1박'], ['delayHalf', '딜레이 ½박'],
    ['delayThreeQuarter', '딜레이 ¾박'], ['reverbOut', '리버브 아웃'], ['reverbCutEnd', '리버브 컷 (끝)']],
  loop: [['0', '끔'], ['1', '1박'], ['2', '2박'], ['4', '4박'], ['8', '8박'], ['16', '16박']]
};
const MIX_SYNC_OPTIONS = [
  ['auto', '자동', '템포 차이가 작으면 방법 1, 크면 방법 3을 씁니다.'],
  ['matchB', '방법 1 · B를 A에 맞추기', 'B가 A의 템포로 들어오고, 믹스가 끝나면 천천히 원래 템포로 돌아갑니다.'],
  ['matchA', '방법 2 · A를 B에 맞추기', '믹스 전에 A의 템포를 B에 서서히 맞춘 뒤 섞습니다.'],
  ['both', '방법 3 · 둘 다 (중간 템포)', 'A는 믹스 전에 중간 템포로 다가가고, B는 중간 템포로 들어와 끝나면 원래대로 돌아갑니다.'],
  ['off', '끄기', '템포를 바꾸지 않습니다.']
];
const MIX_BAR_CHOICES = [1, 2, 4, 8, 16, 32, 64];
const STYLE_FIELDS = ['volume', 'eq', 'filterOut', 'filterIn', 'effect'];
const PREROLL_BEATS = 16; // method 2/3: A reaches the mix tempo over the 16 beats before the transition
const RESTORE_BEATS = 32; // method 1/3: B returns to its own tempo over 32 beats after the transition

/* ---------- Curves: every style is a list of nodes [position 0..1, level 0..1] ---------- */
const clamp01 = value => Math.min(1, Math.max(0, value));
/* Quick moves (a cut, a bass swap, an overlap's hand-over) take a fixed musical time, not a share of
   the transition: a bass swap in half a beat whether the transition lasts 4 or 32 bars. `quick(t, n)` is
   n beats as a fraction of the transition. */
function quick(t, beats) {
  const length = Number(t?.length) || 0;
  const beat = t?.bars > 0 && length ? length / (t.bars * 4) : 0.47;
  return length ? Math.min(0.12, Math.max(0.004, (beats * beat) / length)) : 0.03;
}
function volumeShape(style, t) {
  const cut = quick(t, 0.125);
  const out = quick(t, 2);
  switch (style) {
    case 'overlap': return [[[0, 1], [1 - out, 1], [1, 0]], [[0, 0], [out, 1], [1, 1]]];
    case 'fadeInCutOut': return [[[0, 1], [1 - cut, 1], [1, 0]], [[0, 0], [1, 1]]];
    case 'centerCut': return [[[0, 1], [0.5 - cut / 2, 1], [0.5 + cut / 2, 0], [1, 0]], [[0, 0], [0.5 - cut / 2, 0], [0.5 + cut / 2, 1], [1, 1]]];
    case 'fadeInFastOut': return [[[0, 1], [1 - quick(t, 4), 1], [1, 0]], [[0, 0], [1, 1]]];
    default: return VOLUME_SHAPES[style] || VOLUME_SHAPES.smooth;
  }
}
const VOLUME_SHAPES = {
  smooth: [[[0, 1], [0.25, 0.924], [0.5, 0.707], [0.75, 0.383], [1, 0]], [[0, 0], [0.25, 0.383], [0.5, 0.707], [0.75, 0.924], [1, 1]]],
  overlap: [[[0, 1], [0.75, 1], [1, 0]], [[0, 0], [0.25, 1], [1, 1]]],
  fadeInFadeOut: [[[0, 1], [0.5, 0], [1, 0]], [[0, 0], [0.5, 0], [1, 1]]],
  cutInFadeOut: [[[0, 1], [1, 0]], [[0, 1], [1, 1]]],
  fadeInCutOut: [[[0, 1], [0.97, 1], [1, 0]], [[0, 0], [1, 1]]],
  centerCut: [[[0, 1], [0.49, 1], [0.51, 0], [1, 0]], [[0, 0], [0.49, 0], [0.51, 1], [1, 1]]],
  crossfade: [[[0, 1], [1, 0]], [[0, 0], [1, 1]]],
  fadeInFastOut: [[[0, 1], [0.8, 1], [1, 0]], [[0, 0], [1, 1]]]
};
const FLAT_ON = [[0, 1], [1, 1]];
const FLAT_OFF = [[0, 0], [1, 0]];
function eqShapes(style, t = null) {
  // A bass swap happens in half a beat.
  const half = quick(t, 0.5) / 2;
  const swap = at => ({ lowA: [[0, 1], [at - half, 1], [at + half, 0], [1, 0]], lowB: [[0, 0], [at - half, 0], [at + half, 1], [1, 1]] });
  const shapes = { lowA: FLAT_ON, midA: FLAT_ON, highA: FLAT_ON, lowB: FLAT_ON, midB: FLAT_ON, highB: FLAT_ON };
  switch (style) {
    case 'centerBassSwap': return { ...shapes, ...swap(0.5) };
    case 'endBassSwap': return { ...shapes, ...swap(0.92) };
    case 'startBassSwap': return { ...shapes, ...swap(0.08) };
    case 'threeBandFade': return {
      highA: [[0, 1], [0.5, 0], [1, 0]], midA: [[0, 1], [0.25, 1], [0.75, 0], [1, 0]], lowA: [[0, 1], [0.5, 1], [1, 0]],
      highB: [[0, 0], [0.5, 1], [1, 1]], midB: [[0, 0], [0.25, 0], [0.75, 1], [1, 1]], lowB: [[0, 0], [0.5, 0], [1, 1]] };
    case 'quickBassCut': return { ...shapes, lowA: [[0, 1], [quick(t, 1), 0], [1, 0]], lowB: [[0, 0], [1 - quick(t, 1), 0], [1, 1]] };
    case 'longBassCut': return { ...shapes, lowA: [[0, 1], [1, 0]], lowB: [[0, 0], [1, 1]] };
    case 'bassFadeOut': return { ...shapes, lowA: [[0, 1], [0.5, 0], [1, 0]], lowB: [[0, 0], [0.5, 0], [1, 1]] };
    default: return shapes;
  }
}
// Filter lanes are the filter amount (0 open, 1 fully closed); the fx lane is the effect send.
function styleCurve(lane, t) {
  if (lane === 'volA' || lane === 'volB') return volumeShape(t.volume, t)[lane === 'volA' ? 0 : 1];
  if (/^(low|mid|high)[AB]$/.test(lane)) return eqShapes(t.eq, t)[lane];
  if (lane === 'filterA') return t.filterOut === 'none' ? FLAT_OFF : t.filterOut === 'highpassHalfOut' ? [[0, 0], [1, 0.6]] : [[0, 0], [1, 1]];
  if (lane === 'filterB') return t.filterIn === 'none' ? FLAT_OFF : [[0, 1], [1, 0]];
  if (lane === 'fxA') {
    if (/^(echo|delay)/.test(t.effect)) return [[0, 0], [0.4, 0], [0.9, 0.9], [1, 0.9]];
    if (t.effect === 'reverbOut') return [[0, 0], [0.3, 0], [1, 1]];
    if (t.effect === 'reverbCutEnd') return [[0, 0], [0.85, 0], [0.95, 1], [1, 1]];
    return FLAT_OFF;
  }
  return FLAT_ON;
}
function lanePoints(t, lane) { return t.curves?.[lane] || styleCurve(lane, t); }
function valueAt(points, p) {
  if (p <= points[0][0]) return points[0][1];
  for (let index = 1; index < points.length; index += 1) {
    const [p1, v1] = points[index];
    if (p <= p1) {
      const [p0, v0] = points[index - 1];
      return p1 === p0 ? v1 : v0 + ((v1 - v0) * (p - p0)) / (p1 - p0);
    }
  }
  return points[points.length - 1][1];
}
const OPEN_LOW = 22000;
const OPEN_HIGH = 10;
function filterTypeOf(style) { return /^lowpass/.test(style) ? 'lowpass' : /^highpass/.test(style) ? 'highpass' : null; }
function filterFrequency(type, amount) {
  return type === 'highpass' ? OPEN_HIGH * (2500 / OPEN_HIGH) ** clamp01(amount) : OPEN_LOW * (250 / OPEN_LOW) ** clamp01(amount);
}
/* Mix mode times: how long each track plays in the mix (from where it starts coming in to where the next
   track starts coming in) and how long the whole mix lasts, from the transitions as they are now. */
function mixTimes(files) {
  const spans = new Map();
  let total = 0;
  files.forEach((file, index) => {
    const base = baseRateOf(file) || 1;
    const duration = Number(mixer.info.get(file.id)?.duration || file.duration) || 0;
    const incoming = index > 0 ? transitionInQueue(files, index - 1) : null;
    const outgoing = index < files.length - 1 ? transitionInQueue(files, index) : null;
    const inRate = incoming ? tempoPlan(incoming, files[index - 1], file).rateB : base;
    // Media where the track is fully in (after its incoming transition) and where it starts going out.
    const inStart = incoming ? incoming.bIn : 0;
    const inEnd = incoming ? incoming.bIn + incoming.length * inRate : 0;
    const outStart = outgoing ? outgoing.aOut : duration;
    const span = (incoming ? incoming.length : 0) + Math.max(0, outStart - inEnd) / base;
    spans.set(file.id, { span, from: inStart, to: outgoing ? outgoing.aOut + outgoing.length * tempoPlan(outgoing, file, files[index + 1]).rateA : duration });
    total += span;
  });
  return { spans, total };
}
// How much of the effect (echo or reverb): 0–1, half by default.
function effectAmountOf(t) {
  const value = Number(t?.effectAmount);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}
function effectTiming(effect, beat) {
  const fraction = { echoHalf: 0.5, echoThreeQuarter: 0.75, echoBeat: 1, delayHalf: 0.5, delayThreeQuarter: 0.75 }[effect] || 0.5;
  return { time: Math.min(2, Math.max(0.05, fraction * beat)), feedback: /^echo/.test(effect) ? 0.65 : 0 };
}
const levelToDb = level => 20 * Math.log10(Math.max(level, 0.0158)); // floor at about -36 dB

/* ---------- Tracks: tempo and beat grid ---------- */
function beatLength(bpm) { return bpm > 0 ? 60 / bpm : 0.5; }
// The precise grid (mix analysis) when there is one, then the waveform's, then the BPM column.
// The track's beat grid; with `time`, the grid around that point: a dynamic grid (music not on a fixed
// tempo, one marker per bar) gives that bar's tempo and starts from that bar.
function gridOf(file, info = mixer.info.get(file?.id), time = null) {
  const live = liveFile(file);
  const markers = dynamicMarkers(live);
  if (markers && time != null) {
    let index = markers.findIndex(marker => marker.time > time) - 1;
    if (index < 0) index = time < markers[0].time ? 0 : markers.length - 1;
    const marker = markers[index];
    return { bpm: marker.bpm, firstBeat: marker.time, beat: beatLength(marker.bpm) };
  }
  const bpm = Number(live?.grid?.bpm || info?.bpm || live?.bpm) || 0;
  const firstBeat = Number(live?.grid ? live.grid.firstBeat : info?.firstBeat) || 0;
  return { bpm, firstBeat, beat: beatLength(bpm) };
}
function dynamicMarkers(file) {
  const precise = file?.precise;
  return precise && precise.steady === false && precise.markers?.length > 1 ? precise.markers : null;
}
// The beat nearest to `time` on the track's current grid (its local bar for a dynamic grid).
function nearestBeat(file, time) {
  const grid = gridOf(file, undefined, time);
  return grid.bpm ? Math.max(0, snapToGrid(time, grid.firstBeat, grid.beat)) : time;
}
/* Quantize, as DJ software does with quantize on: a transition starts on a beat of A and brings B in on
   a beat of B, on the grids as they are now. Points saved earlier (before the grid was analysed again
   or adjusted in the track editor) would otherwise put the two tracks' beats apart in the mix. */
function quantizeTransition(t, a, b) {
  return { ...t, aOut: nearestBeat(a, t.aOut), bIn: nearestBeat(b, t.bIn) };
}
function liveFile(file) {
  return (file && state.folderData?.files?.find(item => item.id === file.id)) || file;
}
function snapToGrid(time, firstBeat, beat, multiple = 1, mode = 'round') {
  const step = beat * multiple;
  const n = (time - firstBeat) / step;
  const k = mode === 'floor' ? Math.floor(n) : mode === 'ceil' ? Math.ceil(n) : Math.round(n);
  return firstBeat + k * step;
}
/* Beatmatching. B's beats are counted at half or double speed when that is closer to A (a 70 BPM
   track mixes with a 140 BPM one). Methods: 1 (matchB) B plays at A's tempo, then eases back after the
   transition; 2 (matchA) A eases to B's tempo before the transition; 3 (both) both meet at the middle
   tempo (geometric mean). */
// The tempo a track plays at in mix mode: its set mix tempo (per track), else its own tempo.
function mixTempoOf(file) {
  const folder = folderOf(file);
  return Number(folder?.mix?.tempos?.[file?.id]) || 0;
}
function baseRateOf(file) {
  const grid = gridOf(file);
  const tempo = mixTempoOf(file);
  return tempo && grid.bpm ? tempo / grid.bpm : 1;
}
function tempoPlan(t, a, b) {
  // The tempo where the transition happens (a dynamic grid's bar there).
  const gridA = gridOf(a, undefined, t?.aOut ?? null);
  const gridB = gridOf(b, undefined, t?.bIn ?? null);
  const baseA = baseRateOf(a);
  const baseB = baseRateOf(b);
  // Tempos as the tracks play outside transitions (their mix tempo when one is set).
  const tempoA = gridA.bpm * baseA;
  const tempoB = gridB.bpm * baseB;
  const off = { mode: 'off', rateA: baseA, rateB: baseB, baseA, baseB, multiple: 1, bpmA: gridA.bpm, bpmB: gridB.bpm, target: tempoA || tempoB || 0, gridA, gridB, beatB: gridB.beat };
  if (!gridA.bpm || !gridB.bpm) return off;
  const multiple = [0.5, 1, 2].reduce((best, k) => (Math.abs(Math.log((tempoB * k) / tempoA)) < Math.abs(Math.log((tempoB * best) / tempoA)) ? k : best), 1);
  const countedB = tempoB * multiple;
  const difference = Math.abs(countedB / tempoA - 1);
  let mode = t.sync || 'auto';
  if (mode === 'auto') mode = difference < 0.002 ? 'off' : difference <= 0.06 ? 'matchB' : 'both';
  if (mode === 'off') return { ...off, multiple, beatB: gridB.beat / multiple };
  const target = mode === 'matchB' ? tempoA : mode === 'matchA' ? countedB : Math.sqrt(tempoA * countedB);
  return { mode, rateA: target / gridA.bpm, rateB: target / (gridB.bpm * multiple), baseA, baseB, multiple, bpmA: gridA.bpm, bpmB: gridB.bpm, target, gridA, gridB,
    beatB: gridB.beat / multiple };
}
function setRate(deck, rate, keylock = true) {
  const value = Math.min(4, Math.max(0.25, rate));
  if (Math.abs(deck.playbackRate - value) > 0.0005) deck.playbackRate = value;
  if (deck.preservesPitch !== keylock) {
    deck.preservesPitch = keylock;
    deck.webkitPreservesPitch = keylock;
  }
}

/* ---------- Transitions: stored, automatic, resolved ---------- */
function presetStyle(id) { return MIX_PRESET_LIST.find(item => item.id === id && item.volume); }
function barsFor(t, a, b) {
  const plan = tempoPlan(t, a, b);
  return plan.target ? t.length / ((4 * 60) / plan.target) : null;
}
/* Automatic transition on the phrases (when analysed): when A's last drop ends, B comes in on the
   build-up before its first drop, so A's drop hands over to B's build and B's drop follows the mix.
   The transition lasts the build-up (8, 16 or 32 bars), as far as A has music left after its drop; when
   A ends right after the drop, the transition starts that many bars before A's end. Without a drop in A
   or a build-up (or drop) in B: A's outro (or the last phrase leaving 16 bars) into B's intro. Phrase
   starts are bar lines, so the two tracks' bars and phrases line up. Without phrases: none (null). */
function phrasePlan(a, b, plan, durA, durB) {
  const phrasesA = liveFile(a)?.precise?.phrases;
  const phrasesB = liveFile(b)?.precise?.phrases;
  if (!phrasesA?.length || !phrasesB?.length || !plan.gridA.bpm || !plan.gridB.bpm) return null;
  const barA = plan.gridA.beat * 4;
  const barB = plan.gridB.beat * 4;
  const endA = Math.min(durA || Infinity, phrasesA.at(-1).end);
  const close = Math.abs((plan.bpmB * plan.multiple) / plan.bpmA - 1) < 0.06;
  const pick = limit => [32, 16, 8, 4].find(value => value <= limit) || 4;
  // A: the end of its last run of drop phrases.
  let lastDrop = -1;
  phrasesA.forEach((phrase, index) => { if (phrase.label === 'drop') lastDrop = index; });
  // B: the build-up before its first drop (else the bars right before that drop).
  const firstDrop = phrasesB.findIndex(phrase => phrase.label === 'drop');
  if (lastDrop >= 0 && firstDrop > 0) {
    const dropEnd = phrasesA[lastDrop].end;
    const build = phrasesB[firstDrop - 1].label === 'build' ? phrasesB[firstDrop - 1] : null;
    const buildBars = build ? Math.round((phrasesB[firstDrop].start - build.start) / barB) : 16;
    const bars = pick(Math.min(buildBars, close ? 32 : 16));
    const bIn = build ? build.start : Math.max(0, phrasesB[firstDrop].start - bars * barB);
    const leftA = Math.round((endA - dropEnd) / barA);
    const aOut = leftA >= Math.min(bars, 8) ? dropEnd : Math.max(0, dropEnd - (bars - Math.max(0, leftA)) * barA);
    return { aOut, bIn, bars: pick(Math.min(bars, Math.round((endA - aOut) / barA))) };
  }
  // A: its outro, else the last phrase start with at least 16 bars after it.
  let out = phrasesA.findLast(phrase => phrase.label === 'outro' && (endA - phrase.start) / barA >= 4);
  if (!out) out = phrasesA.findLast(phrase => (endA - phrase.start) / barA >= 16) || phrasesA[0];
  const barsOut = Math.round((endA - out.start) / barA);
  // B: its intro (the first phrase), entering on its first bar.
  const intro = phrasesB[0];
  const barsIn = intro.label === 'intro' ? Math.round((intro.end - intro.start) / barB) : 16;
  return { aOut: out.start, bIn: intro.start, bars: pick(Math.min(barsOut, barsIn, close ? 32 : 8)) };
}
function autoTransition(a, b, infoA = mixer.info.get(a.id), infoB = mixer.info.get(b.id)) {
  const base = { sync: 'auto', keylock: true, loop: 0, curves: null };
  const plan = tempoPlan(base, a, b);
  const durA0 = Number(infoA?.duration || a.duration) || 0;
  const durB0 = Number(infoB?.duration || b.duration) || 0;
  const phrased = phrasePlan(a, b, plan, durA0, durB0);
  if (phrased && plan.target) {
    const close = plan.bpmA && plan.bpmB && Math.abs((plan.bpmB * plan.multiple) / plan.bpmA - 1) < 0.06;
    let length = phrased.bars * 4 * (60 / plan.target);
    let aOut = phrased.aOut;
    // The transition has to fit in A (and B) at mix speed.
    if (durA0 && aOut + length * plan.rateA > durA0) length = Math.max(2, (durA0 - aOut) / plan.rateA);
    if (durB0 && phrased.bIn + length * plan.rateB > durB0) length = Math.max(2, (durB0 - phrased.bIn) / plan.rateB);
    const style = presetStyle(close ? 'blend' : 'fade');
    return { ...base, preset: 'auto', autoStyle: style.id, aOut, bIn: phrased.bIn, length, bars: length / ((4 * 60) / plan.target), phrased: true,
      volume: style.volume, eq: style.eq, filterOut: style.filterOut, filterIn: style.filterIn, effect: style.effect };
  }
  const close = plan.bpmA && plan.bpmB && Math.abs((plan.bpmB * plan.multiple) / plan.bpmA - 1) < 0.06;
  const bars = close ? 8 : 4;
  const durA = Number(infoA?.duration || a.duration) || 0;
  const durB = Number(infoB?.duration || b.duration) || 0;
  let length = plan.target ? bars * 4 * (60 / plan.target) : 8;
  length = Math.max(2, Math.min(length, (durA * 0.3) || length, (durB * 0.3) || length));
  const endA = Number(infoA?.soundEnd) || durA;
  let aOut = Math.max(0, endA - length * plan.rateA);
  if (plan.gridA.bpm) aOut = Math.max(0, snapToGrid(aOut, plan.gridA.firstBeat, plan.gridA.beat, 4, 'floor'));
  let bIn = Number(infoB?.soundStart) || 0;
  if (plan.gridB.bpm) bIn = Math.max(0, snapToGrid(bIn, plan.gridB.firstBeat, plan.gridB.beat, 1, 'ceil'));
  if (durB && bIn > durB - length) bIn = 0;
  const style = presetStyle(close ? 'blend' : 'fade');
  return { ...base, preset: 'auto', autoStyle: style.id, aOut, bIn, length, bars: plan.target ? length / ((4 * 60) / plan.target) : null, phrased: false,
    volume: style.volume, eq: style.eq, filterOut: style.filterOut, filterIn: style.filterIn, effect: style.effect };
}
function storedTransition(folder, fromId, toId) {
  return folder?.mix?.transitions?.[`${fromId}>${toId}`] || null;
}
function rawTransition(folder, a, b) {
  const stored = storedTransition(folder, a.id, b.id);
  if (!stored) return quantizeTransition(autoTransition(a, b), a, b);
  const style = presetStyle(stored.preset);
  return quantizeTransition({ sync: 'auto', keylock: true, curves: null, ...stored,
    ...(style ? { volume: style.volume, eq: style.eq, filterOut: style.filterOut, filterIn: style.filterIn, effect: style.effect, curves: null } : {}) }, a, b);
}
/* Transitions never overlap on a track: a track has fully come in (its incoming transition is over)
   before its outgoing transition starts. Without this, A→B starting late in B and B→C starting early
   in B would play B's end before its beginning. When they collide, the outgoing transition starts
   on the first bar after the incoming one ends (and is shortened if the track then ends too soon). */
function incomingEnd(previous, file) {
  if (!previous || previous.preview || previous.folderId !== file.folderId) return 0;
  const t = rawTransition(folderOf(previous), previous, file);
  return t.bIn + t.length * tempoPlan(t, previous, file).rateB;
}
function fitTransition(t, a, b, previous) {
  const start = incomingEnd(previous, a);
  if (!start || t.aOut >= start - 0.01) return t;
  const fitted = { ...t };
  const local = gridOf(a, undefined, start);
  fitted.aOut = local.bpm ? snapToGrid(start, local.firstBeat, local.beat, 4, 'ceil') : start;
  const duration = Number(mixer.info.get(a.id)?.duration || a.duration) || 0;
  const rateA = tempoPlan(fitted, a, b).rateA;
  if (duration && fitted.aOut + fitted.length * rateA > duration) {
    fitted.aOut = Math.max(start, Math.min(fitted.aOut, duration - 1));
    fitted.length = Math.max(1, (duration - fitted.aOut) / rateA);
  }
  fitted.fitted = true;
  return fitted;
}
// The track before `a` in the order it is played (or shown), when b follows a there.
function previousOf(a, b) {
  const lists = [state.folderData?.folder.id === a.folderId ? visibleFiles() : null, state.playQueue];
  for (const list of lists) {
    const index = list?.findIndex(item => item.id === a.id) ?? -1;
    if (index > 0 && (!b || list[index + 1]?.id === b.id)) return list[index - 1];
  }
  return null;
}
function nextOf(file) {
  const lists = [state.folderData?.folder.id === file.folderId ? visibleFiles() : null, state.playQueue];
  for (const list of lists) {
    const index = list?.findIndex(item => item.id === file.id) ?? -1;
    if (index >= 0 && list[index + 1]) return list[index + 1];
  }
  return null;
}
function resolveTransition(folder, a, b) {
  return fitTransition(rawTransition(folder, a, b), a, b, previousOf(a, b));
}
function transitionInQueue(queue, index) {
  const a = queue[index];
  const b = queue[index + 1];
  return fitTransition(rawTransition(folderOf(a), a, b), a, b, queue[index - 1]);
}
function transitionLabel(transition) {
  const preset = MIX_PRESET_LIST.find(item => item.id === (transition.preset === 'auto' ? transition.autoStyle : transition.preset));
  const name = transition.preset === 'auto' ? `자동 · ${preset?.label || 'Fade'}` : (preset?.label || '사용자 지정');
  const length = transition.bars && Math.abs(transition.bars - Math.round(transition.bars)) < 0.01 ? `${Math.round(transition.bars)}마디` : `${transition.length.toFixed(1)}초`;
  return `${name} · ${length}`;
}
function folderOf(file) {
  if (!file?.folderId) return null;
  const current = state.folderData?.folder;
  return state.cloud?.folders.find(folder => folder.id === file.folderId) || (current?.id === file.folderId ? current : null);
}
function streamUrlOf(file) { return file.streamUrl || `/api/files/${encodeURIComponent(file.id)}/stream`; }
const frac = value => value - Math.floor(value);
const wrapHalf = value => value - Math.round(value);

/* ---------- Engine ---------- */
const mixer = {
  ctx: null,
  chains: new Map(),
  info: new Map(),
  infoJobs: new Map(),
  run: null,
  plan: null,
  restore: null,
  timer: null,
  preview: null,
  lastReplan: 0,

  // Waveform (overall and 3 bands), tempo and beat grid of a library track (cached).
  loadInfo(file) {
    if (!file || file.preview) return Promise.resolve(null);
    // A light entry (beat grid only, from loadGrids) is replaced by the full waveform when asked for.
    if (this.info.has(file.id) && !this.info.get(file.id).lite) return Promise.resolve(this.info.get(file.id));
    if (!this.infoJobs.has(file.id)) {
      const decode = text => {
        const raw = atob(text || '');
        const bytes = new Uint8Array(raw.length);
        for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
        return bytes;
      };
      this.infoJobs.set(file.id, api(`/api/files/${encodeURIComponent(file.id)}/waveform`)
        .then(data => {
          const info = { ...data, peaks: decode(data.peaks), bands: (data.bands || []).map(decode), detail: data.detail ? decode(data.detail) : null, bpm: Number(data.bpm) || Number(file.bpm) || 0 };
          this.info.set(file.id, info);
          return info;
        })
        .catch(() => null)
        .finally(() => this.infoJobs.delete(file.id)));
    }
    return this.infoJobs.get(file.id);
  },

  // The Web Audio graph is only built when mix mode is first used, so normal playback stays a plain
  // audio element (which keeps playing reliably in the background on phones).
  ensureGraph() {
    if (this.ctx) return this.ctx;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return null;
    const ctx = new Context();
    const master = ctx.createGain();
    master.connect(ctx.destination);
    const reverbBuffer = ctx.createBuffer(2, Math.round(ctx.sampleRate * 2.8), ctx.sampleRate);
    for (let channel = 0; channel < 2; channel += 1) {
      const data = reverbBuffer.getChannelData(channel);
      for (let index = 0; index < data.length; index += 1) data[index] = (Math.random() * 2 - 1) * (1 - index / data.length) ** 2.5;
    }
    for (const deck of decks.slice(0, 2)) {
      const source = ctx.createMediaElementSource(deck);
      const low = Object.assign(ctx.createBiquadFilter(), { type: 'lowshelf' });
      low.frequency.value = 220;
      const mid = Object.assign(ctx.createBiquadFilter(), { type: 'peaking' });
      mid.frequency.value = 1100;
      mid.Q.value = 0.7;
      const high = Object.assign(ctx.createBiquadFilter(), { type: 'highshelf' });
      high.frequency.value = 3500;
      const filter = Object.assign(ctx.createBiquadFilter(), { type: 'lowpass' });
      filter.frequency.value = OPEN_LOW;
      filter.Q.value = 0.9;
      const fader = ctx.createGain();
      const echoSend = ctx.createGain();
      echoSend.gain.value = 0;
      const delay = ctx.createDelay(2.5);
      const feedback = ctx.createGain();
      feedback.gain.value = 0;
      const reverbSend = ctx.createGain();
      reverbSend.gain.value = 0;
      const reverb = ctx.createConvolver();
      reverb.buffer = reverbBuffer;
      // Mixer order: filter, EQ, volume (fader); the effect sends come after the fader.
      source.connect(filter).connect(low).connect(mid).connect(high).connect(fader).connect(master);
      // Effects are fed after the whole channel (EQ, filter, volume), like a DJ mixer's post-fader send;
      // their output does not pass the fader again, so echoes and reverb ring on after it closes.
      fader.connect(echoSend).connect(delay).connect(master);
      delay.connect(feedback).connect(delay);
      fader.connect(reverbSend).connect(reverb).connect(master);
      this.chains.set(deck, { low, mid, high, filter, fader, echoSend, delay, feedback, reverbSend });
    }
    this.ctx = ctx;
    return ctx;
  },
  // Called from user actions (play, next, ...): the graph is created and resumed while the browser
  // still allows audio to start, otherwise mixed playback could stay silent.
  async prepare() {
    if (!this.ctx && this.active() && !this.useRendered()) this.ensureGraph();
    if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
  },
  neutral(deck) {
    const chain = this.chains.get(deck);
    if (!chain) return;
    const when = this.ctx.currentTime;
    for (const param of [chain.fader.gain, chain.low.gain, chain.mid.gain, chain.high.gain, chain.filter.frequency, chain.echoSend.gain, chain.reverbSend.gain]) {
      param.cancelScheduledValues(0);
    }
    chain.fader.gain.setValueAtTime(1, when);
    chain.low.gain.setValueAtTime(0, when);
    chain.mid.gain.setValueAtTime(0, when);
    chain.high.gain.setValueAtTime(0, when);
    chain.filter.type = 'lowpass';
    chain.filter.frequency.setValueAtTime(OPEN_LOW, when);
    chain.echoSend.gain.setValueAtTime(0, when);
    chain.reverbSend.gain.setValueAtTime(0, when);
  },
  // Schedules every curve of the transition on the AudioContext clock from `start`. With fromP > 0 the
  // transition is joined part-way (after a seek into it): the curves continue from that point.
  schedule(deckA, deckB, t, start, beat, fromP = 0) {
    const length = Math.max(0.05, t.length * (1 - fromP));
    const steps = Math.max(64, Math.min(2048, Math.round(length * 60)));
    const sample = (lane, map = value => value) => {
      const points = lanePoints(t, lane);
      const values = new Float32Array(steps);
      for (let index = 0; index < steps; index += 1) values[index] = map(valueAt(points, fromP + (1 - fromP) * (index / (steps - 1))));
      return values;
    };
    const a = this.chains.get(deckA);
    const b = this.chains.get(deckB);
    // Reset now; the curves start a moment later, so the two never overlap on the timeline.
    this.neutral(deckA);
    this.neutral(deckB);
    const typeA = filterTypeOf(t.filterOut);
    const typeB = filterTypeOf(t.filterIn);
    const timing = effectTiming(t.effect, beat);
    a.delay.delayTime.setValueAtTime(timing.time, start);
    a.feedback.gain.setValueAtTime(timing.feedback, start);
    const apply = (param, values) => param.setValueCurveAtTime(values, start, length);
    apply(a.fader.gain, sample('volA'));
    apply(b.fader.gain, sample('volB'));
    for (const [band, chainKey] of [['low', 'low'], ['mid', 'mid'], ['high', 'high']]) {
      apply(a[chainKey].gain, sample(`${band}A`, levelToDb));
      apply(b[chainKey].gain, sample(`${band}B`, levelToDb));
    }
    if (typeA) {
      a.filter.type = typeA;
      apply(a.filter.frequency, sample('filterA', amount => filterFrequency(typeA, amount)));
    }
    if (typeB) {
      b.filter.type = typeB;
      apply(b.filter.frequency, sample('filterB', amount => filterFrequency(typeB, amount)));
    }
    if (t.effect !== 'none') {
      const reverb = /^reverb/.test(t.effect);
      const amount = effectAmountOf(t) * 2;
      apply(reverb ? a.reverbSend.gain : a.echoSend.gain, sample('fxA', value => value * (reverb ? 1.4 : 1) * amount));
    }
  },

  /* Playback of a mixset with mix mode on. `plan` is the upcoming pair for the track on air. */
  // Play range of a track: from where the previous track's transition brings it in to where its own
  // transition into the next track ends. Outside it, the track is never heard in the mix.
  rangeOf(index = state.playIndex) {
    const queue = state.playQueue;
    const file = queue[index];
    if (!file || file.preview || !folderOf(file)?.mix?.enabled) return null;
    const previous = queue[index - 1];
    const next = queue[index + 1];
    const duration = Number(this.info.get(file.id)?.duration || file.duration) || 0;
    let start = 0;
    let end = duration || Infinity;
    if (previous && previous.folderId === file.folderId && !previous.preview) start = transitionInQueue(queue, index - 1).bIn;
    if (next && next.folderId === file.folderId && !next.preview) {
      const t = transitionInQueue(queue, index);
      end = t.aOut + t.length * tempoPlan(t, file, next).rateA;
    }
    if (duration) end = Math.min(end, duration);
    return { start: Math.max(0, Math.min(start, (Number.isFinite(end) ? end : start + 1) - 1)), end };
  },
  /* A mix mixset always sounds like the continuous mix, wherever playback starts. The track on air
     (already loaded in `audio`) is entered at `time` (default: its entry point):
     - inside the transition from the previous track, that transition runs from that point, with the
       previous track on the other deck (so starting track 4 plays track 3's end mixing into it);
     - inside the transition into the next track, that one starts there (see tick);
     - elsewhere the track simply plays from there.
     Returns true when it started playback itself (a transition), false when the caller should play. */
  async enterAt(time = null) {
    if (this.rendered) return false;
    const queue = state.playQueue;
    const index = state.playIndex;
    const file = queue[index];
    if (!file || file.preview || !folderOf(file)?.mix?.enabled) return false;
    // Automatic transitions are placed with the neighbours' waveforms: they are loaded first (briefly).
    const neighbours = [queue[index - 1], file, queue[index + 1]].filter(item => item && !item.preview);
    await Promise.race([Promise.all(neighbours.map(item => this.loadInfo(item))), new Promise(resolve => setTimeout(resolve, 2500))]);
    if (state.playQueue[state.playIndex] !== file) return true;
    const range = this.rangeOf(index);
    const target = time == null ? (range?.start || 0) : Math.min(Math.max(time, range?.start || 0), Math.max(range?.start || 0, (range?.end ?? Infinity) - 0.25));
    const previous = queue[index - 1];
    if (previous && !previous.preview && previous.folderId === file.folderId) {
      const t = transitionInQueue(queue, index - 1);
      const tempo = tempoPlan(t, previous, file);
      const spanB = t.length * tempo.rateB;
      if (target < t.bIn + spanB - 0.1) {
        const fromP = Math.min(0.98, clamp01((target - t.bIn) / Math.max(0.05, spanB)));
        await this.startRun({ from: previous, to: file, transition: t, tempo, deckA: this.otherDeck(audio), deckB: audio, plan: { from: previous, to: file, index }, enterAt: fromP });
        return true;
      }
    }
    audio.currentTime = target;
    return false;
  },
  // Seeking in a mix mixset stays inside the track's range and joins the mix at that point.
  async seekTo(fraction) {
    const duration = audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    await this.seekToTime(duration * fraction);
  },
  async seekToTime(time) {
    const wasPaused = audio.paused && !this.run;
    this.cancel();
    const joined = await this.enterAt(time);
    if (!joined) {
      if (!wasPaused) await audio.play().catch(() => {});
      this.trackStarted();
    }
    updatePlayingState();
    updatePlayerTimeline();
  },
  active() {
    const file = state.playQueue[state.playIndex];
    return Boolean(file && !file.preview && folderOf(file)?.mix?.enabled);
  },
  // The playing mixset's current order (it may have been reordered or re-sorted while playing).
  liveQueue() {
    const file = state.playQueue[state.playIndex];
    if (!file) return null;
    if (state.folderData?.folder.id === file.folderId && !state.searchText.trim()) {
      const list = visibleFiles();
      const index = list.findIndex(item => item.id === file.id);
      if (index >= 0) return { list, index };
    }
    return { list: state.playQueue, index: state.playIndex };
  },
  followLiveOrder() {
    if (!this.active()) return;
    const live = this.liveQueue();
    if (!live) return;
    state.playQueue = [...live.list];
    state.playIndex = live.index;
  },
  trackStarted() {
    this.dropPlan();
    if (!this.active() || this.rendered) return this.stopTimer();
    this.followLiveOrder();
    const file = state.playQueue[state.playIndex];
    // The track plays at its mix tempo (unless a transition is still easing it back).
    if (!this.restore) setRate(audio, baseRateOf(file));
    const index = state.playIndex + 1;
    const next = state.playQueue[index];
    if (!next || next.preview || next.folderId !== file.folderId) return this.stopTimer();
    this.plan = { from: file, to: next, index, preloaded: false };
    void this.loadInfo(file);
    void this.loadInfo(next);
    this.ensureGraph();
    void this.prepare();
    this.startTimer();
  },
  dropPlan() {
    const plan = this.plan;
    this.plan = null;
    if (plan?.preloaded && !this.run) {
      const off = this.otherDeck(audio);
      off.pause();
      off.removeAttribute('src');
    }
    if (plan && !this.run && !this.restore) setRate(audio, baseRateOf(state.playQueue[state.playIndex]));
  },
  startTimer() {
    if (!this.timer) this.timer = setInterval(() => this.tick(), 40);
  },
  stopTimer() {
    if (this.timer && !this.run && !this.preview && !this.restore) {
      clearInterval(this.timer);
      this.timer = null;
    }
  },
  otherDeck(deck) { return decks.slice(0, 2).find(item => item !== deck); },
  tick() {
    this.restoreTick();
    if (this.run) return this.runTick();
    if (this.preview) return this.previewTick();
    const plan = this.plan;
    if (!plan) return this.stopTimer();
    if (audio.paused || state.playQueue[state.playIndex]?.id !== plan.from.id) return undefined;
    // The mixset may have changed while playing: about once a second the next track is checked again.
    if (performance.now() - this.lastReplan > 1000) {
      this.lastReplan = performance.now();
      const live = this.liveQueue();
      const next = live?.list[live.index + 1];
      if (live && next?.id !== plan.to.id) return this.trackStarted();
    }
    const t = resolveTransition(folderOf(plan.from), plan.from, plan.to);
    const tempo = tempoPlan(t, plan.from, plan.to);
    const now = audio.currentTime;
    this.prerollTick(audio, t, tempo, now);
    // Load B early, already positioned at its entry point, so it starts without delay.
    if (!plan.preloaded && now >= t.aOut - 20) {
      const deck = this.otherDeck(audio);
      deck.src = streamUrlOf(plan.to);
      deck.currentTime = t.bIn;
      plan.preloaded = true;
    }
    if (now >= t.aOut && now < t.aOut + Math.max(0.5, t.length * tempo.rateA) - 0.05 && (audio.duration - now) > 0.2) {
      void this.startRun({ from: plan.from, to: plan.to, transition: t, tempo, deckA: audio, deckB: this.otherDeck(audio), plan });
    }
    return undefined;
  },
  // Methods 2 and 3: over the beats before the transition, A's tempo moves toward the mix tempo.
  prerollTick(deck, t, tempo, now) {
    const base = tempo.baseA ?? 1;
    if (Math.abs(tempo.rateA - base) < 0.0005) return;
    const span = PREROLL_BEATS * tempo.gridA.beat;
    const progress = clamp01((now - (t.aOut - span)) / span);
    setRate(deck, base + (tempo.rateA - base) * progress, t.keylock !== false);
  },
  async startRun({ from, to, transition, tempo, deckA, deckB, plan = null, preview = false, enterAt = null }) {
    if (this.run) return;
    const ctx = this.ensureGraph();
    if (!ctx) return;
    const pending = { pending: true };
    this.run = pending;
    await this.prepare();
    // Cancelled (seek, another track, preview stopped) while starting.
    if (this.run !== pending) return;
    const entering = enterAt != null;
    if (entering) {
      // Entering B (the track chosen) inside the transition from A: A is loaded on the other deck at the
      // matching point, B is already loaded and on air.
      deckA.src = streamUrlOf(from);
      deckA.currentTime = transition.aOut + enterAt * transition.length * tempo.rateA;
    } else if (!preview && (!plan?.preloaded || !deckB.src.includes(encodeURIComponent(to.id)))) deckB.src = streamUrlOf(to);
    // Joined part-way when A is already inside the transition (a seek or a jump into it): B starts where
    // it would be by now, and the curves continue from that point.
    const late = entering ? 0 : Math.max(0, (deckA.currentTime - transition.aOut) / Math.max(0.01, tempo.rateA));
    const fromP = entering ? enterAt : Math.min(0.98, late / Math.max(0.05, transition.length));
    deckB.currentTime = transition.bIn + fromP * transition.length * tempo.rateB;
    deckB.volume = deckA.volume;
    deckB.muted = deckA.muted;
    const keylock = transition.keylock !== false;
    setRate(deckA, tempo.rateA, keylock);
    setRate(deckB, tempo.rateB, keylock);
    const curvesStart = ctx.currentTime + 0.03;
    const start = curvesStart - fromP * transition.length;
    const beat = tempo.gridA.beat;
    this.schedule(deckA, deckB, transition, curvesStart, beat, fromP);
    // Beat phase B should keep relative to A (zero when both points are on beats).
    const phaseOffset = tempo.mode === 'off' ? null
      : wrapHalf((transition.bIn - tempo.gridB.firstBeat) / tempo.beatB - (transition.aOut - tempo.gridA.firstBeat) / tempo.gridA.beat);
    // When entering, B is the track chosen and already on air: no swap halfway.
    this.run = { from, to, transition, tempo, deckA, deckB, start, beat, plan, preview, swapped: entering, loopStart: transition.aOut, pausedAt: null, phaseOffset };
    this.restore = null;
    if (entering) {
      deckA.volume = deckB.volume;
      deckA.muted = deckB.muted;
      await Promise.all([deckA.play().catch(() => {}), deckB.play().catch(() => {})]);
      updatePlayingState();
    } else deckB.play().catch(() => {});
    this.startTimer();
  },
  progress() {
    const run = this.run;
    if (!run || run.pending || !this.ctx) return 0;
    const now = run.pausedAt ?? this.ctx.currentTime;
    return clamp01((now - run.start) / Math.max(0.05, run.transition.length));
  },
  loopTick(run) {
    if (!run.transition.loop) return;
    const loopLength = run.transition.loop * run.beat;
    if (run.deckA.currentTime >= run.loopStart + loopLength) run.deckA.currentTime = run.loopStart;
  },
  // Keeps B's beats on A's beats: B's speed is nudged (at most ±4 %) toward the right phase.
  phaseLockTick(run) {
    if (run.phaseOffset == null || run.transition.loop || run.deckA.paused || run.deckA.ended) return;
    const { tempo, deckA, deckB } = run;
    const phaseA = (deckA.currentTime - tempo.gridA.firstBeat) / tempo.gridA.beat;
    const phaseB = (deckB.currentTime - tempo.gridB.firstBeat) / tempo.beatB;
    const raw = wrapHalf(phaseB - phaseA - run.phaseOffset);
    // The reported play positions jitter a little, so the error is smoothed; and the speed is only
    // changed every 200 ms, since every change of playback rate disturbs the audio slightly.
    run.lockError = run.lockError == null ? raw : run.lockError + 0.25 * wrapHalf(raw - run.lockError);
    const now = performance.now();
    if (run.lockAt && now - run.lockAt < 200) return;
    const dt = run.lockAt ? Math.min(0.5, (now - run.lockAt) / 1000) : 0;
    run.lockAt = now;
    const error = run.lockError;
    // Proportional plus integral: the integral removes a steady lag (for example from start-up delay).
    run.lockIntegral = Math.max(-0.5, Math.min(0.5, (run.lockIntegral || 0) + error * dt));
    const correction = Math.max(-0.05, Math.min(0.05, -(error * 0.3 + run.lockIntegral * 0.2)));
    setRate(deckB, tempo.rateB * (1 + correction), run.transition.keylock !== false);
  },
  runTick() {
    const run = this.run;
    if (run.pending || run.pausedAt != null) return;
    this.loopTick(run);
    this.phaseLockTick(run);
    const p = this.progress();
    // Halfway through, B becomes the track on air (title, cover, timeline, controls).
    if (!run.preview && !run.swapped && p >= 0.5) this.swap(run);
    if (p >= 1 || (run.deckA.ended && p > 0)) this.finishRun();
    if (run.preview) drawEditor();
  },
  swap(run) {
    run.swapped = true;
    audio = run.deckB;
    state.playIndex = run.plan.index;
    state.playingFileId = run.to.id;
    updatePlayerTrack(run.to);
    updatePlayingState();
    updatePlayerTimeline();
  },
  finishRun() {
    const run = this.run;
    if (!run || run.pending) return;
    this.run = null;
    run.deckA.pause();
    setRate(run.deckA, 1);
    this.neutral(run.deckA);
    this.neutral(run.deckB);
    // Methods 1 and 3: B eases back to its own tempo (its mix tempo when one is set).
    const baseB = run.tempo.baseB ?? 1;
    if (Math.abs(run.tempo.rateB - baseB) > 0.0005) {
      this.restore = { deck: run.deckB, from: run.tempo.rateB, to: baseB, startAt: run.deckB.currentTime, span: RESTORE_BEATS * run.tempo.gridB.beat * run.tempo.rateB, keylock: run.transition.keylock !== false };
    } else setRate(run.deckB, baseB);
    if (run.preview) {
      run.deckA.pause();
      if (this.preview) this.preview.phase = 'post';
      return;
    }
    if (!run.swapped) this.swap(run);
    updatePlayingState();
    updatePlayerTimeline();
    this.trackStarted();
  },
  restoreTick() {
    const restore = this.restore;
    if (!restore) return;
    if (restore.deck.paused && !this.preview) return;
    const progress = clamp01((restore.deck.currentTime - restore.startAt) / Math.max(0.1, restore.span));
    const to = restore.to ?? 1;
    setRate(restore.deck, restore.from + (to - restore.from) * progress, restore.keylock);
    if (progress >= 1) this.restore = null;
  },
  isRunning() { return Boolean(this.run && !this.run.pending && !this.run.preview); },
  // Pausing during a transition freezes both tracks and the transition clock together.
  async toggle() {
    const run = this.run;
    if (!run || run.pending) return;
    if (run.pausedAt == null) {
      run.pausedAt = this.ctx.currentTime;
      run.deckA.pause();
      run.deckB.pause();
      await this.ctx.suspend().catch(() => {});
    } else {
      await this.ctx.resume().catch(() => {});
      run.pausedAt = null;
      await Promise.all([run.deckA.play().catch(() => {}), run.deckB.play().catch(() => {})]);
    }
    updatePlayingState();
  },
  finishNow() {
    if (this.run && !this.run.preview) this.finishRun();
  },
  // Seeking, choosing another track or closing the player abandons the transition: the track on air
  // keeps playing at its own tempo and the other deck stops.
  cancel() {
    const run = this.run;
    this.rendered = null;
    // Leaving a rendered stream: the player goes back to the regular deck.
    if (audio === decks[2]) {
      audio.pause();
      audio.removeAttribute('src');
      audio = decks[0];
    }
    if (this.preview) this.stopPreview();
    this.run = null;
    if (run && !run.pending) {
      const off = this.otherDeck(audio);
      off.pause();
      this.neutral(run.deckA);
      this.neutral(run.deckB);
      if (this.ctx?.state === 'suspended') void this.ctx.resume();
    }
    this.restore = null;
    for (const deck of decks) setRate(deck, 1);
    this.dropPlan();
    this.stopTimer();
  },

  /* ---------- Mixset list ---------- */
  chipHtml(folder, a, b) {
    const stored = storedTransition(folder, a.id, b.id);
    const t = resolveTransition(folder, a, b);
    const tempo = tempoPlan(t, a, b);
    const sync = tempo.mode === 'off' ? '' : ` · ${tempo.bpmA.toFixed(0)}→${(tempo.bpmB * tempo.multiple).toFixed(0)} 싱크`;
    return `
      <div class="mix-chip-row">
        <button class="mix-chip${stored ? ' custom' : ''}" data-action="edit-transition" data-from="${escapeHtml(a.id)}" data-to="${escapeHtml(b.id)}" title="전환 편집">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v11.2l-2.6-2.6L3 14l5 5 5-5-1.4-1.4L9 15.2V4zm9 1-5 5 1.4 1.4L15 8.8V20h2V8.8l2.6 2.6L21 10z"/></svg>
          <span>${escapeHtml(transitionLabel({ ...t, bars: barsFor(t, a, b) }) + sync)}</span>
        </button>
      </div>`;
  },
  async setEnabled(enabled) {
    const folder = state.folderData?.folder;
    if (!folder) return;
    try {
      // Mix mode: every track's grid and phrases are analysed → transitions are placed on the phrases →
      // hot cues are placed from the transitions (dj.syncMixCues). Everything can then be changed by hand.
      const result = await api(`/api/folders/${encodeURIComponent(folder.id)}/mix`, { method: 'PATCH', body: { enabled, phrases: true } });
      applyMix(folder.id, result.mix);
      if (enabled) {
        folder.hotcue = { ...(folder.hotcue || {}), enabled: true, preset: 'mix' };
        for (const file of state.folderData.files) this.info.delete(file.id);
        toast(result.analyzing
          ? `믹스 모드 켜짐 · ${result.analyzing}곡의 그리드·프레이즈를 분석한 뒤 프레이즈에 맞춰 자동으로 믹스하고 핫 큐를 지정합니다.`
          : '믹스 모드 켜짐 · 프레이즈에 맞춰 자동으로 믹스하고 핫 큐를 지정했습니다. 전환·핫 큐·그리드는 직접 고칠 수 있습니다.');
      } else toast('믹스 모드 꺼짐 · 저장한 전환은 남아 있습니다.');
      await refreshAll();
      // Whatever is playing from this mixset picks up the change at once.
      if (state.playQueue[state.playIndex]?.folderId === folder.id && !this.isRunning()) {
        if (enabled) this.trackStarted();
        else this.cancel();
      }
      updatePlayingState();
    } catch (error) {
      toast(error.message, 'error');
      $('#mixToggle').checked = !enabled;
    }
  },

  /* ---------- Transition editor ---------- */
  editor: null,
  async openEditor(fromId, toId) {
    const folder = state.folderData?.folder;
    const files = state.folderData?.files || [];
    const a = files.find(file => file.id === fromId);
    const b = files.find(file => file.id === toId);
    if (!folder || !a || !b) return;
    const stored = storedTransition(folder, a.id, b.id);
    this.editor = { folder, a, b, stored: Boolean(stored), transition: null, view: null, drag: null, tab: 'volume', band: 'low', fxPart: 'filter' };
    $('#mixError').textContent = '';
    $('#mixLoading').hidden = false;
    renderEditorHead();
    if (dj.editor) dj.closeTrackEditor();
    dockEditor($('#mixModal'));
    const [infoA, infoB] = await Promise.all([this.loadInfo(a), this.loadInfo(b)]);
    if (this.editor?.a !== a) return;
    $('#mixLoading').hidden = true;
    if (!infoA || !infoB) $('#mixError').textContent = '파형을 불러오지 못했습니다. 위치는 숫자로 표시됩니다.';
    this.editor.infoA = infoA;
    this.editor.infoB = infoB;
    const resolved = resolveTransition(folder, a, b);
    this.editor.transition = { ...resolved, curves: resolved.curves ? JSON.parse(JSON.stringify(resolved.curves)) : null, preset: stored ? stored.preset : 'auto' };
    // Undo history (snapshots of the transition) and autosave: every finished edit is a step and is
    // saved a moment later; closing the editor or the page saves what is left.
    this.editor.history = [JSON.stringify(this.editor.transition)];
    this.editor.future = [];
    this.editor.saved = JSON.stringify(transitionBody(this.editor.transition));
    clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => this.watchEditor(), 300);
    renderEditorHead();
    resetView();
    renderEditorPanel();
    drawEditor();
    syncHistoryButtons();
    setSaveState('');
    $('#mixCanvas').focus();
  },
  closeEditor() {
    const editor = this.editor;
    this.stopPreview();
    clearInterval(this.watchTimer);
    if (editor?.transition) {
      this.watchEditor(true);
      void this.saveEditor(editor);
    }
    this.editor = null;
    undockEditor($('#mixModal'));
  },
  // A finished edit (nothing being dragged) that changed the transition becomes an undo step.
  watchEditor(force = false) {
    const editor = this.editor;
    if (!editor?.transition || (editor.drag && !force)) return;
    const now = JSON.stringify(editor.transition);
    if (now === editor.history.at(-1)) return;
    editor.history.push(now);
    if (editor.history.length > 200) editor.history.shift();
    editor.future = [];
    syncHistoryButtons();
    this.scheduleSave();
  },
  scheduleSave() {
    clearTimeout(this.saveTimer);
    setSaveState('저장 대기…');
    this.saveTimer = setTimeout(() => void this.saveEditor(this.editor), 700);
  },
  // Saves the editor's transition (an untouched automatic one is saved as "automatic").
  async saveEditor(editor, { keepalive = false } = {}) {
    clearTimeout(this.saveTimer);
    if (!editor?.transition) return;
    const transition = transitionBody(editor.transition);
    const key = JSON.stringify(transition);
    if (key === editor.saved) return setSaveState(this.editor === editor ? '저장됨' : '');
    editor.saved = key;
    if (this.editor === editor) setSaveState('저장 중…');
    const url = `/api/folders/${encodeURIComponent(editor.folder.id)}/mix/transition`;
    const body = { from: editor.a.id, to: editor.b.id, transition };
    if (keepalive) {
      void fetch(url, { method: 'PUT', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
      return undefined;
    }
    try {
      const result = await api(url, { method: 'PUT', body });
      applyMix(editor.folder.id, result.mix);
      renderTracks();
      if (this.editor === editor) setSaveState('저장됨');
    } catch (error) {
      editor.saved = null;
      if (this.editor === editor) {
        setSaveState('');
        $('#mixError').textContent = error.message;
      } else toast(error.message, 'error');
    }
    return undefined;
  },
  undoEditor(direction) {
    const editor = this.editor;
    if (!editor?.transition) return;
    this.watchEditor(true);
    if (direction < 0 && editor.history.length > 1) editor.future.push(editor.history.pop());
    else if (direction > 0 && editor.future.length) editor.history.push(editor.future.pop());
    else return;
    editor.transition = JSON.parse(editor.history.at(-1));
    renderEditorPanel();
    syncEditorReadout();
    drawEditor();
    syncHistoryButtons();
    this.scheduleSave();
    if (this.preview) void this.startPreview();
  },

  /* Preview in the editor: A from a few seconds before the transition (longer when A's tempo is eased
     in first), the transition, then B for a few seconds; repeated while "반복" is on. It uses the same
     decks and engine as playback. */
  /* Editor preview, rendered by the server exactly like playback (mix-render.js): tempo, phase, curves
     and effects are computed, not chased while playing, so the beats line up from the first one. It
     plays from a few seconds before the transition to a few seconds after it, and loops. An edit while
     it plays renders again and continues at the same point. */
  async startPreview(at = null) {
    const editor = this.editor;
    if (!editor?.transition) return;
    const resumeAt = at ?? (this.preview ? this.previewTime() : null);
    clearTimeout(this.previewTimer);
    if (this.preview) {
      // Edits come in bursts (dragging): render once they settle.
      this.previewTimer = setTimeout(() => void this.renderPreview(resumeAt), 350);
      return;
    }
    await this.renderPreview(resumeAt);
  },
  async renderPreview(resumeAt = null) {
    const editor = this.editor;
    if (!editor?.transition) return;
    if (this.isRunning() || this.rendered) this.cancel();
    for (const deck of decks) deck.pause();
    const t = JSON.parse(JSON.stringify(editor.transition));
    const tempo = tempoPlan(t, editor.a, editor.b);
    // From a few seconds before the transition, or from further back when a point before that was chosen.
    const lead = Math.min(t.aOut / Math.max(0.25, tempo.rateA), Math.max(4, -(resumeAt ?? 0), (Math.abs(tempo.rateA - tempo.baseA) > 0.0005 ? PREROLL_BEATS * tempo.gridA.beat : 0) + 2));
    const token = {};
    this.previewToken = token;
    const preview = this.preview || {};
    Object.assign(preview, { transition: t, tempo, lead, loading: true });
    this.preview = preview;
    $('#mixPreview').textContent = '정지';
    $('#mixPreview').classList.add('playing');
    let session;
    try {
      const plan = { tracks: [editor.a.id, editor.b.id], rates: [baseRateOf(editor.a), baseRateOf(editor.b)], transitions: [planTransition(t, editor.a, editor.b)] };
      const result = await api('/api/mix/session', { method: 'POST', body: { folderId: editor.folder.id, ...plan } });
      session = result;
    } catch (error) {
      if (this.previewToken === token) this.stopPreview();
      toast(error.message || '미리듣기를 준비하지 못했습니다.', 'error');
      return;
    }
    if (this.previewToken !== token || !this.preview) return;
    const mixStart = session.timeline.tracks[1].lifeStart;
    const from = Math.max(0, mixStart + Math.max(-lead, Math.min(t.length + 3, resumeAt ?? -lead)));
    Object.assign(preview, { loading: false, mixStart, base: from, end: mixStart + t.length + 4, startAt: mixStart - lead });
    const deck = decks[2];
    audio = deck;
    deck.volume = decks[0].volume;
    deck.muted = decks[0].muted;
    setRate(deck, 1);
    deck.src = `/api/mix/stream/${encodeURIComponent(session.id)}?at=${from.toFixed(3)}`;
    await deck.play().catch(() => {});
    this.startTimer();
  },
  previewTick() {
    const preview = this.preview;
    if (preview.loading) return;
    const time = preview.base + (decks[2].currentTime || 0);
    if (time >= preview.end || decks[2].ended) {
      if ($('#mixLoopPreview').checked && this.editor) {
        this.preview = null;
        void this.renderPreview(-preview.lead);
        return;
      }
      this.stopPreview();
      return;
    }
    drawEditor();
  },
  stopPreview() {
    const preview = this.preview;
    clearTimeout(this.previewTimer);
    this.previewToken = null;
    if (!preview) return;
    this.preview = null;
    const deck = decks[2];
    deck.pause();
    deck.removeAttribute('src');
    // The player shows nothing playing; the track that was on air can be started again normally.
    audio = decks[0];
    state.playingFileId = null;
    updatePlayingState();
    if ($('#mixPreview')) {
      $('#mixPreview').textContent = '미리듣기';
      $('#mixPreview').classList.remove('playing');
    }
    this.stopTimer();
    drawEditor();
  },
  // Playhead position in the editor's time (seconds from the transition start, at mix speed).
  previewTime() {
    const preview = this.preview;
    if (!preview || preview.loading || preview.mixStart == null) return null;
    return preview.base + (decks[2].currentTime || 0) - preview.mixStart;
  }

};

/* ---------- Server-rendered mix (phones) ----------
   With the screen off, phones suspend the browser's own mixing (iOS stops Web Audio, timers are
   throttled), but keep playing an ordinary audio stream. So on phones (or when chosen in settings) a mix
   mixset is played as one stream rendered by the server (mix-render.js): the transitions are resolved
   here, exactly as for browser mixing, and sent as a plan. Title, cover, seek bar and next/previous
   follow the mix timeline; everything keeps playing with the screen off and works from the lock screen. */
// One transition as the server renderer takes it: numbers and curves only.
const PLAN_LANES = ['volA', 'volB', 'lowA', 'midA', 'highA', 'lowB', 'midB', 'highB', 'filterA', 'filterB', 'fxA'];
function planTransition(t, a, b) {
  const tempo = tempoPlan(t, a, b);
  const timing = effectTiming(t.effect, tempo.gridA.beat);
  return {
    aOut: t.aOut, bIn: t.bIn, length: t.length, rateA: tempo.rateA, rateB: tempo.rateB,
    prerollA: Math.abs(tempo.rateA - tempo.baseA) > 0.0005 ? PREROLL_BEATS * tempo.gridA.beat : 0,
    restoreB: Math.abs(tempo.rateB - tempo.baseB) > 0.0005 ? RESTORE_BEATS * tempo.gridB.beat * tempo.rateB : 0,
    filterA: filterTypeOf(t.filterOut), filterB: filterTypeOf(t.filterIn),
    effect: t.effect === 'none' ? 'none' : /^reverb/.test(t.effect) ? 'reverb' : 'echo',
    effectTime: timing.time, effectFeedback: timing.feedback,
    bpmA: tempo.gridA.bpm, bpmB: tempo.gridB.bpm, sync: tempo.mode === 'off' && t.sync === 'off' ? 'off' : 'auto',
    loopSeconds: t.loop > 0 && tempo.gridA.bpm ? t.loop * tempo.gridA.beat : 0,
    effectAmount: effectAmountOf(t),
    curves: Object.fromEntries(PLAN_LANES.map(lane => [lane, lanePoints(t, lane)]))
  };
}
function renderSetting() {
  try { return localStorage.getItem('mixet-mix-render') || 'auto'; } catch { return 'auto'; }
}
function isPhone() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
Object.assign(mixer, {
  rendered: null,
  sessions: new Map(),
  useRendered(file = state.playQueue[state.playIndex]) {
    if (!file || file.preview || !folderOf(file)?.mix?.enabled) return false;
    // Automatic: the server renders the mix on every device. Its beatmatching is sample-exact (tempo
    // and phase are computed, not chased while playing), so transitions sound tight everywhere.
    return renderSetting() !== 'browser';
  },
  // Beat grids of the whole mixset in one light request (no waveforms), for automatic transitions.
  async loadGrids(folderId) {
    const data = await api(`/api/folders/${encodeURIComponent(folderId)}/mix/grids`);
    for (const [id, grid] of Object.entries(data.grids || {})) {
      if (!this.info.has(id)) this.info.set(id, { ...grid, lite: true });
    }
  },
  // The plan of the whole mixset in its current order: every transition resolved to numbers and curves.
  buildPlan(queue) {
    const transitions = [];
    for (let index = 0; index < queue.length - 1; index += 1) {
      const a = queue[index];
      const b = queue[index + 1];
      transitions.push(planTransition(transitionInQueue(queue, index), a, b));
    }
    return { tracks: queue.map(file => file.id), rates: queue.map(file => baseRateOf(file)), transitions };
  },
  // A render session for this exact plan (reused while nothing changed).
  async session(folder, queue) {
    await this.loadGrids(folder.id);
    const plan = this.buildPlan(queue);
    const key = JSON.stringify(plan);
    const cached = this.sessions.get(folder.id);
    if (cached?.key === key) return cached;
    const result = await api('/api/mix/session', { method: 'POST', body: { folderId: folder.id, ...plan } });
    const session = { key, id: result.id, timeline: result.timeline };
    this.sessions.set(folder.id, session);
    return session;
  },
  // Plays the mixset as a rendered stream from track `index` (at its entry point, or `offset` seconds
  // into its part of the mix).
  async playRendered(index, offset = 0) {
    const file = state.playQueue[index];
    const folder = folderOf(file);
    if (!file || !folder) return;
    this.followLiveOrder();
    const queue = [...state.playQueue];
    const position = queue.findIndex(item => item.id === file.id);
    state.playIndex = position;
    let session;
    try {
      session = await this.session(folder, queue);
    } catch (error) {
      toast(error.message || '믹스를 준비하지 못했습니다.', 'error');
      return;
    }
    if (state.playQueue[state.playIndex]?.id !== file.id) return;
    const track = session.timeline.tracks[position];
    this.rendered = { session, queue, index: position, base: 0, lastRecover: 0 };
    await this.renderedStart(track.lifeStart + Math.max(0, offset));
  },
  async renderedStart(time) {
    const rendered = this.rendered;
    if (!rendered) return;
    const total = rendered.session.timeline.total;
    const at = Math.max(0, Math.min(total - 0.5, time));
    for (const deck of decks.slice(0, 2)) { deck.pause(); deck.removeAttribute('src'); }
    audio = decks[2];
    audio.volume = decks[0].volume;
    audio.muted = decks[0].muted;
    setRate(audio, 1);
    rendered.base = at;
    audio.src = `/api/mix/stream/${encodeURIComponent(rendered.session.id)}?at=${at.toFixed(3)}`;
    this.renderedTick();
    try { await audio.play(); } catch (error) {
      if (error?.name === 'NotAllowedError') toast('브라우저가 자동 재생을 막았습니다. 재생 버튼을 눌러 주세요.', 'error');
    }
    updatePlayingState();
  },
  renderedTime() {
    const rendered = this.rendered;
    return rendered ? rendered.base + (Number.isFinite(audio.currentTime) ? audio.currentTime : 0) : 0;
  },
  // Keeps title, cover and lock screen on the track that is on air at this point of the mix.
  renderedTick() {
    const rendered = this.rendered;
    if (!rendered) return;
    const time = this.renderedTime();
    const tracks = rendered.session.timeline.tracks;
    // A track is the current one from the start of its incoming transition (where choosing it starts
    // playback) until the next track's transition begins.
    let index = 0;
    for (let candidate = 0; candidate < tracks.length; candidate += 1) if (tracks[candidate].lifeStart <= time + 0.05) index = candidate;
    if (index !== rendered.index || state.playingFileId !== rendered.queue[index].id) {
      rendered.index = index;
      state.playQueue = rendered.queue;
      state.playIndex = index;
      state.playingFileId = rendered.queue[index].id;
      updatePlayerTrack(rendered.queue[index]);
      updatePlayingState();
    }
  },
  // The seek bar covers the on-air track's whole part of the mix (its entry to the end of its exit).
  renderedClock() {
    const rendered = this.rendered;
    const tracks = rendered.session.timeline.tracks;
    const track = tracks[rendered.index];
    const time = this.renderedTime();
    // From the track's start to where the next track takes over (the end of the mix for the last one).
    const end = tracks[rendered.index + 1]?.lifeStart ?? track.lifeEnd;
    return { current: Math.max(0, time - track.lifeStart), duration: Math.max(0.1, end - track.lifeStart) };
  },
  renderedSeek(fraction) {
    const rendered = this.rendered;
    const tracks = rendered.session.timeline.tracks;
    const track = tracks[rendered.index];
    const end = tracks[rendered.index + 1]?.lifeStart ?? track.lifeEnd;
    void this.renderedStart(track.lifeStart + clamp01(fraction) * (end - track.lifeStart));
  },
  renderedJump(direction) {
    const rendered = this.rendered;
    const tracks = rendered.session.timeline.tracks;
    const time = this.renderedTime();
    let index = rendered.index + direction;
    // "Previous" first goes back to the start of the current track (after its first few seconds).
    if (direction < 0 && time - tracks[rendered.index].lifeStart > 3) index = rendered.index;
    if (index < 0) index = 0;
    if (index >= tracks.length) return false;
    void this.renderedStart(tracks[index].lifeStart);
    return true;
  },
  // A transition was edited while the rendered mix plays: render again and continue at the same point
  // of the on-air track.
  renderedRefresh(folderId) {
    const rendered = this.rendered;
    if (!rendered || folderOf(rendered.queue[0])?.id !== folderId) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(async () => {
      if (this.rendered !== rendered || audio !== decks[2]) return;
      const track = rendered.session.timeline.tracks[rendered.index];
      const offset = this.renderedTime() - track.lifeStart;
      const paused = audio.paused;
      try {
        rendered.session = await this.session(folderOf(rendered.queue[0]), rendered.queue);
      } catch { return; }
      if (this.rendered !== rendered || paused) return;
      await this.renderedStart(rendered.session.timeline.tracks[rendered.index].lifeStart + offset);
    }, 1200);
  },
  // A dropped connection (for example after a long pause) continues from where it stopped.
  renderedRecover() {
    const rendered = this.rendered;
    if (!rendered || Date.now() - rendered.lastRecover < 5000) return false;
    rendered.lastRecover = Date.now();
    void this.renderedStart(this.renderedTime());
    return true;
  }
});

// The mix of a mixset is kept in several copies (open mixset, mixset list, the editor's): all are updated.
function applyMix(folderId, mix) {
  for (const folder of [state.folderData?.folder, ...(state.cloud?.folders || []), mixer.editor?.folder]) {
    if (folder?.id === folderId) folder.mix = mix;
  }
  mixer.renderedRefresh(folderId);
}

/* ---------- Editor ---------- */
const EDITOR_TABS = [
  { id: 'volume', label: '볼륨', color: '--mix-volume' },
  { id: 'eq', label: 'EQ', color: '--mix-eq' },
  { id: 'effect', label: '이펙트', color: '--mix-fx' },
  { id: 'sync', label: '비트매칭', color: '--mix-sync' }
];
const BAND_LABELS = [['low', '저음'], ['mid', '중음'], ['high', '고음']];
// Which curves the current tab shows and edits, per lane: [laneA, laneB] (null = none).
function editorLanes() {
  const editor = mixer.editor;
  const t = editor.transition;
  if (editor.tab === 'volume') return ['volA', 'volB'];
  if (editor.tab === 'eq') return [`${editor.band}A`, `${editor.band}B`];
  if (editor.tab === 'effect') {
    if (editor.fxPart === 'fx') return [t.effect !== 'none' ? 'fxA' : null, null];
    return [t.filterOut !== 'none' ? 'filterA' : null, t.filterIn !== 'none' ? 'filterB' : null];
  }
  return [null, null];
}
function editorTabColor() { return cssVar(EDITOR_TABS.find(tab => tab.id === mixer.editor.tab)?.color || '--mix-volume', '#4f8cff'); }
function tabLanes(tab) {
  if (tab === 'volume') return ['volA', 'volB'];
  if (tab === 'eq') return ['lowA', 'midA', 'highA', 'lowB', 'midB', 'highB'];
  if (tab === 'effect') return ['filterA', 'filterB', 'fxA'];
  return [];
}
function editorTempo() {
  const editor = mixer.editor;
  return tempoPlan(editor.transition, editor.a, editor.b);
}
function fmtTime(seconds) {
  const value = Math.max(0, seconds);
  return `${Math.floor(value / 60)}:${(value % 60).toFixed(1).padStart(4, '0')}`;
}
function trackCardHtml(file, caption, lane) {
  const grid = gridOf(file);
  const on = (mixer.editor?.deck || 'a') === lane;
  return `
    <button type="button" class="mix-track lane-${lane}${on ? ' selected' : ''}" data-mix-deck="${lane}" aria-pressed="${on}" title="${lane.toUpperCase()} 선택 (키 ${lane.toUpperCase()}): 화살표·숫자 키가 이 곡에 적용됩니다">
      ${coverThumb(file.coverUrl ? [file.coverUrl] : [])}
      <div class="t-text">
        <div class="mix-caption">${escapeHtml(caption)}</div>
        <div class="t-title" title="${escapeHtml(file.title)}">${escapeHtml(file.title)}</div>
        <div class="t-artist">${escapeHtml([file.artist, grid.bpm ? `${grid.bpm.toFixed(2)} BPM` : '', file.camelot].filter(Boolean).join(' · '))}</div>
      </div>
    </button>`;
}
// Keyboard in the transition editor (like the track editor's): the selected deck's point moves.
const MIX_SHORTCUTS = [
  ['Space', '미리듣기 재생 / 정지'], ['A / B', '곡 A / 곡 B 선택 (곡 카드나 파형을 눌러도 됨)'],
  ['← / →', '선택한 곡의 믹스 지점 1박 이동 (Shift: 1마디, Ctrl: 8마디)'], ['1 ~ 8', '선택한 곡의 믹스 지점을 핫 큐 A~H로'],
  ['+ / − / 0', '확대 / 축소 / 전환 맞춤'], ['Ctrl + Z / Ctrl + Shift + Z', '실행 취소 / 다시 실행'], ['Esc', '닫기']
];
function selectDeck(lane) {
  if (!mixer.editor) return;
  mixer.editor.deck = lane;
  renderEditorHead();
}
function mixKey(event) {
  const editor = mixer.editor;
  const t = editor.transition;
  const key = event.key;
  const lane = editor.deck || 'a';
  const file = lane === 'a' ? editor.a : editor.b;
  const field = lane === 'a' ? 'aOut' : 'bIn';
  if (key === ' ') {
    if (mixer.preview) mixer.stopPreview();
    else void mixer.startPreview();
    return true;
  }
  if (key === 'a' || key === 'A' || key === 'b' || key === 'B') {
    selectDeck(key.toLowerCase());
    return true;
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const grid = gridOf(file);
    const beats = event.ctrlKey || event.metaKey ? 32 : event.shiftKey ? 4 : 1;
    const step = beats * (grid.beat || 0.5) * (key === 'ArrowLeft' ? -1 : 1);
    editTransition({ [field]: Math.min(trackDuration(lane) - 0.05, Math.max(0, t[field] + step)) });
    return true;
  }
  const slotKey = /^Digit([1-8])$/.exec(event.code);
  if (slotKey) {
    const cue = (liveFile(file).cues || []).find(item => item.slot === Number(slotKey[1]) - 1);
    if (cue) editTransition({ [field]: cue.time });
    else toast(`${lane.toUpperCase()} 곡에 핫 큐 ${'ABCDEFGH'[Number(slotKey[1]) - 1]}가 없습니다.`);
    return true;
  }
  if (key === '+' || key === '=') return zoom(0.7), drawEditor(), true;
  if (key === '-' || key === '_') return zoom(1.4), drawEditor(), true;
  if (key === '0') return resetView(), drawEditor(), true;
  return false;
}
function renderEditorHead() {
  const editor = mixer.editor;
  $('#mixPair').innerHTML = `${trackCardHtml(editor.a, 'A · 나가는 곡', 'a')}
    <svg class="mix-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11h12.2l-4.6-4.6L13 5l7 7-7 7-1.4-1.4 4.6-4.6H4z"/></svg>
    ${trackCardHtml(editor.b, 'B · 들어오는 곡', 'b')}`;
}
// Small picture of a style: A's curve (solid) and B's curve (dashed) in the tab colour.
function shapeIcon(pointsA, pointsB) {
  const path = points => points.map(([p, v], index) => `${index ? 'L' : 'M'}${(2 + p * 44).toFixed(1)} ${(24 - v * 20).toFixed(1)}`).join(' ');
  return `<svg class="mix-shape" viewBox="0 0 48 28" aria-hidden="true">
    ${pointsA ? `<path d="${path(pointsA)}" class="shape-a"/>` : ''}${pointsB ? `<path d="${path(pointsB)}" class="shape-b"/>` : ''}</svg>`;
}
function styleChips(field, options, shape) {
  const t = mixer.editor.transition;
  return `<div class="mix-chips" role="radiogroup">${options.map(([value, label]) => `
    <button type="button" class="mix-style${String(t[field]) === value ? ' on' : ''}" role="radio" aria-checked="${String(t[field]) === value}" data-style-field="${field}" data-style-value="${value}">
      ${shape ? shape(value) : ''}<span>${escapeHtml(label)}</span></button>`).join('')}</div>`;
}
function syncWaveButtons() {
  for (const button of $$('[data-mix="wave-split"], [data-mix="wave-overlay"]')) button.classList.toggle('on', button.dataset.mix === `wave-${waveformMode()}`);
}
function renderEditorPanel() {
  syncWaveButtons();
  const editor = mixer.editor;
  if (!editor?.transition) return;
  const t = editor.transition;
  $('#mixPresets').innerHTML = MIX_PRESET_LIST.map(item =>
    `<button type="button" class="mix-preset${t.preset === item.id ? ' on' : ''}" role="radio" aria-checked="${t.preset === item.id}" data-mix-preset="${item.id}">${escapeHtml(item.label)}</button>`).join('');
  $('#mixTabs').innerHTML = EDITOR_TABS.map(tab =>
    `<button type="button" class="mix-tab${editor.tab === tab.id ? ' on' : ''}" role="tab" aria-selected="${editor.tab === tab.id}" data-mix-tab="${tab.id}">${escapeHtml(tab.label)}</button>`).join('');
  // Colours are set through the DOM (the page's security policy blocks inline style attributes).
  for (const button of $$('[data-mix-tab]')) button.style.setProperty('--tab', `var(${EDITOR_TABS.find(tab => tab.id === button.dataset.mixTab).color})`);
  const edited = tabLanes(editor.tab).some(lane => t.curves?.[lane]);
  const resetCurves = edited ? '<button type="button" class="btn btn-text btn-small" data-mix="reset-curves">곡선 초기화</button>' : '';
  const hint = '<p class="mix-hint">파형 위 곡선의 점을 끌어 모양을 바꾸고, 곡선 위를 두 번 눌러 점을 추가, 점을 두 번 누르거나 우클릭해 지웁니다.</p>';
  let body = '';
  if (editor.tab === 'volume') {
    body = `<div class="mix-panel-head"><strong>볼륨</strong>${resetCurves}</div>${hint}
      ${styleChips('volume', MIX_OPTIONS.volume, value => shapeIcon(VOLUME_SHAPES[value][0], VOLUME_SHAPES[value][1]))}`;
  } else if (editor.tab === 'eq') {
    body = `<div class="mix-panel-head"><strong>EQ</strong>
        <span class="mix-segment">${BAND_LABELS.map(([band, label]) => `<button type="button" class="${editor.band === band ? 'on' : ''}" data-mix-band="${band}">${label}</button>`).join('')}</span>${resetCurves}</div>${hint}
      ${styleChips('eq', MIX_OPTIONS.eq, value => { const shapes = eqShapes(value); return shapeIcon(shapes[`${editor.band}A`], shapes[`${editor.band}B`]); })}`;
  } else if (editor.tab === 'effect') {
    const fxShape = value => shapeIcon(styleCurve('fxA', { effect: value }), null);
    body = `<div class="mix-panel-head"><strong>이펙트</strong>
        <span class="mix-segment"><button type="button" class="${editor.fxPart === 'filter' ? 'on' : ''}" data-mix-fxpart="filter">필터</button><button type="button" class="${editor.fxPart === 'fx' ? 'on' : ''}" data-mix-fxpart="fx">에코 · 딜레이 · 리버브</button></span>${resetCurves}</div>${hint}
      ${editor.fxPart === 'filter' ? `
        <div class="mix-sub">나가는 곡 (A)</div>${styleChips('filterOut', MIX_OPTIONS.filterOut, value => shapeIcon(styleCurve('filterA', { filterOut: value }), null))}
        <div class="mix-sub">들어오는 곡 (B)</div>${styleChips('filterIn', MIX_OPTIONS.filterIn, value => shapeIcon(null, styleCurve('filterB', { filterIn: value })))}` : `
        <div class="mix-sub">나가는 곡 (A)에 거는 효과</div>${styleChips('effect', MIX_OPTIONS.effect, fxShape)}
        ${editor.transition.effect !== 'none' ? `<label class="mix-amount"><span>${/^reverb/.test(editor.transition.effect) ? '리버브 양' : '에코·딜레이 양'}</span>
          <input class="slider" type="range" min="0" max="1" step="0.05" value="${effectAmountOf(editor.transition)}" data-mix-amount aria-label="이펙트 양">
          <span class="mix-amount-value">${Math.round(effectAmountOf(editor.transition) * 100)}%</span></label>` : ''}
        <div class="mix-sub">루프 (A의 전환 시작 지점부터 반복)</div>${styleChips('loop', MIX_OPTIONS.loop)}`}`;
  } else {
    const tempo = editorTempo();
    const rate = value => `×${value.toFixed(3)}`;
    const summary = tempo.bpmA && tempo.bpmB
      ? `A ${tempo.bpmA.toFixed(2)} BPM · B ${tempo.bpmB.toFixed(2)} BPM${tempo.multiple !== 1 ? ` (B를 ${tempo.multiple === 2 ? '두 배' : '절반'} 박자로 셈)` : ''}
         ${tempo.mode === 'off' ? ' · 템포를 바꾸지 않음' : ` · 믹스 템포 ${tempo.target.toFixed(2)} BPM · A ${rate(tempo.rateA)} · B ${rate(tempo.rateB)}`}`
      : 'BPM을 모르는 곡이 있어 비트매칭을 할 수 없습니다.';
    body = `<div class="mix-panel-head"><strong>비트매칭</strong></div>
      <p class="mix-tempo">${escapeHtml(summary)}</p>
      <div class="mix-sync-list" role="radiogroup">${MIX_SYNC_OPTIONS.map(([value, label, description]) => `
        <button type="button" class="mix-sync${(t.sync || 'auto') === value ? ' on' : ''}" role="radio" aria-checked="${(t.sync || 'auto') === value}" data-mix-sync="${value}">
          <strong>${escapeHtml(label)}</strong><span>${escapeHtml(description)}</span></button>`).join('')}</div>
      <label class="mix-check"><input type="checkbox" data-mix-keylock ${t.keylock !== false ? 'checked' : ''}> 키 고정 (템포를 바꿔도 음정 유지)</label>`;
  }
  $('#mixPanel').innerHTML = body;
  $('#mixPanel').style.setProperty('--tab', `var(${EDITOR_TABS.find(tab => tab.id === editor.tab).color})`);
  syncEditorReadout();
}
function syncEditorReadout() {
  const editor = mixer.editor;
  const t = editor.transition;
  const bars = barsFor(t, editor.a, editor.b);
  t.bars = bars;
  for (const button of $$('[data-mix-bars]')) button.classList.toggle('on', Boolean(bars) && Math.abs(Number(button.dataset.mixBars) - bars) < 0.01);
  for (const button of $$('[data-mix-bars]')) button.disabled = !bars;
  if (document.activeElement !== $('#mixSeconds')) $('#mixSeconds').value = t.length.toFixed(2);
  const tempo = editorTempo();
  const sync = tempo.mode === 'off' ? '' : ` · 비트매칭 ${{ matchB: '방법 1', matchA: '방법 2', both: '방법 3' }[tempo.mode]}`;
  $('#mixReadout').textContent = `A 전환 시작 ${fmtTime(t.aOut)} · B 시작 ${fmtTime(t.bIn)} · 길이 ${t.length.toFixed(1)}초${bars ? ` (${Math.round(bars * 100) / 100}마디)` : ''}${sync}`;
}
// Any manual change turns a preset into a custom transition (its settings are kept).
// Limit of the edited transition from its neighbour: A's transition cannot start before A has fully come
// in. (When B's own next transition starts too early for this one, playback moves that one later; see
// fitTransition. This one is never squeezed.)
function clampEditorTransition(t) {
  const editor = mixer.editor;
  const minOut = incomingEnd(previousOf(editor.a, editor.b), editor.a);
  if (minOut && t.aOut < minOut) t.aOut = minOut;
  return { minOut };
}
// The transition as it is saved; an automatic one that was not changed is saved as null (automatic).
function transitionBody(t) {
  if (t.preset === 'auto') return null;
  return {
    preset: t.preset, aOut: t.aOut, bIn: t.bIn, length: t.length, bars: t.bars,
    volume: t.volume, eq: t.eq, filterOut: t.filterOut, filterIn: t.filterIn, effect: t.effect, loop: t.loop, effectAmount: t.effectAmount ?? null,
    sync: t.sync || 'auto', keylock: t.keylock !== false, curves: t.curves
  };
}
function setSaveState(text) {
  const element = $('#mixSaveState');
  if (element) element.textContent = text;
}
function syncHistoryButtons() {
  const editor = mixer.editor;
  const undo = $('[data-mix="undo"]');
  const redo = $('[data-mix="redo"]');
  if (undo) undo.disabled = !editor || editor.history.length < 2;
  if (redo) redo.disabled = !editor || !editor.future.length;
}
function editTransition(changes, { styleChange = false } = {}) {
  const editor = mixer.editor;
  if (!editor?.transition) return;
  const t = editor.transition;
  Object.assign(t, changes);
  clampEditorTransition(t);
  if (styleChange) t.preset = 'custom';
  else if (t.preset === 'auto') t.preset = t.autoStyle || 'fade';
  syncEditorReadout();
  drawEditor();
  if (mixer.preview) void mixer.startPreview();
}
function applyPreset(id) {
  const editor = mixer.editor;
  if (!editor?.transition) return;
  if (id === 'auto') {
    editor.transition = { ...autoTransition(editor.a, editor.b, editor.infoA, editor.infoB) };
  } else if (id === 'custom') {
    editor.transition.preset = 'custom';
  } else {
    const style = presetStyle(id);
    Object.assign(editor.transition, { preset: id, volume: style.volume, eq: style.eq, filterOut: style.filterOut, filterIn: style.filterIn, effect: style.effect, curves: null });
  }
  renderEditorPanel();
  drawEditor();
  if (mixer.preview) void mixer.startPreview();
}
function chooseStyle(field, value) {
  const t = mixer.editor.transition;
  t[field] = field === 'loop' ? Number(value) : value;
  // A new style replaces the hand-drawn curves of the lanes it shapes.
  const lanes = { volume: ['volA', 'volB'], eq: ['lowA', 'midA', 'highA', 'lowB', 'midB', 'highB'], filterOut: ['filterA'], filterIn: ['filterB'], effect: ['fxA'] }[field] || [];
  if (t.curves) for (const lane of lanes) delete t.curves[lane];
  if (t.curves && !Object.keys(t.curves).length) t.curves = null;
  t.preset = 'custom';
  renderEditorPanel();
  drawEditor();
  if (mixer.preview) void mixer.startPreview();
}
function setCurve(lane, points) {
  const t = mixer.editor.transition;
  t.curves = { ...(t.curves || {}), [lane]: points };
  if (t.preset !== 'custom') {
    t.preset = 'custom';
    for (const button of $$('[data-mix-preset]')) button.classList.toggle('on', button.dataset.mixPreset === 'custom');
  }
}
function resetView() {
  const editor = mixer.editor;
  const length = editor.transition.length;
  const pad = Math.max(6, length * 0.5);
  editor.view = { start: -pad, span: length + pad * 2 };
}
function zoom(factor, anchor = null) {
  const view = mixer.editor?.view;
  if (!view) return;
  const center = anchor ?? view.start + view.span / 2;
  const span = Math.min(7200, Math.max(1, view.span * factor));
  view.start = center - ((center - view.start) / view.span) * span;
  view.span = span;
  drawEditor();
}

function cssVar(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
function fitCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { context, width: canvas.clientWidth, height: canvas.clientHeight };
}
const RULER = 22;
// A and B with a clear gap between them: the length handle sits in the gap, away from the curves' points.
const LANE = { a: { top: 30, height: 112 }, b: { top: 190, height: 112 } };
const GAP = { top: LANE.a.top + LANE.a.height, bottom: LANE.b.top };
function laneTime(lane, seconds) {
  const editor = mixer.editor;
  const t = editor.transition;
  const tempo = editorTempo();
  return lane === 'a' ? t.aOut + seconds * tempo.rateA : t.bIn + seconds * tempo.rateB;
}
// How the 3-band waveform is drawn: 'overlay' (bands over each other, like rekordbox's 3Band view; the
// default) or 'split' (one row per band: high, mid, low).
function waveformMode() { return 'overlay'; }
/* High-resolution 3-band waveform. info.detail holds the peak of the low, mid and high band about 400
   times per second. Each band is drawn as a filled outline (not bars), so a kick, a snare and a hat each
   keep their own shape at any zoom: the low band (blue) is the kick and bass, mid (orange) snares and
   vocals, high (white) hats and cymbals. `timeAt(x)` gives the track time at pixel x, `step` the track
   seconds one pixel covers. */
// curve: sustained mids and highs (pads, reverb, hiss) are drawn lower than their peaks, so snares and
// hats stand out as shapes instead of a solid block; the low band is drawn as it is (kick and bass).
const BAND_DRAW = [
  { index: 0, color: '--wf-low', fallback: '#2f6bff', overlay: 1, row: 2, curve: 1 },
  { index: 1, color: '--wf-mid', fallback: '#ff9f2e', overlay: 0.72, row: 1, curve: 1.6 },
  { index: 2, color: '--wf-high', fallback: '#f4f4f4', overlay: 0.4, row: 0, curve: 2 }
];
function bandLevels(info, from, to) {
  const detail = info?.detail;
  const rate = Number(info?.detailRate) || 0;
  if (detail?.length && rate) {
    const count = detail.length / 3;
    const position = from * rate;
    if (position < -1 || position >= count) return null;
    const last = to * rate;
    if (last - position < 1) {
      // Zoomed in further than the data: interpolated between the two nearest points.
      const index = Math.max(0, Math.min(count - 2, Math.floor(position)));
      const weight = Math.max(0, Math.min(1, position - index));
      return [0, 1, 2].map(band => (detail[index * 3 + band] * (1 - weight) + detail[(index + 1) * 3 + band] * weight) / 255);
    }
    const levels = [0, 0, 0];
    for (let index = Math.max(0, Math.floor(position)); index < Math.min(count, Math.ceil(last)); index += 1) {
      for (let band = 0; band < 3; band += 1) if (detail[index * 3 + band] > levels[band]) levels[band] = detail[index * 3 + band];
    }
    return levels.map(value => value / 255);
  }
  // Older analysis without detail: the 100-per-second band levels.
  if (!info?.peaks || from < 0) return null;
  const index = Math.floor(from * info.rate);
  if (index >= info.peaks.length) return null;
  if (info.bands?.length === 3) return [info.bands[0][index] / 255, info.bands[1][index] / 255, info.bands[2][index] / 255];
  const level = info.peaks[index] / 255;
  return [level, level * 0.6, level * 0.3];
}
function drawBandWave(context, info, { width, top, height, timeAt, step, mode = 'overlay', x0 = 0 }) {
  if (!info) return;
  const columns = Math.ceil(width);
  const levels = new Array(columns);
  for (let x = 0; x < columns; x += 1) {
    const from = timeAt(x);
    levels[x] = bandLevels(info, from, from + step);
  }
  for (const band of BAND_DRAW) {
    const rowHeight = height / 3;
    const middle = mode === 'split' ? top + rowHeight * band.row + rowHeight / 2 : top + height / 2;
    const half = mode === 'split' ? rowHeight / 2 - 1 : (height / 2) * band.overlay;
    context.fillStyle = cssVar(band.color, band.fallback);
    // One filled shape per run of pixels with data: the top outline left to right, then the bottom one back.
    let x = 0;
    while (x < columns) {
      while (x < columns && !levels[x]) x += 1;
      if (x >= columns) break;
      const from = x;
      while (x < columns && levels[x]) x += 1;
      context.beginPath();
      context.moveTo(x0 + from, middle);
      const size = k => Math.max(0.5, Math.pow(levels[k][band.index], band.curve) * half);
      for (let k = from; k < x; k += 1) context.lineTo(x0 + k + 0.5, middle - size(k));
      context.lineTo(x0 + x, middle);
      for (let k = x - 1; k >= from; k -= 1) context.lineTo(x0 + k + 0.5, middle + size(k));
      context.closePath();
      context.fill();
    }
  }
}
function curveY(lane, value) {
  const { top, height } = LANE[lane];
  return top + 6 + (1 - value) * (height - 12);
}
function drawEditor() {
  const editor = mixer.editor;
  if (!editor?.transition || !editor.view) return;
  const canvas = $('#mixCanvas');
  const { context, width, height } = fitCanvas(canvas);
  const t = editor.transition;
  const { start, span } = editor.view;
  const xOf = seconds => ((seconds - start) / span) * width;
  const colors = { low: cssVar('--wf-low', '#2f6bff'), mid: cssVar('--wf-mid', '#ff9f2e'), high: cssVar('--wf-high', '#f4f4f4') };
  // The waveform area is dark in both themes (like DJ software), so its text and lines are light.
  const text2 = 'rgba(255,255,255,0.55)';
  context.clearRect(0, 0, width, height);
  // Ruler in seconds (mix time; 0 = transition start).
  context.fillStyle = text2;
  context.font = '11px system-ui, sans-serif';
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find(candidate => (candidate / span) * width >= 70) || 1200;
  for (let seconds = Math.ceil(start / step) * step; seconds <= start + span; seconds += step) {
    const x = xOf(seconds);
    context.fillRect(x, RULER - 6, 1, 6);
    context.fillText(`${seconds > 0 ? '+' : ''}${Number(seconds.toFixed(1))}s`, x + 3, 12);
  }
  // Transition window.
  context.fillStyle = 'rgba(255,255,255,0.07)';
  context.fillRect(xOf(0), RULER, xOf(t.length) - xOf(0), height - RULER);
  for (const [lane, info, file] of [['a', editor.infoA, editor.a], ['b', editor.infoB, editor.b]]) {
    const { top, height: laneHeight } = LANE[lane];
    const middle = top + laneHeight / 2;
    context.fillStyle = cssVar('--mix-lane', 'rgba(255,255,255,0.03)');
    context.fillRect(0, top, width, laneHeight);
    const audibleFrom = lane === 'a' ? -Infinity : 0;
    const audibleTo = lane === 'a' ? t.length : Infinity;
    // 3-band waveform (high resolution): overlaid like rekordbox's 3Band view, or one row per band.
    // The part of the track not heard in the mix is dimmed.
    const rate = lane === 'a' ? editorTempo().rateA : editorTempo().rateB;
    const timeAt = x => laneTime(lane, start + (x / width) * span);
    const mode = waveformMode();
    const clipFrom = Math.max(0, Math.min(width, xOf(audibleFrom)));
    const clipTo = Math.max(0, Math.min(width, xOf(audibleTo)));
    for (const [from, to, alpha] of [[0, clipFrom, 0.25], [clipFrom, clipTo, 1], [clipTo, width, 0.25]]) {
      if (to - from < 0.5) continue;
      context.save();
      context.beginPath();
      context.rect(from, top, to - from, laneHeight);
      context.clip();
      context.globalAlpha = alpha;
      drawBandWave(context, info, { width, top: top + 3, height: laneHeight - 6, timeAt, step: (span / width) * rate, mode });
      context.restore();
    }
    if (mode === 'split') {
      const rowHeight = (laneHeight - 6) / 3;
      context.font = '700 10px system-ui, sans-serif';
      for (const [row, label, band] of [[0, 'HIGH', 'high'], [1, 'MID', 'mid'], [2, 'LOW', 'low']]) {
        const rowTop = top + 3 + rowHeight * row;
        context.fillStyle = 'rgba(255,255,255,0.08)';
        if (row) context.fillRect(0, rowTop, width, 1);
        context.fillStyle = colors[band];
        context.fillText(label, width - 34, rowTop + 12);
      }
    }
    // Beat grid: every beat, bars stronger.
    const grid = gridOf(file, info, lane === 'a' ? t.aOut : t.bIn);
    if (grid.bpm) {
      const tempo = editorTempo();
      const rate = lane === 'a' ? tempo.rateA : tempo.rateB;
      const offset = lane === 'a' ? t.aOut : t.bIn;
      if ((span * rate) / grid.beat < 500) {
        const firstIndex = Math.ceil((offset + start * rate - grid.firstBeat) / grid.beat);
        for (let k = firstIndex; ; k += 1) {
          const seconds = (grid.firstBeat + k * grid.beat - offset) / rate;
          if (seconds > start + span) break;
          const bar = k % 4 === 0;
          context.fillStyle = bar ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.18)';
          context.fillRect(xOf(seconds), top, 1, bar ? laneHeight : 8);
        }
      }
    }
    context.fillStyle = cssVar(lane === 'a' ? '--mix-a' : '--mix-b', '#fff');
    context.font = '700 12px system-ui, sans-serif';
    context.fillText(lane === 'a' ? 'A' : 'B', 8, top + 15);
  }
  // Automation curves of the current tab, with their nodes.
  const color = editorTabColor();
  const [laneA, laneB] = editorLanes();
  if (editor.tab === 'eq') {
    // The other two bands are shown faintly for reference.
    for (const [band] of BAND_LABELS) {
      if (band === editor.band) continue;
      drawCurve(context, xOf, 'a', lanePoints(t, `${band}A`), color, 0.25, false);
      drawCurve(context, xOf, 'b', lanePoints(t, `${band}B`), color, 0.25, false);
    }
  }
  if (laneA) drawCurve(context, xOf, 'a', lanePoints(t, laneA), color, 1, true, editor.drag?.lane === laneA ? editor.drag.index : -1);
  if (laneB) drawCurve(context, xOf, 'b', lanePoints(t, laneB), color, 1, true, editor.drag?.lane === laneB ? editor.drag.index : -1);
  // Window edges; the right one is the length handle.
  context.fillStyle = '#ffffff';
  context.fillRect(xOf(0) - 1, RULER, 2, height - RULER);
  context.fillRect(xOf(t.length) - 1, RULER, 2, height - RULER);
  // The length handle, in the gap between A and B.
  context.fillRect(xOf(t.length) - 7, GAP.top + 6, 14, GAP.bottom - GAP.top - 12);
  context.fillStyle = '#121218';
  for (const dy of [-5, 0, 5]) context.fillRect(xOf(t.length) - 4, (GAP.top + GAP.bottom) / 2 + dy, 8, 1.5);
  // Preview playhead.
  const playhead = mixer.previewTime();
  if (playhead != null) {
    context.fillStyle = '#ff4d5e';
    context.fillRect(xOf(playhead) - 1, RULER, 2, height - RULER);
  }
  drawOverview('a');
  drawOverview('b');
}
function drawCurve(context, xOf, lane, points, color, alpha, withNodes, activeIndex = -1) {
  const length = mixer.editor.transition.length;
  context.globalAlpha = alpha;
  context.strokeStyle = color;
  context.lineWidth = withNodes ? 2.5 : 1.5;
  context.beginPath();
  points.forEach(([p, v], index) => {
    const x = xOf(p * length);
    const y = curveY(lane, v);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.stroke();
  if (withNodes) {
    // A light fill under the curve makes the level easy to read.
    context.globalAlpha = 0.12;
    context.fillStyle = color;
    context.lineTo(xOf(length), curveY(lane, 0));
    context.lineTo(xOf(0), curveY(lane, 0));
    context.closePath();
    context.fill();
    context.globalAlpha = 1;
    points.forEach(([p, v], index) => {
      context.beginPath();
      context.arc(xOf(p * length), curveY(lane, v), index === activeIndex ? 10 : 8, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      context.lineWidth = 2;
      context.strokeStyle = '#121218';
      context.stroke();
    });
  }
  context.globalAlpha = 1;
}
function drawOverview(lane) {
  const editor = mixer.editor;
  const canvas = $(lane === 'a' ? '#mixOverviewA' : '#mixOverviewB');
  const { context, width, height } = fitCanvas(canvas);
  const info = lane === 'a' ? editor.infoA : editor.infoB;
  const file = lane === 'a' ? editor.a : editor.b;
  const duration = Number(info?.duration || file.duration) || 1;
  context.clearRect(0, 0, width, height);
  if (info?.detail) {
    const duration = Number(info.duration) || 1;
    drawBandWave(context, info, { width, top: 0, height, timeAt: x => (x / width) * duration, step: duration / width, mode: waveformMode() });
  } else if (info?.peaks) {
    const colors = [cssVar('--wf-low', '#2f6bff'), cssVar('--wf-mid', '#ff9f2e'), cssVar('--wf-high', '#f4f4f4')];
    for (let x = 0; x < width; x += 1) {
      const from = Math.floor((x / width) * info.peaks.length);
      const to = Math.max(from + 1, Math.floor(((x + 1) / width) * info.peaks.length));
      const levels = [0, 0, 0];
      for (let index = from; index < to; index += 1) {
        for (let band = 0; band < 3; band += 1) {
          const value = info.bands?.[band]?.[index] ?? info.peaks[index];
          if (value > levels[band]) levels[band] = value;
        }
      }
      if (waveformMode() === 'split') {
        // High, mid and low rows, top to bottom.
        const rowHeight = height / 3;
        [2, 1, 0].forEach((band, row) => {
          const half = (levels[band] / 255) * (rowHeight / 2 - 0.5);
          context.fillStyle = colors[band];
          context.globalAlpha = 0.9;
          context.fillRect(x, row * rowHeight + rowHeight / 2 - half, 1, Math.max(1, half * 2));
        });
      } else {
        [1, 0.85, 0.65].forEach((scale, band) => {
          const half = (levels[band] / 255) * (height / 2 - 1) * scale;
          context.fillStyle = colors[band];
          context.globalAlpha = 0.85;
          context.fillRect(x, height / 2 - half, 1, Math.max(1, half * 2));
        });
      }
    }
    context.globalAlpha = 1;
  }
  const t = editor.transition;
  const tempo = editorTempo();
  const from = lane === 'a' ? t.aOut : t.bIn;
  const span = t.length * (lane === 'a' ? tempo.rateA : tempo.rateB);
  context.fillStyle = 'rgba(255,255,255,0.22)';
  context.fillRect((from / duration) * width, 0, Math.max(2, (span / duration) * width), height);
  context.fillStyle = '#ffffff';
  context.fillRect((from / duration) * width - 1, 0, 2, height);
}

/* Editing on the canvas. On a curve node: drag it (the first and last stay at the window edges),
   double-click or right-click to delete it; double-click on the curve's lane inside the window adds a
   node. Elsewhere: drag lane A / B to move A's transition point / B's entry point, drag the right
   window edge for the length, drag the ruler (or empty space) to scroll. Positions snap to the
   tracks' beats unless "박자에 맞추기" is off (or Alt is held). Nothing limits where they can go. */
function snapOn(event) { return $('#mixSnap').checked && !event?.altKey; }
function snapTime(lane, time, event) {
  const editor = mixer.editor;
  const grid = gridOf(lane === 'a' ? editor.a : editor.b, lane === 'a' ? editor.infoA : editor.infoB);
  return grid.bpm && snapOn(event) ? snapToGrid(time, grid.firstBeat, grid.beat) : time;
}
function trackDuration(lane) {
  const editor = mixer.editor;
  const info = lane === 'a' ? editor.infoA : editor.infoB;
  const file = lane === 'a' ? editor.a : editor.b;
  return Number(info?.duration || file.duration) || 86400;
}
function canvasPoint(event) {
  const canvas = $('#mixCanvas');
  const rect = canvas.getBoundingClientRect();
  const view = mixer.editor.view;
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  return { x, y, seconds: view.start + (x / rect.width) * view.span, width: rect.width };
}
function laneAt(y) {
  for (const lane of ['a', 'b']) if (y >= LANE[lane].top - 4 && y <= LANE[lane].top + LANE[lane].height + 4) return lane;
  return null;
}
// The node of the shown curves under the pointer, if any.
function nodeAt(point) {
  const editor = mixer.editor;
  const t = editor.transition;
  const [laneA, laneB] = editorLanes();
  const xOf = seconds => ((seconds - editor.view.start) / editor.view.span) * point.width;
  for (const [lane, curve] of [['a', laneA], ['b', laneB]]) {
    if (!curve) continue;
    const points = lanePoints(t, curve);
    for (let index = 0; index < points.length; index += 1) {
      const [p, v] = points[index];
      if (Math.hypot(xOf(p * t.length) - point.x, curveY(lane, v) - point.y) <= 13) return { lane, curve, index, points };
    }
  }
  return null;
}
function levelFromY(lane, y) {
  const { top, height } = LANE[lane];
  return clamp01(1 - (y - top - 6) / (height - 12));
}
function setupEditorEvents() {
  const canvas = $('#mixCanvas');
  canvas.addEventListener('pointerdown', event => {
    const editor = mixer.editor;
    if (!editor?.transition || event.button === 2) return;
    const point = canvasPoint(event);
    const t = editor.transition;
    const lanePicked = laneAt(point.y);
    if (lanePicked && lanePicked !== (editor.deck || 'a')) selectDeck(lanePicked);
    // The time ruler: the preview plays from the point clicked (or jumps there while playing).
    if (point.y <= RULER) {
      clearTimeout(mixer.previewTimer);
      void mixer.renderPreview(point.seconds);
      event.preventDefault();
      return;
    }
    const node = nodeAt(point);
    const edgeX = ((t.length - editor.view.start) / editor.view.span) * point.width;
    let mode = 'pan';
    if (node) mode = 'node';
    else if (Math.abs(point.x - edgeX) < 12 && point.y > GAP.top && point.y < GAP.bottom) mode = 'length';
    else if (point.y > RULER) mode = laneAt(point.y) || 'pan';
    editor.drag = { mode, x: event.clientX, aOut: t.aOut, bIn: t.bIn, length: t.length, viewStart: editor.view.start, width: point.width,
      lane: node?.curve, index: node?.index, laneKey: node?.lane, points: node ? node.points.map(item => [...item]) : null };
    try { canvas.setPointerCapture(event.pointerId); } catch { /* capture is optional */ }
    event.preventDefault();
    drawEditor();
  });
  canvas.addEventListener('pointermove', event => {
    const editor = mixer.editor;
    if (!editor?.transition) return;
    const point = canvasPoint(event);
    const drag = editor.drag;
    if (!drag) {
      const t = editor.transition;
      const edgeX = ((t.length - editor.view.start) / editor.view.span) * point.width;
      canvas.style.cursor = nodeAt(point) ? 'pointer' : Math.abs(point.x - edgeX) < 12 && point.y > GAP.top && point.y < GAP.bottom ? 'ew-resize' : point.y <= RULER ? 'pointer' : laneAt(point.y) ? 'grab' : 'default';
      return;
    }
    const delta = ((event.clientX - drag.x) / drag.width) * editor.view.span;
    const tempo = editorTempo();
    if (drag.mode === 'node') {
      const points = drag.points.map(item => [...item]);
      const last = points.length - 1;
      let p = clamp01(point.seconds / editor.transition.length);
      if (drag.index === 0) p = 0;
      else if (drag.index === last) p = 1;
      else p = Math.min(points[drag.index + 1][0] - 0.001, Math.max(points[drag.index - 1][0] + 0.001, p));
      points[drag.index] = [p, levelFromY(drag.laneKey, point.y)];
      setCurve(drag.lane, points);
      drawEditor();
    } else if (drag.mode === 'a') {
      editTransition({ aOut: Math.min(trackDuration('a') - 0.05, Math.max(0, snapTime('a', drag.aOut - delta * tempo.rateA, event))) });
    } else if (drag.mode === 'b') {
      editTransition({ bIn: Math.min(trackDuration('b') - 0.05, Math.max(0, snapTime('b', drag.bIn - delta * tempo.rateB, event))) });
    } else if (drag.mode === 'length') {
      const beat = tempo.target ? 60 / tempo.target : 0;
      let length = Math.max(0.05, drag.length + delta);
      if (beat && snapOn(event)) length = Math.max(beat, Math.round(length / beat) * beat);
      editTransition({ length });
    } else {
      editor.view.start = drag.viewStart - delta;
      drawEditor();
    }
  });
  const endDrag = () => {
    const editor = mixer.editor;
    if (!editor?.drag) return;
    const wasNode = editor.drag.mode === 'node';
    editor.drag = null;
    if (wasNode) {
      renderEditorPanel();
      if (mixer.preview) void mixer.startPreview();
    }
    drawEditor();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('dblclick', event => {
    const editor = mixer.editor;
    if (!editor?.transition) return;
    const point = canvasPoint(event);
    const node = nodeAt(point);
    if (node) return removeNode(node);
    const lane = laneAt(point.y);
    const [laneA, laneB] = editorLanes();
    const curve = lane === 'a' ? laneA : lane === 'b' ? laneB : null;
    const p = point.seconds / editor.transition.length;
    if (!curve || p <= 0 || p >= 1) return undefined;
    const points = lanePoints(editor.transition, curve).map(item => [...item]);
    if (points.length >= 64) return undefined;
    points.push([p, levelFromY(lane, point.y)]);
    points.sort((x, y) => x[0] - y[0]);
    setCurve(curve, points);
    renderEditorPanel();
    drawEditor();
    if (mixer.preview) void mixer.startPreview();
    return undefined;
  });
  canvas.addEventListener('contextmenu', event => {
    const editor = mixer.editor;
    if (!editor?.transition) return;
    const node = nodeAt(canvasPoint(event));
    if (!node) return;
    event.preventDefault();
    removeNode(node);
  });
  canvas.addEventListener('wheel', event => {
    if (!mixer.editor?.view) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) > Math.abs(event.deltaX)) zoom(event.deltaY > 0 ? 1.15 : 1 / 1.15, canvasPoint(event).seconds);
    else {
      mixer.editor.view.start += (event.deltaX / canvas.clientWidth) * mixer.editor.view.span;
      drawEditor();
    }
  }, { passive: false });
  // Overviews: a click (or drag) puts the point anywhere in the whole track.
  for (const lane of ['a', 'b']) {
    const overview = $(lane === 'a' ? '#mixOverviewA' : '#mixOverviewB');
    const place = event => {
      const editor = mixer.editor;
      if (!editor?.transition) return;
      const rect = overview.getBoundingClientRect();
      const time = clamp01((event.clientX - rect.left) / rect.width) * trackDuration(lane);
      const snapped = Math.min(trackDuration(lane) - 0.05, Math.max(0, snapTime(lane, time, event)));
      editTransition(lane === 'a' ? { aOut: snapped } : { bIn: snapped });
    };
    overview.addEventListener('pointerdown', event => {
      overview.dataset.dragging = '1';
      place(event);
      try { overview.setPointerCapture(event.pointerId); } catch { /* capture is optional */ }
    });
    overview.addEventListener('pointermove', event => { if (overview.dataset.dragging) place(event); });
    overview.addEventListener('pointerup', () => { delete overview.dataset.dragging; });
  }
  $('#mixModal').addEventListener('click', event => {
    const editor = mixer.editor;
    if (event.target === $('#mixModal')) return mixer.closeEditor();
    if (!editor?.transition) return undefined;
    const find = selector => event.target.closest(selector);
    const preset = find('[data-mix-preset]');
    if (preset) return applyPreset(preset.dataset.mixPreset);
    const tab = find('[data-mix-tab]');
    if (tab) {
      editor.tab = tab.dataset.mixTab;
      renderEditorPanel();
      return drawEditor();
    }
    const band = find('[data-mix-band]');
    if (band) {
      editor.band = band.dataset.mixBand;
      renderEditorPanel();
      return drawEditor();
    }
    const part = find('[data-mix-fxpart]');
    if (part) {
      editor.fxPart = part.dataset.mixFxpart;
      renderEditorPanel();
      return drawEditor();
    }
    const style = find('[data-style-field]');
    if (style) return chooseStyle(style.dataset.styleField, style.dataset.styleValue);
    const sync = find('[data-mix-sync]');
    if (sync) {
      editTransition({ sync: sync.dataset.mixSync }, { styleChange: true });
      return renderEditorPanel();
    }
    const bars = find('[data-mix-bars]');
    if (bars) {
      const tempo = editorTempo();
      return editTransition({ length: Number(bars.dataset.mixBars) * 4 * (60 / (tempo.target || 120)) });
    }
    const control = find('[data-mix]');
    if (!control) return undefined;
    switch (control.dataset.mix) {
      case 'close': return mixer.closeEditor();
      case 'undo': return mixer.undoEditor(-1);
      case 'redo': return mixer.undoEditor(1);
      case 'reset': return applyPreset('auto');
      case 'zoom-in': return zoom(1 / 1.5);
      case 'zoom-out': return zoom(1.5);
      case 'fit': resetView(); return drawEditor();
      case 'wave-split':
      case 'wave-overlay':
        try { localStorage.setItem('mixet-waveform', control.dataset.mix.slice(5)); } catch { /* optional */ }
        syncWaveButtons();
        return drawEditor();
      case 'preview': return mixer.preview ? mixer.stopPreview() : mixer.startPreview();
      case 'reset-curves': {
        const t = editor.transition;
        for (const lane of tabLanes(editor.tab)) if (t.curves) delete t.curves[lane];
        if (t.curves && !Object.keys(t.curves).length) t.curves = null;
        renderEditorPanel();
        drawEditor();
        if (mixer.preview) void mixer.startPreview();
        return undefined;
      }
      default: return undefined;
    }
  });
  $('#mixModal').addEventListener('change', event => {
    if (event.target.matches('[data-mix-keylock]')) {
      return editTransition({ keylock: event.target.checked }, { styleChange: true });
    }
    if (event.target.id === 'mixSeconds') {
      const seconds = Number(event.target.value);
      if (Number.isFinite(seconds) && seconds >= 0.05) editTransition({ length: seconds });
    }
    return undefined;
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && mixer.editor && !$('#mixModal').hidden) mixer.closeEditor();
  });
  window.addEventListener('resize', () => { if (mixer.editor) drawEditor(); });
}
function removeNode(node) {
  if (node.index === 0 || node.index === node.points.length - 1) return;
  const points = node.points.map(item => [...item]);
  points.splice(node.index, 1);
  setCurve(node.curve, points);
  renderEditorPanel();
  drawEditor();
  if (mixer.preview) void mixer.startPreview();
}
document.addEventListener('DOMContentLoaded', setupEditorEvents);

// Keyboard in the transition editor (not while typing in a field): undo / redo and MIX_SHORTCUTS.
document.addEventListener('keydown', event => {
  if (!mixer.editor?.transition || $('#mixModal').hidden || event.target.closest?.('input, textarea, select')) return;
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
    event.preventDefault();
    mixer.undoEditor(key === 'y' || event.shiftKey ? 1 : -1);
    return;
  }
  if (event.altKey) return;
  if (mixKey(event)) event.preventDefault();
});
// Leaving or hiding the page saves what the editors still hold.
window.addEventListener('pagehide', () => {
  if (mixer.editor?.transition) {
    mixer.watchEditor(true);
    void mixer.saveEditor(mixer.editor, { keepalive: true });
  }
  if (typeof dj !== 'undefined' && dj.editor) dj.flushTrack(true);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (mixer.editor?.transition) {
    mixer.watchEditor(true);
    void mixer.saveEditor(mixer.editor, { keepalive: true });
  }
  if (typeof dj !== 'undefined' && dj.editor) dj.flushTrack(true);
});

document.addEventListener('click', event => {
  const card = event.target.closest('[data-mix-deck]');
  if (card) return selectDeck(card.dataset.mixDeck);
  const help = event.target.closest('[data-mix="shortcuts"]');
  if (!help) return undefined;
  const panel = $('#mixShortcuts');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) panel.innerHTML = `<dl>${MIX_SHORTCUTS.map(([keys, what]) => `<dt>${escapeHtml(keys)}</dt><dd>${escapeHtml(what)}</dd>`).join('')}</dl>`;
  return undefined;
});

// Effect amount slider (transition editor).
document.addEventListener('input', event => {
  const slider = event.target.closest?.('[data-mix-amount]');
  if (!slider || !mixer.editor?.transition) return;
  const value = Number(slider.value);
  slider.style.setProperty('--p', `${value * 100}%`);
  const label = slider.parentElement.querySelector('.mix-amount-value');
  if (label) label.textContent = `${Math.round(value * 100)}%`;
  editTransition({ effectAmount: value });
});
