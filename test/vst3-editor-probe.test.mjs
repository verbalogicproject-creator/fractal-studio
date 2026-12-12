import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { supervise } from "../tools/run-plugin-probe.mjs";

const executable = process.env.FRACTAL_VST3_EDITOR_PROBE;
const plugin = process.env.FRACTAL_VST3_EDITOR_PLUGIN;
const noGui = process.env.FRACTAL_VST3_NO_GUI_PLUGIN;
const contract = process.env.FRACTAL_VST3_EDITOR_CONTRACT_TEST;
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-vst3-editor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("VST3 editor refuses invalid input and preserves existing output", { skip: !executable || !plugin }, (t) => {
  const root = temp(t), existing = path.join(root, "existing"), link = path.join(root, "link");
  fs.mkdirSync(existing); fs.writeFileSync(path.join(existing, "sentinel"), "preserve");
  fs.symlinkSync(path.join(root, "absent"), link);
  for (const args of [[], [plugin, path.join(root, "unused"), "0"], [plugin, path.join(root, "unused"), "4"],
    [path.join(root, "missing-π.vst3"), path.join(root, "unused")], [plugin, existing], [plugin, link]]) {
    const r = supervise(executable, args);
    assert.equal(r.exitCode, 2); assert.equal(r.result?.ok, false);
  }
  assert.equal(fs.existsSync(path.join(root, "unused")), false);
  assert.deepEqual(fs.readdirSync(existing), ["sentinel"]);
  assert.equal(fs.readFileSync(path.join(existing, "sentinel"), "utf8"), "preserve");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});
test("VST3 private fixture has no editor and no-DISPLAY fails explicitly", { skip: !executable || !noGui }, (t) => {
  const root = temp(t);
  const r = supervise(executable, [noGui, path.join(root, "unsupported")]);
  assert.equal(r.exitCode, 2); assert.equal(r.result?.errorCode, "ERR_GUI_UNSUPPORTED");
  assert.equal(r.result.guiExercised, false); assert.equal(r.result.audioProcessed, false);
  const child = spawnSync(executable, [noGui, path.join(root, "no-display")], {
    encoding: "utf8", timeout: 15000, env: { ...process.env, DISPLAY: "" }
  });
  assert.equal(child.status, 2); assert.equal(JSON.parse(child.stdout).errorCode, "ERR_X11_DISPLAY");
});
test("selected public VST3 editor reopens and leaves no callbacks or references", { skip: !executable || !plugin }, (t) => {
  const output = path.join(temp(t), "public");
  const child = supervise(executable, [plugin, output, "2"]);
  assert.equal(child.passed, true, child.stderr);
  const r = child.result;
  assert.equal(r.instancesCompleted, 2); assert.equal(r.completedCycles, 4);
  assert.deepEqual(r.instanceCycles, [2, 2]); assert.equal(r.guiExercised, true);
  assert.equal(r.onSizeDeferred, false); assert.equal(r.audioActivated, false);
  assert.equal(r.audioProcessed, false); assert.equal(r.productionQualified, false);
  for (const key of ["leakCount", "hostRefLeaks", "leftoverEventHandlers", "leftoverTimers", "offThreadCalls", "fdErrors", "xErrors", "xErrorsTeardown"]) {
    assert.equal(r[key], 0, key);
  }
  assert.ok(r.childWindows > 0);
  assert.ok(r.actualWidth > 0 && r.actualHeight > 0);
  assert.ok(r.resizeSupported ? ["applied", "supported_constraint_fixed"].includes(r.resizeStatus) : r.resizeStatus === "unsupported");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, "probe.json"))), r);
});
test("VST3 resize callback follows same-stack ordering and rejects unsafe requests", { skip: !contract }, () => {
  const child = spawnSync(contract, [], { encoding: "utf8", timeout: 15000 });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^PASS: synchronous VST3 resize/);
});
