import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Application, createProject, Context, ProjectService } from "../src/index.ts";
import { McpAdapter, MCP_VERSION } from "../src/node.ts";
import { fixture, envelope } from "./fixtures.ts";
import { encode, decode } from "../src/node.ts";
import { canonical, replay } from "../src/index.ts";

const request = (id: number, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const initialize = request(1, "initialize", { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1" } });
test("MCP lifecycle, queries, preview/revision/undo parity and subscribed notifications", async () => {
  const app = new Application(createProject("song")), context = new Context(app, "session"), emitted: unknown[] = [];
  const adapter = new McpAdapter(new ProjectService(app, context), value => emitted.push(value));
  try {
    assert.equal((await adapter.handle(request(0, "tools/list")) as any).error.code, -32002);
    const initialized = await adapter.handle(initialize) as any; assert.equal(initialized.result.protocolVersion, MCP_VERSION);
    await adapter.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = await adapter.handle(request(2, "tools/list")) as any;
    const execute = listed.result.tools.find((x: any) => x.name === "fractal.execute");
    assert(execute.inputSchema.properties.envelope.properties.commands.items.oneOf.length > 20);
    await adapter.handle(request(3, "resources/subscribe", { uri: "fractal://project/song" }));
    const envelope = { projectId: "song", expectedRevision: 0, key: "rename", label: "Rename", operation: "edit", commands: [{ type: "project.rename", args: { name: "MCP" } }] };
    const preview = await adapter.handle(request(4, "tools/call", { name: "fractal.execute", arguments: { envelope, preview: true } })) as any;
    assert.equal(JSON.parse(preview.result.content[0].text).preview, true); assert.equal(app.snapshot().revision, 0);
    const changed = await adapter.handle(request(5, "tools/call", { name: "fractal.execute", arguments: { envelope, preview: false } })) as any;
    assert.equal(JSON.parse(changed.result.content[0].text).revision, 1); assert.equal(app.snapshot().name, "MCP"); assert.equal(emitted.length, 1);
    const stale = await adapter.handle(request(6, "tools/call", { name: "fractal.execute", arguments: { envelope: { ...envelope, key: "stale" }, preview: false } })) as any;
    assert.equal(stale.result.isError, true); assert.equal(JSON.parse(stale.result.content[0].text).code, "STALE_REVISION");
    await app.execute({ ...envelope, expectedRevision: 1, key: "gui-undo", operation: "undo", commands: [] });
    const resource = await adapter.handle(request(7, "resources/read", { uri: "fractal://project/song" })) as any;
    assert.equal(JSON.parse(resource.result.contents[0].text).name, "Untitled"); assert.equal(emitted.length, 2);
    assert.equal((await adapter.handle(request(8, "unknown")) as any).error.code, -32601);
    assert.equal(await adapter.handle({ jsonrpc: "2.0", method: "tools/call", params: { name: "fractal.execute", arguments: { envelope, preview: false } } }), undefined);
    assert.equal(app.snapshot().revision, 2);
    await adapter.handle(request(11, "resources/subscribe", { uri: "fractal://context/song" }));
    context.workspace({ selected: [{ kind: "project", id: "song" }], focus: "rack", range: { start: 0, end: 960 } }, 2);
    assert.equal(emitted.length, 3);
  } finally { adapter.close(); }
});
test("actual stdio process handles split UTF8 frames, parse errors and clean EOF", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.ts", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
  const done = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  child.stdin.write(JSON.stringify(initialize) + "\n");
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  child.stdin.write("{bad\n");
  const rename = request(9, "tools/call", { name: "fractal.execute", arguments: { preview: false, envelope: { projectId: "mcp-test", expectedRevision: 0, key: "rename", label: "Name", operation: "edit", commands: [{ type: "project.rename", args: { name: "מוזיקה" } }] } } });
  const bytes = Buffer.from(JSON.stringify(rename) + "\n"), offset = bytes.indexOf(Buffer.from("מ")) + 1;
  child.stdin.write(bytes.subarray(0, offset)); child.stdin.write(bytes.subarray(offset));
  child.stdin.end(JSON.stringify(request(10, "resources/read", { uri: "fractal://project/mcp-test" })) + "\n");
  assert.equal(await done, 0); assert.equal(stderr, "");
  const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
  assert(replies.some(x => x.error?.code === -32700));
  assert.equal(JSON.parse(replies.find(x => x.id === 10).result.contents[0].text).name, "מוזיקה");
});
test("oversized stdio input exits with a bounded explicit failure", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.ts", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", data => { stderr += data; }); child.stdout.resume();
  child.stdin.on("error", () => {});
  const done = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  child.stdin.end("x".repeat(1024 * 1024 + 1));
  assert.equal(await done, 1); assert.equal(JSON.parse(stderr).code, "LIMIT");
});
test("musical command journey matches direct service and survives persistence/replay through MCP", async () => {
  const a = await fixture(), b = await fixture();
  const adapter = new McpAdapter(new ProjectService(b, new Context(b, "session")), () => {});
  try {
    await adapter.handle(initialize); await adapter.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    const edits = [
      envelope(a, "unique", [{ type: "pattern.make_unique", args: { placementId: "clip2", patternId: "variation", noteIds: ["newlow", "newblack", "newhigh"] } }]),
      { ...envelope(a, "edit", [{ type: "note.edit", args: { noteId: "newblack", start: 240, duration: 240, pitch: 73, velocity: 0.85 } }, { type: "source.route", args: { sourceId: "bass", mixerId: "master" } }]), expectedRevision: 2 },
      { ...envelope(a, "xy", [{ type: "automation.add", args: { id: "xy", name: "XY", length: 960, mode: "read", targets: [{ instanceId: "fx1", parameterId: "cutoff" }, { instanceId: "fx1", parameterId: "resonance" }], points: [{ tick: 0, values: [0.1, 0.2] }, { tick: 960, values: [0.8, 0.7] }] } }]), expectedRevision: 3 },
      { ...envelope(a, "undo", [], "undo"), expectedRevision: 4 },
      { ...envelope(a, "redo", [], "redo"), expectedRevision: 5 },
    ];
    for (const [i, edit] of edits.entries()) {
      const direct = await a.execute(edit);
      const reply = await adapter.handle(request(20 + i, "tools/call", { name: "fractal.execute", arguments: { envelope: edit, preview: false } })) as any;
      assert.notEqual(reply.result.isError, true);
      assert.deepEqual(JSON.parse(reply.result.content[0].text), direct);
    }
    assert.equal(canonical(a.snapshot()), canonical(b.snapshot()));
    const reopened = await decode(encode(b)); assert.equal(canonical(reopened.snapshot()), canonical(a.snapshot()));
    const journal = b.journal(); assert.equal(canonical((await replay(journal.base, journal.envelopes)).snapshot()), canonical(a.snapshot()));
  } finally { adapter.close(); }
});
