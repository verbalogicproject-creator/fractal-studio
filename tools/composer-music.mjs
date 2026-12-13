import { spawn } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { constants, createReadStream, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rename, statfs, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { barAt } from "../packages/engine/musical-grid.ts";
import { spliceRepaint, waveExcerpt, writeRepaintContext, rate } from "./music-repaint.mjs";
import { vocalLanguages } from "../packages/engine/music/vocal-languages.ts";
import { inspectPlaylistFile } from "../packages/engine/playlist-wav-store.ts";
import { frameAtTick } from "../packages/engine/automation.ts";

export const stemsModes = {
  two: ["vocals", "no_vocals"],
  four: ["vocals", "drums", "bass", "other"],
};
export const stemLabels = { vocals: "Vocals", no_vocals: "Backing", drums: "Drums", bass: "Bass", other: "Other" };
export const musicModelRoot = "/run/media/eyaln/Drive D/RAG-pipeline/models/ai-music";
const token = /^[a-f0-9-]{36}$/;
const finished = new Set(["done", "failed", "cancelled"]);
const minRam = 8 * 1024 ** 2;
function ramAvailable() {
  try { return Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]); }
  catch { return NaN; }
}
const templates = {
  percussion: "Instrumental percussion layer with rhythmic space for the existing kick and bass.",
  lead: "Instrumental acid or lead melody in the upper mids with space for the existing bass.",
  atmosphere: "Instrumental atmosphere, no beat, no bass line, no vocals.",
  section: "Instrumental section, no vocals.",
};

export function musicRecipe(project, request) {
  const { start, end, laneId, template, prompt, key, seed, alternatives, lyrics, language, songSeconds } = request;
  const vocal = template === "vocal";
  const brief = prompt?.trim();
  if ((!vocal && !Object.hasOwn(templates, template)) || !brief || brief.length > 350 ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > project.end ||
      (laneId !== "" && !project.lanes.some(lane => lane.id === laneId))) throw new Error("Choose a Playlist range, track and musical brief.");
  if (vocal && (typeof lyrics !== "string" || !lyrics.trim() || lyrics.length > 2500 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(lyrics) ||
      !vocalLanguages.includes(language) || !Number.isSafeInteger(songSeconds) || songSeconds < 60 || songSeconds > 90)) {
    throw new Error("Enter lyrics, a supported vocal language and a duration of 60–90 seconds.");
  }
  if (key && !/^[A-G](?:#|b)? (?:major|minor)$/i.test(key)) throw new Error("Use a key such as F# minor.");
  const bar = barAt(project.meter, end - 1);
  const bpm = project.tempo.findLast(point => point.tick <= start).bpm;
  if (bpm < 30 || bpm > 300) throw new Error("ACE supports tempo hints from 30 to 300 BPM.");
  const frames = frameAtTick(project.tempo, end) - frameAtTick(project.tempo, start);
  const barSeconds = (bar.end - bar.start) / project.ppq * 60 / bpm;
  const seconds = vocal ? songSeconds : Math.max(10, frames / 48000 + barSeconds);
  if (!vocal && seconds > 28) throw new Error("Choose a shorter range. The arrangement preview prepares at most 28 seconds per take.");
  const steady = !project.tempo.some(point => point.tick > start && point.tick < end);
  const caption = [brief, `${bpm} BPM.`, key ? `${key}.` : "", vocal ? "" : templates[template]].filter(Boolean).join(" ");
  return { start, end, laneId, template, prompt: brief, key, bpm, frames, seconds, steady, caption, seed, alternatives, ...(vocal ? { lyrics, language, songSeconds } : {}) };
}

function processTake(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./music-take-worker.mjs", import.meta.url), { workerData: input });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Take preparation ended without audio (worker exit ${code}).`)));
  });
}

async function activateBroker(donor, root, data, profile) {
  const load = file => import(pathToFileURL(resolve(donor, "packages/gpu/src", file)).href);
  const [{ createBroker }, { createModelTable }] = await Promise.all([load("broker.ts"), load("models.ts")]);
  const models = createModelTable(root);
  await lstat(models[profile === "stems" ? "demucs" : "ace-turbo"].python);
  const helperRoot = resolve(donor, "packages/gpu/python");
  const separating = profile === "stems";
  const script = fileURLToPath(new URL(separating ? "./demucs-stems.py" : "./ace-arrangement.py", import.meta.url));
  const helperSha256 = createHash("sha256").update(await readFile(script)).digest("hex");
  const modelDirectory = resolve(root, "ace-step/checkpoints");
  const checkpoints = ["acestep-v15-turbo", "Qwen3-Embedding-0.6B", "vae"];
  models["ace-turbo"] = { ...models["ace-turbo"], script, memoryGiB: 12, swapGiB: 4, vramGiB: ["vocal", "repaint"].includes(profile) ? 9 : 8, idleMs: 250 };
  if (separating) models.demucs = { ...models.demucs, script, memoryGiB: 8, vramGiB: 3, idleMs: 250 };
  const broker = createBroker({ dataDir: data, models, env: {
    STUDIO_AI_MUSIC: root, FRACTAL_GPU_HELPER_ROOT: helperRoot, FRACTAL_MUSIC_JOB_ROOT: resolve(data, "music-jobs"), FRACTAL_ACE_PROFILE: profile, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", OMP_NUM_THREADS: "2",
  }, spawn: (command, args, options) => spawn("flock", ["-n", "-F", "/tmp/fractal-heavy.lock", command, ...args], options) });
  return { broker, provenance: separating ? { helperSha256, runtime: "Demucs CUDA", model: "htdemucs_ft",
    overlap: 0.25, segmentSeconds: 6, shifts: 0 } : { helperSha256, modelDirectory, checkpoints, steps: 8, shift: 1, planner: false, runtime: ["vocal", "repaint"].includes(profile) ? "PyTorch CUDA DiT, encoder and VAE" : "PyTorch direct CUDA DiT" } };
}

export async function createMusicStudio({ data, folder, worklet, donor, root = musicModelRoot, isAudioBusy, connect = activateBroker, availableRam = ramAvailable }) {
  const directory = resolve(data, "music-jobs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const jobs = new Map();
  async function save(job) {
    const file = resolve(directory, `${job.id}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(job), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  }
  for (const file of (await readdir(directory)).filter(file => file.endsWith(".json") && token.test(file.slice(0, -5)))) {
    const job = JSON.parse(await readFile(resolve(directory, file), "utf8"));
    if (`${job.id}.json` !== file) throw new Error("Music job identity mismatch.");
    if (!finished.has(job.status)) {
      job.status = "failed";
      job.message = "Generation stopped when Fractal closed. Reroll to try again.";
      await save(job);
    }
    jobs.set(job.id, job);
  }
  let running, activeGpu, connection, currentProfile, closed = false, work;
  const pathFor = (takeId, mode) => resolve(folder, `Fractal-${takeId}${mode === "fitted" ? "-fitted" : ""}.wav`);
  function get(projectId, jobId) {
    const job = jobs.get(jobId);
    if (!job || job.projectId !== projectId) throw new Error("Music job unavailable for this project.");
    return job;
  }
  function findTake(projectId, takeId) {
    if (!token.test(takeId)) throw new Error("Invalid take ID.");
    const job = [...jobs.values()].find(job => job.projectId === projectId && job.takes.some(take => take.id === takeId));
    if (!job) throw new Error("Take unavailable for this project.");
    return { job, take: job.takes.find(take => take.id === takeId) };
  }
  async function shareTake(projectId, takeId, mode) {
    const result = findTake(projectId, takeId);
    if (mode === "fitted" && !result.take.fit?.frames) throw new Error("Fit the take before using this version.");
    return { ...result, path: pathFor(takeId, mode) };
  }
  async function useBroker(profile) {
    await mkdir(folder, { recursive: true });
    for (const dir of [folder, directory]) {
      const disk = await statfs(dir);
      if (disk.bavail * disk.bsize < 512 * 1024 ** 2) throw new Error("Generation needs at least 512 MiB of free output space.");
    }
    if (connection && currentProfile !== profile) {
      await connection.broker.close();
      connection = undefined;
    }
    connection ??= await connect(donor, root, data, profile);
    currentProfile = profile;
    return connection;
  }
  async function runGpu(job, broker, request) {
    if (closed || job.status === "cancelled") return undefined;
    if (!(availableRam() >= minRam)) throw new Error("This job needs 8 GiB of available RAM.");
    const gpu = broker.submit(request, { tag: { projectId: job.projectId, musicJobId: job.id } });
    const result = await new Promise(resolve => {
      let stoppedForRam = false;
      const finish = value => {
        clearInterval(watch);
        clearTimeout(timeout);
        unsubscribe();
        activeGpu = undefined;
        resolve(stoppedForRam ? { status: "failed", error: "The GPU worker stopped at the 8 GiB available-RAM floor." } : value);
      };
      const update = value => {
        if (value.id !== gpu.id) return;
        if (finished.has(value.status)) return finish(value);
        if (job.status !== "cancelled") {
          job.status = value.status;
          job.progress = Math.round(((job.repaint?.variants.length ?? job.takes.length) + value.progress) / (job.seeds?.length ?? 1) * 100);
          job.message = value.reason || value.stage || value.status;
        }
      };
      const unsubscribe = broker.onJob(update);
      const watch = setInterval(() => {
        if (!stoppedForRam && ["loading", "running"].includes(broker.get(gpu.id)?.status) && !(availableRam() >= minRam)) {
          stoppedForRam = true;
          broker.cancel(gpu.id);
        }
      }, 500);
      const timeout = setTimeout(() => broker.cancel(gpu.id), 480000);
      activeGpu = gpu.id;
      update(broker.get(gpu.id) ?? gpu);
    });
    if (result.status === "cancelled" || job.status === "cancelled") { job.status = "cancelled"; return undefined; }
    if (result.status !== "done") throw new Error(result.error || "The GPU worker failed.");
    return { gpu, result };
  }
  async function generate(job) {
    const r = job.recipe, vocal = r.template === "vocal";
    const { broker, provenance } = await useBroker(vocal ? "vocal" : "loop");
    for (const seed of job.seeds) {
      const takeId = randomUUID();
      const request = { task: "text2music", caption: r.caption, seconds: r.seconds, bpm: r.bpm,
        key: r.key || undefined, seed, instrumental: !vocal };
      const run = await runGpu(job, broker, request);
      if (!run) return;
      const { gpu, result } = run;
      const source = result.files.find(file => file.role === "main")?.path;
      const expectedSource = resolve(data, "gpu/outputs", gpu.id, "main.wav");
      if (source !== expectedSource || !(await lstat(source)).isFile()) throw new Error("The worker did not return its local WAV.");
      const input = pathFor(takeId, "raw");
      // Stage and validate before publishing a finished take. The helper keeps its original.
      const staging = `${input}.partial`;
      const fitted = pathFor(takeId, "fitted");
      const info = await lstat(source);
      if (info.size < 44 || info.size > (vocal ? 40 : 12) * 1024 * 1024) throw new Error("The take WAV exceeds the preparation bounds.");
      await copyFile(source, staging, constants.COPYFILE_EXCL);
      job.message = vocal ? "Analysing the song" : "Analysing audio and preparing the Playlist fit";
      try {
        const { analysis, fit } = await processTake({ input: staging, output: `${fitted}.partial`, worklet,
          bpm: r.bpm, vocal, frames: r.steady ? r.frames : undefined });
        if (job.status === "cancelled" || closed) return;
        if (fit?.frames) await rename(`${fitted}.partial`, fitted);
        await rename(staging, input);
        job.takes.push({ id: takeId, seed, analysis, fit, provenance: { ...provenance, ...result.meta } });
        await save(job);
      } finally {
        for (const file of [staging, `${fitted}.partial`]) await unlink(file).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
  }
  const partPath = (jobId, role) => resolve(folder, `Fractal-${jobId}-${role}.wav`);
  async function separate(job) {
    const { broker, provenance } = await useBroker("stems");
    const { sourcePath, sha256 } = job.stem.source;
    const source = await inspectPlaylistFile(sourcePath, sha256);
    if (source.frames > source.rate * 120) throw new Error("Stem separation supports up to 120 seconds per source.");
    const staging = resolve(directory, `${job.id}-source.wav`);
    try {
      // Use the same bytes that were validated, even if a take is refitted while waiting.
      await copyFile(sourcePath, staging, constants.COPYFILE_EXCL);
      await inspectPlaylistFile(staging, source.sha256);
      const run = await runGpu(job, broker, { task: "stems", src: staging, ...(job.stem.split === "two" ? { two: "vocals" } : {}) });
      if (!run) return;
      const { gpu, result } = run;
      const staged = [];
      for (const role of stemsModes[job.stem.split]) {
        const file = result.files.find(file => file.role === role);
        const expected = resolve(data, "gpu/outputs", gpu.id, `${role}.wav`);
        if (file?.path !== expected) throw new Error(`The worker did not return the ${stemLabels[role]} stem.`);
        const info = await inspectPlaylistFile(expected);
        if (info.frames !== source.frames || info.rate !== source.rate) throw new Error(`${stemLabels[role]} does not align with the source.`);
        staged.push({ role, path: expected, sha256: info.sha256 });
      }
      if (closed || job.status === "cancelled") return;
      for (const part of staged) await copyFile(part.path, partPath(job.id, part.role), constants.COPYFILE_EXCL);
      job.stem = { ...job.stem, frames: source.frames, rate: source.rate, sourceSha256: source.sha256,
        parts: staged.map(({ role, sha256 }) => ({ role, sha256 })), provenance: { ...provenance, ...result.meta } };
    } finally { await unlink(staging).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }
  function repaintSource(edit) {
    if (!/^[a-f0-9]{64}$/.test(edit.sourceSha256)) throw new Error("Invalid replacement source identity.");
    return resolve(data, "media", `${edit.sourceSha256}.wav`);
  }
  async function repaint(job) {
    const edit = job.repaint;
    const { broker, provenance } = await useBroker("repaint");
    const snapshot = resolve(directory, `${job.id}-original.wav`);
    const context = resolve(directory, `${job.id}-context.wav`);
    try {
      await copyFile(repaintSource(edit), snapshot, constants.COPYFILE_EXCL);
      await inspectPlaylistFile(snapshot, edit.sourceSha256);
      await writeRepaintContext(snapshot, edit.contextStart, edit.contextEnd, context);
      for (const seed of job.seeds) {
        const request = { task: "repaint", caption: edit.prompt, src: context, seed,
          start: (edit.firstFrame - edit.contextStart) / rate, end: (edit.lastFrame - edit.contextStart) / rate };
        const run = await runGpu(job, broker, { ...request, bpm: edit.bpm });
        if (!run) return;
        const { gpu, result } = run;
        const candidate = resolve(data, "gpu/outputs", gpu.id, "main.wav");
        if (result.files.find(file => file.role === "main")?.path !== candidate) {
          throw new Error("The worker did not return a replacement WAV.");
        }
        const id = randomUUID();
        const output = pathFor(id, "raw");
        const staging = `${output}.partial`;
        try {
          job.message = "Blending the selected section";
          await spliceRepaint(snapshot, candidate, staging, edit);
          if (closed || job.status === "cancelled") return;
          const audio = await inspectPlaylistFile(staging);
          await rename(staging, output);
          edit.variants.push({ id, seed, sha256: audio.sha256, provenance: { ...provenance, ...result.meta } });
          await save(job);
        } finally { await unlink(staging).catch(error => { if (error.code !== "ENOENT") throw error; }); }
      }
    } finally {
      for (const path of [snapshot, context]) await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
  function pump() {
    if (closed || running || isAudioBusy()) return;
    const job = [...jobs.values()].find(job => job.status === "queued");
    if (!job) return;
    running = job;
    work = (async () => {
      try {
        await (job.stem ? separate(job) : job.repaint ? repaint(job) : generate(job));
        await connection?.broker.unload();
        if (job.status !== "cancelled") {
          job.status = closed ? "cancelled" : "done";
          job.progress = closed ? job.progress : 100;
          job.message = "";
        }
      } catch (error) {
        if (job.status !== "cancelled") { job.status = "failed"; job.message = error.message; }
        await connection?.broker.unload();
      } finally {
        running = undefined;
        await save(job);
      }
    })();
    void work.catch(error => console.error("Music job checkpoint failed:", error.message));
  }
  const timer = setInterval(pump, 350);
  timer.unref();
  async function enqueue(project, payload) {
    if (closed) throw new Error("Music Generation Studio is closing.");
    if ([...jobs.values()].filter(job => !finished.has(job.status)).length >= 4) throw new Error("The music queue is full.");
    const job = { id: randomUUID(), projectId: project.id, created: new Date().toISOString(), status: "queued",
      progress: 0, takes: [], message: isAudioBusy() ? "Waiting for the transport or export to finish." : "", ...payload };
    await save(job);
    jobs.set(job.id, job);
    return job;
  }
  function replacement(projectId, jobId, variantId) {
    const job = get(projectId, jobId);
    const variant = job.repaint?.variants.find(variant => variant.id === variantId);
    if (!variant) throw new Error("This replacement take is unavailable.");
    return { edit: job.repaint, variant, path: pathFor(variant.id, "raw") };
  }
  function stemPart(projectId, jobId, role) {
    const job = get(projectId, jobId);
    const part = job.status === "done" && job.stem?.parts.find(part => part.role === role);
    if (!part) throw new Error("This stem is unavailable.");
    return { job, part, path: partPath(job.id, part.role) };
  }
  return {
    get busy() { return Boolean(running); },
    get pending() { return [...jobs.values()].some(job => job.status === "queued"); },
    async submit(project, input) {
      const recipe = musicRecipe(project, input);
      const seeds = [recipe.seed ?? randomInt(2 ** 31)];
      if (recipe.alternatives === 2) seeds.push((seeds[0] + 1) % 2 ** 31);
      return enqueue(project, { recipe, seeds });
    },
    async repaint(project, edit, seed, alternatives) {
      const first = seed ?? randomInt(2 ** 31);
      const seeds = alternatives === 2 ? [first, (first + 1) % 2 ** 31] : [first];
      return enqueue(project, { repaint: { ...edit, variants: [] }, seeds });
    },
    replacement,
    async replacementAudio(projectId, jobId, variantId) {
      const { edit, path } = replacement(projectId, jobId, variantId);
      return waveExcerpt(path, edit.contextStart, edit.contextEnd);
    },
    async originalEditAudio(projectId, jobId) {
      const { repaint: edit } = get(projectId, jobId);
      if (!edit) throw new Error("This replacement job is unavailable.");
      return waveExcerpt(repaintSource(edit), edit.contextStart, edit.contextEnd);
    },
    async split(project, source, split) { return enqueue(project, { stem: { source, split, parts: [] } }); },
    stemPart,
    async stemAudio(projectId, jobId, role) {
      const { path } = stemPart(projectId, jobId, role);
      if (!(await lstat(path)).isFile()) throw new Error("The stem WAV is missing.");
      return createReadStream(path, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) });
    },
    list(projectId) { return [...jobs.values()].filter(job => job.projectId === projectId).reverse().slice(0, 25); },
    async cancel(projectId, jobId) {
      const job = get(projectId, jobId);
      if (finished.has(job.status)) return job;
      job.status = "cancelled";
      job.message = "";
      if (running === job && activeGpu) connection.broker.cancel(activeGpu);
      await save(job);
      return job;
    },
    async favorite(projectId, takeId, favorite) {
      const { job, take } = findTake(projectId, takeId);
      take.favorite = favorite;
      await save(job);
      return take;
    },
    async fit(projectId, takeId, bpm, downbeat) {
      const { job, take } = findTake(projectId, takeId);
      if (!finished.has(job.status)) throw new Error("Wait for this generation to finish before refitting a take.");
      if (job.recipe.template === "vocal") throw new Error("Vocal drafts use original timing.");
      const output = pathFor(takeId, "fitted");
      const staging = `${output}.${randomUUID()}.tmp`;
      const r = job.recipe;
      try {
        const { fit } = await processTake({ input: pathFor(takeId, "raw"), output: staging, worklet,
          bpm: r.bpm, frames: r.steady ? r.frames : undefined, override: { bpm, downbeat } });
        if (!fit?.frames) throw new Error(fit?.reason || "Fit unavailable.");
        await rename(staging, output);
        take.fit = fit;
        await save(job);
        return take;
      } finally { await unlink(staging).catch(error => { if (error.code !== "ENOENT") throw error; }); }
    },
    take: shareTake,
    async audio(projectId, takeId, mode) {
      const { path } = await shareTake(projectId, takeId, mode);
      if (!(await lstat(path)).isFile()) throw new Error("The take WAV is missing.");
      return createReadStream(path, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) });
    },
    async close() {
      closed = true;
      clearInterval(timer);
      if (activeGpu) connection.broker.cancel(activeGpu);
      await work;
      await connection?.broker.close();
    },
  };
}
