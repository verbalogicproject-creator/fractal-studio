// Design-track simulation only. No production schema, engine, filesystem or MCP calls.
export type Source = { id: string; name: string; color: string; route: string; cutoff: number };
export type Pattern = { id: string; name: string; parts: Record<string, number[]> };
export type Clip = { id: string; pattern: string; start: number; length: number };
export type Point = { beat: number; x: number; y: number };
export type Effect = { id: string; name: string };
export type Take = { id: string; target: string; source: string; start: number; length: number; points: Point[] };
export type Document = { revision: number; sources: Source[]; patterns: Pattern[]; clips: Clip[]; fx: Record<string, Effect[]>; takes: Take[]; gains: Record<string, number> };
export type Reference = { repository: 'daw'; path: string; symbol: string };
export type Control = { id: string; label: string; role: string; target: string; capability: string; description: string; references: Reference[] };
export type Interaction = { sequence: number; at: string; control: Control; status: 'committed' | 'observed' | 'cancelled' | 'failed'; before?: unknown; after?: unknown; transaction?: string; revision: number; origin: 'human'; error?: string };
// References name centrally admitted capabilities; they are never executable URLs.
export const capabilities = Object.freeze({
  'workspace.move': 'workspace', 'workspace.resize': 'workspace', 'workspace.minimize': 'workspace', 'workspace.maximize': 'workspace', 'workspace.close': 'workspace', 'workspace.open': 'workspace', 'workspace.layout': 'workspace', 'document.mixer.gain': 'write',
  'context.inspect': 'read', 'context.describe': 'read', 'document.edit': 'write',
  'document.undo': 'write', 'document.pattern.unique': 'write', 'document.clip.repeat': 'write',
  'document.clip.move': 'write', 'document.step.toggle': 'write', 'document.source.route': 'write',
  'document.source.duplicate': 'write', 'document.fx.move': 'write', 'document.param.set': 'write',
  'document.automation.take': 'write', 'document.automation.move': 'write', 'document.automation.duplicate': 'write', 'document.automation.point': 'write',
});
export const controls = new Map<string, Control>();
export function describe(id: string, label: string, target: string, capability: string, role = 'button'): Control {
  if (!Object.hasOwn(capabilities, capability)) throw new Error('Unregistered capability: transport URLs are not control bindings');
  const value = { id, label, target, capability, role, description: 'Workflow-lab binding. Proposed capability; no production API endpoint exists.', references: [
    { repository: 'daw' as const, path: role.startsWith('window-') ? 'prototypes/workflow/src/Desktop.tsx' : 'prototypes/workflow/src/main.tsx', symbol: role.startsWith('window-') ? 'DesktopWindow' : role === 'slider' ? 'ParameterSlider' : role === 'button' ? 'Button' : 'App' },
    { repository: 'daw' as const, path: 'prototypes/workflow/src/model.ts', symbol: capability === 'document.undo' ? 'Store.undo' : capability.startsWith('document.') ? 'Store.command' : 'Store.observe' },
    { repository: 'daw' as const, path: 'prototypes/workflow/test/model.test.ts', symbol: 'workflow contracts' },
    { repository: 'daw' as const, path: 'prototypes/workflow/README.md', symbol: 'Workflow lab' },
  ] };
  const old = controls.get(id);
  if (old && (old.target !== target || old.capability !== capability || old.role !== role)) throw new Error(`Conflicting semantic identity: ${id}`);
  controls.set(id, value);
  return value;
}
export function initialDocument(): Document {
  return { revision: 0, sources: [
    { id: 'kick', name: 'Kick', color: '#d9a574', route: '1', cutoff: 900 },
    { id: 'hat', name: 'Hi-hat', color: '#88b8bb', route: '2', cutoff: 900 },
    { id: 'clap', name: 'Clap', color: '#afa2d0', route: '3', cutoff: 900 },
    { id: 'bass', name: 'Psy Bass', color: '#9fd5af', route: '4', cutoff: 900 },
  ], patterns: [
    { id: 'drums', name: '01 · Drum foundation', parts: { kick: [0, 4, 8, 12], hat: [2, 6, 10, 14], clap: [4, 12] } },
    { id: 'bass', name: '02 · Bass groove', parts: { bass: [1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15] } },
  ], clips: [
    { id: 'clip-1', pattern: 'drums', start: 0, length: 4 }, { id: 'clip-2', pattern: 'drums', start: 4, length: 4 },
    { id: 'clip-3', pattern: 'bass', start: 0, length: 4 }, { id: 'clip-4', pattern: 'bass', start: 4, length: 4 },
  ], fx: Object.fromEntries(Object.entries({ '1': ['EQ', 'Drive'], '2': ['EQ'], '3': ['EQ', 'Reverb'], '4': ['EQ', 'Flanger', 'Compressor'] }).map(([route, names]) => [route, names.map((name, i) => ({ id: `${route}-fx-${i + 1}`, name }))])), takes: [], gains: { master: 0, '1': 0, '2': 0, '3': 0, '4': 0 } };
}
export type Command =
  | { type: 'pattern.unique'; clip: string }
  | { type: 'clip.repeat'; clip: string }
  | { type: 'clip.move'; clip: string; delta: number }
  | { type: 'step.toggle'; pattern: string; source: string; step: number }
  | { type: 'source.route'; source: string; route: string }
  | { type: 'source.duplicate'; source: string }
  | { type: 'fx.move'; route: string; index: number; delta: number }
  | { type: 'param.set'; source: string; value: number }
  | { type: 'mixer.gain'; route: string; value: number }
  | { type: 'automation.take'; source: string; effect: string; start: number; points: Point[] }
  | { type: 'automation.move'; take: string; start: number }
  | { type: 'automation.duplicate'; take: string }
  | { type: 'automation.point'; take: string; index: number; axis: 'x' | 'y'; value: number };
function requireFound<T>(value: T | undefined, description: string): T { if (!value) throw new Error(`Missing ${description}`); return value; }
function nextId(prefix: string, existing: string[]) { let n = 1; while (existing.includes(`${prefix}-${n}`)) n++; return `${prefix}-${n}`; }
function edit(d: Document, c: Command) {
  if (c.type === 'pattern.unique') {
    const clip = requireFound(d.clips.find(x => x.id === c.clip), 'clip');
    const p = structuredClone(requireFound(d.patterns.find(x => x.id === clip.pattern), 'pattern'));
    p.id = nextId('variation', d.patterns.map(x => x.id)); p.name = `${p.name} · variation`; d.patterns.push(p); clip.pattern = p.id;
  } else if (c.type === 'clip.repeat' || c.type === 'clip.move') {
    const clip = requireFound(d.clips.find(x => x.id === c.clip), 'clip');
    if (c.type === 'clip.move') clip.start = Math.max(0, Math.min(16 - clip.length, clip.start + c.delta));
    else {
      const start = clip.start + clip.length;
      if (start + clip.length > 16) throw new Error('The prototype arrangement ends at bar 17.');
      if (d.clips.some(x => x.pattern === clip.pattern && x.start === start)) throw new Error('A linked occurrence already occupies the next slot. Select the last occurrence to extend it.');
      d.clips.push({ ...clip, id: nextId('clip', d.clips.map(x => x.id)), start });
    }
  } else if (c.type === 'step.toggle') {
    if (!Number.isInteger(c.step) || c.step < 0 || c.step > 15) throw new Error('Invalid step');
    requireFound(d.sources.find(x => x.id === c.source), 'source');
    const p = requireFound(d.patterns.find(x => x.id === c.pattern), 'pattern'), part = p.parts[c.source] ?? [];
    p.parts[c.source] = part.includes(c.step) ? part.filter(x => x !== c.step) : [...part, c.step].sort((a,b) => a-b);
  } else if (c.type === 'source.route') {
    if (!d.fx[c.route]) throw new Error('Invalid mixer route');
    requireFound(d.sources.find(x => x.id === c.source), 'source').route = c.route;
  } else if (c.type === 'source.duplicate') {
    const source = requireFound(d.sources.find(x => x.id === c.source), 'source');
    const copy = { ...source, id: nextId(`${source.id}-copy`, d.sources.map(x => x.id)), name: `${source.name} copy` };
    copy.route = nextId('bus', Object.keys(d.fx)); d.fx[copy.route] = d.fx[source.route].map((fx, i) => ({ ...fx, id: `${copy.route}-fx-${i + 1}` })); d.gains[copy.route] = d.gains[source.route]; d.sources.push(copy);
  } else if (c.type === 'fx.move') {
    const chain = requireFound(d.fx[c.route], 'chain'), to = c.index + c.delta;
    if (!chain[c.index] || to < 0 || to >= chain.length) throw new Error('Effect is already at the chain boundary');
    [chain[c.index], chain[to]] = [chain[to], chain[c.index]];
  } else if (c.type === 'mixer.gain') {
    if (!Object.hasOwn(d.gains, c.route) || !Number.isFinite(c.value) || c.value < -60 || c.value > 6) throw new Error('Invalid mixer level');
    d.gains[c.route] = c.value;
  } else if (c.type === 'param.set') {
    if (!Number.isFinite(c.value) || c.value < 100 || c.value > 8000) throw new Error('Cutoff must be100–8000Hz');
    requireFound(d.sources.find(x => x.id === c.source), 'source').cutoff = c.value;
  } else if (c.type === 'automation.take') {
    const source = requireFound(d.sources.find(x => x.id === c.source), 'source');
    const effect = requireFound(d.fx[source.route].find(x => x.id === c.effect && x.name === 'Flanger'), 'XY effect instance');
    if (!c.points.length || c.points.length > 4096 || c.points.some((p,i) => !Number.isFinite(p.beat) || p.beat < 0 || (i > 0 && p.beat < c.points[i-1].beat) || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1)) throw new Error('Invalid paired XY performance');
    const length = Math.max(1, Math.ceil(c.points.at(-1)!.beat / 4));
    if (!Number.isInteger(c.start) || c.start < 0 || c.start + length > 16) throw new Error('Take exceeds the16-bar prototype arrangement');
    d.takes.push({ id: nextId('take', d.takes.map(x => x.id)), target: effect.id, source: c.source, start: c.start, length, points: structuredClone(c.points) });
  } else {
    const take = requireFound(d.takes.find(x => x.id === c.take), 'automation take');
    if (c.type === 'automation.point') {
      if (!Number.isInteger(c.index) || !take.points[c.index] || !['x', 'y'].includes(c.axis) || !Number.isFinite(c.value) || c.value < 0 || c.value > 1) throw new Error('Invalid XY point edit');
      take.points[c.index][c.axis] = c.value;
    } else {
      const start = c.type === 'automation.move' ? c.start : take.start + take.length;
      if (!Number.isInteger(start) || start < 0 || start + take.length > 16) throw new Error('Automation clip exceeds the16-bar arrangement');
      if (c.type === 'automation.move') take.start = start;
      else d.takes.push({ ...structuredClone(take), id: nextId('take', d.takes.map(x => x.id)), start });
    }
  }
}
export class Store {
  document = initialDocument();
  history: Interaction[] = [];
  private undoStack: { document: Document; transaction: string }[] = [];
  private sequence = 0;
  private transactions = 0;
  observe(control: Control, before?: unknown, after?: unknown, status: Interaction['status'] = 'observed', transaction?: string, error?: string) {
    this.history = [...this.history, { sequence: ++this.sequence, at: new Date().toISOString(), control, before, after, status, transaction, error, revision: this.document.revision, origin: 'human' as const }].slice(-8);
  }
  command(control: Control, c: Command, before?: unknown, after?: unknown): boolean {
    try {
      const d = structuredClone(this.document); edit(d, c); d.revision++;
      const transaction = `edit-${++this.transactions}`;
      this.undoStack.push({ document: this.document, transaction }); this.document = d;
      this.observe(control, before, after, 'committed', transaction); return true;
    } catch (error) { this.observe(control, before, before, 'failed', undefined, String(error)); return false; }
  }
  undo(control: Control) {
    const old = this.undoStack.pop();
    if (!old) { this.observe(control, undefined, undefined, 'failed', undefined, 'No musical edits to undo'); return; }
    const revision = this.document.revision + 1; this.document = { ...old.document, revision };
    this.observe(control, old.transaction, 'undone', 'committed', `undo-${old.transaction}`);
  }
  get canUndo() { return this.undoStack.length > 0; }
  context(afterSequence = 0) {
    return { simulated: true, revision: this.document.revision, lastSequence: this.sequence, droppedThrough: Math.max(0, this.sequence - 8), interactions: this.history.filter(x => x.sequence > afterSequence) };
  }
}

export function xyBinding(document: Document, sourceId: string) {
  const source = document.sources.find(s => s.id === sourceId);
  const effect = source && document.fx[source.route]?.find(fx => fx.name === 'Flanger');
  return source && effect ? { source: source.id, route: source.route, effect: effect.id, parameters: ['x', 'y'] as const } : undefined;
}
