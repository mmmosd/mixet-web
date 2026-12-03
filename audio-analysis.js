import { spawn } from 'node:child_process';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];
// Camelot wheel colors (same hue for A/B of one number, B slightly lighter). Mirrored in public/app.js.
export const CAMELOT_COLORS = {
  '1A': '#3ee6c4', '1B': '#6af0d6', '2A': '#4ee07a', '2B': '#7aeb9c',
  '3A': '#8fe04a', '3B': '#aeea78', '4A': '#d9dd3c', '4B': '#e6e870',
  '5A': '#f5b942', '5B': '#f8cc74', '6A': '#f98a4b', '6B': '#fba878',
  '7A': '#f7595f', '7B': '#f9858a', '8A': '#f0569c', '8B': '#f483b8',
  '9A': '#d65ad6', '9B': '#e287e2', '10A': '#a66cf0', '10B': '#bf93f4',
  '11A': '#6f86f5', '11B': '#97a8f8', '12A': '#43b6f0', '12B': '#76caf4'
};

function runFfmpeg(filePath, ffmpegPath = 'ffmpeg', sampleRate = TEMPO_SAMPLE_RATE, onProgress = null, duration = 0) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', filePath, '-t', '600', '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'];
    const child = spawn(ffmpegPath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let bytes = 0;
    let errorText = '';
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (onProgress && duration > 0) onProgress(Math.min(1, bytes / (Math.min(duration, 600) * sampleRate * 4)));
      if (bytes > 120 * 1024 * 1024) {
        child.kill('SIGTERM');
        reject(new Error('분석할 음원이 너무 깁니다.'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-2000); });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0 || !bytes) return reject(new Error(errorText.trim() || 'FFmpeg에서 음원을 읽지 못했습니다.'));
      resolve(Buffer.concat(chunks));
    });
  });
}

function nextPowerOfTwo(value) {
  let result = 1;
  while (result < value) result <<= 1;
  return result;
}

function fft(real, imag) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imag[i], imag[j]] = [imag[j], imag[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = -2 * Math.PI / size;
    const stepR = Math.cos(angle);
    const stepI = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wr = 1;
      let wi = 0;
      for (let offset = 0; offset < half; offset += 1) {
        const even = start + offset;
        const odd = even + half;
        const tr = wr * real[odd] - wi * imag[odd];
        const ti = wr * imag[odd] + wi * real[odd];
        real[odd] = real[even] - tr;
        imag[odd] = imag[even] - ti;
        real[even] += tr;
        imag[even] += ti;
        const nextWr = wr * stepR - wi * stepI;
        wi = wr * stepI + wi * stepR;
        wr = nextWr;
      }
    }
  }
}

// ---------- Tempo ----------
// 1. Onset strength: log-compressed spectral flux over ~6 bands per octave, so hi-hats, snares, bass
//    notes and chords all contribute, not only kicks on the beat.
// 2. Periodicity: autocorrelation of the onset envelope, scored with its multiples (beat, bar).
// 3. Octave choice (x2, /2, x3/2, x2/3): beat-grid salience over the whole track plus a tempo prior.
// 4. Refinement: the period is fitted on the full track to a fraction of a BPM.
const TEMPO_SAMPLE_RATE = 22050;
const ONSET_FRAME = 1024;
const ONSET_HOP = 256;
// Search range (env BPM_MIN / BPM_MAX). Half-time trap at 150 and a ballad at 75 sound the same rhythmically;
// with this range the faster reading wins, which is the usual DJ convention.
const MIN_BPM = Number(process.env.BPM_MIN) || 75;
const MAX_BPM = Number(process.env.BPM_MAX) || 185;
const SNARE_GAIN = 0.0005;
const BACKBEAT_MARGIN = 0.05;

function onsetEnvelope(samples, sampleRate) {
  const size = ONSET_FRAME;
  const frames = Math.floor((samples.length - size) / ONSET_HOP) + 1;
  if (frames < 128) return null;
  const window = new Float64Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
  const bandOf = new Int16Array(size / 2).fill(-1);
  let bands = 0;
  for (let bin = 1; bin < size / 2; bin += 1) {
    const frequency = bin * sampleRate / size;
    if (frequency < 30 || frequency > 11000) continue;
    bandOf[bin] = Math.floor(6 * Math.log2(frequency / 30));
    bands = Math.max(bands, bandOf[bin] + 1);
  }
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const energy = new Float64Array(bands);
  const previous = new Float64Array(bands);
  const previousLinear = new Float64Array(bands);
  const envelope = new Float32Array(frames);
  // A snare or clap is broadband: it rises in the mid band and the high band at the same moment,
  // while a kick only rises low and a hi-hat only rises high.
  const bandRegion = new Uint8Array(bands);
  for (let band = 0; band < bands; band += 1) {
    const frequency = 30 * 2 ** ((band + 0.5) / 6);
    bandRegion[band] = frequency >= 200 && frequency <= 1000 ? 1 : frequency >= 1500 && frequency <= 6000 ? 2 : 0;
  }
  const snareEnvelope = new Float32Array(frames);
  // Loudness-independent snare gain: scale by the track RMS so quiet and loud masters behave the same.
  let squareSum = 0;
  for (let i = 0; i < samples.length; i += 1) squareSum += samples[i] * samples[i];
  const snareGain = SNARE_GAIN * (0.15 / Math.max(1e-4, Math.sqrt(squareSum / samples.length)));
  for (let frame = 0; frame < frames; frame += 1) {
    const start = frame * ONSET_HOP;
    for (let i = 0; i < size; i += 1) {
      real[i] = samples[start + i] * window[i];
      imag[i] = 0;
    }
    fft(real, imag);
    energy.fill(0);
    for (let bin = 1; bin < size / 2; bin += 1) {
      if (bandOf[bin] >= 0) energy[bandOf[bin]] += Math.hypot(real[bin], imag[bin]);
    }
    let flux = 0;
    let midFlux = 0;
    let highFlux = 0;
    for (let band = 0; band < bands; band += 1) {
      const value = Math.log1p(100 * energy[band]);
      const rise = frame > 0 ? Math.max(0, value - previous[band]) : 0;
      flux += rise;
      // Mild compression here, so faint leakage (hi-hat noise in the mid band) does not count as a hit.
      const linear = Math.log1p(snareGain * energy[band]);
      const linearRise = frame > 0 ? Math.max(0, linear - previousLinear[band]) : 0;
      previousLinear[band] = linear;
      if (bandRegion[band] === 1) midFlux += linearRise;
      else if (bandRegion[band] === 2) highFlux += linearRise;
      previous[band] = value;
    }
    envelope[frame] = flux;
    snareEnvelope[frame] = Math.sqrt(midFlux * highFlux);
  }
  return { full: normalizeEnvelope(envelope, sampleRate), snare: normalizeEnvelope(snareEnvelope, sampleRate) };
}

// Removes the slowly varying loudness so only note/drum onsets remain, then scales to unit deviation.
function normalizeEnvelope(envelope, sampleRate) {
  const frames = envelope.length;
  const radius = Math.round(0.4 * sampleRate / ONSET_HOP);
  const prefix = new Float64Array(frames + 1);
  for (let i = 0; i < frames; i += 1) prefix[i + 1] = prefix[i] + envelope[i];
  let sum = 0;
  let sumSquares = 0;
  const result = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const from = Math.max(0, i - radius);
    const to = Math.min(frames, i + radius + 1);
    const value = Math.max(0, envelope[i] - (prefix[to] - prefix[from]) / (to - from));
    result[i] = value;
    sum += value;
    sumSquares += value * value;
  }
  const mean = sum / frames;
  const deviation = Math.sqrt(Math.max(1e-12, sumSquares / frames - mean * mean));
  for (let i = 0; i < frames; i += 1) result[i] /= deviation;
  return result;
}

function autocorrelation(envelope, maxLag) {
  const n = nextPowerOfTwo(envelope.length * 2);
  const real = new Float64Array(n);
  const imag = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < envelope.length; i += 1) mean += envelope[i];
  mean /= envelope.length;
  for (let i = 0; i < envelope.length; i += 1) real[i] = envelope[i] - mean;
  fft(real, imag);
  for (let i = 0; i < n; i += 1) {
    real[i] = real[i] * real[i] + imag[i] * imag[i];
    imag[i] = 0;
  }
  fft(real, imag);
  const result = new Float64Array(maxLag + 2);
  const zero = real[0] / envelope.length || 1;
  for (let lag = 0; lag < result.length; lag += 1) {
    result[lag] = (real[lag] / Math.max(1, envelope.length - lag)) / zero;
  }
  return result;
}

function sampleAt(values, position) {
  if (position < 0 || position >= values.length - 1) return 0;
  const index = Math.floor(position);
  const fraction = position - index;
  return values[index] * (1 - fraction) + values[index + 1] * fraction;
}

// How strongly onsets line up on a beat grid of the given period: the best phase versus the average phase.
function gridSalience(envelope, period) {
  const steps = Math.max(8, Math.round(period));
  let best = 0;
  let total = 0;
  for (let step = 0; step < steps; step += 1) {
    const phase = (step / steps) * period;
    let sum = 0;
    let count = 0;
    for (let position = phase; position < envelope.length - 1; position += period) {
      const index = Math.round(position);
      sum += Math.max(envelope[index - 1] || 0, envelope[index], envelope[index + 1] || 0);
      count += 1;
    }
    const value = count ? sum / count : 0;
    best = Math.max(best, value);
    total += value;
  }
  return best - total / steps;
}

function tempoPrior(bpm) {
  const octaves = Math.log2(bpm / 120);
  return Math.exp(-0.5 * (octaves / 0.9) ** 2);
}

function estimateBpm(samples, sampleRate) {
  const envelopes = onsetEnvelope(samples, sampleRate);
  if (!envelopes) return null;
  const envelope = envelopes.full;
  const fps = sampleRate / ONSET_HOP;
  const maxLag = Math.ceil((fps * 60 / MIN_BPM) * 4) + 2;
  const acf = autocorrelation(envelope, Math.min(maxLag, envelope.length - 2));
  const periodicity = bpm => {
    const lag = fps * 60 / bpm;
    return sampleAt(acf, lag) + 0.5 * sampleAt(acf, 2 * lag) + 0.25 * sampleAt(acf, 4 * lag) + 0.25 * sampleAt(acf, lag / 2);
  };
  const snap = bpm => {
    let local = { bpm, score: periodicity(bpm) };
    for (let delta = -2; delta <= 2; delta += 0.05) {
      const score = periodicity(bpm + delta);
      if (score > local.score) local = { bpm: bpm + delta, score };
    }
    return local;
  };
  let peak = null;
  for (let bpm = 50; bpm <= 240; bpm += 0.1) {
    const score = periodicity(bpm);
    if (!peak || score > peak.score) peak = { bpm, score };
  }
  if (!peak || peak.score <= 0) return null;
  const candidates = [1, 2, 0.5, 4, 0.25, 1.5, 2 / 3, 4 / 3, 0.75]
    .map(ratio => peak.bpm * ratio)
    .filter(bpm => bpm >= MIN_BPM - 2 && bpm <= MAX_BPM + 2)
    .map(snap)
    .filter(item => item.bpm >= MIN_BPM && item.bpm <= MAX_BPM && item.score > 0)
    .map(item => ({ ...item, total: item.score * tempoPrior(item.bpm) }))
    .sort((a, b) => b.total - a.total);
  if (!candidates.length) return null;
  // Most music has its snare or clap on every second beat (the backbeat). For the right tempo the snare
  // band repeats every 2 beats but not every beat; hi-hats add to both lags equally and cancel out.
  // This decides between octave (x2, /2) and 3:4 alternatives whose periodicity scores are close.
  const snareAcf = autocorrelation(envelopes.snare, Math.min(maxLag, envelopes.snare.length - 2));
  const backbeat = bpm => {
    const beat = fps * 60 / bpm;
    return sampleAt(snareAcf, 2 * beat) - sampleAt(snareAcf, beat);
  };
  const first = candidates[0];
  const contenders = [first, ...candidates.slice(1).filter(item => item.total >= first.total * 0.8)];
  if (first.bpm * 2 <= MAX_BPM) contenders.push(snap(first.bpm * 2));
  if (first.bpm / 2 >= MIN_BPM) contenders.push(snap(first.bpm / 2));
  const scored = contenders.map(item => ({ ...item, backbeat: backbeat(item.bpm) }));
  const strongest = scored.reduce((best, item) => (item.backbeat > best.backbeat ? item : best));
  const chosen = strongest !== scored[0] && strongest.backbeat - scored[0].backbeat > BACKBEAT_MARGIN ? strongest : first;

  // Fine fit over the whole track: the period whose grid collects the most onset energy.
  let refined = chosen.bpm;
  let refinedScore = -Infinity;
  for (let delta = -0.6; delta <= 0.6; delta += 0.02) {
    const bpm = chosen.bpm + delta;
    const score = gridSalience(envelope, fps * 60 / bpm);
    if (score > refinedScore) { refinedScore = score; refined = bpm; }
  }
  // Produced music is almost always at a whole BPM.
  const rounded = Math.round(refined);
  return Math.abs(refined - rounded) <= 0.25 ? rounded : Math.round(refined * 10) / 10;
}

function estimateKey(samples, sampleRate) {
  const size = 4096;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const chroma = new Array(12).fill(0);
  const frames = Math.min(900, Math.floor((samples.length - size) / size) + 1);
  if (frames < 3) return null;
  const binNotes = new Int8Array(size / 2);
  const binWeights = new Float64Array(size / 2);
  for (let bin = 1; bin < size / 2; bin += 1) {
    const frequency = bin * sampleRate / size;
    if (frequency < 45 || frequency > 5000) continue;
    const midi = Math.round(69 + 12 * Math.log2(frequency / 440));
    binNotes[bin] = ((midi % 12) + 12) % 12;
    binWeights[bin] = 1 / Math.sqrt(frequency);
  }
  for (let frame = 0; frame < frames; frame += 1) {
    const start = frame * size;
    for (let i = 0; i < size; i += 1) {
      const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
      real[i] = samples[start + i] * window;
      imag[i] = 0;
    }
    fft(real, imag);
    for (let bin = 1; bin < size / 2; bin += 1) {
      const weight = binWeights[bin];
      if (!weight) continue;
      const magnitude = Math.hypot(real[bin], imag[bin]);
      chroma[binNotes[bin]] += magnitude * weight;
    }
  }
  const total = chroma.reduce((sum, value) => sum + value, 0);
  if (!total) return null;
  const normalized = chroma.map(value => value / total);
  let best = null;
  for (let root = 0; root < 12; root += 1) {
    for (const mode of ['major', 'minor']) {
      const profile = mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
      let dot = 0;
      let profileSum = 0;
      let chromaMean = 0;
      for (let i = 0; i < 12; i += 1) chromaMean += normalized[i];
      chromaMean /= 12;
      const profMean = profile.reduce((sum, value) => sum + value, 0) / 12;
      let a2 = 0;
      let b2 = 0;
      for (let i = 0; i < 12; i += 1) {
        const a = normalized[(i + root) % 12] - chromaMean;
        const b = profile[i] - profMean;
        dot += a * b;
        a2 += a * a;
        b2 += b * b;
      }
      const score = dot / Math.sqrt((a2 * b2) || 1);
      if (!best || score > best.score) best = { root, mode, score };
    }
  }
  if (!best) return null;
  const camelot = best.mode === 'major' ? CAMELOT_MAJOR[best.root] : CAMELOT_MINOR[best.root];
  return {
    key: `${NOTE_NAMES[best.root]} ${best.mode}`,
    camelot,
    color: CAMELOT_COLORS[camelot],
    confidence: Math.max(0, Math.min(1, best.score))
  };
}

const FLAT_TO_SHARP = { DB: 'C#', EB: 'D#', GB: 'F#', AB: 'G#', BB: 'A#', CB: 'B', FB: 'E', 'E#': 'F', 'B#': 'C' };

// Parses a key tag written by mixet or other software: "8A", "Am", "A minor", "C#m", "Dbmaj".
export function parseKey(text) {
  const value = String(text || '').trim();
  const camelot = value.match(/^0?(1[0-2]|[1-9])\s*([AB])$/i);
  if (camelot) {
    const code = `${Number(camelot[1])}${camelot[2].toUpperCase()}`;
    const list = code.endsWith('A') ? CAMELOT_MINOR : CAMELOT_MAJOR;
    const root = list.indexOf(code);
    return { camelot: code, key: `${NOTE_NAMES[root]} ${code.endsWith('A') ? 'minor' : 'major'}` };
  }
  const musical = value.match(/^([A-Ga-g])\s*([#♯b♭]?)\s*(m|min|minor|maj|major)?$/i);
  if (!musical) return null;
  let note = musical[1].toUpperCase() + (musical[2] === '♯' ? '#' : musical[2] === '♭' ? 'b' : musical[2].toLowerCase());
  note = FLAT_TO_SHARP[note.toUpperCase()] || note.toUpperCase().replace('B', (match, offset) => offset ? 'b' : match);
  const root = NOTE_NAMES.indexOf(note);
  if (root < 0) return null;
  const minor = /^m(in(or)?)?$/i.test(musical[3] || '') && musical[3] !== 'M';
  return { camelot: (minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[root], key: `${NOTE_NAMES[root]} ${minor ? 'minor' : 'major'}` };
}
// "A minor" -> "Am", "C# major" -> "C#" (the usual TKEY notation).
export function shortKeyName(key) {
  const match = String(key || '').match(/^([A-G]#?) (major|minor)$/);
  return match ? `${match[1]}${match[2] === 'minor' ? 'm' : ''}` : '';
}

export const ANALYSIS_VERSION = 3;

/* Energy of a track on a 1–10 scale (how driving it feels on a dance floor), from what can be measured
   without a trained model:
   - loudness of its loud parts (75th percentile of 0.4 s RMS, in dBFS): loud club masters reach −2 dBFS
     (mono sum), quiet or acoustic ones −18;
   - punch: how much the short-term level rises from one 23 ms frame to the next (drums, plucks);
   - brightness: the level of the signal's slope against its level (hi-hats, noise, distortion);
   - drive: the share of the track that stays within 6 dB of its loud parts (no long quiet breaks);
   - tempo (faster feels more energetic, 85 → 145 BPM).
   Each is scaled to 0–1 and weighted; the result is spread over 1–10. Scales were set on a club library
   (bass/EDM remixes 7–8, house and intros 5–6). */
export function trackEnergy(samples, sampleRate, bpm = 0) {
  const clamp = value => Math.max(0, Math.min(1, value));
  const block = Math.round(0.4 * sampleRate);
  const blocks = [];
  for (let start = 0; start + block <= samples.length; start += block) {
    let sum = 0;
    for (let i = start; i < start + block; i += 1) sum += samples[i] * samples[i];
    const db = 10 * Math.log10(sum / block + 1e-12);
    if (db > -60) blocks.push(db);
  }
  if (blocks.length < 10) return null;
  const sorted = [...blocks].sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.75)];
  const drive = blocks.filter(db => db >= loud - 6).length / blocks.length;
  const frame = 512;
  let punch = 0;
  let level = 0;
  let slope = 0;
  let frames = 0;
  let previous = null;
  for (let start = 1; start + frame <= samples.length; start += frame) {
    let sum = 0;
    let diff = 0;
    for (let i = start; i < start + frame; i += 1) {
      sum += samples[i] * samples[i];
      const d = samples[i] - samples[i - 1];
      diff += d * d;
    }
    const rms = Math.sqrt(sum / frame);
    if (rms < 1e-3) { previous = null; continue; }
    const db = 20 * Math.log10(rms);
    if (previous !== null) punch += Math.max(0, db - previous);
    previous = db;
    level += rms;
    slope += Math.sqrt(diff / frame);
    frames += 1;
  }
  if (!frames) return null;
  const parts = {
    loud: clamp((loud + 18) / 16),
    punch: clamp((punch / frames - 0.4) / 1.4),
    bright: clamp(((slope / level) - 0.1) / 0.45),
    drive: clamp((drive - 0.5) / 0.45),
    tempo: clamp(((Number(bpm) || 120) - 85) / 60)
  };
  const score = 0.3 * parts.loud + 0.22 * parts.punch + 0.18 * parts.bright + 0.14 * parts.drive + 0.16 * parts.tempo;
  return { energy: energyFromScore(score), score: Math.round(score * 10000) / 10000, parts };
}
/* Score (0–1) → energy 1–10. Since 4.33 the scale starts higher and climbs slowly: mastered club tracks
   land around 4–7 and only the hardest reach 8–10 (before, nearly every club track read 6–8). */
export const ENERGY_VERSION = 2;
export function energyFromScore(score) {
  const t = Math.max(0, Math.min(1, (Number(score) - 0.42) / 0.45));
  return Math.max(1, Math.min(10, Math.round(1 + 9 * t ** 1.3)));
}
// Only the energy (tracks analysed before it existed, or whose BPM and key came from their tags).
export async function analyzeEnergy(filePath, { ffmpegPath = 'ffmpeg', onProgress = null, duration = 0, bpm = 0 } = {}) {
  const sampleRate = 11025;
  const buffer = await runFfmpeg(filePath, ffmpegPath, sampleRate, onProgress, duration);
  const samples = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
  return trackEnergy(samples, sampleRate, bpm);
}

export async function analyzeAudioFile(filePath, { ffmpegPath = 'ffmpeg', onProgress = null, duration = 0 } = {}) {
  // Decoding is most of the work: it reports 0–80 %, the tempo and key estimate the rest.
  const buffer = await runFfmpeg(filePath, ffmpegPath, TEMPO_SAMPLE_RATE, onProgress && (fraction => onProgress(fraction * 0.8)), duration);
  const samples = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
  const bpm = estimateBpm(samples, TEMPO_SAMPLE_RATE);
  // Key detection works at half the rate (pairwise average = simple low-pass + decimation).
  const keySamples = new Float32Array(Math.floor(samples.length / 2));
  for (let i = 0; i < keySamples.length; i += 1) keySamples[i] = (samples[2 * i] + samples[2 * i + 1]) / 2;
  const keyData = estimateKey(keySamples, TEMPO_SAMPLE_RATE / 2);
  return {
    bpm,
    ...(() => { const result = trackEnergy(keySamples, TEMPO_SAMPLE_RATE / 2, bpm); return { energy: result?.energy ?? null, energyScore: result?.score ?? null, energyVersion: ENERGY_VERSION }; })(),
    key: keyData?.key || null,
    camelot: keyData?.camelot || null,
    keyColor: keyData?.color || null,
    keyConfidence: keyData?.confidence ?? null,
    analyzedAt: new Date().toISOString(),
    algorithmVersion: ANALYSIS_VERSION
  };
}
