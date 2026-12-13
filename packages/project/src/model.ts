import { union, array, bool, choice, duration, fail, id, jsonData, num, object, str, tick, type Infer } from "./schema.ts";

export const FORMAT_VERSION = 1;
export const PPQ = 960;
export const MAX_FX_CHANNEL = 63;
const moduleFields = {
  id, kind: choice("builtin", "clap", "vst3"), moduleId: id, version: str("^.+$"),
  stateVersion: num(1, 100000, true), state: jsonData,
  availability: choice("available", "missing", "incompatible"),
};
export const moduleSchema = object(moduleFields);
export const insertSchema = union(object({ ...moduleFields, bypassed: bool }), moduleSchema);
export const isInsertBypassed = (module: Infer<typeof insertSchema>) => "bypassed" in module && module.bypassed;
export const noteSchema = object({ id, sourceId: id, start: tick, duration, pitch: num(0, 127, true), velocity: num(0, 1) });
export const sourceSchema = object({ id, name: str(), mixerId: id, instrument: moduleSchema });
export const patternSchema = object({ id, name: str(), length: duration, notes: array(noteSchema) });
export const targetSchema = object({ instanceId: id, parameterId: id });
const pointFields = { tick, values: array(num(0, 1), 2) };
export const automationPointSchema = union(
  object({ ...pointFields, interpolation: choice("hold") }),
  object({ ...pointFields, tension: num(-1, 1) }),
  object(pointFields),
);
export type AutomationPoint = { tick: number; values: number[]; tension?: number; interpolation?: "hold" };
export const automationSchema = object({
  id, name: str(), length: duration, mode: choice("read", "touch"),
  targets: array(targetSchema, 2),
  points: array(automationPointSchema),
});
const mixerFields = {
  id, name: str(), kind: choice("channel", "group", "return", "master"),
  outputId: str(), gain: num(0, 4), pan: num(-1, 1), mute: bool, solo: bool,
  inserts: array(insertSchema, 64),
  sends: array(object({ id, targetId: id, gain: num(0, 4), position: choice("pre", "post") }), 64),
};
export const mixerSchema = union(
  object({ ...mixerFields, fxChannel: num(1, MAX_FX_CHANNEL, true) }),
  object(mixerFields),
);
export const mediaProvenance = str(undefined, 8192);
const mediaSchema = object({
  id, path: str(undefined, 1024), sha256: str("^[a-f0-9]{64}$", 64),
  availability: choice("available", "missing"), licence: str(), provenance: mediaProvenance,
});
const placementFields = {
  id, laneId: id, kind: choice("pattern", "audio", "automation"), contentId: id,
  start: tick, duration, offset: tick,
};
const audioPlacementFields = { mixerId: id, sourceBpm: num(1, 1000), sourceLength: duration };
export const audioFadeSchema = object({ offset: tick, duration: tick });
const fadeFields = { fades: object({ in: audioFadeSchema, out: audioFadeSchema }) };
export const audioStretchPercent = num(50, 200, true);
const stretchFields = { stretch: audioStretchPercent };
export const audioGainDb = num(-60, 18);
const gainFields = { gainDb: audioGainDb };
const audioPlacement = union(
  object({ ...audioPlacementFields, ...fadeFields, ...stretchFields, ...gainFields }),
  object({ ...audioPlacementFields, ...fadeFields, ...gainFields }),
  object({ ...audioPlacementFields, ...stretchFields, ...gainFields }),
  object({ ...audioPlacementFields, ...gainFields }),
  object({ ...audioPlacementFields, ...fadeFields, ...stretchFields }),
  object({ ...audioPlacementFields, ...fadeFields }),
  object({ ...audioPlacementFields, ...stretchFields }),
  object(audioPlacementFields),
);
type AudioPlacement = Infer<typeof audioPlacement>;
export function clipGainDb(audio: AudioPlacement): number {
  return "gainDb" in audio ? audio.gainDb : 0;
}
export function clipStretch(audio: AudioPlacement): number {
  return "stretch" in audio ? audio.stretch : 100;
}
export function clipSourceLength(audio: AudioPlacement): number {
  return Math.max(1, Math.round(audio.sourceLength * clipStretch(audio) / 100));
}
export const placementSchema = union(
  object({ ...placementFields, kind: choice("audio"), audio: audioPlacement, muted: bool }),
  object({ ...placementFields, kind: choice("audio"), audio: audioPlacement }),
  object(placementFields),
);
export const projectSchema = object({
  format: choice("fractal-project"), version: num(1, 1, true), id, name: str(),
  revision: num(0, Number.MAX_SAFE_INTEGER, true), ppq: num(PPQ, PPQ, true),
  tempo: array(object({ tick, bpm: num(1, 1000) }), 1024),
  meter: array(object({ tick, numerator: num(1, 32, true), denominator: num(1, 32, true) }), 1024),
  loop: object({ enabled: bool, start: tick, end: duration }), end: duration,
  sources: array(sourceSchema), patterns: array(patternSchema),
  lanes: array(object({ id, name: str() })), placements: array(placementSchema),
  mixers: array(mixerSchema, MAX_FX_CHANNEL + 1), automation: array(automationSchema), media: array(mediaSchema),
  sections: array(object({ id, name: str(), start: tick, duration })),
  connections: array(object({ id, source: targetSchema, target: targetSchema, depth: num(-1, 1) })),
});
export type Project = Infer<typeof projectSchema>;
export function mixerChannelNumbers(mixers: Project["mixers"]): Map<string, number> {
  const numbers = new Map<string, number>();
  const occupied = new Set<number>();
  for (const mixer of mixers) {
    const number = mixer.kind === "master" ? 0 : "fxChannel" in mixer ? mixer.fxChannel : undefined;
    if (number === undefined) continue;
    if (occupied.has(number)) fail("CONFLICT", `FX channel ${number} already exists`);
    occupied.add(number);
    numbers.set(mixer.id, number);
  }
  // Older archives imply numbers from their mixer order.
  let next = 1;
  for (const mixer of mixers) {
    if (numbers.has(mixer.id)) continue;
    while (occupied.has(next)) next++;
    numbers.set(mixer.id, next++);
  }
  return numbers;
}

export type Note = Infer<typeof noteSchema>;
export type Module = Infer<typeof moduleSchema>;
export function compatibleInstrumentSettings(target: Module, copied: Module): boolean {
  return target.kind === "builtin" && copied.kind === target.kind && target.availability === "available"
    && copied.availability === target.availability && copied.moduleId === target.moduleId
    && copied.version === target.version && copied.stateVersion === target.stateVersion;
}
export type Target = Infer<typeof targetSchema>;
export type EntityKind = "project" | "source" | "pattern" | "note" | "lane" | "placement" | "mixer" | "instance" | "automation" | "media" | "section" | "connection" | "send";
export type Entity = { kind: EntityKind; id: string };
export function entities(p: Project): Map<string, EntityKind> {
  const result = new Map<string, EntityKind>();
  function add(kind: EntityKind, key: string) {
    if (result.has(key)) fail("INVALID", `duplicate entity ID: ${key}`);
    result.set(key, kind);
  }
  add("project", p.id);
  for (const [key, kind] of [["sources", "source"], ["patterns", "pattern"], ["lanes", "lane"], ["placements", "placement"], ["mixers", "mixer"], ["automation", "automation"], ["media", "media"], ["sections", "section"], ["connections", "connection"]] as const) {
    for (const item of p[key]) add(kind, item.id);
  }
  for (const s of p.sources) add("instance", s.instrument.id);
  for (const m of p.mixers) { for (const fx of m.inserts) add("instance", fx.id); for (const send of m.sends) add("send", send.id); }
  for (const pattern of p.patterns) for (const n of pattern.notes) add("note", n.id);
  return result;
}
export function portablePath(path: string): boolean {
  return path.length > 0 && path.split("/").every(part => part.length > 0 && part !== "." && part !== ".." && !/[\\\x00-\x1f<>:"|?*]/.test(part) && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
function acyclic(graph: Map<string, string[]>, message: string) {
  const indegree = new Map<string, number>();
  for (const [from, targets] of graph) {
    if (!indegree.has(from)) indegree.set(from, 0);
    for (const target of targets) indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }
  const queue = [...indegree].filter(([, degree]) => degree === 0).map(([key]) => key);
  let count = 0;
  for (let i = 0; i < queue.length; i++) {
    count++;
    for (const target of graph.get(queue[i]) ?? []) { const next = indegree.get(target)! - 1; indegree.set(target, next); if (!next) queue.push(target); }
  }
  if (count !== indegree.size) fail("CYCLE", message);
}
export function validateProject(value: unknown): Project {
  if (value && typeof value === "object" && "version" in value && value.version !== FORMAT_VERSION) fail("VERSION", "unsupported project format version");
  const p = projectSchema.parse(value);
  const all = entities(p);
  const ref = (key: string, kind: EntityKind) => { if (all.get(key) !== kind) fail("MISSING", `${kind} not found: ${key}`); };
  const mixes = new Map(p.mixers.map(m => [m.id, m]));
  if (p.mixers.filter(m => m.kind === "master").length !== 1) fail("INVALID", "exactly one master required");
  mixerChannelNumbers(p.mixers);
  for (const m of p.mixers) {
    if (m.kind === "master" && "fxChannel" in m) fail("INVALID", "Master is FX channel 0");
    if (m.kind === "master") { if (m.outputId !== "" || m.sends.length) fail("INVALID", "master cannot route onward"); }
    else ref(m.outputId, "mixer");
    for (const send of m.sends) { ref(send.targetId, "mixer"); if (mixes.get(send.targetId)?.kind !== "return") fail("INVALID", "sends require return target"); }
  }
  acyclic(new Map(p.mixers.map(m => [m.id, [m.outputId, ...m.sends.map(s => s.targetId)].filter(Boolean)])), "mixer routing cycle");
  for (const s of p.sources) ref(s.mixerId, "mixer");
  for (const pattern of p.patterns) for (const note of pattern.notes) { ref(note.sourceId, "source"); if (note.start + note.duration > pattern.length) fail("INVALID", "note exceeds pattern"); }
  for (const clip of p.placements) {
    ref(clip.laneId, "lane");
    ref(clip.contentId, clip.kind === "pattern" ? "pattern" : clip.kind === "audio" ? "media" : "automation");
    if (clip.start + clip.duration > p.end) fail("INVALID", "placement exceeds song end");
    if ("audio" in clip) {
      ref(clip.audio.mixerId, "mixer");
      const sourceLength = clipSourceLength(clip.audio);
      if (clip.offset + clip.duration > sourceLength) fail("INVALID", "Audio clip exceeds its source");
      if ("fades" in clip.audio && Object.values(clip.audio.fades).some(fade => fade.offset + fade.duration > sourceLength)) {
        fail("INVALID", "Audio fade exceeds its source");
      }
    }
    if (clip.kind !== "audio") {
      const content = (clip.kind === "pattern" ? p.patterns : p.automation).find(x => x.id === clip.contentId)!;
      if (clip.offset + clip.duration > content.length) fail("INVALID", "placement exceeds content; repeats use linked placements");
    }
  }
  for (const a of p.automation) {
    if (!a.targets.length || new Set(a.targets.map(t => `${t.instanceId}/${t.parameterId}`)).size !== a.targets.length) fail("INVALID", "automation needs distinct targets");
    for (const t of a.targets) ref(t.instanceId, "instance");
    let last = -1;
    for (const point of a.points) { if (point.tick <= last || point.tick > a.length || point.values.length !== a.targets.length) fail("INVALID", "invalid automation points"); last = point.tick; }
  }
  // Until the engine has a reviewed overlap policy, reject competing curves.
  const automationById = new Map(p.automation.map(a => [a.id, a]));
  const spans = new Map<string, { start: number; end: number }[]>();
  for (const clip of p.placements.filter(c => c.kind === "automation")) for (const t of automationById.get(clip.contentId)!.targets) {
    const key = `${t.instanceId}/${t.parameterId}`;
    const list = spans.get(key) ?? []; list.push({ start: clip.start, end: clip.start + clip.duration }); spans.set(key, list);
  }
  for (const list of spans.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) if (list[i].start < list[i - 1].end) fail("CONFLICT", "overlapping automation needs an explicit policy");
  }
  for (const map of [p.tempo, p.meter]) {
    if (!map.length || map[0].tick !== 0 || map.some((v, i) => i > 0 && v.tick <= map[i - 1].tick)) fail("INVALID", "time maps must start at zero and increase");
  }
  if (p.meter.some(m => ![1, 2, 4, 8, 16, 32].includes(m.denominator))) fail("INVALID", "meter denominator must be a power of two");
  if (p.loop.start >= p.loop.end || p.loop.end > p.end) fail("INVALID", "invalid loop");
  if (p.sections.some(s => s.start + s.duration > p.end)) fail("INVALID", "section exceeds song end");
  const paths = new Set<string>();
  for (const m of p.media) {
    if (!portablePath(m.path) || paths.has(m.path.toLowerCase())) fail("INVALID", "invalid or case-colliding media path");
    paths.add(m.path.toLowerCase());
  }
  const graph = new Map<string, string[]>();
  for (const c of p.connections) {
    ref(c.source.instanceId, "instance"); ref(c.target.instanceId, "instance");
    if (c.source.instanceId === c.target.instanceId) fail("CYCLE", "self-target connection");
    graph.set(c.source.instanceId, [...(graph.get(c.source.instanceId) ?? []), c.target.instanceId]);
  }
  acyclic(graph, "parameter connection cycle");
  return p;
}
export function createProject(projectId: string, name = "Untitled"): Project {
  return validateProject({ format: "fractal-project", version: FORMAT_VERSION, id: projectId, name, revision: 0, ppq: PPQ,
    tempo: [{ tick: 0, bpm: 145 }], meter: [{ tick: 0, numerator: 4, denominator: 4 }],
    loop: { enabled: true, start: 0, end: PPQ * 16 }, end: PPQ * 16,
    sources: [], patterns: [], lanes: [], placements: [], automation: [], media: [], sections: [], connections: [],
    mixers: [{ id: "master", name: "Master", kind: "master", outputId: "", gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] }],
  });
}
