import { createReadStream, createWriteStream, constants } from "node:fs";
import { copyFile, open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { playlistWavFileLayout } from "../packages/engine/playlist-wav-store.ts";
import { decodeWavValue } from "../packages/engine/resident-wav.ts";

export const rate = 48000;
export const repaintLimits = { minFrames: rate * 2, maxFrames: rate * 28, contextFrames: rate * 4 };
const fadeFrames = Math.round(rate * 0.035);
const readOnly = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function checkRange(layout, start, end) {
  if (layout.rate !== rate || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > layout.frames) {
    throw new Error("The selected audio range is unavailable at 48 kHz.");
  }
}

export async function waveExcerpt(path, start, end) {
  const layout = await playlistWavFileLayout(path);
  checkRange(layout, start, end);
  const { start: pcm, stride, bits, count, encoding } = layout;
  const bytes = (end - start) * stride;
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + bytes, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(encoding, 20); header.writeUInt16LE(count, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * stride, 28); header.writeUInt16LE(stride, 32);
  header.writeUInt16LE(bits, 34); header.write("data", 36); header.writeUInt32LE(bytes, 40);
  // Construct the stream lazily so a cancelled HTTP request also stops reading the file.
  async function* contents() {
    yield header;
    yield* createReadStream(path, { flags: readOnly, start: pcm + start * stride, end: pcm + end * stride - 1 });
  }
  return { length: bytes + 44, stream: Readable.from(contents(), { objectMode: false }) };
}

export async function writeRepaintContext(path, start, end, destination) {
  const { stream } = await waveExcerpt(path, start, end);
  await pipeline(stream, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
}

async function readPcm(path, layout, first, count) {
  const file = await open(path, readOnly);
  try {
    const buffer = Buffer.alloc(count * layout.stride);
    const at = layout.start + first * layout.stride;
    for (let i = 0; i < buffer.length;) {
      const { bytesRead } = await file.read(buffer, i, buffer.length - i, at + i);
      if (!bytesRead) throw new Error("The WAV changed while reading the replacement.");
      i += bytesRead;
    }
    return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally { await file.close(); }
}

function store(view, at, encoding, bits, value) {
  if (encoding === 3) { view.setFloat32(at, value, true); return; }
  const max = 2 ** (bits - 1);
  const integer = Math.min(max - 1, Math.max(-max, Math.round(value * max)));
  if (bits === 16) view.setInt16(at, integer, true);
  else if (bits === 32) view.setInt32(at, integer, true);
  else {
    view.setUint8(at, integer & 255);
    view.setUint8(at + 1, (integer >> 8) & 255);
    view.setUint8(at + 2, (integer >> 16) & 255);
  }
}

export async function spliceRepaint(original, candidate, output, geometry) {
  const { firstFrame, lastFrame, contextStart } = geometry;
  const frames = lastFrame - firstFrame, candidateStart = firstFrame - contextStart;
  const [src, edit] = await Promise.all([playlistWavFileLayout(original), playlistWavFileLayout(candidate)]);
  if (frames < repaintLimits.minFrames || frames > repaintLimits.maxFrames) throw new Error("Replacement duration must be 2–28 seconds.");
  checkRange(src, firstFrame, lastFrame);
  checkRange(edit, candidateStart, candidateStart + frames);
  const [originalPcm, editPcm] = await Promise.all([readPcm(original, src, firstFrame, frames), readPcm(candidate, edit, candidateStart, frames)]);
  let change = 0;
  for (let frame = 1; frame < frames - 1; frame++) {
    const blend = Math.min(1, frame / fadeFrames, (frames - 1 - frame) / fadeFrames);
    const edited = (channel) => decodeWavValue(editPcm,
      frame * edit.stride + Math.min(channel, edit.count - 1) * edit.bits / 8, edit.encoding, edit.bits);
    for (let channel = 0; channel < src.count; channel++) {
      const at = frame * src.stride + channel * src.bits / 8;
      const dry = decodeWavValue(originalPcm, at, src.encoding, src.bits);
      const wet = src.count === 1 && edit.count === 2 ? (edited(0) + edited(1)) / 2 : edited(channel);
      change = Math.max(change, Math.abs(wet - dry) * blend);
      store(originalPcm, at, src.encoding, src.bits, dry + (wet - dry) * blend);
    }
  }
  if (change < 0.0001) throw new Error("The model did not produce an audible replacement.");
  await copyFile(original, output, constants.COPYFILE_EXCL);
  const file = await open(output, "r+");
  try {
    const bytes = Buffer.from(originalPcm.buffer, originalPcm.byteOffset, originalPcm.byteLength);
    const position = src.start + firstFrame * src.stride;
    for (let i = 0; i < bytes.length;) {
      const { bytesWritten } = await file.write(bytes, i, bytes.length - i, position + i);
      if (!bytesWritten) throw new Error("Short write to the replacement take.");
      i += bytesWritten;
    }
  } finally { await file.close(); }
}
