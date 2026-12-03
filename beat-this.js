/* Neural beat and downbeat detection with Beat This! (Foscarin, Schlüter and Widmer, ISMIR 2024; MIT
   licence), as openDJ runs it (its beatthis.rs, through the beat-this-rs pipeline): mono 22.05 kHz audio →
   the mel model → the small beat model in 1500-frame chunks (30 s at 50 fps, 6-frame borders, earlier
   chunks win where they overlap) → frames whose logit is positive and the largest within ±3 frames,
   neighbours merged → times; each downbeat is moved onto the nearest beat. The two ONNX models are the ones
   openDJ publishes (stem-models release), checked against its SHA-256s. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const BEAT_THIS_MODELS = [
  { name: 'beat-this-mel.onnx', sha256: 'fdd59e65c515331308e4c8841edf99972deca646bdf6197744c2a5b7755e3de9' },
  { name: 'beat-this-small.onnx', sha256: 'a5f8d39d989f31859454ba27afe61c5317ca95e4d9373e6853e5361b8937172f' }
];
const MODEL_URL = 'https://github.com/sebastian-beca/opendj/releases/download/stem-models/';
const FPS = 50;
const CHUNK = 1500;
const BORDER = 6;
const STRIDE = CHUNK - 2 * BORDER;

// The models in `dir`, downloaded (and checked) when missing; true when both are there.
export async function ensureBeatThisModels(dir) {
  await fsp.mkdir(dir, { recursive: true });
  for (const model of BEAT_THIS_MODELS) {
    const target = path.join(dir, model.name);
    if (fs.existsSync(target)) continue;
    const response = await fetch(MODEL_URL + model.name);
    if (!response.ok) throw new Error(`Beat This! 모델을 받지 못했습니다 (${response.status})`);
    const data = Buffer.from(await response.arrayBuffer());
    if (crypto.createHash('sha256').update(data).digest('hex') !== model.sha256) throw new Error(`Beat This! 모델 ${model.name}의 해시가 맞지 않습니다`);
    await fsp.writeFile(`${target}.part`, data);
    await fsp.rename(`${target}.part`, target);
  }
  return true;
}
export function beatThisReady(dir) {
  return Boolean(dir) && BEAT_THIS_MODELS.every(model => fs.existsSync(path.join(dir, model.name)));
}

// The two sessions, loaded once per worker (a promise, so analyses starting together share one load; a
// failed load is tried again next time).
let loading = null;
function sessions(dir) {
  loading ??= (async () => {
    const ort = (await import('onnxruntime-node')).default;
    const options = { intraOpNumThreads: 2, interOpNumThreads: 1 };
    return {
      ort,
      mel: await ort.InferenceSession.create(path.join(dir, BEAT_THIS_MODELS[0].name), options),
      beat: await ort.InferenceSession.create(path.join(dir, BEAT_THIS_MODELS[1].name), options)
    };
  })().catch(error => { loading = null; throw error; });
  return loading;
}
function peaks(logits) {
  const raw = [];
  for (let i = 0; i < logits.length; i += 1) {
    if (!(logits[i] > 0)) continue;
    let isMax = true;
    for (let j = Math.max(0, i - 3); j < Math.min(logits.length, i + 4); j += 1) if (logits[j] > logits[i]) { isMax = false; break; }
    if (isMax) raw.push(i);
  }
  const out = [];
  let p = raw[0];
  let c = 1;
  for (let k = 1; k < raw.length; k += 1) {
    if (raw[k] - p <= 1) { c += 1; p += (raw[k] - p) / c; } else { out.push(p); p = raw[k]; c = 1; }
  }
  if (raw.length) out.push(p);
  return out.map(frame => frame / FPS);
}
// Beat and downbeat times (seconds) of mono 22050 Hz samples.
export async function detectBeats(samples, dir) {
  const { ort, mel, beat } = await sessions(dir);
  const melOut = await mel.run({ audio_pcm: new ort.Tensor('float32', samples, [1, samples.length]) });
  const spec = melOut.mel_spectrogram;
  const frames = spec.dims[1];
  const bins = spec.dims[2];
  const beatLogits = new Float32Array(frames).fill(-Infinity);
  const downLogits = new Float32Array(frames).fill(-Infinity);
  const starts = [];
  for (let pos = -BORDER; pos < frames - BORDER; pos += STRIDE) starts.push(pos);
  if (frames > STRIDE) starts[starts.length - 1] = frames - (CHUNK - BORDER);
  for (const start of [...starts].reverse()) {
    const from = Math.max(0, start);
    const to = Math.min(frames, start + CHUNK);
    const padLeft = Math.max(0, -start);
    const padRight = Math.max(0, Math.min(BORDER, start + CHUNK - frames));
    const length = padLeft + (to - from) + padRight;
    const data = new Float32Array(length * bins);
    data.set(spec.data.subarray(from * bins, to * bins), padLeft * bins);
    const out = await beat.run({ spectrogram: new ort.Tensor('float32', data, [1, length, bins]) });
    for (let k = BORDER; k < length - BORDER; k += 1) {
      const t = start + k;
      if (t >= 0 && t < frames) { beatLogits[t] = out.beat.data[k]; downLogits[t] = out.downbeat.data[k]; }
    }
  }
  const beats = peaks(beatLogits);
  const nearest = time => beats.reduce((best, b) => (Math.abs(b - time) < Math.abs(best - time) ? b : best), beats[0]);
  const downbeats = beats.length ? [...new Set(peaks(downLogits).map(nearest))].sort((a, b) => a - b) : [];
  return { beats, downbeats };
}
