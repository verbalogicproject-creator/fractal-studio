import { decode, encode } from "../project/src/persistence.ts";
import type { Application } from "../project/src/application.ts";
import type { Project } from "../project/src/model.ts";
import { collectResidentWav, readResidentWav } from "./resident-wav-store.ts";
import { maxPlaylistWavSeconds, maxResidentWavBytes, prepareResidentWav } from "./resident-wav.ts";

const maxCollectedMediaBytes = 32 * 1024 * 1024;
export const maxBundleBytes = 48 * 1024 * 1024;

function mediaKeys(project: Project): Set<string> {
  return new Set(project.media.map(item => {
    if (item.path !== `media/${item.sha256}.wav`) throw new Error(`Unsupported collected media path: ${item.path}`);
    return item.sha256;
  }));
}

export async function encodeBundle(app: Application, directory: string) {
  const archive = encode(app);
  const samples: Record<string, string> = {};
  let size = 0;
  for (const hash of mediaKeys(app.snapshot())) {
    const { bytes } = await readResidentWav(directory, hash, maxPlaylistWavSeconds);
    if ((size += bytes.length) > maxCollectedMediaBytes) throw new Error("Collected media exceeds the 32 MiB project bundle limit");
    samples[hash] = bytes.toString("base64");
  }
  return JSON.stringify({ fileKind: "fractal-composition-bundle", version: 1, archive, samples });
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
    try { await readResidentWav(directory, hash, maxPlaylistWavSeconds); }
    catch { missing.push(hash); }
  }
  return missing;
}
