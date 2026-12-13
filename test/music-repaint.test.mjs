import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spliceRepaint, waveExcerpt } from "../tools/music-repaint.mjs";

function pcm(frames, rate, value) {
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let at = 44; at < bytes.length; at += 2) bytes.writeInt16LE(value, at);
  return bytes;
}

test("repaint keeps the header and all PCM outside its exact frame range", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fractal-repaint-test-"));
  try {
    const source = join(dir, "source.wav"), candidate = join(dir, "candidate.wav"), output = join(dir, "output.wav");
    const original = pcm(240000, 48000, 2400);
    await writeFile(source, original);
    await writeFile(candidate, pcm(192000, 48000, -4800));
    const geometry = { firstFrame: 48000, lastFrame: 144000, contextStart: 24000 };
    await spliceRepaint(source, candidate, output, geometry);
    const changed = await readFile(output);
    assert.deepEqual(await readFile(source), original);
    const lo = 44 + geometry.firstFrame * 2, hi = 44 + geometry.lastFrame * 2;
    assert.deepEqual(changed.subarray(0, lo + 2), original.subarray(0, lo + 2));
    assert.equal(changed.readInt16LE(lo + 96000), -4800);
    assert.deepEqual(changed.subarray(hi - 2), original.subarray(hi - 2));
    const preview = await waveExcerpt(output, 24000, 150000);
    const chunks = [];
    for await (const chunk of preview.stream) chunks.push(chunk);
    const wave = Buffer.concat(chunks);
    assert.equal(wave.length, 44 + 126000 * 2);
    assert.deepEqual(wave.subarray(44), changed.subarray(44 + 24000 * 2, 44 + 150000 * 2));

    const short = join(dir, "short.wav");
    await writeFile(short, pcm(48000, 48000, -4800));
    await assert.rejects(spliceRepaint(source, short, join(dir, "refused.wav"), geometry), /range is unavailable/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
