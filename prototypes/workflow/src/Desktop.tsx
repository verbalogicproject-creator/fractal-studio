import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createLayout, fitLayout, fitRect, focusWindow, restoreLayout, setWindowOpen, setWindowRect, toggleMaximize, type Layout, type Preset, type Rect, type Room, type WindowId } from './desktop.ts';
import { describe, type Control, type Interaction } from './model.ts';

export const EDITORS: { id: WindowId; name: string; icon: string; hint: string }[] = [
  { id: 'playlist', name: 'Playlist', icon: 'playlist', hint: 'Arrangement' },
  { id: 'rack', name: 'Channel rack', icon: 'rack', hint: 'Patterns & sources' },
  { id: 'piano', name: 'Piano roll', icon: 'piano', hint: 'Notes' },
  { id: 'mixer', name: 'Mixer', icon: 'mixer', hint: 'Routing & inserts' },
  { id: 'automation', name: 'Automation', icon: 'automation', hint: 'XY performance' },
  { id: 'context', name: 'Context', icon: 'context', hint: 'Recent interactions' },
];
const KEY = 'fractal.workflow.desktop.v1';
type DesktopValue = { layout: Layout; presetName: Preset | "custom"; room: Room; canvas: React.RefObject<HTMLDivElement | null>; storage: boolean; focus: (id: WindowId) => void; open: (id: WindowId) => void; close: (id: WindowId) => void; resize: (id: WindowId, rect: Rect) => void; maximize: (id: WindowId) => void; preset: (preset: Preset) => void };
const DesktopContext = createContext<DesktopValue | null>(null);
export const useDesktop = () => useContext(DesktopContext)!;
export function DesktopProvider({ children, persistence }: {
  children: ReactNode; persistence?: { initial: unknown; save: (layout: Layout) => Promise<void> };
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const initial = useRef<unknown>(null);
  const [storage, setStorage] = useState(true);
  const [presetName, setPresetName] = useState<Preset | "custom">("arrange");
  const [room, setRoom] = useState<Room>({ width: Math.max(280, innerWidth - (innerWidth > 1000 ? 208 : 56)), height: Math.max(300, innerHeight - 132) });
  const [layout, setLayout] = useState(() => {
    try {
      if (persistence) initial.current = persistence.initial;
      else { const saved = localStorage.getItem(KEY); initial.current = saved ? JSON.parse(saved) : null; }
    }
    catch { initial.current = null; }
    if (initial.current) setPresetName("custom");
    return initial.current ? restoreLayout(initial.current, room) : createLayout(room);
  });
  useLayoutEffect(() => {
    if (!canvas.current) return;
    let first = true;
    const measure = () => {
      const element = canvas.current; if (!element) return;
      const r = element.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const next = { width: r.width, height: r.height };
      setRoom(next);
      if (first) setLayout(initial.current ? restoreLayout(initial.current, next) : createLayout(next));
      else setLayout(old => fitLayout(old, next));
      first = false;
    };
    measure(); const observer = new ResizeObserver(measure); observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const timer = setTimeout(async () => {
      try {
        if (persistence) await persistence.save(layout);
        else localStorage.setItem(KEY, JSON.stringify(layout));
        setStorage(true);
      } catch { setStorage(false); }
    }, 300);
    return () => clearTimeout(timer);
  }, [layout, persistence]);
  const value: DesktopValue = { layout, presetName, room, canvas, storage,
    focus: id => setLayout(old => focusWindow(old, id)), open: id => { setPresetName("custom"); setLayout(old => setWindowOpen(old, id, true)); },
    close: id => { setPresetName("custom"); setLayout(old => setWindowOpen(old, id, false)); }, resize: (id, rect) => { setPresetName("custom"); setLayout(old => setWindowRect(old, id, rect, room)); },
    maximize: id => { setPresetName("custom"); setLayout(old => toggleMaximize(old, id, room)); }, preset: preset => { setPresetName(preset); setLayout(createLayout(room, preset)); },
  };
  return <DesktopContext.Provider value={value}>{children}</DesktopContext.Provider>;
}
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    playlist: <><path d="M3 3h14v14H3zM6 3v14M6 7h11M6 11h11M6 15h11"/><path d="M8 5h4M10 9h5M8 13h3" strokeWidth="2"/></>,
    rack: <><path d="M3 4h14v4H3zM3 12h14v4H3zM7 4v4M11 4v4M15 4v4M7 12v4M11 12v4M15 12v4"/></>,
    piano: <><path d="M3 3h14v14H3zM7 10v7M11 10v7M15 10v7"/><path d="M6 3v7h2V3M10 3v7h2V3M14 3v7h2V3"/></>,
    mixer: <><path d="M5 3v14M10 3v14M15 3v14M3 8h4M8 13h4M13 6h4" strokeWidth="1.8"/></>,
    automation: <><path d="M3 15V4M3 15h14M4 12l4-5 4 3 5-6"/><circle cx="8" cy="7" r="1.5"/><circle cx="12" cy="10" r="1.5"/></>,
    context: <><path d="M4 4h12v10h-7l-4 3v-3H4zM7 7h6M7 10h4"/></>,
    close: <path d="M5 5l10 10M15 5L5 15"/>, maximize: <path d="M4 4h12v12H4z"/>, restore: <path d="M7 4h9v9M4 7h9v9H4z"/>, minimize: <path d="M4 13h12"/>,
    resize: <path d="M8 16l8-8M12 16l4-4"/>, browser: <path d="M3 4h6l2 3h6v10H3z"/>, reset: <path d="M4 7a6 6 0 1 1 0 7M4 3v5h5"/>,
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">{paths[name] ?? paths.context}</svg>;
}
export type WorkspaceObserver = (meta: Control, before?: unknown, after?: unknown, status?: Interaction['status']) => void;
export function DesktopWindow({ id, children, subtitle, busy = false, onInteraction }: { id: WindowId; children: ReactNode; subtitle?: string; busy?: boolean; onInteraction: WorkspaceObserver }) {
  const desktop = useDesktop(), state = desktop.layout.windows[id], editor = EDITORS.find(e => e.id === id)!;
  const frame = useRef<HTMLElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; before: Rect; after: Rect; resize: boolean } | null>(null);
  const moveMeta = describe(`window.move.${id}`, `Move ${editor.name} window`, `workspace/${id}`, 'workspace.move', 'window-move');
  const sizeMeta = describe(`window.resize.${id}`, `Resize ${editor.name} window`, `workspace/${id}`, 'workspace.resize', 'window-resize');
  function paint(rect: Rect) {
    if (!frame.current) return;
    Object.assign(frame.current.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  }
  function begin(event: React.PointerEvent, resize: boolean) {
    if (event.button !== 0 || state.mode === 'maximized') return;
    event.preventDefault(); (event.currentTarget as HTMLElement).focus({ preventScroll: true }); event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, before: { ...state.rect }, after: { ...state.rect }, resize };
  }
  function motion(event: React.PointerEvent) {
    const p = pointer.current; if (!p || event.pointerId !== p.id) return;
    const dx = event.clientX - p.x, dy = event.clientY - p.y;
    p.after = fitRect(p.resize ? { ...p.before, width: p.before.width + dx, height: p.before.height + dy } : { ...p.before, x: p.before.x + dx, y: p.before.y + dy }, desktop.room);
    paint(p.after); // Transient geometry only; no render, persistence or song writes per move.
  }
  function finish(cancelled = false) {
    const p = pointer.current; if (!p) return;
    pointer.current = null;
    const after = cancelled ? fitRect(p.before, desktop.room) : p.after;
    paint(after); desktop.resize(id, after);
    onInteraction(p.resize ? sizeMeta : moveMeta, p.before, after, cancelled ? 'cancelled' : 'observed');
  }
  function keyboard(event: React.KeyboardEvent, resize: boolean) {
    if (event.key === 'Escape' && pointer.current) { event.preventDefault(); finish(true); return; }
    if (!event.key.startsWith('Arrow') || state.mode === 'maximized') return;
    event.preventDefault();
    const dx = event.key === 'ArrowRight' ? 12 : event.key === 'ArrowLeft' ? -12 : 0, dy = event.key === 'ArrowDown' ? 12 : event.key === 'ArrowUp' ? -12 : 0;
    const after = fitRect(resize ? { ...state.rect, width: state.rect.width + dx, height: state.rect.height + dy } : { ...state.rect, x: state.rect.x + dx, y: state.rect.y + dy }, desktop.room);
    desktop.resize(id, after); onInteraction(resize ? sizeMeta : moveMeta, state.rect, after);
  }
  if (!state.open) return null;
  const focused = state.z === Math.max(...Object.values(desktop.layout.windows).filter(w => w.open).map(w => w.z));
  const command = (operation: 'minimize' | 'maximize' | 'close') => {
    const meta = describe(`window.${operation}.${id}`, `${operation === 'maximize' && state.mode === 'maximized' ? 'Restore' : operation[0].toUpperCase() + operation.slice(1)} ${editor.name} window`, `workspace/${id}`, `workspace.${operation}`, 'window-button');
    return <button type="button" aria-label={meta.label} data-control-id={meta.id} title={busy && operation !== "maximize" ? "Stop capture or preview before hiding this editor" : meta.label} disabled={busy && operation !== 'maximize'} onClick={() => { if (operation === 'maximize') desktop.maximize(id); else desktop.close(id); onInteraction(meta); }}><Icon name={operation === 'maximize' && state.mode === 'maximized' ? 'restore' : operation}/></button>;
  };
  return <section ref={frame} className={`desktop-window ${focused ? 'window-focused' : ''} window-${id}`} data-window-id={id} role="region" aria-label={`${editor.name} window`} onPointerDownCapture={() => desktop.focus(id)} onFocusCapture={() => { if (!focused) desktop.focus(id); }} style={{ left: state.rect.x, top: state.rect.y, width: state.rect.width, height: state.rect.height, zIndex: state.z }}>
    <header className="window-titlebar"><div className="window-grip" role="button" tabIndex={0} data-control-id={moveMeta.id} aria-label={moveMeta.label} title="Drag to move · arrows to move · double-click to maximize" onPointerDown={e => begin(e, false)} onPointerMove={motion} onPointerUp={() => finish()} onPointerCancel={() => finish(true)} onKeyDown={e => keyboard(e, false)} onDoubleClick={() => { desktop.maximize(id); onInteraction(describe(`window.maximize.${id}`, `Maximize ${editor.name} window`, `workspace/${id}`, 'workspace.maximize', 'window-button')); }}><Icon name={editor.icon}/><strong>{editor.name}</strong><span>{subtitle ?? editor.hint}</span></div><div className="window-actions">{command('minimize')}{command('maximize')}{command('close')}</div></header>
    <div className="window-content">{children}</div>
    {state.mode !== 'maximized' && <div className="window-resize" role="button" tabIndex={0} data-control-id={sizeMeta.id} aria-label={sizeMeta.label} title="Drag or use arrows to resize" onPointerDown={e => begin(e, true)} onPointerMove={motion} onPointerUp={() => finish()} onPointerCancel={() => finish(true)} onKeyDown={e => keyboard(e, true)}><Icon name="resize"/></div>}
  </section>;
}
