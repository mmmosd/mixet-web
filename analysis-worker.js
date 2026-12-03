// Runs one analysis (BPM/key, waveform or beat grid) in its own process, so several tracks are analysed
// at once on separate cores, the server stays responsive while they run, and a crash in native code (the
// neural network's runtime) ends only this analysis, never the server.
import childProcess from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';

// The decoders this analysis starts run at a lower CPU priority, so playback, mix rendering and the web
// server stay responsive while the library is analysed.
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  try { if (child.pid) os.setPriority(child.pid, 10); } catch { /* not permitted here: normal priority */ }
  return child;
};
syncBuiltinESMExports();

// Without the server (it stopped or restarted) the analysis has no one to report to.
process.on('disconnect', () => process.exit(0));
const send = message => new Promise(resolve => process.send(message, () => resolve()));
// The job comes as the first message from the server.
const { task, filePath, options } = await new Promise(resolve => process.once('message', resolve));
const load = {
  audio: async () => (await import('./audio-analysis.js')).analyzeAudioFile,
  energy: async () => (await import('./audio-analysis.js')).analyzeEnergy,
  waveform: async () => (await import('./waveform.js')).analyzeTrack,
  grid: async () => (await import('./grid-analysis.js')).analyzeGrid
}[task];

let lastPercent = -1;
const onProgress = fraction => {
  const percent = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  if (percent === lastPercent) return;
  lastPercent = percent;
  process.send({ progress: fraction });
};

try {
  if (!load) throw new Error(`unknown analysis task: ${task}`);
  const run = await load();
  const result = await run(filePath, { ...options, onProgress });
  await send({ result });
} catch (error) {
  await send({ error: String(error?.message || error) });
}
process.exit(0);
