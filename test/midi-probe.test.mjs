import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const executable = process.env.FRACTAL_MIDI_PROBE;
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-midi-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(args) {
  const child = spawnSync(executable, args, { encoding: "utf8", timeout: 10000 });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null);
  return { status: child.status, receipt: JSON.parse(child.stdout), stderr: child.stderr };
}
test("MIDI CLI rejects invalid requests and preserves existing output", { skip: !executable }, (t) => {
  const root = temporary(t), existing = path.join(root, "existing");
  fs.mkdirSync(existing); fs.writeFileSync(path.join(existing, "sentinel"), "preserve");
  for (const args of [[], ["selftest", "96000", "2", path.join(root, "unused")],
    ["selftest", "48000", "3", path.join(root, "unused")],
    ["selftest", "48000", "514", path.join(root, "unused")], ["selftest", "48000", "2", existing]]) {
    const result = run(args);
    assert.equal(result.status, 2); assert.equal(result.receipt.ok, false);
  }
  assert.equal(fs.existsSync(path.join(root, "unused")), false);
  assert.deepEqual(fs.readdirSync(existing), ["sentinel"]);
  assert.equal(fs.readFileSync(path.join(existing, "sentinel"), "utf8"), "preserve");
});
test("private ALSA events retain kernel timestamps, order and exact frame conversion", { skip: !executable }, (t) => {
  const root = temporary(t);
  for (const [rate, count] of [[48000, 2], [48000, 512], [44100, 16]]) {
    const output = path.join(root, `${rate}-${count}`);
    const result = run(["selftest", String(rate), String(count), output]);
    assert.equal(result.status, 0, result.stderr); assert.equal(result.receipt.ok, true);
    const summary = result.receipt;
    assert.equal(summary.counts.exactMatches, count);
    assert.equal(summary.counts.heldNotesRemaining, 0);
    assert.equal(summary.counts.missingRealTimestamps, 0);
    assert.equal(summary.alsa.externalClientsTouched, false);
    for (const claim of Object.values(summary.claims)) assert.equal(claim, false);
    const trace = JSON.parse(fs.readFileSync(path.join(output, "trace.json")));
    assert.equal(trace.received.length, count);
    assert.equal(trace.calibrationSamples.length, 10);
    let previous = -1;
    for (const event of trace.received) {
      assert.equal(event.timestampRealFlag, true); assert.equal(event.queueMatchesOwn, true);
      assert.equal(event.matchesSent, true);
      // Absolute nanoseconds need an integer-preserving reader on very long uptimes.
      for (const value of [event.rawQueueNs, summary.clockMapping.anchorOffsetNs, trace.fixtureClockEpochNs]) {
        assert.equal(Number.isSafeInteger(value), true, "Trace requires an integer-preserving JSON reader");
      }
      const elapsed = BigInt(event.rawQueueNs) + BigInt(summary.clockMapping.anchorOffsetNs) - BigInt(trace.fixtureClockEpochNs);
      assert.ok(elapsed >= 0n);
      assert.equal(BigInt(event.mappedFrame), elapsed * BigInt(rate) / 1000000000n);
      assert.ok(event.mappedFrame >= previous); previous = event.mappedFrame;
    }
  }
});
