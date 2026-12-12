import React, { useEffect, useRef, useState } from "react";
import { initialState, type ModuleDefinition } from "../../../module-sdk/src/index.ts";
import type { Command } from "../../packages/project/src/commands.ts";
import { compatibleInstrumentSettings, isInsertBypassed, MAX_FX_CHANNEL, mixerChannelNumbers, type Module, type Project } from "../../packages/project/src/model.ts";

import type { QuickEdit } from "./QuickEdit.tsx";

const names: Record<string, string> = {
  "studio.synth.proeq": "Pro EQ",
  "studio.synth.delay": "Delay",
  "studio.synth.profilter": "Pro Filter",
  "studio.synth.space3d": "Space 3D",
  "studio.synth.promb": "Pro Multiband",
  "studio.synth.fm": "FM Synth Pro",
};
export const moduleName = (id: string) => names[id] ?? id.split(".").at(-1);

type Mixer = Project["mixers"][number];
type Send = Mixer["sends"][number];
const stripRole = { channel: "Channel", group: "Group", return: "Return", master: "Master" };

type MixerAction = { label: string; run: () => void; disabled?: boolean };

export function MixerPanel({ project, definitions, busy, submit, edit, focus, selectedId, menu, setQuickEdit, notice }: {
  project: Project; definitions: ModuleDefinition[]; busy: boolean;
  submit: (commands: Command[], label: string) => void; edit: (id: string) => void;
  focus?: (id: string) => void; selectedId?: string;
  menu: (title: string, actions: MixerAction[]) => Pick<React.HTMLAttributes<HTMLElement>, "onContextMenu" | "onKeyDown">;
  setQuickEdit: (edit: QuickEdit) => void; notice: (message: string) => void;
}) {
  const [selected, select] = useState(project.mixers[1]?.id ?? "master");
  const clipboard = useRef<{ projectId: string; settings: Module } | undefined>(undefined);
  const activeStrip = useRef<HTMLDivElement>(null);
  useEffect(() => { if (selectedId) select(selectedId); }, [selectedId]);
  useEffect(() => { activeStrip.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [selected]);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"group" | "return">("return");
  const mixer = project.mixers.find(item => item.id === selected) ?? project.mixers[0];
  const numbers = mixerChannelNumbers(project.mixers);
  const strips = project.mixers.slice().sort((a, b) => numbers.get(a.id)! - numbers.get(b.id)!);
  const returns = project.mixers.filter(item => item.kind === "return" && item.id !== mixer.id);
  const available = returns.filter(item => !mixer.sends.some(send => send.targetId === item.id));
  const effects = definitions.filter(item => item.role === "effect" && Object.hasOwn(names, item.id));

  function level(item: Mixer, values: Partial<Pick<Mixer, "gain" | "pan" | "mute" | "solo">>) {
    const { gain, pan, mute, solo } = item;
    submit([{ type: "mixer.level", args: { mixerId: item.id, gain, pan, mute, solo, ...values } }], "Adjust mixer");
  }
  function sends(next: Send[]) {
    submit([{ type: "mixer.sends", args: { mixerId: mixer.id, sends: next } }], "Edit mixer sends");
  }
  function addSend(item: Mixer, targetId: string) {
    submit([{ type: "mixer.sends", args: { mixerId: item.id,
      sends: [...item.sends, { id: `send-${crypto.randomUUID()}`, targetId, gain: .25, position: "post" }] } }], "Add mixer send");
  }
  function stripMenu(item: Mixer) {
    const targets = project.mixers.filter(target => target.kind === "return" && target.id !== item.id
      && !item.sends.some(send => send.targetId === target.id));
    return menu(item.name, [
      { label: "Rename strip…", disabled: busy, run: () => setQuickEdit({ kind: "text", title: "Rename strip", label: "Name",
        value: item.name, maxLength: 64, apply: name => {
          if (name !== item.name) submit([{ type: "mixer.rename", args: { mixerId: item.id, name } }], "Rename mixer strip");
        } }) },
      { label: "Reset gain and pan", disabled: busy || item.gain === 1 && item.pan === 0,
        run: () => level(item, { gain: 1, pan: 0 }) },
      { label: "Add send to…", disabled: busy || item.kind === "master" || !targets.length,
        run: () => setQuickEdit({ kind: "choice", title: `Add send from ${item.name}`, label: "Return",
          choices: targets.map(target => ({ value: target.id, label: target.name })), apply: targetId => addSend(item, targetId) }) },
    ]);
  }
  function insertMenu(insert: Mixer["inserts"][number]) {
    const bypassed = isInsertBypassed(insert);
    const target = { mixerId: mixer.id, instanceId: insert.id };
    const copied = clipboard.current?.projectId === project.id ? clipboard.current.settings : undefined;
    return menu(moduleName(insert.moduleId) ?? "Insert", [
      { label: bypassed ? "Enable insert" : "Bypass insert", disabled: busy, run: () => submit(
        [{ type: "insert.bypass", args: { ...target, bypassed: !bypassed } }], bypassed ? "Enable mixer insert" : "Bypass mixer insert") },
      { label: "Copy settings", disabled: insert.kind !== "builtin" || insert.availability !== "available", run: () => {
        const { bypassed: _bypass, ...settings } = insert as typeof insert & { bypassed?: boolean };
        clipboard.current = { projectId: project.id, settings };
        notice("Insert settings copied.");
      } },
      { label: "Paste settings", disabled: busy || !copied || !compatibleInstrumentSettings(insert, copied), run: () => {
        if (copied) submit([{ type: "insert.settings.apply", args: { ...target, settings: copied } }], "Paste insert settings");
      } },
      { label: "Remove insert", disabled: busy, run: () => submit([{ type: "insert.remove", args: target }], "Remove mixer insert") },
    ]);
  }
  function addBus() {
    const id = `mix-${crypto.randomUUID()}`;
    const master = project.mixers.find(item => item.kind === "master")!;
    submit([{ type: "mixer.add", args: { id, name: name.trim() || stripRole[kind], kind, outputId: master.id,
      gain: 1, pan: 0, mute: false, solo: false, inserts: [], sends: [] } }], `Add ${kind}`);
    setName("");
    select(id);
  }
  function addInsert(id: string) {
    const definition = effects.find(item => item.id === id);
    if (!definition) return;
    const state = initialState(definition);
    if (mixer.kind === "return" && definition.id === "studio.synth.space3d") state.params.wet = 1;
    submit([{ type: "insert.add", args: { mixerId: mixer.id, index: mixer.inserts.length,
      instance: { id: `fx-${crypto.randomUUID()}`, kind: "builtin", moduleId: id,
        version: definition.release, stateVersion: definition.stateVersion, state, availability: "available" },
    } }], `Add ${moduleName(id)}`);
  }
  function moveInsert(index: number, direction: number) {
    const instanceIds = mixer.inserts.map(item => item.id), next = index + direction;
    [instanceIds[index], instanceIds[next]] = [instanceIds[next], instanceIds[index]];
    submit([{ type: "insert.reorder", args: { mixerId: mixer.id, instanceIds } }], "Reorder mixer inserts");
  }

  return <div className="routing-mixer">
    <form className="timeline-tools" onSubmit={event => { event.preventDefault(); addBus(); }}>
      <label>Bus name <input value={name} onChange={event => setName(event.target.value)} maxLength={64}/></label>
      <label>Type <select value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="return">Return</option><option value="group">Group</option></select></label>
      <button disabled={busy || project.mixers.length > MAX_FX_CHANNEL}>Add bus</button>
    </form>
    <div className="routing-strips" aria-label="Mixer channels">
      {strips.map(item => <div key={item.id} ref={item.id === mixer.id ? activeStrip : undefined} className={`routing-strip routing-${item.kind}${mixer.id === item.id ? " active" : ""}`} {...stripMenu(item)}>
        <span className="routing-number">{String(numbers.get(item.id)).padStart(2, "0")}</span>
        <button aria-pressed={item.id === mixer.id} onClick={() => { select(item.id); focus?.(item.id); }}>{item.name}</button>
        <small>{stripRole[item.kind]}</small>
        <label className="routing-pan">Pan <input type="number" aria-label={`${item.name} pan`} disabled={busy}
          min={-1} max={1} step={.01} defaultValue={item.pan} key={`${item.id}:${item.pan}`}
          onBlur={event => { const pan = event.currentTarget.valueAsNumber; if (Number.isFinite(pan) && pan >= -1 && pan <= 1 && pan !== item.pan) level(item, { pan }); }}/></label>
        <input className="routing-fader" aria-label={`${item.name} gain`} type="range" min={0} max={4} step={.01}
          defaultValue={item.gain} key={`${item.id}:${item.gain}`} disabled={busy}
          onPointerUp={event => { const gain = Number(event.currentTarget.value); if (gain !== item.gain) level(item, { gain }); }}
          onKeyUp={event => { const gain = Number(event.currentTarget.value); if (gain !== item.gain) level(item, { gain }); }}/>
        <output>{item.gain === 0 ? "−∞" : (20 * Math.log10(item.gain)).toFixed(1)} dB</output>
        <div className="routing-switches">
          <button aria-label={`Mute ${item.name}`} disabled={busy} aria-pressed={item.mute} onClick={() => level(item, { mute: !item.mute })}>M</button>
          {item.kind !== "master" && <button aria-label={`Solo ${item.name}`} disabled={busy} aria-pressed={item.solo} onClick={() => level(item, { solo: !item.solo })}>S</button>}
        </div>
      </div>)}
    </div>
    <section className="routing-detail" aria-label={`${mixer.name} routing`}>
      <h2>{mixer.name}</h2>
      <div className="routing-fields">
        {mixer.kind !== "master" && <label>Output <select aria-label={`${mixer.name} output`} value={mixer.outputId} disabled={busy}
          onChange={event => submit([{ type: "mixer.route", args: { mixerId: mixer.id, outputId: event.target.value } }], "Route mixer output")}>
          {project.mixers.filter(item => item.id !== mixer.id && (item.kind === "master" || item.kind === "group" || item.id === mixer.outputId)).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        <label>Add effect <select aria-label={`Add effect to ${mixer.name}`} value="" disabled={busy} onChange={event => addInsert(event.target.value)}>
          <option value="" disabled>Choose effect</option>{effects.map(item => <option key={item.id} value={item.id}>{moduleName(item.id)}</option>)}
        </select></label>
        {mixer.kind !== "master" && available.length > 0 && <label>Add send <select aria-label={`Add send from ${mixer.name}`} disabled={busy} value=""
          onChange={event => addSend(mixer, event.target.value)}>
          <option value="" disabled>Choose return</option>{available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
      </div>
      {mixer.inserts.length > 0 && <ol className="routing-inserts" aria-label="Ordered inserts">{mixer.inserts.map((fx,index) => <li key={fx.id}>
        <button aria-label={`Open ${moduleName(fx.moduleId)} on ${mixer.name}`} onClick={() => edit(fx.id)} {...insertMenu(fx)} className={isInsertBypassed(fx) ? "insert-bypassed" : undefined}>
          {moduleName(fx.moduleId)}{isInsertBypassed(fx) && " · Bypassed"}</button>
        <button aria-label={`Move ${moduleName(fx.moduleId)} earlier`} disabled={busy || !index} onClick={() => moveInsert(index,-1)}>↑</button>
        <button aria-label={`Move ${moduleName(fx.moduleId)} later`} disabled={busy || index === mixer.inserts.length - 1} onClick={() => moveInsert(index,1)}>↓</button>
      </li>)}</ol>}
      {mixer.sends.map(send => {
        const target = project.mixers.find(item => item.id === send.targetId)?.name ?? send.targetId;
        const update = (values: Partial<Send>) => sends(mixer.sends.map(item => item.id === send.id ? { ...item, ...values } : item));
        const sendMenu = menu(`Send to ${target}`, [
          { label: "Pre-fader", disabled: busy || send.position === "pre", run: () => update({ position: "pre" }) },
          { label: "Post-fader", disabled: busy || send.position === "post", run: () => update({ position: "post" }) },
          { label: "Reset send gain", disabled: busy || send.gain === .25, run: () => update({ gain: .25 }) },
          { label: "Jump to return", run: () => { select(send.targetId); focus?.(send.targetId); } },
        ]);
        return <div className="routing-fields routing-send" key={send.id} tabIndex={0} aria-label={`Send to ${target}`} {...sendMenu}><strong>{target}</strong>
          <select aria-label={`${target} send tap`} value={send.position} disabled={busy} onChange={event => update({ position: event.target.value as Send["position"] })}>
            <option value="pre">Pre-fader</option><option value="post">Post-fader</option>
          </select>
          <label>Gain <input type="number" aria-label={`${target} send gain`} min={0} max={4} step={.01} disabled={busy}
            defaultValue={send.gain} key={`${send.id}:${send.gain}`}
            onBlur={event => { const gain = event.currentTarget.valueAsNumber; if (Number.isFinite(gain) && gain >= 0 && gain <= 4 && gain !== send.gain) update({ gain }); }}/></label>
          <button disabled={busy} onClick={() => sends(mixer.sends.filter(item => item.id !== send.id))}>Remove send</button>
        </div>;
      })}
    </section>
  </div>;
}
