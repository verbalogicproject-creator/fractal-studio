import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { decode, encode, MAX_FILE_BYTES } from "../project/src/persistence.ts";
import type { Application } from "../project/src/application.ts";
import { collectPlaylistWav, inspectPlaylistWav, maxPlaylistWavBytes, playlistWavLayout } from "./playlist-wav-store.ts";
import type { Project } from "../project/src/model.ts";
import { collectResidentWav } from "./resident-wav-store.ts";
import { maxPlaylistWavSeconds, maxResidentWavBytes, prepareResidentWav } from "./resident-wav.ts";

const maxCollectedMediaBytes = 32 * 1024 * 1024;
export const maxBundleBytes = 48 * 1024 * 1024;

function mediaKeys(project: Project): Set<string> {
  return new Set(project.media.map(item => {
    if (item.path !== `media/${item.sha256}.wav`) throw new Error(`Unsupported collected media path: ${item.path}`);
    return item.sha256;
  }));
}

export async function openBundle(text: string, directory: string) {
  const bundle = JSON.parse(text);
  if (bundle?.fileKind !== "fractal-composition-bundle" || bundle.version !== 1 || typeof bundle.archive !== "string" || !bundle.samples || typeof bundle.samples !== "object" || Array.isArray(bundle.samples)) throw new Error("Invalid collected project bundle");
  const candidate = await decode(bundle.archive);
  const wanted = mediaKeys(candidate.snapshot());
  const files = Object.entries(bundle.samples);
  if (files.length !== wanted.size) throw new Error("Missing or unexpected bundled sample");
  let size = 0;
  const verified = files.map(([hash, content]) => {
    if (!wanted.has(hash) || typeof content !== "string" || content.length > Math.ceil(maxResidentWavBytes / 3) * 4) throw new Error("Unknown bundled sample or invalid sample length");
    const bytes = Buffer.from(content, "base64");
    if (bytes.toString("base64") !== content || (size += bytes.length) > maxCollectedMediaBytes) throw new Error("Bundled sample exceeds the byte limit or is corrupt");
    prepareResidentWav(bytes, hash, maxPlaylistWavSeconds);
    return bytes;
  });
  for (const bytes of verified) await collectResidentWav(directory, bytes, undefined, maxPlaylistWavSeconds);
  return candidate;
}

export async function missingSamples(project: Project, directory: string) {
  const missing: string[] = [];
  for (const hash of mediaKeys(project)) {
    try { await inspectPlaylistWav(directory, hash); }
    catch { missing.push(hash); }
  }
  return missing;
}

// Version 2 streams fixed-size records. Hashes and record order come from the
// validated project, so no archive entry can choose a filesystem path.
const streamMagic = Buffer.from("FRACTAL2");
const maxStreamBundleBytes = 4 * 1024 * 1024 * 1024;

function uint32(value: number) {
  const field = Buffer.alloc(4);
  field.writeUInt32LE(value);
  return field;
}

export async function streamBundle(app: Application, directory: string) {
  const archive = Buffer.from(encode(app));
  const hashes = mediaKeys(app.snapshot());
  const records = [];
  let byteLength = streamMagic.length + 4 + archive.length;
  for (const hash of hashes) {
    const wav = await playlistWavLayout(directory, hash);
    byteLength += 4 + wav.byteLength;
    if (byteLength > maxStreamBundleBytes) throw new Error("Project exceeds the 4 GiB streamed bundle limit");
    records.push({ hash, length: wav.byteLength });
  }
  async function* contents() {
    yield streamMagic;
    yield uint32(archive.length);
    yield archive;
    for (const { hash, length } of records) {
      const file = await open(join(directory, `${hash}.wav`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const digest = createHash("sha256");
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== length) throw new Error("Collected source changed during export");
        yield uint32(length);
        let bytes = 0, last: Buffer | undefined;
        for await (const chunk of file.createReadStream({ autoClose: false, end: length - 1 })) {
          bytes += chunk.length;
          digest.update(chunk);
          if (last) yield last;
          last = chunk;
        }
        if (bytes !== length || !last || digest.digest("hex") !== hash) throw new Error("Collected WAV hash mismatch");
        yield last;
      } finally { await file.close(); }
    }
  }
  return { byteLength, contents: contents() };
}

class BundleReader {
  #pending = Buffer.alloc(0);
  #input: AsyncIterator<Uint8Array>;
  constructor(source: AsyncIterable<Uint8Array>) { this.#input = source[Symbol.asyncIterator](); }

  async *take(size: number, allowShort = false) {
    while (size) {
      if (!this.#pending.length) {
        const item = await this.#input.next();
        if (item.done) {
          if (!allowShort) throw new Error("Truncated project bundle");
          return;
        }
        this.#pending = Buffer.from(item.value.buffer, item.value.byteOffset, item.value.byteLength);
        if (!this.#pending.length) continue;
      }
      const length = Math.min(size, this.#pending.length);
      const result = this.#pending.subarray(0, length);
      this.#pending = this.#pending.subarray(length);
      size -= length;
      yield result;
    }
  }

  async read(size: number, allowShort = false) {
    const chunks = [];
    for await (const chunk of this.take(size, allowShort)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async close() { await this.#input.return?.(); }
}

export async function openCollection(source: AsyncIterable<Uint8Array>, directory: string) {
  const reader = new BundleReader(source);
  try {
    const magic = await reader.read(streamMagic.length);
    if (!magic.equals(streamMagic)) {
      const legacy = await reader.read(maxBundleBytes - magic.length + 1, true);
      if (magic.length + legacy.length > maxBundleBytes) throw new Error("Legacy project bundle exceeds the byte limit");
      return openBundle(Buffer.concat([magic, legacy]).toString("utf8"), directory);
    }
    const archiveLength = (await reader.read(4)).readUInt32LE();
    if (archiveLength > MAX_FILE_BYTES) throw new Error("Project archive exceeds the byte limit");
    const candidate = await decode((await reader.read(archiveLength)).toString("utf8"));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(directory, ".bundle-"));
    try {
      const hashes = mediaKeys(candidate.snapshot());
      let total = streamMagic.length + 4 + archiveLength;
      for (const hash of hashes) {
        const length = (await reader.read(4)).readUInt32LE();
        total += 4 + length;
        if (length < 44 || length > maxPlaylistWavBytes || total > maxStreamBundleBytes) throw new Error("Bundled WAV exceeds the byte limit or is truncated");
        await collectPlaylistWav(stage, reader.take(length), undefined, hash);
      }
      if ((await reader.read(1, true)).length) throw new Error("Unexpected bytes after the project bundle");
      for (const hash of hashes) {
        const filename = `${hash}.wav`;
        try { await link(join(stage, filename), join(directory, filename)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          await inspectPlaylistWav(directory, hash);
        }
      }
    } finally { await rm(stage, { recursive: true, force: true }); }
    return candidate;
  } finally { await reader.close(); }
}
