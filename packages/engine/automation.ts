import { PPQ, type Project, type AutomationPoint } from "../project/src/model.ts";

export const automationGrid = 4;
const sampleRate = 48000;

export function frameAtTick(tempo: Project["tempo"], tick: number) {
  let frames = 0;
  for (let i = 0; i < tempo.length && tempo[i].tick < tick; i++) {
    const begin = tempo[i], end = Math.min(tick, tempo[i + 1]?.tick ?? tick);
    frames += (end - begin.tick) * sampleRate * 60 / (PPQ * begin.bpm);
  }
  return Math.round(frames);
}

export function tickAtFrame(tempo: Project["tempo"], frame: number, endTick: number) {
  let lo = 0, hi = endTick;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (frameAtTick(tempo, mid) <= frame) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

type Point = AutomationPoint;

function withTension(point: Point, tension = 0): Point {
  const { tick, values } = point;
  return tension === 0 ? { tick, values } : { tick, values, tension };
}

// The exponential segment can be split at any tick by scaling its tension
// to each subsegment's share of the original duration.
export function splitAutomationPoint(points: readonly Point[], tick: number, fallback: number[]): Point[] {
  const right = points.findIndex(point => point.tick >= tick);
  if (right >= 0 && points[right].tick === tick) return [...points];
  const point: Point = { tick, values: curveValue(points, tick, fallback) };
  if (right === 0) return [point, ...points];
  if (right < 0) return [...points, point];
  const left = points[right - 1];
  if (left.interpolation === "hold") {
    return [...points.slice(0, right), { ...point, interpolation: "hold" }, ...points.slice(right)];
  }
  const tension = left.tension ?? 0;
  const fraction = (tick - left.tick) / (points[right].tick - left.tick);
  return [...points.slice(0, right - 1), withTension(left, tension * fraction), withTension(point, tension * (1 - fraction)), ...points.slice(right)];
}

export function curveValue(points: readonly Point[], tick: number, fallback: number[]) {
  if (!points.length) return fallback;
  let lo = 0, hi = points.length - 1;
  while (lo < hi) {
    const middle = (lo + hi) >> 1;
    if (points[middle].tick >= tick) hi = middle;
    else lo = middle + 1;
  }
  const right = points[lo], left = points[Math.max(0, lo - 1)];
  if (left === right || tick >= right.tick) return right.values;
  if (left.interpolation === "hold") return left.values;
  const fraction = (tick - left.tick) / (right.tick - left.tick);
  const bend = (left.tension ?? 0) * 4;
  const position = Math.abs(bend) < 1e-8 ? fraction : Math.expm1(bend * fraction) / Math.expm1(bend);
  return left.values.map((value, axis) => value + (right.values[axis] - value) * position);
}

export function replaceTouch(points: Point[], recorded: Point[], start: number, end: number, fallback: number[]) {
  if (!recorded.length) return points;
  const first = recorded[0].tick, last = recorded.at(-1)!.tick;
  const guardStart = first - automationGrid, guardEnd = last + automationGrid;
  let original = points;
  if (guardStart >= start) original = splitAutomationPoint(original, guardStart, fallback);
  if (guardEnd <= end) original = splitAutomationPoint(original, guardEnd, fallback);
  return [
    ...original.filter(point => point.tick < first).map(point => point.tick === guardStart ? withTension(point) : point),
    ...recorded,
    ...original.filter(point => point.tick > last),
  ];
}
