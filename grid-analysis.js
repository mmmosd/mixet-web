// Precise beat grid (and optional phrase) analysis, for mix mode, hot cue mode and Serato / rekordbox
// export. Slower than the regular analysis but much more exact:
//
// 1. Onsets: spectral flux of a 1024-point FFT every 128 samples at 22050 Hz (about 5.8 ms), on
//    log-compressed magnitudes with the low end (kick) weighted up.
// 2. Tempo: the onset envelope is "folded" at every candidate beat length around the given BPM (which
//    already decided between half and double tempo); the best candidate is refined to 0.001 BPM.
// 3. Beats: dynamic-programming beat tracking (Ellis 2007) follows every single beat, and each beat is
//    moved onto the real attack in a 1 ms energy envelope.
// 4. Grid: a least-squares line through the beats gives the tempo and phase. If the beats drift away
//    from one straight line (live drummers, older records), the grid is split into several markers.
// 5. Bars: the downbeat ("1") is the beat position where harmony and bass change most.
// 6. Phrases (optional): 8-bar blocks compared by loudness, bass, brightness and harmony; similar
//    neighbours merge into longer phrases, which are labelled intro, build-up, drop, break, outro.
import { spawn } from 'node:child_process';
import { detectBeats, beatThisReady } from './beat-this.js';
import fs from 'node:fs';

export const GRID_MODEL_VERSION = 21;
const RATE = 22050;
const FFT = 1024;
const HOP = 128;
const FPS = RATE / HOP;
const MS = 22; // samples per millisecond bucket (about 1 ms)

/* ---------- FFT (radix 2, in place) ---------- */
function makeFft(size) {
  const levels = Math.log2(size);
  const reverse = new Uint32Array(size);
  for (let index = 0; index < size; index += 1) {
    let value = index;
    let result = 0;
    for (let bit = 0; bit < levels; bit += 1) {
      result = (result << 1) | (value & 1);
      value >>= 1;
    }
    reverse[index] = result;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index += 1) {
    cos[index] = Math.cos((2 * Math.PI * index) / size);
    sin[index] = Math.sin((2 * Math.PI * index) / size);
  }
  return (re, im) => {
    for (let index = 0; index < size; index += 1) {
      const target = reverse[index];
      if (target > index) {
        [re[index], re[target]] = [re[target], re[index]];
        [im[index], im[target]] = [im[target], im[index]];
      }
    }
    for (let half = 1; half < size; half <<= 1) {
      const step = size / (half * 2);
      for (let start = 0; start < size; start += half * 2) {
        for (let k = 0; k < half; k += 1) {
          const wr = cos[k * step];
          const wi = -sin[k * step];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  };
}

/* ---------- Decoding and features ---------- */
function decodeFeatures(filePath, ffmpegPath, timeoutMs, onProgress = null, duration = 0, keepSamples = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-v', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const fft = makeFft(FFT);
    const window = new Float64Array(FFT);
    for (let index = 0; index < FFT; index += 1) window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (FFT - 1));
    const binHz = RATE / FFT;
    const bins = FFT / 2;
    // Bin weights for the flux: kick/bass region counts double.
    const weight = new Float64Array(bins);
    for (let bin = 1; bin < bins; bin += 1) weight[bin] = bin * binHz < 160 ? 2 : bin * binHz < 2000 ? 1 : 0.6;
    // Pitch class of each bin between 80 Hz and 2 kHz (for harmony changes).
    const pitchClass = new Int8Array(bins).fill(-1);
    for (let bin = 1; bin < bins; bin += 1) {
      const hz = bin * binHz;
      if (hz >= 80 && hz <= 2000) pitchClass[bin] = ((Math.round(12 * Math.log2(hz / 440)) % 12) + 12 + 9) % 12;
    }
    const ring = new Float64Array(FFT);
    let ringFill = 0;
    let sinceHop = 0;
    const re = new Float64Array(FFT);
    const im = new Float64Array(FFT);
    let previous = new Float64Array(bins);
    const flux = [];
    const lowFlux = [];
    const bandLow = [];
    const bandMid = [];
    const bandHigh = [];
    const chroma = [];
    const attack = []; // 1 ms energy of the signal (for exact beat placement)
    const lowAttack = []; // 1 ms energy below about 150 Hz
    let msEnergy = 0;
    let msLow = 0;
    let msCount = 0;
    let sampleCount = 0;
    let msBoundary = Math.round(RATE / 1000);
    let lp = 0;
    let lp2 = 0;
    const lpCoef = Math.exp((-2 * Math.PI * 150) / RATE);
    let carry = Buffer.alloc(0);
    const frame = () => {
      for (let index = 0; index < FFT; index += 1) {
        re[index] = ring[(ringFill + index) % FFT] * window[index];
        im[index] = 0;
      }
      fft(re, im);
      const magnitude = new Float64Array(bins);
      let total = 0;
      let low = 0;
      let low2 = 0;
      let mid = 0;
      let high = 0;
      const pcs = new Float64Array(12);
      for (let bin = 1; bin < bins; bin += 1) {
        const power = re[bin] * re[bin] + im[bin] * im[bin];
        const value = Math.log1p(1000 * Math.sqrt(power));
        magnitude[bin] = value;
        const rise = value - previous[bin];
        if (rise > 0) {
          total += rise * weight[bin];
          if (bin * binHz < 160) low += rise;
        }
        const hz = bin * binHz;
        if (hz < 150) low2 += power;
        else if (hz < 2000) mid += power;
        else high += power;
        if (pitchClass[bin] >= 0) pcs[pitchClass[bin]] += Math.sqrt(power);
      }
      previous = magnitude;
      flux.push(total);
      lowFlux.push(low);
      bandLow.push(Math.sqrt(low2));
      bandMid.push(Math.sqrt(mid));
      bandHigh.push(Math.sqrt(high));
      chroma.push(pcs);
    };
    let decoded = 0;
    // The samples themselves, when kept (the neural beat tracker of the accuracy mode runs on them).
    let samples = keepSamples ? new Float32Array(Math.max(RATE * 10, Math.ceil((duration || 60) * RATE * 1.05))) : null;
    let sampleTotal = 0;
    child.stdout.on('data', chunk => {
      decoded += chunk.length;
      if (onProgress && duration > 0) onProgress(Math.min(1, decoded / (duration * RATE * 2)));
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 2);
      for (let offset = 0; offset < usable; offset += 2) {
        const sample = data.readInt16LE(offset) / 32768;
        if (samples) {
          if (sampleTotal >= samples.length) {
            const grown = new Float32Array(Math.ceil(samples.length * 1.5));
            grown.set(samples);
            samples = grown;
          }
          samples[sampleTotal++] = sample;
        }
        ring[ringFill] = sample;
        ringFill = (ringFill + 1) % FFT;
        sinceHop += 1;
        if (sinceHop === HOP) {
          sinceHop = 0;
          frame();
        }
        lp = (1 - lpCoef) * sample + lpCoef * lp;
        lp2 = (1 - lpCoef) * lp + lpCoef * lp2;
        msEnergy += sample * sample;
        msLow += lp2 * lp2;
        msCount += 1;
        sampleCount += 1;
        // Exactly 1 ms per entry: 22050 Hz is not a whole number of samples per ms, so the boundary is
        // computed from the running sample count (a fixed 22 samples would drift 2.3 ms per second).
        if (sampleCount >= msBoundary) {
          msBoundary = Math.round(((attack.length + 2) * RATE) / 1000);
          attack.push(msEnergy);
          lowAttack.push(msLow);
          msEnergy = 0;
          msLow = 0;
          msCount = 0;
        }
      }
      carry = data.subarray(usable);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 && !flux.length) return reject(new Error('정밀 분석을 위해 음원을 읽지 못했습니다.'));
      resolve({ flux, lowFlux, bandLow, bandMid, bandHigh, chroma, attack, lowAttack, duration: (flux.length * HOP) / RATE, samples: samples ? samples.subarray(0, sampleTotal) : null });
    });
  });
}

/* ---------- Tempo ---------- */
// Onset strength with the local average removed (so steady loud parts do not count as onsets).
function onsetEnvelope(flux) {
  const length = flux.length;
  const out = new Float64Array(length);
  const half = Math.round(FPS * 0.25);
  let sum = 0;
  let count = 0;
  for (let index = 0; index < Math.min(length, half); index += 1) { sum += flux[index]; count += 1; }
  for (let index = 0; index < length; index += 1) {
    if (index + half < length) { sum += flux[index + half]; count += 1; }
    if (index - half - 1 >= 0) { sum -= flux[index - half - 1]; count -= 1; }
    out[index] = Math.max(0, flux[index] - sum / count);
  }
  let peak = 0;
  for (const value of out) peak = Math.max(peak, value);
  if (peak > 0) for (let index = 0; index < length; index += 1) out[index] /= peak;
  return out;
}
const BINS = 96;
function fold(envelope, period, histogram) {
  histogram.fill(0);
  let phase = 0;
  for (let index = 0; index < envelope.length; index += 1) {
    histogram[Math.floor((phase / period) * BINS) % BINS] += envelope[index];
    phase += 1;
    if (phase >= period) phase -= period;
  }
  let best = -Infinity;
  let total = 0;
  for (let bin = 0; bin < BINS; bin += 1) {
    total += histogram[bin];
    const smoothed = histogram[(bin + BINS - 1) % BINS] * 0.5 + histogram[bin] + histogram[(bin + 1) % BINS] * 0.5;
    if (smoothed > best) best = smoothed;
  }
  return best - (total / BINS) * 2;
}
function refineTempo(envelope, hint) {
  const histogram = new Float64Array(BINS);
  const search = (from, to, step) => {
    const scores = [];
    for (let bpm = from; bpm <= to + 1e-9; bpm += step) scores.push({ bpm, score: fold(envelope, (FPS * 60) / bpm, histogram) });
    return scores;
  };
  const best = scores => scores.reduce((a, b) => (b.score > a.score ? b : a));
  let center = hint;
  if (!(center > 0)) {
    // No estimate: coarse search in the usual DJ range, then counted like DJ software does (87.5–175 BPM:
    // drum & bass is 174, not 87).
    center = best(search(70, 180, 0.5)).bpm;
    if (center < 87.5) center *= 2;
  }
  const long = envelope.length > FPS * 900;
  center = best(search(center * 0.97, center * 1.03, long ? 0.05 : 0.02)).bpm;
  const fine = search(center - 0.05, center + 0.05, 0.002);
  const top = fine.indexOf(best(fine));
  // Parabola through the best score and its neighbours.
  if (top > 0 && top < fine.length - 1) {
    const [a, b, c] = [fine[top - 1].score, fine[top].score, fine[top + 1].score];
    const denominator = a - 2 * b + c;
    if (denominator < 0) return fine[top].bpm + (0.002 * 0.5 * (a - c)) / denominator;
  }
  return fine[top].bpm;
}

/* ---------- Beat tracking and grid fit ---------- */
// `period` (in frames) is one number, or one per frame for music whose tempo changes.
function trackBeats(envelope, period) {
  const length = envelope.length;
  const score = new Float64Array(length);
  const back = new Int32Array(length).fill(-1);
  const tightness = 100;
  const periodAt = typeof period === 'number' ? () => period : t => period[Math.min(period.length - 1, t)];
  for (let t = 0; t < length; t += 1) {
    let best = 0;
    let from = -1;
    const here = periodAt(t);
    const low = Math.round(here * 0.5);
    const high = Math.round(here * 2);
    for (let prev = t - high; prev <= t - low; prev += 1) {
      if (prev < 0) continue;
      const gap = Math.log((t - prev) / here);
      const value = score[prev] - tightness * gap * gap;
      if (value > best) {
        best = value;
        from = prev;
      }
    }
    score[t] = envelope[t] + best;
    back[t] = from;
  }
  // Last beat: the best score within the final period.
  let end = length - 1;
  for (let t = Math.max(0, length - Math.round(periodAt(length - 1))); t < length; t += 1) if (score[t] > score[end]) end = t;
  const beats = [];
  for (let t = end; t >= 0; t = back[t]) beats.push(t);
  return beats.reverse();
}
// Moves a beat (in seconds) onto its attack: the loudest point within 30 ms is found in the 1 ms energy,
// then the attack is where the sound first reached 15 % of that peak (searching back from it). Beats
// without a clear attack (no peak above the surrounding level) keep their tracked time.
function snapToAttack(time, envelope) {
  const centre = Math.round(time * 1000);
  const from = Math.max(1, centre - 60);
  const to = Math.min(envelope.length - 1, centre + 60);
  if (to <= from) return { time, strength: 0 };
  let peakAt = from;
  for (let ms = from; ms <= to; ms += 1) if (envelope[ms] > envelope[peakAt]) peakAt = ms;
  let floor = Infinity;
  for (let ms = Math.max(0, from - 40); ms < from; ms += 1) floor = Math.min(floor, envelope[ms]);
  if (!Number.isFinite(floor)) floor = 0;
  const peak = envelope[peakAt];
  if (peak <= floor * 2) return { time, strength: 0 };
  const level = floor + (peak - floor) * 0.15;
  // Searching back from the peak, short dips are stepped over: a low note's energy drops at every zero
  // crossing (every few ms for a kick), which is not the start of the sound.
  let ms = peakAt;
  const above = at => {
    for (let back = 1; back <= 8; back += 1) if (at - back >= 0 && envelope[at - back] >= level) return at - back;
    return -1;
  };
  for (let next = above(ms); next >= 0 && next > from - 30; next = above(ms)) ms = next;
  return { time: ms / 1000, strength: Math.log(peak / Math.max(1e-12, floor)) };
}
function fitLine(points) {
  const n = points.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of points) {
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }
  const slope = (n * sxy - sx * sy) / Math.max(1e-12, n * sxx - sx * sx);
  return { slope, intercept: (sy - slope * sx) / n };
}
// Robust fit: drops beats far from the line (fills, breaks without drums) and fits again.
function robustFit(points) {
  let kept = points;
  let line = fitLine(kept);
  for (let round = 0; round < 4; round += 1) {
    const residuals = kept.map(([x, y]) => Math.abs(y - (line.intercept + line.slope * x)));
    const sorted = [...residuals].sort((a, b) => a - b);
    const limit = Math.max(0.012, sorted[Math.floor(sorted.length * 0.8)] * 2.5);
    const next = kept.filter((_, index) => residuals[index] <= limit);
    if (next.length === kept.length || next.length < 8) break;
    kept = next;
    line = fitLine(kept);
  }
  const residuals = kept.map(([x, y]) => Math.abs(y - (line.intercept + line.slope * x)));
  const rms = Math.sqrt(residuals.reduce((sum, value) => sum + value * value, 0) / Math.max(1, residuals.length));
  return { ...line, rms, used: kept.length };
}

/* ---------- Downbeat ---------- */
function cosineDistance(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    na += a[index] * a[index];
    nb += b[index] * b[index];
  }
  return na && nb ? 1 - dot / Math.sqrt(na * nb) : 0;
}
function beatFeatures(features, beatTimes) {
  const frames = beatTimes.map(time => Math.round(time * FPS));
  const out = [];
  for (let index = 0; index < frames.length - 1; index += 1) {
    const from = Math.max(0, frames[index]);
    const to = Math.min(features.flux.length, Math.max(from + 1, frames[index + 1]));
    const pcs = new Float64Array(12);
    let low = 0;
    let mid = 0;
    let high = 0;
    let flux = 0;
    for (let frame = from; frame < to; frame += 1) {
      for (let pc = 0; pc < 12; pc += 1) pcs[pc] += features.chroma[frame][pc];
      low += features.bandLow[frame];
      mid += features.bandMid[frame];
      high += features.bandHigh[frame];
      flux += features.flux[frame];
    }
    const count = Math.max(1, to - from);
    // Snare / clap on this beat: how much the mid band jumps at the beat (60 ms after against 60 ms before).
    const span = Math.max(2, Math.round(FPS * 0.06));
    let after = 0;
    let before = 0;
    for (let frame = from; frame < Math.min(features.bandMid.length, from + span); frame += 1) after += features.bandMid[frame] + 0.5 * features.bandHigh[frame];
    for (let frame = Math.max(0, from - span); frame < from; frame += 1) before += features.bandMid[frame] + 0.5 * features.bandHigh[frame];
    // Kick on this beat (for phrases): how far the low-band attack at the beat stands out from the rest of
    // the beat (its median), so a kick counts over a bass line as well as out of silence.
    const kick = Math.max(...[-2, -1, 0, 1, 2].map(d => features.lowFlux[from + d] || 0));
    const rest = [];
    for (let frame = from + 4; frame < to - 2; frame += 1) rest.push(features.lowFlux[frame] || 0);
    rest.sort((a, b) => a - b);
    const base = rest.length ? rest[Math.floor(rest.length / 2)] : 0;
    out.push({ chroma: pcs, low: low / count, mid: mid / count, high: high / count, flux: flux / count, kick, kickness: kick / (base + 0.5),
      snare: Math.log((after + 1e-9) / (before + 1e-9)) });
  }
  return out;
}
// Which of the four beat positions is the bar start: where harmony and bass change most, and where
// the kick is strongest.
/* Which beat of four starts the bar (0-3, counted from the first beat of the grid). Three cues, each
   turned into a z-score over the four candidates so none dominates by its scale:
   - harmony: chords change on bar lines (chroma of the bar before against the bar after);
   - sections: new parts start on the first bar of a phrase (energy of the two bars before against the
     two bars after, in the three bands), so big changes count most;
   - backbeat: the snare or clap lands on beats 2 and 4 (it tells 1/3 from 2/4).
   - kick: in drum & bass, breaks and half-time the kick is on beat 1 but not on every beat.
   The bass coming in harder is kept as a small extra cue. */
function findDownbeat(beats) {
  const n = beats.length;
  if (n < 16) return { index: 0, margin: 0, entryDecisive: false };
  const mean = (from, to, pick) => {
    let sum = 0;
    let count = 0;
    for (let i = Math.max(0, from); i < Math.min(n, to); i += 1) { sum += pick(beats[i]); count += 1; }
    return count ? sum / count : 0;
  };
  const chromaOf = (from, to) => {
    const sum = new Float64Array(12);
    for (let i = Math.max(0, from); i < Math.min(n, to); i += 1) for (let pc = 0; pc < 12; pc += 1) sum[pc] += beats[i].chroma[pc];
    return sum;
  };
  const scale = { low: mean(0, n, b => b.low) || 1, mid: mean(0, n, b => b.mid) || 1, high: mean(0, n, b => b.high) || 1 };
  const harmony = [0, 0, 0, 0];
  const sections = [0, 0, 0, 0];
  const backbeat = [0, 0, 0, 0];
  const bass = [0, 0, 0, 0];
  const kicks = [0, 0, 0, 0];
  const kickScale = mean(0, n, b => b.kick) || 1;
  for (let i = 4; i < n - 4; i += 1) {
    const o = i % 4;
    harmony[o] += cosineDistance(chromaOf(i - 4, i), chromaOf(i, i + 4));
    // Section changes are measured away from the track's edges (where the windows are cut off and the
    // start of the audio itself would look like a change).
    let change = 0;
    for (const band of i >= 8 && i <= n - 8 ? ['low', 'mid', 'high'] : []) {
      const before = mean(i - 8, i, b => b[band]) / scale[band];
      const after = mean(i, i + 8, b => b[band]) / scale[band];
      change += Math.abs(Math.log((after + 0.05) / (before + 0.05)));
    }
    // Only real section changes count (a part entering or leaving), not a loop's small variations.
    if (change > 0.25) sections[o] += change * change;
    bass[o] += Math.max(0, beats[i].low - beats[i - 1].low) / scale.low;
    // Kick on the beat: in drum & bass, breaks and half-time it is on beat 1 but not on every beat.
    kicks[o] += beats[i].kick / kickScale;
    // Bar starting at i: snares on i+1 and i+3, not on i and i+2.
    backbeat[o] += (beats[i + 1].snare + beats[i + 3].snare - beats[i].snare - beats[i + 2].snare) / 2;
  }
  /* Entries: where the bass (or the whole mix) comes in or drops out hardest, a drop or a break, is the
     first beat of a bar in practically all dance music. The largest such changes are found (8 beats
     after against 8 before), each placed on the exact beat where the level jumps, and vote. Unlike
     the sections cue above, which sums every window and so smears a change over the beats around
     it, this looks at a handful of clear moments. */
  const entries = [0, 0, 0, 0];
  const levelOf = beat => ({ low: beat.low / scale.low, all: (beat.low / scale.low + beat.mid / scale.mid + beat.high / scale.high) / 3 });
  const levels = beats.map(levelOf);
  const changeAt = [];
  for (let i = 8; i < n - 8; i += 1) {
    let lowBefore = 0, lowAfter = 0, allBefore = 0, allAfter = 0;
    for (let k = 1; k <= 8; k += 1) {
      lowBefore += levels[i - k].low; allBefore += levels[i - k].all;
      lowAfter += levels[i + k - 1].low; allAfter += levels[i + k - 1].all;
    }
    changeAt.push({ i, value: Math.abs(Math.log((lowAfter + 0.4) / (lowBefore + 0.4))) + 0.5 * Math.abs(Math.log((allAfter + 0.4) / (allBefore + 0.4))) });
  }
  const peaks = changeAt.filter((item, k) => item.value > 0.35 && changeAt.slice(Math.max(0, k - 4), k + 5).every(other => other.value <= item.value))
    .sort((a, b) => b.value - a.value).slice(0, 8);
  for (const peak of peaks) {
    // The beat (within 2) where the level steps most from one beat to the next.
    let at = peak.i;
    let step = -1;
    for (let j = Math.max(1, peak.i - 2); j <= Math.min(n - 1, peak.i + 2); j += 1) {
      const jump = Math.abs(Math.log((levels[j].low + 0.1) / (levels[j - 1].low + 0.1))) + Math.abs(Math.log((levels[j].all + 0.1) / (levels[j - 1].all + 0.1)));
      if (jump > step) { step = jump; at = j; }
    }
    entries[at % 4] += peak.value;
  }
  const entryTotal = entries.reduce((a, b) => a + b, 0);
  // Decisive when the clear changes mostly agree: then it outweighs the subtler cues.
  const entryWeight = entryTotal >= 0.8 && Math.max(...entries) >= 0.6 * entryTotal ? 2.5 : Math.min(1, entryTotal / 0.8) * 0.8;
  const z = values => {
    const m = values.reduce((a, b) => a + b, 0) / 4;
    const sd = Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / 4);
    return values.map(value => (sd > 1e-9 ? (value - m) / sd : 0));
  };
  // A cue that barely differs between the candidates (a loop without chord or section changes) says
  // nothing; z-scores would blow its noise up, so each cue is weighted by how clearly it separates them.
  const spread = values => Math.max(...values) - Math.min(...values);
  const relative = values => spread(values) / (values.reduce((a, b) => a + Math.abs(b), 0) / 4 + 1e-9);
  const count = Math.max(1, n - 8) / 4;
  const weights = {
    harmony: Math.min(1, spread(harmony) / 0.1),
    sections: Math.min(1, spread(sections) / 0.3),
    backbeat: Math.min(1, spread(backbeat) / count / 0.15),
    bass: Math.min(1, spread(bass) / count / 0.1),
    kicks: Math.min(1, relative(kicks) / 0.6)
  };
  const [zh, zs, zb, zl, zk, ze] = [z(harmony), z(sections), z(backbeat), z(bass), z(kicks), z(entries)];
  let best = 0;
  let bestScore = -Infinity;
  const scores = [];
  for (let o = 0; o < 4; o += 1) {
    const score = weights.harmony * zh[o] + weights.sections * zs[o] + 0.8 * weights.backbeat * zb[o] + 0.3 * weights.bass * zl[o] + 0.6 * weights.kicks * zk[o] + entryWeight * ze[o];
    scores.push(score);
    if (score > bestScore) { bestScore = score; best = o; }
  }
  const second = [...scores].sort((x, y) => y - x)[1];
  return { index: best, margin: Number.isFinite(second) ? bestScore - second : 0, entryDecisive: entryWeight >= 2.5 };
}

/* ---------- vynull-style grid conventions ----------
   Two rules from vynull (github.com/vynulldev/vynull, analysis/bpm.go), whose grid is calibrated against
   rekordbox's grids; written here in JavaScript after its logic.

   Bar 1: rekordbox counts bars from the start of the track: beat 1 is the first beat of the grid, unless
   that beat is nearly silent (under 10 % of the strongest of the first eight beats' onsets, or under 5 %
   of their loudness) and one of
   the next three is strong (70 % of it); then that one. A track that starts at full level keeps its first
   beat. (vynull measured 87.5 % agreement with rekordbox's beat 1 this way, against 86.7 % for the first
   beat alone.) */
function startDownbeat(features, envelope, beatTimes) {
  if (!beatTimes.length) return 0;
  // Starts at full level: the first 10 ms already loud (RMS of the 1 ms energies, ~22 samples each).
  let head = 0;
  for (let ms = 0; ms < 10 && ms < features.attack.length; ms += 1) head += features.attack[ms];
  if (Math.sqrt(head / (10 * RATE / 1000)) > 0.006) return 0;
  const strength = beatTimes.slice(0, 8).map(time => {
    const frame = Math.round(time * FPS);
    let best = 0;
    for (let k = frame - 2; k <= frame + 2; k += 1) if (k >= 0 && k < envelope.length && envelope[k] > best) best = envelope[k];
    return best;
  });
  const strongest = Math.max(...strength);
  if (!(strongest > 0)) return 0;
  // Silent: little onset, or little sound at all in the half beat after it (a beat placed before the
  // music begins).
  const beat = beatTimes.length > 1 ? beatTimes[1] - beatTimes[0] : 0.5;
  const level = time => {
    let sum = 0;
    const from = Math.max(0, Math.round(time * 1000));
    const to = Math.min(features.attack.length, from + Math.round(beat * 500));
    for (let ms = from; ms < to; ms += 1) sum += features.attack[ms];
    return sum / Math.max(1, to - from);
  };
  const loudest = Math.max(...beatTimes.slice(1, 8).map(level));
  const silent = strength[0] < 0.1 * strongest || level(beatTimes[0]) < 0.05 * loudest;
  if (!silent) return 0;
  for (let k = 1; k < Math.min(4, strength.length); k += 1) if (strength[k] >= 0.7 * strongest) return k;
  return 0;
}
/* BPM snap: dance music is made at whole BPM almost without exception. How well a tempo carries the whole
   track is the coherence of the beat-frequency phasors of 4 s windows (each weighted by how clearly its
   energy sits at that period): near 1 when one grid fits throughout. Then, as vynull decides it:
   - near-perfect coherence (≥ 0.9): the integers and half-integers within ±0.55 BPM compete with a bias
     (×1.5, ×1.4) against the fractional value, which keeps it only when it really fits better;
   - otherwise within 0.35 of an integer it is that integer; a neighbouring integer that fits clearly
     (coherence ≥ 0.5 and three times the other) wins first; in the x.4–x.6 band the two integers vote,
     and x.5 needs strong evidence (≥ 0.5 and twice the better integer). */
function tempoCoherence(envelope, bpm) {
  const period = (FPS * 60) / bpm;
  const w = (2 * Math.PI) / period;
  const size = Math.max(Math.round(4 * FPS), Math.round(period * 2));
  const hop = Math.max(1, Math.floor(size / 2));
  let zr = 0;
  let zi = 0;
  let total = 0;
  for (let start = 0; start + size <= envelope.length; start += hop) {
    let re = 0;
    let im = 0;
    let sum = 0;
    for (let n = start; n < start + size; n += 1) {
      const e = envelope[n];
      re += e * Math.cos(w * n);
      im += e * Math.sin(w * n);
      sum += e;
    }
    const magnitude = Math.hypot(re, im);
    if (magnitude < 1e-12 || sum < 1e-12) continue;
    const clarity = magnitude / sum;
    zr += (clarity * re) / magnitude;
    zi += (clarity * im) / magnitude;
    total += clarity;
  }
  return total > 1e-12 ? Math.hypot(zr, zi) / total : -1;
}
function snapTempo(envelope, bpm) {
  const coherence = value => (value > 0 ? tempoCoherence(envelope, value) : -1);
  let refined = bpm;
  let best = coherence(bpm);
  if (best < 0) return bpm;
  for (let d = -0.55; d <= 0.55 + 1e-9; d += 0.03) {
    const c = coherence(bpm + d);
    if (c > best) { best = c; refined = bpm + d; }
  }
  if (best >= 0.9) {
    let choice = refined;
    let score = best;
    const lo = bpm - 0.55;
    const hi = bpm + 0.55;
    const tryValue = (value, bias) => {
      const c = coherence(value) * bias;
      if (c > score) { score = c; choice = value; }
    };
    for (let v = Math.ceil(lo); v <= hi + 1e-9; v += 1) tryValue(v, 1.5);
    tryValue(Math.floor(bpm), 1.5);
    tryValue(Math.ceil(bpm), 1.5);
    for (let v = Math.ceil(lo * 2) / 2; v <= hi + 1e-9; v += 0.5) if (v !== Math.trunc(v)) tryValue(v, 1.4);
    return choice;
  }
  const floor = Math.floor(bpm);
  const ceil = Math.ceil(bpm);
  const cf = coherence(floor);
  const cc = coherence(ceil);
  if (cf >= 0.5 && cf >= 3 * cc) return floor;
  if (cc >= 0.5 && cc >= 3 * cf) return ceil;
  if (Math.abs(bpm - Math.round(bpm)) <= 0.35) return Math.round(bpm);
  const integer = cc > cf ? ceil : floor;
  const half = floor + 0.5;
  const ch = coherence(half);
  return ch >= 0.5 && ch >= 2 * Math.max(cf, cc) ? half : integer;
}

/* Bar 1 from the whole track when it speaks clearly, else as rekordbox counts it. The whole-track vote
   (findDownbeat) is used when the big entries and drop-outs of the arrangement (drops, breaks) agree on
   one position, or when its cues together lead clearly (margin ≥ 3); otherwise the track-start rule
   (startDownbeat). On the test tracks with a known bar 1 (27, pickups and syncopated grooves among them)
   this got 26 right, the start rule alone 23 and the vote alone 22. */
function chooseDownbeat(features, envelope, beatTimes, perBeat) {
  // A first beat the user marked wins: bars start on the beat nearest to it.
  if (Number.isFinite(features.downbeatHint) && beatTimes.length) {
    let nearest = 0;
    for (let index = 1; index < beatTimes.length; index += 1) if (Math.abs(beatTimes[index] - features.downbeatHint) < Math.abs(beatTimes[nearest] - features.downbeatHint)) nearest = index;
    return nearest % 4;
  }
  const neural = neuralDownbeat(features.neural, beatTimes);
  if (neural !== null) return neural;
  const musical = findDownbeat(perBeat);
  if (musical.entryDecisive || musical.margin >= 3) return musical.index;
  return startDownbeat(features, envelope, beatTimes);
}
/* ---------- Phrases ---------- */
/* Phrase kinds as rekordbox names them for dance music ("high mood"): Intro, Up (rising: build-ups and
   the parts that drive towards a chorus), Chorus (the drop), Down (breakdowns), Outro. The keys stay
   intro / build / drop / break / outro; "verse" exists only while phrases are labelled (and in phrases
   saved by older versions), and ends up as Up or Down. */
export const PHRASE_LABELS = { intro: 'Intro', build: 'Up', drop: 'Chorus', break: 'Down', outro: 'Outro' };
/* Phrases, in four steps:
   1. Each bar is described by its kick (how many of its 4 beats have one), bass, mids, highs, movement
      (spectral flux) and harmony (chroma), all relative to the track's own loud bars.
   2. Phrase borders lie on the 4-bar grid from bar 1 (phrases are whole groups of 4 bars), preferring
      the 8-bar lines where the music changes most. The borders are chosen together (dynamic programming) so every phrase is as uniform
      inside as possible, with a cost per phrase, a preference for 8/16/32-bar phrases, and a reward
      for borders on a strong change. A phrase is 4 to 32 bars (shorter only at the track's edges).
   3. Labels. A drop needs strong bass and nearly the track's full energy, and it has to arrive: the
      bars just before it are clearly quieter or have much less bass (a break or build-up). A loud part that only grows a little out of what came before is a verse. A phrase
      right after a drop that keeps its level is the drop going on.
   4. Breaks are phrases with little bass (or neither kick nor energy); the phrase before a drop with
      less bass than it, or rising, is its build-up; the quiet start is the intro and the quiet end the outro. */
const KICK_STANDOUT = 3;
function analyzePhrases(beats, barStart, beatLength, firstDownbeat, duration, structure = null) {
  const bars = [];
  for (let index = barStart; index + 4 <= beats.length; index += 4) bars.push(beats.slice(index, index + 4));
  const n = bars.length;
  if (n < 8) return [];
  const percentile = (values, q) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
  };
  const raw = bars.map(group => {
    const chroma = new Float64Array(12);
    for (const beat of group) for (let pc = 0; pc < 12; pc += 1) chroma[pc] += beat.chroma[pc];
    const mean = key => group.reduce((sum, beat) => sum + beat[key], 0) / 4;
    return { low: mean('low'), mid: mean('mid'), high: mean('high'), flux: mean('flux'), kick: group.filter(beat => beat.kickness > KICK_STANDOUT).length / 4, chroma };
  });
  const ref = Object.fromEntries(['low', 'mid', 'high', 'flux'].map(key => [key, percentile(raw.map(bar => bar[key]), 0.92) || 1e-9]));
  const level = value => Math.min(1.3, value);
  const desc = raw.map(bar => {
    const total = bar.chroma.reduce((sum, value) => sum + value, 0) || 1;
    return {
      low: level(bar.low / ref.low), mid: level(bar.mid / ref.mid), high: level(bar.high / ref.high), flux: level(bar.flux / ref.flux), kick: bar.kick,
      chroma: Array.from(bar.chroma, value => value / total)
    };
  });
  // Loudness of a bar as a listener hears a drop: bass and kick count most.
  const energyOf = bar => 0.35 * bar.low + 0.2 * bar.mid + 0.15 * bar.high + 0.15 * bar.flux + 0.15 * bar.kick;
  desc.forEach(bar => { bar.energy = energyOf(bar); });
  const vectorOf = bar => [bar.low, bar.mid, bar.high, bar.flux, bar.kick, ...bar.chroma.map(value => value * 1.5)];
  const dims = vectorOf(desc[0]).length;
  const prefix = Array.from({ length: n + 1 }, () => new Float64Array(dims));
  const prefixSq = new Float64Array(n + 1);
  desc.forEach((bar, index) => {
    const vector = vectorOf(bar);
    let sq = 0;
    for (let d = 0; d < dims; d += 1) {
      prefix[index + 1][d] = prefix[index][d] + vector[d];
      sq += vector[d] * vector[d];
    }
    prefixSq[index + 1] = prefixSq[index] + sq;
  });
  // How far the bars of [from, to) are from their own average (squared, summed).
  const spread = (from, to) => {
    const count = to - from;
    let sumSq = 0;
    for (let d = 0; d < dims; d += 1) {
      const sum = prefix[to][d] - prefix[from][d];
      sumSq += (sum * sum) / count;
    }
    return Math.max(0, prefixSq[to] - prefixSq[from] - sumSq);
  };
  // Change at a bar line: the 4 bars after against the 4 bars before (averages).
  const novelty = new Float64Array(n + 1);
  for (let index = 2; index <= n - 2; index += 1) {
    const from = Math.max(0, index - 4);
    const to = Math.min(n, index + 4);
    let distance = 0;
    for (let d = 0; d < dims; d += 1) {
      const before = (prefix[index][d] - prefix[from][d]) / (index - from);
      const after = (prefix[to][d] - prefix[index][d]) / (to - index);
      distance += (before - after) ** 2;
    }
    novelty[index] = Math.sqrt(distance);
  }
  // Phrases are whole groups of 4 bars counted from bar 1: borders only on bars 1, 5, 9, … (a phrase never
  // starts a bar or two off). Of the two 8-bar grids on those lines (bars 1, 9, … or 5, 13, …), the one
  // where the changes line up best is preferred for 8-bar phrases.
  let offset = 0;
  let bestLine = -1;
  for (const k of [0, 4]) {
    let score = 0;
    for (let index = k; index < n; index += 8) score += novelty[index];
    if (score > bestLine) { bestLine = score; offset = k; }
  }
  const allowed = [0];
  for (let index = 4; index < n; index += 4) allowed.push(index);
  if (allowed[allowed.length - 1] !== n) allowed.push(n);
  // Cost per phrase: about what a phrase of 16 bars of ordinary variation costs.
  const typical = spread(0, n) / n;
  const perPhrase = Math.max(1e-6, typical * 3);
  const noveltyRef = percentile(Array.from(novelty).filter(value => value > 0), 0.75) || 1;
  /* Accuracy mode: the sections All-In-One found (structure.segments, seconds). Each section border is
     moved to the nearest line of the 4-bar grid (when within a bar and a half of one) and makes a phrase
     border there a little more likely: it also marks vocal and melody changes, which do not start a
     phrase in dance music, so the bass and energy stay the main evidence (a stronger pull moved the
     drops of the test tracks off their bass); each phrase then knows the section kind most of it lies in. */
  const barLength = beatLength * 4;
  const barAt = time => (time - firstDownbeat) / barLength;
  const sections = (structure?.segments || []).filter(section => section.end > section.start);
  const aiBorders = new Set();
  for (const section of sections.slice(1)) {
    const bar = barAt(section.start);
    const line = Math.round(bar / 4) * 4;
    if (Math.abs(bar - line) <= 1.5 && line > 0 && line < n) aiBorders.add(line);
  }
  const best = new Float64Array(allowed.length).fill(Infinity);
  const from = new Int32Array(allowed.length).fill(-1);
  best[0] = 0;
  for (let j = 1; j < allowed.length; j += 1) {
    const end = allowed[j];
    for (let i = j - 1; i >= 0; i -= 1) {
      const start = allowed[i];
      const length = end - start;
      if (length > 32) break;
      const edge = start === 0 || end === n;
      if (length < 4 && !edge) continue;
      let cost = best[i] + spread(start, end) + perPhrase;
      if (length % 8 !== 0 && !edge) cost += perPhrase * 0.8;
      if ((((start - offset) % 8) + 8) % 8 !== 0 && start > 0) cost += perPhrase * 0.15;
      if (start > 0) cost -= perPhrase * 0.5 * Math.min(2, novelty[start] / noveltyRef);
      if (aiBorders.has(start)) cost -= perPhrase * 0.25;
      if (cost < best[j]) { best[j] = cost; from[j] = i; }
    }
  }
  const phrases = [];
  for (let j = allowed.length - 1; j > 0; j = from[j]) phrases.unshift({ start: allowed[from[j]], end: allowed[j] });
  // A sliver at the very start or end (outside the full phrases) joins its neighbour.
  if (phrases.length > 1 && phrases[0].end - phrases[0].start < 2) phrases.splice(0, 2, { start: 0, end: phrases[1].end });
  if (phrases.length > 1 && phrases[phrases.length - 1].end - phrases[phrases.length - 1].start < 2) phrases.splice(-2, 2, { start: phrases[phrases.length - 2].start, end: n });
  const meanOf = (start, end, key) => {
    let sum = 0;
    for (let index = start; index < end; index += 1) sum += desc[index][key];
    return sum / Math.max(1, end - start);
  };
  for (const phrase of phrases) {
    for (const key of ['low', 'mid', 'high', 'flux', 'kick', 'energy']) phrase[key] = meanOf(phrase.start, phrase.end, key);
    // Rise within the phrase (second half against first half): risers and snare rolls of a build-up.
    const half = Math.floor((phrase.start + phrase.end) / 2);
    phrase.rise = (meanOf(half, phrase.end, 'high') + meanOf(half, phrase.end, 'flux')) - (meanOf(phrase.start, half, 'high') + meanOf(phrase.start, half, 'flux'));
  }
  const peakEnergy = Math.max(...phrases.map(phrase => phrase.energy));
  const peakLow = Math.max(...phrases.map(phrase => phrase.low));
  // The kick is not required: half-time genres (dubstep, trap, UK garage) do not play it on every beat.
  const full = phrase => phrase.low >= 0.75 * peakLow && phrase.energy >= 0.85 * peakEnergy;
  phrases.forEach((phrase, index) => {
    const previous = phrases[index - 1];
    if (full(phrase)) {
      // The 4 bars before the phrase, against the phrase's first 8 bars.
      const lead = Math.max(0, phrase.start - 4);
      const head = Math.min(phrase.end, phrase.start + 8);
      const before = { energy: meanOf(lead, phrase.start, 'energy'), low: meanOf(lead, phrase.start, 'low') };
      const after = { energy: meanOf(phrase.start, head, 'energy'), low: meanOf(phrase.start, head, 'low') };
      const arrives = phrase.start > 0 && (before.low < 0.6 * after.low || before.energy < 0.8 * after.energy);
      // The bass comes in clearly (out of a break, a build-up or the intro).
      phrase.landed = before.low < 0.6 * after.low;
      const continues = previous?.label === 'drop' && phrase.energy >= 0.9 * previous.energy;
      if (arrives || continues) { phrase.label = 'drop'; return; }
    }
    if (phrase.low < 0.45 * peakLow || (phrase.kick < 0.1 && phrase.energy < 0.6 * peakEnergy)) phrase.label = 'break';
    else phrase.label = 'verse';
  });
  /* Drop or verse, by sound: a loud verse (vocals over the beat) can be as loud as a drop, and a drop can
     follow a verse without a build-up. Among the loud phrases, the one with the most bass and energy is
     a drop; the loud phrases are split into two groups by how they sound (bass, mids, highs, movement,
     kick and harmony; 2-means seeded with that drop and the phrase least like it). The group with more
     bass and energy are drops, the other verses, except a drop the bass clearly lands on. When the loud
     phrases all sound alike, they keep the labels found above. */
  const peakOf = key => Math.max(1e-9, ...phrases.map(phrase => phrase[key]));
  const peaks = { mid: peakOf('mid'), high: peakOf('high'), flux: peakOf('flux') };
  const chromaOf = phrase => {
    const sum = new Array(12).fill(0);
    for (let index = phrase.start; index < phrase.end; index += 1) desc[index].chroma.forEach((value, pc) => { sum[pc] += value; });
    const total = sum.reduce((a, b) => a + b, 0) || 1;
    return sum.map(value => value / total);
  };
  const soundOf = phrase => [phrase.low / peakLow, phrase.mid / peaks.mid, 1.5 * phrase.high / peaks.high, phrase.flux / peaks.flux, 0.5 * phrase.kick, ...chromaOf(phrase).map(value => 2 * value)];
  const distance = (a, b) => Math.sqrt(a.reduce((sum, value, k) => sum + (value - b[k]) ** 2, 0));
  const loud = phrases.filter(phrase => phrase.end - phrase.start >= 4 && phrase.energy >= 0.7 * peakEnergy && phrase.low >= 0.5 * peakLow);
  if (loud.length >= 2) {
    const sounds = new Map(loud.map(phrase => [phrase, soundOf(phrase)]));
    const strength = phrase => phrase.low / peakLow + phrase.energy / peakEnergy;
    const seed = loud.reduce((a, b) => (strength(b) > strength(a) ? b : a));
    const far = loud.reduce((a, b) => (distance(sounds.get(b), sounds.get(seed)) > distance(sounds.get(a), sounds.get(seed)) ? b : a));
    if (distance(sounds.get(far), sounds.get(seed)) > 0.25) {
      let centres = [sounds.get(seed), sounds.get(far)];
      let groups = [[], []];
      for (let round = 0; round < 5; round += 1) {
        groups = [[], []];
        for (const phrase of loud) groups[distance(sounds.get(phrase), centres[0]) <= distance(sounds.get(phrase), centres[1]) ? 0 : 1].push(phrase);
        centres = groups.map((group, g) => (group.length ? sounds.get(group[0]).map((_, k) => group.reduce((sum, phrase) => sum + sounds.get(phrase)[k], 0) / group.length) : centres[g]));
      }
      const groupStrength = group => (group.length ? group.reduce((sum, phrase) => sum + strength(phrase), 0) / group.length : -Infinity);
      const dropGroup = groupStrength(groups[0]) >= groupStrength(groups[1]) ? 0 : 1;
      // Clearly different groups only: the drops have more bass or energy than the verses.
      if (groupStrength(groups[dropGroup]) - groupStrength(groups[1 - dropGroup]) > 0.08) {
        for (const phrase of groups[dropGroup]) phrase.label = 'drop';
        // A drop the bass clearly lands on stays a drop (a second drop may sound different from the first).
        for (const phrase of groups[1 - dropGroup]) if (phrase.label === 'drop' && !phrase.landed) phrase.label = 'verse';
      }
    }
  }
  /* Accuracy mode: All-In-One's section kind settles the cases the sound alone leaves open. It was trained
     on pop songs (Harmonix), so in dance music it often calls a drop a verse: its kinds only add, never
     take away. A loud phrase it hears as a chorus is a drop; a phrase it hears as a break or bridge,
     without the drop's bass, is a breakdown. */
  if (sections.length) {
    const kindOf = phrase => {
      const share = new Map();
      for (const section of sections) {
        const overlap = Math.min(barAt(section.end), phrase.end) - Math.max(barAt(section.start), phrase.start);
        if (overlap > 0) share.set(section.label, (share.get(section.label) || 0) + overlap);
      }
      let best = null;
      for (const [label, bars] of share) if (!best || bars > best[1]) best = [label, bars];
      return best && best[1] >= (phrase.end - phrase.start) * 0.6 ? best[0] : null;
    };
    for (const phrase of phrases) {
      const kind = kindOf(phrase);
      phrase.aiKind = kind;
      if (kind === 'chorus' && phrase.label !== 'drop' && phrase.energy >= 0.75 * peakEnergy && phrase.low >= 0.6 * peakLow) phrase.label = 'drop';
      else if ((kind === 'break' || kind === 'bridge') && phrase.label !== 'break' && phrase.low < 0.75 * peakLow) phrase.label = 'break';
    }
  }
  // Build-ups: the phrase before a drop, when it has less bass than the drop or rises toward it.
  phrases.forEach((phrase, index) => {
    if (phrases[index + 1]?.label !== 'drop' || phrase.label === 'drop' || index === 0) return;
    if (phrase.low < 0.75 * phrases[index + 1].low || phrase.rise > 0.05 || phrase.end - phrase.start <= 8) phrase.label = 'build';
  });
  // Intro: the opening phrases before the first drop or full verse, while they stay below full level.
  // A later phrase is still intro when nothing new came in (no clearly more bass or energy than the first).
  for (let index = 0; index < phrases.length; index += 1) {
    const phrase = phrases[index];
    if (phrase.label === 'drop' || phrase.label === 'build' || phrase.start >= 32) break;
    if (index > 0 && (phrase.energy >= 0.85 * peakEnergy || phrase.low > 1.25 * phrases[0].low + 0.05 || phrase.energy > 1.15 * phrases[0].energy)) break;
    phrase.label = 'intro';
  }
  if (phrases[0].label !== 'drop') phrases[0].label = phrases[0].label === 'build' ? 'build' : 'intro';
  // Outro: the closing phrases after the last drop, while they stay below it.
  const lastDrop = phrases.map(phrase => phrase.label).lastIndexOf('drop');
  for (let index = phrases.length - 1; index > Math.max(0, lastDrop) && phrases.length > 2; index -= 1) {
    const phrase = phrases[index];
    if (n - phrase.end > 32 || phrase.label === 'build') break;
    if (index < phrases.length - 1 && phrase.energy >= 0.85 * peakEnergy) break;
    phrase.label = 'outro';
  }
  // No verse in rekordbox's kinds: a phrase with the beat and some energy drives on (Up), a quieter one
  // without it is a breakdown (Down).
  for (const phrase of phrases) {
    if (phrase.label === 'verse') phrase.label = phrase.kick >= 0.35 && phrase.energy >= 0.6 * peakEnergy ? 'build' : 'break';
  }
  // Neighbouring phrases of the same kind read as one (Up of 8 + 8 bars is a 16-bar Up), up to
  // 32 bars; a drop run stays split at 32 bars so each part's start is a mix point.
  for (let index = phrases.length - 1; index > 0; index -= 1) {
    const phrase = phrases[index];
    const previous = phrases[index - 1];
    if (phrase.label !== previous.label || phrase.end - previous.start > 32) continue;
    const weight = (phrase.end - phrase.start) / (phrase.end - previous.start);
    previous.energy = previous.energy * (1 - weight) + phrase.energy * weight;
    previous.end = phrase.end;
    phrases.splice(index, 1);
  }
  return phrases.map(phrase => ({
    label: phrase.label, name: PHRASE_LABELS[phrase.label],
    start: Math.max(0, firstDownbeat + phrase.start * barLength), end: Math.min(duration, firstDownbeat + phrase.end * barLength),
    startBar: phrase.start + 1, bars: phrase.end - phrase.start, energy: Math.round(phrase.energy * 100) / 100
  }));
}

/* ---------- Accuracy mode: the neural beat tracker ----------
   Beat This! (Foscarin, Schlüter and Widmer, ISMIR 2024; CPJKU/beat_this, MIT licence) hears every beat
   and downbeat of the track with a network trained on thousands of annotated songs of many styles; it
   is far better than signal rules at telling where bars begin and at the tempo octave, but places beats
   only to its 20 ms frames. So it corrects mixet's grid rather than replacing it: the beat positions
   stay mixet's (kick attacks to the millisecond), and the network decides
   - the downbeat (bar 1): the beat position, of the four, most of its downbeats fall on;
   - the tempo octave, where mixet's tempo is a metrical alias (half, double, 2:3) of the network's;
   - a grid half a beat off (the off-beats taken for beats), when most of its beats sit there;
   - whether the tempo really moves (a variable grid needs its beats to move as well).
   features.neural: { beats, downbeats } in seconds, or absent. */
const NEURAL_MIN_BEATS = 32;
function neuralTempo(neural) {
  if (!neural || neural.beats.length < NEURAL_MIN_BEATS) return 0;
  const gaps = [];
  for (let k = 1; k < neural.beats.length; k += 1) gaps.push(neural.beats[k] - neural.beats[k - 1]);
  let bpm = 60 / quantile(gaps, 0.5);
  while (bpm < DJ_RANGE[0]) bpm *= 2;
  while (bpm > DJ_RANGE[1]) bpm /= 2;
  return bpm;
}
// The bar start (0-3) of a grid (beatTimes) by the neural downbeats: each votes for the beat it lands on
// (within a third of a beat). Used only when the network counts the same tempo as the grid (heard at half
// tempo, its bars are 8 of the grid's beats and say nothing about which half is bar 1) and at least 70 %
// of the votes agree (a split between two positions two beats apart is the same doubt).
function neuralDownbeat(neural, beatTimes) {
  if (!neural?.downbeats?.length || neural.beats.length < NEURAL_MIN_BEATS || beatTimes.length < 16) return null;
  const beat = (beatTimes.at(-1) - beatTimes[0]) / (beatTimes.length - 1);
  const gaps = [];
  for (let k = 1; k < neural.beats.length; k += 1) gaps.push(neural.beats[k] - neural.beats[k - 1]);
  if (Math.abs(quantile(gaps, 0.5) / beat - 1) > 0.06) return null;
  const votes = [0, 0, 0, 0];
  let index = 0;
  for (const time of neural.downbeats) {
    while (index + 1 < beatTimes.length && beatTimes[index + 1] <= time) index += 1;
    const nearest = index + 1 < beatTimes.length && beatTimes[index + 1] - time < time - beatTimes[index] ? index + 1 : index;
    if (Math.abs(beatTimes[nearest] - time) < beat / 3) votes[nearest % 4] += 1;
  }
  const total = votes.reduce((sum, value) => sum + value, 0);
  const best = votes.indexOf(Math.max(...votes));
  if (process.env.MIXET_DEBUG_GRID) console.error('neural downbeat votes', votes.join(','));
  if (total < 12 || votes[best] < total * 0.7) return null;
  return best;
}
// Where the network's beats sit on mixet's beat circle: the share near the beat and the share near the
// half beat (both within 12 % of a beat).
function neuralPhase(neural, phase, beat) {
  if (!neural || neural.beats.length < NEURAL_MIN_BEATS) return null;
  let onBeat = 0;
  let offBeat = 0;
  for (const time of neural.beats) {
    const position = wrapBeat((time - phase) / beat);
    if (Math.abs(position) < 0.12) onBeat += 1;
    else if (Math.abs(Math.abs(position) - 0.5) < 0.12) offBeat += 1;
  }
  return { onBeat: onBeat / neural.beats.length, offBeat: offBeat / neural.beats.length };
}
// The network's local tempo along the track (median of 16-beat stretches, in the DJ range): its spread
// says whether the tempo really moves.
function neuralTempoSpread(neural) {
  if (!neural || neural.beats.length < NEURAL_MIN_BEATS * 2) return null;
  const tempos = [];
  for (let k = 0; k + 16 < neural.beats.length; k += 8) {
    const gaps = [];
    for (let j = k + 1; j <= k + 16; j += 1) gaps.push(neural.beats[j] - neural.beats[j - 1]);
    let bpm = 60 / quantile(gaps, 0.5);
    while (bpm < DJ_RANGE[0]) bpm *= 2;
    while (bpm > DJ_RANGE[1]) bpm /= 2;
    tempos.push(bpm);
  }
  return tempos.length >= 4 ? quantile(tempos, 0.9) - quantile(tempos, 0.1) : null;
}

/* ---------- Accuracy mode: the structure network ----------
   All-In-One (mir-aidj/all-in-one, MIT) in its own Python environment, through ai-structure.py: the beats,
   downbeats and the sections with their kind. It takes a minute or two per track on a CPU (the track is
   split into stems first), so the result is cached per track (structure.cache). Its downbeats join Beat
   This!'s in the vote for bar 1; its sections guide the phrases (see analyzePhrases). */
function runStructure(filePath, { python, script, cache, timeoutMs = 20 * 60000 }) {
  if (cache && fs.existsSync(cache)) {
    try { return Promise.resolve(JSON.parse(fs.readFileSync(cache, 'utf8'))); } catch { /* analysed again */ }
  }
  return new Promise(resolve => {
    const [command, args] = process.platform === 'win32' ? [python, [script, filePath]] : ['nice', ['-n', '15', python, script, filePath]];
    // Four threads: the server, playback and the other analyses keep the rest of the CPU.
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MIXET_AI_THREADS: '4' } });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-2000); });
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('close', code => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(out.trim().split('\n').at(-1));
        if (!Array.isArray(result.segments)) throw new Error('no segments');
        if (cache) fs.writeFileSync(cache, JSON.stringify(result));
        resolve(result);
      } catch {
        if (process.env.MIXET_DEBUG_GRID) console.error('All-In-One 실패:', code, err);
        resolve(null);
      }
    });
  });
}

/* ---------- Entry point ---------- */
// Returns { bpm, firstBeat, markers: [{ time, bpm, beats }], confidence, downbeat, phrases? }.
const wrapBeat = value => value - Math.round(value);

/* Beat phase as DJ software places it: on the attack of the kick. Onset strength per millisecond is
   the rise of the log energy (low band, plus a little of the full band for tracks without a kick),
   measured centred on each millisecond so its peak sits at the start of the sound. Folding it over the
   whole track at the beat length piles every kick of the track onto one phase; the fold's peak (0.25 ms
   bins, smoothed over ±2 ms, refined with a parabola) is the grid's phase. Off-beat hats and snares
   land elsewhere on the circle and cannot pull it. */
function msOnsets(features, { low = 1, full = 0.5 } = {}) {
  const length = features.attack.length;
  const onset = new Float32Array(length);
  // RMS over a window longer than one cycle of a bass note, so its ripple is not mistaken for attacks.
  const rmsOf = (values, span) => {
    const out = new Float32Array(values.length);
    let sum = 0;
    for (let index = 0; index < values.length; index += 1) {
      sum += values[index];
      if (index >= span) sum -= values[index - span];
      out[index] = Math.sqrt(Math.max(0, sum) / span);
    }
    return out; // out[i] covers the `span` ms ending at i
  };
  // Attack events: the RMS at least doubles from the 12 ms before to the 12 ms after, at its steepest
  // point. Each event's exact start is then found in the 1 ms energy: searching back from the event's
  // loudest millisecond to where the sound first passed 15 % of it (above what was there before).
  const addEvents = (values, weight, span, decaying = false) => {
    const rms = rmsOf(values, span);
    let peak = 0;
    for (const value of rms) if (value > peak) peak = value;
    const floor = peak * 0.03;
    let last = -100;
    for (let ms = span * 2; ms < length - span; ms += 1) {
      const before = rms[ms - 1];
      const after = rms[ms + span - 1];
      if (after < 2 * (before + floor) || ms - last < 40) continue;
      // Steepest point within the next 12 ms.
      let at = ms;
      for (let k = ms; k < Math.min(length - span, ms + span); k += 1) if (rms[k + span - 1] - rms[k - 1] > rms[at + span - 1] - rms[at - 1]) at = k;
      // The rise's middle is a few ms into the sound; the attack's start is found from there.
      const snapped = snapToAttack((at + span / 2) / 1000, features.attack);
      const start = Math.max(0, Math.min(length - 1, Math.round(snapped.time * 1000)));
      // A kick dies away within ~150 ms; a bass note holds. In the low band each attack counts by how
      // much it has decayed from 30 ms to 150 ms after its start, so an off-beat bass line cannot take the
      // grid from the kick.
      let fade = 1;
      if (decaying) {
        const level = (from, to) => { let sum = 0; for (let k = start + from; k < Math.min(length, start + to); k += 1) sum += values[k]; return sum; };
        const early = level(20, 40);
        fade = early > 0 ? Math.max(0.15, Math.min(1, 1.2 - level(140, 160) / early)) : 1;
      }
      onset[start] += weight * fade * Math.log(after / (before + floor));
      last = at;
      ms = at + 30;
    }
  };
  // The low band over 24 ms (longer than a cycle of a 42 Hz bass), the full signal over 12 ms.
  if (low) addEvents(features.lowAttack, low, 24, true);
  if (full) addEvents(features.attack, full, 12);
  return onset;
}
const FOLD_BINS_PER_MS = 4;
function foldPhase(onset, beat, fromMs = 0, toMs = onset.length) {
  const period = beat * 1000;
  const bins = Math.max(8, Math.round(period * FOLD_BINS_PER_MS));
  const histogram = new Float64Array(bins);
  for (let ms = Math.max(0, fromMs); ms < Math.min(onset.length, toMs); ms += 1) {
    const value = onset[ms];
    if (!value) continue;
    const position = ((ms % period) / period) * bins;
    histogram[Math.floor(position) % bins] += value;
  }
  // Smoothed over ±2 ms (triangular), around the circle.
  const reach = 2 * FOLD_BINS_PER_MS;
  const smooth = new Float64Array(bins);
  let total = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    let sum = 0;
    for (let k = -reach; k <= reach; k += 1) sum += histogram[(bin + k + bins) % bins] * (reach + 1 - Math.abs(k));
    smooth[bin] = sum;
    total += histogram[bin];
  }
  let best = 0;
  for (let bin = 1; bin < bins; bin += 1) if (smooth[bin] > smooth[best]) best = bin;
  const left = smooth[(best + bins - 1) % bins];
  const right = smooth[(best + 1) % bins];
  const denominator = left - 2 * smooth[best] + right;
  const offset = denominator ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denominator)) : 0;
  const phase = ((((best + 0.5 + offset) / bins) * period) / 1000 + beat) % beat;
  // Share of the onset energy within ±12 ms of the phase: 1 for a clean four-on-the-floor track.
  const near = Math.round(12 * FOLD_BINS_PER_MS);
  let inside = 0;
  for (let k = -near; k <= near; k += 1) inside += histogram[(best + k + bins) % bins];
  return { phase, sharpness: total ? inside / total : 0, peak: smooth[best] };
}
// Tempo refined by the same fold: the beat length whose fold is sharpest (searched ±0.06 %).
/* Which tempo the track is counted in. A first estimate can be off by a metrical ratio: half or double,
   or 2:3 (a 145 BPM track read as 96.67 when its kicks fall every 1.5 beats). Every relative of the
   estimate inside the DJ range (87.5–175 BPM, as rekordbox and Serato count: drum & bass is 174, not 87)
   is tried, and the one on which the kick attacks line up most sharply wins; at the true tempo all
   attacks fall on one phase, at a wrong ratio they split over two or three. A tempo set by hand
   (fixedTempo) keeps its octave. */
const DJ_RANGE = [87.5, 175.5];
/* Bar-level periodicity: how strongly the onset envelope repeats after 2 and after 4 beats of a
   tempo (normalised autocorrelation). At the true tempo the groove repeats every half bar and bar; at a
   3:2 reading (a 96 BPM tresillo or dembow groove read as 144) 2 and 4 of its beats are 1⅓ and 2⅔ real
   beats, where the pattern does not repeat. */
function barPeriodicity(envelope, bpm, from = 0, to = envelope.length) {
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(envelope.length, Math.floor(to));
  let mean = 0;
  for (let i = start; i < end; i += 1) mean += envelope[i];
  mean /= Math.max(1, end - start);
  let energy = 0;
  for (let i = start; i < end; i += 1) energy += (envelope[i] - mean) ** 2;
  if (!energy) return 0;
  const at = lag => {
    const whole = Math.floor(lag);
    const part = lag - whole;
    let sum = 0;
    for (let i = start; i + whole + 1 < end; i += 1) {
      const later = envelope[i + whole] * (1 - part) + envelope[i + whole + 1] * part;
      sum += (envelope[i] - mean) * (later - mean);
    }
    return sum / energy;
  };
  const beat = (FPS * 60) / bpm;
  return Math.max(0, (at(beat * 2) + at(beat * 4)) / 2);
}

/* Music that is not on a fixed grid (a live drummer, a tempo that drifts) is analysed like a dynamic
   beatgrid: the tempo is measured in 16-second windows (how tightly the attacks of the window line up
   at each tempo of the DJ range), and when it changes along the track the beats are tracked one by one
   (dynamic programming over the onset envelope), each moved onto its attack, smoothed over a bar either
   side, and the grid gets a marker on every bar. */
function attackEvents(onsets) {
  const events = [];
  for (let ms = 0; ms < onsets.length; ms += 1) if (onsets[ms]) events.push([ms / 1000, onsets[ms]]);
  return events;
}
function lineUp(events, bpm) {
  const beat = 60 / bpm;
  let x = 0;
  let y = 0;
  let weight = 0;
  for (const [time, w] of events) {
    const angle = (2 * Math.PI * time) / beat;
    x += w * Math.cos(angle);
    y += w * Math.sin(angle);
    weight += w;
  }
  return weight ? Math.sqrt(x * x + y * y) / weight : 0;
}
function localTempos(events, duration, envelope) {
  const out = [];
  for (let from = 0; from + 12 <= duration; from += 8) {
    const inside = events.filter(([time]) => time >= from && time < from + 16);
    if (inside.length < 12) continue;
    // Peaks of the line-up curve, then the one whose groove also repeats each half bar and bar.
    const curve = [];
    // Searched wider than the DJ range, so a tempo near its edge (178) is not cut off at the edge.
    for (let bpm = 70; bpm <= 185; bpm += 0.25) curve.push({ bpm, r: lineUp(inside, bpm) });
    const peaks = curve.filter((point, i) => point.r > 0.25 && point.r >= (curve[i - 1]?.r ?? 0) && point.r >= (curve[i + 1]?.r ?? 0))
      .sort((a, b) => b.r - a.r).slice(0, 4);
    let best = null;
    for (const peak of peaks) {
      let top = peak;
      for (let bpm = peak.bpm - 0.25; bpm <= peak.bpm + 0.25; bpm += 0.02) {
        const r = lineUp(inside, bpm);
        if (r > top.r) top = { bpm, r };
      }
      const score = top.r * (0.25 + barPeriodicity(envelope, top.bpm, from * FPS, (from + 16) * FPS));
      if (!best || score > best.score) best = { ...top, score };
    }
    if (best && best.r > 0.3) out.push({ from, bpm: best.bpm, r: best.r });
  }
  return out;
}
const quantile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};
/* The track's attack events (time in ms, strength), kept with its analysis so the mix can find the real
   beat around any mix point without decoding the track again. */
function compactEvents(onsets) {
  const times = [];
  const weights = [];
  for (let ms = 0; ms < onsets.length; ms += 1) {
    if (!onsets[ms]) continue;
    times.push(ms);
    weights.push(Math.min(255, Math.max(1, Math.round(onsets[ms] * 40))));
  }
  return { times, weights };
}
/* Where the beat really is around `time`, from the attacks within 8 beats either side: the tempo near
   `bpm` (±0.3 %) at which they line up best, and the offset from `time` to the nearest beat. `r` is the
   share of the attack energy on that beat (0–1); a section without drums gives a low r and is not trusted. */
export function localBeat(events, time, bpm, beats = 8) {
  if (!events?.times?.length || !(bpm > 0)) return null;
  const span = (beats * 60) / bpm;
  const inside = [];
  for (let index = 0; index < events.times.length; index += 1) {
    const at = events.times[index] / 1000;
    if (at >= time - span && at <= time + span) inside.push([at - time, events.weights[index]]);
  }
  if (inside.length < 8) return null;
  let best = null;
  for (let k = -6; k <= 6; k += 1) {
    const tempo = bpm * (1 + k * 0.0005);
    const beat = 60 / tempo;
    let x = 0;
    let y = 0;
    let weight = 0;
    for (const [at, w] of inside) {
      const angle = (2 * Math.PI * at) / beat;
      x += w * Math.cos(angle);
      y += w * Math.sin(angle);
      weight += w;
    }
    const r = Math.sqrt(x * x + y * y) / weight;
    if (!best || r > best.r) best = { bpm: tempo, r };
  }
  // The beat is where most of the attack energy piles up (the fold's peak, 1 ms bins smoothed over ±3 ms),
  // not the mean, so off-beat parts (hats, an off-beat bass, swing) cannot pull it.
  const beat = 60 / best.bpm;
  const bins = Math.round(beat * 1000);
  const histogram = new Float64Array(bins);
  for (const [at, w] of inside) histogram[Math.floor((((at / beat) % 1) + 1) % 1 * bins) % bins] += w;
  let peak = 0;
  let peakValue = -1;
  for (let bin = 0; bin < bins; bin += 1) {
    let sum = 0;
    for (let k = -3; k <= 3; k += 1) sum += histogram[(bin + k + bins) % bins] * (4 - Math.abs(k));
    if (sum > peakValue) { peakValue = sum; peak = bin; }
  }
  let offset = ((peak + 0.5) / bins) * beat;
  if (offset > beat / 2) offset -= beat;
  // Confidence: the share of the attack energy within 12 ms of that beat.
  let near = 0;
  let total = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    total += histogram[bin];
    const distance = Math.min(Math.abs(bin - peak), bins - Math.abs(bin - peak));
    if (distance <= 12) near += histogram[bin];
  }
  return { bpm: best.bpm, offset, r: total ? near / total : 0 };
}
// How well a grid carries the music: the share of the attack energy within 20 ms of one of its beats.
function onBeatShare(onsets, beatTimes) {
  let total = 0;
  let near = 0;
  let index = 0;
  for (let ms = 0; ms < onsets.length; ms += 1) {
    const weight = onsets[ms];
    if (!weight) continue;
    const time = ms / 1000;
    while (index + 1 < beatTimes.length && beatTimes[index + 1] <= time) index += 1;
    const distance = Math.min(Math.abs(time - beatTimes[index]), Math.abs((beatTimes[index + 1] ?? Infinity) - time));
    total += weight;
    if (distance <= 0.02) near += weight;
  }
  return total ? near / total : 0;
}
/* Tempo map of a track whose tempo really changes: as few sections as fit the beats, each either steady
   (one tempo) or a ramp (the tempo speeding up or slowing down evenly, i.e. beat times on a parabola).
   Sections start on bar lines (every 4 beats from `start`) and last at least 8 bars. The split is chosen
   by dynamic programming: the beat times' misfit (in units of BEAT_TOLERANCE) plus a cost per section and
   an extra cost for a ramp, so a steady part never turns into a slow wobble and a ramp is only used where
   the tempo does move. Beats are weighted by how clearly they were heard (strong attacks count fully).
   Returns the model's beat times and its sections ({ from, to, ramp, bpmStart, bpmEnd } in beat indexes). */
const BEAT_TOLERANCE = 0.012; // s
const SECTION_COST = 40;
// A ramp costs much more than a step: tempo stays steady (as opendj's gridfit keeps it) unless the beats
// really glide from one tempo to another.
const RAMP_COST = 150;
const MIN_SECTION_BARS = 8;
function tempoMap(times, weights, start) {
  const n = times.length;
  const scale = 100; // beat index / scale keeps the power sums small
  const sums = Array.from({ length: 9 }, () => new Float64Array(n + 1));
  // sums: w, wx, wx², wx³, wx⁴, wt, wxt, wx²t, wt²
  for (let k = 0; k < n; k += 1) {
    const x = k / scale;
    const w = weights[k];
    const t = times[k];
    const row = [w, w * x, w * x * x, w * x ** 3, w * x ** 4, w * t, w * x * t, w * x * x * t, w * t * t];
    for (let j = 0; j < 9; j += 1) sums[j][k + 1] = sums[j][k] + row[j];
  }
  const range = (j, from, to) => sums[j][to] - sums[j][from];
  // Weighted least squares on beats [from, to): a line (steady) or a parabola (ramp); returns the misfit and coefficients.
  const fit = (from, to, ramp) => {
    const [s0, s1, s2, s3, s4, t0, t1, t2, tt] = Array.from({ length: 9 }, (_, j) => range(j, from, to));
    if (!ramp) {
      const det = s0 * s2 - s1 * s1;
      if (Math.abs(det) < 1e-12) return { error: Infinity };
      const b = (s0 * t1 - s1 * t0) / det;
      const a = (t0 - b * s1) / s0;
      return { error: Math.max(0, tt - a * t0 - b * t1), coef: [a, b, 0] };
    }
    // Normal equations for t = a + b x + c x².
    const m = [[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]];
    const v = [t0, t1, t2];
    const det3 = M => M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
    const d = det3(m);
    if (Math.abs(d) < 1e-15) return { error: Infinity };
    const coef = [0, 1, 2].map(col => det3(m.map((row, r) => row.map((value, c) => (c === col ? v[r] : value)))) / d);
    return { error: Math.max(0, tt - coef[0] * t0 - coef[1] * t1 - coef[2] * t2), coef };
  };
  const bounds = [];
  for (let k = start; k < n; k += 4) bounds.push(k);
  if (bounds[bounds.length - 1] !== n) bounds.push(n);
  const best = new Float64Array(bounds.length).fill(Infinity);
  const choice = new Array(bounds.length).fill(null);
  best[0] = 0;
  const minBeats = MIN_SECTION_BARS * 4;
  for (let j = 1; j < bounds.length; j += 1) {
    for (let i = j - 1; i >= 0; i -= 1) {
      const from = i === 0 ? 0 : bounds[i]; // the first section also covers the beats before the first bar
      const to = bounds[j];
      if (to - from < minBeats && !(i === 0 && j === bounds.length - 1)) continue;
      if (!Number.isFinite(best[i])) continue;
      for (const ramp of [false, true]) {
        const result = fit(from, to, ramp);
        const cost = best[i] + result.error / BEAT_TOLERANCE ** 2 + SECTION_COST + (ramp ? RAMP_COST : 0);
        if (cost < best[j]) { best[j] = cost; choice[j] = { i, ramp, coef: result.coef, from, to }; }
      }
    }
  }
  const sections = [];
  for (let j = bounds.length - 1; j > 0 && choice[j]; j = choice[j].i) sections.unshift(choice[j]);
  const model = new Array(n);
  const timeAt = (coef, k) => coef[0] + coef[1] * (k / scale) + coef[2] * (k / scale) ** 2;
  for (const section of sections) for (let k = section.from; k < section.to; k += 1) model[k] = timeAt(section.coef, k);
  const bpmAt = (coef, k) => 60 / (timeAt(coef, k + 1) - timeAt(coef, k));
  return {
    beats: model,
    sections: sections.map(section => ({
      from: section.from, to: section.to, ramp: section.ramp, coef: section.coef,
      bpmStart: bpmAt(section.coef, Math.max(section.from, start)), bpmEnd: bpmAt(section.coef, section.to - 1)
    })),
    timeAt
  };
}
function dynamicGrid(features, envelope, onsets, tempo, phrases, local = []) {
  // The beat is tracked with the tempo of each part of the track (the windows' tempos, counted at the
  // track's tempo, median of three neighbours, interpolated), so it follows sudden changes as well.
  const points = local.map(item => {
    let bpm = item.bpm;
    while (bpm < tempo / 1.45) bpm *= 2;
    while (bpm > tempo * 1.45) bpm /= 2;
    return { at: (item.from + 8) * FPS, bpm };
  }).filter(point => Math.abs(point.bpm / tempo - 1) < 0.35);
  const filtered = points.map((point, index) => ({ at: point.at, bpm: quantile(points.slice(Math.max(0, index - 1), index + 2).map(item => item.bpm), 0.5) }));
  let period = (FPS * 60) / tempo;
  if (filtered.length >= 2) {
    period = new Float64Array(envelope.length);
    let j = 0;
    for (let t = 0; t < envelope.length; t += 1) {
      while (j < filtered.length - 2 && filtered[j + 1].at <= t) j += 1;
      const a = filtered[j];
      const b = filtered[j + 1];
      const f = Math.max(0, Math.min(1, (t - a.at) / (b.at - a.at)));
      period[t] = (FPS * 60) / (a.bpm + (b.bpm - a.bpm) * f);
    }
  }
  const tracked = trackBeats(envelope, period).map(frame => frame / FPS);
  const snapped = tracked.map(time => {
    const attack = snapToAttack(time, features.attack);
    return attack.strength > 0.5 && Math.abs(attack.time - time) < 0.07 ? { time: attack.time, strong: true } : { time, strong: false };
  });
  // The bar's first beat, found on the beats smoothed over a bar either side.
  const smoothed = snapped.map((_, index) => {
    const points = [];
    for (let k = Math.max(0, index - 4); k <= Math.min(snapped.length - 1, index + 4); k += 1) points.push([k, snapped[k].time]);
    const { slope, intercept } = fitLine(points);
    return slope * index + intercept;
  });
  const downbeat = chooseDownbeat(features, envelope, smoothed, beatFeatures(features, smoothed));
  const map = tempoMap(snapped.map(beat => beat.time), snapped.map(beat => (beat.strong ? 1 : 0.15)), downbeat % 4);
  const beats = map.beats;
  /* Steady sections are then placed like a fixed grid: within the section, the tempo (±0.6 %) and the
     phase at which the kick attacks fold most sharply, so each steady part sits on the kicks to the
     millisecond (the tracked beats are only as exact as the 6 ms frames). */
  for (const section of map.sections) {
    const steady = !section.ramp || Math.abs(section.bpmEnd / section.bpmStart - 1) < 0.003;
    if (!steady || section.to - section.from < 16) continue;
    const fromMs = Math.round(beats[section.from] * 1000);
    const toMs = Math.round(beats[section.to - 1] * 1000);
    const guess = 60 * (section.to - 1 - section.from) / (beats[section.to - 1] - beats[section.from]);
    let best = null;
    for (let k = -12; k <= 12; k += 1) {
      const bpm = guess * (1 + k * 0.0005);
      const fold = foldPhase(onsets, 60 / bpm, fromMs, toMs);
      if (!best || fold.peak > best.peak) best = { bpm, ...fold };
    }
    for (let k = -4; k <= 4; k += 1) {
      const bpm = best.bpm * (1 + k * 0.0001);
      const fold = foldPhase(onsets, 60 / bpm, fromMs, toMs);
      if (fold.peak > best.peak) best = { bpm, ...fold };
    }
    if (best.sharpness < 0.2) continue;
    const beat = 60 / best.bpm;
    const anchor = best.phase + Math.round((beats[section.from] - best.phase) / beat) * beat;
    // Only a correction of the tracked grid (within a quarter beat), never a jump to another beat.
    if (Math.abs(anchor - beats[section.from]) > beat / 4) continue;
    for (let k = section.from; k < section.to; k += 1) beats[k] = anchor + (k - section.from) * beat;
  }
  const perBeat = beatFeatures(features, beats);
  /* Ramps are placed on the kicks bar by bar: each bar's beats fold at that bar's beat length over the
     bar and its neighbours; the bar moves to where they fold sharpest (within a quarter beat). The moves
     are smoothed over three bars so a single fill cannot bend the grid. */
  for (const section of map.sections) {
    const steady = !section.ramp || Math.abs(section.bpmEnd / section.bpmStart - 1) < 0.003;
    if (steady) continue;
    const shifts = [];
    for (let k = section.from; k + 4 < section.to; k += 4) {
      const beat = (beats[k + 4] - beats[k]) / 4;
      const fromMs = Math.round((beats[k] - 2 * beat) * 1000);
      const toMs = Math.round((beats[k + 4] + 2 * beat) * 1000);
      const fold = foldPhase(onsets, beat, Math.max(0, fromMs), toMs);
      let shift = fold.phase - (beats[k] % beat);
      shift -= Math.round(shift / beat) * beat;
      shifts.push({ k, shift: fold.sharpness >= 0.25 && Math.abs(shift) < beat / 4 ? shift : 0 });
    }
    const smoothed = shifts.map((item, index) => quantile(shifts.slice(Math.max(0, index - 1), index + 2).map(other => other.shift), 0.5));
    shifts.forEach((item, index) => {
      const next = smoothed[index + 1] ?? smoothed[index];
      for (let j = 0; j < 4 && item.k + j < section.to; j += 1) beats[item.k + j] += smoothed[index] + (next - smoothed[index]) * (j / 4);
    });
  }
  /* Markers (each with its beat number counted from the first bar): one per steady section, and one per
     bar through a ramp, so the tempo moves only where the music speeds up or slows down. */
  const markers = [];
  const addMarker = (k, bpm) => markers.push({ time: Math.round(beats[k] * 10000) / 10000, bpm: Math.round(bpm * 1000) / 1000, beat: k - downbeat });
  for (const section of map.sections) {
    const first = Math.max(section.from, downbeat);
    if (first >= section.to - 1) continue;
    const steady = !section.ramp || Math.abs(section.bpmEnd / section.bpmStart - 1) < 0.003;
    if (steady) addMarker(first, 60 * (section.to - 1 - first) / (beats[section.to - 1] - beats[first]));
    else for (let k = first; k < section.to - 1; k += 4) addMarker(k, 60 * (Math.min(k + 4, section.to - 1) - k) / (beats[Math.min(k + 4, section.to - 1)] - beats[k]));
  }
  const firstBeat = beats[downbeat] ?? 0;
  // Neighbouring markers within 0.4 % of each other are one tempo (as opendj's gridfit merges sections):
  // the merged marker's tempo spans the beats up to the next one exactly.
  for (let index = markers.length - 2; index >= 0; index -= 1) {
    if (Math.abs(markers[index + 1].bpm / markers[index].bpm - 1) >= 0.004) continue;
    const startBeat = markers[index].beat + downbeat;
    const endBeat = index + 2 < markers.length ? markers[index + 2].beat + downbeat : beats.length - 1;
    markers[index].bpm = Math.round((60 * (endBeat - startBeat) / (beats[endBeat] - beats[startBeat])) * 1000) / 1000;
    markers.splice(index + 1, 1);
  }
  const tempos = markers.map(marker => marker.bpm);
  const result = {
    version: GRID_MODEL_VERSION, bpm: Math.round(tempo * 1000) / 1000, firstBeat: Math.round(firstBeat * 10000) / 10000, markers,
    bpmMin: Math.min(...tempos), bpmMax: Math.max(...tempos), sections: map.sections.filter(section => !section.ramp).length + map.sections.filter(section => section.ramp).length,
    confidence: Math.round((snapped.filter(beat => beat.strong).length / Math.max(1, snapped.length)) * 100) / 100,
    steady: false, dynamic: true, duration: features.duration, beats, events: compactEvents(onsets)
  };
  if (phrases) {
    // Phrases on the modelled bars: each phrase starts on its bar's beat.
    const list = analyzePhrases(perBeat, downbeat, 60 / tempo, firstBeat, features.duration, features.structure);
    const barTime = bar => beats[downbeat + 4 * bar] ?? features.duration;
    result.phrases = list.map(phrase => ({ ...phrase, start: barTime((phrase.startBar || 1) - 1), end: Math.min(features.duration, barTime((phrase.startBar || 1) - 1 + phrase.bars)) }));
  }
  return result;
}
/* Sixteenth-note fit: the share of the attack energy within 10 ms of a 16th note of `bpm` (at the best
   phase). Syncopated music (breakbeat, garage, trap, dub, jersey, reggaeton) puts its kicks off the beat,
   but every hit still lands on a 16th of the true tempo; at a wrong tempo many fall between its 16ths. */
function sixteenthFit(events, bpm) {
  const step = 15000 / bpm; // a 16th note in ms
  const bins = Math.max(4, Math.round(step));
  const histogram = new Float64Array(bins);
  let total = 0;
  for (const [ms, weight] of events) {
    histogram[Math.floor(((ms % step) / step) * bins) % bins] += weight;
    total += weight;
  }
  let best = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    let sum = 0;
    for (let k = -10; k <= 10; k += 1) sum += histogram[(bin + k + bins) % bins];
    if (sum > best) best = sum;
  }
  return total ? best / total : 0;
}
function chooseTempo(envelope, onsets, hint, fixedTempo) {
  const first = refineTempo(envelope, hint);
  if (fixedTempo && hint > 0) return refineByFold(onsets, first);
  const events = [];
  for (let ms = 0; ms < onsets.length; ms += 1) if (onsets[ms]) events.push([ms, onsets[ms]]);
  const candidates = [];
  const add = (start, ratio) => {
    if (start < DJ_RANGE[0] || start > DJ_RANGE[1] || candidates.some(item => Math.abs(item.start / start - 1) < 0.01)) return;
    candidates.push({ ratio, start });
  };
  for (const ratio of [1, 2, 0.5, 1.5, 2 / 3, 4 / 3, 0.75, 4, 0.25]) add(first * ratio, ratio);
  if (!candidates.length) {
    let bpm = first;
    while (bpm < DJ_RANGE[0]) bpm *= 2;
    while (bpm > DJ_RANGE[1]) bpm /= 2;
    add(bpm, bpm / first);
  }
  // The whole DJ range is also scanned for the tempos whose 16th grid catches the most attack energy
  // (the first estimate can be off by any ratio on syncopated music, not only by the usual ones).
  const scan = [];
  for (let bpm = DJ_RANGE[0]; bpm <= DJ_RANGE[1]; bpm += 0.05) scan.push({ bpm, fit: sixteenthFit(events, bpm) });
  const peaks = scan.filter((point, index) => point.fit >= (scan[index - 1]?.fit ?? 0) && point.fit >= (scan[index + 1]?.fit ?? 0))
    .sort((a, b) => b.fit - a.fit).slice(0, 3);
  for (const peak of peaks) add(peak.bpm, 0);
  let best = null;
  for (const candidate of candidates) {
    const refined = refineByFold(onsets, candidate.ratio === 1 ? first : refineTempo(envelope, candidate.start));
    // Hits on the 16th grid, the groove repeating each half bar and bar, and the beat itself lining up.
    // The first estimate is kept unless another reading is clearly better.
    const fit = sixteenthFit(events, refined.bpm);
    const score = fit * fit * (0.3 + barPeriodicity(envelope, refined.bpm)) * (0.5 + refined.sharpness) * (candidate.ratio === 1 ? 1.05 : 1);
    if (!best || score > best.score) best = { ...refined, score };
  }
  return best;
}
// Produced music is made at a round tempo (128, 140, 174, sometimes 127.5): when the measured tempo is
// within 0.035 BPM of one and the beats line up as well there, the round value is used, as DJ software
// shows it. Over a 6-minute track 0.003 BPM is already 8 ms of drift at the end.
function roundTempo(onsets, folded) {
  for (const step of [1, 0.5]) {
    const round = Math.round(folded.bpm / step) * step;
    if (Math.abs(round - folded.bpm) > 0.035) continue;
    const result = foldPhase(onsets, 60 / round);
    if (result.peak >= folded.peak * 0.95) return { bpm: round, ...result };
  }
  return folded;
}
function refineByFold(onset, bpm) {
  let best = { bpm, ...foldPhase(onset, 60 / bpm) };
  for (const step of [0.0002, 0.00005]) {
    const centre = best.bpm;
    for (let k = -3; k <= 3; k += 1) {
      if (!k) continue;
      const candidate = centre * (1 + k * step);
      const result = foldPhase(onset, 60 / candidate);
      if (result.peak > best.peak) best = { bpm: candidate, ...result };
    }
  }
  return best;
}
// firstBeat is a bar start (beat "1"); markers describe a tempo that changes (one marker if steady).
/* options: variable — a track whose tempo really changes may get a variable grid (otherwise every track
   gets one fixed grid); beatThisDir — the folder of the Beat This! models, for the accuracy mode;
   structure — { python, script, cache } to run All-In-One too (accuracy mode, when installed); tapTempo —
   bpmHint is a tempo the user tapped: the tempo is refined around it (not searched for again) and still
   snapped to a whole BPM when the music agrees; downbeatHint — a time (s) the user marked as a bar's first
   beat: bar 1 is counted from the beat nearest to it. */
export async function analyzeGrid(filePath, { ffmpegPath = 'ffmpeg', bpmHint = null, fixedTempo = false, phrases = false, timeoutMs = 900000, onProgress = null, duration = 0, variable = false, beatThisDir = null, structure = null, tapTempo = false, downbeatHint = null } = {}) {
  // Decoding (with the spectrum) reports 0–85 % (0–60 % with the network, which then takes to 85 %);
  // tempo, grid and phrases the rest.
  const enhanced = beatThisReady(beatThisDir);
  const features = await decodeFeatures(filePath, ffmpegPath, timeoutMs, onProgress && (fraction => onProgress(fraction * (enhanced ? 0.6 : 0.85))), duration, enhanced);
  if (enhanced) {
    try {
      features.neural = await detectBeats(features.samples, beatThisDir);
    } catch (error) {
      if (process.env.MIXET_DEBUG_GRID) console.error('Beat This! 실패:', error.message);
    }
    features.samples = null;
  }
  if (structure?.python) {
    features.structure = await runStructure(filePath, structure);
    // Two networks' downbeats vote together for bar 1.
    if (features.structure?.downbeats?.length && features.neural) features.neural = { ...features.neural, downbeats: [...features.neural.downbeats, ...features.structure.downbeats].sort((a, b) => a - b) };
  }
  onProgress?.(0.88);
  if (Number.isFinite(Number(downbeatHint)) && downbeatHint !== null) features.downbeatHint = Number(downbeatHint);
  const envelope = onsetEnvelope(features.flux);
  if (envelope.length < FPS * 8) throw new Error('곡이 너무 짧아 박자를 분석할 수 없습니다.');
  const onsets = msOnsets(features);
  // The kick alone (low-band attacks, sustained bass discounted): it decides the phase when clear.
  const kickOnsets = msOnsets(features, { full: 0 });
  // Tempo along the track: only when it moves a lot (see below) may the grid follow the beats (dynamic);
  // otherwise it is one fixed grid.
  const local = localTempos(attackEvents(onsets), features.duration, envelope);
  let dynamicTempo = null;
  let hint = Number(bpmHint) || 0;
  if (local.length >= 6) {
    // The tempo most windows agree on (within 1.5 %). Windows reading a metrical alias of it (half,
    // double, 2:3, 3:4 …: the same groove counted differently) say nothing about tempo changes and are
    // left out; the rest decide whether the tempo really moves.
    const tempos = local.map(item => item.bpm);
    let dominant = null;
    for (const tempo of tempos) {
      const members = tempos.filter(other => Math.abs(other / tempo - 1) < 0.015);
      if (!dominant || members.length > dominant.members.length) dominant = { members, tempo: quantile(members, 0.5) };
    }
    const aliases = [0.5, 2 / 3, 0.75, 4 / 3, 1.5, 2];
    const consistent = tempos.filter(tempo => !aliases.some(ratio => Math.abs(tempo / dominant.tempo / ratio - 1) < 0.02));
    const median = quantile(consistent, 0.5);
    const iqr = (quantile(consistent, 0.75) - quantile(consistent, 0.25)) / median;
    const range = (quantile(consistent, 0.9) - quantile(consistent, 0.1)) / median;
    const inRange = tempo => {
      let value = tempo;
      while (value < DJ_RANGE[0]) value *= 2;
      while (value > DJ_RANGE[1]) value /= 2;
      return value;
    };
    // Real tempo changes move smoothly from window to window; estimates that only jump around (a
    // sparse arrangement) are noise, and the track keeps one steady grid.
    const ordered = local.map(item => item.bpm).filter(tempo => consistent.includes(tempo));
    const steps = ordered.slice(1).map((tempo, index) => Math.abs(tempo - ordered[index]));
    const spread = quantile(consistent, 0.9) - quantile(consistent, 0.1);
    const smoothChange = steps.length >= 4 && spread > 0 && quantile(steps, 0.5) < spread * 0.3;
    // Only a candidate: the track gets a dynamic grid only if one fixed grid cannot carry it (below).
    // A candidate only: the fixed and the dynamic grid are compared on the music below.
    // A step (a sudden change between two steady tempos) counts too: then most windows agree on one of
    // two tempos, and the windows still move as a whole.
    const twoTempos = range > 0.025 && consistent.filter(tempo => Math.abs(tempo / quantile(consistent, 0.1) - 1) < 0.01 || Math.abs(tempo / quantile(consistent, 0.9) - 1) < 0.01).length >= consistent.length * 0.7;
    if (consistent.length >= 6 && (iqr > 0.006 || range > 0.025) && (smoothChange || twoTempos)) dynamicTempo = inRange(median);
    // A steady track: the tempo the windows agree on is the starting point (a tempo set by hand stays).
    if (!(fixedTempo && hint > 0) && dominant.members.length >= tempos.length * 0.4) hint = inRange(dominant.tempo);
  }
  /* Fixed grid for a track whose tempo moves (variable grids turned off): the grid follows the longest
     steady part of the track (its tempo, and its beats for the phase), rather than whichever part is
     loudest, so most of the track sits on it. */
  let longest = null;
  if (dynamicTempo && !variable && !(fixedTempo && hint > 0)) {
    const parts = [];
    for (const [index, marker] of dynamicGrid(features, envelope, onsets, dynamicTempo, false, local).markers.entries()) {
      const last = parts.at(-1);
      if (last && Math.abs(marker.bpm / last.bpm - 1) < 0.005) continue;
      if (last) last.to = marker.time;
      parts.push({ bpm: marker.bpm, from: marker.time, to: features.duration });
    }
    longest = parts.reduce((best, part) => (!best || part.to - part.from > best.to - best.from ? part : best), null);
    if (longest && longest.to - longest.from >= 20) hint = longest.bpm;
    else longest = null;
  }
  // Accuracy mode: where the signal's tempo is a metrical alias of the network's (half, double, 2:3 …),
  // the network's octave is the one counted.
  const heard = neuralTempo(features.neural);
  if (heard && !(fixedTempo && Number(bpmHint) > 0)) {
    const reference = hint || heard;
    const ratio = reference / heard;
    if (Math.abs(ratio - 1) > 0.04 && [0.5, 2 / 3, 0.75, 4 / 3, 1.5, 2].some(alias => Math.abs(ratio / alias - 1) < 0.04)) hint = heard;
    else if (!hint) hint = heard;
  }
  // With a longest steady part, its tempo is refined (not searched for again over the whole track).
  if (tapTempo && Number(bpmHint) > 0) hint = Number(bpmHint);
  const chosen = chooseTempo(envelope, onsets, hint, fixedTempo || Boolean(longest) || (tapTempo && hint > 0));
  // A tempo set by hand stays; otherwise snapped as vynull does (whole BPM unless clearly fractional).
  const snappedBpm = fixedTempo && hint > 0 ? chosen.bpm : snapTempo(envelope, chosen.bpm);
  const folded = Math.abs(snappedBpm - chosen.bpm) > 1e-6 ? { bpm: snappedBpm, ...foldPhase(onsets, 60 / snappedBpm) } : roundTempo(onsets, chosen);
  if (longest) Object.assign(folded, foldPhase(onsets, 60 / folded.bpm, Math.round(longest.from * 1000), Math.round(longest.to * 1000)));
  const bpm0 = folded.bpm;
  const beat = 60 / bpm0;
  const bpm = Math.round(bpm0 * 1000) / 1000;
  const tracked = trackBeats(envelope, (FPS * 60) / bpm0).map(frame => frame / FPS);
  const snapped = tracked.map(time => snapToAttack(time, features.attack));
  const attacks = snapped.filter(attack => attack.strength > 0.5);
  const used = attacks.length >= 16 ? attacks : tracked.map(time => ({ time, strength: 1 }));
  // Phase: the mean position of the attacks on the beat circle, weighted by how clear they are.
  const circularMean = list => {
    let x = 0;
    let y = 0;
    let weight = 0;
    for (const attack of list) {
      const angle = (2 * Math.PI * attack.time) / beat;
      x += attack.strength * Math.cos(angle);
      y += attack.strength * Math.sin(angle);
      weight += attack.strength;
    }
    const angle = Math.atan2(y, x);
    return { phase: ((((angle / (2 * Math.PI)) % 1) + 1) % 1) * beat, r: weight ? Math.sqrt(x * x + y * y) / weight : 0, weight };
  };
  // Robust: attacks far from the beat (off-beat hats, a beat tracked onto a snare) are left out and the
  // mean taken again, so they cannot pull the grid. Confidence counts the left-out ones against it.
  const phaseOf = list => {
    let estimate = circularMean(list);
    const total = estimate.weight || 1;
    for (const tolerance of [0.2, 0.1, 0.06]) {
      const inside = list.filter(attack => Math.abs(wrapBeat((attack.time - estimate.phase) / beat)) <= tolerance);
      if (inside.length < Math.max(4, list.length * 0.3)) break;
      estimate = circularMean(inside);
    }
    return { phase: estimate.phase, r: estimate.r * Math.min(1, estimate.weight / total) };
  };
  // The grid's phase comes from the folded kick onsets; the tracked and snapped beats only serve as a
  // fallback for music without clear attacks. Where the low-band attacks alone fold clearly, they set the
  // phase: the full band also hears off-beat bass and hats, which can outweigh a kick under a bass line.
  const kickFold = longest ? foldPhase(kickOnsets, beat, Math.round(longest.from * 1000), Math.round(longest.to * 1000)) : foldPhase(kickOnsets, beat);
  if (kickFold.sharpness >= 0.35) Object.assign(folded, { phase: kickFold.phase, sharpness: Math.max(folded.sharpness, kickFold.sharpness) });
  const global = folded.sharpness > 0.04 ? { phase: folded.phase, r: Math.min(1, folded.sharpness * 1.6) } : phaseOf(used);
  // Accuracy mode: most of the network's beats half a beat away from the grid (and few on it): the grid
  // took the off-beats; it moves half a beat (onto the kicks there if they fold clearly).
  const sitting = neuralPhase(features.neural, global.phase, beat);
  if (sitting && sitting.offBeat >= 0.6 && sitting.onBeat < 0.2) {
    global.phase = (global.phase + beat / 2) % beat;
    const near = foldPhase(kickOnsets, beat);
    if (near.sharpness >= 0.2 && Math.abs(wrapBeat((near.phase - global.phase) / beat)) < 0.1) global.phase = near.phase;
  }
  const wrap = wrapBeat;
  /* Fixed grid first (as rekordbox and Serato do for almost every track). A dynamic grid is used only
     when the tempo really moves along the track and one fixed grid cannot carry it: the beats tracked
     one by one stray more than 35 ms from it in at least 30 % of the stretches of 16 beats. Produced
     music, and nearly all other music, stays on one fixed grid. */
  // A variable grid only when the setting allows it; in the accuracy mode the network's own beats have to
  // move by at least 10 BPM as well.
  const spread = neuralTempoSpread(features.neural);
  if (dynamicTempo && variable && (spread === null || spread >= 10)) {
    // Both grids are built, and the dynamic one is used only if it clearly carries the music better.
    // A fixed grid that fits the music always wins.
    const fixedBeats = [];
    for (let time = global.phase; time < features.duration; time += beat) fixedBeats.push(time);
    const dynamic = dynamicGrid(features, envelope, onsets, dynamicTempo, phrases, local);
    const fixedShare = onBeatShare(onsets, fixedBeats);
    const dynamicShare = onBeatShare(onsets, dynamic.beats);
    /* Used only for a real, large tempo change (at least 15 BPM between the slowest and fastest part),
       when the tempo map catches clearly more of the music than one fixed grid (1.25 times as many
       attacks on a beat; sparse music has few attacks on any grid, so no absolute share is asked). A
       change by a metrical ratio (1.5, 2, 4/3 or their inverses) is a half- or double-time part of a
       steady track read as a tempo jump, and stays on the fixed grid. */
    const moves = dynamic.bpmMax - dynamic.bpmMin >= 15;
    const ratio = dynamic.bpmMax / dynamic.bpmMin;
    const metrical = [1.5, 2, 4 / 3, 3].some(alias => Math.abs(ratio / alias - 1) < 0.04);
    if (moves && !metrical && dynamicShare >= 0.15 && dynamicShare >= fixedShare * 1.25 && dynamic.sections <= 8) {
      delete dynamic.beats;
      dynamic.enhanced = Boolean(features.neural);
      dynamic.structure = Boolean(features.structure);
      return dynamic;
    }
  }
  const markers = [];
  // Bar start: beats of the whole track on the grid, then the beat position where bars begin.
  const beatTimes = [];
  for (let time = global.phase; time < features.duration; time += beat) beatTimes.push(time);
  const perBeat = beatFeatures(features, beatTimes);
  const downbeat = chooseDownbeat(features, envelope, beatTimes, perBeat);
  const firstDownbeat = global.phase + downbeat * beat;
  // The grid's first beat is the earliest bar start at or after 0.
  const bar = beat * 4;
  const firstBeat = ((firstDownbeat % bar) + bar) % bar;
  if (!markers.length) markers.push({ time: Math.round(firstBeat * 10000) / 10000, bpm, beats: null });
  const result = {
    version: GRID_MODEL_VERSION, bpm, firstBeat: Math.round(firstBeat * 10000) / 10000, markers,
    confidence: Math.round(global.r * 100) / 100, steady: markers.length === 1, duration: features.duration,
    enhanced: Boolean(features.neural), structure: Boolean(features.structure), events: compactEvents(onsets)
  };
  if (phrases) result.phrases = analyzePhrases(perBeat, downbeat, beat, firstDownbeat - Math.floor(firstDownbeat / bar) * bar, features.duration, features.structure);
  return result;
}
