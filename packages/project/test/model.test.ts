import { test } from "node:test";
import assert from "node:assert/strict";
import { createProject, validateProject, portablePath, canonical } from "../src/index.ts";

test("versioned project validates without mutation and roundtrips canonically", () => {
  const p = createProject("song");
  assert.deepEqual(validateProject(JSON.parse(canonical(p))), p);
  const copy = validateProject(p); copy.name = "Changed";
  assert.equal(p.name, "Untitled");
  assert.throws(() => validateProject({ ...p, version: 2 }));
  assert.throws(() => validateProject({ ...p, unexpected: true }));
});
test("portable media paths reject traversal, Windows devices and ambiguous separators", () => {
  for (const path of ["/tmp/a", "../a", "media/../a", "C:/a", "media\\a", "media//a", "media/CON.wav", "media/a. ", "https://host/a"]) assert.equal(portablePath(path), false, path);
  assert.equal(portablePath("media/Kick 01.wav"), true);
});
test("rejects duplicate identities, dangling references, cycles and invalid maps", () => {
  const p = createProject("song");
  assert.throws(() => validateProject({ ...p, lanes: [{ id: "master", name: "bad" }] }));
  assert.throws(() => validateProject({ ...p, meter: [{ tick: 0, numerator: 4, denominator: 3 }] }));
  const channel = { ...p.mixers[0], id: "channel", kind: "channel", outputId: "channel" };
  assert.throws(() => validateProject({ ...p, mixers: [...p.mixers, channel] }), /cycle/);
  assert.throws(() => validateProject({ ...p, placements: [{ id: "clip", laneId: "absent", kind: "pattern", contentId: "absent", start: 0, duration: 960, offset: 0 }] }));
});
