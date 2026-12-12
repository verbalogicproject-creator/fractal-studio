// Shared DOM-free gesture arithmetic. Editor-specific hit tests, pitch/lane rules and
// pinch transforms stay in their models: their coordinate systems and thresholds differ.
const snapBeat = (beat: number) => Math.round(beat * 960) / 960;

export type Pt = { x: number; y: number };
export type SnapMode = { snap: boolean; fine: boolean };
export const SLOP = 6;
export const DOUBLE_TAP_MS = 300;
export const GRIP = 22;
export const GRIP_MIN_WIDTH = 44;
export const TICK = 1 / 960;
export const beyondSlop = (a: Pt, b: Pt, slop = SLOP): boolean => Math.hypot(a.x - b.x, a.y - b.y) > slop;
export const boxBounds = (a: Pt, b: Pt) => ({ x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x), y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y) });
export const toggleId = (ids: readonly string[], id: string): string[] => ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
export const stepOf = (grid: number, mode: SnapMode): number => !mode.snap ? TICK : mode.fine ? grid / 4 : grid;
export const snapGrid = (beat: number, step: number): number => Math.max(0, snapBeat(Math.round(beat / step) * step));
export const snapTo = (beat: number, grid: number, mode: SnapMode): number => snapGrid(beat, stepOf(grid, mode));
export const floorTo = (beat: number, grid: number, mode: SnapMode): number => Math.max(0, snapBeat(Math.floor(beat / stepOf(grid, mode) + 1e-9) * stepOf(grid, mode)));
