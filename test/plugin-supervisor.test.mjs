import { test } from "node:test";
import assert from "node:assert/strict";
import { supervise } from "../tools/run-plugin-probe.mjs";

test("child success needs valid positive receipt and exit zero", () => {
  assert.equal(supervise(process.execPath, ["-e", "console.log(JSON.stringify({ok:true}))"]).passed, true);
  for (const code of ["console.log('not json')", "console.log(JSON.stringify({ok:false}))", "console.log(JSON.stringify({ok:true}));process.exit(2)"]) {
    assert.equal(supervise(process.execPath, ["-e", code]).passed, false);
  }
});
test("child crash and timeout preserve supervisor operation", () => {
  const crash = supervise(process.execPath, ["-e", "process.kill(process.pid,'SIGKILL')"]);
  assert.equal(crash.passed, false);
  assert.ok(crash.signal || crash.exitCode !== 0);
  const timeout = supervise(process.execPath, ["-e", "setInterval(()=>{},1000)"], 150);
  assert.equal(timeout.passed, false);
  assert.equal(timeout.error.code, "ETIMEDOUT");
  assert.equal(supervise(process.execPath, ["-e", "console.log(JSON.stringify({ok:true}))"]).passed, true);
});
