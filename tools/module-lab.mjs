// Explicit engineering adapter: isolated in-memory project, never user songs.
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { Application, createProject, Context, errorData } from "../packages/project/src/index.ts";
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const sdkRoot = resolve(workspace, "module-sdk"), moduleRoot = resolve(workspace, "instruments-plugins");
const { Catalogue, initialState, createModuleAuthority } = await import(new URL("../../module-sdk/src/index.ts", import.meta.url));
const catalogue = new Catalogue(), definitions = {};
for (const [id, module] of [["eqOne", "pro-eq"], ["eqTwo", "pro-eq"], ["bassOne", "psybass"]]) {
 const d = JSON.parse(await readFile(resolve(moduleRoot, module, "definition.json"), "utf8")); definitions[id] = d;
 if (id !== "eqTwo") catalogue.register(d);
}
const app = new Application(createProject("moduleLab"), createModuleAuthority(catalogue));
const instance = id => { const d = definitions[id]; return { id, kind: "builtin", moduleId: d.id, version: d.release, stateVersion: d.stateVersion, state: initialState(d), availability: "available" }; };
const envelope = (key, commands = [], operation = "edit", revision = app.snapshot().revision) => ({ projectId: "moduleLab", expectedRevision: revision, key, label: key, operation, commands });
await app.execute(envelope("setup", [
 { type: "insert.add", args: { mixerId: "master", index: 0, instance: instance("eqOne") } },
 { type: "insert.add", args: { mixerId: "master", index: 1, instance: instance("eqTwo") } },
 { type: "source.add", args: { id: "bass", name: "Psy Bass", mixerId: "master", instrument: instance("bassOne") } },
]));
const context = new Context(app, "moduleLabSession");
// This lab registers instance controls through the existing semantic authority.
for (const [id, d] of Object.entries(definitions)) for (const p of d.parameters.filter(p => p.owner !== "host" && p.direction === "input")) {
 const controlId = `m${id.length}:${id}:${p.id}`;
 context.register({ id: controlId, label: p.name, help: `Edit ${p.name} (${p.unit || "unitless"})`, role: "parameter", actions: ["instance.parameters"], references: [] });
 context.bind({ controlId, target: { kind: "instance", id }, parameterId: p.id }, app.snapshot().revision);
}
const bundle = process.argv[2]; if (!bundle) throw new Error("Supply an explicitly built OS-local editor runtime bundle");
const assets = process.argv[3] ? resolve(process.argv[3]) : resolve(bundle, "../fractal-phase3-faces");
let historyKey = 0;
const server = createServer(async (request, response) => {
 const send = (code, value) => { response.writeHead(code, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
 try {
  if (request.headers.host !== "127.0.0.1:5187") return send(403, { message: "Loopback host required" });
  if (request.method === "POST" && request.headers.origin !== "http://127.0.0.1:5187") return send(403, { message: "Same origin required" });
  if (request.method === "GET" && request.url === "/state") { const p = app.snapshot(); return send(200, { revision: p.revision, instances: [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)], definitions, history: app.history() }); }
  if (request.method === "GET" && request.url === "/context") return send(200, context.read());
  if (request.method === "POST" && request.url === "/edit") {
   let body = ""; for await (const chunk of request) { body += chunk; if (Buffer.byteLength(body) > 65536) return send(413, { message: "Edit too large" }); }
   const edit = JSON.parse(body), d = definitions[edit.instanceId]; if (!d) return send(404, { message: "Instance missing" });
   const values = Object.entries(edit.values).map(([parameterId, value]) => ({ parameterId, value }));
   const xy = d.editor.xy.find(x => x.id === edit.group); if (xy && (values.length !== 2 || !xy.parameters.every(id => Object.hasOwn(edit.values, id)))) return send(400, { message: "XY requires both parameters" });
   const controlId = `m${edit.instanceId.length}:${edit.instanceId}:${values[0].parameterId}`;
   const before = app.snapshot(); const m = [...before.sources.map(s => s.instrument), ...before.mixers.flatMap(m => m.inserts)].find(m => m.id === edit.instanceId);
   context.begin(controlId, m.state.params, edit.expectedRevision);
   try { const receipt = await app.execute(envelope(edit.key, [{ type: "instance.parameters", args: { instanceId: edit.instanceId, values } }], "edit", edit.expectedRevision)); context.complete("completed", edit.values, Date.now(), receipt.transactionId); return send(200, receipt); }
   catch (error) { context.complete("failed", edit.values, Date.now()); throw error; }
  }
  if (request.method === "POST" && ["/undo", "/redo"].includes(request.url)) { const operation = request.url.slice(1); return send(200, await app.execute(envelope(`${operation}${++historyKey}`, [], operation))); }
  const staticFiles = { "/": [resolve(sdkRoot, "editor/faces.html"), "text/html"], "/diagnostics": [resolve(sdkRoot, "editor/index.html"), "text/html"], "/faces-runtime.js": [resolve(assets, "faces-runtime.js"), "text/javascript"], "/faces-runtime.css": [resolve(assets, "faces-runtime.css"), "text/css"], "/runtime.js": [resolve(bundle), "text/javascript"], "/style.css": [resolve(sdkRoot, "editor/style.css"), "text/css"] };
  if (request.method === "GET" && Object.hasOwn(staticFiles, request.url)) { const [path, mime] = staticFiles[request.url]; response.writeHead(200, { "Content-Type": mime }); return response.end(await readFile(path)); }
  send(404, { message: "Not found" });
 } catch (error) { send(400, errorData(error)); }
});
server.listen(5187, "127.0.0.1", () => console.log("Module lab http://127.0.0.1:5187; isolated fixture, offline audition only"));
process.on("SIGTERM", () => server.close());
