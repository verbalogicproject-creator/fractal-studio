import { open, readFile, rename, unlink, lstat, realpath } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Application, replay } from "./application.ts";
import { canonical, fail } from "./schema.ts";
import { validateProject } from "./model.ts";

export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export type Migration = (legacy: unknown) => unknown;
// Migration registration is explicit and host-owned, never selected by metadata
// supplied inside a project. There is no implicit Studio or pre-v1 converter.
export async function decode(text: string, migrations: ReadonlyMap<number, Migration> = new Map()): Promise<Application> {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) fail("LIMIT", "project exceeds file size limit");
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail("INVALID", "malformed project JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID", "expected project archive");
  const archive = value as Record<string, unknown>;
  if (archive.fileKind !== "fractal-session" || Object.keys(archive).sort().join() !== "fileKind,project,replay,version") fail("INVALID", "unrecognized archive envelope");
  if (archive.version !== 1) {
    if (typeof archive.version !== "number" || !Number.isSafeInteger(archive.version)) fail("VERSION", "invalid archive version");
    const migrate = migrations.get(archive.version) ?? fail("VERSION", "no registered migration for archive version");
    const migrated = migrate(structuredClone(value));
    // A named migration must produce the current format directly; no loops.
    return decode(canonical(migrated));
  }
  const project = validateProject(archive.project);
  if (!archive.replay || typeof archive.replay !== "object" || Array.isArray(archive.replay)) fail("INVALID", "missing replay data");
  const journal = archive.replay as Record<string, unknown>;
  if (Object.keys(journal).sort().join() !== "base,envelopes" || !Array.isArray(journal.envelopes)) fail("INVALID", "invalid replay data");
  const app = await replay(journal.base, journal.envelopes);
  if (canonical(app.snapshot()) !== canonical(project)) fail("INVALID", "replay does not match saved project");
  return app;
}
export function encode(app: Application): string {
  // Snapshot and journal are read synchronously, so they describe one revision.
  const text = canonical({ fileKind: "fractal-session", version: 1, project: app.snapshot(), replay: app.journal() }) + "\n";
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) fail("LIMIT", "project exceeds file size limit");
  return text;
}
export async function loadProject(path: string, migrations?: ReadonlyMap<number, Migration>): Promise<Application> {
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) fail("LIMIT", "invalid project file size/type");
    // Read only the admitted bound even if another process grows the file.
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let count = 0;
    while (count < buffer.length) { const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count); if (!bytesRead) break; count += bytesRead; }
    if (count > MAX_FILE_BYTES) fail("LIMIT", "project exceeds file size limit");
    return decode(buffer.subarray(0, count).toString("utf8"), migrations);
  } finally { await handle.close(); }
}
function cancelled(signal?: AbortSignal) { if (signal?.aborted) fail("CANCELLED", "save cancelled before replacement"); }
export async function saveProject(app: Application, path: string, options: {
  expectedDiskRevision: number | null; signal?: AbortSignal; progress?: (fraction: number) => void;
}): Promise<{ revision: number; durable: boolean }> {
  cancelled(options.signal);
  const text = encode(app), revision = app.snapshot().revision, projectId = app.snapshot().id;
  const parent = await realpath(dirname(path)), target = join(parent, basename(path));
  const lockPath = `${target}.lock`, temporary = join(parent, `.${basename(path)}.${randomUUID()}.tmp`);
  let lock;
  try { lock = await open(lockPath, "wx", 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") fail("BUSY", "project save lock exists; inspect live writers before recovering"); throw e; }
  let created = false;
  try {
    let disk: Application | undefined;
    try {
      if ((await lstat(target)).isSymbolicLink()) fail("INVALID", "refusing symlink project destination");
      disk = await loadProject(target);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if ((disk?.snapshot().revision ?? null) !== options.expectedDiskRevision || (disk && disk.snapshot().id !== projectId)) fail("STALE_DISK", "saved project identity/revision changed");
    cancelled(options.signal); options.progress?.(0.25);
    const file = await open(temporary, "wx", 0o600); created = true;
    try { await file.writeFile(text, "utf8"); await file.sync(); } finally { await file.close(); }
    options.progress?.(0.75); cancelled(options.signal);
    await rename(temporary, target); created = false;
    let durable = false;
    // Replacement is the commit point. A directory-fsync failure reports reduced
    // durability rather than pretending a completed replacement did not happen.
    try { const directory = await open(parent, "r"); try { await directory.sync(); durable = true; } finally { await directory.close(); } } catch { /* Windows/native replay required. */ }
    return { revision, durable };
  } finally {
    if (created) await unlink(temporary);
    await lock.close(); await unlink(lockPath);
  }
}
