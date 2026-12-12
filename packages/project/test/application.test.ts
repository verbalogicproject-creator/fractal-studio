import { test } from "node:test";
import assert from "node:assert/strict";
import { Application, createProject, replay, canonical, mixerChannelNumbers, type Command, type Envelope, type Module } from "../src/index.ts";

import { setup, envelope, fixture, instrument } from "./fixtures.ts";

test("batch creates distinct linked content/source/mixer identities and affects exact objects", async () => {
  const app = new Application(createProject("song"));
  const receipt = await app.execute(envelope(app, "setup", setup));
  assert.equal(app.snapshot().revision, 1);
  assert.equal(app.history().undo.length, 1);
  assert(receipt.affected.some(x => x.kind === "note" && x.id === "high"));
  const snapshot = app.snapshot(); snapshot.sources[0].name = "cannot write through snapshot";
  assert.equal(app.snapshot().sources[0].name, "Psy Bass");
});
test("preview and failed batches leave state, history, retry keys and observers untouched", async () => {
  const app = await fixture(), before = canonical(app.snapshot());
  let notifications = 0; app.subscribe(() => notifications++);
  const change = envelope(app, "rename", [{ type: "project.rename", args: { name: "Preview" } }]);
  assert.equal((await app.execute(change, true)).preview, true);
  assert.equal(canonical(app.snapshot()), before);
  assert.equal(notifications, 0);
  await assert.rejects(app.execute(envelope(app, "bad", [change.commands[0], { type: "source.route", args: { sourceId: "bass", mixerId: "missing" } }])), { code: "MISSING" });
  assert.equal(canonical(app.snapshot()), before);
  assert.equal(app.history().undo.length, 1);
  assert.equal((await app.execute(change)).preview, false);
  assert.equal(notifications, 1);
});
test("two clients serialize, reject stale writes and preserve idempotent retry receipts", async () => {
  const app = await fixture();
  const first = envelope(app, "first", [{ type: "project.rename", args: { name: "First" } }]);
  const second = { ...first, key: "second" };
  const results = await Promise.allSettled([app.execute(first), app.execute(second)]);
  assert.equal(results[0].status, "fulfilled"); assert.equal(results[1].status, "rejected");
  if (results[1].status === "rejected") assert.equal(results[1].reason.code, "STALE_REVISION");
  const receipt = await app.execute(first);
  assert.equal(receipt.revision, 2); assert.equal(app.snapshot().revision, 2);
  receipt.affected.length = 0;
  assert((await app.execute(first)).affected.length > 0);
  await assert.rejects(app.execute({ ...first, label: "changed" }), { code: "IDEMPOTENCY_REUSE" });
});
test("unique notes keep sound sharing; duplication clones source and ordered FX without copying notes", async () => {
  const app = await fixture();
  await app.execute(envelope(app, "unique", [{ type: "pattern.make_unique", args: { placementId: "clip2", patternId: "variation", noteIds: ["newlow", "newblack", "newhigh"] } }]));
  await app.execute(envelope(app, "pitch", [{ type: "note.edit", args: { noteId: "newhigh", pitch: 126, start: 720, duration: 240, velocity: 0.9 } }]));
  let p = app.snapshot();
  assert.equal(p.patterns[0].notes[2].pitch, 127); assert.equal(p.patterns[1].notes[2].pitch, 126);
  assert.equal(p.patterns[1].notes[2].sourceId, "bass"); assert.equal(p.sources.length, 1);
  await app.execute(envelope(app, "duplicate", [{ type: "source.duplicate_sound", args: { sourceId: "bass", newSourceId: "bass2", newMixerId: "mix2", instrumentId: "synth2", insertIds: ["newfx1", "newfx2"], sendIds: [], connectionIds: [] } }]));
  await app.execute(envelope(app, "order", [{ type: "insert.reorder", args: { mixerId: "mix2", instanceIds: ["newfx2", "newfx1"] } }]));
  p = app.snapshot(); assert.equal(p.patterns.length, 2);
  assert.deepEqual(p.mixers.find(x => x.id === "mix")!.inserts.map(x => x.id), ["fx1", "fx2"]);
  assert.deepEqual(p.mixers.find(x => x.id === "mix2")!.inserts.map(x => x.id), ["newfx2", "newfx1"]);
  assert(p.patterns.flatMap(x => x.notes).every(n => n.sourceId === "bass"));
});
test("atomic undo/redo and replay retain MIDI range, routing and paired automation", async () => {
  const app = await fixture();
  await app.execute(envelope(app, "xy", [
    { type: "automation.add", args: { id: "xy", name: "XY", length: 3840, mode: "touch", targets: [{ instanceId: "fx1", parameterId: "cutoff" }, { instanceId: "fx1", parameterId: "resonance" }], points: [{ tick: 0, values: [0.1, 0.2] }, { tick: 960, values: [0.6, 0.8] }] } },
    { type: "placement.add", args: { id: "xyclip", laneId: "lane", kind: "automation", contentId: "xy", start: 0, duration: 3840, offset: 0 } },
  ]));
  assert.equal(app.snapshot().automation.length, 1);
  await app.execute(envelope(app, "undo", [], "undo")); assert.equal(app.snapshot().automation.length, 0);
  await app.execute(envelope(app, "redo", [], "redo")); assert.equal(app.snapshot().automation.length, 1);
  const journal = app.journal(), other = await replay(journal.base, journal.envelopes);
  assert.equal(canonical(other.snapshot()), canonical(app.snapshot()));
  assert.deepEqual(other.history(), app.history());
});
test("queued requests are isolated and observer failure does not invalidate committed edits", async () => {
  const app = await fixture(); app.subscribe(() => { throw Error("bad observer"); });
  const e = envelope(app, "isolated", [{ type: "project.rename", args: { name: "Safe" } }]);
  const pending = app.execute(e); e.commands.length = 0;
  await pending; assert.equal(app.snapshot().name, "Safe"); assert.equal(app.history().observerFailures, 1);
});
test("validation rejects non-MIDI pitches, unknown commands, routing cycles and stale undo", async () => {
  const app = await fixture();
  await assert.rejects(app.execute(envelope(app, "badpitch", [{ type: "note.edit", args: { noteId: "low", pitch: 128, start: 0, duration: 120, velocity: 1 } }])), { code: "INVALID" });
  await assert.rejects(app.execute({ ...envelope(app, "unknown", []), commands: [{ type: "eval", args: {} }] }), { code: "UNKNOWN_COMMAND" });
  await assert.rejects(app.execute(envelope(app, "cycle", [{ type: "mixer.route", args: { mixerId: "mix", outputId: "mix" } }])), { code: "CYCLE" });
  await assert.rejects(app.execute({ ...envelope(app, "staleundo", [], "undo"), expectedRevision: 0 }), { code: "STALE_REVISION" });
});
test("multi-source patterns keep independent mixers and explicit shared-channel reassignment", async () => {
  const app = await fixture();
  await app.execute(envelope(app, "drums", [
    { type: "mixer.add", args: { id: "drums", name: "Drums", kind: "channel", outputId: "master", gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] } },
    { type: "source.add", args: { id: "hat", name: "Hat", mixerId: "drums", instrument: instrument("hat-voice") } },
    { type: "note.add", args: { patternId: "pattern", note: { id: "hat-note", sourceId: "hat", start: 120, duration: 120, pitch: 42, velocity: 0.7 } } },
  ]));
  assert.equal(new Set(app.snapshot().patterns[0].notes.map(n => n.sourceId)).size, 2);
  assert.deepEqual(app.snapshot().sources.map(s => s.mixerId), ["mix", "drums"]);
  await app.execute(envelope(app, "shared", [{ type: "source.route", args: { sourceId: "hat", mixerId: "mix" } }]));
  assert.deepEqual(app.snapshot().sources.map(s => s.mixerId), ["mix", "mix"]);
  assert.equal(app.snapshot().patterns[0].notes.length, 4);
});
test("parameter cables reject self/cycles and sound duplication copies internal targets only", async () => {
  const app = await fixture();
  await assert.rejects(app.execute(envelope(app, "self", [{ type: "connection.add", args: { id: "self", source: { instanceId: "synth", parameterId: "cutoff" }, target: { instanceId: "synth", parameterId: "cutoff" }, depth: 0.2 } }])), { code: "CYCLE" });
  await app.execute(envelope(app, "cable", [{ type: "connection.add", args: { id: "wire", source: { instanceId: "synth", parameterId: "cutoff" }, target: { instanceId: "fx1", parameterId: "cutoff" }, depth: 0.2 } }]));
  await assert.rejects(app.execute(envelope(app, "cycle", [{ type: "connection.add", args: { id: "wireback", source: { instanceId: "fx1", parameterId: "cutoff" }, target: { instanceId: "synth", parameterId: "cutoff" }, depth: 0.2 } }])), { code: "CYCLE" });
  await app.execute(envelope(app, "clone", [{ type: "source.duplicate_sound", args: { sourceId: "bass", newSourceId: "copy", newMixerId: "copymix", instrumentId: "copyvoice", insertIds: ["copyfx1", "copyfx2"], sendIds: [], connectionIds: ["copywire"] } }]));
  const c = app.snapshot().connections.find(c => c.id === "copywire")!;
  assert.equal(c.source.instanceId, "copyvoice"); assert.equal(c.target.instanceId, "copyfx1");
});
test("competing automation is rejected without inventing an overlap winner", async () => {
  const app = await fixture();
  const a: Command = { type: "automation.add", args: { id: "curve", name: "Curve", length: 960, mode: "read", targets: [{ instanceId: "fx1", parameterId: "cutoff" }], points: [{ tick: 0, values: [0.2] }] } };
  await app.execute(envelope(app, "curve", [a, { type: "placement.add", args: { id: "curveclip", laneId: "lane", kind: "automation", contentId: "curve", start: 0, duration: 960, offset: 0 } }]));
  await assert.rejects(app.execute(envelope(app, "overlap", [{ type: "placement.add", args: { id: "overlap", laneId: "lane", kind: "automation", contentId: "curve", start: 480, duration: 960, offset: 0 } }])), { code: "CONFLICT" });
  assert.equal(app.snapshot().placements.filter(c => c.kind === "automation").length, 1);
});

test("later commands in a batch cannot mutate earlier args or corrupt journal replay", async () => {
  const app = new Application(createProject("batchAlias"));
  const commands: Command[] = [
    { type: "mixer.add", args: { id: "mix", name: "Mix", kind: "channel", outputId: "master", gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] } },
    { type: "insert.add", args: { mixerId: "mix", index: 0, instance: instrument("effect") } },
  ];
  await app.execute({ projectId: "batchAlias", expectedRevision: 0, key: "batch", label: "Batch", operation: "edit", commands });
  const journal = app.journal();
  assert.deepEqual((journal.envelopes[0].commands[0] as typeof commands[0]).args, commands[0].args);
  const restored = await replay(journal.base, journal.envelopes);
  assert.deepEqual(restored.snapshot(), app.snapshot());
});

test("explicit FX numbers preserve legacy strips across routing, undo and replay", async () => {
  const app = await fixture();
  const earlier = mixerChannelNumbers(app.snapshot().mixers);
  const slot = { id: "mix63", name: "Insert 63", kind: "channel" as const, fxChannel: 63, outputId: "master",
    gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] };
  await assert.rejects(app.execute(envelope(app, "occupiedFX", [{ type: "mixer.add", args: { ...slot, fxChannel: 1 } }])),
    { code: "CONFLICT" });
  await app.execute(envelope(app, "routeFX63", [
    { type: "source.fx", args: { sourceId: "bass", fxChannel: 63, newMixerId: slot.id } },
  ]));
  assert.equal(app.snapshot().sources[0].mixerId, slot.id);
  const numbers = mixerChannelNumbers(app.snapshot().mixers);
  assert.equal(numbers.get(slot.id), 63);
  for (const [id, number] of earlier) assert.equal(numbers.get(id), number);
  await app.execute(envelope(app, "undoFX63", [], "undo"));
  assert.deepEqual(mixerChannelNumbers(app.snapshot().mixers), earlier);
  assert.equal(app.snapshot().sources[0].mixerId, "mix");
  await app.execute(envelope(app, "redoFX63", [], "redo"));
  const journal = app.journal(), rebuilt = (await replay(journal.base, journal.envelopes)).snapshot();
  assert.equal(mixerChannelNumbers(rebuilt.mixers).get(slot.id), 63);
  assert.equal(rebuilt.sources[0].mixerId, slot.id);
  await app.execute(envelope(app, "routeMaster", [
    { type: "source.fx", args: { sourceId: "bass", fxChannel: 0, newMixerId: "unused" } },
  ]));
  assert.equal(app.snapshot().sources[0].mixerId, "master");
  assert.equal(app.snapshot().mixers.length, earlier.size + 1);
});

test("duplicating a Master-routed sound preserves the shared path and pastes only compatible settings", async () => {
  const initial = (await fixture()).snapshot();
  initial.sources[0].instrument.availability = "available";
  const app = new Application(initial);
  await app.execute(envelope(app, "master", [{ type: "source.route", args: { sourceId: "bass", mixerId: "master" } }]));
  const settings = app.snapshot().sources[0].instrument;
  const duplicate: Command = { type: "source.duplicate_sound", args: {
    sourceId: "bass", newSourceId: "bassCopy", newMixerId: "copyChannel", instrumentId: "copySynth",
    insertIds: [], sendIds: [], connectionIds: [], name: "Psy Bass copy",
  } };
  await app.execute(envelope(app, "duplicateMaster", [duplicate]));
  const copy = app.snapshot().sources.find(s => s.id === "bassCopy")!;
  const strip = app.snapshot().mixers.find(m => m.id === "copyChannel")!;
  assert.equal(copy.name, "Psy Bass copy");
  assert.equal(copy.mixerId, strip.id);
  assert.equal(strip.outputId, "master");
  assert.deepEqual(strip.inserts, []);
  const snapshot = canonical(app.snapshot());
  await assert.rejects(app.execute(envelope(app, "incompatible", [{
    type: "source.settings.apply", args: { sourceId: copy.id, settings: { ...settings, stateVersion: settings.stateVersion + 1 } },
  }])), { code: "UNAVAILABLE" });
  assert.equal(canonical(app.snapshot()), snapshot);
  const adjusted = { ...settings, state: { cutoff: .8 } };
  await app.execute(envelope(app, "pasteSound", [{ type: "source.settings.apply", args: { sourceId: copy.id, settings: adjusted } }]));
  assert.deepEqual(app.snapshot().sources.find(s => s.id === copy.id)?.instrument, { ...copy.instrument, state: adjusted.state });
  assert.deepEqual(app.snapshot().sources[0].instrument, settings);
  await app.execute(envelope(app, "undoSound", [], "undo"));
  assert.deepEqual(app.snapshot().sources.find(s => s.id === copy.id), copy);
});
