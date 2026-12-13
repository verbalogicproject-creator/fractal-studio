// Thin loopback preview adapter over the real application/native authority.
// No simulated song store. Production Electron shell can consume the same service.
import { createServer } from "node:http";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { readFile, writeFile, mkdir, rename, mkdtemp, rm, readdir, open, lstat, statfs } from "node:fs/promises";
import { resolve, basename, extname } from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { validateKickCurves, curveUsesControl } from "../../instruments-plugins/kick/curve-state.ts";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { createStarter } from "../packages/engine/starter.ts";
import { defaultKickClick, prepareKickClicks } from "../packages/engine/kick-click.ts";
import { automationGrid, frameAtTick, replaceTouch, splitAutomationPoint, tickAtFrame } from "../packages/engine/automation.ts";
import { barAt, meterSegments } from "../packages/engine/musical-grid.ts";
import { createAssetLibrary, convertAudioUpload, withPlaylistAudio } from "./composer-assets.mjs";
import { vocalLanguages } from "../packages/engine/music/vocal-languages.ts";
import { repaintLimits, rate as repaintRate } from "./music-repaint.mjs";
import { createMusicStudio, musicRecipe, stemLabels } from "./composer-music.mjs";
import { createComposerMcp } from "./composer-mcp-bridge.ts";
import { MAX_FRAME_BYTES } from "../packages/project/src/mcp.ts";
import { clipStretch } from "../packages/project/src/model.ts";
import { patternAudition } from "../packages/engine/pattern-audition.ts";
import { prepareStretch } from "../packages/engine/playlist-stretch.ts";
import { compileProject, encodePlan, playlistWavKey } from "../packages/engine/compile-project.ts";
import { Context, ProjectService, commands, errorData, parseEnvelope, actions, entitySchema, array, discoverCommands, mixerChannelNumbers, MAX_FX_CHANNEL, isInsertBypassed, id, num, bool, str, object, choice, union, tick } from "../packages/project/src/index.ts";
import { collectResidentWav, encodeNativeResident, loadResidentWav } from "../packages/engine/resident-wav-store.ts";
import { missingSamples, openCollection, streamBundle } from "../packages/engine/composition-bundle.ts";
import { collectPlaylistWav, inspectPlaylistFile, inspectPlaylistWav, maxPlaylistWavBytes, playlistWavLayout, preparePlaylistPcm } from "../packages/engine/playlist-wav-store.ts";
import { maxPlaylistWavSeconds, maxResidentWavBytes } from "../packages/engine/resident-wav.ts";
import { encode, decode, loadProject, saveProject } from "../packages/project/src/persistence.ts";
import { createModuleAuthority, initialState, toNormalized } from "../../module-sdk/src/index.ts";

const { values } = parseArgs({ options: { binary: { type: "string" }, assets: { type: "string" }, "library-root": { type: "string" }, data: { type: "string" }, "music-donor": { type: "string" }, "music-models": { type: "string" }, port: { type: "string", default: "5190" }, backend: { type: "string", default: "pulseaudio" }, "kick-curves": { type: "boolean", default: false }, samples: { type: "boolean", default: false }, "mix-effects": { type: "boolean", default: false }, "stretch-worklet": { type: "string" }, fm: { type: "boolean", default: false }, promb: { type: "boolean", default: false }, space3d: { type: "boolean", default: false }, mcp: { type: "boolean", default: false } } });
if (!values.binary || !values.assets || !values.data) throw new Error("Supply --binary --assets --data; optional --port --backend");
const desktopToken = process.connected ? process.env.FRACTAL_DESKTOP_TOKEN : undefined;
let port = Number(values.port);
if (!Number.isInteger(port) || port > 65535 || (port < 1024 && !(port === 0 && desktopToken))) throw new Error("Invalid port");
let origin = `http://127.0.0.1:${port}`;
const data = resolve(values.data), assets = resolve(values.assets);
await mkdir(data, { recursive: true });
const stretch = values["stretch-worklet"] ? prepareStretch(await readFile(resolve(values["stretch-worklet"]), "utf8")) : undefined;
const definitions = await Promise.all(["kick", "psybass", "pro-eq", ...(values.samples ? ["sample-synth"] : []), ...(values["mix-effects"] ? ["delay", "pro-filter"] : []), ...(values.space3d ? ["space3d"] : []), ...(values.fm ? ["fm"] : []), ...(values.promb ? ["promb"] : [])].map(async folder => JSON.parse(await readFile(new URL(`../../instruments-plugins/${folder}/definition.json`, import.meta.url), "utf8"))));
const presets = {};
for (const folder of ["fm", "promb"].filter(name => values[name])) {
  const dir = new URL(`../../instruments-plugins/${folder}/presets/`, import.meta.url);
  const files = (await readdir(dir)).filter(name => name.endsWith(".json")).sort();
  presets[`studio.synth.${folder}`] = await Promise.all(files.map(async file => {
    const raw = JSON.parse(await readFile(new URL(file, dir), "utf8"));
    return { id: raw.id, name: raw.name, params: raw.params ?? {}, tags: Array.isArray(raw.tags) ? raw.tags : [] };
  }));
}
let { app, catalogue } = await createStarter(definitions);
let nativeProjectId, auditioningPattern;
let diskRevisions = new Map(), warning = "", preparedRevision = -1, native = null, nativeStatus = { playing: false, frame: 0, callbacks: 0 }, planFrames = 0, outputLatency = 0;
try {
  const marker = JSON.parse(await readFile(resolve(data, "current.json"), "utf8"));
  if (typeof marker.file !== "string" || !/^session-[a-zA-Z][a-zA-Z0-9_.:-]{0,95}\.fractal\.json$/.test(marker.file)) throw new Error("Invalid recovery marker");
  app = await loadProject(resolve(data, marker.file)); app.attachModuleAuthority(createModuleAuthority(catalogue));
  diskRevisions.set(app.snapshot().id, app.snapshot().revision);
} catch (error) { if (error.code !== "ENOENT") throw new Error(`Recovery refused; existing data retained: ${error.message}`); }
let context, registered, service, bridge, watchProject, watchContext;
let observation = 0, workspaceStamp = 0, workspaceActor = "gui";
function register() {
  watchProject?.();
  watchContext?.();
  registered = new Set();
  context = new Context(app, `composer-${randomUUID()}`);
  service = new ProjectService(app, context);
  bridge?.replaceService(service);
  workspaceActor = "gui";
  workspaceStamp++;
  observation++;
  watchProject = app.subscribe(() => { observation++; });
  watchContext = context.subscribe(() => { observation++; });
  for (const m of [...app.snapshot().sources.map(s => s.instrument), ...app.snapshot().mixers.flatMap(m => m.inserts)]) {
    const d = definitions.find(d => d.id === m.moduleId); if (!d) continue;
    for (const p of d.parameters.filter(p => p.owner !== "host" && p.direction === "input")) {
      const id = `m${m.id.length}:${m.id}:${p.id}`;
      context.register({ id, label: p.name, help: `${p.name} ${p.unit}`, role: "parameter", actions: ["instance.parameters"], references: [] });
      registered.add(id);
      context.bind({ controlId: id, target: { kind: "instance", id: m.id }, parameterId: p.id }, app.snapshot().revision);
    }
  }
}
register();
async function persist() {
  const project = app.snapshot(), file = `session-${project.id}.fractal.json`;
  // Safe-save checks disk revision/identity. An imported archive never silently
  // replaces an unrelated on-disk project sharing its id.
  await saveProject(app, resolve(data, file), { expectedDiskRevision: diskRevisions.get(project.id) ?? null });
  diskRevisions.set(project.id, project.revision);
  const temporary = resolve(data, `current-${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify({ file }) + "\n", { flag: "wx" }); await rename(temporary, resolve(data, "current.json"));
  warning = "";
}
class Native {
  constructor() {
    this.pending = []; this.dead = false;
    this.ready = new Promise((yes, no) => { this.resolveReady = yes; this.rejectReady = no; });
    this.child = spawn(resolve(values.binary), ["session", values.backend], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr.on("data", chunk => process.stderr.write(chunk));
    this.child.on("error", error => this.fail(error));
    this.child.on("exit", code => this.fail(new Error(`Native host exited (${code}); playback stopped`)));
    createInterface({ input: this.child.stdout }).on("line", line => {
      try { const result = JSON.parse(line); if (result.ready) { this.resolveReady(result); return; } const request = this.pending.shift(); if (!request) throw new Error("Unexpected native reply"); clearTimeout(request.timer); result.ok ? request.yes(result) : request.no(new Error(result.message)); }
      catch (error) { this.fail(error); }
    });
  }
  fail(error) { this.dead = true; this.rejectReady(error); for (const p of this.pending.splice(0)) { clearTimeout(p.timer); p.no(error); } nativeStatus = { ...nativeStatus, playing: false, error: error.message }; }
  async send(line, timeoutMs = 15000) {
    await this.ready; if (this.dead) throw new Error("Native host unavailable; restart preview");
    if (this.pending.length >= 32) throw new Error("Native control queue full");
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { this.child.kill("SIGTERM"); this.fail(new Error("Native host response timed out")); }, timeoutMs);
      this.pending.push({ yes, no, timer }); this.child.stdin.write(line + "\n");
    });
  }
}
async function getNative() { native ??= new Native(); await native.ready; return native; }
const residentDirectory = resolve(data, "media");
const libraryRoot = resolve(values["library-root"] ?? (values["music-donor"]
  ? "/run/media/eyaln/Drive D/fractal-DAW/assets"
  : fileURLToPath(new URL("../../assets", import.meta.url))));
const assetLibrary = createAssetLibrary(libraryRoot, residentDirectory);
let audioOperations = 0;
const music = values["music-donor"] && values.samples && process.platform === "linux" ? await createMusicStudio({
  data, folder: resolve(libraryRoot, "AI-Genrated-Clips"), donor: resolve(values["music-donor"]),
  root: values["music-models"] ? resolve(values["music-models"]) : undefined,
  worklet: values["stretch-worklet"] ? resolve(values["stretch-worklet"]) : undefined,
  isAudioBusy: () => Boolean(audioOperations || nativeStatus.playing),
}) : undefined;
async function whileAudioWorks(work) {
  if (music?.busy) throw new Error("Wait for Music Generation Studio to finish or cancel the job.");
  audioOperations++;
  try { return await work(); } finally { audioOperations--; }
}
let previewController;
const waveforms = new Map();
function rememberWaveform(hash, work) {
  waveforms.set(hash, work);
  if (waveforms.size > 128) waveforms.delete(waveforms.keys().next().value);
}
let waveformQueue = Promise.resolve();
function waveformSummary(hash) {
  const cached = waveforms.get(hash);
  if (cached) return cached;
  const work = waveformQueue.then(() => inspectPlaylistWav(residentDirectory, hash));
  waveformQueue = work.catch(() => {});
  rememberWaveform(hash, work);
  void work.catch(() => { if (waveforms.get(hash) === work) waveforms.delete(hash); });
  return work;
}
async function withPreparedProject(project, work) {
  const load = async (hash, seconds = 30) => {
    const media = project.media.find(item => item.sha256 === hash && item.path === `media/${hash}.wav`);
    if (!media || media.availability !== "available") throw new Error("Sample reference is missing from the project");
    return loadResidentWav(residentDirectory, hash, seconds);
  };
  const prepared = await prepareKickClicks(project, definitions, load);
  const folder = await mkdtemp(resolve(data, ".prepared-"));
  try {
    const space = await statfs(folder);
    let pcmBytes = 0;
    const paths = new Map();
    let budget = 6 * 1024 * 1024;
    const media = new Map(), streamed = new Set();
    for (const { instrument } of prepared.project.sources) if (instrument.moduleId === "studio.synth.samplesynth") {
      const hash = instrument.state.sampleSha256;
      media.set(hash, { hash, percent: 100, instrument: true });
    }
    for (const clip of prepared.project.placements) if (clip.kind === "audio" && !("muted" in clip && clip.muted)) {
      const hash = prepared.project.media.find(item => item.id === clip.contentId).sha256;
      const percent = "audio" in clip ? clipStretch(clip.audio) : 100;
      const key = playlistWavKey(hash, percent);
      if (!media.has(key)) media.set(key, { hash, percent, instrument: false });
    }
    for (const [key, { hash, percent, instrument }] of media) {
      const limit = instrument ? 30 : maxPlaylistWavSeconds;
      const path = resolve(folder, `${key}.f32`);
      const layout = instrument || percent !== 100 ? undefined : await playlistWavLayout(residentDirectory, hash);
      if (layout && (layout.byteLength > maxResidentWavBytes || layout.frames > layout.rate * 30 ||
          layout.frames * layout.count > Math.min(budget, 3 * 1024 * 1024))) {
        pcmBytes += 16 + Math.max(2, Math.round(layout.frames * 48000 / layout.rate)) * layout.count * 4;
        if (pcmBytes > 2 * 1024 ** 3 || pcmBytes > space.bavail * space.bsize) throw new Error("Prepared Playlist PCM exceeds the graph disk budget");
        await preparePlaylistPcm(residentDirectory, hash, path);
        streamed.add(key);
      } else {
        let sample = prepared.derived.get(hash) ?? await load(hash, limit);
        if (percent !== 100) {
          if (!stretch) throw new Error("Playlist stretch backend is unavailable");
          sample = stretch(sample, percent, budget);
        }
        budget -= sample.frames * sample.channels.length;
        if (budget < 0) throw new Error("Resident sample graph memory bound exceeded");
        await writeFile(path, encodeNativeResident(sample), { flag: "wx" });
      }
      paths.set(key, path);
    }
    const inserts = prepared.project.mixers.flatMap(mixer => mixer.inserts).filter(insert => !isInsertBypassed(insert));
    const tail = inserts.some(fx => fx.moduleId === "studio.synth.space3d") ? 10
      : inserts.some(fx => fx.moduleId === "studio.synth.delay") ? 6
      : prepared.project.sources.some(source => source.instrument.moduleId === "studio.synth.fm") ? 4 : 1;
    return await work(compileProject(prepared.project, catalogue, tail, paths, streamed), folder, prepared.maxClickFrames);
  } finally { await rm(folder, { recursive: true, force: true }); }
}
async function prepare(frame = 0, loopEnd = undefined, project = app.snapshot()) {
  await withPreparedProject(project, async (plan, folder) => {
    const path = resolve(folder, "project.plan");
    await writeFile(path, encodePlan(plan), { flag: "wx" });
    const latency = plan.latency ?? 0;
    const command = loopEnd === undefined ? `prepare ${JSON.stringify(path)} ${frame + latency}`
      : `loop ${JSON.stringify(path)} ${frame + latency} ${loopEnd + latency}`;
    // Positioned playback can pre-roll two complete DSP graphs for a loop.
    nativeStatus = await (await getNative()).send(command, frame ? 60000 : undefined);
    outputLatency = latency;
    nativeProjectId = project.id;
    preparedRevision = project.revision;
    planFrames = plan.frames;
  });
}
const json = (response, code, value) => { response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); response.end(JSON.stringify(value)); };
async function readBody(request, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("Request exceeds the byte limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
// Serializes adapter I/O around app.execute; the application remains the sole
// validation/history authority. Transport and saves never become musical edits.
let queue = Promise.resolve();
let activeTouch;
async function releaseTouch() {
  const touch = activeTouch;
  if (!touch) return;
  activeTouch = undefined;
  clearTimeout(touch.timer);
  if (native && !native.dead) {
    nativeStatus = await native.send(parameterLine("release", touch.instanceId, touch.targets.map(t => [t.parameterId, 0])));
  }
}
function parameterLine(verb, instance, entries) {
  return `${verb} ${JSON.stringify(instance)} ${entries.length} ${entries.map(([key, val]) => `${JSON.stringify(key)} ${val}`).join(" ")}`;
}
async function touchGesture(input) {
  if (typeof input.key !== "string" || !/^[a-f0-9-]{36}$/.test(input.key)) throw new Error("Invalid automation gesture");
  if (input.action === "cancel") {
    if (activeTouch?.key === input.key) await releaseTouch();
    return { cancelled: true };
  }
  const p = app.snapshot();
  if (input.action === "commit") {
    const touch = activeTouch;
    if (!touch || touch.key !== input.key) throw new Error("Touch gesture expired");
    try {
      const { content, clip, points, fallback } = touch;
      const status = await native.send("status");
      const tick = tickAtFrame(p.tempo, Math.max(0, status.frame - outputLatency), p.end);
      const end = clip.offset + clip.duration, first = clip.offset;
      const last = [...points.values()].at(-1);
      const heldTick = Math.min(end - 1, clip.offset + tick - clip.start);
      if (heldTick > last.tick) points.set(heldTick, { tick: heldTick, values: last.values });
      const next = replaceTouch(content.points, [...points.values()], first, end, fallback);
      const edits = [];
      let automationId = content.id;
      if (p.placements.filter(item => item.contentId === content.id).length > 1) {
        automationId = `automation-${randomUUID()}`;
        edits.push({ type: "automation.make_unique", args: { placementId: clip.id, automationId } });
      }
      edits.push({ type: "automation.points", args: { automationId, points: next } });
      if (input.additional?.length) edits.push({ type: "instance.parameters", args: { instanceId: touch.instanceId, values: input.additional } });
      const receipt = await app.execute({ projectId: touch.projectId, expectedRevision: touch.revision, key: `touch-${touch.key}`, label: "Capture Touch automation", operation: "edit", commands: edits });
      try { await persist(); } catch (error) { warning = `Touch saved in memory: ${error.message}`; }
      await releaseTouch();
      if (status.playing && status.frame < planFrames) {
        try { await prepare(Math.max(0, status.frame - outputLatency)); nativeStatus = await native.send("play"); }
        catch (error) { preparedRevision = -1; warning = `Touch kept; playback refresh failed: ${error.message}`; }
      }
      return receipt;
    } finally { if (activeTouch?.key === input.key) await releaseTouch(); }
  }
  if (input.action !== "update" || auditioningPattern || !native || native.dead || preparedRevision !== p.revision || input.revision !== p.revision || input.projectId !== p.id) throw new Error("Play the current project to capture Touch automation");
  if (activeTouch && activeTouch.key !== input.key) throw new Error("Another Touch gesture is active");
  const status = await native.send("status");
  const tick = tickAtFrame(p.tempo, Math.max(0, status.frame - outputLatency), p.end);
  if (!status.playing || tick >= p.end) {
    if (activeTouch?.key === input.key) return { frame: status.frame };
    throw new Error("Play within the song to capture automation");
  }
  const clip = p.placements.find(item => item.id === input.clipId && item.kind === "automation");
  const content = p.automation.find(item => item.id === clip?.contentId && item.mode === "touch");
  if (!content || tick < clip.start || tick >= clip.start + clip.duration) {
    if (activeTouch?.key === input.key) return { frame: status.frame };
    throw new Error("Playback is outside the armed Touch clip");
  }
  const instance = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)].find(item => item.id === input.instanceId);
  const definition = definitions.find(item => item.id === instance?.moduleId);
  if (instance && isInsertBypassed(instance)) throw new Error("Enable the insert to record Touch automation.");
  if (!input.values || typeof input.values !== "object" || Object.keys(input.values).length !== content.targets.length || !content.targets.every(target => target.instanceId === instance?.id && Object.hasOwn(input.values, target.parameterId))) throw new Error("Touch requires the exact armed parameters");
  const specs = content.targets.map(target => {
    const spec = definition?.parameters.find(item => item.id === target.parameterId && item.automation && item.owner !== "host");
    if (!spec || instance.state.kickCurves && !curveUsesControl(spec.id)) throw new Error("Touch target unavailable");
    return spec;
  });
  if (activeTouch && (activeTouch.clip.id !== clip.id || activeTouch.instanceId !== instance.id)) throw new Error("Touch target changed");
  const normalized = specs.map(spec => toNormalized(spec, input.values[spec.id]));
  nativeStatus = await native.send(parameterLine("touch", instance.id, specs.map(spec => [spec.id, input.values[spec.id]])));
  activeTouch ??= { key: input.key, projectId: p.id, revision: p.revision, clip, content, instanceId: instance.id, targets: content.targets, fallback: specs.map(spec => toNormalized(spec, instance.state.params[spec.id])), points: new Map() };
  const localTick = clip.offset + Math.floor((tick - clip.start) / automationGrid) * automationGrid;
  activeTouch.points.set(localTick, { tick: localTick, values: normalized });
  clearTimeout(activeTouch.timer);
  activeTouch.timer = setTimeout(() => {
    queue = queue.then(() => activeTouch?.key === input.key ? releaseTouch() : undefined).catch(error => { warning = error.message; });
  }, 8000);
  return { frame: nativeStatus.frame };
}

async function switchProject(candidate) {
  candidate.attachModuleAuthority(createModuleAuthority(catalogue));
  const previous = app.snapshot(), next = candidate.snapshot();
  const missing = await missingSamples(next, residentDirectory);
  if (previous.id === next.id && encode(app) === encode(candidate)) {
    if (missing.length) warning = `${missing.length} project sample(s) missing. Locate the original WAVs or open a collected copy.`;
    else warning = "";
    return;
  }
  if (previous.id === next.id) throw new Error("A different revision of this project is already open");
  try {
    const stored = await loadProject(resolve(data, `session-${next.id}.fractal.json`));
    if (encode(stored) !== encode(candidate)) throw new Error("A different revision of this project is already saved in the preview");
    diskRevisions.set(next.id, next.revision);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  await releaseTouch();
  if (native && !native.dead) nativeStatus = await native.send("stop");
  if (diskRevisions.get(previous.id) !== previous.revision) await persist();
  app = candidate;
  preparedRevision = -1;
  nativeProjectId = undefined;
  auditioningPattern = undefined;
  try { await persist(); } catch (error) { warning = `Opened in memory: ${error.message}`; }
  register();
  if (missing.length) warning = `${missing.length} project sample(s) missing. Locate the original WAVs or open a collected copy.`;
}
function commandAvailability(type) {
  if (type === "connection.add") return { available: false, reason: "Parameter cable delivery is pending in the native Composer" };
  if (type === "kick.curves" && !values["kick-curves"]) return { available: false, reason: "Kick curves require the curve-enabled build" };
  if (type === "audio.stretch" && !stretch) return { available: false, reason: "Playlist stretch requires the pinned worklet" };
  return { available: true };
}
async function executeCommand(input, preview = false, human = true) {
  input = parseEnvelope(input);
  for (const command of input.commands) {
    const capability = commandAvailability(command.type);
    if (!capability.available) throw new Error(capability.reason);
  }
  if (preview) return app.execute(input, true);
  const initial = app.snapshot();
  if (input.projectId !== initial.id || input.expectedRevision !== initial.revision || app.transaction(`${input.projectId}/${input.key}`)) {
    return app.execute(input);
  }
  await releaseTouch();
  const before = app.snapshot().revision;
  let observed = null;
  if (human && input.operation === "edit" && Array.isArray(input.commands) && input.commands.length) {
    const command = input.commands[0], action = commands[command.type];
    if (action) {
      const target = { kind: action.target, id: action.targetField ? command.args[action.targetField] : app.snapshot().id };
      const parameter = command.type === "instance.parameters" ? command.args.values?.[0]?.parameterId : null;
      const controlId = parameter ? `m${target.id.length}:${target.id}:${parameter}` : `action-${createHash("sha256").update(`${command.type}:${target.id}`).digest("hex").slice(0, 32)}`;
      if (!registered.has(controlId)) { context.register({ id: controlId, label: input.label, help: input.label, role: "action", actions: [command.type], references: [] }); registered.add(controlId); }
      context.bind({ controlId, target, ...(parameter ? { parameterId: parameter } : {}) }, input.expectedRevision);
      const project = app.snapshot();
      const entity = [...project.sources, ...project.patterns, ...project.patterns.flatMap(p => p.notes), ...project.placements, ...project.mixers].find(e => e.id === target.id);
      const beforeValue = parameter ? command.args.values.map(v => ({ parameterId: v.parameterId, value: [...project.sources.map(s => s.instrument), ...project.mixers.flatMap(m => m.inserts)].find(m => m.id === target.id)?.state.params[v.parameterId] })) : entity ? Object.fromEntries(Object.entries(entity).filter(([key, value]) => ["id", "name", "gain", "pan", "mute", "start", "duration", "pitch", "velocity", "contentId"].includes(key))) : { revision: project.revision };
      context.begin(controlId, beforeValue, input.expectedRevision); observed = { values: command.args, target };
    }
  }
  let receipt;
  try { receipt = await app.execute(input); }
  catch (error) { if (observed) context.complete("failed", observed.values, Date.now()); throw error; }
  if (observed) {
    // An idempotent/no-op gesture can still yield a valid application receipt
    // without an affected object. Do not turn a committed edit into an error.
    const affected = receipt.affected.some(item => item.kind === observed.target.kind && item.id === observed.target.id);
    if (affected) context.complete("completed", observed.values, Date.now(), receipt.transactionId);
    else context.complete("cancelled", observed.values, Date.now());
  }
  let deliveryWarning = "";
  if (native && !native.dead && receipt.revision !== before) {
    try {
      if (preparedRevision === before && input.operation === "edit" && input.commands.every(command => command.type === "loop.set")) {
        preparedRevision = receipt.revision;
      } else if (!nativeStatus.looping && preparedRevision === before && input.operation === "edit" && input.commands.length === 1 && input.commands[0].type === "instance.parameters") {
        const edit = input.commands[0].args;
        const project = app.snapshot();
        const current = project.sources.find(source => source.instrument.id === edit.instanceId)?.instrument
          ?? project.mixers.flatMap(mixer => mixer.inserts).find(insert => insert.id === edit.instanceId);
        const changes = current && isInsertBypassed(current) ? []
          : current?.state.kickCurves ? edit.values.filter(value => curveUsesControl(value.parameterId)) : edit.values;
        if (changes.length) nativeStatus = await native.send(`params ${JSON.stringify(edit.instanceId)} ${changes.length} ${changes.map(v => `${JSON.stringify(v.parameterId)} ${v.value}`).join(" ")}`);
        preparedRevision = receipt.revision;
      } else { nativeStatus = await native.send("pause"); preparedRevision = -1; }
    } catch (error) { deliveryWarning = `Edit kept; native delivery failed: ${error.message}`; preparedRevision = -1; }
  }
  try { await persist(); } catch (error) { warning = `Edit kept in memory; save failed: ${error.message}`; }
  warning = warning || deliveryWarning;
  return { ...receipt, warning };
}
async function transport(input) {
  if (["pattern", "play", "seek", "loop"].includes(input.action)) return whileAudioWorks(() => runTransport(input));
  return runTransport(input);
}
async function runTransport(input) {
  if (input.action === "pattern") {
    await releaseTouch();
    const pattern = patternAudition(app.snapshot(), input.patternId, input.tick);
    await prepare(0, undefined, pattern);
    auditioningPattern = input.patternId;
    nativeStatus = await native.send("play");
  } else if (input.action === "play" || input.action === "seek" || input.action === "loop") {
    await releaseTouch();
    const project = app.snapshot();
    const savedLoop = input.action === "play" && input.tick === undefined && project.loop.enabled ? project.loop : undefined;
    const tick = input.tick ?? savedLoop?.start ?? 0;
    if (!Number.isSafeInteger(tick) || tick < 0 || tick >= project.end) throw new Error("Seek is outside the song");
    const end = input.action === "loop" ? input.end : savedLoop?.end;
    if (input.action === "loop" && (!Number.isSafeInteger(end) || end <= tick || end > project.end)) throw new Error("Loop is outside the song");
    const play = input.action !== "seek" || nativeStatus.playing;
    await prepare(frameAtTick(project.tempo, tick), end === undefined ? undefined : frameAtTick(project.tempo, end));
    auditioningPattern = undefined;
    if (play) nativeStatus = await native.send("play");
  }
  else if (["pause", "stop", "status"].includes(input.action)) {
    if (input.action !== "status") await releaseTouch();
    if (native) nativeStatus = await native.send(input.action);
    if (input.action === "stop") auditioningPattern = undefined;
  }
  else throw new Error("Unknown transport action");
  if (nativeStatus.playing && (nativeStatus.frame >= planFrames || nativeStatus.loopUnderruns > 0 || nativeStatus.streamUnderruns > 0)) {
    if (nativeStatus.streamUnderruns > 0) warning = "Playlist disk read-ahead ran out. Playback paused.";
    nativeStatus = await native.send("pause");
  }
  observation++;
  const frame = Math.max(0, nativeStatus.frame - outputLatency);
  return { ...nativeStatus, frame, ...(auditioningPattern
    ? { auditioningPattern } : { tick: tickAtFrame(app.snapshot().tempo, frame, app.snapshot().end) }) };
}
async function exportWav(input) {
  return whileAudioWorks(() => runExportWav(input));
}
async function runExportWav(input) {
  const project = app.snapshot();
  const range = input.range;
  if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.start >= range.end || range.end > project.end)) throw new Error("Export range is outside the song");
  return await withPreparedProject(project, async (plan, folder) => {
  const key = randomUUID(), path = resolve(folder, `export-${key}.plan`), file = `export-${range ? "range-" : ""}${key}.wav`;
  await writeFile(path, encodePlan(plan), { flag: "wx" });
  const latency = plan.latency ?? 0;
  const rangeFrames = range ? [frameAtTick(project.tempo, range.start) + latency, frameAtTick(project.tempo, range.end) + latency].map(String)
    : latency ? [String(latency), String(plan.frames)] : [];
  const child = spawn(resolve(values.binary), ["render", path, resolve(data, file), ...rangeFrames], { stdio: ["ignore", "pipe", "pipe"] });
  let message = "", output = "";
  child.stderr.on("data", chunk => { if (message.length < 8192) message += chunk; });
  child.stdout.on("data", chunk => { if (output.length < 8192) output += chunk; });
  const timer = setTimeout(() => child.kill("SIGTERM"), 120000);
  try { await new Promise((yes, no) => { child.on("error", no); child.on("exit", code => code === 0 ? yes() : no(new Error(`Native export failed: ${message}`))); }); } finally { clearTimeout(timer); }
  let report;
  try { report = JSON.parse(output); } catch { /* Older native renders still return the file. */ }
  return { url: `/export/${file}`, ...(report ? { frames: report.frames, peak: report.peak } : {}) };
  });
}
async function newProject(input) {
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 120) : "";
  if (!name) throw new Error("Enter a project name");
  const { app: candidate } = await createStarter(definitions, `composition-${randomUUID()}`, name, false);
  await switchProject(candidate);
  return { opened: true, warning, projectId: app.snapshot().id };
}

async function saveCurrent() { await persist(); return { saved: true, revision: app.snapshot().revision }; }

function setWorkspace(input, actor) {
  const { projectId, ...workspace } = input;
  const p = app.snapshot();
  if (projectId !== p.id) throw new Error("Workspace belongs to a different project");
  const args = actions["workspace.set"].schema.parse(workspace);
  if (args.range.end > p.end) throw new Error("Selection range is outside the song");
  const result = service.act({ type: "workspace.set", args });
  workspaceActor = actor;
  workspaceStamp++;
  return result;
}

async function importRackSample(bytes, { name, revision, mode, numberFx = false }) {
  const project = app.snapshot();
  if (!name || !Number.isSafeInteger(revision) || revision !== project.revision) throw new Error("Project changed before sample import");
  const master = project.mixers.find(item => item.kind === "master");
  const used = new Set(mixerChannelNumbers(project.mixers).values());
  const fxChannel = numberFx ? Array.from({ length: MAX_FX_CHANNEL }, (_, i) => i + 1).find(number => !used.has(number)) : undefined;
  if (numberFx && fxChannel === undefined) throw new Error("All 63 numbered FX strips are in use.");
  const { filename, sample } = await collectResidentWav(residentDirectory, bytes, prepared => {
    if (prepared.frames < 2 || prepared.frames * prepared.channels.length > 3 * 1024 * 1024) throw new Error("WAV exceeds the native sample bounds");
  });
  const mediaPath = `media/${filename}`, definition = definitions.find(d => d.id === "studio.synth.samplesynth");
  const key = randomUUID(), sourceId = `sample-${key}`, mixerId = `mix-${key}`;
  const state = { ...initialState(definition), sampleSha256: sample.sha256 };
  state.params.one_shot = mode === "hit" ? 1 : 0;
  const edits = [
    { type: "mixer.add", args: { id: mixerId, name, kind: "channel", outputId: master.id, gain: .6, pan: 0, mute: false, solo: false, inserts: [], sends: [], ...(fxChannel === undefined ? {} : { fxChannel }) } },
    { type: "source.add", args: { id: sourceId, name, mixerId, instrument: { id: `dsp-${key}`, kind: "builtin", moduleId: definition.id, version: definition.release, stateVersion: definition.stateVersion, state, availability: "available" } } },
  ];
  if (!project.media.some(item => item.path === mediaPath)) edits.unshift({ type: "media.add", args: { id: `media-${sample.sha256}`, path: mediaPath, sha256: sample.sha256, availability: "available", licence: "user-supplied", provenance: name } });
  await releaseTouch();
  if (native && !native.dead) { nativeStatus = await native.send("pause"); preparedRevision = -1; }
  const receipt = await app.execute({ projectId: project.id, expectedRevision: revision, key: `sample-${key}`, label: "Load WAV instrument", operation: "edit", commands: edits });
  try { await persist(); } catch (error) { warning = `Sample kept in memory; save failed: ${error.message}`; }
  return { ...receipt, sourceId, warning };
}

async function importLibraryAsset(input, playlist) {
  const project = app.snapshot();
  if (input.projectId !== project.id || input.expectedRevision !== project.revision) throw new Error("Project changed before asset import");
  if (!playlist) {
    const { bytes, name } = await assetLibrary.audio(input.assetId, project);
    return importRackSample(bytes, { name, revision: input.expectedRevision, mode: "hit", numberFx: true });
  }
  const numbers = mixerChannelNumbers(project.mixers);
  const mixerId = project.mixers.find(item => numbers.get(item.id) === input.fxChannel)?.id;
  return assetLibrary.withInput(input.assetId, project, (file, info, extension, name) => {
    if (info.size > maxPlaylistWavBytes) throw new Error("Audio input exceeds the 512 MiB file limit");
    return withPlaylistAudio(file.createReadStream({ autoClose: false }), extension, data, source =>
      importPlaylistWav(source, { name, projectId: input.projectId, revision: input.expectedRevision, start: input.start, mixerId, laneId: input.laneId, fit: input.fit }));
  });
}

const assetTarget = { projectId: id, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true), assetId: str("^[a-f0-9]{64}$", 64) };
const assetRack = object(assetTarget);
const assetClip = { ...assetTarget, start: tick, fxChannel: num(0, MAX_FX_CHANNEL, true) };
const audioFit = choice("extend", "trim");
const playlistImportShape = fields => union(
  object({ ...fields, laneId: id, fit: audioFit }), object({ ...fields, fit: audioFit }),
  object({ ...fields, laneId: id }), object(fields),
);
const assetPlaylist = playlistImportShape(assetClip);
const assetBrowse = object({ group: choice("library", "project", "generated"), folder: str(undefined, 64), query: str(undefined, 200), offset: num(0, 1_000_000, true) });

class PlaylistFitRequired extends Error {
  constructor(sourceLength, availableLength) {
    super("Audio extends beyond the arrangement.");
    this.sourceLength = sourceLength;
    this.availableLength = availableLength;
  }
}

async function importPlaylistWav(source, { projectId, revision, start, mixerId, name, laneId, fit, generated }) {
  const project = app.snapshot();
  if (!name || projectId !== project.id || revision !== project.revision || !Number.isSafeInteger(start) || start < 0 || start >= project.end ||
      !project.mixers.some(item => item.id === mixerId) || (laneId != null && !project.lanes.some(item => item.id === laneId))) {
    throw new Error("Playlist position, track or FX strip is unavailable");
  }
  if (fit !== undefined) audioFit.parse(fit);
  const sourceBpm = project.tempo.findLast(item => item.tick <= start).bpm;
  const availableLength = project.end - start;
  let sourceLength;
  let collected;
  try {
    collected = await collectPlaylistWav(residentDirectory, source, sample => {
      if (generated?.duration && sample.frames !== generated.frames) throw new Error("The fitted WAV no longer matches the requested range.");
      sourceLength = generated?.duration ?? Math.max(1, Math.ceil(sample.frames / sample.rate * sourceBpm * project.ppq / 60));
      if (sourceLength > availableLength && !fit) throw new PlaylistFitRequired(sourceLength, availableLength);
    });
  } catch (error) {
    if (error instanceof PlaylistFitRequired) return { fitRequired: true, sourceLength: error.sourceLength, availableLength: error.availableLength };
    throw error;
  }
  const { filename, sample } = collected;
  rememberWaveform(sample.sha256, Promise.resolve(sample));
  const mediaPath = `media/${filename}`, previous = project.media.find(item => item.path === mediaPath);
  const contentId = previous?.id ?? `media-${sample.sha256}`;
  const key = randomUUID(), placementId = `audio-${key}`, target = laneId ?? `lane-${key}`;
  const commands = [];
  if (sourceLength > availableLength && fit === "extend") {
    const end = barAt(project.meter, start + sourceLength - 1).end;
    const { tempo, meter, sections, loop } = project;
    commands.push({ type: "timeline.set", args: { tempo, meter, sections, loop, end } });
  }
  if (!previous) commands.push({ type: "media.add", args: { id: contentId, path: mediaPath, sha256: sample.sha256,
    availability: "available", licence: generated?.licence ?? "user-supplied", provenance: generated?.provenance ?? name } });
  if (laneId == null) commands.push({ type: "lane.add", args: { id: target, name } });
  commands.push({ type: "placement.add", args: { id: placementId, laneId: target, kind: "audio", contentId, start,
    duration: fit === "extend" ? sourceLength : Math.min(sourceLength, availableLength), offset: 0, audio: { mixerId, sourceBpm, sourceLength, ...(generated ? { gainDb: -6 } : {}) } } });
  await releaseTouch();
  if (native && !native.dead) { nativeStatus = await native.send("pause"); preparedRevision = -1; }
  const receipt = await app.execute({ projectId: project.id, expectedRevision: revision, key: `import-${key}`,
    label: generated ? "Place generated take" : "Import Playlist WAV", operation: "edit", commands });
  try { await persist(); } catch (error) { warning = `Playlist WAV kept in memory: ${error.message}`; }
  return { ...receipt, placementId, warning };
}

const musicTarget = { projectId: id, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true) };
const musicTake = str("^[a-f0-9-]{36}$", 36);
const musicSubmitFields = { ...musicTarget, start: tick, end: tick, laneId: str(undefined, 96),
  prompt: str(undefined, 350), key: str(undefined, 16),
  seed: union(num(0, 2 ** 31 - 1, true), choice("random")), alternatives: num(1, 2, true) };
const musicSubmit = union(
  object({ ...musicSubmitFields, template: choice("percussion", "lead", "atmosphere", "section") }),
  object({ ...musicSubmitFields, template: choice("vocal"), lyrics: str(undefined, 2500),
    language: choice(...vocalLanguages), songSeconds: num(60, 90, true) }),
);
const musicPlaceFields = { ...musicTarget, takeId: musicTake, start: tick, laneId: str(undefined, 96),
  mode: choice("raw", "fitted"), fxChannel: num(0, MAX_FX_CHANNEL, true) };
const musicPlace = union(object({ ...musicPlaceFields, extend: bool }), object(musicPlaceFields));
const musicCancel = object({ projectId: id, jobId: musicTake });
const musicFavorite = object({ projectId: id, takeId: musicTake, favorite: bool });
const musicFit = object({ projectId: id, takeId: musicTake, bpm: num(30, 300), downbeat: num(0, 28) });

const stemRole = choice("vocals", "no_vocals", "drums", "bass", "other");
const splitFields = { ...musicTarget, split: choice("two", "four") };
const musicSplit = union(object({ ...splitFields, placementId: id }), object({ ...splitFields, takeId: musicTake, mode: choice("raw", "fitted") }));
const musicPlaceStems = object({ ...musicTarget, jobId: musicTake, roles: array(stemRole, 4), muteOriginal: bool });

const musicRepaint = object({ ...musicTarget, placementId: id, start: tick, end: tick, prompt: str(undefined, 350),
  seed: union(num(0, 2 ** 31 - 1, true), choice("random")), alternatives: num(1, 2, true) });
const musicReplace = object({ ...musicTarget, jobId: musicTake, variantId: musicTake });

function activeMusicProject(projectId, expectedRevision) {
  const project = app.snapshot();
  if (project.id !== projectId || (expectedRevision !== undefined && project.revision !== expectedRevision)) {
    throw new Error("The project changed. Refresh the Music Generation Studio selection.");
  }
  return project;
}
function musicInputs(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  return { project, request: { ...input, seed: input.seed === "random" ? undefined : input.seed } };
}
function planMusic(input) {
  const { project, request } = musicInputs(input);
  const recipe = musicRecipe(project, request);
  return { ...recipe, seed: recipe.seed ?? "random", projectId: project.id, expectedRevision: project.revision,
    planner: "Use the composed caption directly", pitchPreservingFit: Boolean(stretch && recipe.steady && recipe.template !== "vocal") };
}
function submitMusic(input) {
  const { project, request } = musicInputs(input);
  return music.submit(project, request);
}
async function placeMusic(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  const { take, job } = await music.take(project.id, input.takeId, input.mode);
  const recipe = job.recipe;
  const duration = input.mode === "fitted" ? recipe.end - recipe.start : undefined;
  if (duration) {
    const end = input.start + duration;
    if (end > project.end || project.tempo.findLast(point => point.tick <= input.start).bpm !== recipe.bpm ||
        project.tempo.some(point => point.tick > input.start && point.tick < end) ||
        frameAtTick(project.tempo, end) - frameAtTick(project.tempo, input.start) !== take.fit.frames) {
      throw new Error("The fitted take needs a destination with the same tempo and frame length. Choose Place as Is or generate for this range.");
    }
  }
  const numbers = mixerChannelNumbers(project.mixers);
  const mixerId = project.mixers.find(item => numbers.get(item.id) === input.fxChannel)?.id;
  const vocal = recipe.template === "vocal";
  const name = vocal ? `Vocal draft · ${take.seed}` : `Generated · ${recipe.template} · ${take.seed}`;
  const { modelDirectory: _privatePath, ...runtime } = take.provenance;
  const provenance = JSON.stringify({ model: "ACE-Step 1.5 Turbo", takeId: take.id, mode: input.mode,
    seed: take.seed, prompt: recipe.prompt, caption: recipe.caption, key: recipe.key, bpm: recipe.bpm,
    range: [recipe.start, recipe.end], sourceProject: project.id, fit: duration ? take.fit : undefined,
    ...(vocal ? { language: recipe.language, lyrics: recipe.lyrics, requestedSeconds: recipe.songSeconds } : {}), runtime });
  const source = await music.audio(project.id, input.takeId, input.mode);
  try {
    return await importPlaylistWav(source, { projectId: input.projectId, revision: input.expectedRevision, start: input.start,
      mixerId, laneId: input.laneId || undefined, name, fit: input.extend === true ? "extend" : undefined, generated: { duration, frames: take.fit?.frames, provenance, licence: "ACE-Step 1.5 model (MIT); generated audio" } });
  } finally { source.destroy(); }
}

async function splitMusic(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  if (input.placementId) {
    const clip = project.placements.find(clip => clip.id === input.placementId && "audio" in clip);
    const media = clip && project.media.find(record => record.id === clip.contentId);
    if (!media || media.availability !== "available" || media.path !== `media/${media.sha256}.wav`) {
      throw new Error("The Playlist source WAV is unavailable.");
    }
    const lane = project.lanes.find(lane => lane.id === clip.laneId);
    return music.split(project, { placementId: clip.id, label: lane.name, start: clip.start,
      sourcePath: resolve(residentDirectory, `${media.sha256}.wav`), sha256: media.sha256, licence: media.licence }, input.split);
  }
  const { job, take, path } = await music.take(project.id, input.takeId, input.mode);
  const source = await inspectPlaylistFile(path);
  return music.split(project, { takeId: take.id, mode: input.mode, label: `Generated take · ${take.seed}`, start: job.recipe.start,
    ...(input.mode === "fitted" ? { duration: job.recipe.end - job.recipe.start, bpm: job.recipe.bpm } : {}),
    sourcePath: path, sha256: source.sha256, licence: "ACE-Step 1.5 model (MIT); generated audio" }, input.split);
}

async function placeMusicStems(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  const roles = [...new Set(input.roles)];
  if (!roles.length || roles.length !== input.roles.length) throw new Error("Select one or more distinct stems.");
  const parts = roles.map(role => music.stemPart(project.id, input.jobId, role));
  const { stem } = parts[0].job;
  const source = stem.source;
  const original = source.placementId && project.placements.find(clip => clip.id === source.placementId && "audio" in clip);
  const master = project.mixers.find(strip => strip.kind === "master");
  if (source.placementId && (!original || !project.media.some(media => media.id === original.contentId && media.sha256 === stem.sourceSha256))) {
    throw new Error("The original clip changed source. Split the current clip again.");
  }
  if (input.muteOriginal && !original) throw new Error("This source has no original Playlist clip to mute.");
  const start = original?.start ?? source.start, offset = original?.offset ?? 0;
  if (start >= project.end && !original) throw new Error("The original destination is outside the project.");
  const bpm = project.tempo.findLast(point => point.tick <= start).bpm;
  if (!original && source.duration && (bpm !== source.bpm || project.tempo.some(point => point.tick > start && point.tick < start + source.duration))) {
    throw new Error("The tempo changed across this fitted take. Split its raw version or place it again at its original tempo.");
  }
  const duration = original?.duration ?? source.duration ?? Math.max(1, Math.ceil(stem.frames / stem.rate * bpm * project.ppq / 60));
  const audio = original?.audio ?? { mixerId: master.id, sourceBpm: bpm, sourceLength: duration, gainDb: -6 };
  const pendingMedia = new Map(project.media.map(media => [media.sha256, media.id]));
  const commands = [], placements = [];
  if (start + duration > project.end) {
    const end = barAt(project.meter, start + duration - 1).end;
    const { tempo, meter, sections, loop } = project;
    commands.push({ type: "timeline.set", args: { tempo, meter, sections, loop, end } });
  }
  for (const { part } of parts) {
    const stream = await music.stemAudio(project.id, input.jobId, part.role);
    let collected;
    try {
      collected = await collectPlaylistWav(residentDirectory, stream, undefined, part.sha256);
    } finally { stream.destroy(); }
    const { filename, sample } = collected;
    rememberWaveform(sample.sha256, Promise.resolve(sample));
    const title = `${source.label} · ${stemLabels[part.role]}`.slice(0, 120);
    let contentId = pendingMedia.get(sample.sha256);
    if (!contentId) {
      contentId = `media-${sample.sha256}`;
      pendingMedia.set(sample.sha256, contentId);
      commands.push({ type: "media.add", args: { id: contentId, path: `media/${filename}`, sha256: sample.sha256,
        availability: "available", licence: source.licence, provenance: JSON.stringify({ name: title, operation: "Demucs separation",
          role: part.role, sourceSha256: stem.sourceSha256, takeId: source.takeId, placementId: source.placementId, worker: stem.provenance }) } });
    }
    const key = randomUUID(), laneId = `lane-${key}`, placementId = `audio-${key}`;
    commands.push({ type: "lane.add", args: { id: laneId, name: title } },
      { type: "placement.add", args: { id: placementId, laneId, contentId, kind: "audio", start, duration, offset, audio } });
    placements.push(placementId);
  }
  if (input.muteOriginal) commands.push({ type: "audio.mute", args: { placementId: original.id, muted: true } });
  await releaseTouch();
  if (native && !native.dead) { nativeStatus = await native.send("pause"); preparedRevision = -1; }
  const receipt = await app.execute({ projectId: project.id, expectedRevision: project.revision, key: `stems-${randomUUID()}`,
    label: "Place aligned stems", operation: "edit", commands });
  try { await persist(); } catch (error) { warning = `Stems kept in memory: ${error.message}`; }
  return { ...receipt, placementId: placements[0], placementIds: placements, warning };
}

async function repaintGeometry(project, placementId, start, end) {
  const clip = project.placements.find(clip => clip.id === placementId && "audio" in clip);
  const media = clip && project.media.find(item => item.id === clip.contentId);
  if (!clip || !media || media.availability !== "available" || media.path !== `media/${media.sha256}.wav` ||
      start < clip.start || end > clip.start + clip.duration || end <= start) {
    throw new Error("Select a range inside a single available Playlist audio clip.");
  }
  if (clipStretch(clip.audio) !== 100) throw new Error("Use an unstretched WAV for section replacement.");
  const layout = await playlistWavLayout(residentDirectory, media.sha256);
  if (layout.rate !== repaintRate) throw new Error("Section replacement currently uses 48 kHz Playlist WAVs.");
  const startFrame = frameAtTick(project.tempo, clip.start);
  const offset = Math.round(clip.offset * 60 * repaintRate / (project.ppq * clip.audio.sourceBpm));
  const firstFrame = offset + frameAtTick(project.tempo, start) - startFrame;
  const lastFrame = offset + frameAtTick(project.tempo, end) - startFrame;
  const sourceEnd = Math.min(layout.frames, offset + frameAtTick(project.tempo, clip.start + clip.duration) - startFrame);
  const size = lastFrame - firstFrame;
  if (size < repaintLimits.minFrames || size > repaintLimits.maxFrames || lastFrame > sourceEnd) {
    throw new Error("Select 2–28 seconds within the clip’s available audio.");
  }
  const bpm = project.tempo.findLast(point => point.tick <= start).bpm;
  if (bpm < 30 || bpm > 300) throw new Error("ACE supports tempo hints from 30 to 300 BPM.");
  return { placementId, contentId: media.id, sourceSha256: media.sha256, start, end, firstFrame, lastFrame,
    contextStart: Math.max(offset, firstFrame - repaintLimits.contextFrames),
    contextEnd: Math.min(sourceEnd, lastFrame + repaintLimits.contextFrames), bpm };
}
async function submitMusicRepaint(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Describe the change to the selected section.");
  const edit = await repaintGeometry(project, input.placementId, input.start, input.end);
  const clip = project.placements.find(item => item.id === input.placementId);
  const label = project.lanes.find(lane => lane.id === clip.laneId).name;
  return music.repaint(project, { ...edit, prompt, label },
    input.seed === "random" ? undefined : input.seed, input.alternatives);
}
async function commitMusicRepaint(input) {
  const project = activeMusicProject(input.projectId, input.expectedRevision);
  const { edit, variant, path } = music.replacement(project.id, input.jobId, input.variantId);
  const current = await repaintGeometry(project, edit.placementId, edit.start, edit.end);
  if (Object.keys(current).some(key => current[key] !== edit[key])) {
    throw new Error("The source or selected timing changed. Regenerate for its current placement.");
  }
  const file = createReadStream(path, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) });
  let collected;
  try { collected = await collectPlaylistWav(residentDirectory, file, undefined, variant.sha256); }
  finally { file.destroy(); }
  const { filename, sample } = collected;
  rememberWaveform(sample.sha256, Promise.resolve(sample));
  const original = project.media.find(item => item.id === edit.contentId);
  const previous = project.media.find(item => item.path === `media/${filename}`);
  const contentId = previous?.id ?? `media-${sample.sha256}`;
  const { modelDirectory: _privatePath, ...worker } = variant.provenance;
  const commands = previous ? [] : [{ type: "media.add", args: { id: contentId, path: `media/${filename}`, sha256: sample.sha256,
    availability: "available", licence: original.licence, provenance: JSON.stringify({ name: `${edit.label} · Edited`.slice(0, 120),
      operation: "ACE-Step section replacement", worker, seed: variant.seed, prompt: edit.prompt, sourceSha256: edit.sourceSha256,
      sourceFrames: [edit.firstFrame, edit.lastFrame], ticks: [edit.start, edit.end], variantId: variant.id }) } }];
  commands.push({ type: "audio.replaceSource", args: { placementId: edit.placementId, expectedContentId: edit.contentId, contentId } });
  await releaseTouch();
  if (native && !native.dead) { nativeStatus = await native.send("pause"); preparedRevision = -1; }
  const receipt = await app.execute({ projectId: project.id, expectedRevision: project.revision, key: `repaint-${randomUUID()}`,
    label: "Replace selected audio section", operation: "edit", commands });
  try { await persist(); } catch (error) { warning = `Replacement kept in memory: ${error.message}`; }
  return { ...receipt, placementId: edit.placementId, warning };
}

async function withMcpInbox(file, extension, consume) {
  if (!file.toLowerCase().endsWith(extension) || basename(file) !== file || /[\\/\x00-\x1f]/.test(file)) {
    throw new Error(`Provide a ${extension} filename in the project media-inbox`);
  }
  const inbox = resolve(data, "media-inbox");
  if (!(await lstat(inbox)).isDirectory()) throw new Error("Project media-inbox is unavailable");
  const input = await open(resolve(inbox, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await input.stat();
    if (!info.isFile()) throw new Error("Input is not a regular file");
    return await consume(input, info);
  } finally { await input.close(); }
}

async function setPointAtPlayhead(input, human = true) {
  const project = app.snapshot();
  const { projectId, expectedRevision, instanceId, parameterId, key } = input;
  if (auditioningPattern) throw new Error("Use the Song playhead to set an automation point.");
  if (project.id !== projectId || project.revision !== expectedRevision) throw new Error("Refresh the active Composer revision");
  const instances = [...project.sources.map(source => source.instrument), ...project.mixers.flatMap(mixer => mixer.inserts)];
  const instance = instances.find(item => item.id === instanceId);
  const definition = definitions.find(item => item.id === instance?.moduleId);
  if (!instance || !definition || instance.state?.kickCurves && !curveUsesControl(parameterId)) throw new Error("Automation target is unavailable");
  const baseValue = id => {
    const spec = definition.parameters.find(item => item.id === id && item.automation && item.owner !== "host");
    if (!spec) throw new Error("This parameter cannot be automated");
    return toNormalized(spec, instance.state.params[id]);
  };
  const value = baseValue(parameterId);
  const status = nativeProjectId === project.id ? await transport({ action: "status" }) : { tick: 0 };
  const tick = Math.min(status.tick, project.end - 1);
  const clips = project.placements.filter(clip => clip.kind === "automation").flatMap(clip => {
    const curve = project.automation.find(item => item.id === clip.contentId);
    const axis = curve.targets.findIndex(target => target.instanceId === instanceId && target.parameterId === parameterId);
    return axis === -1 ? [] : [{ clip, curve, axis }];
  });
  const existing = clips.find(({ clip }) => tick >= clip.start && tick < clip.start + clip.duration);
  let placementId;
  let edits;
  if (existing) {
    const { clip, curve, axis } = existing;
    placementId = clip.id;
    const local = clip.offset + tick - clip.start;
    const fallback = curve.targets.map(target => {
      const module = instances.find(item => item.id === target.instanceId);
      const spec = definitions.find(item => item.id === module?.moduleId)?.parameters.find(item => item.id === target.parameterId);
      return spec && module ? toNormalized(spec, module.state.params[target.parameterId]) : 0;
    });
    const points = splitAutomationPoint(curve.points, local, fallback);
    edits = [];
    let automationId = curve.id;
    if (project.placements.some(item => item.kind === "automation" && item.contentId === curve.id && item.id !== clip.id)) {
      automationId = `automation-${randomUUID()}`;
      edits.push({ type: "automation.make_unique", args: { placementId: clip.id, automationId } });
    }
    edits.push({ type: "automation.points", args: { automationId, points: points.map(point => point.tick === local
      ? { ...point, values: point.values.map((previous, index) => index === axis ? value : previous) } : point) } });
  } else {
    const bar = barAt(project.meter, tick);
    const start = clips.reduce((bound, { clip }) => clip.start + clip.duration <= tick ? Math.max(bound, clip.start + clip.duration) : bound, bar.start);
    const end = clips.reduce((bound, { clip }) => clip.start > tick ? Math.min(bound, clip.start) : bound, Math.min(bar.end, project.end));
    const duration = end - start, contentId = `automation-${randomUUID()}`;
    placementId = `clip-${randomUUID()}`;
    const laneId = clips[0]?.clip.laneId ?? `lane-${randomUUID()}`;
    const sourceName = project.sources.find(source => source.instrument.id === instanceId)?.name ?? definition.id;
    const name = `${sourceName} · ${definition.parameters.find(item => item.id === parameterId).name}`.slice(0, 256);
    edits = clips.length ? [] : [{ type: "lane.add", args: { id: laneId, name } }];
    edits.push({ type: "automation.add", args: { id: contentId, name, length: duration, mode: "read",
      targets: [{ instanceId, parameterId }], points: [...new Set([0, tick - start, duration])].map(tick => ({ tick, values: [value] })) } },
    { type: "placement.add", args: { id: placementId, kind: "automation", contentId, laneId, start, duration, offset: 0 } });
  }
  const receipt = await executeCommand({ projectId, expectedRevision, key, operation: "edit", label: "Set automation point at playhead", commands: edits }, false, human);
  return { ...receipt, placementId, tick };
}

const pointAtPlayhead = object({ projectId: id, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true), key: id, instanceId: id, parameterId: id });
function composerTools() {
  const current = () => app.snapshot();
  const range = object({ start: tick, end: tick });
  const expectation = { projectId: id, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true) };
  const mediaImport = { ...expectation, file: str(undefined, 200), start: tick, fxChannel: num(0, 63, true) };
  async function liveExport(input) {
    const project = current(), result = await exportWav(input);
    return { ...result, projectId: project.id, revision: project.revision, path: resolve(data, basename(result.url)),
      url: `${origin}${result.url}` };
  }
  const tool = (name, description, schema, run, readOnly = false) => ({ name: `fractal.live.${name}`, description, schema, run, readOnly });
  const session = () => {
    const project = current(), numbers = mixerChannelNumbers(project.mixers);
    return {
      projectId: project.id, revision: project.revision, name: project.name, ppq: project.ppq, end: project.end,
      tempo: project.tempo, meter: project.meter, history: app.history(), context: context.read(),
      mixer: project.mixers.map(strip => ({ id: strip.id, name: strip.name, kind: strip.kind, fxChannel: numbers.get(strip.id) })),
      features: { wavClips: values.samples, stretch: Boolean(stretch), kickCurves: values["kick-curves"], parameterCables: false },
    };
  };
  return [
    ...(music ? [
      tool("music.capabilities", "Read the local Music Generation Studio modes.", object({}), () => ({ model: "ACE-Step 1.5 Turbo", modes: ["instrumental", "vocal-draft", "stems", "repaint"], vocalSeconds: [60, 90], fitted: Boolean(stretch), qualified: false }), true),
      tool("music.jobs", "Read generation progress and retained takes for the current project.", object({}), () => music.list(current().id), true),
      tool("music.plan", "Preview exactly how a musical brief and current Playlist range map to ACE-Step. Resolve the range and role, draft a concrete musical prompt, then call this read-only tool before generating. It does not load any model.", musicSubmit, planMusic, true),
      tool("music.generate", "Queue an instrumental take for a Playlist range or a vocal draft with exact lyrics, vocal language and a duration of 60–90 seconds. Use seed random or a fixed seed. Generation does not edit the Playlist.", musicSubmit, submitMusic),
      tool("music.cancel", "Cancel a generation job in the open project.", musicCancel, input => music.cancel(activeMusicProject(input.projectId).id, input.jobId)),
      tool("music.favorite", "Mark or unmark a saved take as a favorite in this project.", musicFavorite, input => music.favorite(activeMusicProject(input.projectId).id, input.takeId, input.favorite)),
      tool("music.fit", "Refit a take using its source BPM and manually marked downbeat in seconds.", musicFit, input => music.fit(activeMusicProject(input.projectId).id, input.takeId, input.bpm, input.downbeat)),
      tool("music.split", "Separate a generated take or Playlist audio clip into vocals and backing or four stems.", musicSplit, splitMusic),
      tool("music.stems.place", "Place selected separated stems on aligned Playlist tracks with optional original clip mute.", musicPlaceStems, placeMusicStems),
      tool("music.repaint", "Generate alternatives for a selected range inside one unstretched 48 kHz Playlist WAV. The existing clip stays untouched until commit.", musicRepaint, submitMusicRepaint),
      tool("music.repaint.commit", "Apply one generated section to its original clip in a single undoable edit.", musicReplace, commitMusicRepaint),
      tool("music.place", "Collect a saved generated take at a Playlist tick and FX strip in one undoable edit.", musicPlace, placeMusic),
    ] : []),
    tool("state", "Read the active Composer session, revision, selection, undo and numbered FX strips.", object({}), session, true),
    tool("position", "Resolve a one-based bar and beat into ticks in the active meter map.", object({ bar: num(1, 1000000, true), beat: num(1, 32) }), ({ bar, beat }) => {
      const p = current(), segments = meterSegments(p.meter);
      const segment = segments.findLast(item => item.bar <= bar);
      const at = segment.start + (bar - segment.bar) * segment.length + (beat - 1) * segment.beat;
      if (at >= p.end || at >= segment.end || (beat - 1) * segment.beat >= segment.length) throw new Error("Musical position is outside the song");
      return { tick: Math.round(at), ...barAt(p.meter, at), projectId: p.id, revision: p.revision };
    }, true),
    tool("commands", "Read project command schemas and availability in the running Composer. Supply names to narrow the results.",
      union(object({}), object({ names: array(id, 128) })), input => discoverCommands()
        .filter(command => !input.names || input.names.includes(command.name))
        .map(command => ({ ...command, ...commandAvailability(command.name) })), true),
    tool("modules", "List instruments and effects admitted in this running Composer.", object({}),
      () => definitions.map(d => ({ id: d.id, role: d.role, release: d.release, presets: presets[d.id]?.length ?? 0 })), true),
    tool("module.read", "Read parameter IDs and units, preset IDs, and the default pinned state for an admitted module.", object({ moduleId: id }), ({ moduleId }) => {
      const definition = definitions.find(d => d.id === moduleId);
      if (!definition) throw new Error("Module is unavailable in this Composer");
      return { definition, initialState: initialState(definition), presets: presets[moduleId] ?? [] };
    }, true),
    tool("workspace.set", "Focus a project target or select a range in the Composer without creating an undo step.",
      object({ ...expectation, selected: array(entitySchema, 256), focus: str(), range }), input => setWorkspace(input, "mcp")),
    tool("transport", "Play a song or audition a pattern. Pause, stop, seek, loop or inspect native transport. Play without a tick uses the saved project loop. Ticks are relative to song start.", union(
      object({ action: choice("play", "pause", "stop", "status") }),
      object({ action: choice("play", "seek"), tick }),
      object({ action: choice("loop"), tick, end: tick }),
      object({ action: choice("pattern"), patternId: id }),
      object({ action: choice("pattern"), patternId: id, tick }),
    ), transport),
    tool("automation.point_at_playhead", "Write a module control's base value into the automation clip at the live playhead. Keep linked repeats unchanged and create a clip if needed.",
      pointAtPlayhead, input => setPointAtPlayhead(input, false)),
    tool("clip", "Select a Playlist clip's exact range, loop it, export it, or open an audio clip's assigned FX strip.",
      object({ ...expectation, placementId: id, action: choice("select", "loop", "export", "open_fx") }), async input => {
        const p = current();
        if (p.id !== input.projectId || p.revision !== input.expectedRevision) throw new Error("Refresh the active Composer revision");
        const clip = p.placements.find(item => item.id === input.placementId);
        if (!clip) throw new Error("Playlist clip is unavailable");
        const { projectId, expectedRevision } = input;
        const range = { start: clip.start, end: clip.start + clip.duration };
        if (input.action === "open_fx") {
          if (!clip.audio) throw new Error("This clip has no assigned FX strip");
          return setWorkspace({ projectId, expectedRevision, selected: [{ kind: "mixer", id: clip.audio.mixerId }],
            focus: "mixer", range: context.read().range }, "mcp");
        }
        const selection = setWorkspace({ projectId, expectedRevision, selected: [{ kind: "placement", id: clip.id }],
          focus: "playlist", range }, "mcp");
        if (input.action === "loop") return transport({ action: "loop", tick: range.start, end: range.end });
        if (input.action === "export") return liveExport({ range });
        return selection;
      }),
    tool("export", "Export a native WAV in the project folder. Omit range for full song or use the current GUI selection.", union(
      object({}), object({ range }), object({ selected: bool }),
    ), async input => {
      if ("selected" in input) {
        const selection = context.read().range;
        if (!input.selected || selection.end <= selection.start) throw new Error("Select a nonempty range to export");
        input = { range: selection };
      }
      return liveExport(input);
    }),
    tool("preset.load", "Apply a factory preset to an exact module instance as one undoable edit.", object({
      ...expectation, key: id, instanceId: id, presetId: id,
    }), async ({ projectId, expectedRevision, key, instanceId, presetId }) => {
      const project = current();
      const instance = [...project.sources.map(s => s.instrument), ...project.mixers.flatMap(m => m.inserts)].find(m => m.id === instanceId);
      const definition = definitions.find(d => d.id === instance?.moduleId);
      if (!instance || !definition) throw new Error("Module instance is unavailable");
      const preset = presets[definition.id]?.find(item => item.id === presetId);
      if (presetId !== "init" && !preset) throw new Error("Factory preset is unavailable");
      const params = { ...initialState(definition).params, ...preset?.params };
      const values = definition.parameters.filter(p => p.owner !== "host" && p.direction === "input")
        .map(p => ({ parameterId: p.id, value: params[p.id] }));
      return executeCommand({ projectId, expectedRevision, key, label: preset?.name ?? "Init preset", operation: "edit",
        commands: [{ type: "instance.parameters", args: { instanceId, values } }] }, false, false);
    }),
    tool("project.save", "Save the active project in the Composer project folder.", object({}), saveCurrent),
    tool("project.new", "Create and switch to a new project using the Composer starter.", object({ name: str(undefined, 120) }), newProject),
    tool("project.list", "List saved project IDs in this Composer project folder.", object({}), async () => {
      const files = await readdir(data, { withFileTypes: true });
      return files.filter(file => file.isFile() && /^session-[a-zA-Z][a-zA-Z0-9_.:-]{0,95}\.fractal\.json$/.test(file.name))
        .map(file => ({ id: file.name.slice(8, -13) })).sort((a, b) => a.id.localeCompare(b.id));
    }, true),
    tool("project.open", "Open an existing project by ID in this Composer project folder.", object({ projectId: id }), async ({ projectId }) => {
      if (projectId !== current().id) await switchProject(await loadProject(resolve(data, `session-${projectId}.fractal.json`)));
      return session();
    }),
    tool("project.open_bundle", "Open a portable Fractal bundle from the project media-inbox.", object({ file: str(undefined, 200) }), async ({ file }) => {
      const candidate = await withMcpInbox(file, ".fractal", input =>
        openCollection(input.createReadStream({ autoClose: false }), residentDirectory));
      await switchProject(candidate);
      return session();
    }),
    tool("project.collect", "Write a portable Fractal bundle in the Composer project folder.", object({}), async () => {
      const project = current();
      const path = resolve(data, `collected-${randomUUID()}.fractal`);
      const temporary = path + ".tmp";
      const { contents } = await streamBundle(app, residentDirectory);
      try {
        await pipeline(Readable.from(contents, { objectMode: false }), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
      return { path, projectId: project.id, revision: project.revision };
    }),
    ...(values.samples ? [
      tool("assets.list", "Browse or search the local Assets Browser. Pass an empty folder ID to browse its root.", assetBrowse,
        input => assetLibrary.list(input, current()), true),
      tool("assets.analyse", "Estimate the tempo and key of the first 15 seconds of an asset. Does not change the project.",
        object({ assetId: assetTarget.assetId }), ({ assetId }) => assetLibrary.analyse(assetId, current()), true),
      tool("assets.import_rack", "Collect a library sample and add it as a one-shot rack instrument.", assetRack, input => importLibraryAsset(input, false)),
      tool("assets.place", "Collect a library sample and place it in the Playlist. If fitRequired, retry with fit extend or trim.", assetPlaylist, input => importLibraryAsset(input, true)),
    ] : []),
    ...(values.samples ? [tool("media.import", "Import WAV, AIFF or MP3 from the project media-inbox at a Playlist tick on a numbered FX strip. Supply a lane ID to use an existing track. If fitRequired, retry with fit extend or trim.",
      playlistImportShape(mediaImport), async input => {
        const { file, fxChannel, start, projectId, expectedRevision, laneId, fit } = input;
        const project = current(), numbers = mixerChannelNumbers(project.mixers);
        const mixerId = project.mixers.find(item => numbers.get(item.id) === fxChannel)?.id;
        const extension = extname(file);
        return withMcpInbox(file, extension.toLowerCase(), (input, info) => {
          if (info.size > maxPlaylistWavBytes) throw new Error("Audio input exceeds the 512 MiB file limit");
          return withPlaylistAudio(input.createReadStream({ autoClose: false }), extension, data, source =>
            importPlaylistWav(source, {
              projectId, revision: expectedRevision, start, mixerId, laneId, fit, name: basename(file, extension).trim().slice(0, 120) || "Audio clip",
            }));
        });
      })] : []),
  ];
}

function nativeView() {
  const { meters, ...status } = nativeStatus;
  const meterValues = Object.create(null);
  for (const [instanceId, parameter, value] of status.playing ? meters ?? [] : []) {
    (meterValues[instanceId] ??= Object.create(null))[parameter] = value;
  }
  return { ...status, meterValues, auditioningPattern, frame: Math.max(0, status.frame - outputLatency) };
}

async function handle(request, response) {
  if (request.headers.host !== `127.0.0.1:${port}`) return json(response, 403, { message: "Loopback request required" });
  if (request.method === "POST" && request.url === "/internal/mcp") {
    if (!bridge?.authorized(request.headers)) return json(response, 403, { message: "MCP attachment required" });
    const input = JSON.parse((await readBody(request, MAX_FRAME_BYTES + 1024)).toString("utf8"));
    return json(response, 200, await bridge.request(input));
  }
  if (request.method === "POST" && request.headers.origin !== origin) return json(response, 403, { message: "Same-origin loopback request required" });
  if (request.method === "GET" && request.url === "/api/observe") return json(response, 200, { observation });
  if (request.method === "GET" && request.url === "/api/state") return json(response, 200, { project: app.snapshot(), definitions, presets, observation, workspaceStamp, workspaceActor, agent: { available: Boolean(bridge), enabled: bridge?.enabled ?? false }, stretch: Boolean(stretch), kickCurves: values["kick-curves"], samples: values.samples, music: Boolean(music), history: app.history(), context: context.read(), native: nativeView(), preparedRevision, planFrames, warning, saved: diskRevisions.get(app.snapshot().id) === app.snapshot().revision });
  if (request.method === "GET" && request.url.startsWith("/api/waveform?")) {
    const hash = new URL(request.url, origin).searchParams.get("sha256");
    const project = app.snapshot();
    const audioMedia = new Set(project.placements.filter(clip => clip.kind === "audio").map(clip => clip.contentId));
    if (!project.media.some(item => item.sha256 === hash && audioMedia.has(item.id))) {
      return json(response, 404, { message: "Playlist WAV unavailable" });
    }
    const { peaks } = await waveformSummary(hash);
    return json(response, 200, { peaks });
  }
  if (music && request.method === "GET" && request.url === "/api/music/jobs") return json(response, 200, music.list(app.snapshot().id));
  if (music && request.method === "GET" && request.url.startsWith("/api/music/repaint-audio?")) {
    const query = new URL(request.url, origin).searchParams;
    const jobId = musicTake.parse(query.get("jobId")), id = app.snapshot().id;
    const candidate = query.get("variantId");
    const { stream, length } = candidate === null ? await music.originalEditAudio(id, jobId)
      : await music.replacementAudio(id, jobId, musicTake.parse(candidate));
    response.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": length, "Cache-Control": "no-store" });
    return pipeline(stream, response);
  }
  if (music && request.method === "GET" && request.url.startsWith("/api/music/stem-audio?")) {
    const query = new URL(request.url, origin).searchParams;
    const source = await music.stemAudio(app.snapshot().id, musicTake.parse(query.get("jobId")), stemRole.parse(query.get("role")));
    response.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
    return pipeline(source, response);
  }
  if (music && request.method === "GET" && request.url.startsWith("/api/music/audio?")) {
    const query = new URL(request.url, origin).searchParams;
    const mode = choice("raw", "fitted").parse(query.get("mode"));
    const source = await music.audio(app.snapshot().id, query.get("takeId"), mode);
    response.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
    return pipeline(source, response);
  }
  if (request.method === "GET" && request.url === "/api/archive") { response.writeHead(200, { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="composition.fractal.json"' }); return response.end(encode(app)); }
  if (request.method === "GET" && request.url === "/api/bundle") {
    const { byteLength, contents } = await streamBundle(app, residentDirectory);
    response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": byteLength,
      "Content-Disposition": 'attachment; filename="Composition.fractal"' });
    return pipeline(Readable.from(contents, { objectMode: false }), response);
  }
  if (request.method === "POST") {
    const url = new URL(request.url, origin);
    if (values.samples && (url.pathname === "/api/assets/rack" || url.pathname === "/api/assets/playlist")) {
      const playlist = url.pathname.endsWith("playlist");
      const input = JSON.parse((await readBody(request, 4096)).toString("utf8"));
      return json(response, 200, await importLibraryAsset((playlist ? assetPlaylist : assetRack).parse(input), playlist));
    }
    if (url.pathname === "/api/audio-clip" && values.samples) {
      const format = url.searchParams.get("format") ?? ".wav";
      const input = {
        projectId: url.searchParams.get("projectId") ?? app.snapshot().id, revision: Number(url.searchParams.get("revision")),
        start: Number(url.searchParams.get("start")), mixerId: url.searchParams.get("mixerId"), laneId: url.searchParams.get("laneId"),
        fit: url.searchParams.get("fit") ?? undefined,
        name: (url.searchParams.get("name") || "WAV clip").trim().slice(0, 120),
      };
      if (Number(request.headers["content-length"]) > maxPlaylistWavBytes) throw new Error("Audio input exceeds the 512 MiB file limit");
      const result = await withPlaylistAudio(request, format, data, source => importPlaylistWav(source, input));
      return json(response, 200, result);
    }
    if (url.pathname === "/api/kick-click" && values.samples && values["kick-curves"]) {
      const project = app.snapshot(), instanceId = url.searchParams.get("instanceId");
      const revision = Number(url.searchParams.get("revision"));
      if (revision !== project.revision || !project.sources.some(s => s.instrument.id === instanceId && s.instrument.moduleId === "studio.synth.kick")) throw new Error("Kick changed before click import");
      const name = (url.searchParams.get("name") || "Kick click").trim().slice(0, 120);
      const bytes = await readBody(request, maxResidentWavBytes);
      const { filename, sample } = await collectResidentWav(residentDirectory, bytes, prepared => {
        if (prepared.frames < 2 || prepared.frames > prepared.rate * 3) throw new Error("Load a click WAV between 2 frames and 3 seconds");
      });
      const mediaPath = `media/${filename}`, settings = defaultKickClick(sample.sha256), edits = [];
      if (!project.media.some(item => item.path === mediaPath)) edits.push({ type: "media.add", args: { id: `media-${sample.sha256}`, path: mediaPath, sha256: sample.sha256, availability: "available", licence: "user-supplied", provenance: name } });
      edits.push({ type: "kick.click", args: { instanceId, enabled: true, settings } });
      await releaseTouch();
      const receipt = await app.execute({ projectId: project.id, expectedRevision: revision, key: `click-${randomUUID()}`, label: "Load Kick click", operation: "edit", commands: edits });
      if (native && !native.dead) { nativeStatus = await native.send("pause"); preparedRevision = -1; }
      try { await persist(); } catch (error) { warning = `Kick click kept in memory: ${error.message}`; }
      return json(response, 200, { ...receipt, warning });
    }
    if (url.pathname === "/api/sample" && values.samples) {
      const name = (url.searchParams.get("name") || "Sample").trim().slice(0, 120);
      const revision = Number(url.searchParams.get("revision"));
      const bytes = await readBody(request, maxResidentWavBytes);
      const audio = await convertAudioUpload(bytes, url.searchParams.get("format") ?? ".wav");
      return json(response, 200, await importRackSample(audio, { name, revision, mode: url.searchParams.get("mode") }));
    }
    if (request.url === "/api/relink") {
      const project = app.snapshot();
      await collectPlaylistWav(residentDirectory, request, sample => {
        if (!project.media.some(item => item.path === `media/${sample.sha256}.wav`)) throw new Error("This WAV does not match any sample in the open project");
      });
      const missing = await missingSamples(project, residentDirectory);
      warning = missing.length ? `${missing.length} project sample(s) still missing` : "";
      return json(response, 200, { missing });
    }
    if (request.url === "/api/open-bundle") {
      const candidate = await openCollection(request, residentDirectory);
      await switchProject(candidate);
      return json(response, 200, { opened: true, warning });
    }
    const input = JSON.parse((await readBody(request, 4 * 1024 * 1024)).toString("utf8"));
    if (music && url.pathname === "/api/music/repaint") return json(response, 202, await submitMusicRepaint(musicRepaint.parse(input)));
    if (music && url.pathname === "/api/music/repaint/commit") return json(response, 200, await commitMusicRepaint(musicReplace.parse(input)));
    if (music && url.pathname === "/api/music/split") return json(response, 202, await splitMusic(musicSplit.parse(input)));
    if (music && url.pathname === "/api/music/stems/place") return json(response, 200, await placeMusicStems(musicPlaceStems.parse(input)));
    if (music && url.pathname === "/api/music/generate") return json(response, 202, await submitMusic(musicSubmit.parse(input)));
    if (music && url.pathname === "/api/music/place") return json(response, 200, await placeMusic(musicPlace.parse(input)));
    if (music && url.pathname === "/api/music/cancel") {
      const { projectId, jobId } = musicCancel.parse(input);
      return json(response, 200, await music.cancel(activeMusicProject(projectId).id, jobId));
    }
    if (music && url.pathname === "/api/music/favorite") {
      const { projectId, takeId, favorite } = musicFavorite.parse(input);
      return json(response, 200, await music.favorite(activeMusicProject(projectId).id, takeId, favorite));
    }
    if (music && url.pathname === "/api/music/fit") {
      const { projectId, takeId, bpm, downbeat } = musicFit.parse(input);
      return json(response, 200, await music.fit(activeMusicProject(projectId).id, takeId, bpm, downbeat));
    }
    if (request.url === "/api/touch") return json(response, 200, await touchGesture(input));
    if (request.url === "/api/kick-audition" && values["kick-curves"]) {
      const project = app.snapshot();
      const source = project.sources.find(source => source.instrument.id === input.instanceId && source.instrument.moduleId === "studio.synth.kick");
      if (!source || typeof input.withBass !== "boolean") throw new Error("Kick instance unavailable");
      source.instrument.state.kickCurves = validateKickCurves(input.curves);
      if (!input.withBass) {
        const master = project.mixers.find(mixer => mixer.kind === "master");
        source.mixerId = master.id;
        project.mixers = [{ ...master, gain: .7, pan: 0, mute: false, inserts: [] }];
        project.sources = [source];
        project.lanes = [{ id: "soloLane", name: "Kick audition" }];
        project.patterns = [{ id: "soloKick", name: "Kick hit", length: 960, notes: [{ id: "soloNote", sourceId: source.id, start: 0, duration: 120, pitch: 36, velocity: .8 }] }];
        project.placements = [{ id: "soloPlacement", laneId: "soloLane", kind: "pattern", contentId: "soloKick", start: 0, duration: 960, offset: 0 }];
        project.automation = []; project.connections = [];
      }
      return await withPreparedProject(project, async (plan, _folder, clickFrames) => {
      plan.frames = input.withBass ? Math.min(plan.frames, 4 * 48000) : Math.max(Math.ceil(input.curves.durationMs * 48), clickFrames) + 3840;
      plan.events = plan.events.filter(event => event.frame < plan.frames);
      const folder = await mkdtemp(resolve(tmpdir(), "fractal-kick-audition-"));
      try {
        const inputPath = resolve(folder, "kick.plan"), outputPath = resolve(folder, "kick.wav");
        await writeFile(inputPath, encodePlan(plan), { flag: "wx" });
        await promisify(execFile)(resolve(values.binary), ["render", inputPath, outputPath], { timeout: 15000 });
        const audio = await readFile(outputPath);
        response.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
        return response.end(audio);
      } finally { await rm(folder, { recursive: true, force: true }); }
      });
    }
    if (request.url === "/api/automation-point-at-playhead") return json(response, 200, await setPointAtPlayhead(pointAtPlayhead.parse(input)));
    if (request.url === "/api/command") return json(response, 200, await executeCommand(input));
    if (request.url === "/api/transport") return json(response, 200, await transport(input));
    if (request.url === "/api/export") return json(response, 200, await exportWav(input));
    if (request.url === "/api/save") return json(response, 200, await saveCurrent());
    if (request.url === "/api/new") return json(response, 200, await newProject(input));
    if (request.url === "/api/open") {
      await switchProject(await decode(input.archive));
      return json(response, 200, { opened: true, warning });
    }
    if (request.url === "/api/workspace") {
      return json(response, 200, setWorkspace(input, "gui"));
    }
    if (request.url === "/api/mcp" && bridge && typeof input.enabled === "boolean") {
      if (input.enabled) await bridge.enable(); else bridge.close();
      return json(response, 200, { enabled: bridge.enabled });
    }
    return json(response, 404, { message: "Action unavailable" });
  }
  if (request.method === "GET" && /^\/export\/export-(?:range-)?[a-f0-9-]+\.wav$/.test(request.url)) {
    const name = request.url.includes("/export-range-") ? "Fractal-range.wav" : "Fractal-composition.wav";
    response.writeHead(200, { "Content-Type": "audio/wav", "Content-Disposition": `attachment; filename="${name}"` }); return pipeline(createReadStream(resolve(data, basename(request.url))), response);
  }
  const files = { "/": ["index.html", "text/html"], "/composer.js": ["composer.js", "text/javascript"], "/composer.css": ["composer.css", "text/css"] };
  if (request.method === "GET" && Object.hasOwn(files, request.url)) { const [file, mime] = files[request.url]; response.writeHead(200, { "Content-Type": mime }); return response.end(await readFile(resolve(assets, file))); }
  json(response, 404, { message: "Not found" });
}
function requestError(error, response) {
  if (response.destroyed) return;
  if (!response.headersSent) json(response, 400, (error?.code ? errorData(error) : { message: error instanceof Error ? error.message : "Operation failed" }));
  else response.end();
}

async function handleAssets(request, response) {
  if (request.headers.host !== `127.0.0.1:${port}` ||
      (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
    return json(response, 403, { message: "Same-origin loopback request required" });
  }
  const { pathname, searchParams } = new URL(request.url, origin);
  const project = app.snapshot();
  if (pathname === "/api/assets/list") {
    return json(response, 200, await assetLibrary.list({
      group: searchParams.get("group") ?? "library", folder: searchParams.get("folder") ?? "",
      query: searchParams.get("query") ?? "", offset: Number(searchParams.get("offset") ?? 0),
      refresh: searchParams.get("refresh") === "1",
    }, project));
  }
  if (pathname === "/api/assets/analyse") {
    return json(response, 200, await assetLibrary.analyse(searchParams.get("id"), project));
  }
  if (pathname !== "/api/assets/preview") return json(response, 404, { message: "Asset action unavailable" });
  previewController?.abort();
  const controller = new AbortController();
  previewController = controller;
  response.on("close", () => controller.abort());
  try {
    const { bytes } = await assetLibrary.audio(searchParams.get("id"), project, true, controller.signal);
    if (controller.signal.aborted) return response.end();
    response.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
    response.end(bytes);
  } finally { if (previewController === controller) previewController = undefined; }
}
const server = createServer((request, response) => {
  if (desktopToken && request.url !== "/internal/mcp" && request.headers["x-fractal-desktop"] !== desktopToken) {
    return json(response, 403, { message: "Desktop session required" });
  }
  if (desktopToken) {
    response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader("X-Content-Type-Options", "nosniff");
  }
  if (values.samples && request.method === "GET" && request.url.startsWith("/api/assets/")) {
    void handleAssets(request, response).catch(error => requestError(error, response));
    return;
  }
  if (request.method === "GET" && (request.url.startsWith("/api/waveform?") || request.url.startsWith("/api/music/"))) {
    if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin") return json(response, 403, { message: "Same-origin loopback request required" });
    void handle(request, response).catch(error => requestError(error, response));
    return;
  }
  queue = queue.then(() => handle(request, response)).catch(error => requestError(error, response));
});
await new Promise((ready, fail) => {
  server.once("error", fail);
  server.listen(port, "127.0.0.1", ready);
});
port = server.address().port;
origin = `http://127.0.0.1:${port}`;
if (values.mcp) {
  bridge = createComposerMcp(data, origin, service, {
    execute: (envelope, preview) => executeCommand(envelope, preview, false),
    tools: composerTools(),
    act: action => action.type === "workspace.set"
      ? setWorkspace({ ...action.args, projectId: app.snapshot().id }, "mcp")
      : service.act(action),
  });
  await mkdir(resolve(data, "media-inbox"), { recursive: true, mode: 0o700 });
  await bridge.enable();
}
const musicTransportPoll = music && setInterval(() => {
  if (!music.pending || !nativeStatus.playing || audioOperations) return;
  queue = queue.then(async () => {
    if (music.pending && nativeStatus.playing) await transport({ action: "status" });
  }).catch(error => { warning = error.message; });
}, 1000);
musicTransportPoll?.unref();
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  if (musicTransportPoll) clearInterval(musicTransportPoll);
  bridge?.close();
  previewController?.abort();
  native?.child.kill("SIGTERM");
  server.close();
  server.closeAllConnections();
  try { await music?.close(); } catch (error) { console.error(error.message); }
  if (process.connected) process.disconnect();
}
process.once("SIGTERM", shutdown);
if (desktopToken) {
  process.once("disconnect", shutdown);
  process.send?.({ origin });
}
console.log(`Fractal native composition preview ${origin}; Play opens the selected native backend. Structural edits pause; parameter edits deliver live.`);
