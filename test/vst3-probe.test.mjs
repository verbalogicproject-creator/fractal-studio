import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { supervise, runPluginProbe } from "../tools/run-plugin-probe.mjs";

const executable=process.env.FRACTAL_VST3_PROBE,plugin=process.env.FRACTAL_VST3_PLUGIN;
const enabled=Boolean(executable&&plugin);
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fractal-vst3-contract-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test("native VST3 CLI rejects invalid inputs and preserves an existing output directory",{skip:!enabled},(t)=>{
  const root=temp(t),existing=path.join(root,"owned-existing");fs.mkdirSync(existing);fs.writeFileSync(path.join(existing,"sentinel"),"preserve");
  const cases=[[],[path.join(root,"missing-π.vst3"),path.join(root,"unused")],[plugin,existing],[plugin,path.join(root,"bad-id"),"not-an-id"]];
  for(const args of cases){const r=supervise(executable,args);assert.equal(r.exitCode,2);assert.equal(r.result?.ok,false);assert.equal(r.passed,false);}
  assert.equal(fs.readFileSync(path.join(existing,"sentinel"),"utf8"),"preserve");
  assert.deepEqual(fs.readdirSync(existing),["sentinel"]);
});
test("selected native VST3 fixture processes and verifies actual state mutation/restore, including explicit class selection",{skip:!enabled},(t)=>{
  const root=temp(t),a=runPluginProbe(executable,plugin,path.join(root,"first"));
  assert.equal(a.passed,true);assert.equal(a.result.processed,true);assert.equal(a.result.nonFiniteSamples,0);
  assert.equal(a.result.paramAutomationSubmitted,true);assert.equal(a.result.stateMutationVerified,true);assert.equal(a.result.stateRestoreExercised,true);
  assert.equal(a.result.guiExercised,false);assert.equal(a.result.productionQualified,false);
  const b=runPluginProbe(executable,plugin,path.join(root,"explicit"),a.result.classId);
  assert.equal(b.passed,true);assert.equal(b.result.classId,a.result.classId);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(root,"first/child-output/audio.f32")),fs.readFileSync(path.join(root,"explicit/child-output/audio.f32"))),0);
  const missing=runPluginProbe(executable,plugin,path.join(root,"missing-class"),"FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF");
  assert.equal(missing.passed,false);assert.equal(missing.result?.errorCode,"ERR_CLASS_SELECT");
});
