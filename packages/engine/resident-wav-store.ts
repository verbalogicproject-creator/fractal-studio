import { constants } from "node:fs";
import { link, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { maxResidentWavBytes, prepareResidentWav, type ResidentSample } from "./resident-wav.ts";

function filename(sha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid resident sample identity");
  return `${sha256}.wav`;
}

/** Read only an owned, content-addressed resident file. Recheck bytes before use. */
export async function readResidentWav(directory: string, sha256: string, maxSeconds = 30) {
  const file = await open(join(directory, filename(sha256)), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 44 || info.size > maxResidentWavBytes) throw new Error("Invalid resident sample file size");
    const bytes = Buffer.alloc(info.size + 1);
    let cursor = 0;
    while (cursor < bytes.length) {
      const { bytesRead } = await file.read(bytes, cursor, bytes.length - cursor, cursor);
      if (!bytesRead) break;
      cursor += bytesRead;
    }
    if (cursor !== info.size) throw new Error("Resident sample changed while reading");
    const content = bytes.subarray(0, cursor);
    return { bytes: content, sample: prepareResidentWav(content, sha256, maxSeconds) };
  } finally { await file.close(); }
}

export async function loadResidentWav(directory: string, sha256: string, maxSeconds = 30) {
  return (await readResidentWav(directory, sha256, maxSeconds)).sample;
}

/** Collect WAV bytes without replacing an existing file, even on concurrent import. */
export async function collectResidentWav(directory: string, bytes: Uint8Array, validate?: (sample: ResidentSample) => void, maxSeconds = 30) {
  if (bytes.byteLength > maxResidentWavBytes) throw new Error("Resident WAV byte limit exceeded");
  const content = Buffer.from(bytes), sample = prepareResidentWav(content, undefined, maxSeconds);
  validate?.(sample);
  const name = filename(sample.sha256), target = join(directory, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(directory, ".resident-"));
  try {
    const temporary = join(stage, name);
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    try { await link(temporary, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await loadResidentWav(directory, sample.sha256, maxSeconds);
    }
    return { filename: name, sample };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// Private host interchange. Only prepared control-plane jobs write FRS1 files.
export function encodeNativeResident(sample: ResidentSample): Buffer {
  const bytes = Buffer.alloc(16 + sample.frames * sample.channels.length * 4);
  bytes.write("FRS1");
  bytes.writeUInt32LE(sample.rate, 4);
  bytes.writeUInt32LE(sample.frames, 8);
  bytes.writeUInt32LE(sample.channels.length, 12);
  let offset = 16;
  for (const channel of sample.channels) for (const value of channel) {
    bytes.writeFloatLE(value, offset);
    offset += 4;
  }
  return bytes;
}

/** Write planar 48 kHz float PCM in small blocks for the native disk reader. */
export async function writeNativeStream(path: string, sample: ResidentSample) {
  const rate = 48000, frames = Math.max(2, Math.round(sample.frames * rate / sample.rate));
  const file = await open(path, "wx", 0o600);
  const header = Buffer.alloc(16), block = Buffer.alloc(4096 * 4);
  header.write("FRS1");
  header.writeUInt32LE(rate, 4);
  header.writeUInt32LE(frames, 8);
  header.writeUInt32LE(sample.channels.length, 12);
  try {
    const write = async (data: Buffer) => {
      for (let offset = 0; offset < data.length;) {
        const { bytesWritten } = await file.write(data, offset, data.length - offset);
        if (!bytesWritten) throw new Error("Short write to prepared Playlist PCM");
        offset += bytesWritten;
      }
    };
    await write(header);
    for (const source of sample.channels) for (let start = 0; start < frames; start += 4096) {
      const count = Math.min(4096, frames - start);
      for (let index = 0; index < count; index++) {
        const position = (start + index) * sample.rate / rate;
        const first = Math.min(source.length - 1, Math.floor(position));
        const second = Math.min(source.length - 1, first + 1);
        block.writeFloatLE(source[first] + (source[second] - source[first]) * (position - first), index * 4);
      }
      await write(block.subarray(0, count * 4));
    }
  } finally { await file.close(); }
}
