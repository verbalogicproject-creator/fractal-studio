import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Application, createProject, type Command } from "../project/src/index.ts";
import { Catalogue, createModuleAuthority, initialState } from "../../../module-sdk/src/index.ts";
import { compileProject, encodePlan } from "./compile-project.ts";
import { patternAudition } from "./pattern-audition.ts";

async function fixture() {
  const catalogue = new Catalogue();
  const definitions = await Promise.all(["kick", "psybass", "pro-eq"].map(async folder => JSON.parse(await readFile(new URL(`../../../instruments-plugins/${folder}/definition.json`, import.meta.url), "utf8"))));
  definitions.forEach(d => catalogue.register(d));
  const app = new Application(createProject("nativeSong"), createModuleAuthority(catalogue));
  const module = (id: string, index: number) => { const d = definitions[index]; return { id, kind: "builtin", moduleId: d.id, version: d.release, stateVersion: d.stateVersion, state: initialState(d), availability: "available" }; };
  await app.execute({ projectId: "nativeSong", expectedRevision: 0, key: "setup", label: "Setup", operation: "edit", commands: [
    { type: "source.add", args: { id: "bass", name: "Bass", mixerId: "master", instrument: module("bassDSP", 1) } },
    { type: "insert.add", args: { mixerId: "master", index: 0, instance: module("eqDSP", 2) } },
    { type: "pattern.add", args: { id: "phrase", name: "Phrase", length: 3840, notes: [{ id: "noteA", sourceId: "bass", start: 240, duration: 200, pitch: 31, velocity: .8 }] } },
    { type: "lane.add", args: { id: "lane", name: "Lane" } },
    { type: "placement.add", args: { id: "clipA", laneId: "lane", kind: "pattern", contentId: "phrase", start: 0, duration: 3840, offset: 0 } },
    { type: "placement.add", args: { id: "clipB", laneId: "lane", kind: "pattern", contentId: "phrase", start: 3840, duration: 3840, offset: 0 } },
  ] });
  return { app, catalogue };
}
test("shared project compiles linked notes and exact parameter pins into bounded native events", async () => {
  const { app, catalogue } = await fixture(), p = app.snapshot(), original = JSON.stringify(p);
  const plan = compileProject(p, catalogue);
  const ons = plan.events.filter(e => e.parameter === "gate" && e.value === 1);
  assert.equal(ons.length, 2); assert.equal(ons[0].frame, Math.round(240 / 960 * 60 / 145 * 48000));
  assert.equal(plan.instances.length, 2); assert.equal(plan.mixers[0].inserts.length, 1);
  assert.equal(JSON.stringify(p), original); assert.match(encodePlan(plan), /^FRACTAL_PLAN 1 48000 /);
  p.sources[0].instrument.state = { ...p.sources[0].instrument.state as object, descriptorHash: "0".repeat(64) };
  assert.throws(() => compileProject(p, catalogue), /Pinned module unavailable/);
});
test("tempo segments affect timestamps, clipping uses placement offsets, unsupported work refuses explicitly", async () => {
  const { app, catalogue } = await fixture(), p = app.snapshot();
  p.tempo = [{ tick: 0, bpm: 120 }, { tick: 3840, bpm: 60 }];
  const ons = compileProject(p, catalogue).events.filter(e => e.parameter === "gate" && e.value === 1);
  assert.equal(ons[0].frame, 6000); assert.equal(ons[1].frame, 108000);
  p.placements[0].offset = 300; p.placements[0].duration = 300;
  const clipped = compileProject(p, catalogue).events.filter(e => e.parameter === "gate" && e.value === 1);
  assert.equal(clipped[0].frame, 0);
  p.mixers[0].solo = true; assert.equal(compileProject(p, catalogue).events.filter(e => e.parameter === "gate" && e.value === 1).length, 2);
});
test("overlapping voices remain separate and exhaustion fails before publication", async () => {
  const { app, catalogue } = await fixture(), p = app.snapshot();
  p.patterns[0].notes = Array.from({ length: 16 }, (_, i) => ({ id: `voice${i}`, sourceId: "bass", start: 240, duration: 200, pitch: 31 + i, velocity: .5 }));
  const plan = compileProject(p, catalogue), ons = plan.events.filter(e => e.frame === plan.events.find(e => e.parameter === "gate" && e.value === 1)!.frame && e.parameter === "gate" && e.value === 1);
  assert.equal(new Set(ons.map(e => e.voice)).size, 16);
  p.patterns[0].notes.push({ ...p.patterns[0].notes[0], id: "overflow" });
  assert.throws(() => compileProject(p, catalogue), /simultaneous voices/);
});


test("automation reaches exact points and restores base only after adjacent clips", async () => {
  const { app, catalogue } = await fixture(), p = app.snapshot();
  p.tempo = [{ tick: 0, bpm: 120 }];
  const param = "cutoff";
  const target = { instanceId: "bassDSP", parameterId: param };
  p.automation = [
    { id: "curveA", name: "First", length: 16, mode: "read", targets: [target], points: [{ tick: 0, values: [0] }, { tick: 7, values: [1] }] },
    { id: "curveB", name: "Second", length: 16, mode: "touch", targets: [target], points: [{ tick: 0, values: [1] }] },
  ];
  p.placements.push(
    { id: "curveClipB", laneId: "lane", kind: "automation", contentId: "curveB", start: 32, duration: 16, offset: 0 },
    { id: "curveClipA", laneId: "lane", kind: "automation", contentId: "curveA", start: 16, duration: 16, offset: 0 },
  );
  const events = compileProject(p, catalogue).events.filter(event => event.parameter === param);
  const first = events.find(event => event.frame === 23 * 25)!.value;
  const base = events[0].value;
  assert.notEqual(first, base);
  assert.equal(events.filter(event => event.frame === 32 * 25).at(-1)!.value, first);
  assert.equal(events.at(-1)!.value, base);
});

test("mixer sends align at the master and soloing the return isolates the wet branch", async () => {
  const { app, catalogue } = await fixture(), project = app.snapshot();
  const definition = JSON.parse(await readFile(new URL("../../../instruments-plugins/pro-filter/definition.json", import.meta.url), "utf8"));
  catalogue.register(definition);
  const filter = { id: "filter", kind: "builtin" as const, moduleId: definition.id, version: definition.release,
    stateVersion: definition.stateVersion, state: initialState(definition), availability: "available" as const };
  const group = { id: "bassBus", name: "Bass bus", kind: "group" as const, outputId: "master", gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] };
  project.mixers.unshift(
    { ...group, id: "bassStrip", kind: "channel", outputId: group.id, sends: [{ id: "sendA", targetId: "wet", gain: .3, position: "pre" }] },
    group,
    { ...group, id: "wet", kind: "return", inserts: [filter] },
  );
  project.sources[0].mixerId = "bassStrip";
  const plan = compileProject(project, catalogue), filterIndex = plan.instances.findIndex(i => i.id === "filter");
  assert.equal(plan.latency, 7);
  const strip = plan.mixers[plan.instances.find(i => i.id === "bassDSP")!.mixer];
  assert.equal(strip.route?.sends[0].pre, true);
  assert.equal(plan.mixers[strip.output].route?.outputDelay, 7);
  assert.equal(plan.events.filter(e => e.instance === filterIndex && e.parameter === "note_trigger" && e.value > 0).length, 2);
  assert.match(encodePlan(plan), /^FRACTAL_PLAN 3 48000 /);
  project.mixers.find(m => m.id === "wet")!.solo = true;
  const isolated = compileProject(project, catalogue), source = isolated.instances.find(i => i.id === "bassDSP")!;
  assert.equal(isolated.mixers[source.mixer].route?.dry, false);
  assert.equal(isolated.mixers[source.mixer].route?.sends.length, 1);
  project.mixers.find(m => m.id === "wet")!.outputId = "bassStrip";
  assert.throws(() => compileProject(project, catalogue), /mixer routing cycle/);
});

test("Playlist WAV follows the numbered strip and uses a bounded native audio plan", async () => {
  const { app, catalogue } = await fixture();
  const p = app.snapshot();
  const hash = "a".repeat(64);
  p.mixers.push({ id: "clipBus", name: "Audio", kind: "channel", fxChannel: 63, outputId: "master",
    gain: .5, pan: 0, mute: false, solo: false, inserts: [], sends: [] });
  p.media.push({ id: "wav", path: `media/${hash}.wav`, sha256: hash, availability: "available", licence: "test", provenance: "Fixture" });
  p.placements.push({ id: "wavClip", kind: "audio", laneId: "lane", contentId: "wav", start: 480, duration: 960,
    offset: 240, audio: { mixerId: "clipBus", sourceBpm: 120, sourceLength: 4800 } });
  assert.throws(() => compileProject(p, catalogue), /WAV missing for clip/);
  const plan = compileProject(p, catalogue, 1, new Map([[hash, "/prepared/fixture.f32"]]));
  assert.deepEqual(plan.audio, [{ path: "/prepared/fixture.f32", mixer: 0, start: 9931, end: 29793, offset: 6000 }]);
  assert.match(encodePlan(plan), /^FRACTAL_PLAN 4 48000 /);
  assert.match(encodePlan(plan), /"\/prepared\/fixture\.f32" 0 9931 29793 6000\n$/);
  const streaming = compileProject(p, catalogue, 1, new Map([[hash, "/prepared/fixture.f32"]]), new Set([hash]));
  assert.equal(streaming.audio?.[0]?.streaming, true);
  assert.match(encodePlan(streaming), /^FRACTAL_PLAN 6 48000 .* 1\n/);
  assert.match(encodePlan(streaming), /"\/prepared\/fixture\.f32" 0 9931 29793 6000 0 0 0 0 1\n$/);

});

test("muting an audio clip keeps other clips on its FX strip audible and is undoable", async () => {
  const { app, catalogue } = await fixture();
  const hash = "b".repeat(64);
  const edit = (key: string, commands: Command[]) => app.execute({ projectId: "nativeSong",
    expectedRevision: app.snapshot().revision, operation: "edit", key, label: key, commands });
  const audio = { mixerId: "master", sourceBpm: 145, sourceLength: 7680 };
  await edit("clips", [
    { type: "media.add", args: { id: "wav", path: `media/${hash}.wav`, sha256: hash, availability: "available", licence: "test", provenance: "Fixture" } },
    ...["original", "stem"].map((id, i) => ({ type: "placement.add" as const, args: { id, kind: "audio" as const,
      laneId: "lane", contentId: "wav", start: i * 960, duration: 960, offset: 0, audio } })),
  ]);
  const paths = new Map([[hash, "/prepared/fixture.f32"]]);
  assert.equal(compileProject(app.snapshot(), catalogue, 1, paths).audio?.length, 2);
  await edit("mute", [{ type: "audio.mute", args: { placementId: "original", muted: true } }]);
  const remaining = compileProject(app.snapshot(), catalogue, 1, paths).audio;
  assert.equal(remaining?.length, 1);
  assert.ok(remaining![0].start > 0);
  await app.execute({ projectId: "nativeSong", expectedRevision: app.snapshot().revision, operation: "undo",
    key: "undo-audio-mute", label: "Undo", commands: [] });
  assert.equal(compileProject(app.snapshot(), catalogue, 1, paths).audio?.length, 2);
});

test("FM Synth Pro preserves 8-voice allocation, oldest-voice stealing, and chorus parameter", async () => {
  const { app, catalogue } = await fixture(), project = app.snapshot();
  const fmDef = JSON.parse(await readFile(new URL("../../../instruments-plugins/fm/definition.json", import.meta.url), "utf8"));
  catalogue.register(fmDef);
  const state = initialState(fmDef);
  state.params.chorus = 0.45;
  project.sources.push({
    id: "fm", name: "FM Synth Pro", mixerId: "master",
    instrument: { id: "fmDSP", kind: "builtin", moduleId: fmDef.id, version: fmDef.release, stateVersion: fmDef.stateVersion, state, availability: "available" },
  });
  project.patterns[0].notes = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `fmv${i}`, sourceId: "fm", start: 0, duration: 960, pitch: 48 + i, velocity: .8 })),
    { id: "fmv8", sourceId: "fm", start: 240, duration: 480, pitch: 72, velocity: .9 },
  ];
  const plan = compileProject(project, catalogue);
  const fmIdx = plan.instances.findIndex(i => i.id === "fmDSP");
  assert.ok(fmIdx >= 0);
  const fmEvents = plan.events.filter(e => e.instance === fmIdx);
  assert.equal(fmEvents.find(e => e.frame === 0 && e.parameter === "chorus")?.value, 0.45);
  const voiceOns = fmEvents.filter(e => e.parameter === "gate" && e.value === 1);
  assert.equal(voiceOns.length, 18); // 9 notes across 2 placements
  assert.ok(voiceOns.every(e => e.voice >= 0 && e.voice < 8));
  // 9th note in first placement steals voice 0 with a 1-frame gate-off retrigger edge
  const ninth = voiceOns[8]!;
  assert.equal(ninth.frame, 4967);
  assert.equal(ninth.voice, 0);
  assert.ok(fmEvents.some(e => e.voice === 0 && e.parameter === "gate" && e.value === 0 && e.frame === ninth.frame - 1));
  project.patterns[0].notes[8].start = 0;
  const firstVoiceGate = compileProject(project, catalogue).events.filter(e => e.instance === fmIdx && e.voice === 0 && e.parameter === "gate");
  assert.deepEqual(firstVoiceGate.filter(e => e.frame < 2).map(e => [e.frame, e.value]), [[0, 1], [0, 0], [1, 1]]);
});

test("Playlist stretch selects the prepared variant and keeps the existing FX strip", async () => {
  const { app, catalogue } = await fixture(), project = app.snapshot(), hash = "c".repeat(64);
  const pathname = `media/${hash}.wav`;
  project.media.push({ id: "stretchMedia", path: pathname, sha256: hash, availability: "available", licence: "test", provenance: "Fixture" });
  project.placements.push({ id: "stretchClip", laneId: "lane", kind: "audio", contentId: "stretchMedia", start: 0, duration: 1440,
    offset: 0, audio: { mixerId: "master", sourceBpm: 145, sourceLength: 960, stretch: 150 } });
  const plan = compileProject(project, catalogue, 1, new Map([[hash, "natural.f32"], [`${hash}@150`, "stretched.f32"]]));
  assert.deepEqual(plan.audio?.map(({ path, mixer, start }) => ({ path, mixer, start })), [{ path: "stretched.f32", mixer: 0, start: 0 }]);
  if ("audio" in project.placements.at(-1)!) project.placements.at(-1)!.duration = 1441;
  assert.throws(() => compileProject(project, catalogue), /exceeds its source/);
});

test("native automation applies a held value through the tick before a non-grid jump", async () => {
  const { app, catalogue } = await fixture(), project = app.snapshot();
  project.tempo = [{ tick: 0, bpm: 120 }];
  project.automation = [{ id: "hold", name: "Held bass cutoff", length: 24, mode: "read",
    targets: [{ instanceId: "bassDSP", parameterId: "cutoff" }],
    points: [{ tick: 0, values: [0], interpolation: "hold" }, { tick: 13, values: [1] }] }];
  project.placements.push({ id: "heldClip", kind: "automation", laneId: "lane", contentId: "hold", start: 16, offset: 0, duration: 24 });
  const events = compileProject(project, catalogue).events.filter(event => event.parameter === "cutoff");
  const value = (tick: number) => events.find(event => event.frame === tick * 25)?.value;
  assert.equal(value(16), value(28));
  assert.notEqual(value(28), value(29));
  assert.equal(value(29), value(32));
});

test("host bypass retains automation, and removal keeps the other axis and is undoable", async () => {
  const { app, catalogue } = await fixture();
  const edit = (key: string, commands: Command[]) => {
    const project = app.snapshot();
    return app.execute({ projectId: project.id, expectedRevision: project.revision, key, label: key, operation: "edit", commands });
  };
  await edit("pair", [
    { type: "automation.add", args: { id: "pair", name: "Filter and EQ", length: 960, mode: "read",
      targets: [{ instanceId: "eqDSP", parameterId: "output" }, { instanceId: "bassDSP", parameterId: "cutoff" }],
      points: [{ tick: 0, values: [.3, .6], interpolation: "hold" }, { tick: 960, values: [.4, .8] }] } },
    { type: "placement.add", args: { id: "pairPlacement", laneId: "lane", kind: "automation", contentId: "pair", start: 0, duration: 960, offset: 0 } },
  ]);
  const active = app.snapshot();
  assert.equal(compileProject(active, catalogue).instances.length, 2);
  await edit("bypass", [{ type: "insert.bypass", args: { mixerId: "master", instanceId: "eqDSP", bypassed: true } }]);
  const bypassed = app.snapshot(), plan = compileProject(bypassed, catalogue);
  assert.deepEqual(bypassed.automation, active.automation);
  assert.deepEqual(plan.instances.map(item => item.id), ["bassDSP"]);
  assert.equal(plan.mixers[0].inserts.length, 0);
  assert.ok(plan.events.some(event => event.parameter === "cutoff" && event.frame > 0));
  await edit("remove", [{ type: "insert.remove", args: { mixerId: "master", instanceId: "eqDSP" } }]);
  const removed = app.snapshot();
  assert.deepEqual(removed.automation[0].targets, [{ instanceId: "bassDSP", parameterId: "cutoff" }]);
  assert.deepEqual(removed.automation[0].points[0], { tick: 0, values: [.6], interpolation: "hold" });
  assert.ok(removed.placements.some(item => item.id === "pairPlacement"));
  await app.execute({ projectId: removed.id, expectedRevision: removed.revision, key: "undoRemove", label: "Undo removal", operation: "undo", commands: [] });
  assert.deepEqual(app.snapshot().mixers, bypassed.mixers);
  assert.deepEqual(app.snapshot().automation, active.automation);
});

test("pattern audition starts at zero with the selected tempo and leaves the original arrangement intact", async () => {
  const { app, catalogue } = await fixture();
  const song = app.snapshot();
  song.tempo = [{ tick: 0, bpm: 120 }, { tick: 3840, bpm: 60 }];
  const audition = patternAudition(song, "phrase", 3840);
  assert.equal(audition.placements.length, 1);
  assert.equal(song.placements.length, 2);
  assert.deepEqual(audition.tempo, [{ tick: 0, bpm: 60 }]);
  const plan = compileProject(audition, catalogue);
  const ons = plan.events.filter(event => event.parameter === "gate" && event.value === 1);
  assert.deepEqual(ons.map(event => event.frame), [12000]);
  assert.throws(() => patternAudition(song, "unknown"), /unavailable/);
});
