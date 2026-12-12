import { canonical, choice, ContractError, fail, id, num, object, str, array } from "./schema.ts";
import { entities, validateProject, type Entity, type Project } from "./model.ts";
import { applyCommand, commandSchema, discoverCommands, discoverQueries, discoverActions, type Command } from "./commands.ts";

export type Envelope = { projectId: string; expectedRevision: number; key: string; label: string; operation: "edit" | "undo" | "redo"; commands: Command[] };
export const envelopeSchema = object({ projectId: id, expectedRevision: num(0, Number.MAX_SAFE_INTEGER, true), key: id, label: str(), operation: choice("edit", "undo", "redo"), commands: array(commandSchema, 128) });
export function parseEnvelope(value: unknown): Envelope {
  const e = envelopeSchema.parse(value);
  if (!["edit", "undo", "redo"].includes(e.operation) || (e.operation === "edit" ? !e.commands.length : !!e.commands.length)) fail("INVALID", "invalid edit/history operation");
  return e as Envelope;
}
export interface Receipt {
  projectId: string; transactionId: string; fromRevision: number; revision: number;
  label: string; operation: Envelope["operation"]; preview: boolean;
  commandTypes: string[];
  affected: (Entity & { change: "added" | "changed" | "removed" })[];
}
export interface ModuleAuthority { validateEdit(before: Project, after: Project, commands: readonly Command[]): void }
type History = { before: Project; after: Project; transactionId: string };
function records(p: Project): Map<string, unknown> {
  const result = new Map<string, unknown>([[p.id, p]]);
  for (const values of [p.sources, p.patterns, p.lanes, p.placements, p.mixers, p.automation, p.media, p.sections, p.connections, p.sources.map(s => s.instrument), p.mixers.flatMap(m => m.inserts), p.mixers.flatMap(m => m.sends), p.patterns.flatMap(x => x.notes)]) for (const item of values) result.set(item.id, item);
  return result;
}
function affected(before: Project, after: Project): Receipt["affected"] {
  const a = records(before), b = records(after), kinds = new Map([...entities(before), ...entities(after)]);
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap(key => {
    if (a.has(key) && b.has(key) && canonical(a.get(key)) === canonical(b.get(key))) return [];
    return [{ kind: kinds.get(key)!, id: key, change: !a.has(key) ? "added" as const : !b.has(key) ? "removed" as const : "changed" as const }];
  });
}
// One instance is the write authority for a project. All transport adapters must
// share it. Snapshots and notifications are copies; consumers cannot mutate it.
export class Application {
  #project: Project;
  #queue: Promise<unknown> = Promise.resolve();
  #undo: History[] = [];
  #redo: History[] = [];
  #keys = new Map<string, { fingerprint: string; receipt: Receipt }>();
  #listeners = new Set<(receipt: Receipt) => void>();
  #journal: Envelope[] = [];
  #base: Project;
  #historyDropped = 0;
  #observerFailures = 0;
  #moduleAuthority?: ModuleAuthority;
  #restoring = false;
  constructor(value: unknown, moduleAuthority?: ModuleAuthority) { this.#project = validateProject(value); this.#base = structuredClone(this.#project); this.#moduleAuthority = moduleAuthority; }
  static async restore(base: unknown, envelopes: unknown[]): Promise<Application> {
    if (envelopes.length > 4096) fail("LIMIT", "replay exceeds session limit");
    const app = new Application(base); app.#restoring = true;
    try { for (const e of envelopes) await app.execute(e); } finally { app.#restoring = false; }
    return app;
  }
  // Attach host-owned definitions after deterministic archive verification.
  // This never rewrites saved pins/base values or reinterprets old journal entries.
  attachModuleAuthority(authority: ModuleAuthority): void { this.#moduleAuthority = authority; }
  snapshot(): Project { return structuredClone(this.#project); }
  transaction(transactionId: string): Receipt | undefined {
    const found = [...this.#keys.values()].find(x => x.receipt.transactionId === transactionId);
    return found ? structuredClone(found.receipt) : undefined;
  }
  subscribe(listener: (receipt: Receipt) => void) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  capabilities() { return { commands: discoverCommands(), actions: discoverActions(), history: ["undo", "redo"], limits: { commandsPerBatch: 128, sessionTransactions: 4096, undo: 256 }, queries: discoverQueries() }; }
  history() { return { undo: this.#undo.map(x => x.transactionId), redo: this.#redo.map(x => x.transactionId), dropped: this.#historyDropped, observerFailures: this.#observerFailures }; }
  journal() { return { base: structuredClone(this.#base), envelopes: structuredClone(this.#journal) }; }
  execute(value: unknown, preview = false): Promise<Receipt> {
    // Parse/clone at call time: a caller cannot alter an already queued request.
    let envelope: Envelope;
    try { envelope = parseEnvelope(value); } catch (error) { return Promise.reject(error); }
    const request = this.#queue.then(() => this.#execute(envelope, preview));
    this.#queue = request.catch(() => undefined);
    return request;
  }
  #execute(e: Envelope, preview: boolean): Receipt {
    const p = this.#project;
    if (e.projectId !== p.id) fail("MISSING", "wrong project identity");
    const fingerprint = canonical(e), previous = this.#keys.get(e.key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail("IDEMPOTENCY_REUSE", "key already belongs to a different request");
      return { ...structuredClone(previous.receipt), preview };
    }
    if (e.expectedRevision !== p.revision) fail("STALE_REVISION", `expected ${e.expectedRevision}, current ${p.revision}`);
    if (!preview && this.#keys.size >= 4096) fail("LIMIT", "journal transaction limit; an explicit host checkpoint is required");
    let candidate: Project;
    if (e.operation === "edit") {
      candidate = structuredClone(p);
      for (const command of e.commands) applyCommand(candidate, command);
    } else {
      const entry = (e.operation === "undo" ? this.#undo : this.#redo).at(-1) ?? fail("UNAVAILABLE", `nothing to ${e.operation}`);
      candidate = structuredClone(e.operation === "undo" ? entry.before : entry.after);
    }
    candidate.revision = p.revision + 1;
    candidate = validateProject(candidate);
    if (e.operation === "edit" && !this.#restoring) {
      const modules = (project: Project) => [...project.sources.map(s => s.instrument), ...project.mixers.flatMap(m => m.inserts)];
      const pinned = (m: ReturnType<typeof modules>[number]) => m.state && typeof m.state === "object" && !Array.isArray(m.state) && m.state.sdkVersion === 1;
      const oldModules = new Map(modules(p).map(m => [m.id, m]));
      const changedPinned = modules(candidate).some(m => pinned(m) && canonical(oldModules.get(m.id) ?? null) !== canonical(m));
      const pinnedTargets = new Set(modules(candidate).filter(pinned).map(m => m.id));
      const changedPorts = canonical(p.automation) !== canonical(candidate.automation) && candidate.automation.some(a => a.targets.some(t => pinnedTargets.has(t.instanceId))) || canonical(p.connections) !== canonical(candidate.connections) && candidate.connections.some(c => pinnedTargets.has(c.source.instanceId) || pinnedTargets.has(c.target.instanceId));
      if (this.#moduleAuthority) {
        try { this.#moduleAuthority.validateEdit(p, candidate, e.commands); }
        catch (error) {
          if (error instanceof Error && "code" in error && error.code === "MODULE_INVALID") fail("MODULE_INVALID", error.message);
          throw error;
        }
      }
      else if (e.commands.some(c => c.type === "instance.parameters") || changedPinned || changedPorts) fail("UNAVAILABLE", "module edits require an injected definition authority");
    }
    const receipt: Receipt = { projectId: p.id, transactionId: `${p.id}/${e.key}`, fromRevision: p.revision, revision: candidate.revision, label: e.label, operation: e.operation, preview, commandTypes: e.commands.map(c => c.type), affected: affected(p, candidate) };
    if (preview) return receipt;
    // No await occurs between validation and publication. Notifications are
    // advisory; an observer exception must not turn a committed edit into failure.
    if (e.operation === "edit") {
      this.#undo.push({ before: p, after: candidate, transactionId: receipt.transactionId }); this.#redo = [];
      if (this.#undo.length > 256) { this.#undo.shift(); this.#historyDropped++; }
    } else if (e.operation === "undo") this.#redo.push(this.#undo.pop()!);
    else this.#undo.push(this.#redo.pop()!);
    this.#project = candidate;
    this.#keys.set(e.key, { fingerprint, receipt: structuredClone(receipt) });
    this.#journal.push(structuredClone(e));
    for (const listener of this.#listeners) { try { listener(structuredClone(receipt)); } catch { this.#observerFailures++; } }
    return receipt;
  }
}
export async function replay(base: unknown, envelopes: unknown[]): Promise<Application> {
  return Application.restore(base, envelopes);
}
export function errorData(error: unknown) {
  return error instanceof ContractError ? { code: error.code, message: error.message } : { code: "INTERNAL", message: "operation failed" };
}
