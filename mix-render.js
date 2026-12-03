import fs from 'node:fs';
// Server-side rendering of a mix mixset into one continuous MP3 stream.
//
// Phones stop or delay the browser's own mixing when the screen is off (iOS suspends Web Audio, and
// background timers are throttled), while a plain audio stream keeps playing. So for phones the mix is
// rendered here with ffmpeg, exactly as the browser would mix it: each track plays at its tempo (with
// the beat-matching ramps), its volume, 3-band EQ, filters and effect sends follow the transition
// curves, and all tracks are placed on one timeline and summed.
//
// The browser sends the resolved plan (positions, lengths, tempo rates, curves of every transition),
// so the decisions (automatic transitions, presets, beat matching) are made in one place only.
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

const LANES = ['volA', 'volB', 'lowA', 'midA', 'highA', 'lowB', 'midB', 'highB', 'filterA', 'filterB', 'fxA'];
const OPEN_LOW = 22000;
const OPEN_HIGH = 10;
const WINDOW_SECONDS = 600; // the stream is rendered in 10-minute pieces, one after another
const AUTOMATION_RATE = 25; // automation points per second inside transitions

const clamp01 = value => Math.min(1, Math.max(0, value));
const finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
function valueAt(points, p) {
  if (!points?.length) return 1;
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
const levelToDb = level => 20 * Math.log10(Math.max(level, 0.0158));
const filterFrequency = (type, amount) => (type === 'highpass' ? OPEN_HIGH * (2500 / OPEN_HIGH) ** clamp01(amount) : OPEN_LOW * (250 / OPEN_LOW) ** clamp01(amount));

function cleanPoints(raw) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 64) return null;
  const points = raw.map(point => [clamp01(finite(point?.[0])), clamp01(finite(point?.[1]))]).sort((a, b) => a[0] - b[0]);
  points[0][0] = 0;
  points[points.length - 1][0] = 1;
  return points;
}
// Validates the plan sent by the browser. `durations` maps file id -> duration (seconds).
export function cleanPlan(raw, durations) {
  const tracks = Array.isArray(raw?.tracks) ? raw.tracks.map(String).filter(id => durations.has(id)) : [];
  if (!tracks.length || tracks.length !== (raw?.tracks || []).length || tracks.length > 2000) return null;
  const transitions = [];
  for (let index = 0; index < tracks.length - 1; index += 1) {
    const t = raw.transitions?.[index] || {};
    const curves = {};
    for (const lane of LANES) {
      const points = cleanPoints(t.curves?.[lane]);
      if (!points) return null;
      curves[lane] = points;
    }
    const rate = value => Math.min(4, Math.max(0.25, finite(value, 1)));
    transitions.push({
      aOut: Math.max(0, finite(t.aOut)), bIn: Math.max(0, finite(t.bIn)), length: Math.min(3600, Math.max(0.05, finite(t.length, 8))),
      rateA: rate(t.rateA), rateB: rate(t.rateB),
      prerollA: Math.max(0, finite(t.prerollA)), restoreB: Math.max(0, finite(t.restoreB)),
      filterA: ['lowpass', 'highpass'].includes(t.filterA) ? t.filterA : null,
      filterB: ['lowpass', 'highpass'].includes(t.filterB) ? t.filterB : null,
      effect: ['echo', 'reverb'].includes(t.effect) ? t.effect : 'none',
      effectTime: Math.min(2, Math.max(0.05, finite(t.effectTime, 0.25))), effectFeedback: Math.min(0.9, Math.max(0, finite(t.effectFeedback))),
      // The grid tempos at the mix points (for the alignment on the music) and whether tempo is matched.
      bpmA: Math.min(400, Math.max(0, finite(t.bpmA))), bpmB: Math.min(400, Math.max(0, finite(t.bpmB))), sync: t.sync === 'off' ? 'off' : 'auto',
      loopSeconds: Math.min(32, Math.max(0, finite(t.loopSeconds))), effectAmount: Math.min(1, Math.max(0, finite(t.effectAmount, 0.5))),
      curves
    });
  }
  // Each track's own playback rate outside transitions (its mix tempo); 1 when not set.
  const rates = tracks.map((_, index) => Math.min(4, Math.max(0.25, finite(raw.rates?.[index], 1))));
  // Transitions never overlap on a track: a track goes out only after it has fully come in (the browser
  // already plans it so; this keeps any plan playable). The outgoing transition moves later, and is
  // shortened if the track would end before it is over.
  for (let index = 1; index < transitions.length; index += 1) {
    const incoming = transitions[index - 1];
    const outgoing = transitions[index];
    const inEnd = incoming.bIn + incoming.length * incoming.rateB;
    if (outgoing.aOut < inEnd) outgoing.aOut = inEnd;
    const duration = durations.get(tracks[index]) || 0;
    if (duration && outgoing.aOut + outgoing.length * outgoing.rateA > duration) {
      outgoing.aOut = Math.min(outgoing.aOut, Math.max(inEnd, duration - 1));
      outgoing.length = Math.max(0.05, (duration - outgoing.aOut) / outgoing.rateA);
    }
  }
  return { tracks, transitions, rates };
}

/* Each track's tempo along its own audio ("media" time): the incoming transition at B's rate, an ease
   back to 1, its body at 1, the ease into the outgoing rate before its transition, and the outgoing
   transition at A's rate. From that, media time <-> time on the mix ("wall" time). */
function trackModel(index, plan, durations) {
  const id = plan.tracks[index];
  const duration = durations.get(id) || 0;
  const incoming = plan.transitions[index - 1] || null;
  const outgoing = plan.transitions[index] || null;
  const start = incoming ? Math.min(incoming.bIn, Math.max(0, duration - 0.1)) : 0;
  const base = plan.rates?.[index] || 1;
  const pieces = [];
  let cursor = start;
  const push = (m1, r0, r1) => {
    if (m1 > cursor + 1e-6) pieces.push({ m0: cursor, m1, r0, r1 });
    cursor = Math.max(cursor, m1);
  };
  const exitStart = outgoing ? Math.max(start, Math.min(outgoing.aOut, duration)) : duration;
  if (incoming) {
    push(Math.min(exitStart, start + incoming.length * incoming.rateB), incoming.rateB, incoming.rateB);
    if (Math.abs(incoming.rateB - base) > 1e-4) push(Math.min(exitStart, cursor + incoming.restoreB), incoming.rateB, base);
  }
  if (outgoing && Math.abs(outgoing.rateA - base) > 1e-4) push(Math.max(cursor, exitStart - outgoing.prerollA), base, base);
  if (outgoing && Math.abs(outgoing.rateA - base) > 1e-4) push(exitStart, base, outgoing.rateA);
  else push(exitStart, base, base);
  const end = outgoing ? Math.min(duration, exitStart + outgoing.length * outgoing.rateA) : duration;
  if (outgoing) push(end, outgoing.rateA, outgoing.rateA);
  else push(end, base, base);
  // Wall time of each piece's start.
  let wall = 0;
  for (const piece of pieces) {
    piece.w0 = wall;
    piece.w = pieceWall(piece, piece.m1);
    wall += piece.w;
  }
  return { id, index, duration, incoming, outgoing, start, end, pieces, wallLength: wall, exitWall: wallAtMedia(pieces, exitStart) };
}
function rateAt(piece, m) {
  return piece.r0 + (piece.r1 - piece.r0) * clamp01((m - piece.m0) / Math.max(1e-9, piece.m1 - piece.m0));
}
// Wall time from the piece's start to media position m inside it (rate ramps linearly with media time).
function pieceWall(piece, m) {
  const span = piece.m1 - piece.m0;
  const dm = Math.min(span, Math.max(0, m - piece.m0));
  if (Math.abs(piece.r1 - piece.r0) < 1e-6) return dm / piece.r0;
  const slope = (piece.r1 - piece.r0) / span;
  return Math.log((piece.r0 + slope * dm) / piece.r0) / slope;
}
function wallAtMedia(pieces, m) {
  for (const piece of pieces) if (m <= piece.m1 + 1e-9) return piece.w0 + pieceWall(piece, m);
  const last = pieces[pieces.length - 1];
  return last ? last.w0 + last.w : 0;
}
function mediaAtWall(pieces, w) {
  for (const piece of pieces) {
    if (w <= piece.w0 + piece.w + 1e-9) {
      const into = Math.max(0, w - piece.w0);
      if (Math.abs(piece.r1 - piece.r0) < 1e-6) return piece.m0 + into * piece.r0;
      const slope = (piece.r1 - piece.r0) / (piece.m1 - piece.m0);
      return piece.m0 + (piece.r0 * Math.exp(slope * into) - piece.r0) / slope;
    }
  }
  const last = pieces[pieces.length - 1];
  return last ? last.m1 : 0;
}

// The whole mix on one timeline: when each track starts (lifeStart), ends, and is "on air" (from the
// middle of its incoming transition to the middle of its outgoing one).
export function buildTimeline(plan, durations) {
  const tracks = [];
  let lifeStart = 0;
  for (let index = 0; index < plan.tracks.length; index += 1) {
    const model = trackModel(index, plan, durations);
    model.lifeStart = lifeStart;
    model.lifeEnd = lifeStart + model.wallLength;
    tracks.push(model);
    if (model.outgoing) lifeStart += model.exitWall;
  }
  tracks.forEach((track, index) => {
    track.onAirStart = index ? track.lifeStart + track.incoming.length / 2 : 0;
    track.onAirEnd = track.outgoing ? tracks[index + 1].lifeStart + track.outgoing.length / 2 : track.lifeEnd;
  });
  const total = tracks.reduce((max, track) => Math.max(max, track.lifeEnd), 0);
  return { tracks, total };
}
export function publicTimeline(timeline) {
  return {
    total: timeline.total,
    tracks: timeline.tracks.map(track => ({
      fileId: track.id, lifeStart: track.lifeStart, lifeEnd: track.lifeEnd, onAirStart: track.onAirStart, onAirEnd: track.onAirEnd,
      mediaStart: track.start, mediaEnd: track.end
    }))
  };
}

/* ---------- ffmpeg graph for one piece of the timeline [t0, t1) ---------- */
function fmt(value) { return Number(value).toFixed(4); }
/* Time-stretching (keeping the pitch). Rubber Band, with its percussive transient handling, keeps every
   beat where it belongs (measured: within ±2 ms, 0.2 ms jitter, at 0.94–1.06); FFmpeg's atempo moves
   beats by 4–7 ms depending on the rate and jitters them by 5–7 ms, which makes a stretched track
   sound loose against the other. Rubber Band is used when this FFmpeg has it. */
let stretcher = null;
async function stretchFilter(ffmpegPath) {
  if (!stretcher) {
    stretcher = new Promise(resolve => {
      const child = spawn(ffmpegPath, ['-hide_banner', '-filters'], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let text = '';
      child.stdout.on('data', chunk => { text += chunk; });
      child.on('error', () => resolve('atempo'));
      child.on('close', () => resolve(/\srubberband\s/.test(text) ? 'rubberband' : 'atempo'));
    });
  }
  return stretcher;
}
// afir's gain normalisation is "irnorm" in newer FFmpeg and "gtype" in older ones; it is switched off in
// both, so the convolution is the same everywhere (the impulse response is made at the right level).
let firOptions = null;
async function afirGain(ffmpegPath) {
  if (!firOptions) {
    firOptions = new Promise(resolve => {
      const child = spawn(ffmpegPath, ['-hide_banner', '-h', 'filter=afir'], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let text = '';
      child.stdout.on('data', chunk => { text += chunk; });
      child.on('error', () => resolve(''));
      child.on('close', () => resolve(text.includes(' irnorm ') ? ':irnorm=-1' : text.includes(' gtype ') ? ':gtype=none' : ''));
    });
  }
  return firOptions;
}
function stretchNode(kind, n, rate) {
  return kind === 'rubberband'
    ? `rubberband@t${n}=tempo=${fmt(rate)}:transients=crisp:detector=percussive`
    : `atempo@t${n}=${fmt(rate)}`;
}
// Automation of one track as asendcmd lines: tempo (by media time, before atempo) and mixer settings
// (by wall time, after atempo). Times are relative to where this piece starts reading the track.
function automation(track, n, mediaSeek, wallSeek) {
  // Only the effect send this track has (its outgoing transition's effect) is automated.
  const effect = track.outgoing?.effect || 'none';
  const keep = key => (key !== 'echo' || effect === 'echo') && (key !== 'reverb' || effect === 'reverb');
  const tempo = new Map();
  const add = (map, time, text) => {
    const key = fmt(Math.max(0, time));
    map.set(key, map.has(key) ? `${map.get(key)}, ${text}` : text);
  };
  // Tempo: constant pieces get one command, ramps one every 0.2 s of media.
  for (const piece of track.pieces) {
    if (piece.m1 <= mediaSeek) continue;
    const from = Math.max(piece.m0, mediaSeek);
    const steps = Math.abs(piece.r1 - piece.r0) < 1e-6 ? 0 : Math.ceil((piece.m1 - from) / 0.2);
    for (let step = 0; step <= steps; step += 1) {
      const m = steps ? from + ((piece.m1 - from) * step) / steps : from;
      add(tempo, m - mediaSeek, `${STRETCH_TARGET}@t${n} tempo ${fmt(Math.min(100, Math.max(0.5, rateAt(piece, m))))}`);
    }
  }
  const wallCommands = new Map();
  const state = { v: 1, low: 0, mid: 0, high: 0, lp: OPEN_LOW, hp: OPEN_HIGH, echo: 0, reverb: 0 };
  const set = (time, values) => {
    if (time < wallSeek - 1e-6) return;
    const parts = [];
    for (const [key, value] of Object.entries(values)) {
      if (!keep(key)) continue;
      const target = { v: `volume@v${n} volume`, low: `lowshelf@ls${n} g`, mid: `equalizer@eq${n} g`, high: `highshelf@hs${n} g`,
        lp: `lowpass@lp${n} f`, hp: `highpass@hp${n} f`, echo: `volume@e${n} volume`, reverb: `volume@r${n} volume` }[key];
      parts.push(`${target} ${fmt(value)}`);
      state[key] = value;
    }
    if (parts.length) add(wallCommands, time - wallSeek, parts.join(', '));
  };
  const neutral = { v: 1, low: 0, mid: 0, high: 0, lp: OPEN_LOW, hp: OPEN_HIGH, echo: 0, reverb: 0 };
  const values = (t, side, p) => {
    const lane = name => valueAt(t.curves[`${name}${side}`], p);
    const result = { v: lane('vol'), low: levelToDb(lane('low')), mid: levelToDb(lane('mid')), high: levelToDb(lane('high')), lp: OPEN_LOW, hp: OPEN_HIGH, echo: 0, reverb: 0 };
    const type = side === 'A' ? t.filterA : t.filterB;
    if (type === 'lowpass') result.lp = filterFrequency('lowpass', lane('filter'));
    if (type === 'highpass') result.hp = filterFrequency('highpass', lane('filter'));
    if (side === 'A' && t.effect !== 'none') result[t.effect === 'reverb' ? 'reverb' : 'echo'] = valueAt(t.curves.fxA, p) * (t.effect === 'reverb' ? 1.4 : 1);
    return result;
  };
  const window = (t, side, w0) => {
    const steps = Math.max(2, Math.ceil(t.length * AUTOMATION_RATE));
    for (let step = 0; step <= steps; step += 1) {
      const p = step / steps;
      set(w0 + p * t.length, values(t, side, p));
    }
  };
  // Initial values where this piece starts reading the track.
  const initial = (() => {
    if (track.incoming && wallSeek < track.incoming.length) return values(track.incoming, 'B', wallSeek / track.incoming.length);
    if (track.outgoing && wallSeek >= track.exitWall) return values(track.outgoing, 'A', Math.min(1, (wallSeek - track.exitWall) / track.outgoing.length));
    return neutral;
  })();
  add(wallCommands, 0, Object.entries(initial).filter(([key]) => keep(key)).map(([key, value]) => `${{ v: `volume@v${n} volume`, low: `lowshelf@ls${n} g`, mid: `equalizer@eq${n} g`, high: `highshelf@hs${n} g`,
    lp: `lowpass@lp${n} f`, hp: `highpass@hp${n} f`, echo: `volume@e${n} volume`, reverb: `volume@r${n} volume` }[key]} ${fmt(value)}`).join(', '));
  if (track.incoming) {
    window(track.incoming, 'B', 0);
    set(track.incoming.length + 0.001, neutral);
  }
  if (track.outgoing) window(track.outgoing, 'A', track.exitWall);
  const lines = map => [...map.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([time, text]) => `${time} ${text};`).join('\n');
  return { tempo: lines(tempo), wall: lines(wallCommands), initial };
}

/* Reverb as a real room: the send is convolved (afir) with an impulse response made once: a few early
   reflections, then a dense tail of noise decaying over about 2.2 s, different in left and right (so it
   sounds wide), darker as it decays. The same kind of reverb the browser engine uses (a convolver). */
let impulsePath = null;
async function reverbImpulse(dir) {
  if (impulsePath && fs.existsSync(impulsePath)) return impulsePath;
  const rate = 44100;
  const length = Math.round(rate * 2.4);
  const data = Buffer.alloc(44 + length * 4);
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff * 2 - 1;
  };
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (const [time, gain] of [[0.011, 0.5], [0.019, 0.42], [0.027, 0.36], [0.037, 0.3], [0.049, 0.26]]) {
    left[Math.round(time * rate)] += gain;
    right[Math.round((time + 0.004) * rate)] += gain;
  }
  let lowL = 0;
  let lowR = 0;
  for (let i = Math.round(0.02 * rate); i < length; i += 1) {
    const t = i / rate;
    const decay = Math.exp(-t * 3.1);
    // A one-pole low-pass that closes as the tail decays: high frequencies die first.
    const smooth = Math.min(0.92, 0.15 + t * 0.35);
    lowL = smooth * lowL + (1 - smooth) * random();
    lowR = smooth * lowR + (1 - smooth) * random();
    left[i] += lowL * decay * 0.35;
    right[i] += lowR * decay * 0.35;
  }
  data.write('RIFF', 0); data.writeUInt32LE(36 + length * 4, 4); data.write('WAVE', 8); data.write('fmt ', 12);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 4, 28); data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(length * 4, 40);
  let peak = 0;
  for (let i = 0; i < length; i += 1) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  for (let i = 0; i < length; i += 1) {
    // Scaled so the raw convolution comes out a little below the level that goes in (measured: 0.85×).
    data.writeInt16LE(Math.round((left[i] / peak) * 5900), 44 + i * 4);
    data.writeInt16LE(Math.round((right[i] / peak) * 5900), 46 + i * 4);
  }
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'mixet-reverb-ir-v2.wav');
  await fsp.writeFile(file, data);
  impulsePath = file;
  return file;
}
const STRETCH_TARGET = 'stretch';
async function buildPiece(timeline, filePath, t0, t1, workDir, kind = 'atempo', workRoot = workDir, firGain = '') {
  const tracks = timeline.tracks.filter(track => track.lifeEnd > t0 + 0.01 && track.lifeStart < t1);
  if (!tracks.length) return null;
  const reverbs = [];
  const inputs = [];
  const chains = [];
  const outs = [];
  for (const [n, track] of tracks.entries()) {
    const wallSeek = Math.max(0, t0 - track.lifeStart);
    const mediaSeek = mediaAtWall(track.pieces, wallSeek);
    const delayMs = Math.max(0, Math.round((track.lifeStart - t0) * 1000));
    const commands = automation(track, n, mediaSeek, wallSeek);
    // The command files are referred to by name: ffmpeg runs inside the work folder.
    const tempoFile = `tempo-${n}.txt`;
    const wallFile = `wall-${n}.txt`;
    await fsp.writeFile(path.join(workDir, tempoFile), (commands.tempo || `0.0000 atempo@t${n} tempo 1.0000;`).replaceAll(`${STRETCH_TARGET}@`, `${kind}@`).replaceAll('atempo@', `${kind}@`));
    await fsp.writeFile(path.join(workDir, wallFile), commands.wall);
    // Each track is decoded from its start and cut in the graph (not seeked with -ss): after a seek, an
    // MP3's encoder delay is no longer trimmed and the track would play 25 ms late against the grid,
    // which is measured on the decode from the start (as the track editor plays it).
    inputs.push('-t', fmt(track.end + 1), '-i', filePath(track.id));
    const effect = track.outgoing?.effect || 'none';
    const startRate = commands.tempo ? Number(commands.tempo.split('\n')[0].split(' ').pop().replace(';', '')) || 1 : 1;
    const init = commands.initial;
    // The track's audio from where this piece starts reading it; with a loop (A's outgoing transition),
    // the loop segment repeats from the transition start until the track ends, in place of what follows.
    const loop = track.outgoing?.loopSeconds > 0 ? { start: track.outgoing.aOut, length: track.outgoing.loopSeconds } : null;
    const remaining = Math.max(0.05, track.end - mediaSeek);
    if (loop && mediaSeek < loop.start + 0.001) {
      chains.push(`[${n}:a]aresample=44100,asetpts=N/SR/TB,asplit=2[pa${n}][pb${n}]`);
      chains.push(`[pa${n}]atrim=start=${fmt(mediaSeek)}:end=${fmt(loop.start)},asetpts=PTS-STARTPTS[pre${n}]`);
      chains.push(`[pb${n}]atrim=start=${fmt(loop.start)}:end=${fmt(loop.start + loop.length)},asetpts=PTS-STARTPTS,aloop=loop=-1:size=${Math.round(loop.length * 44100)}[lp${n}]`);
      chains.push(`[pre${n}][lp${n}]concat=n=2:v=0:a=1,atrim=end=${fmt(remaining)}[src${n}]`);
    } else if (loop) {
      const into = (mediaSeek - loop.start) % loop.length;
      chains.push(`[${n}:a]aresample=44100,asetpts=N/SR/TB,atrim=start=${fmt(loop.start)}:end=${fmt(loop.start + loop.length)},asetpts=PTS-STARTPTS,aloop=loop=-1:size=${Math.round(loop.length * 44100)},atrim=start=${fmt(into)},asetpts=PTS-STARTPTS,atrim=end=${fmt(remaining)}[src${n}]`);
    } else {
      chains.push(`[${n}:a]asetpts=N/SR/TB,atrim=start=${fmt(mediaSeek)},asetpts=PTS-STARTPTS[src${n}]`);
    }
    chains.push(`[src${n}]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asendcmd=f=${tempoFile},${stretchNode(kind, n, startRate)},`
      // The channel in mixer order: filter, EQ, volume. Effects are fed after the whole channel, like a
      // DJ mixer's post-fader send; their output does not go back through the fader, so echoes, delays
      // and reverb ring on when it closes.
      + `asendcmd=f=${wallFile},lowpass@lp${n}=f=${fmt(init.lp)},highpass@hp${n}=f=${fmt(init.hp)},`
      + `lowshelf@ls${n}=f=220:g=${fmt(init.low)},equalizer@eq${n}=f=1100:width_type=q:w=0.7:g=${fmt(init.mid)},highshelf@hs${n}=f=3500:g=${fmt(init.high)},`
      + `volume@v${n}=${fmt(init.v)},asplit=${effect === 'none' ? 1 : 2}[d${n}]${effect === 'none' ? '' : `[s${n}]`}`);
    chains.push(`[d${n}]adelay=delays=${delayMs}:all=1[o${n}]`);
    outs.push(`[o${n}]`);
    if (effect === 'echo') {
      const t = track.outgoing;
      // Repeats until they fade below hearing (1.5 %), like a mixer's echo with feedback; the tail is
      // padded so it rings out after the track has stopped.
      const taps = [];
      for (let k = 1; k <= 16; k += 1) {
        const level = 0.8 * t.effectFeedback ** (k - 1);
        if (k > 1 && (t.effectFeedback <= 0 || level < 0.015)) break;
        taps.push([k, level]);
      }
      const amount = t.effectAmount * 2;
      chains.push(`[s${n}]volume@e${n}=${fmt(init.echo)},apad=pad_dur=${fmt(t.effectTime * (taps.length + 1) + 1)},aecho=in_gain=0.0001:out_gain=1:delays=${taps.map(([k]) => Math.round(t.effectTime * 1000 * k)).join('|')}`
        + `:decays=${taps.map(([, level]) => fmt(level)).join('|')},volume=${fmt(amount)},adelay=delays=${delayMs}:all=1[x${n}]`);
      outs.push(`[x${n}]`);
    } else if (effect === 'reverb') {
      reverbs.push(n);
      chains.push(`[s${n}]volume@r${n}=${fmt(init.reverb)},apad=pad_dur=3.5[rs${n}]`);
      outs.push(`[x${n}]`);
    }
  }
  // Reverb: one impulse response input shared by the tracks that use it.
  if (reverbs.length) {
    const index = tracks.length;
    inputs.push('-i', await reverbImpulse(workRoot));
    chains.push(`[${index}:a]aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=${reverbs.length}${reverbs.map(n => `[ir${n}]`).join('')}`);
    for (const n of reverbs) {
      const track = tracks[n];
      const delayMs = Math.max(0, Math.round((track.lifeStart - t0) * 1000));
      // afir's "dry" is its input gain (the output is only the convolved, wet signal).
      chains.push(`[rs${n}][ir${n}]afir=dry=1:wet=1${firGain},volume=${fmt(0.9 * tracks[n].outgoing.effectAmount)},adelay=delays=${delayMs}:all=1[x${n}]`);
    }
  }
  const mix = outs.length > 1 ? `${outs.join('')}amix=inputs=${outs.length}:normalize=0:duration=longest:dropout_transition=0,` : `${outs[0]}`;
  const graph = `${chains.join(';\n')};\n${mix}${outs.length > 1 ? '' : 'anull,'}alimiter=limit=0.97:level=0,atrim=0:${fmt(Math.min(t1, timeline.total) - t0)}[out]`;
  if (process.env.MIXET_DEBUG_GRAPH) console.error('[mix graph]', inputs.join(' '), graph);
  return { inputs, graph };
}

/* The mix is rendered in blocks; a block ends where nothing is ringing: not inside a transition, nor in
   the 8 s after one (an echo or reverb tail would be cut where the next block starts afresh). */
function safeBoundary(timeline, time) {
  if (time >= timeline.total) return timeline.total;
  let at = time;
  for (let pass = 0; pass < 4; pass += 1) {
    const busy = timeline.tracks.find((track, index) => index > 0 && at > track.lifeStart - 0.5 && at < timeline.tracks[index - 1].lifeEnd + 8);
    if (!busy) break;
    const index = timeline.tracks.indexOf(busy);
    at = timeline.tracks[index - 1].lifeEnd + 8;
  }
  return Math.min(timeline.total, at);
}
// Streams the mix from timeline position `at` (seconds) as MP3 into `output` (an HTTP response).
// The pieces are rendered one after another into one encoder, so the stream has no gaps between them.
export async function streamMix({ timeline, at, filePath, ffmpegPath, workRoot, output, onError }) {
  const encoder = spawn(ffmpegPath, ['-v', 'error', '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1'],
    { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let closed = false;
  let renderer = null;
  // A stopped stream (seek, pause, page closed) must end its ffmpeg processes for good: on SIGTERM ffmpeg
  // exits gracefully and first flushes into its pipe, which nobody reads any more, so it would hang there
  // forever holding its memory. The pipes are closed first and the processes killed outright.
  const stop = () => {
    if (closed) return;
    closed = true;
    for (const child of [renderer, encoder]) {
      if (!child) continue;
      child.stdout?.unpipe();
      child.stdout?.destroy();
      child.stdin?.destroy();
      child.kill('SIGKILL');
    }
  };
  output.on('close', stop);
  output.on('error', stop);
  if (output.destroyed) stop();
  encoder.on('error', error => { onError?.(error); stop(); });
  encoder.stdin.on('error', () => {});
  encoder.stdout.pipe(output);
  const workDir = path.join(workRoot, `mix-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await fsp.mkdir(workDir, { recursive: true });
  try {
    for (let t0 = Math.max(0, at), t1; t0 < timeline.total && !closed; t0 = t1) {
      t1 = safeBoundary(timeline, Math.min(timeline.total, t0 + WINDOW_SECONDS));
      const piece = await buildPiece(timeline, filePath, t0, t1, workDir, await stretchFilter(ffmpegPath), workRoot, await afirGain(ffmpegPath));
      if (!piece) break;
      renderer = spawn(ffmpegPath, ['-v', 'error', ...piece.inputs, '-filter_complex', piece.graph, '-map', '[out]', '-f', 's16le', '-ar', '44100', '-ac', '2', 'pipe:1'],
        { cwd: workDir, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      renderer.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
      if (closed) { renderer.kill('SIGKILL'); break; }
      renderer.stdout.pipe(encoder.stdin, { end: false });
      const code = await new Promise(resolve => {
        renderer.once('close', resolve);
        renderer.once('error', () => resolve(-1));
      });
      renderer = null;
      if (code !== 0 && !closed) {
        onError?.(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `ffmpeg ${code}`));
        break;
      }
    }
  } finally {
    if (!closed) encoder.stdin.end();
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
