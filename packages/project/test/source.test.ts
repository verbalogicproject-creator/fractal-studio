import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSource } from "../src/node.ts";
import { type SourceReference, Application, Context, createProject } from "../src/index.ts";

test("source references resolve exact revisions, reject modified/unavailable/unadmitted paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "fractal-source-")); await mkdir(join(root, "src"));
  await writeFile(join(root, "src/voice.ts"), "export const value = 1;\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init"); git("add", "src/voice.ts"); git("-c", "user.name=Contract Fixture", "-c", "user.email=fixture@invalid.local", "commit", "-m", "Fixture");
  const revision = git("rev-parse", "HEAD");
  const ref: SourceReference = { repository: "fixture", revision, path: "src/voice.ts", symbol: "value", role: "handler" };
  const admitted = [{ id: "fixture", root, revision, allowedPrefixes: ["src/"] }];
  const result = await resolveSource(ref, admitted); assert.equal(result.available, true); assert.equal(result.text, "export const value = 1;\n");
  assert.equal((await resolveSource(ref, [])).available, false);
  assert.equal((await resolveSource({ ...ref, revision: "0".repeat(40) }, admitted)).available, false);
  assert.equal((await resolveSource({ ...ref, path: ".env" }, admitted)).available, false);
  await assert.rejects(resolveSource({ ...ref, path: "src/../../.env" }, admitted), { code: "INVALID" });
  await writeFile(join(root, "src/voice.ts"), "modified\n");
  assert.equal((await resolveSource(ref, admitted)).available, false);
  await writeFile(join(root, "src/untracked.ts"), "not admitted\n");
  assert.equal((await resolveSource({ ...ref, path: "src/untracked.ts" }, admitted)).available, false);
});
test("coverage rejects missing/custom/unbound/duplicate controls without inspecting source", () => {
  const app = new Application(createProject("song")), context = new Context(app, "session");
  assert.throws(() => context.assertCoverage(["canvas"]), { code: "INVALID" });
  context.register({ id: "canvas", label: "Canvas", help: "Inspect project", role: "inspection", actions: [], references: [] });
  assert.throws(() => context.assertCoverage(["canvas"]), { code: "INVALID" });
  context.bind({ controlId: "canvas", target: { id: "song", kind: "project" } }, 0);
  context.assertCoverage(["canvas"]);
  assert.throws(() => context.assertCoverage(["canvas", "canvas"]), { code: "INVALID" });
});
