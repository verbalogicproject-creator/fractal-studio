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

/** Decode a bounded mono/stereo WAV. Callers own the result until publication. */
export function prepareResidentWav(bytes: Uint8Array, expectedSha?: string, maxSeconds = 30): ResidentSample {
  if (bytes.length < 44 || bytes.length > maxResidentWavBytes) throw new Error("Resident WAV byte limit exceeded or header incomplete");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || view.getUint32(4, true) !== bytes.length - 8) throw new Error("Invalid WAV container length or header");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha !== undefined && sha256 !== expectedSha) throw new Error("Resident WAV hash mismatch");
  let format: { encoding: number; count: number; rate: number; bits: number; stride: number } | undefined;
  let payload: { start: number; size: number } | undefined;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new Error("Truncated WAV chunk header");
    const name = tag(offset), size = view.getUint32(offset + 4, true), start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > bytes.length) throw new Error("Truncated WAV chunk");
    if (name === "data") {
      if (payload) throw new Error("Duplicate WAV data chunk");
      payload = { start, size };
    }
    if (name !== "fmt ") continue;
    if (format || size < 16) throw new Error("Invalid WAV format chunk");
    let encoding = view.getUint16(start, true);
    const count = view.getUint16(start + 2, true), rate = view.getUint32(start + 4, true);
    const stride = view.getUint16(start + 12, true), bits = view.getUint16(start + 14, true);
    if (encoding === 0xfffe) {
      if (size < 40 || view.getUint16(start + 16, true) < 22 || view.getUint16(start + 18, true) !== bits || !pcmSubtype.every((value, i) => bytes[start + 26 + i] === value)) throw new Error("Unsupported extensible WAV subtype or valid-bit count");
      encoding = view.getUint16(start + 24, true);
    }
    if (!((encoding === 1 && [16, 24, 32].includes(bits)) || (encoding === 3 && bits === 32))) throw new Error("Resident WAV needs PCM16/24/32 or float32");
    if ((count !== 1 && count !== 2) || rate < 8000 || rate > 192000 || stride !== count * bits / 8 || view.getUint32(start + 8, true) !== rate * stride) throw new Error("Unsupported WAV channel count, rate or alignment");
    format = { encoding, count, rate, bits, stride };
  }
  if (!format || !payload || !payload.size || payload.size % format.stride) throw new Error("Missing or misaligned WAV audio");
  const { encoding, count, rate, bits, stride } = format;
  const frames = payload.size / stride;
  if (frames > rate * maxSeconds) throw new Error(`WAV exceeds ${maxSeconds} seconds`);
  const channels = Array.from({ length: count }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < count; channel++) {
    const at = payload.start + frame * stride + channel * bits / 8;
    let value: number;
    if (encoding === 3) value = view.getFloat32(at, true);
    else if (bits === 16) value = view.getInt16(at, true) / 32768;
    else if (bits === 24) value = ((bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) << 8 >> 8) / 8388608;
    else value = view.getInt32(at, true) / 2147483648;
    if (!Number.isFinite(value)) throw new Error("Resident WAV contains nonfinite audio");
    channels[channel][frame] = value;
  }
  return { sha256, rate, frames, channels };
}
