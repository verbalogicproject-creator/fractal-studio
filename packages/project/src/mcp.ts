import { Application, envelopeSchema, errorData } from "./application.ts";
import { Context } from "./context.ts";
import { createProject } from "./model.ts";
import { ProjectService } from "./service.ts";
import { queries, actions } from "./commands.ts";
import { bool, fail, id, object, str } from "./schema.ts";
import { loadProject } from "./persistence.ts";
import { pathToFileURL } from "node:url";
import type { Readable, Writable } from "node:stream";

// Deliberately pinned small 2025-11-25 compatibility adapter, not the full
// Phase8 product or a claim of newer-protocol coverage.
export const MCP_VERSION = "2025-11-25";
export const MAX_FRAME_BYTES = 1024 * 1024;
const editSchema = object({ envelope: envelopeSchema, preview: bool });
const tools = [
  ...Object.entries(queries).map(([name, d]) => ({ name: `fractal.${name}`, description: d.description, inputSchema: d.schema.json, annotations: { readOnlyHint: true } })),
  ...Object.entries(actions).map(([name, d]) => ({ name: `fractal.action.${name}`, description: d.description, inputSchema: d.schema.json, annotations: { readOnlyHint: false } })),
  { name: "fractal.execute", description: "Validate/preview or atomically execute edits/history through the shared service", inputSchema: editSchema.json, annotations: { readOnlyHint: false } },
];
type Rpc = { jsonrpc: "2.0"; id?: string | number; method: string; params?: Record<string, unknown> };
export class McpAdapter {
  #service: ProjectService;
  #initialized = false;
  #ready = false;
  #subscribed = new Set<string>();
  #emit: (message: unknown) => void;
  #unsubscribe: () => void;
  #unsubscribeContext: () => void;
  constructor(service: ProjectService, emit: (message: unknown) => void) {
    this.#service = service; this.#emit = emit;
    this.#unsubscribe = service.app.subscribe(() => {
      if (!this.#ready) return;
      for (const uri of this.#subscribed) this.#emit({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } });
    });
    this.#unsubscribeContext = service.context.subscribe(() => {
      const uri = `fractal://context/${service.app.snapshot().id}`;
      if (this.#ready && this.#subscribed.has(uri)) this.#emit({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } });
    });
  }
  close() { this.#unsubscribe(); this.#unsubscribeContext(); }
  async handle(value: unknown): Promise<unknown | undefined> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return this.#error(null, -32600, "Invalid Request");
    const request = value as Rpc, requestId = request.id ?? null;
    if (request.jsonrpc !== "2.0" || typeof request.method !== "string" || (Object.hasOwn(request, "id") && !(typeof request.id === "string" || (typeof request.id === "number" && Number.isSafeInteger(request.id))))) return this.#error(null, -32600, "Invalid Request");
    if (request.params !== undefined && (!request.params || typeof request.params !== "object" || Array.isArray(request.params))) return requestId === null ? undefined : this.#error(requestId, -32602, "Invalid params");
    if (requestId === null) {
      if (request.method === "notifications/initialized" && this.#initialized) this.#ready = true;
      // There are no asynchronous adapter writes/jobs to cancel: execution is
      // atomic/synchronous once dequeued. General jobs remain shared-service APIs.
      return undefined;
    }
    try {
      if (request.method === "ping") return this.#result(requestId, {});
      if (request.method === "initialize") {
        if (this.#initialized) return this.#error(requestId, -32600, "Already initialized");
        const p = request.params;
        if (!p || typeof p.protocolVersion !== "string" || !p.capabilities || typeof p.capabilities !== "object" || !p.clientInfo || typeof p.clientInfo !== "object") return this.#error(requestId, -32602, "Invalid initialization params");
        this.#initialized = true;
        return this.#result(requestId, { protocolVersion: MCP_VERSION, capabilities: { tools: {}, resources: { subscribe: true } }, serverInfo: { name: "fractal-phase2", version: "0.1.0" }, instructions: "Transient test adapter; no native audio, provider, GUI or automatic save." });
      }
      if (!this.#ready) return this.#error(requestId, -32002, "Initialize and send initialized notification first");
      const params = request.params ?? {};
      if (request.method === "tools/list") return this.#result(requestId, { tools });
      if (request.method === "tools/call") {
        const name = str().parse(params.name);
        if (!tools.some(tool => tool.name === name)) return this.#error(requestId, -32602, "Unknown tool");
        try {
          let result;
          if (name === "fractal.execute") { const args = editSchema.parse(params.arguments); result = await this.#service.app.execute(args.envelope, args.preview); }
          else if (name.startsWith("fractal.action.")) result = this.#service.act({ type: name.slice("fractal.action.".length), args: params.arguments ?? {} });
          else result = this.#service.query({ type: name.slice("fractal.".length), args: params.arguments ?? {} });
          return this.#result(requestId, { content: [{ type: "text", text: JSON.stringify(result) }] });
        } catch (error) { return this.#result(requestId, { isError: true, content: [{ type: "text", text: JSON.stringify(errorData(error)) }] }); }
      }
      const projectUri = `fractal://project/${this.#service.app.snapshot().id}`, contextUri = `fractal://context/${this.#service.app.snapshot().id}`;
      if (request.method === "resources/list") return this.#result(requestId, { resources: [
        { uri: projectUri, name: "Project", mimeType: "application/json" }, { uri: contextUri, name: "Context", mimeType: "application/json" },
      ] });
      if (["resources/read", "resources/subscribe", "resources/unsubscribe"].includes(request.method)) {
        const { uri } = object({ uri: str(undefined, 1024) }).parse(params);
        if (![projectUri, contextUri].includes(uri)) return this.#error(requestId, -32602, "Unknown resource");
        if (request.method === "resources/read") return this.#result(requestId, { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(this.#service.query({ type: uri === projectUri ? "project.read" : "context.read", args: {} })) }] });
        if (request.method === "resources/subscribe") this.#subscribed.add(uri); else this.#subscribed.delete(uri);
        return this.#result(requestId, {});
      }
      return this.#error(requestId, -32601, "Method not found");
    } catch (error) { return this.#error(requestId, -32602, "Invalid params", errorData(error)); }
  }
  #result(id: string | number, result: unknown) { return { jsonrpc: "2.0", id, result }; }
  #error(id: string | number | null, code: number, message: string, data?: unknown) { return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }; }
}
export async function serveStdio(service: ProjectService, input: Readable, output: Writable): Promise<void> {
  let writes = Promise.resolve();
  const send = (value: unknown) => {
    const line = JSON.stringify(value) + "\n";
    writes = writes.then(() => new Promise<void>((resolve, reject) => output.write(line, error => error ? reject(error) : resolve())));
    // Observe failures immediately, including notifications emitted before reply.
    void writes.catch(() => input.destroy());
  };
  const adapter = new McpAdapter(service, send);
  let buffered = Buffer.alloc(0);
  try {
    for await (const chunk of input) {
      buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let end: number;
      while ((end = buffered.indexOf(10)) !== -1) {
        if (end > MAX_FRAME_BYTES) fail("LIMIT", "MCP input frame exceeds1MiB");
        const line = buffered.subarray(0, end).toString("utf8"); buffered = buffered.subarray(end + 1);
        let value;
        try { value = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
        const response = await adapter.handle(value); if (response !== undefined) send(response);
        await writes; // honor stdout backpressure; never buffer an unbounded reply queue
      }
      if (buffered.length > MAX_FRAME_BYTES) fail("LIMIT", "MCP input frame exceeds1MiB");
    }
    if (buffered.length) send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Truncated final frame" } });
    await writes;
  } finally { adapter.close(); }
}
export async function main(args = process.argv.slice(2)) {
  if (args.length > 1) fail("INVALID", "usage: node src/mcp.ts [existing-project.fractal]");
  const app = args[0] ? await loadProject(args[0]) : new Application(createProject("mcp-test"));
  await serveStdio(new ProjectService(app, new Context(app, "stdio")), process.stdin, process.stdout);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { process.stderr.write(JSON.stringify(errorData(error)) + "\n"); process.exitCode = 1; });
