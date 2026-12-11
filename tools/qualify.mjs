import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [buildArg, inputsArg, outputArg] = process.argv.slice(2);
if (process.argv.length !== 5) throw new Error("Usage: node tools/qualify.mjs BUILD_DIRECTORY INPUTS_DIRECTORY NEW_RESULTS_DIRECTORY");
const build = path.resolve(buildArg), inputs = path.resolve(inputsArg), output = path.resolve(outputArg);
if (fs.existsSync(output)) throw new Error("Results destination must be new; preserve previous runs");
fs.mkdirSync(output);
const hash = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const git = (...args) => {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || "Git inspection failed");
  return r.stdout.trim();
};
const exe = (name) => path.join(build, name + (process.platform === "win32" ? ".exe" : ""));
const report = { kind: "phase1-harness-qualification", startedAt: new Date().toISOString(), platform: process.platform,
  release: os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model, node: process.version,
  sourceRevision: git("rev-parse", "HEAD"), sourceDirty: git("status", "--porcelain"),
  inputsManifestSha256: hash(path.join(inputs, "manifest.json")), inputs: JSON.parse(fs.readFileSync(path.join(inputs, "manifest.json"))),
  binaries: Object.fromEntries(["fractal_probe", "fractal_device", "fractal_graph_test", ...["fractal_clap_probe", "fractal_vst3_probe"].filter((name) => fs.existsSync(exe(name)))].map((name) => [name, hash(exe(name))])),
  vst3SdkManifestSha256: fs.existsSync(path.join(build,"vst3-sdk.json")) ? hash(path.join(build,"vst3-sdk.json")) : null,
  cmakeCacheSha256: hash(path.join(build, "CMakeCache.txt")), checks: [], passed: false,
  limits: "Fixed prepared mono-instrument fixture, default Pro EQ. Not live MIDI, browser voice-allocation parity, full plugin hosting, physical recording alignment, dropout/latency or production performance qualification. Tolerances 1e-5 absolute/1e-6 RMS are provisional fixture limits, not frozen product policy." };
function run(label, command, args, stdoutFile) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  const record = { label, command: [command, ...args], exitCode: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
  report.checks.push(record);
  if (stdoutFile && result.status === 0) fs.writeFileSync(stdoutFile, result.stdout);
  if (result.status !== 0) throw new Error(`${label} failed: ${result.stderr || result.stdout || result.error}`);
  return result.stdout;
}
try {
  run("graph-contract", exe("fractal_graph_test"), []);
  run("tooling-contract", process.execPath, ["--test", "test/compare-renders.test.mjs", "test/plugin-supervisor.test.mjs"]);
  for (const rate of [48000, 44100]) {
    const events = path.join(output, `events-${rate}.json`);
    run(`fixture-${rate}`, exe("fractal_probe"), ["fixture", String(rate)], events);
    const native = path.join(output, `native-${rate}-128`), other = path.join(output, `native-${rate}-511`), wasm = path.join(output, `wasm-${rate}`);
    for (const [dir, block] of [[native, 128], [other, 511]]) run(`render-${rate}-${block}`, exe("fractal_probe"), ["render", dir, String(rate), String(block)]);
    run(`partition-${rate}`, process.execPath, ["tools/compare-renders.mjs", path.join(native, "render.json"), path.join(other, "render.json"), "--max-absolute-error", "0", "--rms-error", "0"]);
    run(`wasm-${rate}`, process.execPath, ["tools/render-wasm.mjs", inputs, events, wasm, String(rate)]);
    run(`parity-${rate}`, process.execPath, ["tools/compare-renders.mjs", path.join(wasm, "render.json"), path.join(native, "render.json"), "--max-absolute-error", "0.00001", "--rms-error", "0.000001"]);
  }
  report.passed = true;
} catch (error) {
  report.failure = error.message;
} finally {
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, "qualification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ passed: report.passed, report: path.join(output, "qualification.json"), failure: report.failure }));
  process.exitCode = report.passed ? 0 : 1;
}
