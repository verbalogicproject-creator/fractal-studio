// Control-plane compilation only. Reuses Studio's pinned pure scheduler; native
// processing never calls JavaScript. Unsupported features fail before playback.
import { clipGainDb, clipStretch, isInsertBypassed, validateProject, PPQ, type Project } from "../project/src/model.ts";
import { instancePin, validateBase, fromNormalized, type Catalogue, type ModuleDefinition } from "../../../module-sdk/src/index.ts";
import { curveControls, curveModuleId, curveUsesControl } from "../../../instruments-plugins/kick/curve-state.ts";
import { automationGrid, curveValue, frameAtTick } from "./automation.ts";
import { planMixer, type MixerRoute } from "./mix-routing.ts";
import { eventsInWindow, type Timeline } from "./music/schedule.ts";

export interface PreparedPlan {
  frames: number;
  latency?: number;
  instances: { id: string; module: string; mixer: number; samplePath?: string }[];
  mixers: { output: number; gain: number; pan: number; mute: boolean; inserts: number[]; route?: MixerRoute }[];
  events: { frame: number; instance: number; voice: number; parameter: string; value: number }[];
  audio?: { path: string; mixer: number; start: number; end: number; offset: number; fades?: [number, number, number, number]; streaming?: true; gain?: number }[];
  revision: number;
}
export function playlistWavKey(hash: string, percent: number): string {
  return percent === 100 ? hash : `${hash}@${percent}`;
}
const audioEffects = new Set(["studio.synth.proeq", "studio.synth.delay", "studio.synth.profilter", "studio.synth.space3d", "studio.synth.promb"]);
const effectLatency = (module: string) => module === "studio.synth.profilter" ? 7 : 0;
const supported = new Set(["studio.synth.kick", "studio.synth.psybass", "studio.synth.proeq", "studio.synth.samplesynth", "studio.synth.fm"]);
function require(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function compileProject(value: Project, catalogue: Catalogue, tailSeconds = 1, samplePaths: ReadonlyMap<string, string> = new Map(), streamed = new Set<string>()): PreparedPlan {
  const p = validateProject(value);
  require(Number.isFinite(tailSeconds) && tailSeconds >= 0 && tailSeconds <= 10, "Tail outside prototype bound");
  require(!p.connections.length, "Parameter cable delivery is not implemented yet");
  require(p.sources.length + p.mixers.reduce((n, m) => n + m.inserts.length, 0) <= 64, "Graph exceeds prototype bounds");
  const frameAt = (tick: number) => frameAtTick(p.tempo, tick);
  const bypassed = new Set(p.mixers.flatMap(mixer => mixer.inserts.filter(isInsertBypassed).map(insert => insert.id)));
  const graph = { ...p, mixers: p.mixers.map(mixer => ({ ...mixer, inserts: mixer.inserts.filter(insert => !bypassed.has(insert.id)) })) };
  const { ordered, indices: mixerIndices, routes, arrivals, sourceEnabled, latency } = planMixer(graph, effectLatency);
  const endFrame = frameAt(p.end), frames = endFrame + latency + Math.max(1, Math.round(tailSeconds * 48000));
  require(frames <= 48000 * 60 * 30, "Song exceeds prototype duration bound");
  const audio: NonNullable<PreparedPlan["audio"]> = [];
  for (const clip of p.placements) if (clip.kind === "audio" && !("muted" in clip && clip.muted)) {
    const master = ordered.at(-1)!;
    const mixer = "audio" in clip ? mixerIndices.get(clip.audio.mixerId)! : mixerIndices.get(master.id)!;
    if (!sourceEnabled(ordered[mixer])) continue;
    const media = p.media.find(item => item.id === clip.contentId)!;
    const percent = "audio" in clip ? clipStretch(clip.audio) : 100;
    const key = playlistWavKey(media.sha256, percent);
    const path = samplePaths.get(key);
    require(path, `WAV missing for clip ${clip.id}`);
    const start = frameAt(clip.start), end = frameAt(clip.start + clip.duration);
    const sourceBpm = "audio" in clip ? clip.audio.sourceBpm : p.tempo[0].bpm;
    const sourceFrame = (tick: number) => Math.round(tick * 60 * 48000 / (PPQ * sourceBpm));
    const fades = "audio" in clip && "fades" in clip.audio ? clip.audio.fades : undefined;
    const gainDb = "audio" in clip ? clipGainDb(clip.audio) : 0;
    if (end > start) audio.push({ path, mixer, start, end, offset: sourceFrame(clip.offset),
      ...(gainDb !== 0 ? { gain: 10 ** (gainDb / 20) } : {}),
      ...(streamed.has(key) ? { streaming: true as const } : {}),
      ...(fades ? { fades: [sourceFrame(fades.in.offset), sourceFrame(fades.in.offset + fades.in.duration),
        sourceFrame(fades.out.offset), sourceFrame(fades.out.offset + fades.out.duration)] } : {}) });
  }
  require(audio.length <= 4096, "Native audio placement bound exceeded");
  require(ordered.flatMap(mixer => mixer.inserts).filter(effect => effect.moduleId === "studio.synth.space3d").length <= 8,
    "Space 3D exceeds the 45 MiB graph resource budget");
  const all = [...p.sources.map(s => ({ module: s.instrument, mixer: s.mixerId })), ...ordered.flatMap(m => m.inserts.map(module => ({ module, mixer: m.id })))];
  const instanceIndices = new Map(all.map((item, i) => [item.module.id, i]));
  const definitions = new Map<string, ModuleDefinition>();
  const events: PreparedPlan["events"] = [];
  const curveInstances = new Set<string>();
  const residentPaths = new Map<string, string>();
  const inputOffsets = new Map<number, number>();
  for (const [index, mixer] of ordered.entries()) {
    let position = arrivals[index];
    for (const fx of mixer.inserts) {
      inputOffsets.set(instanceIndices.get(fx.id)!, position);
      position += effectLatency(fx.moduleId);
    }
  }
  all.forEach(({ module: m }, instance) => {
    require(m.kind === "builtin" && (supported.has(m.moduleId) || audioEffects.has(m.moduleId)), `Unsupported module: ${m.moduleId}`);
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
      for (const [parameter, value] of Object.entries(base)) if (!(inputOffsets.has(instance) && parameter === "bpm")) events.push({ frame: 0, instance, voice: -1, parameter, value });
    }
    if (result.definition.parameters.some(param => param.id === "bpm")) for (const tempo of p.tempo) if (tempo.tick < p.end) {
      const spec = result.definition.parameters.find(param => param.id === "bpm")!;
      require(tempo.bpm >= spec.min && tempo.bpm <= spec.max, "Tempo outside module capability");
      events.push({ frame: frameAt(tempo.tick) + (inputOffsets.get(instance) ?? 0), instance, voice: -1, parameter: "bpm", value: tempo.bpm });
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
  const allocation = new Map(p.sources.map(s => {
    const voices = s.instrument.moduleId === "studio.synth.fm" ? 8 : 16;
    return [s.id, { held: new Map<string, number>(), last: Array(voices).fill(-1) as number[], count: 0, retrig: Array(voices).fill(0) as number[], released: Array(voices).fill(-1) as number[] }];
  }));
  // Envelope inputs follow the same note edges as audio fed to the filter.
  const noteFilters = new Map(p.sources.map(source => {
    const index = mixerIndices.get(source.mixerId)!;
    const targets: { instance: number; arrival: number }[] = [];
    const reachable = new Set([index]);
    for (let i = index; i < ordered.length; i++) {
      if (!reachable.has(i) || ordered[i].mute) continue;
      let input = arrivals[i];
      for (const module of ordered[i].inserts) {
        if (module.moduleId === "studio.synth.profilter") targets.push({ instance: instanceIndices.get(module.id)!, arrival: input });
        input += effectLatency(module.moduleId);
      }
      const route = routes[i];
      if (route.dry && route.output >= 0) reachable.add(route.output);
      for (const send of route.sends) reachable.add(send.output);
    }
    return [source.id, targets] as const;
  }));
  const heldByFilter = new Map<number, { notes: Set<string>; counter: number }>();
  for (const e of eventsInWindow(timeline, 0, p.end / PPQ + 1 / PPQ)) {
    const source = p.sources.find(s => s.id === e.trackId)!, instance = instanceIndices.get(source.instrument.id)!;
    const state = allocation.get(source.id)!, frame = frameAt(Math.round(e.offset * PPQ));
    if (!sourceEnabled(ordered[mixerIndices.get(source.mixerId)!])) continue;
    for (const target of noteFilters.get(source.id) ?? []) {
      const state = heldByFilter.get(target.instance) ?? { notes: new Set<string>(), counter: 0 };
      const noteKey = `${source.id}:${e.noteId}`;
      heldByFilter.set(target.instance, state);
      const write = (parameter: string, value: number) => events.push({ frame: frame + target.arrival, instance: target.instance, voice: -1, parameter, value });
      if (e.kind === "off") {
        if (state.notes.delete(noteKey) && !state.notes.size) write("note_gate", 0);
      } else {
        state.notes.add(noteKey);
        state.counter = state.counter % 16383 + 1;
        write("note_gate", 1); write("note_trigger", state.counter);
      }
    }
    if (e.kind === "off") {
      const voice = state.held.get(e.noteId); if (voice === undefined) continue;
      events.push({ frame, instance, voice, parameter: "gate", value: 0 });
      state.released[voice] = frame; state.held.delete(e.noteId);
    } else {
      const available = state.last.map((last, voice) => ({ last, voice })).filter(v => ![...state.held.values()].includes(v.voice)).sort((a, b) => a.last - b.last || a.voice - b.voice);
      let voice: number;
      if (available.length > 0) {
        voice = available[0].voice;
      } else if (source.instrument.moduleId === "studio.synth.fm") {
        // FM Synth Pro preserves its 8-voice lifecycle by stealing the oldest held voice.
        const oldest = [...state.held.entries()].sort((a, b) => state.last[a[1]] - state.last[b[1]] || a[1] - b[1])[0]!;
        state.held.delete(oldest[0]);
        voice = oldest[1];
        events.push({ frame, instance, voice, parameter: "gate", value: 0 });
        state.released[voice] = frame;
      } else {
        require(false, "More than16simultaneous voices: voice stealing not yet qualified");
      }
      state.last[voice] = state.count++; state.held.set(e.noteId, voice);
      const definition = definitions.get(source.instrument.id)!;
      const param = (parameter: string, value: number) => { const spec = definition.parameters.find(p => p.id === parameter); require(spec && value >= spec.min && value <= spec.max, `Note outside module ${parameter} range`); events.push({ frame, instance, voice, parameter, value }); };
      // Kick owns its own tune; its inert freq port must not reject musical notes.
      if (source.instrument.moduleId !== "studio.synth.kick") param("freq", 440 * Math.pow(2, (e.pitch - 69) / 12));
      param("gain", e.velocity);
      if (definition.parameters.some(p => p.id === "retrig")) param("retrig", ++state.retrig[voice]);
      if (source.instrument.moduleId === "studio.synth.fm" && state.released[voice] === frame) {
        // At a steal or same-frame reuse, give the DSP a real low sample before retriggering.
        if (frame + 1 < frames) events.push({ frame: frame + 1, instance, voice, parameter: "gate", value: 1 });
      } else param("gate", 1);
    }
  }
  const automation = p.placements.filter(c => c.kind === "automation").sort((a, b) => a.start - b.start);
  for (const clip of automation) {
    const content = p.automation.find(a => a.id === clip.contentId)!;
    // Read and Touch render the same stored normalized curves.
    for (let axis = 0; axis < content.targets.length; axis++) {
      const target = content.targets[axis];
      if (bypassed.has(target.instanceId)) continue;
      const instance = instanceIndices.get(target.instanceId)!;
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
        events.push({ frame: frameAt(clip.start + tick) + (inputOffsets.get(instance) ?? 0), instance, voice: -1, parameter: target.parameterId, value });
      }
      const base = (all[instance].module.state as { params: Record<string, number> }).params[target.parameterId];
      events.push({ frame: frameAt(clip.start + clip.duration) + (inputOffsets.get(instance) ?? 0), instance, voice: -1, parameter: target.parameterId, value: base });
    }
  }
  events.sort((a, b) => a.frame - b.frame);
  require(events.length <= 200000 && events.every(e => e.frame < frames), "Prepared event bound exceeded");
  return { frames, latency, ...(audio.length ? { audio } : {}), revision: p.revision, instances: all.map(({ module: m, mixer }) => ({ id: m.id, module: curveInstances.has(m.id) ? curveModuleId : m.moduleId, mixer: mixerIndices.get(mixer)!, ...(residentPaths.has(m.id) ? { samplePath: residentPaths.get(m.id)! } : {}) })), mixers: ordered.map(m => ({ output: m.outputId ? mixerIndices.get(m.outputId)! : -1, gain: m.gain, pan: m.pan, mute: m.mute, inserts: m.inserts.map(fx => instanceIndices.get(fx.id)!), route: routes[mixerIndices.get(m.id)!] })), events };
}
export function encodePlan(plan: PreparedPlan): string {
  const quote = (value: string) => JSON.stringify(value);
  const withSamples = plan.instances.some(instance => instance.samplePath !== undefined);
  const withAudio = Boolean(plan.audio?.length);
  const withGain = Boolean(plan.audio?.some(clip => clip.gain !== undefined));
  const withStreaming = withGain || Boolean(plan.audio?.some(clip => clip.streaming));
  const withFades = Boolean(plan.audio?.some(clip => clip.fades)) || withStreaming;
  const withRouting = withAudio || plan.mixers.some(m => m.route && (!m.route.dry || m.route.sends.length || m.route.inputDelay || m.route.outputDelay));
  const version = withGain ? 7 : withStreaming ? 6 : withFades ? 5 : withAudio ? 4 : withRouting ? 3 : withSamples ? 2 : 1;
  return [`FRACTAL_PLAN ${version} 48000 ${plan.frames} ${plan.instances.length} ${plan.mixers.length} ${plan.events.length}${withAudio ? ` ${plan.audio!.length}` : ""}`,
    ...plan.instances.map(x => `${quote(x.id)} ${quote(x.module)} ${x.mixer}${version >= 2 ? ` ${quote(x.samplePath ?? "")}` : ""}`),
    ...plan.mixers.map(m => {
      const base = [m.output, m.gain, m.pan, Number(m.mute), m.inserts.length, ...m.inserts];
      if (!withRouting) return base.join(" ");
      const route = m.route ?? { dry: true, outputDelay: 0, inputDelay: 0, sends: [] };
      return [...base, Number(route.dry), route.outputDelay, route.inputDelay, route.sends.length,
        ...route.sends.flatMap(send => [send.output, send.gain, Number(send.pre), send.delay])].join(" ");
    }),
    ...plan.events.map(e => `${e.frame} ${e.instance} ${e.voice} ${quote(e.parameter)} ${e.value}`),
    ...(plan.audio ?? []).map(clip => `${quote(clip.path)} ${clip.mixer} ${clip.start} ${clip.end} ${clip.offset}${withFades ? ` ${(clip.fades ?? [0, 0, 0, 0]).join(" ")}` : ""}${withStreaming ? ` ${Number(Boolean(clip.streaming))}` : ""}${withGain ? ` ${clip.gain ?? 1}` : ""}`), ""].join("\n");
}
