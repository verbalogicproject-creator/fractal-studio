// Shared application edits -> retained archive -> exact physical native program.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Application, createProject } from "../packages/project/src/index.ts";
import { encode, decode } from "../packages/project/src/persistence.ts";
import { Catalogue, createModuleAuthority, initialState } from "../../module-sdk/src/index.ts";
const workspace=fileURLToPath(new URL("../../",import.meta.url));
const output=process.argv[2], binaries=process.argv[3];if(!output||!binaries)throw new Error("Supply explicit output and OS-local native-build roots");
await mkdir(output,{recursive:true});
for(const [folder,name] of [["pro-eq","proeq"],["psybass","psybass"]]) {
 const d=JSON.parse(await readFile(resolve(workspace,"instruments-plugins",folder,"definition.json"),"utf8"));
 const catalogue=new Catalogue();catalogue.register(d);const app=new Application(createProject("audition"),createModuleAuthority(catalogue));
 const m={id:"voice",kind:"builtin",moduleId:d.id,version:d.release,stateVersion:d.stateVersion,state:initialState(d),availability:"available"};
 const env=(key,commands)=>({projectId:"audition",expectedRevision:app.snapshot().revision,key,label:key,operation:"edit",commands});
 await app.execute(env("setup",[name==="psybass"?{type:"source.add",args:{id:"bass",name:"Psy Bass",mixerId:"master",instrument:m}}:{type:"insert.add",args:{mixerId:"master",index:0,instance:m}}]));
 const changes=name==="psybass"?{level:-18,sync:1,cutoff:300}:{b1_on:1,b1_type:2,b1_freq:200,b1_gain:0};
 for(const [variant,values] of [["before",changes],["after",name==="psybass"?{...changes,cutoff:1400,reso:.55}:{...changes,b1_gain:9}]]) {
  await app.execute(env(variant,[{type:"instance.parameters",args:{instanceId:"voice",values:Object.entries(values).map(([parameterId,value])=>({parameterId,value}))}}]));
  const saved=encode(app),restored=await decode(saved);if(encode(restored)!==saved)throw new Error("Archive replay mismatch");
  const p=restored.snapshot(),instance=name==="psybass"?p.sources[0].instrument:p.mixers[0].inserts[0];
  const events=Object.entries(instance.state.params).map(([parameter,value])=>({frame:0,parameter,value}));
  if(name==="psybass")for(let step=0;step<32;step++)if(step%4!==0){const frame=Math.round(step*48000*15/145);events.push({frame,parameter:"freq",value:step>15?65.406391:48.999429},{frame,parameter:"gain",value:.8},{frame,parameter:"gate",value:1},{frame:frame+4500,parameter:"gate",value:0});}
  events.sort((a,b)=>a.frame-b.frame);
  const stem=resolve(output,`${name}-${variant}`),program=stem+".tsv",raw=stem+".f32";
  await writeFile(stem+".fractal.json",saved);await writeFile(program,events.map(e=>`${e.frame} ${e.parameter} ${e.value}`).join("\n")+"\n");
  const result=spawnSync(resolve(binaries,name,`fractal_${name}`),["--program",program],{encoding:"utf8",env:{...process.env,FRACTAL_RENDER_F32:raw,FRACTAL_RENDER_FRAMES:"192000"}});
  if(result.status!==0)throw new Error(result.stderr||"Native render failed");console.log(name,variant,result.stdout.trim());
  const wav=spawnSync("ffmpeg",["-nostdin","-v","error","-f","f32le","-ar","48000","-ac","2","-i",raw,"-af","afade=t=in:st=0:d=0.005,afade=t=out:st=3.98:d=0.02","-c:a","pcm_s24le",stem+".wav"],{encoding:"utf8"});if(wav.status!==0)throw new Error(wav.stderr);
 }
}
console.log("Native module examples exported; human listening remains pending. No production graph or live editor audio.");
