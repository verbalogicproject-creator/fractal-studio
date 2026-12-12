// Thin loopback preview adapter over the real application/native authority.
// No simulated song store. Production Electron shell can consume the same service.
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, rename, mkdtemp, rm } from "node:fs/promises";
import { resolve, basename } from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { validateKickCurves, curveUsesControl } from "../../instruments-plugins/kick/curve-state.ts";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { createStarter } from "../packages/engine/starter.ts";
import { compileProject, encodePlan } from "../packages/engine/compile-project.ts";
import { Context, commands, errorData } from "../packages/project/src/index.ts";
import { encode, decode, loadProject, saveProject } from "../packages/project/src/persistence.ts";
import { createModuleAuthority } from "../../module-sdk/src/index.ts";

const { values } = parseArgs({ options: { binary: { type: "string" }, assets: { type: "string" }, data: { type: "string" }, port: { type: "string", default: "5190" }, backend: { type: "string", default: "pulseaudio" }, "kick-curves": { type: "boolean", default: false } } });
if (!values.binary || !values.assets || !values.data) throw new Error("Supply --binary --assets --data; optional --port --backend");
const port = Number(values.port); if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
const origin = `http://127.0.0.1:${port}`, data = resolve(values.data), assets = resolve(values.assets);
await mkdir(data, { recursive: true });
const definitions = await Promise.all(["kick", "psybass", "pro-eq"].map(async folder => JSON.parse(await readFile(new URL(`../../instruments-plugins/${folder}/definition.json`, import.meta.url), "utf8"))));
let { app, catalogue } = await createStarter(definitions);
let diskRevisions = new Map(), warning = "", preparedRevision = -1, native = null, nativeStatus = { playing: false, frame: 0, callbacks: 0 }, planFrames = 0;
try {
  const marker = JSON.parse(await readFile(resolve(data, "current.json"), "utf8"));
  if (typeof marker.file !== "string" || !/^session-[a-zA-Z][a-zA-Z0-9_.:-]{0,95}\.fractal\.json$/.test(marker.file)) throw new Error("Invalid recovery marker");
  app = await loadProject(resolve(data, marker.file)); app.attachModuleAuthority(createModuleAuthority(catalogue));
  diskRevisions.set(app.snapshot().id, app.snapshot().revision);
} catch (error) { if (error.code !== "ENOENT") throw new Error(`Recovery refused; existing data retained: ${error.message}`); }
let context, registered;
function register() {
  registered = new Set();
  context = new Context(app, `composer-${randomUUID()}`);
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
  async send(line) {
    await this.ready; if (this.dead) throw new Error("Native host unavailable; restart preview");
    if (this.pending.length >= 32) throw new Error("Native control queue full");
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { this.child.kill("SIGTERM"); this.fail(new Error("Native host response timed out")); }, 15000);
      this.pending.push({ yes, no, timer }); this.child.stdin.write(line + "\n");
    });
  }
}
async function getNative() { native ??= new Native(); await native.ready; return native; }
async function prepare() {
  const plan = compileProject(app.snapshot(), catalogue), path = resolve(data, "prepared.plan"), temporary = resolve(data, `prepared-${randomUUID()}.tmp`);
  // Replace only this adapter's regenerable plan; repeated Play never grows an
  // unbounded cache. Musical projects/media are saved separately.
  await writeFile(temporary, encodePlan(plan), { flag: "wx" }); await rename(temporary, path);
  nativeStatus = await (await getNative()).send(`prepare ${JSON.stringify(path)}`); preparedRevision = app.snapshot().revision; planFrames = plan.frames;
}
const json = (response, code, value) => { response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); response.end(JSON.stringify(value)); };
async function body(request) { let result = ""; for await (const chunk of request) { result += chunk; if (Buffer.byteLength(result) > 4 * 1024 * 1024) throw new Error("Request exceeds4MiB"); } return JSON.parse(result); }
// Serializes adapter I/O around app.execute; the application remains the sole
// validation/history authority. Transport and saves never become musical edits.
let queue = Promise.resolve();
async function handle(request, response) {
  if (request.headers.host !== `127.0.0.1:${port}` || request.method === "POST" && request.headers.origin !== origin) return json(response, 403, { message: "Same-origin loopback request required" });
  if (request.method === "GET" && request.url === "/api/state") return json(response, 200, { project: app.snapshot(), definitions, kickCurves: values["kick-curves"], history: app.history(), context: context.read(), native: nativeStatus, preparedRevision, planFrames, warning, saved: diskRevisions.get(app.snapshot().id) === app.snapshot().revision });
  if (request.method === "GET" && request.url === "/api/archive") { response.writeHead(200, { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="composition.fractal.json"' }); return response.end(encode(app)); }
  if (request.method === "POST") {
    const input = await body(request);
    if (request.url === "/api/kick-audition" && values["kick-curves"]) {
      const project = app.snapshot();
      const source = project.sources.find(source => source.instrument.id === input.instanceId && source.instrument.moduleId === "studio.synth.kick");
      if (!source || typeof input.withBass !== "boolean") throw new Error("Kick instance unavailable");
      source.instrument.state.kickCurves = validateKickCurves(input.curves);
      const plan = compileProject(project, catalogue), index = plan.instances.findIndex(instance => instance.id === input.instanceId);
      if (input.withBass) {
        plan.frames = Math.min(plan.frames, 4 * 48000);
        plan.events = plan.events.filter(event => event.frame < plan.frames);
      } else {
        plan.frames = Math.ceil((input.curves.durationMs + 80) * 48);
        plan.instances = [{ ...plan.instances[index], mixer: 0 }];
        plan.mixers = [{ output: -1, gain: .7, pan: 0, mute: false, inserts: [] }];
        plan.events = plan.events.filter(event => event.frame === 0 && event.instance === index && event.voice === -1).map(event => ({ ...event, instance: 0 }));
        plan.events.push({ frame: 0, instance: 0, voice: 0, parameter: "gain", value: .8 }, { frame: 0, instance: 0, voice: 0, parameter: "gate", value: 1 });
      }
      const folder = await mkdtemp(resolve(tmpdir(), "fractal-kick-audition-"));
      try {
        const inputPath = resolve(folder, "kick.plan"), outputPath = resolve(folder, "kick.wav");
        await writeFile(inputPath, encodePlan(plan), { flag: "wx" });
        await promisify(execFile)(resolve(values.binary), ["render", inputPath, outputPath], { timeout: 15000 });
        const audio = await readFile(outputPath);
        response.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
        return response.end(audio);
      } finally { await rm(folder, { recursive: true, force: true }); }
    }
    if (request.url === "/api/command") {
      if (!values["kick-curves"] && input.commands?.some(command => command.type === "kick.curves")) throw new Error("Kick curve editing is unavailable in this build");
      const before = app.snapshot().revision;
      let observed = null;
      if (input.operation === "edit" && Array.isArray(input.commands) && input.commands.length) {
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
          context.begin(controlId, beforeValue, input.expectedRevision); observed = { values: command.args };
        }
      }
      let receipt;
      try { receipt = await app.execute(input); }
      catch (error) { if (observed) context.complete("failed", observed.values, Date.now()); throw error; }
      if (observed) {
        // An idempotent/no-op gesture can still yield a valid application receipt
        // without an affected object. Do not turn a committed edit into an error.
        const affected = receipt.affected.some(item => item.kind === "instance" && item.id === input.commands[0]?.args?.instanceId);
        if (!["instance.parameters", "kick.curves"].includes(input.commands[0]?.type) || affected) context.complete("completed", observed.values, Date.now(), receipt.transactionId);
        else context.complete("cancelled", observed.values, Date.now());
      }
      let deliveryWarning = "";
      if (native && !native.dead && receipt.revision !== before) {
        try {
          if (preparedRevision === before && input.operation === "edit" && input.commands.length === 1 && input.commands[0].type === "instance.parameters") {
            const edit = input.commands[0].args;
            const current = app.snapshot().sources.find(source => source.instrument.id === edit.instanceId)?.instrument;
            const changes = current?.state.kickCurves ? edit.values.filter(value => curveUsesControl(value.parameterId)) : edit.values;
            if (changes.length) nativeStatus = await native.send(`params ${JSON.stringify(edit.instanceId)} ${changes.length} ${changes.map(v => `${JSON.stringify(v.parameterId)} ${v.value}`).join(" ")}`);
            preparedRevision = receipt.revision;
          } else { nativeStatus = await native.send("pause"); preparedRevision = -1; }
        } catch (error) { deliveryWarning = `Edit kept; native delivery failed: ${error.message}`; preparedRevision = -1; }
      }
      try { await persist(); } catch (error) { warning = `Edit kept in memory; save failed: ${error.message}`; }
      warning = warning || deliveryWarning;
      return json(response, 200, { ...receipt, warning });
    }
    if (request.url === "/api/transport") {
      if (input.action === "play") { await prepare(); nativeStatus = await native.send("play"); }
      else if (["pause", "stop", "status"].includes(input.action)) { if (native) nativeStatus = await native.send(input.action); }
      else throw new Error("Unknown transport action");
      if (nativeStatus.playing && nativeStatus.frame >= planFrames) nativeStatus = await native.send("pause");
      return json(response, 200, nativeStatus);
    }
    if (request.url === "/api/save") { await persist(); return json(response, 200, { saved: true }); }
    if (request.url === "/api/open") {
      const candidate = await decode(input.archive); candidate.attachModuleAuthority(createModuleAuthority(catalogue));
      // Unsupported content can be inspected/preserved, but cannot be silently
      // played. Keep decoder's pinned history meaning independent of installation.
      if (native) nativeStatus = await native.send("stop");
      await persist(); app = candidate; preparedRevision = -1; register();
      try { await persist(); } catch (error) { warning = `Opened in memory; choose a distinct project identity before saving: ${error.message}`; }
      return json(response, 200, { opened: true, warning });
    }
    if (request.url === "/api/export") {
      const plan = compileProject(app.snapshot(), catalogue), key = randomUUID(), path = resolve(data, `export-${key}.plan`), file = `export-${key}.wav`;
      await writeFile(path, encodePlan(plan), { flag: "wx" });
      const child = spawn(resolve(values.binary), ["render", path, resolve(data, file)], { stdio: ["ignore", "pipe", "pipe"] });
      let message = ""; child.stderr.on("data", chunk => { if (message.length < 8192) message += chunk; }); child.stdout.resume();
      const timer = setTimeout(() => child.kill("SIGTERM"), 120000);
      try { await new Promise((yes, no) => { child.on("error", no); child.on("exit", code => code === 0 ? yes() : no(new Error(`Native export failed: ${message}`))); }); } finally { clearTimeout(timer); }
      return json(response, 200, { url: `/export/${file}` });
    }
    return json(response, 404, { message: "Action unavailable" });
  }
  if (request.method === "GET" && /^\/export\/export-[a-f0-9-]+\.wav$/.test(request.url)) {
    response.writeHead(200, { "Content-Type": "audio/wav", "Content-Disposition": 'attachment; filename="Fractal-composition.wav"' }); return response.end(await readFile(resolve(data, basename(request.url))));
  }
  const files = { "/": ["index.html", "text/html"], "/composer.js": ["composer.js", "text/javascript"], "/composer.css": ["composer.css", "text/css"] };
  if (request.method === "GET" && Object.hasOwn(files, request.url)) { const [file, mime] = files[request.url]; response.writeHead(200, { "Content-Type": mime }); return response.end(await readFile(resolve(assets, file))); }
  json(response, 404, { message: "Not found" });
}
const server = createServer((request, response) => { queue = queue.then(() => handle(request, response)).catch(error => { if (!response.headersSent) json(response, 400, errorData(error)); else response.end(); }); });
server.listen(port, "127.0.0.1", () => console.log(`Fractal native composition preview ${origin}; Play opens the selected native backend. Structural edits pause; parameter edits deliver live.`));
process.on("SIGTERM", () => { native?.child.kill("SIGTERM"); server.close(); });
