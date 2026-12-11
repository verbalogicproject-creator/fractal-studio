// A disposable child probe. This is not a production live-plugin sandbox.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function supervise(command, args, timeoutMs = 15000) {
  const child = spawnSync(command, args, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  let result;
  try { result = JSON.parse(child.stdout); } catch { result = null; }
  return { passed: child.status === 0 && result?.ok === true, exitCode: child.status, signal: child.signal,
    error: child.error ? { code: child.error.code, message: child.error.message } : null,
    stdout: child.stdout, stderr: child.stderr, result };
}
export function runPluginProbe(executable, pluginPath, outputDirectory, pluginId) {
  const exe = path.resolve(executable), plugin = path.resolve(pluginPath), output = path.resolve(outputDirectory);
  const hash = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  // This increment accepts one selected CLAP file, not a user-wide plugin scan.
  if (!fs.statSync(plugin).isFile() || !fs.statSync(exe).isFile()) throw new Error("Explicit probe binary and plugin file required");
  if (fs.existsSync(output)) throw new Error("Results destination must be new");
  fs.mkdirSync(output);
  const args = [plugin, path.join(output, "child-output"), ...(pluginId ? [pluginId] : [])];
  const report = { kind: "plugin-child-probe", at: new Date().toISOString(), platform: process.platform, release: os.release(),
    executable: exe, executableSha256: hash(exe), plugin, pluginSha256: hash(plugin), command: [exe, ...args],
    timeoutMs: 15000, ...supervise(exe, args),
    limits: "Child timeout/crash containment for this offline probe only. Not a live-plugin IPC/latency/editor/recovery sandbox; no production qualification." };
  fs.writeFileSync(path.join(output, "supervisor.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [exe, plugin, output, id] = process.argv.slice(2);
    if (process.argv.length < 5 || process.argv.length > 6) throw new Error("Usage: node tools/run-plugin-probe.mjs PROBE_BINARY CLAP_FILE NEW_RESULTS_DIRECTORY [PLUGIN_ID]");
    const report = runPluginProbe(exe, plugin, output, id);
    console.log(JSON.stringify(report));
    process.exitCode = report.passed ? 0 : 1;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
