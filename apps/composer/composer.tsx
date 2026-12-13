/// <reference path="../desktop/bridge.d.ts" />
import { KickCurveEditor } from "../../../instruments-plugins/kick/editor/KickCurveEditor.tsx";
import { curveDefaults, validateKickCurves, type KickCurves } from "../../../instruments-plugins/kick/curve-state.ts";
/// <reference path="../../../module-sdk/ui/css.d.ts" />
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DesktopProvider, DesktopWindow, EDITORS, useDesktop } from "../../prototypes/workflow/src/Desktop.tsx";
import "../../prototypes/workflow/src/styles.css";
import { Face as KickFace } from "../../../instruments-plugins/kick/editor/index.tsx";
import { Face as PsyBassFace } from "../../../instruments-plugins/psybass/editor/index.tsx";
import { Face as ProEqFace } from "../../../instruments-plugins/pro-eq/editor/index.tsx";
import { createFaceBridge, type FactoryPreset } from "../../../module-sdk/ui/create-bridge.ts";
import { initialState, physical, toNormalized, type Parameter, type EditorHost, type ModuleDefinition } from "../../../module-sdk/src/index.ts";
import "../../../module-sdk/ui/kit/kit.css";
import { snapGrid } from "../../packages/engine/music/grid.ts";
import type { KickClick } from "../../packages/engine/kick-click.ts";
import { tickAtFrame } from "../../packages/engine/automation.ts";
import { AutomationEditor, type CopiedAutomationValue } from "./AutomationEditor.tsx";
import { AssetsBrowser, assetDragType } from "./AssetsBrowser.tsx";
import { MixerPanel, moduleName } from "./Mixer.tsx";
import { Face as DelayFace } from "../../../instruments-plugins/delay/editor/index.tsx";
import { Face as ProFilterFace } from "../../../instruments-plugins/pro-filter/editor/index.tsx";
import { Face as ProMbFace } from "../../../instruments-plugins/promb/editor/index.tsx";
import { Face as Space3dFace } from "../../../instruments-plugins/space3d/editor/index.tsx";
import { Face as FmFace } from "../../../instruments-plugins/fm/editor/index.tsx";
import { QuickEditDialog, type QuickEdit } from "./QuickEdit.tsx";
import { MusicStudio, type MusicDestination } from "./MusicStudio.tsx";
import { Playlist } from "./Playlist.tsx";
import { TimeMarks, useTimeMarks, useWidth, type Placement, type TimeRange } from "./Timeline.tsx";
import { barAt } from "../../packages/engine/musical-grid.ts";
import { compatibleInstrumentSettings, MAX_FX_CHANNEL, PPQ, mixerChannelNumbers, type Project, type Module, type Note, type Entity } from "../../packages/project/src/model.ts";
import type { Command } from "../../packages/project/src/commands.ts";
import "./composer.css";

type WorkspaceContext = { selection: (Entity & { available: boolean })[]; focus: string; range: TimeRange };
type State = { observation?: number; workspaceStamp?: number; workspaceActor?: string; agent?: { available: boolean; enabled: boolean }; kickCurves?: boolean; samples?: boolean; music?: boolean; stretch?: boolean; presets?: Record<string, FactoryPreset[]>; project: Project; definitions: ModuleDefinition[]; history: { undo: string[]; redo: string[] }; native: { meterValues?: Record<string, Record<string, number>>; playing: boolean; auditioningPattern?: string; looping?: boolean; loopUnderruns?: number; streamUnderruns?: number; frame: number; callbacks: number; overBudget?: number; clippedSamples?: number }; warning: string; saved: boolean; context: WorkspaceContext & { recent: { sequence: number; controlId: string; status: string }[] } };
const audioFileName = /\.(wav|aiff?|mp3)$/i;
const rackInstruments = [{ id: "studio.synth.kick", name: "Kick" }, { id: "studio.synth.psybass", name: "Psy Bass" }, { id: "studio.synth.fm", name: "FM Synth Pro" }];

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
type CopiedParameter = { unit: string; min: number; max: number; value: number };

type SetPlayheadPoint = (instanceId: string, parameterId: string) => Promise<void>;
type OpenAutomation = (instance: Module, definition: ModuleDefinition, ids: string[]) => Promise<void>;

function ModuleEditor({ instance, definition, state, refresh, send, problem, openAutomation, setPlayheadPoint, quickEdit, clipboard }: { instance: Module; definition: ModuleDefinition; state: React.RefObject<State>; refresh: () => Promise<void>; send: (commands: Command[], label: string, expected?: number, key?: string) => Promise<void>; problem: (message: string) => void; openAutomation: OpenAutomation; setPlayheadPoint: SetPlayheadPoint; quickEdit: (edit: QuickEdit) => void; clipboard: React.RefObject<CopiedParameter | undefined> }) {
  const automationRef = useRef(openAutomation);
  automationRef.current = openAutomation;
  const playheadRef = useRef(setPlayheadPoint);
  playheadRef.current = setPlayheadPoint;
  const adapter = useMemo(() => {
    type Touch = { key: string; clipId: string; projectId: string; revision: number; targets: string[]; values?: Record<string, number>; pending?: Promise<void>; error?: unknown };
    let touch: Touch | undefined;
    function pump(session: Touch) {
      if (session.pending) return session.pending;
      session.pending = (async () => {
        while (session.values) {
          const values = session.values;
          session.values = undefined;
          try {
            await api("touch", { action: "update", key: session.key, clipId: session.clipId, projectId: session.projectId, revision: session.revision, instanceId: instance.id, values });
          } catch (error) { session.error = error; session.values = undefined; break; }
        }
      })().finally(() => { session.pending = undefined; });
      return session.pending;
    }
    const host: EditorHost = {
      read(id) { const p = state.current.project, m = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)].find(m => m.id === id); if (!m) throw new Error("Module instance unavailable"); return { revision: p.revision, base: (m.state as { params: Record<string, number> }).params, applied: state.current.native.meterValues?.[id] ?? {} }; },
      preview(id, values) {
        const { project, native } = state.current;
        if (!native.playing || native.looping || native.auditioningPattern) return;
        const tick = tickAtFrame(project.tempo, native.frame, project.end);
        const clip = project.placements.find(item => {
          const curve = project.automation.find(curve => curve.id === item.contentId);
          if (item.kind !== "automation" || tick < item.start || tick >= item.start + item.duration || curve?.mode !== "touch") return false;
          const targets = curve.targets.map(target => target.parameterId);
          if (!curve.targets.every(target => target.instanceId === id && Object.hasOwn(values, target.parameterId))) return false;
          // Pro EQ reserves Q in a two-axis drag because the gesture can become a pinch.
          const extra = definition.id === "studio.synth.proeq" && targets.length === 2
            ? targets.find(parameter => /^b[1-8]_freq$/.test(parameter))?.replace("_freq", "_q") : undefined;
          return Object.keys(values).every(parameter => targets.includes(parameter) || parameter === extra);
        });
        if (!clip && !touch) return;
        if (!touch) {
          const targets = project.automation.find(item => item.id === clip!.contentId)!.targets.map(item => item.parameterId);
          touch = { key: crypto.randomUUID(), clipId: clip!.id, projectId: project.id, revision: project.revision, targets };
        }
        if (!touch.error) {
          touch.values = Object.fromEntries(touch.targets.map(parameter => [parameter, values[parameter]]));
          void pump(touch);
        }
      },
      clearPreview() {
        const session = touch; touch = undefined;
        if (!session) return;
        session.values = undefined;
        void Promise.resolve(session.pending).then(() => api("touch", { action: "cancel", key: session.key })).catch(error => problem(String(error)));
      },
      async commit(edit) {
        const session = touch;
        if (session) {
          await session.pending;
          if (session.error) throw session.error;
          const base = host.read(edit.instanceId, edit.pin).base;
          const additional = Object.entries(edit.values).filter(([id, value]) => !session.targets.includes(id) && value !== base[id]).map(([parameterId, value]) => ({ parameterId, value }));
          await api("touch", { action: "commit", key: session.key, additional });
          touch = undefined;
          await refresh();
          return;
        }
        await send([{ type: "instance.parameters", args: { instanceId: edit.instanceId, values: Object.entries(edit.values).map(([parameterId, value]) => ({ parameterId, value })) } }], "Module parameter gesture", edit.expectedRevision, edit.key);
      },
    };
    const adapter = createFaceBridge(instance.id, definition, host, problem, undefined, state.current.presets?.[definition.id] ?? []);
    const permitted = (id: string) => definition.parameters.some(spec => spec.id === id && spec.automation && spec.owner !== "host");
    const editable = (id: string) => definition.parameters.find(spec => spec.id === id && spec.owner !== "host" && spec.direction === "input");
    function compatible(spec: Parameter) {
      const copied = clipboard.current;
      return copied && copied.unit === spec.unit && copied.min === spec.min && copied.max === spec.max
        && physical(spec, copied.value) === copied.value ? copied : undefined;
    }
    async function change(spec: Parameter, value: number, label: string) {
      const current = state.current.project;
      const next = physical(spec, value);
      if (next === adapter.bridge.get(spec.id).base) return;
      await send([{ type: "instance.parameters", args: { instanceId: instance.id, values: [{ parameterId: spec.id, value: next }] } }],
        label, current.revision);
    }
    adapter.bridge.menu = {
      items(id) {
        const spec = editable(id);
        if (!spec) return [];
        const pair = definition.editor.xy.find(group => group.parameters.includes(id) && group.parameters.every(permitted));
        return [
          ...(permitted(id) ? [{ id: "automation", label: "Create or open automation clip", group: "Automation" },
            { id: "automation-playhead", label: "Set automation point at playhead", group: "Automation" },
            ...(pair ? [{ id: pair.id, label: "Create or open paired XY automation", group: "Automation" }] : [])] : []),
          { id: "reset-value", label: "Reset to default", group: "Value" },
          { id: "exact-value", label: "Type exact value…", group: "Value" },
          { id: "copy-value", label: "Copy value", group: "Value" },
          { id: "paste-value", label: "Paste value", group: "Value", disabled: !compatible(spec) },
        ];
      },
      async run(id, action) {
        const spec = editable(id);
        if (!spec) return false;
        if (action === "reset-value") await change(spec, spec.default, `Reset ${spec.name}`);
        else if (action === "copy-value") {
          clipboard.current = { unit: spec.unit, min: spec.min, max: spec.max, value: adapter.bridge.get(id).base };
        } else if (action === "paste-value") {
          const copied = compatible(spec);
          if (!copied) return { problem: "Copy a value from a control with the same units and range." };
          await change(spec, copied.value, `Paste ${spec.name}`);
        } else if (action === "exact-value") {
          const projectId = state.current.project.id;
          quickEdit({ kind: "number", title: `Edit ${spec.name}`,
            label: spec.unit ? `Value (${spec.unit})` : `Value (${spec.min} to ${spec.max})`,
            value: adapter.bridge.get(id).base, min: spec.min, max: spec.max, step: "any", apply: value => {
              if (state.current.project.id !== projectId) { problem("The project changed before the value was applied."); return; }
              void change(spec, value, `Set ${spec.name}`).catch(error => problem(String(error)));
            },
          });
        } else if (action === "automation-playhead") {
          await playheadRef.current(instance.id, id);
        } else {
          const pair = definition.editor.xy.find(group => group.id === action && group.parameters.includes(id));
          await automationRef.current(instance, definition, pair?.parameters ?? [id]);
        }
        return true;
      },
    };
    return adapter;
  }, [instance.id, definition.id, quickEdit, clipboard]);
  useEffect(() => () => adapter.close(), [adapter]);
  useEffect(() => adapter.refresh(), [state.current.project.revision]);
  const faces = {
    "studio.synth.kick": KickFace, "studio.synth.psybass": PsyBassFace, "studio.synth.proeq": ProEqFace,
    "studio.synth.delay": DelayFace, "studio.synth.profilter": ProFilterFace, "studio.synth.space3d": Space3dFace, "studio.synth.promb": ProMbFace,
    "studio.synth.fm": FmFace,
  };
  const Face = faces[definition.id as keyof typeof faces];
  if (!Face) return <p>Module editor unavailable.</p>;
  return <Face bridge={adapter.bridge} host="vst" />;
}
function Composer({ initial }: { initial: State }) {
  const desktop = useDesktop(), [state, setState] = useState(initial), stateRef = useRef(initial);
  const [notice, setNotice] = useState("Native composition preview · press Play to hear the project."), [busy, setBusy] = useState(false);
  const [clipId, setClip] = useState(initial.project.placements.find(c => c.kind === "pattern")?.id ?? ""), [sourceId, setSource] = useState(initial.project.sources[1]?.id ?? initial.project.sources[0]?.id ?? "");
  const [noteIds, setNoteIds] = useState<string[]>([]), [editorId, setEditor] = useState("");
  const setNote = (id: string) => setNoteIds(id ? [id] : []);
  const noteClipboard = useRef<Omit<Note, "id" | "sourceId">[]>([]);
  const [filesOpen, setFilesOpen] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [playMode, setPlayMode] = useState<"song" | "pattern">("song");
  const [rangeOpen, setRangeOpen] = useState(false);
  const [startBar, setStartBar] = useState(1), [lastBar, setLastBar] = useState(2);
  const [automationId, setAutomation] = useState("");
  const [playlistId, setPlaylistId] = useState("");
  const [selectionRange, setSelectionRange] = useState<TimeRange>();
  const latestWorkspace = useRef(-1), workspaceTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  function publishWorkspace(entities: Entity[], focus: string, range?: TimeRange) {
    if (!stateRef.current.agent?.enabled) return;
    clearTimeout(workspaceTimer.current);
    const { id: projectId, revision: expectedRevision } = stateRef.current.project;
    workspaceTimer.current = setTimeout(() => {
      void api("workspace", { projectId, expectedRevision, focus, selected: entities, range: range ?? { start: 0, end: 0 } })
        .catch(() => {}); // Refreshes reconcile an edit that overtakes a transient selection.
    }, 70);
  }
  useEffect(() => () => clearTimeout(workspaceTimer.current), []);
  const [pianoZoom, setPianoZoom] = useState(1);
  const [pianoRuler, pianoWidth] = useWidth<HTMLDivElement>();
  const [menu, setMenu] = useState<Menu | null>(null);
  const [quickEdit, setQuickEdit] = useState<QuickEdit>();
  const parameterClipboard = useRef<CopiedParameter>(undefined);
  const automationClipboard = useRef<CopiedAutomationValue>(undefined);
  const instrumentClipboard = useRef<{ projectId: string; settings: Module }>(undefined);
  const [focusedMixer, setFocusedMixer] = useState("");

  const [sampleMode, setSampleMode] = useState("hit");
  const [assetsOpen, setAssetsOpen] = useState(() => innerWidth > 900);
  const [musicDestination, setMusicDestination] = useState<MusicDestination>();
  const [assetsWidth, setAssetsWidth] = useState(252);
  const [assetDragOver, setAssetDragOver] = useState(false);
  const sampleFile = useRef<HTMLInputElement>(null), kickPresetFile = useRef<HTMLInputElement>(null), kickClickFile = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null), relink = useRef<HTMLInputElement>(null);
  stateRef.current = state;
  async function refresh() {
    const next: State = await api("state");
    // Concurrent playback polling can return an older snapshot after an edit.
    // Never replace a newer revision of the same project with that stale reply.
    if (next.project.id === stateRef.current.project.id && next.project.revision < stateRef.current.project.revision) return;
    if (next.project.id === stateRef.current.project.id && next.project.revision === stateRef.current.project.revision) next.project = stateRef.current.project;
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
    async function tick() {
      try {
        if (stateRef.current.native.playing) {
          await api("transport", { action: "status" });
          if (active) await refresh();
        } else if (stateRef.current.agent?.enabled) {
          const next = await api("observe");
          if (active && next.observation !== stateRef.current.observation) await refresh();
        }
      } catch (error) { if (active) setNotice(String(error)); }
      if (active) timer = setTimeout(tick, 350);
    }
    timer = setTimeout(tick, 350); return () => { active = false; clearTimeout(timer); };
  }, []);

  const p = state.project, clips = p.placements.filter(c => c.kind === "pattern"), clip = clips.find(c => c.id === clipId) ?? clips[0];
  const pattern = p.patterns.find(pattern => pattern.id === clip?.contentId) ?? p.patterns[0], source = p.sources.find(s => s.id === sourceId) ?? p.sources[0];
  const notes = useMemo(() => pattern?.notes.filter(note => note.sourceId === source?.id) ?? [], [pattern, source?.id]);
  const notesByPitch = useMemo(() => {
    const rows = new Map<number, Note[]>();
    for (const note of notes) {
      const row = rows.get(note.pitch);
      if (row) row.push(note);
      else rows.set(note.pitch, [note]);
    }
    return rows;
  }, [notes]);
  const selectedIds = new Set(noteIds);
  const selectedNotes = notes.filter(note => selectedIds.has(note.id));
  const selected = notes.find(note => note.id === noteIds[0]) ?? selectedNotes[0];
  const centerPitch = notes[0]?.pitch ?? (source?.id === "kick" ? 36 : 60);
  const attachRoll = useCallback((node: HTMLDivElement | null) => {
    if (node) node.scrollTop = Math.max(0, (127 - centerPitch) * 22 - node.clientHeight / 2 + 24);
  }, [centerPitch, source?.id, pattern?.id]);
  const patternLength = pattern?.length ?? 3840;
  const pianoMarks = useTimeMarks(p.meter, 0, patternLength, pianoWidth);
  const playTick = state.native.playing && !state.native.auditioningPattern ? tickAtFrame(p.tempo, state.native.frame, p.end) : undefined;
  const instances = [...p.sources.map(s => s.instrument), ...p.mixers.flatMap(m => m.inserts)], editor = instances.find(m => m.id === editorId), definition = state.definitions.find(d => d.id === editor?.moduleId);
  const editorSource = p.sources.find(item => item.instrument.id === editorId);
  const editorMixer = editorSource?.mixerId ?? p.mixers.find(item => item.inserts.some(fx => fx.id === editorId))?.id;
  useEffect(() => {
    const stamp = state.workspaceStamp ?? 0;
    if (stamp <= latestWorkspace.current) return;
    latestWorkspace.current = stamp;
    if (state.workspaceActor !== "mcp") return;
    const { context } = state;
    setSelectionRange(context.range.end > context.range.start ? context.range : undefined);
    if (context.focus === "mixer") setFocusedMixer(context.selection.find(item => item.kind === "mixer" && item.available)?.id ?? "");
    const chosen = context.selection.find(item => item.available);
    if (chosen?.kind === "placement") {
      const placed = p.placements.find(item => item.id === chosen.id);
      if (placed) {
        setPlaylistId(placed.id);
        if (placed.kind === "pattern") { setClip(placed.id); setNote(""); }
        if (placed.kind === "automation") setAutomation(placed.id);
      }
    }
    if (chosen?.kind === "note") {
      const pattern = p.patterns.find(item => item.notes.some(note => note.id === chosen.id));
      const placed = p.placements.find(item => item.kind === "pattern" && item.contentId === pattern?.id);
      const note = pattern?.notes.find(item => item.id === chosen.id);
      if (placed && pattern && note) {
        const selected = new Set(context.selection.filter(item => item.kind === "note" && item.available).map(item => item.id));
        setClip(placed.id);
        setSource(note.sourceId);
        setNoteIds(pattern.notes.filter(item => item.sourceId === note.sourceId && selected.has(item.id)).map(item => item.id));
      }
    }
    if (chosen?.kind === "source") { setSource(chosen.id); setNote(""); }
    if (["playlist", "rack", "piano", "automation", "mixer", "context"].includes(context.focus)) {
      desktop.open(context.focus as Parameters<typeof desktop.open>[0]);
    }
  }, [state.workspaceStamp, state.workspaceActor, state.context, p, desktop]);
  const fxNumbers = useMemo(() => mixerChannelNumbers(p.mixers), [p.mixers]);
  const editorNumber = editorMixer === undefined ? undefined : fxNumbers.get(editorMixer);
  async function routeInstrument(instrument: Project["sources"][number], number: number) {
    if (fxNumbers.get(instrument.mixerId) === number) return;
    await send([{ type: "source.fx", args: { sourceId: instrument.id, fxChannel: number, newMixerId: uid("mix") } }],
      `Route ${instrument.name} to FX ${String(number).padStart(2, "0")}`, p.revision);
  }
  function showMixer(mixerId: string) {
    if (!p.mixers.some(item => item.id === mixerId)) return;
    setFocusedMixer(mixerId);
    desktop.open("mixer");
    publishWorkspace([{ kind: "mixer", id: mixerId }], "mixer", selectionRange);
  }
  function askFx(title: string, mixerId: string, apply: (number: number) => void) {
    setQuickEdit({ kind: "number", title, label: "FX channel (0 is Master)",
      value: fxNumbers.get(mixerId) ?? 0, min: 0, max: MAX_FX_CHANNEL, step: 1, apply });
  }
  function routeAudio(clip: Placement) {
    if (!("audio" in clip)) return;
    const initial = fxNumbers.get(clip.audio.mixerId);
    askFx("Route audio clip", clip.audio.mixerId, number => {
      if (number !== initial) invoke(() => send([{ type: "audio.fx", args: {
        placementId: clip.id, fxChannel: number, newMixerId: uid("mix"),
      } }], `Route clip to FX ${String(number).padStart(2, "0")}`, p.revision));
    });
  }
  function openMusic(target?: TimeRange, laneId = "") {
    const project = stateRef.current.project;
    const first = barAt(project.meter, Math.min(target?.start ?? clip?.start ?? 0, project.end - 1));
    let end = first.end;
    for (let i = 1; i < 4 && end < project.end; i++) end = barAt(project.meter, end).end;
    setMusicDestination({ start: target?.start ?? first.start, end: Math.min(target?.end ?? end, project.end), laneId });
  }
  function replaceSection(clip: Placement, range: TimeRange) {
    setQuickEdit({ kind: "text", title: "Replace selected section", label: "Describe the change",
      value: "", maxLength: 350, apply: prompt => invoke(async () => {
        const project = stateRef.current.project;
        await api("music/repaint", { projectId: project.id, expectedRevision: project.revision, placementId: clip.id,
          ...range, prompt, seed: "random", alternatives: 2 });
        openMusic(range, clip.laneId);
        setNotice("Section replacement queued.");
      }),
    });
  }
  function splitStems(clip: Placement) {
    setQuickEdit({ kind: "choice", title: "Split stems", label: "Separation",
      choices: [{ value: "two", label: "Vocals + Backing" }, { value: "four", label: "Vocals / Drums / Bass / Other" }],
      apply: split => invoke(async () => {
        const project = stateRef.current.project;
        await api("music/split", { projectId: project.id, expectedRevision: project.revision, placementId: clip.id, split });
        openMusic({ start: clip.start, end: clip.start + clip.duration }, clip.laneId);
        setNotice("Stem separation queued.");
      }),
    });
  }
  function dropTake(takeId: string, mode: "raw" | "fitted", start: number, laneId?: string, extend = false) {
    invoke(async () => {
      const project = stateRef.current.project;
      const result = await api("music/place", { projectId: project.id, expectedRevision: project.revision,
        takeId, mode, start, laneId: laneId ?? "", fxChannel: 0, ...(extend ? { extend } : {}) });
      if (result.fitRequired) throw new Error("The take extends beyond the arrangement.");
      await completePlaylistImport(result.placementId, result.warning);
    });
  }
  function playPlaylist(tick: number, end?: number) {
    invoke(async () => {
      await api("transport", end === undefined ? { action: "play", tick } : { action: "loop", tick, end });
      await refresh();
      setNotice(end === undefined ? "Playing from Playlist position." : "Looping the Playlist range.");
    });
  }
  function choosePlaylistFit(apply: (choice: string) => Promise<void>) {
    setQuickEdit({ kind: "choice", title: "Audio extends beyond the arrangement", label: "Placement",
      choices: [{ value: "extend", label: "Extend the arrangement" }, { value: "trim", label: "Trim the clip at the arrangement end" }],
      apply: value => invoke(() => apply(value)),
    });
  }
  async function completePlaylistImport(placementId: string, warning?: string) {
    await refresh();
    setPlaylistId(placementId);
    desktop.open("playlist");
    setNotice(warning || "Audio placed in Playlist.");
  }
  async function analyseAsset(assetId: string) {
    setNotice("Analysing asset…");
    try {
      const result = await api(`assets/analyse?id=${encodeURIComponent(assetId)}`);
      const tempo = result.tempo ? `${result.tempo.bpm} BPM (${Math.round(result.tempo.confidence * 100)}% confidence)` : "tempo unclear";
      const key = result.tonality ? `${result.tonality.key} ${result.tonality.scale} estimate` : "key unclear";
      setNotice(`${result.name} · ${tempo} · ${key} · first ${result.analysedSeconds.toFixed(1)} s`);
    } catch (error) { setNotice(String(error)); }
  }
  async function importAsset(assetId: string, playlist: boolean) {
    const start = selectionRange?.start ?? clip?.start ?? 0;
    const input = { assetId, projectId: p.id, expectedRevision: p.revision,
      ...(playlist ? { start, fxChannel: 0 } : {}) };
    if (playlist) {
      const place = async (fit?: string) => {
        const result = await api("assets/playlist", { ...input, fit });
        if (result.fitRequired) choosePlaylistFit(place);
        else await completePlaylistImport(result.placementId, result.warning);
      };
      return place();
    }
    const result = await api("assets/rack", input);
    await refresh();
    setSource(result.sourceId);
    setNote("");
    desktop.open("rack");
    setNotice(result.warning || "Sample imported to Channel Rack.");
  }
  async function importAudio(file: File, start: number, mixerId: string, laneId?: string) {
    const query = new URLSearchParams({ name: file.name.replace(audioFileName, ""), format: file.name.match(audioFileName)?.[0] ?? "", start: String(start),
      mixerId, projectId: p.id, revision: String(p.revision) });
    if (laneId) query.set("laneId", laneId);
    const place = async (fit?: string) => {
      if (fit) query.set("fit", fit);
      const response = await fetch(`/api/audio-clip?${query}`, { method: "POST", body: file });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      if (result.fitRequired) choosePlaylistFit(place);
      else await completePlaylistImport(result.placementId, result.warning);
    };
    await place();
  }
  async function submitPlaylist(edits: Command[], label: string, placementId?: string) {
    if (stateRef.current.project.id !== p.id) throw new Error("The project changed. Reopen the Playlist menu.");
    await send(edits, label, p.revision);
    const placed = stateRef.current.project.placements.find(item => item.id === placementId);
    if (placed) selectPlacement(placed);
  }
  async function duplicateSound(source: Project["sources"][number]) {
    const strip = p.mixers.find(item => item.id === source.mixerId)!;
    const inserts = strip.kind === "channel" ? strip.inserts : [];
    const sends = strip.kind === "channel" ? strip.sends : [];
    const targets = new Set([source.instrument.id, ...inserts.map(insert => insert.id)]);
    const newSourceId = uid("source");
    const names = new Set(p.sources.map(item => item.name));
    const base = source.name.slice(0, 232);
    let name = `${base} copy`;
    for (let i = 2; names.has(name); i++) name = `${base} copy ${i}`;
    await send([{ type: "source.duplicate_sound", args: {
      sourceId: source.id, newSourceId, newMixerId: uid("mix"), instrumentId: uid("inst"), name,
      insertIds: inserts.map(() => uid("insert")), sendIds: sends.map(() => uid("send")),
      connectionIds: p.connections.filter(connection => targets.has(connection.target.instanceId)).map(() => uid("connection")),
    } }], `Duplicate ${source.name.slice(0, 180)} sound`, p.revision);
    setSource(newSourceId);
    setNote("");
    publishWorkspace([{ kind: "source", id: newSourceId }], "rack", selectionRange);
  }
  function copiedSettings(target: Module) {
    const copied = instrumentClipboard.current;
    return copied?.projectId === p.id && compatibleInstrumentSettings(target, copied.settings) ? copied.settings : undefined;
  }
  function selectPlacement(item: Placement, range = selectionRange) {
    setPlaylistId(item.id);
    publishWorkspace([{ kind: "placement", id: item.id }], "playlist", range);
    if (item.kind === "pattern") { setClip(item.id); setNote(""); }
    if (item.kind === "automation") setAutomation(item.id);
  }
  function openPlacement(item: Placement) {
    selectPlacement(item);
    if (item.kind === "automation") desktop.open("automation");
    if (item.kind === "pattern") {
      const content = p.patterns.find(pattern => pattern.id === item.contentId);
      if (content?.notes.length && !content.notes.some(note => note.sourceId === source?.id)) setSource(content.notes[0].sourceId);
      desktop.open("piano");
    }
  }
  function toggleStep(sourceId: string, step: number) {
    if (!pattern) return; const existing = pattern.notes.find(n => n.sourceId === sourceId && n.start === step * 240);
    const moduleId = p.sources.find(item => item.id === sourceId)?.instrument.moduleId;
    const pitch = moduleId === "studio.synth.kick" ? 36 : (moduleId === "studio.synth.samplesynth" || moduleId === "studio.synth.fm") ? 60 : 31;
    invoke(() => send(existing ? [{ type: "note.remove", args: { noteId: existing.id } }] : [{ type: "note.add", args: { patternId: pattern.id, note: { id: uid("note"), sourceId, start: step * 240, duration: 220, pitch, velocity: .8 } } }], "Toggle step"));
  }
  async function addRackInstrument(moduleId: string) {
    const definition = state.definitions.find(item => item.id === moduleId);
    const label = rackInstruments.find(item => item.id === moduleId)?.name;
    if (!definition || !label) return;
    const used = new Set(p.sources.map(item => item.name));
    let name = label, number = 2;
    while (used.has(name)) name = `${label} ${number++}`;
    const id = uid("source"), mixerId = uid("mix"), instanceId = uid("instrument");
    const master = p.mixers.find(item => item.kind === "master")!;
    await send([
      { type: "mixer.add", args: { id: mixerId, name, kind: "channel", outputId: master.id, gain: moduleId === "studio.synth.fm" ? .4 : .7, pan: 0,
        mute: false, solo: false, sends: [], inserts: [] } },
      { type: "source.add", args: { id, name, mixerId, instrument: { id: instanceId, kind: "builtin",
        moduleId, version: definition.release, stateVersion: definition.stateVersion, state: initialState(definition), availability: "available" } } },
      { type: "instance.parameters", args: { instanceId, values: moduleId === "studio.synth.kick"
        ? [{ parameterId: "level", value: -12 }]
        : moduleId === "studio.synth.fm"
          ? [{ parameterId: "level", value: -8 }]
          : [{ parameterId: "level", value: -18 }, { parameterId: "sync", value: 1 }] } },
    ], `Add ${name}`, p.revision);
    setSource(id); setNote(""); setEditor(instanceId);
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
        const anchor = event.target instanceof HTMLElement ? event.target : event.currentTarget;
        const { left, bottom } = anchor.getBoundingClientRect();
        setMenu({ title, actions, anchor, x: left, y: bottom });
      },
    };
  }
  function editAction(label: string, commands: () => Command[], disabled = false): MenuAction {
    return { label, disabled: busy || disabled, run: () => invoke(() => send(commands(), label, p.revision)) };
  }
  function openNotes(id: string) { setSource(id); setNote(""); desktop.open("piano"); publishWorkspace([{ kind: "source", id }], "piano", selectionRange); }
  const noteStep = PPQ / 4;
  function chooseNotes(ids: string[]) {
    setNoteIds(ids);
    publishWorkspace(ids.slice(0, 256).map(id => ({ kind: "note", id })), "piano", selectionRange);
  }
  function chooseNote(note: Note, extend: boolean) {
    if (!extend) { chooseNotes([note.id]); return; }
    const ids = selectedNotes.map(item => item.id);
    chooseNotes(ids.includes(note.id) ? ids.filter(id => id !== note.id) : [note.id, ...ids]);
  }
  function editNotes(group: Note[], changes: (note: Note) => Partial<Note>, label: string) {
    if (!pattern) return;
    const edits = group.map(note => {
      const next = { ...note, ...changes(note) };
      return { noteId: note.id, start: next.start, duration: next.duration, pitch: next.pitch, velocity: next.velocity };
    }).filter((next, i) => {
      const current = group[i];
      return next.start !== current.start || next.duration !== current.duration || next.pitch !== current.pitch || next.velocity !== current.velocity;
    });
    if (!edits.length) return;
    invoke(async () => {
      if (stateRef.current.project.id !== p.id) throw new Error("The project changed. Reopen the Piano Roll menu.");
      await send([{ type: "pattern.notes.edit", args: { patternId: pattern.id, notes: edits } }], label, p.revision);
      chooseNotes(group.map(note => note.id));
    });
  }
  function noteMenu(note: Note) {
    const group = selectedIds.has(note.id) ? selectedNotes : [note];
    const lengthLimit = Math.min(...group.map(item => patternLength - item.start));
    return menuHandlers(group.length > 1 ? `${group.length} notes` : pitchName(note.pitch), [
      { label: "Edit note", run: () => chooseNotes([note.id]) },
      { label: "Quantize starts", disabled: busy, run: () => editNotes(group, item => ({
        start: Math.min(Math.round(item.start / noteStep) * noteStep, Math.floor((patternLength - item.duration) / noteStep) * noteStep),
      }), "Quantize note starts") },
      { label: "Set velocity…", disabled: busy, run: () => setQuickEdit({
        kind: "number", title: "Set velocity", label: "Velocity (%)", value: Math.round(note.velocity * 1000) / 10,
        min: 0, max: 100, step: "any", apply: value => editNotes(group, () => ({ velocity: value / 100 }), "Set note velocity"),
      }) },
      { label: "Transpose up an octave", disabled: busy || group.some(item => item.pitch > 115),
        run: () => editNotes(group, item => ({ pitch: item.pitch + 12 }), "Transpose notes up an octave") },
      { label: "Transpose down an octave", disabled: busy || group.some(item => item.pitch < 12),
        run: () => editNotes(group, item => ({ pitch: item.pitch - 12 }), "Transpose notes down an octave") },
      { label: "Set note length…", disabled: busy, run: () => setQuickEdit({
        kind: "number", title: "Set note length", label: "Length (ticks)", value: Math.min(note.duration, lengthLimit),
        min: 1, max: lengthLimit, step: 1, apply: duration => editNotes(group, () => ({ duration }), "Set note length"),
      }) },
      { label: "Copy notes", run: () => {
        const origin = Math.min(...group.map(item => item.start));
        noteClipboard.current = group.map(item => ({ start: item.start - origin,
          pitch: item.pitch - note.pitch, duration: item.duration, velocity: item.velocity }));
        setNotice(`Copied ${group.length} ${group.length === 1 ? "note" : "notes"}.`);
      } },
      editAction("Delete note", () => [{ type: "note.remove", args: { noteId: note.id } }]),
    ]);
  }
  function noteGridMenu(pitch: number, start: number) {
    const copied = noteClipboard.current;
    const canPaste = !busy && !!pattern && !!source && copied.length > 0 && copied.every(item =>
      start + item.start + item.duration <= patternLength && item.pitch + pitch >= 0 && item.pitch + pitch <= 127);
    return menuHandlers(pitchName(pitch), [
      { label: "Draw note here", disabled: busy || !source || !pattern || start >= patternLength, run: () => addNote(pitch, start) },
      { label: "Paste notes here", disabled: !canPaste, run: () => {
        if (!canPaste || !pattern || !source) return;
        const pasted = copied.map(item => ({ ...item, start: start + item.start, pitch: pitch + item.pitch, id: uid("note"), sourceId: source.id }));
        invoke(async () => {
          await send([{ type: "pattern.notes.add", args: { patternId: pattern.id, notes: pasted } }], "Paste notes", p.revision);
          chooseNotes(pasted.map(item => item.id));
        });
      } },
      { label: "Select all notes for this instrument", disabled: !notes.length, run: () => chooseNotes(notes.map(item => item.id)) },
    ]);
  }
  function pianoTick(event: React.MouseEvent<HTMLElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const beat = (event.clientX - box.left) / box.width * patternLength / PPQ;
    return Math.max(0, Math.round(snapGrid(beat, .25) * PPQ));
  }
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
  const automationClips = p.placements.filter(item => item.kind === "automation");
  const automationClip = automationClips.find(item => item.id === automationId) ?? automationClips[0];
  const automation = p.automation.find(item => item.id === automationClip?.contentId);
  async function setPlayheadPoint(instanceId: string, parameterId: string) {
    await run(async () => {
      const project = stateRef.current.project;
      const result = await api("automation-point-at-playhead", { projectId: project.id, expectedRevision: project.revision,
        key: uid("automation-point"), instanceId, parameterId });
      await refresh();
      const placed = stateRef.current.project.placements.find(item => item.id === result.placementId);
      if (placed) selectPlacement(placed, selectionRange);
      setNotice("Automation point set at the playhead.");
    });
  }
  async function openAutomation(instance: Module, definition: ModuleDefinition, ids: string[]) {
    const project = stateRef.current.project;
    const current = [...project.sources.map(source => source.instrument), ...project.mixers.flatMap(m => m.inserts)].find(item => item.id === instance.id);
    if (!current) throw new Error("Automation target is unavailable");
    const selectedPattern = project.placements.find(item => item.id === clipId && item.kind === "pattern") ?? project.placements.find(item => item.kind === "pattern");
    const fallback = barAt(project.meter, 0);
    const start = selectionRange?.start ?? selectedPattern?.start ?? 0;
    const end = selectionRange?.end ?? (selectedPattern ? selectedPattern.start + selectedPattern.duration : Math.min(fallback.end, project.end));
    const duration = end - start;
    const matching = project.placements.filter(item => {
      const content = project.automation.find(curve => curve.id === item.contentId);
      return item.kind === "automation" && content?.targets.length === ids.length && content.targets.every(target => target.instanceId === current.id && ids.includes(target.parameterId));
    });
    const existing = matching.find(item => item.start < end && item.start + item.duration > start);
    if (existing) {
      setPlaylistId(existing.id); setAutomation(existing.id); setEditor(""); desktop.open("playlist"); desktop.open("automation"); return;
    }
    const values = ids.map(id => {
      const spec = definition.parameters.find(item => item.id === id && item.automation && item.owner !== "host");
      if (!spec) throw new Error("This parameter cannot be automated");
      return toNormalized(spec, (current.state as { params: Record<string, number> }).params[id]);
    });
    const contentId = uid("automation"), placementId = uid("clip"), laneId = matching[0]?.laneId ?? uid("lane");
    const instanceName = project.sources.find(source => source.instrument.id === current.id)?.name
      ?? moduleName(definition.id);
    const name = `${instanceName} · ${ids.map(id => definition.parameters.find(item => item.id === id)?.name).join(" / ")}`;
    const edits: Command[] = matching.length ? [] : [{ type: "lane.add", args: { id: laneId, name } }];
    edits.push(
      { type: "automation.add", args: { id: contentId, name, mode: "read", length: duration, targets: ids.map(parameterId => ({ instanceId: current.id, parameterId })), points: [{ tick: 0, values }, { tick: duration, values }] } },
      { type: "placement.add", args: { id: placementId, kind: "automation", contentId, laneId, start, duration, offset: 0 } },
    );
    await send(edits, "Create automation clip", project.revision);
    setPlaylistId(placementId); setAutomation(placementId); setEditor(""); desktop.open("playlist"); desktop.open("automation");
  }
  function resetSelection() {
    setEditor(""); setNote(""); setClip(""); setPlaylistId(""); setSelectionRange(undefined); setMusicDestination(undefined); setAutomation(""); setSource(""); setFilesOpen(false);
  }
  async function openFile(selected: File) {
    const url = selected.name.toLowerCase().endsWith(".fractal") ? "/api/open-bundle" : "/api/open";
    const response = await fetch(url, { method: "POST", body: url.endsWith("bundle") ? selected : JSON.stringify({ archive: await selected.text() }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message);
    await refresh(); resetSelection(); setNotice("Project opened.");
  }
  async function loadKickClick(file: File, instanceId: string) {
    const query = new URLSearchParams({ instanceId, revision: String(stateRef.current.project.revision), name: file.name });
    const response = await fetch(`/api/kick-click?${query}`, { method: "POST", body: file });
    if (!response.ok) throw new Error((await response.json()).message);
    await refresh();
    setNotice("Kick click loaded.");
  }
  function downloadBlob(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  async function kickAudition(instanceId: string, withBass: boolean, curves: KickCurves) {
    const response = await fetch("/api/kick-audition", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instanceId, withBass, curves }) });
    if (!response.ok) throw new Error((await response.json()).message ?? "Native Kick audition failed");
    return response.arrayBuffer();
  }
  async function loadKickPreset(file: File, instance: Module, definition: ModuleDefinition) {
    if (file.size > 65536) throw new Error("Kick preset exceeds the size limit");
    const preset = JSON.parse(await file.text());
    if (preset?.kind !== "fractal-kick-preset" || preset.version !== 1 || !preset.params || typeof preset.params !== "object") throw new Error("Invalid Kick preset");
    const curves = validateKickCurves(preset.curves);
    const parameters = definition.parameters.filter(spec => spec.owner !== "host" && spec.direction === "input");
    if (Object.keys(preset.params).length !== parameters.length || !parameters.every(spec => Number.isFinite(preset.params[spec.id]))) throw new Error("Preset parameters are incomplete");
    await send([
      { type: "kick.curves", args: { instanceId: instance.id, curves } },
      { type: "instance.parameters", args: { instanceId: instance.id, values: parameters.map(spec => ({ parameterId: spec.id, value: preset.params[spec.id] })) } },
    ], "Load Kick preset");
  }
  async function saveCurrent() {
    await api("save", {});
    await refresh();
    setNotice(window.fractalDesktop ? "Project saved in the Fractal project folder." : "Saved in the preview project folder.");
  }
  async function openDesktopProject(index?: number) {
    const bridge = window.fractalDesktop;
    if (!bridge) return;
    const result = index === undefined ? await bridge.openProject() : await bridge.openRecent(index);
    if (result.completed) {
      await refresh(); resetSelection(); setNotice("Project opened.");
    }
  }
  async function downloadBundle() {
    if (window.fractalDesktop) {
      if ((await window.fractalDesktop.saveProject()).completed) setNotice("Saved a portable copy with its samples.");
      return;
    }
    const link = document.createElement("a");
    link.href = "/api/bundle";
    link.download = `${p.name.replace(/[^\p{L}\p{N} ._-]/gu, "_")}.fractal`;
    link.click();
    setNotice("Downloading a portable copy with its samples.");
  }
  async function exportWav(range?: { start: number; end: number }) {
    if (window.fractalDesktop) {
      if ((await window.fractalDesktop.exportWav(range)).completed) setNotice("Native WAV exported.");
      return;
    }
    setNotice("Rendering native WAV…");
    const result = await api("export", { range });
    const a = document.createElement("a");
    a.href = result.url; a.download = range ? "Fractal-range.wav" : "Fractal-composition.wav"; a.click();
    setNotice("Native WAV exported.");
  }
  async function play() {
    if (playMode === "pattern" && pattern) {
      await api("transport", { action: "pattern", patternId: pattern.id, tick: clip?.start ?? 0 });
      setNotice(`Auditioning ${pattern.name}.`);
    } else {
      await api("transport", { action: "play" });
      setNotice(p.loop.enabled ? "Playing the saved Playlist loop." : "Playing song.");
    }
    await refresh();
  }
  async function stop() {
    await api("transport", { action: "stop" });
    await refresh();
  }
  useEffect(() => {
    const bridge = window.fractalDesktop;
    const removeFileAction = bridge?.onFileAction((action, index) => {
      if (busy) return;
      if (action === "new") setFilesOpen(true);
      if (action === "open") invoke(() => openDesktopProject());
      if (action === "recent" && index !== undefined) invoke(() => openDesktopProject(index));
      if (action === "save") invoke(saveCurrent);
      if (action === "saveAs") invoke(downloadBundle);
      if (action === "export") invoke(() => exportWav());
    });
    const shortcuts = (event: KeyboardEvent) => {
      if (busy || event.defaultPrevented) return;
      if (!bridge && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        invoke(saveCurrent);
      }
      if (event.code === "Space" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey &&
          !menu && !quickEdit && !editorId &&
          !(event.target instanceof HTMLElement && event.target.closest("input, textarea, select, button, [contenteditable], [role=slider]"))) {
        event.preventDefault();
        invoke(stateRef.current.native.playing ? stop : play);
      }
    };
    window.addEventListener("keydown", shortcuts);
    return () => { removeFileAction?.(); window.removeEventListener("keydown", shortcuts); };
  });
  const observe = () => {};
  return <div className="app studio-app composer-app">
    <header className="topbar"><div className="brand"><span className="brand-mark">F</span><div><span className="wordmark">FRACTAL</span><span className="subtitle">{window.fractalDesktop ? "DESKTOP" : "NATIVE COMPOSITION PREVIEW"}</span></div></div><div className="project-heading"><strong>{p.name}</strong><small>{state.saved ? "Saved" : "In memory"} · revision {p.revision}</small></div><div className="transport">
      <select aria-label="Playback mode" value={playMode === "pattern" && !pattern ? "song" : playMode}
        onChange={event => setPlayMode(event.target.value === "pattern" ? "pattern" : "song")}>
        <option value="song">Song</option><option value="pattern" disabled={!pattern}>Pattern</option>
      </select>
      <button disabled={busy} onClick={() => invoke(play)}>▶ Play {playMode === "pattern" && pattern ? "pattern" : "song"}</button>
      <button disabled={busy || !state.native.playing} onClick={() => invoke(stop)}>■ Stop</button><output>{(state.native.frame / 48000).toFixed(1)} s</output><span>{p.tempo[0].bpm} BPM</span></div></header>
    <nav className="workspace-toolbar" aria-label="Workspace editors">
      {state.samples && <button type="button" aria-expanded={assetsOpen} onClick={() => setAssetsOpen(!assetsOpen)}>Assets</button>}
      {state.music && <button type="button" aria-expanded={Boolean(musicDestination)}
        onClick={() => musicDestination ? setMusicDestination(undefined) : openMusic(selectionRange)}>Music Generation</button>}
      {EDITORS.map(item => <button key={item.id} onClick={() => desktop.open(item.id)}>{item.name}</button>)}
      <select aria-label="Workspace layout" value={desktop.presetName} onChange={event => {
        const name = event.target.value;
        if (name === "arrange" || name === "compose" || name === "mix") desktop.preset(name);
      }}>
        <option value="custom" disabled>Custom</option>
        <option value="arrange">Arrange</option><option value="compose">Compose</option><option value="mix">Mix</option>
      </select>
      <span className="toolbar-spacer"/>
      <button disabled={busy || !state.history.undo.length} onClick={() => invoke(() => history("undo"))}>Undo</button>
      <button disabled={busy || !state.history.redo.length} onClick={() => invoke(() => history("redo"))}>Redo</button>
      <button disabled={busy} onClick={() => invoke(saveCurrent)}>Save</button>
      <button disabled={busy} onClick={() => invoke(downloadBundle)}>Save As…</button>
      <button disabled={busy} onClick={() => window.fractalDesktop ? invoke(() => openDesktopProject()) : file.current?.click()}>Open project</button>
      <button disabled={busy} onClick={() => setFilesOpen(!filesOpen)} aria-expanded={filesOpen}>Project tools</button>
      <button disabled={busy} onClick={() => invoke(() => exportWav())}>Export WAV</button>
      {state.agent?.available && <button type="button" disabled={busy} aria-pressed={state.agent.enabled}
        onClick={() => invoke(async () => { await api("mcp", { enabled: !state.agent?.enabled }); await refresh(); })}>
        {state.agent.enabled ? "Disconnect MCP" : "Connect MCP"}
      </button>}
      <button disabled={busy} onClick={() => setRangeOpen(!rangeOpen)} aria-expanded={rangeOpen}>Range</button>
      <input ref={file} type="file" accept=".fractal,.json" hidden onChange={event => {
        const selected = event.currentTarget.files?.[0]; event.currentTarget.value = "";
        if (selected) invoke(() => openFile(selected));
      }}/>
      <input ref={relink} type="file" accept=".wav,audio/wav" hidden onChange={event => {
        const wav = event.currentTarget.files?.[0]; event.currentTarget.value = "";
        if (wav) invoke(async () => {
          const response = await fetch("/api/relink", { method: "POST", body: wav });
          const result = await response.json();
          if (!response.ok) throw new Error(result.message);
          await refresh(); setNotice("Sample restored.");
        });
      }}/>
    </nav>
    {filesOpen && <form className="composer-actions composer-toolbar-form" onSubmit={event => {
      event.preventDefault();
      invoke(async () => { await api("new", { name: projectName }); await refresh(); resetSelection(); setProjectName(""); setNotice("New project ready."); });
    }}>
      <label>New project name <input autoFocus={Boolean(window.fractalDesktop)} value={projectName} maxLength={120} onChange={event => setProjectName(event.target.value)} required /></label>
      <button disabled={busy}>New project</button>
      <button type="button" disabled={busy} onClick={() => {
        const bridge = window.fractalDesktop;
        if (!bridge) return relink.current?.click();
        invoke(async () => {
          if ((await bridge.relinkWav()).completed) {
            await refresh(); setNotice("Sample restored.");
          }
        });
      }}>Locate missing WAV</button>
      <a href="/api/archive" download>Session JSON</a>
    </form>}
    {rangeOpen && <form className="composer-actions composer-toolbar-form" onSubmit={event => {
      event.preventDefault();
      invoke(() => exportWav({ start: (startBar - 1) * 3840, end: Math.min(lastBar * 3840, p.end) }));
    }}>
      <label>First bar <input type="number" min={1} max={Math.ceil(p.end / 3840)} step={1} value={startBar} onChange={event => setStartBar(Number(event.target.value))} required /></label>
      <label>Last bar <input type="number" min={startBar} max={Math.ceil(p.end / 3840)} step={1} value={lastBar} onChange={event => setLastBar(Number(event.target.value))} required /></label>
      <button type="button" disabled={busy || !Number.isInteger(startBar) || startBar < 1 || (startBar - 1) * 3840 >= p.end} onClick={() => invoke(async () => { await api("transport", { action: "play", tick: (startBar - 1) * 3840 }); await refresh(); })}>Play from first bar</button>
      <button type="button" disabled={busy || !Number.isInteger(startBar) || !Number.isInteger(lastBar) || startBar < 1 || lastBar < startBar || (startBar - 1) * 3840 >= p.end} onClick={() => invoke(async () => { await api("transport", { action: "loop", tick: (startBar - 1) * 3840, end: Math.min(lastBar * 3840, p.end) }); await refresh(); setNotice("Looping the selected bars."); })}>Loop range</button>
      <button disabled={busy}>Export range</button>
    </form>}
    {state.music && musicDestination && <MusicStudio key={p.id} project={p} destination={musicDestination}
      close={() => setMusicDestination(undefined)} api={api} placed={completePlaylistImport}
      stopTransport={async () => { if (stateRef.current.native.playing) await stop(); }}/>}
    <div className={`desktop-shell ${state.samples && assetsOpen ? "assets-open" : "browser-hidden"}`}
      style={{ "--assets-width": `${assetsWidth}px` } as React.CSSProperties}>
      {state.samples && assetsOpen && <AssetsBrowser projectKey={p.id} revision={p.revision} width={assetsWidth}
        resize={next => setAssetsWidth(Math.min(420, Math.max(190, next)))} actions={item => menuHandlers(item.name, [
          { label: "Import to Channel Rack", disabled: busy, run: () => invoke(() => importAsset(item.id, false)) },
          { label: "Analyse tempo and key", run: () => void analyseAsset(item.id) },
          { label: "Place in Playlist", disabled: busy || (selectionRange?.start ?? clip?.start ?? 0) >= p.end,
            run: () => invoke(() => importAsset(item.id, true)) },
        ])}/>}
      <main className="desktop-canvas" ref={desktop.canvas} aria-label="Fractal composition desktop">
      <DesktopWindow id="playlist" onInteraction={observe} subtitle="Arrangement">
        <Playlist project={p} chosenId={p.placements.some(item => item.id === playlistId) ? playlistId : clip?.id}
          range={selectionRange} onRange={range => {
            setSelectionRange(range);
            const section = range && p.sections.find(item => item.start === range.start && item.start + item.duration === range.end);
            publishWorkspace(section ? [{ kind: "section", id: section.id }] : [], "playlist", range);
          }} select={selectPlacement} open={openPlacement} busy={busy}
          setQuickEdit={setQuickEdit} playback={playPlaylist} exportRange={range => invoke(() => exportWav(range))}
          showMixer={showMixer} routeAudio={routeAudio} splitStems={state.music ? splitStems : undefined}
          replaceSection={state.music ? replaceSection : undefined} generate={state.music ? openMusic : undefined}
          dropTake={state.music ? dropTake : undefined}
          stretchAvailable={state.stretch} importAudio={state.samples ? (file, start, mixerId, laneId) => invoke(() => importAudio(file, start, mixerId, laneId)) : undefined}
          submit={(edits, label, placementId) => invoke(() => submitPlaylist(edits, label, placementId))} menu={menuHandlers} playTick={playTick ?? 0} playing={playTick !== undefined}/>
      </DesktopWindow>
      <DesktopWindow id="rack" onInteraction={observe} subtitle="Edits play through the native engine"><div className={`composer-panel ${assetDragOver ? "asset-drop-target" : ""}`}
        onDragOver={event => {
          if (!state.samples || busy || !event.dataTransfer.types.includes(assetDragType)) return;
          event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setAssetDragOver(true);
        }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setAssetDragOver(false); }}
        onDrop={event => {
          setAssetDragOver(false);
          const assetId = event.dataTransfer.getData(assetDragType);
          if (!state.samples || busy || !assetId) return;
          event.preventDefault(); invoke(() => importAsset(assetId, false));
        }}><h2>{pattern?.name}</h2>
        <div className="composer-actions">
          <label>Add instrument <select aria-label="Add instrument" value="" disabled={busy}
            onChange={event => { const id = event.target.value; invoke(() => addRackInstrument(id)); }}>
            <option value="" disabled>Choose instrument</option>
            {rackInstruments.filter(item => state.definitions.some(definition => definition.id === item.id))
              .map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
        </div>
        {state.samples && <div className="composer-actions"><button disabled={busy} onClick={() => sampleFile.current?.click()}>Add audio instrument</button>
          <label>Play mode <select value={sampleMode} onChange={event => setSampleMode(event.target.value)}><option value="hit">One-shot</option><option value="gate">Follow note</option></select></label>
          <input ref={sampleFile} type="file" accept=".wav,.aif,.aiff,.mp3" hidden onChange={event => {
            const wav = event.currentTarget.files?.[0]; event.currentTarget.value = "";
            if (!wav) return;
            invoke(async () => {
              const query = new URLSearchParams({ name: wav.name.replace(audioFileName, ""), format: wav.name.match(audioFileName)?.[0] ?? "", revision: String(p.revision), mode: sampleMode });
              const response = await fetch(`/api/sample?${query}`, { method: "POST", body: wav });
              const result = await response.json();
              if (!response.ok) throw new Error(result.message);
              await refresh(); setSource(result.sourceId); setNote(""); setNotice("Sample instrument ready. Add notes with the rack or piano roll.");
            });
          }}/></div>}
        {p.sources.map(s => <div className="rack-row" key={s.id}><button className={`rack-source ${source?.id === s.id ? "active" : ""}`} {...menuHandlers(s.name, [
        { label: "Open instrument", run: () => { setSource(s.id); setNote(""); setEditor(s.instrument.id); } },
        { label: "Open piano roll", run: () => openNotes(s.id) },
        { label: "Open assigned FX strip", run: () => showMixer(s.mixerId) },
        { label: "Route to FX…", disabled: busy, run: () => askFx(`Route ${s.name}`, s.mixerId, channel => invoke(() => routeInstrument(s, channel))) },
        { label: "Duplicate sound with inserts", disabled: busy || p.mixers.length > MAX_FX_CHANNEL,
          run: () => invoke(() => duplicateSound(s)) },
        { label: "Copy instrument settings", disabled: s.instrument.kind !== "builtin" || s.instrument.availability !== "available",
          run: () => {
            instrumentClipboard.current = { projectId: p.id, settings: s.instrument };
            setNotice("Instrument settings copied.");
          } },
        { label: "Paste instrument settings", disabled: busy || !copiedSettings(s.instrument), run: () => {
          const settings = copiedSettings(s.instrument);
          if (settings) invoke(() => send([{ type: "source.settings.apply", args: { sourceId: s.id, settings } }],
            "Paste instrument settings", p.revision));
        } },
      ])} onClick={() => { setSource(s.id); setNote(""); setEditor(s.instrument.id); publishWorkspace([{ kind: "source", id: s.id }], "rack", selectionRange); }}>{s.name}</button><div className="step-grid">{Array.from({ length: 16 }, (_, step) => <button key={step} disabled={busy} className={`step ${pattern?.notes.some(n => n.sourceId === s.id && n.start === step * 240) ? "on" : ""}`} aria-label={`${s.name} step ${step + 1}`} onClick={() => toggleStep(s.id, step)}>{step + 1}</button>)}</div></div>)}<p className="browser-note">Notes are real application data. Pattern repeats share their notes until Make unique.</p></div></DesktopWindow>
      <DesktopWindow id="piano" onInteraction={observe} subtitle={pattern?.name}><div className="composer-piano">
        <div className="timeline-tools"><select aria-label="Piano roll source" value={source?.id} onChange={e => { setSource(e.target.value); setNote(""); }}>{p.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          {selectedNotes.length > 1 && <span>{selectedNotes.length} notes selected</span>}
          <label>Zoom <select aria-label="Piano roll zoom" value={pianoZoom} onChange={event => setPianoZoom(Number(event.target.value))}><option value={1}>Fit</option><option value={2}>2×</option><option value={4}>4×</option></select></label>
        </div>
        <div className="composer-roll" ref={attachRoll}>
          <div className="composer-roll-content" style={{ width: `${pianoZoom * 100}%` }}>
            <div className="piano-roll-ruler"><span>Pitch</span><div ref={pianoRuler} aria-label="Piano roll time ruler"><TimeMarks marks={pianoMarks} start={0} end={patternLength} labels/></div></div>
            <div className="piano-time-grid"><TimeMarks marks={pianoMarks} start={0} end={patternLength}/></div>
            {Array.from({ length: 128 }, (_, index) => 127 - index).map(pitch =>
              <div className={`composer-pitch-row${pitchName(pitch).includes("♯") ? " pitch-sharp" : ""}`} key={pitch}>
                <span>{pitchName(pitch)}</span>
                <div className="composer-note-lane" role="button" tabIndex={0} aria-label={`Draw ${pitchName(pitch)}`}
                  onKeyDown={event => {
                    if (event.target === event.currentTarget) noteGridMenu(pitch, selected?.start ?? 0).onKeyDown(event);
                  }}
                  onContextMenu={event => noteGridMenu(pitch, pianoTick(event)).onContextMenu(event)}
                  onClick={event => {
                    if (busy || event.target !== event.currentTarget) return;
                    addNote(pitch, pianoTick(event));
                  }}>
                  {(notesByPitch.get(pitch) ?? []).map(note =>
                    <button key={note.id} aria-label={`Select note ${note.id}`} aria-pressed={selectedIds.has(note.id)}
                      onContextMenu={event => noteMenu(note).onContextMenu(event)}
                      onKeyDown={event => noteMenu(note).onKeyDown(event)} className={selectedIds.has(note.id) ? "selected" : ""}
                      style={{ left: `${note.start / patternLength * 100}%`, width: `${note.duration / patternLength * 100}%` }}
                      onClick={event => chooseNote(note, event.shiftKey || event.metaKey || event.ctrlKey)}>
                      {pitchName(note.pitch)}
                    </button>)}
                </div>
              </div>)}
          </div>
        </div>
        {selected && selectedNotes.length === 1 && <NoteFields key={`${selected.id}:${p.revision}`} note={selected} disabled={busy} commit={note => invoke(() => send([{ type: "note.edit", args: { noteId: selected.id, start: note.start, duration: note.duration, pitch: note.pitch, velocity: note.velocity } }], "Edit note"))} remove={() => invoke(() => send([{ type: "note.remove", args: { noteId: selected.id } }], "Delete note"))}/>}</div></DesktopWindow>
      <DesktopWindow id="mixer" onInteraction={observe} subtitle="Channels, groups and returns">
        <MixerPanel project={p} definitions={state.definitions} busy={busy} edit={setEditor}
          menu={menuHandlers} setQuickEdit={setQuickEdit} notice={setNotice}
          focus={id => { setFocusedMixer(id); publishWorkspace([{ kind: "mixer", id }], "mixer", selectionRange); }}
          selectedId={focusedMixer}
          submit={(edits, label) => invoke(() => send(edits, label))}/>
      </DesktopWindow>
      <DesktopWindow id="automation" onInteraction={observe} subtitle={automation?.name}><div className="composer-automation">
        {automationClip && automation ? <>
          <div className="timeline-tools automation-picker"><label>Clip <select aria-label="Automation clip" value={automationClip.id} onChange={event => { setAutomation(event.target.value); setPlaylistId(event.target.value); }}>
            {automationClips.map(item => <option key={item.id} value={item.id}>{p.automation.find(curve => curve.id === item.contentId)?.name}</option>)}
          </select></label>
          <button disabled={busy} onClick={() => invoke(() => send([{ type: "placement.remove", args: { placementId: automationClip.id } }], "Remove automation clip"))}>Remove clip</button></div>
          <AutomationEditor key={automationClip.id} curve={automation} clip={automationClip} meter={p.meter} playTick={playTick}
            parameters={automation.targets.map(target => state.definitions.find(def => def.id === instances.find(module => module.id === target.instanceId)?.moduleId)?.parameters.find(spec => spec.id === target.parameterId))}
            menu={menuHandlers} quickEdit={setQuickEdit} clipboard={automationClipboard}
            busy={busy} submit={(edits, label) => invoke(() => submitPlaylist(edits, label))}/>
        </> : <p>Right-click a module control to create an automation clip.</p>}
      </div></DesktopWindow>
      <DesktopWindow id="context" onInteraction={observe} subtitle="Application state and actual host telemetry"><div className="composer-panel"><h2>Native playback</h2><p>{state.native.playing ? "Playing" : "Stopped"} · {state.native.callbacks} callbacks</p><p>Over-budget callbacks: {state.native.overBudget ?? 0}<br/>Output guard clipped samples: {state.native.clippedSamples ?? 0}<br/>Loop buffer underruns: {state.native.loopUnderruns ?? 0}<br/>Disk stream underruns: {state.native.streamUnderruns ?? 0}</p><p>Full platform/performance qualification and human listening remain pending.</p><h3>Recent application gestures</h3>{state.context.recent.map(g => <p key={g.sequence}>{g.controlId} · {g.status}</p>)}</div></DesktopWindow>
    </main></div>
    {editor && definition && <div className="composer-modal" role="dialog" aria-modal="true" aria-label={`${definition.id} editor`}><div className="composer-module"><header>
      <strong>{editorSource?.name ?? moduleName(definition.id)}</strong>
      <div className="module-header-controls">
        {editorNumber !== undefined && <label className="module-fx-channel">FX
          {editorSource ? <input type="number" aria-label="FX channel" title="FX channel 0 is Master"
            key={`${editor.id}:${editorNumber}`} defaultValue={editorNumber} min={0} max={MAX_FX_CHANNEL} step={1} disabled={busy}
            onKeyDown={event => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") { event.currentTarget.value = String(editorNumber); event.currentTarget.blur(); }
            }}
            onBlur={event => {
              const next = event.currentTarget.valueAsNumber;
              event.currentTarget.value = String(editorNumber);
              if (Number.isInteger(next) && next >= 0 && next <= MAX_FX_CHANNEL && next !== editorNumber) {
                invoke(() => routeInstrument(editorSource, next));
              }
            }}/> : <output aria-label="FX channel">{String(editorNumber).padStart(2, "0")}</output>}
        </label>}
        <button onClick={() => setEditor("")}>Close module</button>
      </div>
    </header>
      {state.kickCurves && editor.moduleId === "studio.synth.kick" && <>
        <KickCurveEditor key={`${p.id}:${editor.id}:curves`}
          saved={(editor.state as { kickCurves?: KickCurves }).kickCurves} bassOnsetMs={bassOnsetMs}
          commit={curves => send([{ type: "kick.curves", args: { instanceId: editor.id, curves } }], "Edit Kick curves", p.revision)}
          render={(withBass, curves) => kickAudition(editor.id, withBass, curves)}/>
        <div className="composer-actions kick-curve-editor">
          <button disabled={busy || !(editor.state as { kickCurves?: KickCurves }).kickCurves} onClick={() => {
            const { params, kickCurves } = editor.state as { params: Record<string, number>; kickCurves: KickCurves };
            const editable = definition.parameters.filter(spec => spec.owner !== "host" && spec.direction === "input");
            const preset = { kind: "fractal-kick-preset", version: 1, curves: kickCurves, params: Object.fromEntries(editable.map(spec => [spec.id, params[spec.id]])) };
            downloadBlob(new Blob([JSON.stringify(preset)], { type: "application/json" }), "Fractal-Kick.json");
          }}>Save Kick preset</button>
          <button disabled={busy} onClick={() => kickPresetFile.current?.click()}>Load Kick preset</button>
          <input ref={kickPresetFile} type="file" accept=".json" aria-label="Kick preset file" hidden onChange={event => {
            const preset = event.currentTarget.files?.[0]; event.currentTarget.value = "";
            if (preset) invoke(() => loadKickPreset(preset, editor, definition));
          }}/>
          <button disabled={busy} onClick={() => invoke(async () => {
            const curves = (editor.state as { kickCurves?: KickCurves }).kickCurves ?? curveDefaults;
            downloadBlob(new Blob([await kickAudition(editor.id, false, curves)], { type: "audio/wav" }), "Fractal-Kick.wav");
          })}>Export Kick WAV</button>
        </div>
        {state.samples && <section className="kick-curve-editor" aria-label="Kick sample click">
          <div className="composer-actions">
            <button disabled={busy} onClick={() => kickClickFile.current?.click()}>Load click WAV</button>
            <input ref={kickClickFile} type="file" accept=".wav,audio/wav" aria-label="Kick click WAV file" hidden onChange={event => {
              const sample = event.currentTarget.files?.[0]; event.currentTarget.value = "";
              if (sample) invoke(() => loadKickClick(sample, editor.id));
            }}/>
          </div>
          {((editor.state as { kickClick?: KickClick }).kickClick) && <KickClickFields
            settings={(editor.state as { kickClick: KickClick }).kickClick} busy={busy}
            apply={(enabled, settings) => invoke(() => send([{ type: "kick.click", args: { instanceId: editor.id, enabled, settings } }], enabled ? "Edit Kick click" : "Remove Kick click"))}/>}
        </section>}
      </>}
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
      </section> : state.kickCurves && editor.moduleId === "studio.synth.kick" ? <details><summary>Classic controls and output shaping</summary>{(editor.state as { kickCurves?: KickCurves }).kickCurves && <p>Pitch and Amp curves control tuning and envelope. Click, drive, clipping and level remain available below.</p>}{<ModuleEditor key={`${p.id}:${editor.id}`} instance={editor} definition={definition} state={stateRef} refresh={refresh} send={send} problem={setNotice} openAutomation={openAutomation} setPlayheadPoint={setPlayheadPoint} quickEdit={setQuickEdit} clipboard={parameterClipboard}/>}</details> : <ModuleEditor key={`${p.id}:${editor.id}`} instance={editor} definition={definition} state={stateRef} refresh={refresh} send={send} problem={setNotice} openAutomation={openAutomation} setPlayheadPoint={setPlayheadPoint} quickEdit={setQuickEdit} clipboard={parameterClipboard}/>}</div></div>}
    {quickEdit && <QuickEditDialog edit={quickEdit} close={() => setQuickEdit(undefined)}/>}
    {menu && <CompositionMenu menu={menu} close={(restoreFocus = true) => { setMenu(null); if (restoreFocus) menu.anchor.focus(); }} />}
    <footer className="bottom-status"><span role="status">{state.warning || notice}</span><span>Native 48 kHz</span></footer>
  </div>;
}
const clickFields = [
  { key: "start", label: "Trim start %", min: 0, max: 100, step: .1, scale: 100 },
  { key: "end", label: "Trim end %", min: 0, max: 100, step: .1, scale: 100 },
  { key: "tune", label: "Pitch semitones", min: -24, max: 24, step: .01, scale: 1 },
  { key: "level", label: "Click gain dB", min: -40, max: 6, step: .1, scale: 1 },
  { key: "highPass", label: "High-pass Hz", min: 10, max: 22000, step: 1, scale: 1 },
  { key: "lowPass", label: "Low-pass Hz", min: 10, max: 22000, step: 1, scale: 1 },
  { key: "attackMs", label: "Attack ms", min: 0, max: 1000, step: .1, scale: 1 },
  { key: "fadeMs", label: "Fade out ms", min: 0, max: 1000, step: .1, scale: 1 },
] as const;

function KickClickFields({ settings, busy, apply }: { settings: KickClick; busy: boolean; apply: (enabled: boolean, settings: KickClick) => void }) {
  return <form key={JSON.stringify(settings)} className="composer-actions" onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = { ...settings };
    for (const field of clickFields) next[field.key] = Number(data.get(field.key)) / field.scale;
    apply(true, next);
  }}>
    {clickFields.map(field => <label key={field.key}>{field.label}
      <input type="number" name={field.key} min={field.min} max={field.max} step={field.step} defaultValue={settings[field.key] * field.scale} required />
    </label>)}
    <button disabled={busy}>Apply click settings</button>
    <button type="button" disabled={busy} onClick={() => apply(false, settings)}>Remove click WAV</button>
  </form>;
}
function NoteFields({ note, disabled, commit, remove }: { note: Note; disabled: boolean; commit: (note: Note) => void; remove: () => void }) {
  const [draft, setDraft] = useState(note);
  return <form className="composer-note-fields" onSubmit={e => { e.preventDefault(); commit(draft); }}>{(["pitch", "start", "duration", "velocity"] as const).map(key => <label key={key}>{key}<input aria-label={`Note ${key}`} type="number" value={draft[key]} min={key === "duration" ? 1 : 0} max={key === "pitch" ? 127 : key === "velocity" ? 1 : undefined} step={key === "velocity" ? .01 : 1} disabled={disabled} onChange={e => setDraft({ ...draft, [key]: Number(e.target.value) })}/></label>)}<button disabled={disabled}>Apply note</button><button type="button" disabled={disabled} onClick={remove}>Delete note</button></form>;
}
const initial = await api("state");
const bridge = window.fractalDesktop;
const persistence = bridge ? { initial: await bridge.loadWorkspace().catch(() => null), save: bridge.saveWorkspace } : undefined;
createRoot(document.getElementById("root")!).render(<DesktopProvider persistence={persistence}><Composer initial={initial}/></DesktopProvider>);
