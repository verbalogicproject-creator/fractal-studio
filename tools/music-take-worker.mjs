import { parentPort, workerData } from "node:worker_threads";
import { readFile, writeFile } from "node:fs/promises";
import { analyseKey, analyseTempo } from "../packages/engine/music/asset-analysis.ts";
import { inspectSongTake } from "../packages/engine/playlist-wav-store.ts";
import { prepareResidentWav } from "../packages/engine/resident-wav.ts";
import { prepareStretch } from "../packages/engine/playlist-stretch.ts";

async function prepareTake() {
  const { input, output, worklet, bpm, frames, override, vocal } = workerData;
  if (vocal) {
    const song = await inspectSongTake(input);
    const tempo = analyseTempo(song.excerpt, song.rate);
    const tonality = analyseKey(song.excerpt, song.rate);
    return { analysis: { frames: song.frames, seconds: song.frames / song.rate, rms: song.rms, peaks: song.peaks,
      analysedSeconds: song.excerpt.length / song.rate, tempo: tempo.bpm ? tempo : null,
      tonality: tonality.strength > 0.08 ? tonality : null } };
  }
  const raw = prepareResidentWav(await readFile(input), undefined, 30);
  if (raw.rate !== 48000) throw new Error("The ACE preview requires 48 kHz output");
  const [left, right = left] = raw.channels;
  const mono = new Float32Array(raw.frames);
  let peak = 0, dry = 0, energy = 0;
  for (let i = 0; i < raw.frames; i++) {
    mono[i] = (left[i] + right[i]) * 0.5;
    energy += mono[i] ** 2;
    dry += (left[i] ** 2 + right[i] ** 2) * 0.5;
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  if (peak < 0.0001) throw new Error("The generator produced silence.");
  const signal = energy > 0.02 * dry ? mono : left;
  const tempo = analyseTempo(signal, raw.rate);
  const tonality = analyseKey(signal, raw.rate);
  const [early, late] = [signal.subarray(0, Math.ceil(raw.frames * 0.67)), signal.subarray(Math.floor(raw.frames * 0.33))].map(section => analyseTempo(section, raw.rate));
  function near(hint) {
    return [hint, hint * 2, hint / 2].reduce((best, value) => Math.abs(value - bpm) < Math.abs(best - bpm) ? value : best);
  }
  const measured = near(tempo.bpm);
  const drift = early.confidence >= 0.25 && late.confidence >= 0.25 && Math.abs(near(early.bpm) - near(late.bpm)) > bpm * 0.035;
  const peaks = Array.from({ length: 112 }, (_, bin) => {
    let min = 0, max = 0;
    for (let i = Math.floor(bin * raw.frames / 112); i < Math.floor((bin + 1) * raw.frames / 112); i++) {
      min = Math.min(min, left[i], right[i]);
      max = Math.max(max, left[i], right[i]);
    }
    return [min, max];
  });
  const analysis = { frames: raw.frames, seconds: raw.frames / raw.rate, tempo: tempo.bpm ? tempo : null,
    tonality: tonality.strength > 0.08 ? tonality : null, drift, peaks, rms: Math.sqrt(dry / raw.frames) };
  const downbeat = override?.downbeat ?? tempo.beats.find(beat => beat >= 0) ?? 0;
  const sourceBpm = override?.bpm ?? measured;
  let fit;
  if (bpm && (!worklet || !frames)) fit = { reason: "Pitch-preserving fitting is unavailable for this range." };
  else if (bpm && !override && (drift || tempo.confidence < 0.25 || Math.abs(sourceBpm - bpm) > bpm * 0.10)) {
    fit = { reason: "Check the detected pulse and set the downbeat before fitting." };
  } else if (bpm) {
    const seam = Math.min(Math.round(raw.rate * 0.020), Math.floor(frames / 8));
    const offset = Math.round(downbeat * raw.rate);
    const sourceFrames = Math.ceil((frames + seam) * sourceBpm / bpm);
    if (offset + sourceFrames > raw.frames) fit = { reason: "This take has too little audio after the downbeat to cover the range." };
    else {
      const excerpt = { ...raw, frames: sourceFrames, channels: raw.channels.map(channel => channel.slice(offset, offset + sourceFrames)) };
      const stretched = prepareStretch(await readFile(worklet, "utf8"))(excerpt, { frames: frames + seam, speed: sourceBpm / bpm }, 3 * 1024 * 1024);
      const channels = stretched.channels.length;
      const wav = Buffer.alloc(44 + frames * channels * 4);
      wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(3, 20); wav.writeUInt16LE(channels, 22);
      wav.writeUInt32LE(raw.rate, 24); wav.writeUInt32LE(raw.rate * channels * 4, 28);
      wav.writeUInt16LE(channels * 4, 32); wav.writeUInt16LE(32, 34); wav.write("data", 36);
      wav.writeUInt32LE(wav.length - 44, 40);
      for (let i = 0; i < frames; i++) {
        stretched.channels.forEach((channel, index) => {
          const blend = i < seam ? i / seam : 1;
          const sample = i < seam ? channel[i] * blend + channel[frames + i] * (1 - blend) : channel[i];
          wav.writeFloatLE(sample, 44 + ((i * channels + index) * 4));
        });
      }
      await writeFile(output, wav, { flag: "wx" });
      fit = { frames, bpm: sourceBpm, downbeat };
    }
  }
  return { analysis, fit };
}

parentPort.postMessage(await prepareTake());
