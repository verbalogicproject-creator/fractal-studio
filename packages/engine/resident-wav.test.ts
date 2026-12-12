import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectResidentWav, loadResidentWav } from "./resident-wav-store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareResidentWav } from "./resident-wav.ts";

function wav(encoding: number, bits: number, channels: number, data: number[]) {
  const audio = Buffer.from(data), bytes = Buffer.alloc(44 + audio.length + (audio.length & 1));
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(encoding, 20); bytes.writeUInt16LE(channels, 22);
  const stride = bits * channels / 8;
  bytes.writeUInt32LE(48000, 24); bytes.writeUInt32LE(48000 * stride, 28);
  bytes.writeUInt16LE(stride, 32); bytes.writeUInt16LE(bits, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(audio.length, 40); audio.copy(bytes, 44);
  return bytes;
}

test("prepares independent stereo channels and a stable media identity", () => {
  const bytes = wav(1, 16, 2, [0, 128, 0, 64, 0, 32, 0, 192]);
  const result = prepareResidentWav(bytes);
  assert.equal(result.frames, 2);
  assert.equal(result.rate, 48000);
  assert.deepEqual(result.channels.map(channel => Array.from(channel)), [[-1, .25], [.5, -.5]]);
  assert.equal(prepareResidentWav(bytes, result.sha256).sha256, result.sha256);
  assert.throws(() => prepareResidentWav(bytes, "0".repeat(64)), /hash mismatch/);
});

test("supports signed 24-bit mono and rejects malformed or nonfinite input", () => {
  assert.equal(prepareResidentWav(wav(1, 24, 1, [0, 0, 128])).channels[0][0], -1);
  const truncated = wav(1, 16, 1, [0, 0]);
  truncated.writeUInt32LE(4096, 40);
  assert.throws(() => prepareResidentWav(truncated), /Truncated WAV chunk/);
  assert.throws(() => prepareResidentWav(wav(3, 32, 1, [0, 0, 128, 127])), /nonfinite/);
});


test("concurrent collections deduplicate and an identity mismatch never replaces existing bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resident-wav-test-"));
  try {
    const bytes = wav(1, 16, 1, [0, 32]);
    const [first, second] = await Promise.all([collectResidentWav(directory, bytes), collectResidentWav(directory, bytes)]);
    assert.equal(first.filename, second.filename);
    assert.deepEqual(await readdir(directory), [first.filename]);
    assert.equal((await loadResidentWav(directory, first.sample.sha256)).channels[0][0], .25);
    await writeFile(join(directory, first.filename), wav(1, 16, 1, [0, 0]));
    await assert.rejects(collectResidentWav(directory, bytes), /hash mismatch/);
    assert.deepEqual(await readdir(directory), [first.filename]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
