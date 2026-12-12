import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { runStdio } from "../packages/project/src/mcp.ts";

async function main() {
  const { values } = parseArgs({ options: { session: { type: "string" } } });
  if (!values.session) throw new Error("Usage: node tools/fractal-mcp.ts --session /path/to/mcp-session.json");
  const { origin, token } = JSON.parse(await readFile(values.session, "utf8"));
  if (typeof origin !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
      typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid local Composer session descriptor");
  const client = randomUUID();
  async function exchange(payload: object, timeout = 135000) {
    const response = await fetch(`${origin}/internal/mcp`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client, ...payload }),
    });
    if (!response.ok) throw new Error(response.status === 403
      ? "Composer MCP access is disconnected. Reconnect using the current session descriptor."
      : `Composer MCP request failed (${response.status})`);
    return response.json() as Promise<{ response?: unknown; updates: { method: string; params?: { uri?: string } }[] }>;
  }

  await runStdio(send => {
    let closed = false, timer: ReturnType<typeof setTimeout> | undefined, polling = false;
    const subscribed = new Set<string>();
    const emit = async (updates: Awaited<ReturnType<typeof exchange>>["updates"]) => {
      for (const update of updates) {
        if (update.method === "notifications/resources/list_changed") subscribed.clear();
        await send(update);
      }
    };
    function schedule() {
      if (closed || timer || polling || !subscribed.size) return;
      timer = setTimeout(async () => {
        timer = undefined;
        polling = true;
        try {
          const { updates } = await exchange({}, 15000);
          if (!closed) await emit(updates);
        } catch {
          // A later request gets the attachment error. Stop polling a detached session.
          subscribed.clear();
        } finally {
          polling = false;
          schedule();
        }
      }, 300);
      timer.unref();
    }
    return {
      async handle(rpc) {
        const request = rpc as { id?: unknown; method?: unknown; params?: { uri?: unknown } } | null;
        try {
          const { response, updates } = await exchange({ rpc });
          if (response && typeof response === "object" && "result" in response && typeof request?.params?.uri === "string") {
            if (request.method === "resources/subscribe") subscribed.add(request.params.uri);
            if (request.method === "resources/unsubscribe") subscribed.delete(request.params.uri);
          }
          await emit(updates);
          schedule();
          return response;
        } catch (error) {
          if (request?.id === undefined) return undefined;
          return { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: error instanceof Error ? error.message : "Composer unavailable" } };
        }
      },
      async close() {
        closed = true;
        clearTimeout(timer);
        await exchange({ close: true }, 1000).catch(() => {});
      },
    };
  }, process.stdin, process.stdout);
}
main().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : "MCP startup failed") + "\n");
  process.exitCode = 1;
});
