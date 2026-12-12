import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMusicStudio, musicRecipe } from "../tools/composer-music.mjs";
import { inspectSongTake } from "../packages/engine/playlist-wav-store.ts";

const project = { id: "music-test", ppq: 960, end: 30720, lanes: [{ id: "music" }],
  meter: [{ tick: 0, numerator: 4, denominator: 4 }], tempo: [{ tick: 0, bpm: 145 }] };
const request = { start: 0, end: 15360, laneId: "music", template: "percussion",
  prompt: "Dry hats and shakers", key: "F# minor", seed: 31, alternatives: 2 };

test("recipe takes the selected tempo and range and respects the model minimum", () => {
  const recipe = musicRecipe(project, request);
  assert.equal(recipe.frames, 317793);
  assert.equal(recipe.seconds, 10);
  assert.equal(recipe.bpm, 145);
  assert.match(recipe.caption, /Dry hats and shakers.*145 BPM.*F# minor/);
  assert.throws(() => musicRecipe(project, { ...request, laneId: "missing" }), /range, track/);
  assert.throws(() => musicRecipe(project, { ...request, key: "21" }), /F# minor/);
});

test("generate queues during native activity, keeps separate takes, and recovers them offline", async () => {
  const data = await mkdtemp(join(tmpdir(), "fractal-music-test-"));
  let busy = true;
  const submitted = [];
  const listeners = new Set();
  const jobs = new Map();
  const folder = join(data, "AI-Genrated-Clips");
  let studio;
  try {
    const connect = async () => ({ provenance: { runtime: "fixture" }, broker: {
      submit(task) {
        submitted.push(task);
        const job = { id: `job-${task.seed}`, status: "running", progress: 0 };
        jobs.set(job.id, job);
        void (async () => {
          const dir = join(data, "gpu/outputs", job.id);
          await mkdir(dir, { recursive: true });
          const file = join(dir, "main.wav");
          const frames = 48000 * 10;
          const wav = Buffer.alloc(44 + frames * 2);
          wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
          wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32);
          wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
          for (let i = 0; i < frames; i++) {
            const beat = (i * 145 / (48000 * 60)) % 1;
            wav.writeInt16LE(Math.round(14000 * Math.exp(-beat * 30) * Math.sin(i * 0.075)), 44 + i * 2);
          }
          await writeFile(file, wav);
          Object.assign(job, { status: "done", files: [{ role: "main", path: file }], meta: { seed: task.seed } });
          for (const listener of listeners) listener(job);
        })();
        return job;
      },
      get(id) { return jobs.get(id); },
      onJob(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async unload() {},
      async close() {},
    } });
    const options = { data, folder, availableRam: () => 10000000, isAudioBusy: () => busy, connect };
    studio = await createMusicStudio(options);
    const job = await studio.submit(project, request);
    await sleep(400);
    assert.equal(submitted.length, 0);
    busy = false;
    for (let i = 0; i < 150 && !["done", "failed"].includes(job.status); i++) await sleep(100);
    assert.equal(job.status, "done", job.message);
    assert.deepEqual(job.takes.map(take => take.seed), [31, 32]);
    const [take] = job.takes;
    assert.equal(take.analysis.peaks.length, 112);
    assert.equal((await readFile((await studio.take(project.id, take.id, "raw")).path)).subarray(0, 4).toString(), "RIFF");
    await assert.rejects(studio.take("another-project", take.id, "raw"), /unavailable/);
    await studio.favorite(project.id, take.id, true);
    await studio.close();
    const saved = join(data, "music-jobs", `${job.id}.json`);
    await writeFile(saved, JSON.stringify({ ...job, status: "running" }));
    studio = await createMusicStudio({ ...options, connect: () => { throw new Error("Offline"); } });
    assert.equal(studio.list(project.id)[0].status, "failed");
    assert.equal(studio.list(project.id)[0].takes[0].favorite, true);
  } finally {
    await studio?.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("vocal recipes preserve exact lyrics independently of the text prompt and Playlist duration", () => {
  const lyrics = "[Verse]\nLeave the light on  \n\n[Chorus]\nWe hear the night\n";
  const vocal = { ...request, template: "vocal", songSeconds: 75, lyrics, language: "en" };
  const recipe = musicRecipe(project, vocal);
  assert.equal(recipe.lyrics, lyrics);
  assert.equal(recipe.language, "en");
  assert.equal(recipe.seconds, 75);
  assert.equal(recipe.frames, 317793);
  assert.doesNotMatch(recipe.caption, /Leave the light|Instrumental/);
  assert.throws(() => musicRecipe(project, { ...vocal, lyrics: "    " }), /lyrics/);
  assert.throws(() => musicRecipe(project, { ...vocal, songSeconds: 91 }), /60–90 seconds/);
  assert.throws(() => musicRecipe(project, { ...vocal, language: "zz" }), /supported vocal language/);
});

test("analyses a long take in blocks and retains just the first 15 seconds of analysis samples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fractal-song-take-"));
  try {
    const path = join(dir, "song.wav");
    const frames = 70 * 48000;
    const wav = Buffer.alloc(44 + frames * 4);
    wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(192000, 28); wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
    // Opposite-polarity channels exercise the analysis fallback. A late
    // transient verifies the waveform covers the entire take.
    wav.writeInt16LE(8192, 44);
    wav.writeInt16LE(-8192, 46);
    wav.writeInt16LE(24576, wav.length - 4);
    await writeFile(path, wav);
    const take = await inspectSongTake(path);
    assert.equal(take.frames, frames);
    assert.equal(take.excerpt.length, 15 * 48000);
    assert.equal(take.excerpt[0], 0.25);
    assert.deepEqual(take.peaks.at(-1), [0, 0.75]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
