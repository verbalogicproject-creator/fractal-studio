import { Application } from "./application.ts";
import { commands, discoverCommands, type CommandName } from "./commands.ts";
import { entities, type Entity, type Project } from "./model.ts";
import { canonical, data, fail, id, num, str, type Json } from "./schema.ts";

export type SourceReference = { repository: string; revision: string; path: string; symbol: string; role: "ui" | "handler" | "dsp" | "test" | "docs" };
export type Control = { id: string; label: string; help: string; role: "parameter" | "action" | "inspection" | "canvas"; actions: CommandName[]; references: SourceReference[] };
export type Binding = { controlId: string; target: Entity; parameterId?: string };
export type Gesture = {
  sequence: number; time: number; sessionId: string; projectId: string; controlId: string;
  targets: Entity[]; origin: "human"; status: "completed" | "click" | "cancelled" | "failed";
  before: Json; after: Json; transactionId: string | null; revision: number;
};
export function validReference(ref: SourceReference) {
  id.parse(ref.repository); str("^[a-f0-9]{40}$", 40).parse(ref.revision);
  if (!ref.path || ref.path.split("/").some(p => !p || p === "." || p === "..") || /[\\:\x00]/.test(ref.path) || !ref.symbol) fail("INVALID", "invalid source reference");
  if (!["ui", "handler", "dsp", "test", "docs"].includes(ref.role)) fail("INVALID", "invalid source reference role");
}
export function targetActions(app: Application, target: Entity, expectedRevision: number) {
  const p = app.snapshot();
  if (expectedRevision !== p.revision) fail("STALE_REVISION", "context revision changed");
  if (entities(p).get(target.id) !== target.kind) fail("MISSING", "context target no longer exists");
  return discoverCommands().map(action => {
    const scopeMatches = action.target === target.kind;
    let reason = scopeMatches ? "" : "action requires another target kind";
    if (scopeMatches && action.name === "pattern.make_unique" && p.placements.find(c => c.id === target.id)?.kind !== "pattern") reason = "requires a note-pattern placement";
    if (scopeMatches && ["audio.fx", "audio.route", "audio.fade", "audio.stretch"].includes(action.name)) {
      const clip = p.placements.find(item => item.id === target.id);
      if (!clip || !("audio" in clip)) reason = "requires a routed Playlist WAV";
    }
    if (scopeMatches && action.name === "automation.make_unique" && p.placements.find(c => c.id === target.id)?.kind !== "automation") reason = "requires an automation placement";
    if (scopeMatches && action.name === "mixer.route" && p.mixers.find(m => m.id === target.id)?.kind === "master") reason = "master cannot route onward";
    if (scopeMatches && action.name === "source.duplicate_sound") {
      const source = p.sources.find(s => s.id === target.id)!;
      if (p.mixers.find(m => m.id === source.mixerId)?.kind !== "channel") reason = "requires a channel mixer";
    }
    return { ...action, available: !reason, reason, target, revision: p.revision };
  });
}
export class Context {
  #app: Application;
  #session: string;
  #controls = new Map<string, Control>();
  #bindings = new Map<string, Binding>();
  #selected: Entity[] = [];
  #focus = "";
  #range = { start: 0, end: 0 };
  #sequence = 0;
  #recent: Gesture[] = [];
  #active: { controlId: string; targets: Entity[]; before: Json; revision: number } | null = null;
  #listeners = new Set<() => void>();
  constructor(app: Application, sessionId: string) { this.#app = app; this.#session = id.parse(sessionId); }
  owns(app: Application) { return this.#app === app; }
  subscribe(listener: () => void) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #notify() { for (const listener of this.#listeners) { try { listener(); } catch { /* read-only observer cannot roll back human context */ } } }
  register(control: Control) {
    id.parse(control.id);
    if (this.#controls.has(control.id)) fail("CONFLICT", "duplicate semantic control identity");
    if (this.#controls.size >= 4096 || control.references.length > 16) fail("LIMIT", "semantic registry bound exceeded");
    str().parse(control.label); str(undefined, 2048).parse(control.help);
    if (!["parameter", "action", "inspection", "canvas"].includes(control.role) || !control.label || !control.help) fail("INVALID", "control needs role/label/help");
    if (new Set(control.actions).size !== control.actions.length || control.actions.some(a => !Object.hasOwn(commands, a))) fail("INVALID", "invalid action capability binding");
    for (const ref of control.references) validReference(ref);
    this.#controls.set(control.id, structuredClone(control));
    this.#notify();
  }
  unregister(controlId: string): void {
    this.#controls.delete(controlId); this.#bindings.delete(controlId);
    if (this.#active?.controlId === controlId) this.#active = null;
    this.#notify();
  }
  bind(binding: Binding, expectedRevision: number) {
    this.#control(binding.controlId); this.#target(binding.target, expectedRevision);
    if (binding.parameterId !== undefined) { id.parse(binding.parameterId); if (binding.target.kind !== "instance") fail("INVALID", "parameter binding needs module instance"); }
    this.#bindings.set(binding.controlId, structuredClone(binding));
    this.#notify();
  }
  coverage(meaningfulIds: string[]) {
    if (meaningfulIds.length !== new Set(meaningfulIds).size) fail("INVALID", "duplicate rendered semantic identities");
    return meaningfulIds.map(key => ({ id: key, registered: this.#controls.has(key), bound: this.#bindings.has(key) }));
  }
  assertCoverage(meaningfulIds: string[]) {
    const gaps = this.coverage(meaningfulIds).filter(c => !c.registered || !c.bound);
    if (gaps.length) fail("INVALID", `unexplained semantic coverage gaps: ${gaps.map(c => c.id).join(", ")}`);
  }
  describe(key: string) {
    const definition = this.#control(key), binding = this.#bindings.get(key);
    const p = this.#app.snapshot(), available = !!binding && entities(p).get(binding.target.id) === binding.target.kind;
    let base: Json = null;
    if (available && binding!.parameterId) {
      const module = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)].find(m => m.id === binding!.target.id);
      if (module?.state && !Array.isArray(module.state) && typeof module.state === "object") {
        const values = module.state.sdkVersion === 1 ? module.state.params : module.state;
        if (values && typeof values === "object" && !Array.isArray(values)) base = values[binding!.parameterId] ?? null;
      }
    }
    return structuredClone({ definition, binding: binding ?? null, revision: p.revision, available, reason: available ? "" : "unbound or stale target", base,
      applied: { available: false, reason: "engine is not connected in Phase2" }, actions: available ? targetActions(this.#app, binding!.target, p.revision).filter(a => definition.actions.includes(a.name as CommandName)) : [] });
  }
  workspace(value: { selected: Entity[]; focus: string; range: { start: number; end: number } }, expectedRevision: number) {
    if (value.selected.length > 256) fail("LIMIT", "selection exceeds context bound");
    for (const target of value.selected) this.#target(target, expectedRevision);
    if (expectedRevision !== this.#app.snapshot().revision) fail("STALE_REVISION", "workspace revision changed");
    str().parse(value.focus); num(0).parse(value.range.start); num(value.range.start).parse(value.range.end);
    this.#selected = structuredClone(value.selected); this.#focus = value.focus; this.#range = structuredClone(value.range);
    this.#notify();
  }
  begin(controlId: string, before: unknown, expectedRevision: number) {
    if (this.#active) fail("BUSY", "a human gesture is already active");
    const description = this.describe(controlId);
    if (!description.available || !description.binding) fail("MISSING", "gesture target unavailable");
    this.#target(description.binding.target, expectedRevision);
    this.#active = { controlId, targets: [description.binding.target], before: data(before), revision: expectedRevision };
    this.#notify();
  }
  complete(status: Gesture["status"], after: unknown, time: number, transactionId: string | null = null) {
    if (!["completed", "click", "cancelled", "failed"].includes(status)) fail("INVALID", "invalid gesture status");
    const active = this.#active ?? fail("UNAVAILABLE", "no active human gesture");
    num(0).parse(time);
    const next = data(after);
    if (status === "click" && (transactionId !== null || canonical(next) !== canonical(active.before))) fail("INVALID", "click cannot invent an edit");
    if (status === "cancelled" || status === "failed") {
      if (transactionId !== null) fail("INVALID", "failed/cancelled gesture cannot claim a committed edit");
    }
    if (status === "completed") {
      const receipt = transactionId ? this.#app.transaction(transactionId) : undefined;
      if (!receipt || receipt.fromRevision < active.revision || !receipt.commandTypes.some(type => this.#control(active.controlId).actions.includes(type as CommandName)) || !active.targets.some(target => receipt.affected.some(a => a.id === target.id && a.kind === target.kind))) fail("INVALID", "gesture needs its actual affected-object transaction");
    }
    const entry: Gesture = { ...active, sequence: ++this.#sequence, time, sessionId: this.#session, projectId: this.#app.snapshot().id, origin: "human", status, after: next, transactionId };
    this.#recent.push(entry); if (this.#recent.length > 8) this.#recent.shift(); this.#active = null;
    this.#notify();
    return structuredClone(entry);
  }
  read() {
    const p = this.#app.snapshot(), live = entities(p);
    const annotate = (t: Entity) => ({ ...t, available: live.get(t.id) === t.kind });
    return structuredClone({ sessionId: this.#session, projectId: p.id, revision: p.revision,
      selection: this.#selected.map(annotate), focus: this.#focus, range: this.#range,
      active: this.#active ? { ...this.#active, targets: this.#active.targets.map(annotate) } : null, recent: this.#recent.map(g => ({ ...g, targets: g.targets.map(annotate) })),
      dropped: Math.max(0, this.#sequence - 8), firstSequence: this.#recent[0]?.sequence ?? null });
  }
  #control(key: string) { return this.#controls.get(key) ?? fail("MISSING", "semantic control not registered"); }
  #target(target: Entity, expectedRevision: number) {
    const p = this.#app.snapshot();
    if (p.revision !== expectedRevision) fail("STALE_REVISION", "semantic target revision changed");
    if (entities(p).get(target.id) !== target.kind) fail("MISSING", "semantic target unavailable");
  }
}
