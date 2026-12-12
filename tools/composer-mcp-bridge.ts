import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { IncomingMessage } from "node:http";
import { McpAdapter } from "../packages/project/src/mcp.ts";
import type { ProjectService } from "../packages/project/src/service.ts";

export const MCP_SESSION_FILE = "mcp-session.json";
const maxClients = 16;
const idleMs = 30 * 60 * 1000;
type Client = { adapter: McpAdapter; updates: Map<string, unknown>; last: number };

export function createComposerMcp(data: string, origin: string, initial: ProjectService, live: NonNullable<ConstructorParameters<typeof McpAdapter>[2]>) {
  let service = initial, secret: Buffer | undefined;
  const clients = new Map<string, Client>();

  function close() {
    secret = undefined;
    for (const client of clients.values()) client.adapter.close();
    clients.clear();
  }

  return {
    get enabled() { return secret !== undefined; },
    async enable() {
      if (secret) return;
      const next = randomBytes(32).toString("hex");
      const stage = resolve(data, `mcp-${randomUUID()}.tmp`);
      await writeFile(stage, JSON.stringify({ origin, token: next }) + "\n", { flag: "wx", mode: 0o600 });
      await rename(stage, resolve(data, MCP_SESSION_FILE));
      secret = Buffer.from(`Bearer ${next}`);
    },
    close,
    authorized(headers: IncomingMessage["headers"]) {
      if (!secret || headers.origin !== undefined || typeof headers.authorization !== "string") return false;
      const actual = Buffer.from(headers.authorization);
      return actual.length === secret.length && timingSafeEqual(actual, secret);
    },
    replaceService(next: ProjectService) {
      service = next;
      for (const client of clients.values()) {
        client.updates.clear();
        client.adapter.replaceService(next);
      }
    },
    async request(value: unknown) {
      if (!value || typeof value !== "object" || !("client" in value) ||
          typeof value.client !== "string" || !/^[0-9a-f-]{36}$/.test(value.client)) throw new Error("Invalid MCP client identity");
      const id = value.client, now = Date.now();
      for (const [key, client] of clients) if (now - client.last > idleMs) {
        client.adapter.close();
        clients.delete(key);
      }
      if ("close" in value && value.close === true) {
        clients.get(id)?.adapter.close();
        clients.delete(id);
        return { updates: [] };
      }

      let client = clients.get(id);
      if (!client) {
        const rpc = "rpc" in value ? value.rpc : undefined;
        // Only initialization creates a separate protocol session.
        if (!rpc || typeof rpc !== "object" || !("method" in rpc) || rpc.method !== "initialize") {
          return { response: rpc && typeof rpc === "object" && "id" in rpc
            ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32002, message: "Attach with a fresh MCP initialization" } }
            : undefined, updates: [] };
        }
        if (clients.size >= maxClients) throw new Error("The Composer already has 16 MCP clients");
        const updates = new Map<string, unknown>();
        const adapter = new McpAdapter(service, message => {
          const notice = message as { method: string; params?: { uri?: string } };
          updates.set(notice.params?.uri ?? notice.method, message);
        }, live);
        client = { adapter, updates, last: now };
        clients.set(id, client);
      }
      client.last = now;
      const response = "rpc" in value ? await client.adapter.handle(value.rpc) : undefined;
      const updates = [...client.updates.values()];
      client.updates.clear();
      return { response, updates };
    },
  };
}
