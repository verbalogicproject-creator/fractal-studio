import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Application, Context, ProjectService, createProject } from "../src/index.ts";
import { createComposerMcp, MCP_SESSION_FILE } from "../../../tools/composer-mcp-bridge.ts";

const init = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, params });
const make = (id: string) => {
  const app = new Application(createProject(id));
  return new ProjectService(app, new Context(app, "test"));
};

test("Composer MCP clients share live history and discard old attachments on disconnect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fractal-mcp-test-"));
  let service = make("live");
  const bridge = createComposerMcp(directory, "http://127.0.0.1:5233", service, {
    tools: [], execute: (request, preview) => service.app.execute(request, preview),
  });
  try {
    await bridge.enable();
    const session = join(directory, MCP_SESSION_FILE);
    const { token } = JSON.parse(await readFile(session, "utf8"));
    const headers = { authorization: `Bearer ${token}` };
    if (process.platform !== "win32") assert.equal((await stat(session)).mode & 0o777, 0o600);
    assert(bridge.authorized(headers));
    assert(!bridge.authorized({ ...headers, origin: "http://127.0.0.1:5233" }));
    assert(!bridge.authorized({ authorization: "Bearer invalid" }));
    const a = "a".repeat(36), b = "b".repeat(36);
    for (const client of [a, b]) {
      const initialized = await bridge.request({ client, rpc: init });
      assert.equal((initialized.response as any).result.serverInfo.name, "fractal-composer");
      await bridge.request({ client, rpc: { jsonrpc: "2.0", method: "notifications/initialized" } });
    }
    const uri = "fractal://project/live";
    await bridge.request({ client: b, rpc: rpc(2, "resources/subscribe", { uri }) });
    const envelope = { projectId: "live", expectedRevision: 0, key: "rename", label: "Rename", operation: "edit",
      commands: [{ type: "project.rename", args: { name: "Live" } }] };
    const execute = (client: string, edit = envelope) => bridge.request({
      client, rpc: rpc(3, "tools/call", { name: "fractal.execute", arguments: { envelope: edit, preview: false } }),
    });
    assert((await execute(a)).response);
    assert.equal(service.app.snapshot().name, "Live");
    assert.equal((await bridge.request({ client: b })).updates.length, 1);
    const stale = (await execute(b, { ...envelope, key: "stale" })).response as any;
    assert.equal(JSON.parse(stale.result.content[0].text).revision, 1);
    service = make("next");
    bridge.replaceService(service);
    assert.deepEqual((await bridge.request({ client: b })).updates, [{ jsonrpc: "2.0", method: "notifications/resources/list_changed" }]);
    const resources = (await bridge.request({ client: b, rpc: rpc(4, "resources/list") })).response as any;
    assert.equal(resources.result.resources[0].uri, "fractal://project/next");
    bridge.close();
    assert(!bridge.authorized(headers));
    await bridge.enable();
    assert(!bridge.authorized(headers));
    assert.notEqual(JSON.parse(await readFile(session, "utf8")).token, token);
  } finally {
    bridge.close();
    await rm(directory, { recursive: true, force: true });
  }
});
