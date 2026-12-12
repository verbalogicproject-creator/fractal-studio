import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { supervise } from "../tools/run-plugin-probe.mjs";

const executable = process.env.FRACTAL_CLAP_EDITOR_PROBE;
const plugin = process.env.FRACTAL_CLAP_EDITOR_PLUGIN;
const pluginId = process.env.FRACTAL_CLAP_EDITOR_ID;
const noGui = process.env.FRACTAL_CLAP_NO_GUI_PLUGIN;
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-editor-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("editor CLI refuses invalid cycles, ambiguous selection and existing output", { skip: !executable || !plugin }, (t) => {
  const root = temp(t), existing = path.join(root, "existing");
  fs.mkdirSync(existing); fs.writeFileSync(path.join(existing, "sentinel"), "preserve");
  for (const args of [[], [plugin, path.join(root, "unused"), "0"], [plugin, path.join(root, "unused"), "4"],
    [plugin, existing], [plugin, path.join(root, "unused"), "2", "missing-plugin-id"]]) {
    const result = supervise(executable, args);
    assert.equal(result.exitCode, 2); assert.equal(result.result?.ok, false);
  }
  if (pluginId) {
    const ambiguous = supervise(executable, [plugin, path.join(root, "ambiguous")]);
    assert.equal(ambiguous.result?.errorCode, "ERR_PLUGIN_SELECT");
  }
  assert.equal(fs.existsSync(path.join(root, "unused")), false);
  assert.deepEqual(fs.readdirSync(existing), ["sentinel"]);
  assert.equal(fs.readFileSync(path.join(existing, "sentinel"), "utf8"), "preserve");
});
test("no-GUI plugin remains explicitly unsupported", { skip: !executable || !noGui }, (t) => {
  const result = supervise(executable, [noGui, path.join(temp(t), "unsupported")]);
  assert.equal(result.exitCode, 2); assert.equal(result.result?.errorCode, "ERR_GUI_UNSUPPORTED");
  assert.equal(result.result.guiExercised, false); assert.equal(result.result.audioProcessed, false);
});
test("selected X11 editor reopens across two instances and cleans up", { skip: !executable || !plugin }, (t) => {
  const dir = path.join(temp(t), "editor");
  const args = [plugin, dir, "2", ...(pluginId ? [pluginId] : [])];
  const child = supervise(executable, args);
  assert.equal(child.passed, true, child.stderr);
  const r = child.result;
  assert.equal(r.instancesCompleted, 2); assert.equal(r.completedCycles, 4);
  assert.equal(r.guiExercised, true); assert.equal(r.audioProcessed, false);
  assert.equal(r.productionQualified, false); assert.equal(r.x11Errors.count, 0);
  for (const value of Object.values(r.leaks)) assert.equal(value, 0);
  for (const instance of r.instances) {
    assert.equal(instance.host.threadViolations, 0);
    for (const cycle of instance.cycles) {
      assert.ok(cycle.childWindowCount > 0);
      assert.ok(cycle.finalWidth > 0 && cycle.finalHeight > 0);
      assert.equal(cycle.resizeStatus, cycle.canResize ? "applied" : "unsupported");
    }
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "probe.json"))), r);
});
