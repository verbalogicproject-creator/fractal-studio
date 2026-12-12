import React, { useMemo, useRef, useState } from "react";
import { fromNormalized, toNormalized, type Parameter } from "../../../module-sdk/src/index.ts";
import type { AutomationPoint, Project } from "../../packages/project/src/model.ts";
import { curveValue, splitAutomationPoint } from "../../packages/engine/automation.ts";
import { beyondSlop } from "../../packages/engine/music/grid.ts";
import { snapTick } from "../../packages/engine/musical-grid.ts";
import type { Command } from "../../packages/project/src/commands.ts";
import type { QuickEdit } from "./QuickEdit.tsx";
import { TimeMarks, automationPaths, curveColors, useTimeMarks, useWidth, type Placement } from "./Timeline.tsx";

type Curve = Project["automation"][number];
type Point = AutomationPoint;
type Action = { label: string; run: () => void; disabled?: boolean };
export type CopiedAutomationValue = { parameterId: string; unit?: string; value: number };
type Gesture = { point: Point; axis: number; x: number; y: number; bend: boolean; active: boolean };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function AutomationEditor({ curve, clip, meter, parameters, playTick, busy, submit, menu, quickEdit, clipboard }: {
  curve: Curve; clip: Placement; meter: Project["meter"]; parameters: Array<Parameter | undefined>;
  playTick?: number; busy: boolean; submit: (commands: Command[], label: string) => void;
  menu: (title: string, actions: Action[]) => React.HTMLAttributes<HTMLElement>;
  quickEdit: (edit: QuickEdit) => void;
  clipboard: React.RefObject<CopiedAutomationValue | undefined>;
}) {
  const [pointTick, selectPoint] = useState<number>();
  const [axis, setAxis] = useState(0), [zoom, setZoom] = useState(1), [snap, setSnap] = useState(4);
  const [draft, setDraft] = useState<Point>();
  const drag = useRef<Gesture>(null), [observeGraph, width, graph] = useWidth<HTMLDivElement>();
  const point: Point | undefined = curve.points.find(item => item.tick === pointTick);
  const from = clip.offset, to = from + clip.duration, activeAxis = Math.min(axis, curve.targets.length - 1);
  const marks = useTimeMarks(meter, clip.start, clip.start + clip.duration, width);
  const visible = curve.points.filter(item => item.tick >= from && item.tick <= to);
  const points = useMemo(() => draft && drag.current ? curve.points.map(item => item.tick === drag.current?.point.tick ? draft : item) : curve.points, [curve.points, draft]);
  const paths = useMemo(() => automationPaths(points, from, clip.duration, curve.targets.length, 280), [points, from, clip.duration, curve.targets.length]);
  const x = (tick: number) => (tick - from) / clip.duration * 100;
  const y = (value: number) => (1 - value) * 100;
  const fallback = curve.targets.map(() => 0);

  function position(clientX: number, clientY: number) {
    const box = graph.current!.getBoundingClientRect();
    const absolute = Math.round(clip.start + clip.duration * clamp((clientX - box.left) / box.width, 0, 1));
    const tick = clamp((snap ? snapTick(meter, absolute, snap) : absolute) - clip.start + from, from, to);
    return { tick, value: clamp(1 - (clientY - box.top) / box.height, 0, 1) };
  }
  function update(points: Point[], label = "Edit automation points") {
    submit([{ type: "automation.points", args: { automationId: curve.id, points } }], label);
  }
  function place(next: Point, sourceTick?: number, label?: string) {
    const pool = sourceTick === undefined ? splitAutomationPoint(curve.points, next.tick, fallback) : curve.points;
    const inherited = pool.find(item => item.tick === next.tick);
    const point = sourceTick === undefined ? { ...inherited, ...next } : next;
    update([...pool.filter(item => item.tick !== point.tick && item.tick !== sourceTick), point].sort((a, b) => a.tick - b.tick), label);
    selectPoint(point.tick);
  }
  function begin(event: React.PointerEvent<HTMLButtonElement>, point: Point, axis: number, bend = false) {
    if (busy || event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    selectPoint(point.tick);
    setAxis(axis);
    drag.current = { point, axis, x: event.clientX, y: event.clientY, bend, active: false };
  }
  function movedPoint(gesture: Gesture, clientX: number, clientY: number) {
    if (gesture.bend) {
      const tension = clamp((gesture.point.tension ?? 0) + (clientY - gesture.y) / 65, -1, 1);
      return { tick: gesture.point.tick, values: gesture.point.values, tension: Math.round(tension * 100) / 100 };
    }
    const { tick, value } = position(clientX, clientY);
    const index = curve.points.findIndex(item => item.tick === gesture.point.tick);
    const first = Math.max(from, (curve.points[index - 1]?.tick ?? from - 1) + 1);
    const last = Math.min(to, (curve.points[index + 1]?.tick ?? to + 1) - 1);
    const values = [...gesture.point.values];
    values[gesture.axis] = value;
    return { ...gesture.point, tick: clamp(tick, first, last), values };
  }
  function move(event: React.PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    if (!gesture || (!gesture.active && !beyondSlop({ x: gesture.x, y: gesture.y }, { x: event.clientX, y: event.clientY }, 3))) return;
    gesture.active = true;
    setDraft(movedPoint(gesture, event.clientX, event.clientY));
  }
  function end(event: React.PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    drag.current = null;
    setDraft(undefined);
    if (!gesture?.active) return;
    const next = movedPoint(gesture, event.clientX, event.clientY);
    place(next, gesture.point.tick, gesture.bend ? "Shape automation segment" : "Move automation point");
  }
  function cancel() { drag.current = null; setDraft(undefined); }

  const spec = parameters[activeAxis];
  const unit = spec?.unit || "";
  const displayValue = (value: number, parameter?: Parameter) => parameter ? fromNormalized(parameter, value) : value * 100;
  function changeValue(point: Point, axis: number, value: number, label: string) {
    const parameter = parameters[axis];
    const next = parameter ? toNormalized(parameter, value) : value / 100;
    if (next === point.values[axis]) return;
    const values = point.values.map((current, index) => index === axis ? next : current);
    setAxis(axis);
    place({ ...point, values }, point.tick, label);
  }
  function removePoint(point: Point) {
    update(curve.points.filter(item => item.tick !== point.tick), "Delete automation point");
    if (point.tick === pointTick) selectPoint(undefined);
  }
  function segmentActions(point: Point): Action[] {
    const following = curve.points.find(item => item.tick > point.tick);
    if (!following || point.tick >= to || following.tick <= from) return [];
    const { tick, values } = point;
    const flat = () => place({ tick, values }, tick, "Set linear automation segment");
    return [
      { label: "Linear", disabled: busy || (!point.tension && point.interpolation !== "hold"), run: flat },
      { label: "Hold", disabled: busy || point.interpolation === "hold",
        run: () => place({ tick, values, interpolation: "hold" }, tick, "Hold automation segment") },
      { label: "Reset curve tension", disabled: busy || !point.tension,
        run: () => place({ tick, values }, tick, "Reset automation curve tension") },
    ];
  }
  function pointMenu(point: Point, axis: number) {
    const parameter = parameters[axis], parameterId = curve.targets[axis].parameterId;
    const name = parameter?.name ?? parameterId;
    const copied = clipboard.current;
    const min = parameter?.min ?? 0, max = parameter?.max ?? 100;
    const unit = parameter ? parameter.unit : "%";
    const canPaste = copied && copied.unit === unit && copied.parameterId === parameterId && copied.value >= min && copied.value <= max;
    return menu(name, [
      { label: "Edit exact value…", disabled: busy, run: () => quickEdit({
        kind: "number", title: `Edit ${name}`, label: unit ? `Value (${unit})` : "Value",
        value: displayValue(point.values[axis], parameter), min, max, step: "any",
        apply: value => changeValue(point, axis, value, "Set automation point value"),
      }) },
      { label: "Copy point value", run: () => {
        clipboard.current = { parameterId, unit, value: displayValue(point.values[axis], parameter) };
      } },
      { label: "Paste point value", disabled: busy || !canPaste, run: () => {
        if (canPaste) changeValue(point, axis, copied.value, "Paste automation point value");
      } },
      { label: "Delete point", disabled: busy, run: () => removePoint(point) },
      ...segmentActions(point),
    ]);
  }
  const following = point && curve.points.find(item => item.tick > point.tick);
  const segmentEnd = following && Math.min(following.tick, to);
  const middle = point && segmentEnd && segmentEnd > point.tick ? (point.tick + segmentEnd) / 2 : undefined;

  return <>
    <div className="timeline-tools automation-tools">
      <label>Mode <select aria-label="Automation mode" disabled={busy} value={curve.mode} onChange={event => submit([{ type: "automation.mode", args: { automationId: curve.id, mode: event.target.value as Curve["mode"] } }], "Set automation mode")}><option value="read">Read</option><option value="touch">Touch</option></select></label>
      <label>Zoom <select aria-label="Automation zoom" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
        <option value={1}>Fit</option><option value={2}>2×</option><option value={4}>4×</option><option value={8}>8×</option>
      </select></label>
      <label>Snap <select aria-label="Automation snap" value={snap} onChange={event => setSnap(Number(event.target.value))}>
        <option value={1}>Beat</option><option value={4}>¼ beat</option><option value={8}>⅛ beat</option><option value={0}>Off</option>
      </select></label>
      {curve.targets.length === 2 && <label>Draw axis <select value={activeAxis} onChange={event => setAxis(Number(event.target.value))}>{curve.targets.map((target, index) => <option key={target.parameterId} value={index}>{parameters[index]?.name ?? target.parameterId}</option>)}</select></label>}
      <span className="automation-axis" style={{ color: curveColors[activeAxis] }}>{spec?.name ?? curve.targets[activeAxis].parameterId}{unit && ` · ${unit}`}</span>
    </div>
    <div className="automation-scroll">
      <div className="automation-chart" style={{ width: `${zoom * 100}%` }}>
        <div className="automation-units">{spec ? unit : "%"}</div>
        <div className="automation-ruler"><TimeMarks marks={marks} start={clip.start} end={clip.start + clip.duration} labels/></div>
        <div className="automation-scale" aria-label="Parameter scale">{[1, .75, .5, .25, 0].map(value =>
          <span key={value} style={{ top: `${y(value)}%` }}>{format.format(displayValue(value, spec))}</span>)}</div>
        <div ref={observeGraph} className="automation-grid" role="group" aria-label="Automation curve"
          onContextMenu={event => {
            const box = event.currentTarget.getBoundingClientRect();
            const tick = from + clip.duration * clamp((event.clientX - box.left) / box.width, 0, 1);
            const left = curve.points.findLast(item => item.tick <= tick);
            const actions = left ? segmentActions(left) : [];
            if (actions.length) menu("Automation segment", actions).onContextMenu?.(event);
          }} onDoubleClick={event => {
          if (busy || (event.target as HTMLElement).closest("button")) return;
          const { tick, value } = position(event.clientX, event.clientY);
          const values = [...curveValue(curve.points, tick, fallback)];
          values[activeAxis] = value;
          place({ tick, values });
        }}>
          <TimeMarks marks={marks} start={clip.start} end={clip.start + clip.duration}/>
          <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none">
            {paths.map((path, index) => <g key={index}>
              <path d={`${path} L1000 100 H0 Z`} fill={curveColors[index]} opacity=".10"/>
              <path d={path} stroke={curveColors[index]} strokeWidth="1.7" vectorEffect="non-scaling-stroke" fill="none"/>
            </g>)}
          </svg>
          {playTick !== undefined && playTick >= clip.start && playTick < clip.start + clip.duration &&
            <div className="timeline-playhead" style={{ left: `${x(playTick - clip.start + from)}%` }}/>}
          {visible.flatMap(item => item.values.map((_, index) => {
            const isDraft = drag.current?.point.tick === item.tick && draft;
            const shown = isDraft || item;
            return <button type="button" key={`${item.tick}:${index}`} className={`automation-point${item.tick === pointTick && index === activeAxis ? " active" : ""}`}
              aria-label={`Select ${curve.targets[index].parameterId} point at tick ${item.tick - from}`} {...pointMenu(item, index)}
              style={{ left: `${x(shown.tick)}%`, top: `${y(shown.values[index])}%`, color: curveColors[index] }}
              onPointerDown={event => begin(event, item, index)} onPointerMove={move} onPointerUp={end} onPointerCancel={cancel}
              onFocus={() => { selectPoint(item.tick); setAxis(index); }}/>
          }))}
          {point && middle !== undefined && <button type="button" className="automation-tension" title="Drag to bend segment" aria-label="Drag segment tension"
            {...menu("Automation segment", segmentActions(point))}
            style={{ left: `${x(middle)}%`, top: `${y(curveValue(points, middle, fallback)[activeAxis])}%` }}
            onPointerDown={event => begin(event, point, activeAxis, true)} onPointerMove={move} onPointerUp={end} onPointerCancel={cancel}/>}
        </div>
      </div>
    </div>
    <form className="timeline-tools automation-fields" key={JSON.stringify(point ?? null)} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget), tick = from + Number(data.get("tick"));
      if (!Number.isSafeInteger(tick) || tick < from || tick > to) return;
      const values = curve.targets.map((_, index) => {
        const value = Number(data.get(`value-${index}`));
        return parameters[index] ? toNormalized(parameters[index]!, value) : value / 100;
      });
      const tension = Number(data.get("tension")) / 100;
      const shape = tension ? { tension } : point?.interpolation === "hold" ? { interpolation: "hold" as const } : {};
      place({ tick, values, ...shape }, point?.tick);
    }}>
      <label>Point tick <input name="tick" type="number" min={0} max={clip.duration} required defaultValue={point ? point.tick - from : 0}/></label>
      {curve.targets.map((target, index) => {
        const parameter = parameters[index];
        return <label key={target.parameterId}>{parameter?.name ?? target.parameterId} {parameter?.unit ?? "%"}
          <input name={`value-${index}`} type="number" min={parameter?.min ?? 0} max={parameter?.max ?? 100} step="any" required
            defaultValue={displayValue(point?.values[index] ?? curveValue(curve.points, from, fallback)[index], parameter)}/>
        </label>;
      })}
      <label>Tension % <input name="tension" type="number" min={-100} max={100} step="any" defaultValue={(point?.tension ?? 0) * 100}/></label>
      <button disabled={busy}>{point ? "Apply point" : "Add point"}</button>
      {point && <button type="button" disabled={busy} onClick={() => removePoint(point)}>Remove point</button>}
    </form>
  </>;
}
