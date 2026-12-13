import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { decodeWavValue, wavLayout, type WavLayout } from "./resident-wav.ts";

export const maxPlaylistWavBytes = 512 * 1024 * 1024;
export const maxStreamWavSeconds = 20 * 60;
const blockFrames = 8192;
const deviceRate = 48000;

type Peaks = [number, number][];
export type PlaylistWav = { sha256: string; byteLength: number; rate: number; frames: number; peaks: Peaks };

function playlistFilename(hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid Playlist WAV identity");
  return `${hash}.wav`;
}

async function readExact(file: FileHandle, bytes: Buffer, position: number) {
  for (let cursor = 0; cursor < bytes.length;) {
    const { bytesRead } = await file.read(bytes, cursor, bytes.length - cursor, position + cursor);
    if (!bytesRead) throw new Error("Playlist WAV changed while reading");
    cursor += bytesRead;
  }
  return bytes;
}

async function layoutOf(file: FileHandle, size: number) {
  const parser = wavLayout(size, maxStreamWavSeconds);
  let read = parser.next(), requests = 0;
  while (!read.done) {
    if (++requests > 4096) throw new Error("WAV chunk count exceeds the Playlist limit");
    const { offset, length } = read.value;
    read = parser.next(await readExact(file, Buffer.alloc(length), offset));
  }
  return read.value;
}

async function openPlaylistWav(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxPlaylistWavBytes) throw new Error("Invalid Playlist WAV file size");
    return { file, stat, layout: await layoutOf(file, stat.size) };
  } catch (error) { await file.close(); throw error; }
}

export async function playlistWavFileLayout(path: string) {
  const { file, stat, layout } = await openPlaylistWav(path);
  await file.close();
  return { ...layout, byteLength: stat.size };
}

export function playlistWavLayout(directory: string, hash: string) {
  return playlistWavFileLayout(join(directory, playlistFilename(hash)));
}

async function verifyWav<T>(path: string, expected: string | undefined,
  operation: (file: FileHandle, layout: WavLayout, wav: PlaylistWav) => Promise<T>,
  onSample?: (value: number, frame: number, channel: number) => void,
) {
  const { file, stat, layout } = await openPlaylistWav(path);
  try {
    const digest = createHash("sha256");
    const block = Buffer.alloc(blockFrames * layout.stride);
    for (let offset = 0; offset < stat.size; offset += block.length) {
      digest.update(await readExact(file, block.subarray(0, Math.min(stat.size - offset, block.length)), offset));
    }
    const sha256 = digest.digest("hex");
    if (expected !== undefined && sha256 !== expected) throw new Error("Playlist WAV hash mismatch");
    const peaks: Peaks = Array.from({ length: Math.min(layout.frames, 192) }, () => [0, 0]);
    const { count, frames, start, stride, encoding, bits, rate } = layout;
    for (let frame = 0; frame < frames; frame += blockFrames) {
      const length = Math.min(frames - frame, blockFrames);
      await readExact(file, block.subarray(0, length * stride), start + frame * stride);
      const view = new DataView(block.buffer, block.byteOffset, length * stride);
      for (let i = 0; i < length; i++) {
        // Match the bin boundaries of the original resident waveform view.
        const bin = Math.ceil(((frame + i + 1) * peaks.length) / frames) - 1;
        const peak = peaks[bin];
        for (let channel = 0; channel < count; channel++) {
          const value = Math.fround(decodeWavValue(view, i * stride + channel * bits / 8, encoding, bits));
          onSample?.(value, frame + i, channel);
          if (value < peak[0]) peak[0] = value;
          if (value > peak[1]) peak[1] = value;
        }
      }
    }
    const result = await operation(file, layout, { sha256, byteLength: stat.size, rate, frames, peaks });
    const end = await file.stat();
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) throw new Error("Playlist WAV changed while reading");
    return result;
  } finally { await file.close(); }
}

export async function inspectPlaylistFile(path: string, expected?: string) {
  return verifyWav(path, expected, async (_file, _layout, wav) => wav);
}

export async function inspectPlaylistWav(directory: string, hash: string) {
  return inspectPlaylistFile(join(directory, playlistFilename(hash)), hash);
}

export async function inspectSongTake(path: string) {
  // Tempo and key use an excerpt. Peaks and level include the entire song.
  const span = 15 * 48000;
  const mono = new Float32Array(span), left = new Float32Array(span);
  let energy = 0;
  return verifyWav(path, undefined, async (_file, { count }, wav) => {
    const excerpt = Math.min(wav.frames, span);
    if (wav.rate !== 48000 || wav.frames > 95 * wav.rate) throw new Error("Song take exceeds the 48 kHz or 95-second preview bounds.");
    let dry = 0, mixed = 0;
    for (let i = 0; i < excerpt; i++) {
      mono[i] /= count;
      dry += left[i] ** 2;
      mixed += mono[i] ** 2;
    }
    const rms = Math.sqrt(energy / (wav.frames * count));
    if (rms < 0.0001) throw new Error("The generator produced silence.");
    return { ...wav, rms, excerpt: (mixed > dry * 0.02 ? mono : left).subarray(0, excerpt) };
  }, (value, frame, channel) => {
    energy += value * value;
    if (frame >= span) return;
    if (channel === 0) left[frame] = value;
    mono[frame] += value;
  });
}

/** Stage raw WAV bytes in the media filesystem and validate before publishing a content-addressed name. */
export async function collectPlaylistWav(directory: string, source: AsyncIterable<Uint8Array>,
  validate?: (wav: PlaylistWav) => void, expected?: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(directory, ".playlist-"));
  try {
    const temporary = join(stage, "source.wav");
    async function* bounded() {
      let bytes = 0;
      for await (const chunk of source) {
        if ((bytes += chunk.byteLength) > maxPlaylistWavBytes) throw new Error("Playlist WAV exceeds the 512 MiB file limit");
        yield chunk;
      }
    }
    await pipeline(Readable.from(bounded(), { objectMode: false }), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
    const wav = await inspectPlaylistFile(temporary, expected);
    validate?.(wav);
    const filename = playlistFilename(wav.sha256);
    try { await link(temporary, join(directory, filename)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await inspectPlaylistWav(directory, wav.sha256);
    }
    return { filename, sample: wav };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** Prepare the existing FRS1 planar format a block at a time, with the resident path's resampling. */
export async function preparePlaylistPcm(directory: string, hash: string, path: string) {
  return verifyWav(join(directory, playlistFilename(hash)), hash, async (source, layout, wav) => {
    const { count, rate, frames, stride, bits, encoding, start } = layout;
    const total = Math.max(2, Math.round(frames * deviceRate / rate));
    const destination = await open(path, "wx", 0o600);
    try {
      const write = async (bytes: Buffer, position: number) => {
        for (let offset = 0; offset < bytes.length;) {
          const { bytesWritten } = await destination.write(bytes, offset, bytes.length - offset, position + offset);
          if (!bytesWritten) throw new Error("Short write to prepared Playlist PCM");
          offset += bytesWritten;
        }
      };
      const header = Buffer.alloc(16);
      header.write("FRS1");
      header.writeUInt32LE(deviceRate, 4);
      header.writeUInt32LE(total, 8);
      header.writeUInt32LE(count, 12);
      await write(header, 0);
      const input = Buffer.alloc((Math.ceil(blockFrames * rate / deviceRate) + 2) * stride);
      const outputs = Array.from({ length: count }, () => Buffer.alloc(blockFrames * 4));
      for (let base = 0; base < total; base += blockFrames) {
        const length = Math.min(blockFrames, total - base);
        const firstFrame = Math.min(frames - 1, Math.floor(base * rate / deviceRate));
        const lastFrame = Math.min(frames - 1, Math.floor((base + length - 1) * rate / deviceRate) + 1);
        const bytes = input.subarray(0, (lastFrame - firstFrame + 1) * stride);
        await readExact(source, bytes, start + firstFrame * stride);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        for (let i = 0; i < length; i++) {
          const position = (base + i) * rate / deviceRate;
          const first = Math.min(frames - 1, Math.floor(position)), second = Math.min(frames - 1, first + 1);
          for (let channel = 0; channel < count; channel++) {
            const offset = channel * bits / 8;
            const a = Math.fround(decodeWavValue(view, (first - firstFrame) * stride + offset, encoding, bits));
            const b = Math.fround(decodeWavValue(view, (second - firstFrame) * stride + offset, encoding, bits));
            outputs[channel].writeFloatLE(a + (b - a) * (position - first), i * 4);
          }
        }
        for (const [channel, output] of outputs.entries()) {
          await write(output.subarray(0, length * 4), 16 + (channel * total + base) * 4);
        }
      }
      return wav;
    } finally { await destination.close(); }
  });
}
