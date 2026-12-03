// Waveform and precise beat grid for mix mode, from one ffmpeg decode (11025 Hz mono, processed while
// it streams, so long DJ mixes do not need much memory):
// - peaks: overall level, 100 points per second;
// - bands: low (< 200 Hz), mid and high (> 2 kHz) levels at the same rate, for a DJ-style 3-band waveform;
// - grid: tempo to 0.01 BPM and the time of the first beat (beats are firstBeat + n * 60 / bpm).
//
// The grid is found by "folding" an onset envelope (rises in loudness, 200 per second, weighted over
// the three bands) at every candidate beat length: when the candidate is right, the onsets of the whole
// track pile up at the same phase. Candidates are searched around the existing BPM estimate (which
// already decided between half and double tempo), so the result keeps its octave but gains precision.
import { spawn } from 'node:child_process';

const SAMPLE_RATE = 11025;
export const WAVEFORM_RATE = 100;
const WINDOW = Math.round(SAMPLE_RATE / WAVEFORM_RATE);
const ONSET_HOP = 55;
const ONSET_RATE = SAMPLE_RATE / ONSET_HOP; // about 200 per second
// The detailed 3-band waveform (like rekordbox's 3Band view): the peak of each band at about 400 points
// per second, so every kick, snare and hat shows as its own shape when zoomed in.
const DETAIL_WINDOW = 28;
export const DETAIL_RATE = SAMPLE_RATE / DETAIL_WINDOW;
export const GRID_VERSION = 1;

export function analyzeTrack(filePath, { ffmpegPath = 'ffmpeg', bpmHint = null, timeoutMs = 600000, onProgress = null, duration = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-v', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const lowCoef = Math.exp((-2 * Math.PI * 200) / SAMPLE_RATE);
    const highCoef = Math.exp((-2 * Math.PI * 2000) / SAMPLE_RATE);
    let lp200 = 0;
    let lp2000 = 0;
    // Steeper band split for the detailed waveform (two poles each), so a kick's thump stays in the
    // low band and a hat's sizzle in the high band.
    let dLow1 = 0;
    let dLow2 = 0;
    let dHigh1 = 0;
    let dHigh2 = 0;
    const detailLowCoef = Math.exp((-2 * Math.PI * 180) / SAMPLE_RATE);
    const detailHighCoef = Math.exp((-2 * Math.PI * 2500) / SAMPLE_RATE);
    const peaks = [];
    const lows = [];
    const mids = [];
    const highs = [];
    const onset = [];
    let peak = 0;
    let lowPeak = 0;
    let midPeak = 0;
    let highPeak = 0;
    let count = 0;
    let hopCount = 0;
    let hopLow = 0;
    let hopMid = 0;
    let hopHigh = 0;
    let previous = [0, 0, 0];
    const detailLow = [];
    const detailMid = [];
    const detailHigh = [];
    let windowLow = 0;
    let windowMid = 0;
    let windowHigh = 0;
    let detailCount = 0;
    let carry = Buffer.alloc(0);
    let decoded = 0;
    child.stdout.on('data', chunk => {
      decoded += chunk.length;
      if (onProgress && duration > 0) onProgress(Math.min(1, decoded / (duration * SAMPLE_RATE * 2)));
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 2);
      for (let offset = 0; offset < usable; offset += 2) {
        const sample = data.readInt16LE(offset) / 32768;
        lp200 = (1 - lowCoef) * sample + lowCoef * lp200;
        lp2000 = (1 - highCoef) * sample + highCoef * lp2000;
        const low = lp200;
        const mid = lp2000 - lp200;
        const high = sample - lp2000;
        const level = Math.abs(sample);
        if (level > peak) peak = level;
        if (Math.abs(low) > lowPeak) lowPeak = Math.abs(low);
        if (Math.abs(mid) > midPeak) midPeak = Math.abs(mid);
        if (Math.abs(high) > highPeak) highPeak = Math.abs(high);
        hopLow += low * low;
        hopMid += mid * mid;
        hopHigh += high * high;
        hopCount += 1;
        if (hopCount === ONSET_HOP) {
          const energies = [Math.log1p(hopLow * 400), Math.log1p(hopMid * 400), Math.log1p(hopHigh * 400)];
          onset.push(Math.max(0, energies[0] - previous[0]) + 0.8 * Math.max(0, energies[1] - previous[1]) + 0.5 * Math.max(0, energies[2] - previous[2]));
          previous = energies;
          hopLow = 0;
          hopMid = 0;
          hopHigh = 0;
          hopCount = 0;
        }
        dLow1 = (1 - detailLowCoef) * sample + detailLowCoef * dLow1;
        dLow2 = (1 - detailLowCoef) * dLow1 + detailLowCoef * dLow2;
        dHigh1 = (1 - detailHighCoef) * sample + detailHighCoef * dHigh1;
        dHigh2 = (1 - detailHighCoef) * dHigh1 + detailHighCoef * dHigh2;
        const bandLow = Math.abs(dLow2);
        const bandHigh = Math.abs(sample - dHigh2);
        const bandMid = Math.abs(dHigh2 - dLow2);
        if (bandLow > windowLow) windowLow = bandLow;
        if (bandMid > windowMid) windowMid = bandMid;
        if (bandHigh > windowHigh) windowHigh = bandHigh;
        detailCount += 1;
        if (detailCount === DETAIL_WINDOW) {
          detailLow.push(windowLow);
          detailMid.push(windowMid);
          detailHigh.push(windowHigh);
          windowLow = 0;
          windowMid = 0;
          windowHigh = 0;
          detailCount = 0;
        }
        count += 1;
        if (count === WINDOW) {
          peaks.push(peak);
          lows.push(lowPeak);
          mids.push(midPeak);
          highs.push(highPeak);
          peak = 0;
          lowPeak = 0;
          midPeak = 0;
          highPeak = 0;
          count = 0;
        }
      }
      carry = data.subarray(usable);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (count) {
        peaks.push(peak);
        lows.push(lowPeak);
        mids.push(midPeak);
        highs.push(highPeak);
      }
      if (code !== 0 && !peaks.length) return reject(new Error('파형을 만들지 못했습니다.'));
      const scale = values => Math.max(1e-6, percentile(values, 0.995));
      const toBytes = (values, max) => Buffer.from(values.map(value => Math.min(255, Math.round((value / max) * 255))));
      const max = scale(peaks);
      // The three bands share one scale so their relative loudness stays visible.
      const bandMax = Math.max(scale(lows), scale(mids), scale(highs));
      const grid = beatGrid(onset, bpmHint);
      // Detailed bands as bytes (low, mid, high interleaved). Each band is scaled to its own loud parts so
      // hats stay visible next to the kick; the display decides how tall each band is drawn.
      const detail = Buffer.alloc(detailLow.length * 3);
      const detailScale = [detailLow, detailMid, detailHigh].map(values => Math.max(1e-6, percentile(values, 0.998)));
      for (let index = 0; index < detailLow.length; index += 1) {
        detail[index * 3] = Math.min(255, Math.round((detailLow[index] / detailScale[0]) * 255));
        detail[index * 3 + 1] = Math.min(255, Math.round((detailMid[index] / detailScale[1]) * 255));
        detail[index * 3 + 2] = Math.min(255, Math.round((detailHigh[index] / detailScale[2]) * 255));
      }
      resolve({
        detailRate: DETAIL_RATE,
        detail: detail.toString('base64'),
        rate: WAVEFORM_RATE,
        duration: peaks.length / WAVEFORM_RATE,
        peaks: toBytes(peaks, max).toString('base64'),
        bands: [toBytes(lows, bandMax), toBytes(mids, bandMax), toBytes(highs, bandMax)].map(bytes => bytes.toString('base64')),
        grid,
        firstBeat: grid?.firstBeat ?? 0,
        // Where the music really starts and ends (quiet intros/outros left out), used by automatic mixing.
        soundStart: soundEdge(peaks, max, 1),
        soundEnd: soundEdge(peaks, max, -1)
      });
    });
  });
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  if (values.length < 200) return values.reduce((a, b) => Math.max(a, b), 0);
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.floor(sorted.length * fraction)];
}

function soundEdge(peaks, max, direction) {
  const threshold = max * 0.08;
  if (direction > 0) {
    for (let index = 0; index < peaks.length; index += 1) if (peaks[index] > threshold) return index / WAVEFORM_RATE;
    return 0;
  }
  for (let index = peaks.length - 1; index >= 0; index -= 1) if (peaks[index] > threshold) return (index + 1) / WAVEFORM_RATE;
  return peaks.length / WAVEFORM_RATE;
}

// How strongly the onsets pile up at one phase when folded at `period` frames: the best phase bin
// against the average one (bins smoothed so a beat on a bin edge still counts).
const BINS = 64;
function foldScore(onset, period, histogram) {
  histogram.fill(0);
  let phase = 0;
  for (let index = 0; index < onset.length; index += 1) {
    histogram[Math.floor((phase / period) * BINS) % BINS] += onset[index];
    phase += 1;
    if (phase >= period) phase -= period;
  }
  let best = -Infinity;
  let bestBin = 0;
  let total = 0;
  for (let bin = 0; bin < BINS; bin += 1) {
    const smoothed = histogram[(bin + BINS - 1) % BINS] * 0.5 + histogram[bin] + histogram[(bin + 1) % BINS] * 0.5;
    total += histogram[bin];
    if (smoothed > best) {
      best = smoothed;
      bestBin = bin;
    }
  }
  return { score: best - (total / BINS) * 2, bin: bestBin };
}

function beatGrid(onset, bpmHint) {
  if (onset.length < ONSET_RATE * 8) return null;
  const histogram = new Float64Array(BINS);
  const search = (from, to, step) => {
    let best = null;
    for (let bpm = from; bpm <= to; bpm += step) {
      const result = foldScore(onset, (ONSET_RATE * 60) / bpm, histogram);
      if (!best || result.score > best.score) best = { ...result, bpm };
    }
    return best;
  };
  // Long tracks (DJ mixes) are searched more coarsely, since every candidate scans the whole track.
  const long = onset.length > ONSET_RATE * 600;
  const coarse = Number(bpmHint) > 0 ? { bpm: Number(bpmHint) } : search(75, 185, long ? 0.5 : 0.25);
  if (!coarse) return null;
  const wide = search(coarse.bpm * 0.97, coarse.bpm * 1.03, long ? 0.05 : 0.02);
  const fine = search(wide.bpm - 0.05, wide.bpm + 0.05, 0.005);
  const bpm = Math.round(fine.bpm * 100) / 100;
  const period = (ONSET_RATE * 60) / bpm;
  // Phase: the centre of the best bin, refined with its neighbours.
  const { bin } = foldScore(onset, period, histogram);
  const left = histogram[(bin + BINS - 1) % BINS];
  const centre = histogram[bin];
  const right = histogram[(bin + 1) % BINS];
  const denominator = left - 2 * centre + right;
  const offset = denominator ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denominator)) : 0;
  const phaseFrames = (((bin + 0.5 + offset) / BINS) * period + period) % period;
  // The onset envelope reacts a little after the attack; half a hop corrects for it.
  const firstBeat = Math.max(0, (phaseFrames - 0.5) / ONSET_RATE);
  return { bpm, firstBeat: Math.round(firstBeat * 10000) / 10000, version: GRID_VERSION };
}
