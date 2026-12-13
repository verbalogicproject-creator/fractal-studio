import { array, bool, choice, fail, id, jsonData, num, object, str, tick, duration, union, type Schema, type Infer } from "./schema.ts";
import { compatibleInstrumentSettings, audioFadeSchema, audioGainDb, audioStretchPercent, clipSourceLength, clipStretch, automationPointSchema, automationSchema, moduleSchema, insertSchema, mixerChannelNumbers, MAX_FX_CHANNEL, noteSchema, patternSchema, placementSchema, sourceSchema, targetSchema, mediaProvenance, type EntityKind, type Project } from "./model.ts";

function find<T extends { id: string }>(items: T[], key: string): T {
  return items.find(x => x.id === key) ?? fail("MISSING", `entity not found: ${key}`);
}
function add<T extends { id: string }>(items: T[], item: T) { if (items.some(x => x.id === item.id)) fail("CONFLICT", `ID exists: ${item.id}`); items.push(item); }
export interface Definition<T> {
  description: string;
  schema: Schema<T>;
  target: EntityKind;
  targetField: string | null;
  apply(project: Project, args: T): void;
}
function define<T>(description: string, schema: Schema<T>, target: EntityKind, targetField: string | null, apply: Definition<T>["apply"]): Definition<T> {
  return { description, schema, target, targetField, apply };
}
const mixerFields = {
  id, name: str(), kind: choice("channel", "group", "return"), outputId: id,
  gain: num(0, 4), pan: num(-1, 1), mute: bool, solo: bool,
  inserts: array(insertSchema, 64),
  sends: array(object({ id, targetId: id, gain: num(0, 4), position: choice("pre", "post") }), 64),
};
const mixer = union(
  object({ ...mixerFields, fxChannel: num(1, MAX_FX_CHANNEL, true) }),
  object(mixerFields),
);
const noteEdit = { noteId: id, start: tick, duration, pitch: num(0, 127, true), velocity: num(0, 1) };
const duplicateSound = {
  sourceId: id, newSourceId: id, newMixerId: id, instrumentId: id,
  insertIds: array(id, 64), sendIds: array(id, 64), connectionIds: array(id),
};
const numberedRoute = { fxChannel: num(0, MAX_FX_CHANNEL, true), newMixerId: id };
function numberedMixer(project: Project, number: number, newMixerId: string): string {
  const numbers = mixerChannelNumbers(project.mixers);
  const existing = project.mixers.find(strip => numbers.get(strip.id) === number);
  if (existing) return existing.id;
  const master = project.mixers.find(strip => strip.kind === "master")!;
  add(project.mixers, { id: newMixerId, name: `Insert ${number}`, kind: "channel", fxChannel: number, outputId: master.id,
    gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] });
  return newMixerId;
}
export const commands = {
  "project.rename": define("Rename project", object({ name: str() }), "project", null, (p, a) => { p.name = a.name; }),
  "source.add": define("Add source with explicit mixer assignment", sourceSchema, "project", null, (p, a) => add(p.sources, a)),
  "source.route": define("Route source to an existing mixer", object({ sourceId: id, mixerId: id }), "source", "sourceId", (p, a) => { find(p.sources, a.sourceId).mixerId = a.mixerId; }),
  "source.fx": define("Route an instrument by FX number, creating the strip if unused", object({ sourceId: id, ...numberedRoute }), "source", "sourceId", (p, a) => {
    find(p.sources, a.sourceId).mixerId = numberedMixer(p, a.fxChannel, a.newMixerId);
  }),
  "source.settings.apply": define("Paste captured settings into a compatible built-in instrument", object({ sourceId: id, settings: moduleSchema }), "source", "sourceId", (p, a) => {
    const target = find(p.sources, a.sourceId).instrument;
    if (!compatibleInstrumentSettings(target, a.settings)) fail("UNAVAILABLE", "Instrument settings require the same module and version");
    target.state = a.settings.state;
  }),
  "source.duplicate_sound": define("Duplicate the sound and channel inserts, retaining shared buses and returns; omit notes",
    union(object({ ...duplicateSound, name: str("^.+$") }), object(duplicateSound)), "source", "sourceId", (p, a) => {
    const source = find(p.sources, a.sourceId);
    const original = find(p.mixers, source.mixerId);
    if (p.mixers.length > MAX_FX_CHANNEL) fail("LIMIT", "No free FX strip");
    const name = "name" in a ? a.name : source.name;
    const channel = original.kind === "channel" ? original : {
      name, kind: "channel" as const, outputId: original.id, gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [],
    };
    if (a.insertIds.length !== channel.inserts.length || a.sendIds.length !== channel.sends.length) fail("INVALID", "provide one ID per cloned insert/send");
    const mapping = new Map([[source.instrument.id, a.instrumentId], ...channel.inserts.map((fx, i) => [fx.id, a.insertIds[i]] as [string, string])]);
    // Copy incoming/internal cables needed by this sound. Do not create new
    // outgoing modulation of unrelated instances. Shared returns stay shared.
    const connections = p.connections.filter(c => mapping.has(c.target.instanceId));
    if (connections.length !== a.connectionIds.length) fail("INVALID", "provide one ID per cloned parameter cable");
    add(p.sources, { ...source, name, id: a.newSourceId, mixerId: a.newMixerId, instrument: { ...source.instrument, id: a.instrumentId } });
    const { fxChannel: _previousNumber, ...channelState } = channel as typeof channel & { fxChannel?: number };
    add(p.mixers, { ...channelState, name: "name" in a ? a.name : channelState.name, id: a.newMixerId, inserts: channel.inserts.map((fx, i) => ({ ...fx, id: a.insertIds[i] })), sends: channel.sends.map((s, i) => ({ ...s, id: a.sendIds[i] })) });
    for (const [i, c] of connections.entries()) add(p.connections, { ...c, id: a.connectionIds[i], source: { ...c.source, instanceId: mapping.get(c.source.instanceId) ?? c.source.instanceId }, target: { ...c.target, instanceId: mapping.get(c.target.instanceId) ?? c.target.instanceId } });
  }),
  "mixer.add": define("Add explicit mixer channel/group/return", mixer, "project", null, (p, a) => {
    if ("fxChannel" in a && [...mixerChannelNumbers(p.mixers).values()].includes(a.fxChannel)) {
      fail("CONFLICT", `FX channel ${a.fxChannel} already exists`);
    }
    add(p.mixers, a);
  }),
  "mixer.rename": define("Rename a mixer strip", object({ mixerId: id, name: str("\\S") }), "mixer", "mixerId", (p, a) => {
    find(p.mixers, a.mixerId).name = a.name.trim();
  }),
  "mixer.route": define("Change mixer output", object({ mixerId: id, outputId: id }), "mixer", "mixerId", (p, a) => { find(p.mixers, a.mixerId).outputId = a.outputId; }),
  "mixer.level": define("Change gain/pan/mute/solo", object({ mixerId: id, gain: num(0, 4), pan: num(-1, 1), mute: bool, solo: bool }), "mixer", "mixerId", (p, a) => { const { mixerId, ...values } = a; Object.assign(find(p.mixers, mixerId), values); }),
  "mixer.sends": define("Replace ordered sends with explicit pre/post placement", object({ mixerId: id, sends: array(object({ id, targetId: id, gain: num(0, 4), position: choice("pre", "post") }), 64) }), "mixer", "mixerId", (p, a) => { find(p.mixers, a.mixerId).sends = a.sends; }),
  "insert.add": define("Add an independent insert instance", object({ mixerId: id, index: num(0, 64, true), instance: moduleSchema }), "mixer", "mixerId", (p, a) => {
    const inserts = find(p.mixers, a.mixerId).inserts;
    if (a.index > inserts.length) fail("INVALID", "insert index outside chain");
    inserts.splice(a.index, 0, a.instance);
  }),
  "insert.bypass": define("Set the host bypass of an insert without changing its settings or automation",
    object({ mixerId: id, instanceId: id, bypassed: bool }), "instance", "instanceId", (p, a) => {
    const mixer = find(p.mixers, a.mixerId);
    const insert = find(mixer.inserts, a.instanceId);
    const { bypassed: _previous, ...module } = insert as typeof insert & { bypassed?: boolean };
    mixer.inserts[mixer.inserts.indexOf(insert)] = a.bypassed ? { ...module, bypassed: true } : module;
  }),
  "insert.settings.apply": define("Paste captured settings into a compatible built-in insert",
    object({ mixerId: id, instanceId: id, settings: moduleSchema }), "instance", "instanceId", (p, a) => {
    const target = find(find(p.mixers, a.mixerId).inserts, a.instanceId);
    if (!compatibleInstrumentSettings(target, a.settings)) fail("UNAVAILABLE", "Insert settings require the same module and version");
    target.state = a.settings.state;
  }),
  "insert.remove": define("Remove an insert and its parameter routes and automation axes",
    object({ mixerId: id, instanceId: id }), "instance", "instanceId", (p, a) => {
    const mixer = find(p.mixers, a.mixerId);
    find(mixer.inserts, a.instanceId);
    mixer.inserts = mixer.inserts.filter(insert => insert.id !== a.instanceId);
    p.connections = p.connections.filter(c => c.target.instanceId !== a.instanceId && c.source.instanceId !== a.instanceId);
    const removedAutomation = new Set<string>();
    for (const clip of p.automation) {
      const axes = clip.targets.flatMap((target, index) => target.instanceId === a.instanceId ? [] : [index]);
      if (axes.length === clip.targets.length) continue;
      if (!axes.length) { removedAutomation.add(clip.id); continue; }
      clip.targets = axes.map(axis => clip.targets[axis]);
      clip.points = clip.points.map(point => ({ ...point, values: axes.map(axis => point.values[axis]) }));
    }
    p.automation = p.automation.filter(clip => !removedAutomation.has(clip.id));
    p.placements = p.placements.filter(clip => clip.kind !== "automation" || !removedAutomation.has(clip.contentId));
  }),
  "insert.reorder": define("Reorder existing insert identities without cloning histories", object({ mixerId: id, instanceIds: array(id, 64) }), "mixer", "mixerId", (p, a) => {
    const m = find(p.mixers, a.mixerId);
    if (a.instanceIds.length !== m.inserts.length || new Set(a.instanceIds).size !== m.inserts.length) fail("INVALID", "order must be an exact permutation");
    m.inserts = a.instanceIds.map(key => find(m.inserts, key));
  }),
  "instance.state": define("Replace inert, versioned instance state", object({ instanceId: id, stateVersion: num(1, 100000, true), state: jsonData }), "instance", "instanceId", (p, a) => {
    const instance = find([...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)], a.instanceId);
    if (instance.state && typeof instance.state === "object" && !Array.isArray(instance.state) && instance.state.sdkVersion === 1) fail("INVALID", "pinned module state requires typed parameter edits or an explicit migration");
    instance.state = a.state; instance.stateVersion = a.stateVersion;
  }),
  "kick.click": define("Set or remove a resident WAV click layer on a Kick instance", object({
    instanceId: id, enabled: bool,
    settings: object({
      sampleSha256: str("^[a-f0-9]{64}$", 64), start: num(0, 1), end: num(0, 1),
      tune: num(-24, 24), level: num(-40, 6), highPass: num(10, 22000), lowPass: num(10, 22000),
      attackMs: num(0, 1000), fadeMs: num(0, 1000),
    }),
  }), "instance", "instanceId", (p, { instanceId, enabled, settings }) => {
    const instance = find(p.sources.map(s => s.instrument), instanceId), state = instance.state;
    if (instance.kind !== "builtin" || instance.moduleId !== "studio.synth.kick" || !state || typeof state !== "object" || Array.isArray(state) || state.sdkVersion !== 1) fail("INVALID", "A click layer requires a pinned Kick instance");
    if (!enabled) { delete state.kickClick; return; }
    if (settings.start >= settings.end || settings.highPass >= settings.lowPass) fail("INVALID", "Click trim and filter limits must be in ascending order");
    if (!p.media.some(item => item.sha256 === settings.sampleSha256 && item.path === `media/${settings.sampleSha256}.wav` && item.availability === "available")) fail("MISSING", "Kick click media has not been collected");
    state.kickClick = settings;
  }),
  "kick.curves": define("Set both Kick curves and shared duration in one edit", object({
    instanceId: id, curves: object({ version: num(1, 1, true), durationMs: num(20, 3000),
      pitch: array(object({ time: num(0, 1), value: num(20, 12000), bend: num(-1, 1) }), 8),
      amp: array(object({ time: num(0, 1), value: num(0, 1), bend: num(-1, 1) }), 8),
    }),
  }), "instance", "instanceId", (p, { instanceId, curves }) => {
    const instance = find(p.sources.map(s => s.instrument), instanceId);
    const state = instance.state;
    if (instance.kind !== "builtin" || instance.moduleId !== "studio.synth.kick" || !state || typeof state !== "object" || Array.isArray(state) || state.sdkVersion !== 1) fail("INVALID", "Curve editing requires a pinned Kick instance");
    for (const points of [curves.pitch, curves.amp]) {
      if (points.length < 2 || points[0].time !== 0 || points.at(-1)?.time !== 1 || points.some((point, i) => i > 0 && point.time - points[i - 1].time < .0001)) fail("INVALID", "Curve times must increase between both endpoints");
    }
    if (curves.amp[0].value !== 0 || curves.amp.at(-1)?.value !== 0) fail("INVALID", "Amp endpoints must be silent");
    state.kickCurves = curves;
  }),
  "instance.parameters": define("Edit pinned module base parameters atomically; XY pairs share one envelope", object({ instanceId: id, values: array(object({ parameterId: id, value: num(-Number.MAX_VALUE, Number.MAX_VALUE) }), 128) }), "instance", "instanceId", (p, a) => {
    const instance = find([...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)], a.instanceId);
    const state = instance.state;
    if (!state || typeof state !== "object" || Array.isArray(state) || state.sdkVersion !== 1 || !state.params || typeof state.params !== "object" || Array.isArray(state.params)) fail("UNAVAILABLE", "instance has no pinned parameter state");
    if (!a.values.length || new Set(a.values.map(v => v.parameterId)).size !== a.values.length) fail("INVALID", "parameter edit requires distinct values");
    for (const v of a.values) {
      if (!Object.hasOwn(state.params, v.parameterId)) fail("INVALID", "unknown base parameter");
      state.params[v.parameterId] = v.value;
    }
  }),
  "pattern.add": define("Create note content; notes reference independent sources", patternSchema, "project", null, (p, a) => add(p.patterns, a)),
  "note.add": define("Create note at any MIDI pitch with explicit timing/velocity", object({ patternId: id, note: noteSchema }), "pattern", "patternId", (p, a) => add(find(p.patterns, a.patternId).notes, a.note)),
  "pattern.notes.add": define("Paste a set of notes into one pattern", object({ patternId: id, notes: array(noteSchema) }), "pattern", "patternId", (p, a) => {
    const notes = find(p.patterns, a.patternId).notes;
    // Whole-project validation checks unique note identities, sources and bounds.
    notes.push(...a.notes);
  }),
  "pattern.notes.edit": define("Set pitch, timing and velocity for a selection in one pattern", object({ patternId: id, notes: array(object(noteEdit)) }), "pattern", "patternId", (p, a) => {
    if (!a.notes.length || new Set(a.notes.map(note => note.noteId)).size !== a.notes.length) fail("INVALID", "Selection requires distinct notes");
    const notes = new Map(find(p.patterns, a.patternId).notes.map(note => [note.id, note]));
    for (const { noteId, ...values } of a.notes) {
      Object.assign(notes.get(noteId) ?? fail("MISSING", `Note not found in pattern: ${noteId}`), values);
    }
  }),
  "note.edit": define("Edit note pitch, timing and velocity without changing identity/source", object(noteEdit), "note", "noteId", (p, a) => {
    const { noteId, ...values } = a;
    Object.assign(find(p.patterns.flatMap(x => x.notes), noteId), values);
  }),
  "note.remove": define("Remove only the identified note", object({ noteId: id }), "note", "noteId", (p, a) => {
    const pattern = p.patterns.find(x => x.notes.some(n => n.id === a.noteId)) ?? fail("MISSING", "note not found");
    pattern.notes = pattern.notes.filter(n => n.id !== a.noteId);
  }),
  "note.source": define("Explicitly reassign this note to another source", object({ noteId: id, sourceId: id }), "note", "noteId", (p, a) => { find(p.patterns.flatMap(x => x.notes), a.noteId).sourceId = a.sourceId; }),
  "lane.add": define("Create arrangement lane independently of mixer routing", object({ id, name: str() }), "project", null, (p, a) => add(p.lanes, a)),
  "placement.add": define("Place/repeat existing linked content", placementSchema, "project", null, (p, a) => add(p.placements, a)),
  "placement.edit": define("Move/trim a placement with explicit source offset", object({ placementId: id, laneId: id, start: tick, duration, offset: tick }), "placement", "placementId", (p, a) => {
    const { placementId, ...values } = a; Object.assign(find(p.placements, placementId), values);
  }),
  "audio.stretch": define("Change Playlist audio length while retaining source pitch", object({
    placementId: id, percent: audioStretchPercent,
  }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio stretch is unavailable");
    const previous = clip.audio, ratio = a.percent / clipStretch(previous);
    if (ratio === 1) return;
    const next = { ...previous, stretch: a.percent };
    const length = clipSourceLength(next), scaled = (tick: number) => Math.round(tick * ratio);
    const start = Math.min(length - 1, scaled(clip.offset));
    const end = scaled(clip.offset + clip.duration);
    if ("fades" in next) {
      for (const fade of Object.values(next.fades)) {
        const finish = Math.min(length, scaled(fade.offset + fade.duration));
        fade.offset = Math.min(length, scaled(fade.offset));
        fade.duration = finish - fade.offset;
      }
    }
    clip.audio = next;
    clip.offset = start;
    clip.duration = Math.min(p.end - clip.start, length - start, Math.max(1, end - start));
  }),
  "audio.replaceSource": define("Swap one audio clip to a collected replacement while preserving its placement", object({
    placementId: id, expectedContentId: id, contentId: id,
  }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio clip replacement is unavailable");
    if (clip.contentId !== a.expectedContentId) fail("CONFLICT", "The clip source changed");
    find(p.media, a.contentId);
    clip.contentId = a.contentId;
  }),
  "audio.mute": define("Mute a single Playlist audio clip without muting its FX strip", object({
    placementId: id, muted: bool,
  }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio clip mute is unavailable");
    Object.assign(clip, { muted: a.muted });
  }),
  "audio.gain": define("Set audio clip gain before the mixer", object({
    placementId: id, gainDb: audioGainDb,
  }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio clip gain is unavailable");
    clip.audio = { ...clip.audio, gainDb: a.gainDb };
  }),
  "audio.fade": define("Set a Playlist audio fade in source ticks", object({
    placementId: id, edge: choice("in", "out"), fade: audioFadeSchema,
  }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio fades are unavailable");
    const none = { offset: 0, duration: 0 };
    const fades = "fades" in clip.audio ? clip.audio.fades : { in: none, out: none };
    clip.audio = { ...clip.audio, fades: { ...fades, [a.edge]: a.fade } };
  }),
  "audio.fx": define("Route a Playlist WAV by FX number, creating the strip if unused", object({ placementId: id, ...numberedRoute }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio clip routing is unavailable");
    clip.audio.mixerId = numberedMixer(p, a.fxChannel, a.newMixerId);
  }),
  "audio.route": define("Route a Playlist audio clip to a mixer strip", object({ placementId: id, mixerId: id }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (!("audio" in clip)) fail("UNAVAILABLE", "Audio clip routing is unavailable");
    clip.audio.mixerId = a.mixerId;
  }),
  "placement.remove": define("Remove placement while retaining content", object({ placementId: id }), "placement", "placementId", (p, a) => { find(p.placements, a.placementId); p.placements = p.placements.filter(c => c.id !== a.placementId); }),
  "pattern.make_unique": define("Fork this placement's notes; retain instrument/mixer/FX sharing", object({ placementId: id, patternId: id, noteIds: array(id) }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (clip.kind !== "pattern") fail("UNAVAILABLE", "placement is not note content");
    const pattern = find(p.patterns, clip.contentId);
    if (a.noteIds.length !== pattern.notes.length) fail("INVALID", "provide one stable ID per copied note");
    add(p.patterns, { ...pattern, id: a.patternId, notes: pattern.notes.map((n, i) => ({ ...n, id: a.noteIds[i] })) });
    clip.contentId = a.patternId;
  }),
  "automation.add": define("Create one/two-axis automation content", automationSchema, "project", null, (p, a) => add(p.automation, a)),
  "automation.mode": define("Set the automation clip to Read or Touch", object({ automationId: id, mode: choice("read", "touch") }), "automation", "automationId", (p, a) => { find(p.automation, a.automationId).mode = a.mode; }),
  "automation.points": define("Edit paired automation points atomically", object({ automationId: id, points: array(automationPointSchema) }), "automation", "automationId", (p, a) => { find(p.automation, a.automationId).points = a.points; }),
  "automation.make_unique": define("Fork automation content independently of notes", object({ placementId: id, automationId: id }), "placement", "placementId", (p, a) => {
    const clip = find(p.placements, a.placementId);
    if (clip.kind !== "automation") fail("UNAVAILABLE", "placement is not automation");
    const content = find(p.automation, clip.contentId);
    add(p.automation, { ...content, id: a.automationId }); clip.contentId = a.automationId;
  }),
  "loop.set": define("Save or disable the song's playback loop", object({ enabled: bool, start: tick, end: duration }),
    "project", null, (p, a) => { p.loop = a; }),
  "timeline.set": define("Set tempo/meter maps, sections, loop and song end", object({
    tempo: array(object({ tick, bpm: num(1, 1000) }), 1024),
    meter: array(object({ tick, numerator: num(1, 32, true), denominator: num(1, 32, true) }), 1024),
    sections: array(object({ id, name: str(), start: tick, duration })),
    loop: object({ enabled: bool, start: tick, end: duration }), end: duration,
  }), "project", null, (p, a) => { Object.assign(p, a); }),
  "media.add": define("Register portable media identity without filesystem access", object({
    id, path: str(undefined, 1024), sha256: str("^[a-f0-9]{64}$", 64), availability: choice("available", "missing"), licence: str(), provenance: mediaProvenance,
  }), "project", null, (p, a) => add(p.media, a)),
  "connection.add": define("Store a module-parameter cable; module admission/port eligibility is qualified in Phase3", object({ id, source: targetSchema, target: targetSchema, depth: num(-1, 1) }), "project", null, (p, a) => add(p.connections, a)),
  "connection.remove": define("Remove a parameter cable by stable identity", object({ connectionId: id }), "connection", "connectionId", (p, a) => { find(p.connections, a.connectionId); p.connections = p.connections.filter(c => c.id !== a.connectionId); }),
} as const;
export type CommandName = keyof typeof commands;
export type Command = { [K in CommandName]: { type: K; args: Infer<(typeof commands)[K]["schema"]> } }[CommandName];
export function parseCommand(value: unknown): Command {
  const outer = object({ type: str(), args: jsonData }).parse(value);
  if (!Object.hasOwn(commands, outer.type)) fail("UNKNOWN_COMMAND", `unknown command: ${outer.type}`);
  const definition = commands[outer.type as CommandName];
  return { type: outer.type, args: definition.schema.parse(outer.args) } as Command;
}
export function applyCommand(project: Project, command: Command) {
  const definition = commands[command.type] as Definition<unknown>;
  // Candidate mutations must never change the parsed envelope/journal. An add
  // followed by an insert/edit in the same batch otherwise mutates earlier args.
  definition.apply(project, structuredClone(command.args));
}
export function discoverCommands() {
  return Object.entries(commands).map(([name, d]) => ({ name, description: d.description, inputSchema: d.schema.json, target: d.target, targetField: d.targetField, persistent: true }));
}
export const commandSchema: Schema<Command> = {
  parse: parseCommand,
  json: { oneOf: Object.entries(commands).map(([name, definition]) => ({ type: "object", properties: { type: { const: name }, args: definition.schema.json }, required: ["type", "args"], additionalProperties: false })) },
};
export const entitySchema = object({ kind: choice("project", "source", "pattern", "note", "lane", "placement", "mixer", "instance", "automation", "media", "section", "connection", "send"), id });
export const queries = {
  "project.read": { description: "Read authoritative project snapshot", schema: object({}) },
  "capabilities": { description: "Discover shared command and query schemas", schema: object({}) },
  "context.read": { description: "Read selection, focus, range and recent human gestures", schema: object({}) },
  "target.actions": { description: "Discover actions for an exact target/revision", schema: object({ target: entitySchema, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true) }) },
  "control.describe": { description: "Inspect registered semantic definition and current binding", schema: object({ controlId: id }) },
  "job.read": { description: "Read shared operation job progress/status", schema: object({ jobId: id }) },
} as const;
export type Query = { [K in keyof typeof queries]: { type: K; args: Infer<(typeof queries)[K]["schema"]> } }[keyof typeof queries];
export function parseQuery(value: unknown): Query {
  const outer = object({ type: str(), args: jsonData }).parse(value);
  if (!Object.hasOwn(queries, outer.type)) fail("UNKNOWN_QUERY", "query not registered");
  return { type: outer.type, args: queries[outer.type as keyof typeof queries].schema.parse(outer.args) } as Query;
}
export function discoverQueries() { return Object.entries(queries).map(([name, definition]) => ({ name, description: definition.description, inputSchema: definition.schema.json })); }
export const actions = {
  "workspace.set": { description: "Set transient selection/focus/range without musical undo", schema: object({ expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true), selected: array(entitySchema, 256), focus: str(), range: object({ start: tick, end: tick }) }) },
  "job.cancel": { description: "Request cooperative cancellation of a shared operation job", schema: object({ jobId: id }) },
} as const;
export type Action = { [K in keyof typeof actions]: { type: K; args: Infer<(typeof actions)[K]["schema"]> } }[keyof typeof actions];
export function parseAction(value: unknown): Action {
  const outer = object({ type: str(), args: jsonData }).parse(value);
  if (!Object.hasOwn(actions, outer.type)) fail("UNKNOWN_ACTION", "transient action not registered");
  return { type: outer.type, args: actions[outer.type as keyof typeof actions].schema.parse(outer.args) } as Action;
}
export function discoverActions() { return Object.entries(actions).map(([name, definition]) => ({ name, description: definition.description, inputSchema: definition.schema.json, persistent: false })); }
