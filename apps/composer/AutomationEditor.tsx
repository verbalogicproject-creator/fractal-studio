import React, { useState } from "react";
import type { Project } from "../../packages/project/src/model.ts";
import { curveValue } from "../../packages/engine/automation.ts";
import type { Command } from "../../packages/project/src/commands.ts";

type Curve = Project["automation"][number];
type Clip = Project["placements"][number];
type Point = Curve["points"][number];

const colors = ["#ebc67d", "#83c6b4"];

export function AutomationEditor({ curve, clip, busy, submit }: {
  curve: Curve; clip: Clip; busy: boolean; submit: (commands: Command[], label: string) => void;
}) {
  const [pointTick, selectPoint] = useState<number>();
  const [axis, setAxis] = useState(0);
  const point = curve.points.find(item => item.tick === pointTick);
  const activeAxis = Math.min(axis, curve.targets.length - 1);
  const from = clip.offset, to = from + clip.duration;
  const visible = curve.points.filter(item => item.tick >= from && item.tick <= to);
  const x = (tick: number) => (tick - from) / clip.duration * 1000;
  const y = (value: number) => (1 - value) * 180 + 10;
  function update(points: Point[]) {
    submit([{ type: "automation.points", args: { automationId: curve.id, points } }], "Edit automation points");
  }
  function place(tick: number, values: number[]) {
    update([...curve.points.filter(item => item.tick !== tick && item.tick !== pointTick), { tick, values }].sort((a, b) => a.tick - b.tick));
    selectPoint(tick);
  }
  return <>
    <div className="composer-actions">
      <label>Mode <select aria-label="Automation mode" disabled={busy} value={curve.mode} onChange={event => submit([{ type: "automation.mode", args: { automationId: curve.id, mode: event.target.value as Curve["mode"] } }], "Set automation mode")}><option value="read">Read</option><option value="touch">Touch</option></select></label>
      {curve.targets.length === 2 && <label>Draw axis <select value={activeAxis} onChange={event => setAxis(Number(event.target.value))}>{curve.targets.map((target, index) => <option key={target.parameterId} value={index}>{target.parameterId}</option>)}</select></label>}
    </div>
    <svg className="composer-automation-grid" viewBox="0 0 1000 200" preserveAspectRatio="none" aria-label="Automation curve"
      onDoubleClick={event => {
        if (busy) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        const tick = Math.round(from + clip.duration * Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)));
        const level = Math.max(0, Math.min(1, (190 - (event.clientY - bounds.top) / bounds.height * 200) / 180));
        const values = [...curveValue(curve.points, tick, curve.targets.map(() => 0))];
        values[activeAxis] = level;
        update([...curve.points.filter(item => item.tick !== tick), { tick, values }].sort((a, b) => a.tick - b.tick));
        selectPoint(tick);
      }}>
      {[250, 500, 750].map(line => <path key={line} d={`M ${line} 0 V 200`} stroke="#41494a" />)}
      <path d="M 0 100 H 1000" stroke="#41494a" />
      {curve.targets.map((target, index) => {
        const vertices = [from, ...visible.map(item => item.tick), to];
        const levels = vertices.map(tick => curveValue(curve.points, tick, curve.targets.map(() => 0))[index]);
        return <g key={target.parameterId}>
          <polyline fill="none" stroke={colors[index]} strokeWidth={2} vectorEffect="non-scaling-stroke" points={vertices.map((tick, i) => `${x(tick)},${y(levels[i])}`).join(" ")} />
          {visible.map(item => <circle key={item.tick} cx={Math.max(7, Math.min(993, x(item.tick)))} cy={y(item.values[index])} r={7} fill={colors[index]} opacity={item.tick === pointTick ? 1 : .7}
            role="button" tabIndex={0} aria-label={`Select ${target.parameterId} point at tick ${item.tick - from}`} onClick={() => selectPoint(item.tick)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectPoint(item.tick); } }} />)}
        </g>;
      })}
    </svg>
    <p>Double-click the graph to add a point, or select a point to enter its time and value.</p>
    <form key={JSON.stringify(point ?? null)} className="composer-actions" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget), tick = from + Number(data.get("tick"));
      if (!Number.isSafeInteger(tick) || tick < from || tick > to) return;
      place(tick, curve.targets.map((_, index) => Number(data.get(`value-${index}`)) / 100));
    }}>
      <label>Point tick <input name="tick" type="number" min={0} max={clip.duration} required defaultValue={point ? point.tick - from : 0} /></label>
      {curve.targets.map((target, index) => <label key={target.parameterId}>{target.parameterId} % <input name={`value-${index}`} type="number" min={0} max={100} step="any" required defaultValue={((point?.values[index] ?? 0) * 100)} /></label>)}
      <button disabled={busy}>{point ? "Apply point" : "Add point"}</button>
      {point && <button type="button" disabled={busy} onClick={() => { update(curve.points.filter(item => item.tick !== pointTick)); selectPoint(undefined); }}>Remove point</button>}
    </form>
  </>;
}
