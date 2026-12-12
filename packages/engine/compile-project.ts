// Control-plane compilation only. Reuses Studio's pinned pure scheduler; native
// processing never calls JavaScript. Unsupported features fail before playback.
import { validateProject, PPQ, type Project } from "../project/src/model.ts";
import { instancePin, validateBase, fromNormalized, type Catalogue, type ModuleDefinition } from "../../../module-sdk/src/index.ts";
import { curveControls, curveModuleId, curveUsesControl } from "../../../instruments-plugins/kick/curve-state.ts";
import { automationGrid, curveValue, frameAtTick } from "./automation.ts";
import { eventsInWindow, type Timeline } from "./music/schedule.ts";

export interface PreparedPlan {
  frames: number;
  instances: { id: string; module: string; mixer: number; samplePath?: string }[];
  mixers: { output: number; gain: number; pan: number; mute: boolean; inserts: number[] }[];
  events: { frame: number; instance: number; voice: number; parameter: string; value: number }[];
  revision: number;
}
const supported = new Set(["studio.synth.kick", "studio.synth.psybass", "studio.synth.proeq", "studio.synth.samplesynth"]);
function require(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function compileProject(value: Project, catalogue: Catalogue, tailSeconds = 1, samplePaths: ReadonlyMap<string, string> = new Map()): PreparedPlan {
  const p = validateProject(value);
  require(Number.isFinite(tailSeconds) && tailSeconds >= 0 && tailSeconds <= 10, "Tail outside prototype bound");
  require(!p.connections.length && !p.mixers.some(m => m.sends.length || m.solo), "Cables/sends/solo delivery is not implemented yet");
  require(!p.placements.some(c => c.kind === "audio"), "Audio-clip delivery is not implemented yet");
  require(p.sources.length + p.mixers.reduce((n, m) => n + m.inserts.length, 0) <= 64 && p.mixers.length <= 32, "Graph exceeds prototype bounds");
  const frameAt = (tick: number) => frameAtTick(p.tempo, tick);
  const endFrame = frameAt(p.end), frames = endFrame + Math.max(1, Math.round(tailSeconds * 48000));
  require(frames <= 48000 * 60 * 30, "Song exceeds prototype duration bound");
  // Stable topological order of mixer outputs. App validation already rejects
  // cycles; retain an explicit backend failure rather than silently dropping one.
  const ordered: Project["mixers"] = [], pending = [...p.mixers];
  while (pending.length) {
    const index = pending.findIndex(m => !pending.some(other => other.outputId === m.id));
    require(index >= 0, "Mixer cycle"); ordered.push(...pending.splice(index, 1));
  }
  const mixerIndices = new Map(ordered.map((m, i) => [m.id, i]));
  const all = [...p.sources.map(s => ({ module: s.instrument, mixer: s.mixerId })), ...ordered.flatMap(m => m.inserts.map(module => ({ module, mixer: m.id })))];
  const instanceIndices = new Map(all.map((item, i) => [item.module.id, i]));
  const definitions = new Map<string, ModuleDefinition>();
  const events: PreparedPlan["events"] = [];
  const curveInstances = new Set<string>();
  const residentPaths = new Map<string, string>();
  all.forEach(({ module: m }, instance) => {
    require(m.kind === "builtin" && supported.has(m.moduleId), `Unsupported module: ${m.moduleId}`);
    const result = catalogue.resolve(instancePin(m)); require(result.availability === "available", `Pinned module unavailable: ${m.id}`);
    definitions.set(m.id, result.definition);
    const base = validateBase(result.definition, (m.state as { params: unknown }).params);
    if (m.moduleId === "studio.synth.samplesynth") {
      const hash = (m.state as { sampleSha256?: string }).sampleSha256;
      const path = hash && samplePaths.get(hash);
      require(path, `Sample missing for ${m.id}`);
      residentPaths.set(m.id, path);
    }
    const curves = (m.state as { kickCurves?: unknown }).kickCurves;
    if (m.moduleId === "studio.synth.kick" && curves !== undefined) {
      curveInstances.add(m.id);
      const controls = { ...Object.fromEntries(Object.entries(base).filter(([id]) => curveUsesControl(id))), ...curveControls(curves) };
      for (const [parameter, value] of Object.entries(controls)) events.push({ frame: 0, instance, voice: -1, parameter, value });
    } else {
      for (const [parameter, value] of Object.entries(base)) events.push({ frame: 0, instance, voice: -1, parameter, value });
    }
    if (result.definition.parameters.some(param => param.id === "bpm")) for (const tempo of p.tempo) if (tempo.tick < p.end) {
      const spec = result.definition.parameters.find(param => param.id === "bpm")!;
      require(tempo.bpm >= spec.min && tempo.bpm <= spec.max, "Tempo outside module capability");
      events.push({ frame: frameAt(tempo.tick), instance, voice: -1, parameter: "bpm", value: tempo.bpm });
    }
  });
  const timeline: Timeline = { swing: 0, swingSubdivision: "16n", loop: { enabled: false, start: 0, end: p.end / PPQ }, tracks: p.sources.map(s => ({ id: s.id, notes: [] })) };
  for (const clip of p.placements.filter(c => c.kind === "pattern")) {
    const content = p.patterns.find(pattern => pattern.id === clip.contentId)!;
    for (const note of content.notes) {
      const start = Math.max(note.start, clip.offset), end = Math.min(note.start + note.duration, clip.offset + clip.duration);
      if (end <= start) continue;
      timeline.tracks.find(track => track.id === note.sourceId)!.notes = [...timeline.tracks.find(track => track.id === note.sourceId)!.notes, { id: `${clip.id}:${note.id}`, time: (clip.start + start - clip.offset) / PPQ, duration: (end - start) / PPQ, pitch: note.pitch, velocity: note.velocity }];
    }
  }
  const allocation = new Map(p.sources.map(s => [s.id, { held: new Map<string, number>(), last: Array(16).fill(-1) as number[], count: 0, retrig: Array(16).fill(0) as number[] }]));
  for (const e of eventsInWindow(timeline, 0, p.end / PPQ + 1 / PPQ)) {
    const source = p.sources.find(s => s.id === e.trackId)!, instance = instanceIndices.get(source.instrument.id)!;
    const state = allocation.get(source.id)!, frame = frameAt(Math.round(e.offset * PPQ));
    if (e.kind === "off") {
      const voice = state.held.get(e.noteId); if (voice === undefined) continue;
      events.push({ frame, instance, voice, parameter: "gate", value: 0 }); state.held.delete(e.noteId);
    } else {
      const available = state.last.map((last, voice) => ({ last, voice })).filter(v => ![...state.held.values()].includes(v.voice)).sort((a, b) => a.last - b.last || a.voice - b.voice);
      require(available.length > 0, "More than16simultaneous voices: voice stealing not yet qualified");
      const voice = available[0].voice; state.last[voice] = state.count++; state.held.set(e.noteId, voice);
      const definition = definitions.get(source.instrument.id)!;
      const param = (parameter: string, value: number) => { const spec = definition.parameters.find(p => p.id === parameter); require(spec && value >= spec.min && value <= spec.max, `Note outside module ${parameter} range`); events.push({ frame, instance, voice, parameter, value }); };
      // Kick owns its own tune; its inert freq port must not reject musical notes.
      if (source.instrument.moduleId !== "studio.synth.kick") param("freq", 440 * Math.pow(2, (e.pitch - 69) / 12));
      param("gain", e.velocity);
      if (definition.parameters.some(p => p.id === "retrig")) param("retrig", ++state.retrig[voice]);
      param("gate", 1);
    }
  }
  const automation = p.placements.filter(c => c.kind === "automation").sort((a, b) => a.start - b.start);
  for (const clip of automation) {
    const content = p.automation.find(a => a.id === clip.contentId)!;
    // Read and Touch render the same stored normalized curves.
    for (let axis = 0; axis < content.targets.length; axis++) {
      const target = content.targets[axis], instance = instanceIndices.get(target.instanceId)!;
      const spec = definitions.get(target.instanceId)?.parameters.find(p => p.id === target.parameterId);
      if (curveInstances.has(target.instanceId) && !curveUsesControl(target.parameterId)) continue;
      require(spec?.automation && spec.owner !== "host", "Automation target unavailable");
      const points = content.points; if (!points.length) continue;
      require(events.length + Math.ceil(clip.duration / automationGrid) + 1 <= 200000, "Prepared automation event bound exceeded");
      const ticks = new Set(points.filter(point => point.tick > clip.offset && point.tick < clip.offset + clip.duration).map(point => point.tick - clip.offset));
      for (let tick = 0; tick < clip.duration; tick += automationGrid) ticks.add(tick);
      require(events.length + ticks.size + 1 <= 200000, "Prepared automation event bound exceeded");
      for (const tick of [...ticks].sort((a, b) => a - b)) {
        const value = fromNormalized(spec, curveValue(points, clip.offset + tick, [])[axis]);
        events.push({ frame: frameAt(clip.start + tick), instance, voice: -1, parameter: target.parameterId, value });
      }
      const base = (all[instance].module.state as { params: Record<string, number> }).params[target.parameterId];
      events.push({ frame: frameAt(clip.start + clip.duration), instance, voice: -1, parameter: target.parameterId, value: base });
    }
  }
  events.sort((a, b) => a.frame - b.frame);
  require(events.length <= 200000 && events.every(e => e.frame < frames), "Prepared event bound exceeded");
  return { frames, revision: p.revision, instances: all.map(({ module: m, mixer }) => ({ id: m.id, module: curveInstances.has(m.id) ? curveModuleId : m.moduleId, mixer: mixerIndices.get(mixer)!, ...(residentPaths.has(m.id) ? { samplePath: residentPaths.get(m.id)! } : {}) })), mixers: ordered.map(m => ({ output: m.outputId ? mixerIndices.get(m.outputId)! : -1, gain: m.gain, pan: m.pan, mute: m.mute, inserts: m.inserts.map(fx => instanceIndices.get(fx.id)!) })), events };
}
export function encodePlan(plan: PreparedPlan): string {
  const quote = (value: string) => JSON.stringify(value);
  const withSamples = plan.instances.some(instance => instance.samplePath !== undefined);
  return [`FRACTAL_PLAN ${withSamples ? 2 : 1} 48000 ${plan.frames} ${plan.instances.length} ${plan.mixers.length} ${plan.events.length}`,
    ...plan.instances.map(x => `${quote(x.id)} ${quote(x.module)} ${x.mixer}${withSamples ? ` ${quote(x.samplePath ?? "")}` : ""}`),
    ...plan.mixers.map(m => `${m.output} ${m.gain} ${m.pan} ${Number(m.mute)} ${m.inserts.length} ${m.inserts.join(" ")}`),
    ...plan.events.map(e => `${e.frame} ${e.instance} ${e.voice} ${quote(e.parameter)} ${e.value}`), ""].join("\n");
}
