import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { supervise, fingerprintPlugin } from "../tools/run-plugin-probe.mjs";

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

test("bundle fingerprint covers exact files and rejects symlink escapes and empty artifacts", (t) => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"fractal-vst3-hash-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const bundle=path.join(root,"Selected.vst3"),binary=path.join(bundle,"Contents/x86_64-linux/Selected.so");
  fs.mkdirSync(path.dirname(binary),{recursive:true});fs.writeFileSync(binary,"fixture binary");
  const first=fingerprintPlugin(bundle);
  assert.equal(first.pluginKind,"vst3-bundle");assert.equal(first.pluginFiles[0].path,"Contents/x86_64-linux/Selected.so");
  assert.deepEqual(fingerprintPlugin(bundle),first);
  fs.writeFileSync(binary,"changed binary");assert.notEqual(fingerprintPlugin(bundle).pluginSha256,first.pluginSha256);
  assert.equal(fingerprintPlugin(binary).pluginKind,"file");
  const empty=path.join(root,"Empty.vst3");fs.mkdirSync(empty);assert.throws(()=>fingerprintPlugin(empty),/Empty/);
  const outside=path.join(root,"outside.so");fs.writeFileSync(outside,"outside fixture");
  try { fs.symlinkSync(outside,path.join(bundle,"escape.so")); }
  catch(error){if(["EPERM","EACCES","ENOTSUP"].includes(error.code)){t.diagnostic("Symlink creation unavailable; escape branch untested");return;}throw error;}
  assert.throws(()=>fingerprintPlugin(bundle),/symlinks/);
});

test("plugin progress logging is preserved while the final structured receipt stays authoritative", () => {
  const logged=supervise(process.execPath,["-e","console.log('Plugin factory diagnostic');console.log(JSON.stringify({ok:true}))"]);
  assert.equal(logged.passed,true);assert.equal(logged.receiptSource,"final-stdout-line");assert.match(logged.stdout,/factory diagnostic/);
  assert.equal(supervise(process.execPath,["-e","console.log(JSON.stringify({ok:true}));console.log('trailing junk')"]).passed,false);
  assert.equal(supervise(process.execPath,["-e","console.log('diagnostic');console.log(JSON.stringify({ok:true}));process.exit(2)"]).passed,false);
});
