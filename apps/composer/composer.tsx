import { KickCurveEditor } from "../../../instruments-plugins/kick/editor/KickCurveEditor.tsx";
import type { KickCurves } from "../../../instruments-plugins/kick/curve-state.ts";
/// <reference path="../../../module-sdk/ui/css.d.ts" />
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DesktopProvider, DesktopWindow, EDITORS, useDesktop } from "../../prototypes/workflow/src/Desktop.tsx";
import "../../prototypes/workflow/src/styles.css";
import { Face as KickFace } from "../../../instruments-plugins/kick/editor/index.tsx";
import { Face as PsyBassFace } from "../../../instruments-plugins/psybass/editor/index.tsx";
import { Face as ProEqFace } from "../../../instruments-plugins/pro-eq/editor/index.tsx";
import { createFaceBridge } from "../../../module-sdk/ui/create-bridge.ts";
import type { EditorHost, ModuleDefinition } from "../../../module-sdk/src/index.ts";
import "../../../module-sdk/ui/kit/kit.css";
import { snapGrid } from "../../packages/engine/music/grid.ts";
import type { Project, Module, Note } from "../../packages/project/src/model.ts";
import type { Command } from "../../packages/project/src/commands.ts";
import "./composer.css";

type State = { kickCurves?: boolean; samples?: boolean; project: Project; definitions: ModuleDefinition[]; history: { undo: string[]; redo: string[] }; native: { playing: boolean; frame: number; callbacks: number; overBudget?: number; clippedSamples?: number }; warning: string; saved: boolean; context: { recent: { sequence: number; controlId: string; status: string }[] } };
type MenuAction = { label: string; run: () => void; disabled?: boolean };
type Menu = { x: number; y: number; title: string; actions: MenuAction[]; anchor: HTMLElement };

function CompositionMenu({ menu, close }: { menu: Menu; close: (restoreFocus?: boolean) => void }) {
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    popup.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    function dismiss(event: PointerEvent) {
      if (!popup.current?.contains(event.target as Node)) close(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [menu]);
  return <div ref={popup} className="composition-menu" role="menu" aria-label={menu.title}
    style={{ left: Math.max(0, Math.min(menu.x, innerWidth - 235)), top: Math.max(0, Math.min(menu.y, innerHeight - 45 - menu.actions.length * 30)) }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.key === "Tab") { close(false); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = Array.from(popup.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}>
    <div className="composition-menu-title">{menu.title}</div>
    {menu.actions.map(action => <button type="button" role="menuitem" key={action.label} disabled={action.disabled}
      onClick={() => { close(); action.run(); }}>{action.label}</button>)}
  </div>;
}

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
async function api(path: string, body?: unknown) {
  const response = await fetch(`/api/${path}`, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json(); if (!response.ok) throw new Error(result.message ?? "Request refused"); return result;
}
const pitchName = (pitch: number) => `${["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"][pitch % 12]}${Math.floor(pitch / 12) - 1}`;
function ModuleEditor({ instance, definition, state, refresh, send, problem }: { instance: Module; definition: ModuleDefinition; state: React.RefObject<State>; refresh: () => Promise<void>; send: (commands: Command[], label: string, expected?: number, key?: string) => Promise<void>; problem: (message: string) => void }) {
  const adapter = useMemo(() => {
    const host: EditorHost = {
      read(id) { const p = state.current.project, m = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)].find(m => m.id === id); if (!m) throw new Error("Module instance unavailable"); return { revision: p.revision, base: (m.state as { params: Record<string, number> }).params, applied: {} }; },
      preview() {}, clearPreview() {},
      async commit(edit) { await send([{ type: "instance.parameters", args: { instanceId: edit.instanceId, values: Object.entries(edit.values).map(([parameterId, value]) => ({ parameterId, value })) } }], "Module parameter gesture", edit.expectedRevision, edit.key); },
    };
    return createFaceBridge(instance.id, definition, host, problem);
  }, [instance.id, definition.id]);
  useEffect(() => () => adapter.close(), [adapter]);
  useEffect(() => adapter.refresh(), [state.current.project.revision]);
  const Face = definition.id === "studio.synth.kick" ? KickFace : definition.id === "studio.synth.psybass" ? PsyBassFace : ProEqFace;
  return <Face bridge={adapter.bridge} host="vst" />;
}
function Composer({ initial }: { initial: State }) {
  const desktop = useDesktop(), [state, setState] = useState(initial), stateRef = useRef(initial);
  const [notice, setNotice] = useState("Native composition preview · press Play to hear the project."), [busy, setBusy] = useState(false);
  const [clipId, setClip] = useState(initial.project.placements.find(c => c.kind === "pattern")?.id ?? ""), [sourceId, setSource] = useState(initial.project.sources[1]?.id ?? initial.project.sources[0]?.id ?? "");
  const [noteId, setNote] = useState(""), [editorId, setEditor] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [sampleMode, setSampleMode] = useState("hit");
  const sampleFile = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null), roll = useRef<HTMLDivElement>(null);
  stateRef.current = state;
  async function refresh() {
    const next: State = await api("state");
    // Concurrent playback polling can return an older snapshot after an edit.
    // Never replace a newer revision of the same project with that stale reply.
    if (next.project.id === stateRef.current.project.id && next.project.revision < stateRef.current.project.revision) return;
    stateRef.current = next; setState(next);
  }
  async function run(fn: () => Promise<void>) { setBusy(true); try { await fn(); } catch (error) { setNotice(String(error)); throw error; } finally { setBusy(false); } }
  const invoke = (fn: () => Promise<void>) => { void run(fn).catch(() => {}); };
  const send = async (commands: Command[], label: string, expected = stateRef.current.project.revision, key = uid("edit")) => {
    const p = stateRef.current.project;
    await api("command", { projectId: p.id, expectedRevision: expected, key, label, operation: "edit", commands }); await refresh(); setNotice(label);
  };
  async function history(operation: "undo" | "redo") { const p = stateRef.current.project; await api("command", { projectId: p.id, expectedRevision: p.revision, key: uid(operation), label: operation, operation, commands: [] }); await refresh(); setNotice(`${operation} · shared application history`); }
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout>;
    async function tick() { try { if (stateRef.current.native.playing) { await api("transport", { action: "status" }); if (active) await refresh(); } } catch (error) { if (active) setNotice(String(error)); } if (active) timer = setTimeout(tick, 350); }
    timer = setTimeout(tick, 350); return () => { active = false; clearTimeout(timer); };
  }, []);
  useEffect(() => { const el = roll.current; if (el) el.scrollTop = (107 - 36) * 22; }, []);
  useEffect(() => { const handler = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); invoke(async () => { await api("save", {}); await refresh(); setNotice("Project saved to the preview's project folder."); }); } }; window.addEventListener("keydown", handler); return () => window.removeEventListener("keydown", handler); }, []);
  const p = state.project, clips = p.placements.filter(c => c.kind === "pattern"), clip = clips.find(c => c.id === clipId) ?? clips[0];
  const pattern = p.patterns.find(pattern => pattern.id === clip?.contentId) ?? p.patterns[0], source = p.sources.find(s => s.id === sourceId) ?? p.sources[0];
  const notes = pattern?.notes.filter(n => n.sourceId === source?.id) ?? [], selected = notes.find(n => n.id === noteId);
  const instances = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)], editor = instances.find(m => m.id === editorId), definition = state.definitions.find(d => d.id === editor?.moduleId);
  const selectClip = (id: string) => { setClip(id); setNote(""); };
  function toggleStep(sourceId: string, step: number) {
    if (!pattern) return; const existing = pattern.notes.find(n => n.sourceId === sourceId && n.start === step * 240);
    invoke(() => send(existing ? [{ type: "note.remove", args: { noteId: existing.id } }] : [{ type: "note.add", args: { patternId: pattern.id, note: { id: uid("note"), sourceId, start: step * 240, duration: 220, pitch: sourceId === "kick" ? 36 : p.sources.find(s => s.id === sourceId)?.instrument.moduleId === "studio.synth.samplesynth" ? 60 : 31, velocity: .8 } } }], "Toggle step"));
  }
  function menuHandlers(title: string, actions: MenuAction[]) {
    return {
      onContextMenu(event: React.MouseEvent<HTMLElement>) {
        event.preventDefault(); event.stopPropagation();
        setMenu({ title, actions, anchor: event.currentTarget, x: event.clientX, y: event.clientY });
      },
      onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault(); event.stopPropagation();
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        setMenu({ title, actions, anchor: event.currentTarget, x: left, y: bottom });
      },
    };
  }
  function editAction(label: string, commands: () => Command[], disabled = false): MenuAction {
    return { label, disabled: busy || disabled, run: () => invoke(() => send(commands(), label, p.revision)) };
  }
  function openNotes(id: string) { setSource(id); setNote(""); desktop.open("piano"); }
  function addNote(pitch: number, start: number) {
    if (!pattern || !source || start >= pattern.length) return;
    invoke(() => send([{ type: "note.add", args: { patternId: pattern.id, note: { id: uid("note"), sourceId: source.id, start, duration: Math.min(220, pattern.length - start), pitch, velocity: .8 } } }], "Draw note", p.revision));
  }
  const bass = p.sources.find(item => item.instrument.moduleId === "studio.synth.psybass");
  const bassOnsets = p.placements.filter(item => item.kind === "pattern").flatMap(item => {
    const notes = p.patterns.find(pattern => pattern.id === item.contentId)?.notes ?? [];
    return notes.filter(note => note.sourceId === bass?.id && note.start >= item.offset && note.start < item.offset + item.duration).map(note => item.start + note.start - item.offset);
  });
  const bassOnsetMs = p.tempo.length === 1 && bassOnsets.length ? Math.min(...bassOnsets) * 60000 / (960 * p.tempo[0].bpm) : undefined;
  const observe = () => {};
  return <div className="app studio-app composer-app">
    <header className="topbar"><div className="brand"><span className="brand-mark">F</span><div><span className="wordmark">FRACTAL</span><span className="subtitle">NATIVE COMPOSITION PREVIEW</span></div></div><div className="project-heading"><strong>{p.name}</strong><small>{state.saved ? "Saved" : "In memory"} · revision {p.revision}</small></div><div className="transport"><button disabled={busy} onClick={() => invoke(async () => { await api("transport", { action: "play" }); await refresh(); setNotice("Playing native project audio. Structural edits pause; module parameter commits deliver live."); })}>▶ Play song</button><button disabled={busy || !state.native.playing} onClick={() => invoke(async () => { await api("transport", { action: "stop" }); await refresh(); })}>■ Stop</button><output>{(state.native.frame / 48000).toFixed(1)} s</output><span>{p.tempo[0].bpm} BPM</span></div></header>
    <nav className="workspace-toolbar" aria-label="Workspace editors">{EDITORS.map(item => <button key={item.id} onClick={() => desktop.open(item.id)}>{item.name}</button>)}<span className="toolbar-spacer"/><button disabled={busy || !state.history.undo.length} onClick={() => invoke(() => history("undo"))}>Undo</button><button disabled={busy || !state.history.redo.length} onClick={() => invoke(() => history("redo"))}>Redo</button><button disabled={busy} onClick={() => invoke(async () => { await api("save", {}); await refresh(); setNotice("Saved in the preview project folder."); })}>Save</button><a href="/api/archive" download>Download project</a><button disabled={busy} onClick={() => file.current?.click()}>Open project</button><input ref={file} type="file" accept=".json" hidden onChange={e => { const selected = e.target.files?.[0]; if (selected) invoke(async () => { await api("open", { archive: await selected.text() }); await refresh(); setEditor(""); setNote(""); }); e.target.value = ""; }}/><button disabled={busy} onClick={() => invoke(async () => { setNotice("Rendering native WAV…"); const result = await api("export", {}); const a = document.createElement("a"); a.href = result.url; a.download = "Fractal-composition.wav"; a.click(); setNotice("Native WAV exported."); })}>Export WAV</button></nav>
    <div className="desktop-shell browser-hidden"><main className="desktop-canvas" ref={desktop.canvas} aria-label="Fractal composition desktop">
      <DesktopWindow id="playlist" onInteraction={observe} subtitle="Real linked pattern placements"><div className="composer-panel"><h2>Arrangement</h2><p>Selected: {clip?.id} · {pattern?.name} · {clips.filter(c => c.contentId === pattern?.id).length} linked placements</p><div className="composer-clips">{clips.map(c => <button key={c.id} aria-label={`Select ${c.id}`} {...menuHandlers(`Bar ${Math.floor(c.start / 3840) + 1}`, [
        { label: "Select clip", run: () => selectClip(c.id) },
        editAction("Make unique", () => [{ type: "pattern.make_unique", args: { placementId: c.id, patternId: uid("pattern"), noteIds: p.patterns.find(item => item.id === c.contentId)!.notes.map(() => uid("note")) } }]),
        editAction("Repeat linked", () => [{ type: "placement.add", args: { ...c, id: uid("clip"), start: c.start + c.duration } }], c.start + c.duration * 2 > p.end),
        editAction("Remove clip", () => [{ type: "placement.remove", args: { placementId: c.id } }]),
      ])} className={clip?.id === c.id ? "selected" : ""} onClick={() => selectClip(c.id)}><strong>Bar {(c.start / 3840 + 1).toFixed(0)}</strong><span>{p.patterns.find(pattern => pattern.id === c.contentId)?.name}</span></button>)}</div><div className="composer-actions"><button disabled={busy || !clip} onClick={() => invoke(() => send([{ type: "pattern.make_unique", args: { placementId: clip.id, patternId: uid("pattern"), noteIds: pattern.notes.map(() => uid("note")) } }], "Make notes unique; keep sound and effects shared"))}>Make unique</button><button disabled={busy || !clip || clip.start + clip.duration * 2 > p.end} onClick={() => invoke(() => send([{ type: "placement.add", args: { ...clip, id: uid("clip"), start: clip.start + clip.duration } }], "Repeat linked pattern"))}>Repeat linked</button><label>Start bar<input aria-label="Selected clip start bar" type="number" min={1} max={8} value={clip ? clip.start / 3840 + 1 : 1} disabled={busy || !clip} onChange={e => { const start = (Number(e.target.value) - 1) * 3840; if (clip && start >= 0 && start + clip.duration <= p.end) invoke(() => send([{ type: "placement.edit", args: { placementId: clip.id, laneId: clip.laneId, start, duration: clip.duration, offset: clip.offset } }], "Move clip")); }}/></label></div></div></DesktopWindow>
      <DesktopWindow id="rack" onInteraction={observe} subtitle="Edits play through the native engine"><div className="composer-panel"><h2>{pattern?.name}</h2>
        {state.samples && <div className="composer-actions"><button disabled={busy} onClick={() => sampleFile.current?.click()}>Add WAV instrument</button>
          <label>Play mode <select value={sampleMode} onChange={event => setSampleMode(event.target.value)}><option value="hit">One-shot</option><option value="gate">Follow note</option></select></label>
          <input ref={sampleFile} type="file" accept=".wav,audio/wav" hidden onChange={event => {
            const wav = event.currentTarget.files?.[0]; event.currentTarget.value = "";
            if (!wav) return;
            invoke(async () => {
              const query = new URLSearchParams({ name: wav.name.replace(/\.wav$/i, ""), revision: String(p.revision), mode: sampleMode });
              const response = await fetch(`/api/sample?${query}`, { method: "POST", body: wav });
              const result = await response.json();
              if (!response.ok) throw new Error(result.message);
              await refresh(); setSource(result.sourceId); setNote(""); setNotice("WAV instrument ready. Add notes with the rack or piano roll.");
            });
          }}/></div>}
        {p.sources.map(s => <div className="rack-row" key={s.id}><button className={`rack-source ${source?.id === s.id ? "active" : ""}`} {...menuHandlers(s.name, [
        { label: "Open instrument", run: () => { setSource(s.id); setNote(""); setEditor(s.instrument.id); } },
        { label: "Open piano roll", run: () => openNotes(s.id) },
        { label: "Show mixer", run: () => desktop.open("mixer") },
      ])} onClick={() => { setSource(s.id); setNote(""); setEditor(s.instrument.id); }}>{s.name}</button><div className="step-grid">{Array.from({ length: 16 }, (_, step) => <button key={step} disabled={busy} className={`step ${pattern?.notes.some(n => n.sourceId === s.id && n.start === step * 240) ? "on" : ""}`} aria-label={`${s.name} step ${step + 1}`} onClick={() => toggleStep(s.id, step)}>{step + 1}</button>)}</div></div>)}<p className="browser-note">Notes are real application data. Pattern repeats share their notes until Make unique.</p></div></DesktopWindow>
      <DesktopWindow id="piano" onInteraction={observe} subtitle="84 pitch rows; real MIDI notes"><div className="composer-panel"><div className="composer-actions"><h2>{source?.name}</h2><select aria-label="Piano roll source" value={source?.id} onChange={e => { setSource(e.target.value); setNote(""); }}>{p.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div><div className="composer-roll" ref={roll}>{Array.from({ length: 84 }, (_, index) => 107 - index).map(pitch => <div className="composer-pitch-row" key={pitch}><span>{pitchName(pitch)}</span><div className="composer-note-lane" role="button" tabIndex={0} aria-label={`Draw ${pitchName(pitch)}`} {...menuHandlers(pitchName(pitch), [
        { label: "Draw note at pattern start", disabled: busy || !source || !pattern, run: () => addNote(pitch, 0) },
      ])} onContextMenu={event => {
        const box = event.currentTarget.getBoundingClientRect();
        const tick = Math.round(snapGrid((event.clientX - box.left) / box.width * (pattern?.length ?? 0) / 960, .25) * 960);
        menuHandlers(pitchName(pitch), [{ label: "Draw note here", disabled: busy || !source || !pattern || tick >= pattern.length, run: () => addNote(pitch, tick) }]).onContextMenu(event);
      }} onClick={event => { if (busy || !pattern || !source || event.target !== event.currentTarget) return; const box = event.currentTarget.getBoundingClientRect(), start = Math.round(snapGrid((event.clientX - box.left) / box.width * pattern.length / 960, .25) * 960); if (start + 220 <= pattern.length) invoke(() => send([{ type: "note.add", args: { patternId: pattern.id, note: { id: uid("note"), sourceId: source.id, start, duration: 220, pitch, velocity: .8 } } }], "Draw note")); }}>{notes.filter(n => n.pitch === pitch).map(n => <button key={n.id} aria-label={`Select note ${n.id}`} {...menuHandlers(pitchName(n.pitch), [
        { label: "Edit note", run: () => setNote(n.id) },
        editAction("Delete note", () => [{ type: "note.remove", args: { noteId: n.id } }]),
      ])} className={selected?.id === n.id ? "selected" : ""} style={{ left: `${n.start / pattern.length * 100}%`, width: `${n.duration / pattern.length * 100}%` }} onClick={() => setNote(n.id)}>{pitchName(n.pitch)}</button>)}</div></div>)}</div>{selected && <NoteFields key={`${selected.id}:${p.revision}`} note={selected} disabled={busy} commit={note => invoke(() => send([{ type: "note.edit", args: { noteId: selected.id, start: note.start, duration: note.duration, pitch: note.pitch, velocity: note.velocity } }], "Edit note"))} remove={() => invoke(() => send([{ type: "note.remove", args: { noteId: selected.id } }], "Delete note"))}/>}</div></DesktopWindow>
      <DesktopWindow id="mixer" onInteraction={observe} subtitle="Independent channels and ordered native inserts"><div className="composer-panel">{p.mixers.map(m => <div className="composer-mixer" key={m.id}><strong>{m.name}</strong><label>Gain<input aria-label={`${m.name} gain`} type="range" min={0} max={1.5} step={.01} defaultValue={m.gain} key={`${m.id}:${p.revision}`} disabled={busy} onPointerUp={e => invoke(() => send([{ type: "mixer.level", args: { mixerId: m.id, gain: Number(e.currentTarget.value), pan: m.pan, mute: m.mute, solo: false } }], "Mixer gain"))}/></label><button disabled={busy} aria-pressed={m.mute} onClick={() => invoke(() => send([{ type: "mixer.level", args: { mixerId: m.id, gain: m.gain, pan: m.pan, mute: !m.mute, solo: false } }], "Mixer mute"))}>{m.mute ? "Unmute" : "Mute"}</button>{m.inserts.map(fx => <button key={fx.id} onClick={() => setEditor(fx.id)}>Pro EQ · {fx.id}</button>)}</div>)}<p className="browser-note">Source → its mixer → master. Structural edits currently pause playback; press Play to hear the updated graph.</p></div></DesktopWindow>
      <DesktopWindow id="automation" onInteraction={observe} subtitle="Engine delivery increment in progress"><div className="composer-panel"><h2>Automation</h2><p>Stored curves are compiled into native control events. Capture and Touch takeover controls are still being connected.</p></div></DesktopWindow>
      <DesktopWindow id="context" onInteraction={observe} subtitle="Application state and actual host telemetry"><div className="composer-panel"><h2>Native playback</h2><p>{state.native.playing ? "Playing" : "Stopped"} · {state.native.callbacks} callbacks</p><p>Over-budget callbacks: {state.native.overBudget ?? 0}<br/>Output guard clipped samples: {state.native.clippedSamples ?? 0}</p><p>Full platform/performance qualification and human listening remain pending.</p><h3>Recent application gestures</h3>{state.context.recent.map(g => <p key={g.sequence}>{g.controlId} · {g.status}</p>)}</div></DesktopWindow>
    </main></div>
    {editor && definition && <div className="composer-modal" role="dialog" aria-modal="true" aria-label={`${definition.id} editor`}><div className="composer-module"><header><strong>{p.sources.find(s => s.instrument.id === editor.id)?.name ?? "Pro EQ"}</strong><button onClick={() => setEditor("")}>Close module</button></header>
      {state.kickCurves && editor.moduleId === "studio.synth.kick" && <KickCurveEditor key={`${p.id}:${editor.id}:curves`}
        saved={(editor.state as { kickCurves?: KickCurves }).kickCurves} bassOnsetMs={bassOnsetMs}
        commit={curves => send([{ type: "kick.curves", args: { instanceId: editor.id, curves } }], "Edit Kick curves", p.revision)}
        render={async (withBass, curves) => {
          const response = await fetch("/api/kick-audition", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instanceId: editor.id, withBass, curves }) });
          if (!response.ok) throw new Error("Native Kick audition failed");
          return response.arrayBuffer();
        }}/>}
      {editor.moduleId === "studio.synth.samplesynth" ? <section className="composer-panel" aria-label="Resident Sample Synth">
        <h2>Sample Synth</h2><p>{p.sources.find(s => s.instrument.id === editor.id)?.name} · C4 at original pitch by default</p>
        <div className="composer-actions">{definition.parameters.filter(spec => spec.owner !== "host").map(spec => {
          const value = (editor.state as { params: Record<string, number> }).params[spec.id];
          const commit = (next: number) => { if (value !== next && Number.isFinite(next)) invoke(() => send([{ type: "instance.parameters", args: { instanceId: editor.id, values: [{ parameterId: spec.id, value: next }] } }], `Set ${spec.name}`)); };
          return spec.id === "reverse" || spec.id === "one_shot" ? <label key={spec.id}>{spec.id === "reverse" ? "Reverse" : "One-shot"}<input type="checkbox" disabled={busy} checked={value === 1} onChange={event => commit(event.target.checked ? 1 : 0)}/></label> :
            <label key={`${spec.id}:${value}`}>{spec.name} {spec.unit}<input type="number" disabled={busy} min={spec.min} max={spec.max} step="any" defaultValue={value} onBlur={event => {
              const raw = event.currentTarget.valueAsNumber;
              if (!Number.isFinite(raw) || raw === value) return;
              commit(Math.max(spec.min, Math.min(spec.max, spec.min + Math.round((raw - spec.min) / spec.step) * spec.step)));
            }}/></label>;
        })}</div>
      </section> : state.kickCurves && editor.moduleId === "studio.synth.kick" ? <details><summary>Classic controls and output shaping</summary>{(editor.state as { kickCurves?: KickCurves }).kickCurves && <p>Pitch and Amp curves control tuning and envelope. Click, drive, clipping and level remain available below.</p>}{<ModuleEditor key={`${p.id}:${editor.id}`} instance={editor} definition={definition} state={stateRef} refresh={refresh} send={send} problem={setNotice}/>}</details> : <ModuleEditor key={`${p.id}:${editor.id}`} instance={editor} definition={definition} state={stateRef} refresh={refresh} send={send} problem={setNotice}/>}</div></div>}
    {menu && <CompositionMenu menu={menu} close={(restoreFocus = true) => { setMenu(null); if (restoreFocus) menu.anchor.focus(); }} />}
    <footer className="bottom-status"><span role="status">{state.warning || notice}</span><span>Native 48 kHz · automation capture pending</span></footer>
  </div>;
}
function NoteFields({ note, disabled, commit, remove }: { note: Note; disabled: boolean; commit: (note: Note) => void; remove: () => void }) {
  const [draft, setDraft] = useState(note);
  return <form className="composer-note-fields" onSubmit={e => { e.preventDefault(); commit(draft); }}>{(["pitch", "start", "duration", "velocity"] as const).map(key => <label key={key}>{key}<input aria-label={`Note ${key}`} type="number" value={draft[key]} min={key === "duration" ? 1 : 0} max={key === "pitch" ? 127 : key === "velocity" ? 1 : undefined} step={key === "velocity" ? .01 : 1} disabled={disabled} onChange={e => setDraft({ ...draft, [key]: Number(e.target.value) })}/></label>)}<button disabled={disabled}>Apply note</button><button type="button" disabled={disabled} onClick={remove}>Delete note</button></form>;
}
const initial = await api("state");
createRoot(document.getElementById("root")!).render(<DesktopProvider><Composer initial={initial}/></DesktopProvider>);
