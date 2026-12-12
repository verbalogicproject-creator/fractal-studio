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
