import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createStarter } from "../packages/engine/starter.ts";
import { compileProject, encodePlan } from "../packages/engine/compile-project.ts";
import { curveControls, curveDefaults } from "../../instruments-plugins/kick/curve-state.ts";

const [binary, output] = process.argv.slice(2);
if (!binary || !output) throw new Error("Supply the curve-enabled native host and a new output folder");
await mkdir(output);
const definitions = await Promise.all(["kick", "psybass", "pro-eq"].map(async folder => JSON.parse(await readFile(new URL(`../../instruments-plugins/${folder}/definition.json`, import.meta.url), "utf8"))));
const { app, catalogue } = await createStarter(definitions);
const base = compileProject(app.snapshot(), catalogue);
const index = base.instances.findIndex(instance => instance.module === "studio.synth.kick");
const keep = new Set(["accent_gain", "accent_on", "click", "click_tone", "clip", "drive", "gain", "gate", "level"]);
const variants = [
  ["baseline", curveDefaults],
  ["lower-pitch-tail", { ...curveDefaults, pitch: curveDefaults.pitch.map((point, i) => i >= 2 ? { ...point, value: 45 } : point) }],
  ["shorter-amp-tail", { ...curveDefaults, amp: curveDefaults.amp.map((point, i) => i === 2 ? { ...point, value: .04 } : point) }],
];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const hashes = new Set();
for (const [name, curves] of variants) {
  const plan = structuredClone(base);
  plan.instances[index].module = "studio.synth.kick.curves";
  plan.events = [
    ...Object.entries(curveControls(curves)).map(([parameter, value]) => ({ frame: 0, instance: index, voice: -1, parameter, value })),
    ...plan.events.filter(event => event.instance !== index || keep.has(event.parameter)),
  ];
  for (const solo of [true, false]) {
    const audition = structuredClone(plan);
    if (solo) {
      audition.frames = 24000;
      audition.events = audition.events.filter(event => event.frame < 24000 && (event.instance !== index || event.voice <= 0));
      const bass = audition.instances.find(instance => instance.module === "studio.synth.psybass");
      audition.mixers[bass.mixer].mute = true;
    } else {
      audition.frames = Math.round(8 * 48000 * 60 / 145);
      audition.events = audition.events.filter(event => event.frame < audition.frames);
    }
    const stem = resolve(output, `${name}-${solo ? "solo" : "with-psy-bass"}`);
    await writeFile(`${stem}.plan`, encodePlan(audition), { flag: "wx" });
    const result = JSON.parse(execFileSync(binary, ["render", `${stem}.plan`, `${stem}.wav`], { encoding: "utf8" }));
    if (!(result.peak > 0 && result.peak < 1)) throw new Error("Audition peak is outside (0, 1)");
    hashes.add(digest(await readFile(`${stem}.wav`)));
    console.log(`${name} ${solo ? "solo" : "with Psy Bass"}`, result.peak);
  }
}
if (hashes.size !== 6) throw new Error("Expected six distinct renders");
