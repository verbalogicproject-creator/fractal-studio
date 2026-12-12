import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AutomationPoint, Project } from "../../packages/project/src/model.ts";
import { curveValue } from "../../packages/engine/automation.ts";
import { gridMarks } from "../../packages/engine/musical-grid.ts";

export type Placement = Project["placements"][number];
export type Meter = Project["meter"];
export type TimeRange = { start: number; end: number };

export function useWidth<T extends HTMLElement>() {
  const element = useRef<T>(null);
  const [node, observe] = useState<T | null>(null);
  const [width, setWidth] = useState(1);
  useEffect(() => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  element.current = node;
  return [observe, width, element] as const;
}

export function useTimeMarks(meter: Meter, start: number, end: number, width: number) {
  const beats = (end - start) / 960;
  const detail = width / beats >= 80 ? "division" : width / beats >= 15 ? "beat" : "bar";
  return useMemo(() => gridMarks(meter, start, end, detail), [meter, start, end, detail]);
}

export function TimeMarks({ marks, start, end, labels = false }: {
  marks: ReturnType<typeof gridMarks>; start: number; end: number; labels?: boolean;
}) {
  return <div className={labels ? "timeline-marks time-labels" : "timeline-marks"} aria-hidden="true">
    {marks.map(mark => <span key={mark.tick} className={`time-${mark.kind}`} style={{ left: `${(mark.tick - start) / (end - start) * 100}%` }}>
      {labels && (mark.kind === "bar" ? mark.bar : mark.kind === "beat" ? `${mark.bar}.${mark.beat}` : null)}
    </span>)}
  </div>;
}

export const curveColors = ["#77cdb8", "#d8adf3"];

export function automationPaths(points: readonly AutomationPoint[], offset: number, duration: number, axes: number, pixels = 160) {
  if (!points.length) return [];
  const end = offset + duration;
  const ticks = new Set<number>([offset, end, ...points.filter(point => point.tick > offset && point.tick < end).map(point => point.tick)]);
  for (let i = 1; i < pixels; i++) ticks.add(offset + duration * i / pixels);
  const held = new Map(points.flatMap((point, index) => {
    const right = points[index + 1];
    return point.interpolation === "hold" && right && right.tick > offset && right.tick <= end ? [[right.tick, point.values] as const] : [];
  }));
  for (const tick of held.keys()) ticks.add(tick);
  const fallback = Array(axes).fill(0);
  const values = [...ticks].sort((a, b) => a - b).flatMap(tick => {
    const x = (tick - offset) / duration * 1000;
    const step = held.get(tick);
    const next = { x, values: curveValue(points, tick, fallback) };
    return step ? [{ x, values: step }, next] : [next];
  });
  return Array.from({ length: axes }, (_, axis) =>
    values.map(({ x, values }, i) => `${i ? "L" : "M"}${x.toFixed(2)} ${((1 - values[axis]) * 100).toFixed(2)}`).join(" "));
}
