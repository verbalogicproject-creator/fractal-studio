import { parentPort, workerData } from "node:worker_threads";
import { analyseKey, analyseTempo } from "../packages/engine/music/asset-analysis.ts";
import { prepareResidentWav } from "../packages/engine/resident-wav.ts";

const sample = prepareResidentWav(workerData);
const [left, right] = sample.channels;
let mono = left;
if (right) {
  const mixed = new Float32Array(sample.frames);
  let dry = 0, combined = 0;
  for (let i = 0; i < sample.frames; i++) {
    mixed[i] = (left[i] + right[i]) * 0.5;
    dry += left[i] * left[i] + right[i] * right[i];
    combined += mixed[i] * mixed[i];
  }
  // Analyse one channel when a wide or opposing-polarity source cancels in mono.
  if (combined > dry * 0.02) mono = mixed;
}
const tempo = analyseTempo(mono, sample.rate);
const tonality = analyseKey(mono, sample.rate);
parentPort.postMessage({
  analysedSeconds: sample.frames / sample.rate,
  tempo: tempo.bpm > 0 ? tempo : null,
  tonality: tonality.strength > 0 ? tonality : null,
});
