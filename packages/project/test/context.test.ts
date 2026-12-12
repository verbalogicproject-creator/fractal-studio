import { test } from "node:test";
import assert from "node:assert/strict";
import { Application, createProject, Context, ProjectService, targetActions } from "../src/index.ts";

function fixture() {
  const app = new Application(createProject("song")), context = new Context(app, "session");
  context.register({ id: "title", label: "Title", help: "Project title", role: "action", actions: ["project.rename"], references: [] });
  context.bind({ controlId: "title", target: { kind: "project", id: "song" } }, 0);
  return { app, context };
}
test("context queries share exact targets/revisions and opening actions never edits", () => {
  const { app, context } = fixture(), service = new ProjectService(app, context);
  context.workspace({ selected: [{ kind: "project", id: "song" }], focus: "rack", range: { start: 0, end: 960 } }, 0);
  const actions = service.query({ type: "target.actions", args: { target: { kind: "project", id: "song" }, expectedRevision: 0 } }) as ReturnType<typeof targetActions>;
  assert(actions.find(x => x.name === "source.add")?.available);
  assert(!actions.find(x => x.name === "note.edit")?.available);
  assert.equal(app.snapshot().revision, 0); assert.equal(app.history().undo.length, 0);
  assert.equal(context.describe("title").available, true);
  assert.equal(context.describe("title").applied.available, false);
  assert.throws(() => context.register({ id: "title", label: "Duplicate", help: "Bad", role: "action", actions: [], references: [] }), { code: "CONFLICT" });
  assert.throws(() => targetActions(app, { kind: "project", id: "song" }, 1), { code: "STALE_REVISION" });
  assert.throws(() => targetActions(app, { kind: "project", id: "absent" }, 0), { code: "MISSING" });
});
test("eight human gestures retain repeats, click/cancel/failure, paired values and transaction links", async () => {
  const { app, context } = fixture();
  context.begin("title", [0.1, 0.2], 0);
  const receipt = await app.execute({ projectId: "song", expectedRevision: 0, key: "rename", label: "Title", operation: "edit", commands: [{ type: "project.rename", args: { name: "New" } }] });
  context.complete("completed", [0.3, 0.4], 100, receipt.transactionId);
  let recent = context.read().recent;
  assert.deepEqual(recent[0].before, [0.1, 0.2]); assert.deepEqual(recent[0].after, [0.3, 0.4]);
  for (const status of ["click", "cancelled", "failed", "click", "click", "click", "click", "click"] as const) {
    context.begin("title", null, app.snapshot().revision); context.complete(status, null, 101);
  }
  const result = context.read(); assert.equal(result.recent.length, 8); assert.equal(result.dropped, 1); assert.equal(result.firstSequence, 2);
  assert.equal(app.history().undo.length, 1);
  await app.execute({ projectId: "song", expectedRevision: 1, key: "agent", label: "Agent title", operation: "edit", commands: [{ type: "project.rename", args: { name: "Agent" } }] });
  assert.deepEqual(context.read().recent, result.recent);
  context.begin("title", null, 2);
  assert.throws(() => context.complete("click", 1, 101), { code: "INVALID" });
  assert.throws(() => context.complete("completed", 1, 101, "invented"), { code: "INVALID" });
  context.complete("failed", null, 101);
});
test("stale targets stay visible as unavailable rather than resolving by label/position", async () => {
  const { app, context } = fixture();
  await app.execute({ projectId: "song", expectedRevision: 0, key: "add", label: "Add", operation: "edit", commands: [
    { type: "lane.add", args: { id: "lane", name: "Lane" } },
    { type: "pattern.add", args: { id: "pattern", name: "Empty", length: 960, notes: [] } },
    { type: "placement.add", args: { id: "clip", laneId: "lane", contentId: "pattern", kind: "pattern", start: 0, duration: 960, offset: 0 } },
  ] });
  context.register({ id: "clip-handle", label: "Clip", help: "Inspect clip", role: "canvas", actions: ["placement.remove"], references: [] });
  context.bind({ controlId: "clip-handle", target: { kind: "placement", id: "clip" } }, 1);
  context.begin("clip-handle", null, 1); context.complete("click", null, 1);
  await app.execute({ projectId: "song", expectedRevision: 1, key: "remove", label: "Remove", operation: "edit", commands: [{ type: "placement.remove", args: { placementId: "clip" } }] });
  assert.equal(context.describe("clip-handle").available, false);
  assert.equal(context.read().recent[0].targets[0].available, false);
  assert.throws(() => context.begin("clip-handle", null, 2), { code: "MISSING" });
});
test("workspace and job actions share registry but never enter musical undo/history", async () => {
  const { app, context } = fixture(), service = new ProjectService(app, context);
  service.act({ type: "workspace.set", args: { expectedRevision: 0, selected: [{ kind: "project", id: "song" }], focus: "mixer", range: { start: 0, end: 960 } } });
  assert.equal(context.read().focus, "mixer");
  service.jobs.start("save", async () => { throw Error("cancelled before running"); });
  service.act({ type: "job.cancel", args: { jobId: "save" } });
  await service.jobs.wait("save");
  assert.equal((service.query({ type: "job.read", args: { jobId: "save" } }) as any).status, "cancelled");
  assert.equal(app.snapshot().revision, 0); assert.equal(app.history().undo.length, 0); assert.equal(context.read().recent.length, 0);
});
