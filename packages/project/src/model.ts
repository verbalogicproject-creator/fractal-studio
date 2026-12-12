import { array, bool, choice, duration, fail, id, jsonData, num, object, str, tick, type Infer } from "./schema.ts";

export const FORMAT_VERSION = 1;
export const PPQ = 960;
export const moduleSchema = object({
  id, kind: choice("builtin", "clap", "vst3"), moduleId: id, version: str("^.+$"),
  stateVersion: num(1, 100000, true), state: jsonData,
  availability: choice("available", "missing", "incompatible"),
});
export const noteSchema = object({ id, sourceId: id, start: tick, duration, pitch: num(0, 127, true), velocity: num(0, 1) });
export const sourceSchema = object({ id, name: str(), mixerId: id, instrument: moduleSchema });
export const patternSchema = object({ id, name: str(), length: duration, notes: array(noteSchema) });
export const targetSchema = object({ instanceId: id, parameterId: id });
export const automationSchema = object({
  id, name: str(), length: duration, mode: choice("read", "touch"),
  targets: array(targetSchema, 2),
  points: array(object({ tick, values: array(num(0, 1), 2) })),
});
const mixerSchema = object({
  id, name: str(), kind: choice("channel", "group", "return", "master"),
  outputId: str(), gain: num(0, 4), pan: num(-1, 1), mute: bool, solo: bool,
  inserts: array(moduleSchema, 64),
  sends: array(object({ id, targetId: id, gain: num(0, 4), position: choice("pre", "post") }), 64),
});
const mediaSchema = object({
  id, path: str(undefined, 1024), sha256: str("^[a-f0-9]{64}$", 64),
  availability: choice("available", "missing"), licence: str(), provenance: str(undefined, 2048),
});
export const placementSchema = object({
  id, laneId: id, kind: choice("pattern", "audio", "automation"), contentId: id,
  start: tick, duration, offset: tick,
});
export const projectSchema = object({
  format: choice("fractal-project"), version: num(1, 1, true), id, name: str(),
  revision: num(0, Number.MAX_SAFE_INTEGER, true), ppq: num(PPQ, PPQ, true),
  tempo: array(object({ tick, bpm: num(1, 1000) }), 1024),
  meter: array(object({ tick, numerator: num(1, 32, true), denominator: num(1, 32, true) }), 1024),
  loop: object({ enabled: bool, start: tick, end: duration }), end: duration,
  sources: array(sourceSchema), patterns: array(patternSchema),
  lanes: array(object({ id, name: str() })), placements: array(placementSchema),
  mixers: array(mixerSchema), automation: array(automationSchema), media: array(mediaSchema),
  sections: array(object({ id, name: str(), start: tick, duration })),
  connections: array(object({ id, source: targetSchema, target: targetSchema, depth: num(-1, 1) })),
});
export type Project = Infer<typeof projectSchema>;
export type Note = Infer<typeof noteSchema>;
export type Module = Infer<typeof moduleSchema>;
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
export function validateProject(value: unknown): Project {
  const p = projectSchema.parse(value);
  const all = entities(p);
  const ref = (key: string, kind: EntityKind) => { if (all.get(key) !== kind) fail("MISSING", `${kind} not found: ${key}`); };
  const mixes = new Map(p.mixers.map(m => [m.id, m]));
  if (p.mixers.filter(m => m.kind === "master").length !== 1) fail("INVALID", "exactly one master required");
  for (const m of p.mixers) {
    if (m.kind === "master") { if (m.outputId !== "" || m.sends.length) fail("INVALID", "master cannot route onward"); }
    else ref(m.outputId, "mixer");
    for (const send of m.sends) { ref(send.targetId, "mixer"); if (mixes.get(send.targetId)?.kind !== "return") fail("INVALID", "sends require return target"); }
  }
  const visited = new Set<string>(), visiting = new Set<string>();
  function visit(key: string) {
    if (visiting.has(key)) fail("CYCLE", "mixer routing cycle");
    if (visited.has(key)) return;
    visiting.add(key);
    const m = mixes.get(key)!;
    for (const next of [m.outputId, ...m.sends.map(s => s.targetId)].filter(Boolean)) visit(next);
    visiting.delete(key); visited.add(key);
  }
  for (const m of p.mixers) visit(m.id);
  for (const s of p.sources) ref(s.mixerId, "mixer");
  for (const pattern of p.patterns) for (const note of pattern.notes) { ref(note.sourceId, "source"); if (note.start + note.duration > pattern.length) fail("INVALID", "note exceeds pattern"); }
  for (const clip of p.placements) {
    ref(clip.laneId, "lane");
    ref(clip.contentId, clip.kind === "pattern" ? "pattern" : clip.kind === "audio" ? "media" : "automation");
    if (clip.start + clip.duration > p.end) fail("INVALID", "placement exceeds song end");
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
  for (let i = 0; i < p.placements.length; i++) for (let j = i + 1; j < p.placements.length; j++) {
    const a = p.placements[i], b = p.placements[j];
    if (a.kind !== "automation" || b.kind !== "automation" || a.start >= b.start + b.duration || b.start >= a.start + a.duration) continue;
    const targets = p.automation.find(x => x.id === a.contentId)!.targets;
    if (p.automation.find(x => x.id === b.contentId)!.targets.some(t => targets.some(u => t.instanceId === u.instanceId && t.parameterId === u.parameterId))) fail("CONFLICT", "overlapping automation needs an explicit policy");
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
  const done = new Set<string>(), active = new Set<string>();
  function wire(key: string) { if (active.has(key)) fail("CYCLE", "parameter connection cycle"); if (done.has(key)) return; active.add(key); for (const next of graph.get(key) ?? []) wire(next); active.delete(key); done.add(key); }
  for (const key of graph.keys()) wire(key);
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
