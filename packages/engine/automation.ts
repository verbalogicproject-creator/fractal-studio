import { PPQ, type Project } from "../project/src/model.ts";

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

type Point = Project["automation"][number]["points"][number];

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
  const fraction = (tick - left.tick) / (right.tick - left.tick);
  return left.values.map((value, axis) => value + (right.values[axis] - value) * fraction);
}

export function replaceTouch(points: Point[], recorded: Point[], start: number, end: number, fallback: number[]) {
  if (!recorded.length) return points;
  const first = recorded[0].tick, last = recorded.at(-1)!.tick;
  const kept = new Map(points.filter(point => point.tick < first || point.tick > last).map(point => [point.tick, point]));
  for (const tick of [first - automationGrid, last + automationGrid]) {
    if (tick >= start && tick <= end && !kept.has(tick)) kept.set(tick, { tick, values: curveValue(points, tick, fallback) });
  }
  for (const point of recorded) kept.set(point.tick, point);
  return [...kept.values()].sort((a, b) => a.tick - b.tick);
}
