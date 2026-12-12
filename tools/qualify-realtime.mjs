// Linux fixture qualification, not a universal real-time safety certificate.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [buildArg, outputArg] = process.argv.slice(2);
if (process.argv.length !== 4 || process.platform !== "linux") {
  throw new Error("Usage (Linux): node tools/qualify-realtime.mjs RTSAN_BUILD NEW_RESULTS_DIRECTORY");
}
const build = path.resolve(buildArg), output = path.resolve(outputArg);
const cache = fs.readFileSync(path.join(build, "CMakeCache.txt"), "utf8");
if (!/^FRACTAL_SANITIZER:STRING=realtime$/m.test(cache)) throw new Error("Realtime-instrumented build required");
fs.mkdirSync(output); // Existing evidence is never overwritten.
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const git = (...args) => {
  const child = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (child.status !== 0) throw new Error(child.stderr || "Git inspection failed");
  return child.stdout.trim();
};
const names = ["fractal_graph_test", "fractal_device", "fractal_rt_sentinel", "fractal_audio_clock_test", "fractal_live_midi_probe"];
const report = {
  kind: "phase1-linux-realtime-fixture", at: new Date().toISOString(), platform: process.platform,
  release: os.release(), sourceRevision: git("rev-parse", "HEAD"), sourceDirty: git("status", "--porcelain"),
  binaries: Object.fromEntries(names.map((name) => [name, hash(path.join(build, name))])),
  cmakeCacheSha256: hash(path.join(build, "CMakeCache.txt")), checks: [], passed: false,
  limits: "Instrumented prepared/live graph fixtures and software null-device callbacks only. Negative malloc/mutex controls must be detected. No physical-device, physical clock/capture alignment, timing budget, plugin callback or Windows qualification. Not exhaustive syscall or real-time safety proof."
};
function run(name, args, expectedUnsafeFunction) {
  const command = [path.join(build, name), ...args];
  // Do not inherit caller suppressions or recovery mode; retain the raw diagnostics.
  const child = spawnSync(command[0], command.slice(1), {
    encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024,
    env: { ...process.env, RTSAN_OPTIONS: "halt_on_error=1:symbolize=0" }
  });
  const detected = child.stderr?.includes("ERROR: RealtimeSanitizer: unsafe-library-call") &&
    child.stderr?.includes("`" + expectedUnsafeFunction + "`");
  const passed = !child.error && !child.signal && (expectedUnsafeFunction
    ? child.status !== 0 && detected : child.status === 0 && !child.stderr.includes("ERROR: RealtimeSanitizer"));
  report.checks.push({ command, exitCode: child.status, signal: child.signal, error: child.error?.message,
    stdout: child.stdout, stderr: child.stderr, expectedUnsafeFunction, passed });
  if (!passed) throw new Error(`Unexpected result: ${name} ${args.join(" ")}`);
}
try {
  run("fractal_graph_test", []);
  run("fractal_audio_clock_test", []);
  run("fractal_rt_sentinel", ["allocation"], "malloc");
  run("fractal_rt_sentinel", ["mutex"], "pthread_mutex_lock");
  for (const rate of [48000, 44100]) {
    run("fractal_live_midi_probe", [String(rate), path.join(output, `live-midi-${rate}`)]);
    const dir = path.join(output, `null-duplex-${rate}`);
    run("fractal_device", ["run", "duplex", "null", String(rate), "128", "1", "-1", "-1", dir]);
    const device = JSON.parse(fs.readFileSync(path.join(dir, "device.json")));
    if (device.backend !== "Null" && device.backend !== "null") throw new Error("Expected software null backend");
    if (!(device.callbacks > 0 && device.capturedFrames > 0 && device.nonfiniteOutputSamples === 0 && device.captureOverflowSamples === 0)) {
      throw new Error("Null duplex callback contract failed");
    }
    report.checks.at(-1).device = device;
  }
  report.passed = true;
} catch (error) {
  report.failure = error.message;
} finally {
  fs.writeFileSync(path.join(output, "qualification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ passed: report.passed, report: path.join(output, "qualification.json"), failure: report.failure }));
  process.exitCode = report.passed ? 0 : 1;
}
