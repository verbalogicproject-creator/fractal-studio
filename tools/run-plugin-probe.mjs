// A disposable child probe. This is not a production live-plugin sandbox.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function supervise(command, args, timeoutMs = 15000) {
  const child = spawnSync(command, args, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  let result, receiptSource = "stdout";
  try { result = JSON.parse(child.stdout); } catch {
    // Some selected plugins log to stdout. The probe's final line remains the receipt.
    receiptSource = "final-stdout-line";
    try { result = JSON.parse((child.stdout || "").trimEnd().split(/\r?\n/).at(-1)); } catch { result = null; }
  }
  return { passed: child.status === 0 && result?.ok === true, exitCode: child.status, signal: child.signal,
    error: child.error ? { code: child.error.code, message: child.error.message } : null,
    stdout: child.stdout, stderr: child.stderr, receiptSource, result };
}
export function fingerprintPlugin(pluginPath) {
  const plugin = fs.realpathSync(pluginPath);
  const hash = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  if (fs.statSync(plugin).isFile()) return { pluginKind: "file", pluginSha256: hash(plugin) };
  if (!fs.statSync(plugin).isDirectory() || !plugin.toLowerCase().endsWith(".vst3")) throw new Error("Plugin must be a selected file or .vst3 bundle");
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Bundle symlinks require explicit admission; probe accepts regular files only");
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push({ path: path.relative(plugin,full).split(path.sep).join("/"), sha256: hash(full) });
      else throw new Error("Unsupported special file in plugin bundle");
    }
  }
  walk(plugin);
  if (!files.length) throw new Error("Empty plugin bundle");
  return { pluginKind: "vst3-bundle", pluginSha256: createHash("sha256").update(JSON.stringify(files)).digest("hex"), pluginFiles: files };
}
export function runPluginProbe(executable, pluginPath, outputDirectory, pluginId) {
  const exe = path.resolve(executable), plugin = path.resolve(pluginPath), output = path.resolve(outputDirectory);
  const hash = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  // Explicit selected artifact only; never scan user-wide plugin directories.
  if (!fs.statSync(exe).isFile()) throw new Error("Explicit probe binary required");
  const artifact = fingerprintPlugin(plugin);
  if (fs.existsSync(output)) throw new Error("Results destination must be new");
  fs.mkdirSync(output);
  const args = [plugin, path.join(output, "child-output"), ...(pluginId ? [pluginId] : [])];
  const report = { kind: "plugin-child-probe", at: new Date().toISOString(), platform: process.platform, release: os.release(),
    executable: exe, executableSha256: hash(exe), plugin, ...artifact, command: [exe, ...args],
    timeoutMs: 15000, ...supervise(exe, args),
    limits: "Child timeout/crash containment for this offline probe only. Not a live-plugin IPC/latency/editor/recovery sandbox; no production qualification." };
  fs.writeFileSync(path.join(output, "supervisor.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [exe, plugin, output, id] = process.argv.slice(2);
    if (process.argv.length < 5 || process.argv.length > 6) throw new Error("Usage: node tools/run-plugin-probe.mjs PROBE_BINARY PLUGIN_FILE_OR_VST3_BUNDLE NEW_RESULTS_DIRECTORY [PLUGIN_ID]");
    const report = runPluginProbe(exe, plugin, output, id);
    console.log(JSON.stringify(report));
    process.exitCode = report.passed ? 0 : 1;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
