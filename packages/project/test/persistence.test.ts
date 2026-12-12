import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Application, createProject, Jobs, ContractError, canonical } from "../src/index.ts";
import { encode, decode, saveProject, loadProject } from "../src/node.ts";

test("save/reopen preserves state, undo authority and retry receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "fractal-project-")), path = join(root, "song.fractal");
  const app = new Application(createProject("song"));
  const request = { projectId: "song", expectedRevision: 0, key: "rename", label: "Name", operation: "edit", commands: [{ type: "project.rename", args: { name: "Saved" } }] };
  await app.execute(request);
  const saved = await saveProject(app, path, { expectedDiskRevision: null });
  assert.equal(saved.revision, 1); if (process.platform === "linux") assert.equal(saved.durable, true);
  const reopened = await loadProject(path);
  assert.equal(canonical(app.snapshot()), canonical(reopened.snapshot()));
  assert.equal((await reopened.execute(request)).revision, 1);
  await reopened.execute({ ...request, expectedRevision: 1, key: "undo", operation: "undo", commands: [] });
  assert.equal(reopened.snapshot().name, "Untitled");
  await assert.rejects(saveProject(reopened, path, { expectedDiskRevision: 0 }), { code: "STALE_DISK" });
  assert.equal((await loadProject(path)).snapshot().name, "Saved");
  await saveProject(reopened, path, { expectedDiskRevision: 1 });
  assert.equal((await loadProject(path)).snapshot().revision, 2);
  assert.deepEqual(await readdir(root), ["song.fractal"]);
});
test("cancel/failure before replace preserves existing bytes and removes only owned temporary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "fractal-cancel-")), path = join(root, "song.fractal");
  const app = new Application(createProject("song")); await saveProject(app, path, { expectedDiskRevision: null });
  const before = await readFile(path, "utf8"), controller = new AbortController();
  await assert.rejects(saveProject(app, path, { expectedDiskRevision: 0, signal: controller.signal, progress: n => { if (n === 0.75) controller.abort(); } }), { code: "CANCELLED" });
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual(await readdir(root), ["song.fractal"]);
  await writeFile(`${path}.lock`, "another writer");
  await assert.rejects(saveProject(app, path, { expectedDiskRevision: 0 }), { code: "BUSY" });
  assert.equal(await readFile(`${path}.lock`, "utf8"), "another writer");
});
test("migrations are explicit; malformed, unsupported, oversized and tampered replay fail", async () => {
  const app = new Application(createProject("song"));
  await assert.rejects(decode("{"), { code: "INVALID" });
  await assert.rejects(decode(" ".repeat(4 * 1024 * 1024 + 1)), { code: "LIMIT" });
  const archive = JSON.parse(encode(app)); archive.version = 0;
  await assert.rejects(decode(JSON.stringify(archive)), { code: "VERSION" });
  const migrated = await decode(JSON.stringify(archive), new Map([[0, value => ({ ...(value as object), version: 1 })]]));
  assert.deepEqual(migrated.snapshot(), app.snapshot());
  archive.version = 1; archive.project.name = "tampered";
  await assert.rejects(decode(JSON.stringify(archive)), /replay/);
});
test("jobs expose cooperative progress/cancel/failure and do not hide late committed success", async () => {
  const jobs = new Jobs();
  jobs.start("cancel", async () => { throw Error("should never run"); }); jobs.cancel("cancel");
  assert.equal((await jobs.wait("cancel")).status, "cancelled");
  jobs.start("fail", async () => { throw new ContractError("INVALID", "bad input"); });
  assert.equal((await jobs.wait("fail")).error?.code, "INVALID");
  jobs.start("cooperative", async ({ progress, signal }) => { progress(0.5); jobs.cancel("cooperative"); if (signal.aborted) throw new ContractError("CANCELLED", "before commit"); });
  assert.equal((await jobs.wait("cooperative")).status, "cancelled");
  jobs.start("late", async () => { jobs.cancel("late"); return { committed: true }; });
  assert.equal((await jobs.wait("late")).status, "completed");
});
test("Linux process death before replacement preserves the existing archive and leaves an explicit recovery lock", { skip: process.platform !== "linux", timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "fractal-crash-")), path = join(root, "song.fractal");
  await saveProject(new Application(createProject("song")), path, { expectedDiskRevision: null });
  const before = await readFile(path, "utf8");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./crash-writer.ts", import.meta.url)), path], { stdio: ["ignore", "pipe", "pipe"] });
  const ready = new Promise<void>((resolve, reject) => {
    child.on("error", reject); child.stdout.once("data", () => resolve());
    child.once("exit", () => reject(Error("writer exited before staging")));
  });
  const done = new Promise(resolve => child.once("exit", resolve));
  try { await ready; child.kill("SIGKILL"); await done; } finally { child.kill("SIGKILL"); }
  assert.equal(await readFile(path, "utf8"), before); assert.equal((await loadProject(path)).snapshot().revision, 0);
  assert((await readdir(root)).some(name => name.endsWith(".tmp")));
  await assert.rejects(saveProject(new Application(createProject("song")), path, { expectedDiskRevision: 0 }), { code: "BUSY" });
});
