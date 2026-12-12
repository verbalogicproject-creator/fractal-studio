import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";
import { maxResidentWavBytes } from "../packages/engine/resident-wav.ts";
import { maxPlaylistWavBytes, maxStreamWavSeconds } from "../packages/engine/playlist-wav-store.ts";

const generated = "AI-Genrated-Clips";
const formats = new Map([[".wav", "wav"], [".aif", "aiff"], [".aiff", "aiff"], [".mp3", "mp3"]]);
export function inputAudioFormat(extension) {
  const format = formats.get(extension.toLowerCase());
  if (!format) throw new Error("Choose a WAV, AIFF or MP3 audio file.");
  return format;
}
export async function convertAudioUpload(bytes, extension) {
  const format = inputAudioFormat(extension);
  if (format === "wav") return bytes;
  return decodePcm(Readable.from([bytes]), format, false);
}
const pageSize = 100;
const idFor = (group, path) => createHash("sha256").update(group).update("\0").update(path).digest("hex");
const within = (root, path) => {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
};

export function createAssetLibrary(root, collected) {
  let analysisPending = false;
  let entries = new Map(), generation = 0, indexing = false, indexError = "", indexedRoot;
  const entry = (group, path, name, folder) => {
    const id = idFor(group, path);
    return { id, group, path, name, folder };
  };
  const publicEntry = ({ id, name, folder }) => ({ id, name, folder });
  async function directory(path) {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error("Asset folder is unavailable. Check the drive or library root.");
    return realpath(path);
  }
  async function verified(root, relativePath) {
    const canonicalRoot = await directory(root);
    const path = resolve(canonicalRoot, relativePath);
    if (!within(canonicalRoot, path) || path !== await realpath(path)) throw new Error("Asset is outside the selected folder or links elsewhere.");
    return path;
  }
  async function children(group, folder) {
    const base = group === "generated" ? generated : "";
    const path = await verified(root, folder || base);
    const parent = relative(await directory(root), path);
    const files = await readdir(path, { withFileTypes: true });
    return files.flatMap(file => {
      if (file.name.startsWith(".") || (!parent && file.name === generated)) return [];
      if (!file.isDirectory() && !(file.isFile() && formats.has(extname(file.name).toLowerCase()))) return [];
      return [entry(group, parent ? parent + sep + file.name : file.name, file.name, file.isDirectory())];
    });
  }
  async function scan(epoch) {
    for (const group of ["library", "generated"]) {
      const pending = [""];
      while (pending.length && epoch === generation) {
        const folder = pending.pop();
        let rows;
        try { rows = await children(group, folder); }
        catch (error) {
          if (epoch !== generation) return;
          if (group === "library" && !folder) indexError = error.message;
          continue;
        }
        if (epoch !== generation) return;
        for (const item of rows) {
          entries.set(item.id, item);
          if (item.folder) pending.push(item.path);
        }
        await setImmediate();
      }
    }
  }
  function restart() {
    const epoch = ++generation;
    entries = new Map();
    indexError = "";
    indexing = true;
    void scan(epoch).catch(error => {
      if (epoch === generation) indexError = error.message;
    }).finally(() => { if (epoch === generation) indexing = false; });
  }
  function projectEntries(project) {
    return project.media.filter(item => item.availability === "available" && /^media\/[a-f0-9]{64}\.wav$/.test(item.path))
      .map(item => entry("project", basename(item.path), basename(item.provenance || item.path), false));
  }
  async function list({ group = "library", folder = "", query = "", offset = 0, refresh = false }, project) {
    if (!["library", "generated", "project"].includes(group) || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 || typeof query !== "string" || query.length > 200) throw new Error("Invalid asset search.");
    const needle = query.trim().toLowerCase();
    const matches = item => !needle || item.name.toLowerCase().includes(needle);
    let rows;
    if (group === "project") {
      rows = projectEntries(project);
    } else {
      const current = await directory(root);
      if (refresh || current !== indexedRoot) { indexedRoot = current; restart(); }
      if (needle) {
        rows = [];
        let matched = 0;
        for (const item of entries.values()) {
          if (item.group !== group || item.folder || !matches(item)) continue;
          if (matched++ < offset) continue;
          rows.push(item);
          if (rows.length > pageSize) break;
        }
        return { items: rows.slice(0, pageSize).map(publicEntry), more: rows.length > pageSize, partial: indexing, message: indexError };
      } else {
        const parent = folder && entries.get(folder);
        if (folder && (!parent?.folder || parent.group !== group)) throw new Error("Asset folder is unavailable.");
        try { rows = await children(group, parent?.path); }
        catch (error) {
          if (group !== "generated" || folder || error.code !== "ENOENT") throw error;
          rows = [];
        }
        for (const item of rows) entries.set(item.id, item);
      }
    }
    rows = rows.filter(matches)
      .sort((left, right) => Number(right.folder) - Number(left.folder) || left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
    return { items: rows.slice(offset, offset + pageSize).map(publicEntry), more: offset + pageSize < rows.length, partial: false, message: "" };
  }
  async function withInput(id, project, consume) {
    const item = entries.get(id) ?? projectEntries(project).find(row => row.id === id);
    if (!item || item.folder) throw new Error("Sample is unavailable. Refresh the Assets Browser.");
    const path = await verified(item.group === "project" ? collected : root, item.path);
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size) throw new Error("Sample is unavailable.");
      const extension = extname(path);
      const name = item.name.replace(/\.(?:wav|aiff?|mp3)$/i, "").trim().slice(0, 120) || "Sample";
      return await consume(file, stat, extension, name);
    } finally { await file.close(); }
  }
  async function audio(id, project, preview = false, signal) {
    return withInput(id, project, async (file, stat, extension, name) => {
      let bytes;
      const format = inputAudioFormat(extension);
      if (preview) bytes = await decodePcm(file.createReadStream({ autoClose: false }), format, true, signal);
      else if (stat.size > maxResidentWavBytes) throw new Error("Sample exceeds the current 12 MiB import limit.");
      else if (format === "wav") {
        bytes = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size) throw new Error("Sample changed during import. Try again.");
        bytes = bytes.subarray(0, stat.size);
      } else bytes = await decodePcm(file.createReadStream({ autoClose: false }), format, false, signal);
      return { bytes, name };
    });
  }
  async function analyse(id, project) {
    if (analysisPending) throw new Error("Another asset analysis is running.");
    analysisPending = true;
    try {
      const { bytes, name } = await audio(id, project, true);
      const input = Uint8Array.from(bytes);
      const worker = new Worker(new URL("./asset-analysis-worker.mjs", import.meta.url), {
        workerData: input, transferList: [input.buffer],
      });
      let timer;
      try {
        const analysis = await new Promise((done, fail) => {
          timer = setTimeout(() => fail(new Error("Asset analysis timed out.")), 20_000);
          worker.once("message", done);
          worker.once("error", fail);
          worker.once("exit", () => fail(new Error("Asset analysis stopped without a result.")));
        });
        return { name, ...analysis };
      } finally {
        clearTimeout(timer);
        await worker.terminate();
      }
    } finally { analysisPending = false; }
  }
  return { list, audio, analyse, withInput };
}

function pcmDecoder(format, seconds, timeout, signal) {
  return spawn("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-probesize", "1048576", "-protocol_whitelist", "pipe", "-f", format, "-i", "pipe:0",
    "-map", "0:a:0", "-vn", "-sn", "-dn", "-threads", "1", ...(seconds ? ["-t", String(seconds)] : []), "-ar", "48000", "-ac", "2", "-f", "s16le", "pipe:1"],
  { stdio: ["pipe", "pipe", "ignore"], signal, timeout, killSignal: "SIGKILL" });
}

function pcmHeader(length) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(192_000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(length, 40);
  return header;
}

export async function withPlaylistAudio(source, extension, directory, consume) {
  const format = inputAudioFormat(extension);
  if (format === "wav") return consume(source);
  const stage = await mkdtemp(resolve(directory, ".decoded-"));
  const path = resolve(stage, "audio.pcm");
  const child = pcmDecoder(format, 0, 120_000);
  async function* limit(stream, max, message) {
    let size = 0;
    for await (const chunk of stream) {
      if ((size += chunk.byteLength) > max) throw new Error(message);
      yield chunk;
    }
  }
  const processes = [
    pipeline(Readable.from(limit(source, maxPlaylistWavBytes, "Audio input exceeds the 512 MiB file limit"), { objectMode: false }), child.stdin),
    pipeline(Readable.from(limit(child.stdout, maxStreamWavSeconds * 192_000, "Decoded audio exceeds 20 minutes"), { objectMode: false }),
      createWriteStream(path, { flags: "wx", mode: 0o600 })),
    once(child, "close").then(([code]) => { if (code !== 0) throw new Error("Unable to decode this audio file."); }),
  ];
  try {
    await Promise.all(processes);
    const { size } = await stat(path);
    if (!size || size % 4) throw new Error("Unable to decode this audio file.");
    async function* wav() {
      yield pcmHeader(size);
      yield* createReadStream(path);
    }
    return await consume(wav());
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(processes);
    await rm(stage, { recursive: true, force: true });
  }
}

async function decodePcm(source, format, preview, signal) {
  const limit = preview ? 15 * 48_000 * 4 : maxResidentWavBytes - 44;
  const child = pcmDecoder(format, preview ? 15 : 0, 20_000, signal);
  try {
    return await new Promise((done, fail) => {
      const chunks = [];
      let length = 0;
      child.on("error", error => fail(error.code === "ENOENT" ? new Error("FFmpeg is required to preview or convert this audio.") : error));
      source.on("error", fail);
      child.stdin.on("error", () => {});
      child.stdout.on("data", chunk => {
        length += chunk.length;
        if (length > limit) {
          child.kill("SIGKILL");
          fail(new Error("Converted sample exceeds the current import limit."));
        } else chunks.push(chunk);
      });
      child.on("close", code => {
        if (code || !length || length > limit || length % 4) { fail(new Error("Unable to decode this audio file.")); return; }
        done(Buffer.concat([pcmHeader(length), ...chunks], length + 44));
      });
      source.pipe(child.stdin);
    });
  } finally { source.destroy(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
}
