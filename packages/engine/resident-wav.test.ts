import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectResidentWav, loadResidentWav } from "./resident-wav-store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Application, createProject } from "../project/src/index.ts";
import { encode } from "../project/src/persistence.ts";
import { openCollection, streamBundle } from "./composition-bundle.ts";
import { collectPlaylistWav, preparePlaylistPcm } from "./playlist-wav-store.ts";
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

test("prepares a streamed stereophonic WAV in the same planar sample order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "playlist-wav-test-"));
  try {
    const bytes = wav(1, 16, 2, [0, 128, 0, 64, 0, 32, 0, 192, 0, 16, 0, 128]);
    bytes.writeUInt32LE(24000, 24);
    bytes.writeUInt32LE(24000 * 4, 28);
    const collected = await collectPlaylistWav(directory, Readable.from([bytes.subarray(0, 13), bytes.subarray(13)]));
    assert.deepEqual(collected.sample.peaks, [[-1, .5], [-.5, .25], [-1, .125]]);
    const path = join(directory, "prepared.f32");
    await preparePlaylistPcm(directory, collected.sample.sha256, path);
    const pcm = await readFile(path);
    assert.equal(pcm.readUInt32LE(8), 6);
    const values = Array.from({ length: 12 }, (_, index) => pcm.readFloatLE(16 + index * 4));
    assert.deepEqual(values, [-1, -.375, .25, .1875, .125, .125, .5, 0, -.5, -.75, -1, -1]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("streams a portable collection, opens legacy archives, and rejects tampering before publication", async () => {
  const directory = await mkdtemp(join(tmpdir(), "playlist-bundle-test-"));
  try {
    const bytes = wav(1, 16, 1, [0, 32, 0, 0]);
    const original = join(directory, "original");
    const { sample, filename } = await collectPlaylistWav(original, Readable.from([bytes]));
    const app = new Application(createProject("portableTest"));
    await app.execute({ projectId: "portableTest", expectedRevision: 0, key: "collectMedia", label: "Collect",
      operation: "edit", commands: [{ type: "media.add", args: { id: "media", sha256: sample.sha256,
        path: `media/${filename}`, licence: "user-supplied", provenance: "fixture", availability: "available" } }] });
    const { byteLength, contents } = await streamBundle(app, original);
    const parts = [];
    for await (const part of contents) parts.push(part);
    const buffer = Buffer.concat(parts);
    assert.equal(buffer.length, byteLength);
    const reopen = async (bundle: Buffer, into: string) => openCollection(Readable.from(
      Array.from({ length: Math.ceil(bundle.length / 17) }, (_, i) => bundle.subarray(i * 17, (i + 1) * 17))), into);
    const restored = join(directory, "restored");
    assert.deepEqual((await reopen(buffer, restored)).snapshot(), app.snapshot());
    assert.deepEqual(await readFile(join(restored, filename)), bytes);
    const legacy = Buffer.from(JSON.stringify({
      fileKind: "fractal-composition-bundle", version: 1, archive: encode(app), samples: { [sample.sha256]: bytes.toString("base64") },
    }));
    assert.deepEqual((await reopen(legacy, join(directory, "legacy"))).snapshot(), app.snapshot());
    const corrupt = Buffer.from(buffer);
    corrupt[corrupt.length - 1] ^= 1;
    const rejected = join(directory, "rejected");
    await assert.rejects(reopen(corrupt, rejected), /hash mismatch/);
    await assert.rejects(reopen(buffer.subarray(0, -1), rejected), /Truncated/);
    await assert.rejects(reopen(Buffer.concat([buffer, Buffer.from([0])]), rejected), /Unexpected bytes/);
    assert.deepEqual(await readdir(rejected), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
