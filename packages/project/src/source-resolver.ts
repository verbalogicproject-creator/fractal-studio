import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, open } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";
import { validReference, type SourceReference } from "./context.ts";

export interface AdmittedRepository { id: string; root: string; revision: string; allowedPrefixes: string[] }
const exec = promisify(execFile);
export async function resolveSource(reference: SourceReference, repositories: readonly AdmittedRepository[]) {
  validReference(reference);
  const repository = repositories.find(r => r.id === reference.repository);
  if (!repository) return { available: false, reason: "source repository unavailable" };
  if (repository.revision !== reference.revision) return { available: false, reason: "source revision mismatch" };
  if (!repository.allowedPrefixes.some(prefix => reference.path.startsWith(prefix) && prefix.endsWith("/")) || reference.path.split("/").some(part => part.startsWith("."))) return { available: false, reason: "path outside admitted source prefixes" };
  try {
    const root = await realpath(repository.root);
    const { stdout } = await exec("git", ["-C", root, "rev-parse", "HEAD"], { maxBuffer: 4096 });
    if (stdout.trim() !== reference.revision) return { available: false, reason: "checkout revision mismatch" };
    // A matching HEAD with a changed source is not the pinned implementation.
    const { stdout: changes } = await exec("git", ["-C", root, "status", "--porcelain=v1", "--", reference.path], { maxBuffer: 4096 });
    if (changes.trim()) return { available: false, reason: "source file differs from pinned revision" };
    const { stdout: pinned } = await exec("git", ["-C", root, "show", `${reference.revision}:${reference.path}`], { encoding: "buffer", maxBuffer: 256 * 1024 });
    const path = await realpath(resolve(root, reference.path)), rel = relative(root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) return { available: false, reason: "source path leaves admitted repository" };
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 256 * 1024) return { available: false, reason: "source exceeds lookup bound" };
      const bounded = Buffer.alloc(256 * 1024 + 1);
      let length = 0;
      while (length < bounded.length) { const { bytesRead } = await handle.read(bounded, length, bounded.length - length, length); if (!bytesRead) break; length += bytesRead; }
      if (length > 256 * 1024) return { available: false, reason: "source exceeds lookup bound" };
      const buffer = bounded.subarray(0, length);
      if (!buffer.equals(pinned)) return { available: false, reason: "source bytes differ from pinned revision" };
      return { available: true, reference, path, text: buffer.subarray(0, 64 * 1024).toString("utf8"), truncated: buffer.length > 64 * 1024 };
    } finally { await handle.close(); }
  } catch { return { available: false, reason: "source file/checkout unavailable" }; }
}
