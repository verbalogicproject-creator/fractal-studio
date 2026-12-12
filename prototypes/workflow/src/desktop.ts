export type WindowId = 'playlist' | 'rack' | 'piano' | 'mixer' | 'automation' | 'context';
export type Room = { width: number; height: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type WindowState = { rect: Rect; restoreRect: Rect | null; mode: 'normal' | 'maximized'; open: boolean; z: number };
export type Layout = { version: 1; windows: Record<WindowId, WindowState> };
export type Preset = 'arrange' | 'compose' | 'mix';

export const WINDOW_IDS: readonly WindowId[] = Object.freeze(['playlist', 'rack', 'piano', 'mixer', 'automation', 'context']);

const DEFAULT_ROOM: Room = { width: 1200, height: 800 };
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPosNum = (v: unknown): v is number => isFiniteNum(v) && v > 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v)) + 0;

function safeRoom(room: Room): Room {
  return room != null && typeof room === 'object' && isPosNum(room.width) && isPosNum(room.height)
    ? { width: room.width, height: room.height }
    : { ...DEFAULT_ROOM };
}

function maxRect(room: Room): Rect {
  const m = room.width >= 32 && room.height >= 32 ? 8 : 0;
  return { x: m, y: m, width: room.width - m * 2, height: room.height - m * 2 };
}

function cloneWindow(w: WindowState): WindowState {
  return { rect: { ...w.rect }, restoreRect: w.restoreRect ? { ...w.restoreRect } : null, mode: w.mode, open: w.open, z: w.z };
}

function mapWindows(
  windows: Record<WindowId, WindowState>,
  fn: (id: WindowId, w: WindowState) => WindowState,
): Record<WindowId, WindowState> {
  const next = {} as Record<WindowId, WindowState>;
  for (const id of WINDOW_IDS) next[id] = fn(id, cloneWindow(windows[id]));
  return next;
}

function normalizeZ(windows: Record<WindowId, WindowState>, topId?: WindowId): Record<WindowId, WindowState> {
  const order = [...WINDOW_IDS].sort((a, b) => {
    if (a === b) return 0;
    if (a === topId) return 1;
    if (b === topId) return -1;
    if (windows[a].z !== windows[b].z) return windows[a].z < windows[b].z ? -1 : 1;
    return WINDOW_IDS.indexOf(a) - WINDOW_IDS.indexOf(b);
  });
  const rank = {} as Record<WindowId, number>;
  order.forEach((id, idx) => { rank[id] = idx + 1; });
  return mapWindows(windows, (id, w) => ({ ...w, z: rank[id] }));
}

export function fitRect(rect: Rect, room: Room): Rect {
  const r = safeRoom(room);
  const b = maxRect(r);
  const minW = Math.min(300, b.width);
  const minH = Math.min(160, b.height);
  const ok = rect != null && typeof rect === 'object';
  const width = clamp(ok && isPosNum(rect.width) ? rect.width : minW, minW, b.width);
  const height = clamp(ok && isPosNum(rect.height) ? rect.height : minH, minH, b.height);
  return {
    x: clamp(ok && isFiniteNum(rect.x) ? rect.x : b.x, b.x, b.x + b.width - width),
    y: clamp(ok && isFiniteNum(rect.y) ? rect.y : b.y, b.y, b.y + b.height - height),
    width,
    height,
  };
}

function centered(r: Room, width: number, height: number): Rect {
  return fitRect({ x: Math.round((r.width - width) / 2), y: Math.round((r.height - height) / 2), width, height }, r);
}

function presetRects(r: Room, preset: Preset): Record<WindowId, Rect> {
  const base: Record<WindowId, Rect> = {
    playlist: fitRect({ x: 16, y: 16, width: r.width - 32, height: Math.round(r.height * 0.43) }, r),
    rack: fitRect({ x: 16, y: Math.round(r.height * 0.46), width: Math.round(r.width * 0.46), height: Math.round(r.height * 0.26) }, r),
    mixer: fitRect({ x: 16, y: Math.round(r.height * 0.75), width: Math.round(r.width * 0.46), height: Math.round(r.height * 0.23) }, r),
    piano: fitRect({ x: Math.round(r.width * 0.49), y: Math.round(r.height * 0.46), width: Math.round(r.width * 0.49), height: Math.round(r.height * 0.52) }, r),
    automation: centered(r, 760, 520),
    context: centered(r, 440, 600),
  };
  if (preset === 'compose') {
    return {
      ...base,
      rack: fitRect({ x: 16, y: 16, width: Math.round(r.width * 0.29), height: Math.round(r.height * 0.55) }, r),
      piano: fitRect({ x: Math.round(r.width * 0.32), y: 16, width: Math.round(r.width * 0.66), height: Math.round(r.height * 0.55) }, r),
      mixer: fitRect({ x: 16, y: Math.round(r.height * 0.6), width: Math.round(r.width * 0.46), height: Math.round(r.height * 0.38) }, r),
      playlist: fitRect({ x: Math.round(r.width * 0.5), y: Math.round(r.height * 0.6), width: Math.round(r.width * 0.48), height: Math.round(r.height * 0.38) }, r),
    };
  }
  if (preset === 'mix') {
    const x = Math.round(r.width * 0.05);
    const width = Math.round(r.width * 0.9);
    return {
      ...base,
      mixer: fitRect({ x, y: 16, width, height: Math.round(r.height * 0.75) }, r),
      playlist: fitRect({ x, y: Math.round(r.height * 0.79), width, height: Math.round(r.height * 0.2) }, r),
    };
  }
  return base;
}

export function createLayout(room: Room, preset: Preset = 'arrange'): Layout {
  const r = safeRoom(room);
  const p: Preset = preset === 'compose' || preset === 'mix' ? preset : 'arrange';
  const rects = presetRects(r, p);
  const openSet = new Set<WindowId>(p === 'mix' ? ['mixer', 'playlist'] : ['playlist', 'rack', 'piano', 'mixer']);
  const zOrder: WindowId[] = p === 'compose'
    ? ['automation', 'context', 'playlist', 'mixer', 'rack', 'piano']
    : p === 'mix'
      ? ['automation', 'context', 'rack', 'piano', 'playlist', 'mixer']
      : ['automation', 'context', 'rack', 'mixer', 'piano', 'playlist'];
  const windows = {} as Record<WindowId, WindowState>;
  for (const id of WINDOW_IDS) {
    windows[id] = { rect: rects[id], restoreRect: null, mode: 'normal', open: openSet.has(id), z: zOrder.indexOf(id) + 1 };
  }
  return { version: 1, windows };
}

function isValidRect(v: unknown): v is Rect {
  return isRecord(v) && isFiniteNum(v.x) && isFiniteNum(v.y) && isPosNum(v.width) && isPosNum(v.height);
}

export function restoreLayout(value: unknown, room: Room): Layout {
  const r = safeRoom(room);
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.windows)) return createLayout(r, 'arrange');
  const rawWindows = value.windows;
  if (Object.keys(rawWindows).length !== WINDOW_IDS.length) return createLayout(r, 'arrange');
  const full = maxRect(r);
  const windows = {} as Record<WindowId, WindowState>;
  for (const id of WINDOW_IDS) {
    if (!Object.prototype.hasOwnProperty.call(rawWindows, id)) return createLayout(r, 'arrange');
    const raw = rawWindows[id];
    if (
      !isRecord(raw) ||
      !isValidRect(raw.rect) ||
      (raw.restoreRect !== null && !isValidRect(raw.restoreRect)) ||
      (raw.mode !== 'normal' && raw.mode !== 'maximized') ||
      (raw.mode === 'normal' && raw.restoreRect !== null) ||
      (raw.mode === 'maximized' && raw.restoreRect === null) ||
      typeof raw.open !== 'boolean' ||
      !isFiniteNum(raw.z)
    ) {
      return createLayout(r, 'arrange');
    }
    windows[id] = {
      rect: raw.mode === 'maximized' ? { ...full } : fitRect(raw.rect, r),
      restoreRect: raw.restoreRect ? fitRect(raw.restoreRect, r) : null,
      mode: raw.mode,
      open: raw.open,
      z: raw.z,
    };
  }
  return { version: 1, windows: normalizeZ(windows) };
}

export function focusWindow(layout: Layout, id: WindowId): Layout {
  return { version: 1, windows: normalizeZ(layout.windows, id) };
}

export function setWindowRect(layout: Layout, id: WindowId, rect: Rect, room: Room): Layout {
  if (layout.windows[id].mode === 'maximized') return layout;
  return { version: 1, windows: mapWindows(layout.windows, (k, w) => (k === id ? { ...w, rect: fitRect(rect, room) } : w)) };
}

export function toggleMaximize(layout: Layout, id: WindowId, room: Room): Layout {
  const r = safeRoom(room);
  return {
    version: 1,
    windows: mapWindows(layout.windows, (k, w) => {
      if (k !== id) return w;
      return w.mode === 'maximized'
        ? { ...w, rect: w.restoreRect ? fitRect(w.restoreRect, r) : presetRects(r, 'arrange')[id], restoreRect: null, mode: 'normal' }
        : { ...w, rect: maxRect(r), restoreRect: fitRect(w.rect, r), mode: 'maximized' };
    }),
  };
}

export function setWindowOpen(layout: Layout, id: WindowId, open: boolean): Layout {
  const windows = mapWindows(layout.windows, (k, w) => (k === id ? { ...w, open } : w));
  return { version: 1, windows: open ? normalizeZ(windows, id) : windows };
}

export function fitLayout(layout: Layout, room: Room): Layout {
  const r = safeRoom(room);
  const full = maxRect(r);
  const windows = mapWindows(layout.windows, (_k, w) => ({
    ...w,
    rect: w.mode === 'maximized' ? { ...full } : fitRect(w.rect, r),
    restoreRect: w.restoreRect ? fitRect(w.restoreRect, r) : null,
  }));
  return { version: 1, windows: normalizeZ(windows) };
}
