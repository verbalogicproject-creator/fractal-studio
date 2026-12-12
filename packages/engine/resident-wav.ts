// Off-thread WAV preparation. PCM arithmetic adapted from Creation Studio
// packages/synth/src/engine/sampler.ts at a53341d14a050b02375b8046b78607c4884f0252.
// LicenseRef-Creation-Studio-Original, private reuse. See the porting handoff.
import { createHash } from "node:crypto";

export const maxResidentWavBytes = 12 * 1024 * 1024;
export const maxPlaylistWavSeconds = 180;
const pcmSubtype = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];

export type ResidentSample = {
  sha256: string;
  rate: number;
  frames: number;
  channels: readonly Float32Array[];
};

type WavRead = { offset: number; length: number };
function dataView(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function tag(bytes: Uint8Array, offset = 0) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** One RIFF parser shared by resident and disk-backed preparation. */
export function* wavLayout(length: number, maxSeconds: number): Generator<WavRead, WavLayout, Uint8Array> {
  if (length < 44) throw new Error("WAV header incomplete");
  const header = yield { offset: 0, length: 12 };
  if (tag(header) !== "RIFF" || tag(header, 8) !== "WAVE" || dataView(header).getUint32(4, true) !== length - 8) {
    throw new Error("Invalid WAV container length or header");
  }
  let format: { encoding: number; count: number; rate: number; bits: number; stride: number } | undefined;
  let payload: { start: number; size: number } | undefined;
  for (let offset = 12; offset < length;) {
    if (offset + 8 > length) throw new Error("Truncated WAV chunk header");
    const chunk = yield { offset, length: 8 };
    const name = tag(chunk), size = dataView(chunk).getUint32(4, true), start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > length) throw new Error("Truncated WAV chunk");
    if (name === "data") {
      if (payload) throw new Error("Duplicate WAV data chunk");
      payload = { start, size };
    }
    if (name !== "fmt ") continue;
    if (format || size < 16) throw new Error("Invalid WAV format chunk");
    const bytes = yield { offset: start, length: Math.min(40, size) };
    const view = dataView(bytes);
    let encoding = view.getUint16(0, true);
    const count = view.getUint16(2, true), rate = view.getUint32(4, true);
    const stride = view.getUint16(12, true), bits = view.getUint16(14, true);
    if (encoding === 0xfffe) {
      if (size < 40 || view.getUint16(16, true) < 22 || view.getUint16(18, true) !== bits || !pcmSubtype.every((value, i) => bytes[26 + i] === value)) throw new Error("Unsupported extensible WAV subtype or valid-bit count");
      encoding = view.getUint16(24, true);
    }
    if (!((encoding === 1 && [16, 24, 32].includes(bits)) || (encoding === 3 && bits === 32))) throw new Error("Resident WAV needs PCM16/24/32 or float32");
    if ((count !== 1 && count !== 2) || rate < 8000 || rate > 192000 || stride !== count * bits / 8 || view.getUint32(8, true) !== rate * stride) throw new Error("Unsupported WAV channel count, rate or alignment");
    format = { encoding, count, rate, bits, stride };
  }
  if (!format || !payload || !payload.size || payload.size % format.stride) throw new Error("Missing or misaligned WAV audio");
  const frames = payload.size / format.stride;
  if (frames > format.rate * maxSeconds) throw new Error(`WAV exceeds ${maxSeconds} seconds`);
  return { ...format, frames, start: payload.start, size: payload.size };
}

export type WavLayout = { encoding: number; count: number; rate: number; bits: number; stride: number; frames: number; start: number; size: number };

export function decodeWavValue(view: DataView, at: number, encoding: number, bits: number) {
  let value: number;
  if (encoding === 3) value = view.getFloat32(at, true);
  else if (bits === 16) value = view.getInt16(at, true) / 32768;
  else if (bits === 24) value = ((view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16)) << 8 >> 8) / 8388608;
  else value = view.getInt32(at, true) / 2147483648;
  if (!Number.isFinite(value)) throw new Error("WAV contains nonfinite audio");
  return value;
}

/** Decode a bounded mono/stereo WAV. Callers own the result until publication. */
export function prepareResidentWav(bytes: Uint8Array, expectedSha?: string, maxSeconds = 30): ResidentSample {
  if (bytes.length > maxResidentWavBytes) throw new Error("Resident WAV byte limit exceeded");
  const parser = wavLayout(bytes.length, maxSeconds);
  let read = parser.next();
  while (!read.done) {
    const { offset, length } = read.value;
    read = parser.next(bytes.subarray(offset, offset + length));
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha !== undefined && sha256 !== expectedSha) throw new Error("Resident WAV hash mismatch");
  const { encoding, count, rate, bits, stride, frames, start } = read.value;
  const view = dataView(bytes);
  const channels = Array.from({ length: count }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < count; channel++) {
    channels[channel][frame] = decodeWavValue(view, start + frame * stride + channel * bits / 8, encoding, bits);
  }
  return { sha256, rate, frames, channels };
}
