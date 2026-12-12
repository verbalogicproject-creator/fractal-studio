import { PPQ, type Project } from "../project/src/model.ts";

type Meter = Project["meter"];
export type GridMark = { tick: number; bar: number; beat: number; kind: "bar" | "beat" | "division" };

export function meterSegments(meter: Meter) {
  let bar = 1;
  return meter.map((item, index) => {
    const beat = PPQ * 4 / item.denominator, length = beat * item.numerator;
    const end = meter[index + 1]?.tick ?? Infinity;
    const segment = { start: item.tick, end, bar, beat, length };
    bar += Math.ceil((end - item.tick) / length);
    return segment;
  });
}

export function barAt(meter: Meter, tick: number) {
  const segment = meterSegments(meter).find(item => tick < item.end)!;
  const index = Math.floor((tick - segment.start) / segment.length);
  const start = segment.start + index * segment.length;
  return { number: segment.bar + index, start, end: Math.min(start + segment.length, segment.end) };
}

export function gridMarks(meter: Meter, start: number, end: number, detail: "bar" | "beat" | "division"): GridMark[] {
  const marks: GridMark[] = [];
  for (const segment of meterSegments(meter)) {
    const from = Math.max(start, segment.start), to = Math.min(end, segment.end);
    if (from >= to) continue;
    const subdivisions = detail === "division" ? 4 : 1;
    const step = detail === "bar" ? segment.length : segment.beat / subdivisions;
    const stride = Math.max(1, Math.ceil((end - start) / step / 1024));
    for (let tick = segment.start + Math.ceil((from - segment.start) / step / stride) * stride * step; tick < to; tick += step * stride) {
      const inBar = (tick - segment.start) % segment.length;
      const kind = inBar === 0 ? "bar" : inBar % segment.beat === 0 ? "beat" : "division";
      marks.push({ tick, bar: segment.bar + Math.floor((tick - segment.start) / segment.length), beat: Math.floor(inBar / segment.beat) + 1, kind });
    }
  }
  return marks;
}

export function snapTick(meter: Meter, tick: number, division: number) {
  const segment = meterSegments(meter).find(item => tick < item.end)!;
  const step = segment.beat / division;
  return Math.min(segment.end, segment.start + Math.round((tick - segment.start) / step) * step);
}
