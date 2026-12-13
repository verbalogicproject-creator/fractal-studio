import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Command } from "../../packages/project/src/commands.ts";
import { clipGainDb, clipSourceLength, clipStretch, mixerChannelNumbers, type Project } from "../../packages/project/src/model.ts";
import { barAt, snapTick } from "../../packages/engine/musical-grid.ts";
import { frameAtTick } from "../../packages/engine/automation.ts";
import { beyondSlop } from "../../packages/engine/music/grid.ts";
import { TimeMarks, automationPaths, curveColors, useTimeMarks, useWidth, type Placement, type TimeRange } from "./Timeline.tsx";

import { takeDragType } from "./MusicStudio.tsx";
import type { QuickEdit } from "./QuickEdit.tsx";

type Action = { label: string; run: () => void; disabled?: boolean };
type Menu = (title: string, actions: Action[]) => React.HTMLAttributes<HTMLElement>;
type Drag = { clip: Placement; mode: "move" | "left" | "right"; x: number; width: number; active: boolean };
type RangeDrag = { anchor: number; previous: TimeRange | undefined };

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

type Peaks = [number, number][];
function ClipPreview({ project, clip, peaks }: { project: Project; clip: Placement; peaks?: Peaks }) {
  const shape = useMemo(() => {
    if (clip.kind === "automation") {
      const curve = project.automation.find(curve => curve.id === clip.contentId)!;
      return { paths: automationPaths(curve.points, clip.offset, clip.duration, curve.targets.length) };
    }
    if (clip.kind === "pattern") {
      const notes = project.patterns.find(pattern => pattern.id === clip.contentId)!.notes.filter(
        note => note.start < clip.offset + clip.duration && note.start + note.duration > clip.offset,
      );
      const pitches = notes.map(note => note.pitch);
      const minPitch = Math.min(...pitches), maxPitch = Math.max(...pitches);
      return { notes: notes.map(note => ({
        id: note.id, x: Math.max(0, note.start - clip.offset) / clip.duration * 1000,
        end: Math.min(clip.duration, note.start + note.duration - clip.offset) / clip.duration * 1000,
        y: 90 - (note.pitch - minPitch + .5) / (maxPitch - minPitch + 1) * 80,
      })) };
    }
    return {};
  }, [project, clip.contentId, clip.duration, clip.offset, clip.kind]);
  return <svg aria-hidden="true" className="playlist-clip-content" viewBox="0 0 1000 100" preserveAspectRatio="none">
    {peaks && "audio" in clip && peaks.map(([low, high], index) => {
      const position = (index + .5) * clipSourceLength(clip.audio) / peaks.length;
      if (position < clip.offset || position >= clip.offset + clip.duration) return null;
      const x = (position - clip.offset) * 1000 / clip.duration;
      return <line key={index} x1={x} x2={x} y1={50 - high * 45} y2={50 - low * 45}
        className="playlist-audio-peak" vectorEffect="non-scaling-stroke"/>;
    })}
    {"audio" in clip && "fades" in clip.audio && Object.entries(clip.audio.fades).map(([edge, fade]) => {
      if (!fade.duration) return null;
      const start = Math.max(clip.offset, fade.offset), end = Math.min(clip.offset + clip.duration, fade.offset + fade.duration);
      if (end <= start) return null;
      const x = (tick: number) => (tick - clip.offset) * 1000 / clip.duration;
      const y = (tick: number) => {
        const progress = (tick - fade.offset) / fade.duration;
        return 96 - (edge === "in" ? progress : 1 - progress) * 92;
      };
      return <line key={edge} x1={x(start)} x2={x(end)} y1={y(start)} y2={y(end)}
        className="playlist-audio-fade" vectorEffect="non-scaling-stroke"/>;
    })}
    {shape.notes?.map(note => <line key={note.id} x1={note.x} x2={note.end} y1={note.y} y2={note.y}
      className="playlist-midi-note" vectorEffect="non-scaling-stroke"/>)}
    {shape.paths?.map((path, axis) => <g key={axis}>
      <path d={`${path} L1000 100 H0 Z`} fill={curveColors[axis]} opacity=".16"/>
      <path d={path} stroke={curveColors[axis]} fill="none" strokeWidth="1.5" vectorEffect="non-scaling-stroke"/>
    </g>)}
  </svg>;
}

export function Playlist({ project, chosenId, range, busy, onRange, select, open, submit, menu, playTick, playing, importAudio, stretchAvailable, setQuickEdit, playback, exportRange, showMixer, routeAudio, splitStems, replaceSection, generate, dropTake }: {
  project: Project; chosenId?: string; range?: TimeRange; busy: boolean;
  onRange: (range?: TimeRange) => void; select: (clip: Placement, range?: TimeRange) => void; open: (clip: Placement) => void;
  submit: (commands: Command[], label: string, placementId?: string) => void; menu: Menu; playTick: number; playing: boolean;
  importAudio?: (file: File, start: number, mixerId: string, laneId?: string) => void;
  stretchAvailable?: boolean;
  setQuickEdit: (edit: QuickEdit) => void;
  playback: (tick: number, end?: number) => void;
  exportRange: (range: TimeRange) => void;
  showMixer: (id: string) => void;
  routeAudio: (clip: Placement) => void;
  splitStems?: (clip: Placement) => void;
  replaceSection?: (clip: Placement, range: TimeRange) => void;
  generate?: (range?: TimeRange, laneId?: string) => void;
  dropTake?: (id: string, mode: "raw" | "fitted", start: number, laneId?: string, extend?: boolean) => void;
}) {
  const [zoom, setZoom] = useState(1), [snap, setSnap] = useState(1), [draft, setDraft] = useState<Placement>();
  const [importMixer, setImportMixer] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const pendingImport = useRef<(file: File) => void>(undefined);
  const clipboard = useRef<{ projectId: string; clip: Placement; name: string }>(undefined);
  const [waveforms, setWaveforms] = useState<Record<string, Peaks>>({});
  const media = useMemo(() => new Map(project.media.map(item => [item.id, item])), [project.media]);
  const waveformKey = [...new Set(project.placements.filter(clip => clip.kind === "audio").map(clip => media.get(clip.contentId)?.sha256))]
    .filter(Boolean).sort().join(",");
  const waveformCache = useRef<Record<string, Peaks>>({});
  useEffect(() => {
    if (!waveformKey) return;
    const abort = new AbortController();
    async function loadWaveforms() {
      for (const sha256 of waveformKey.split(",")) {
        if (abort.signal.aborted) return;
        if (waveformCache.current[sha256]) continue;
        try {
          const response = await fetch(`/api/waveform?sha256=${sha256}`, { signal: abort.signal });
          if (!response.ok) continue;
          const { peaks } = await response.json() as { peaks: Peaks };
          if (abort.signal.aborted) return;
          waveformCache.current[sha256] = peaks;
          setWaveforms({ ...waveformCache.current });
        } catch {
          if (abort.signal.aborted) return;
        }
      }
    }
    void loadWaveforms();
    return () => abort.abort();
  }, [waveformKey, project.revision, project.id]);
  const [sectionName, setSectionName] = useState("");
  const [ruler, rulerWidth] = useWidth<HTMLDivElement>();
  const drag = useRef<Drag>(null), rangeDrag = useRef<RangeDrag>(null), moved = useRef(false);
  const marks = useTimeMarks(project.meter, 0, project.end, rulerWidth);
  const position = (tick: number) => `${tick / project.end * 100}%`;
  const selected = project.placements.find(clip => clip.id === chosenId);
  const numbers = mixerChannelNumbers(project.mixers);
  const strips = project.mixers.slice().sort((a, b) => numbers.get(a.id)! - numbers.get(b.id)!);
  const importTarget = strips.find(strip => strip.id === importMixer)?.id ?? strips[0].id;
  const fxOptions = strips.map(strip => <option key={strip.id} value={strip.id}>
    {String(numbers.get(strip.id)).padStart(2, "0")} · {strip.name}
  </option>);
  const lanePlacements = useMemo(() => project.lanes.map(lane => {
    const ends: number[] = [];
    const clips = project.placements.filter(item => item.laneId === lane.id).sort((a, b) => a.start - b.start).map(clip => {
      const available = ends.findIndex(end => end <= clip.start);
      const row = available === -1 ? ends.length : available;
      ends[row] = clip.start + clip.duration;
      return { clip, row };
    });
    return { ...lane, clips, rows: Math.max(1, ends.length) };
  }), [project]);
  const tickAt = (x: number, box: DOMRect) => clamp(Math.round((x - box.left) * project.end / box.width), 0, project.end);
  function selectBars(a: number, b: number) {
    const first = barAt(project.meter, Math.min(a, b, project.end - 1));
    const last = barAt(project.meter, Math.min(Math.max(a, b), project.end - 1));
    onRange({ start: first.start, end: Math.min(last.end, project.end) });
  }

  const { tempo, meter, sections, loop } = project;
  const nextEnd = Array.from({ length: 8 }).reduce<number>(tick => barAt(meter, tick).end, project.end);
  const canExtend = frameAtTick(tempo, nextEnd) <= 48000 * (30 * 60 - 10);
  function updateTimeline(end: number, nextSections: Project["sections"], label: string) {
    submit([{ type: "timeline.set", args: { tempo, meter, sections: nextSections, loop, end } }], label);
  }
  function span(item: { start: number; duration: number }): TimeRange {
    return { start: item.start, end: item.start + item.duration };
  }
  function rangeActions(target: TimeRange, label: string, choose: () => void, exportLabel = label): Action[] {
    const { start, end } = target;
    const canLoop = frameAtTick(tempo, end) - frameAtTick(tempo, start) >= 256;
    return [
      { label: `Loop ${label}`, disabled: busy || !canLoop, run: () => { choose(); playback(start, end); } },
      { label: `Export ${exportLabel}`, disabled: busy, run: () => { choose(); exportRange(target); } },
    ];
  }
  function saveLoop(target: TimeRange) {
    submit([{ type: "loop.set", args: { ...target, enabled: true } }], "Set loop to selection");
  }
  function loopAction(target: TimeRange): Action {
    const tooShort = frameAtTick(tempo, target.end) - frameAtTick(tempo, target.start) < 256;
    return { label: "Set loop to selection", disabled: busy || tooShort ||
      (loop.enabled && loop.start === target.start && loop.end === target.end), run: () => saveLoop(target) };
  }
  function rulerMenu(tick: number) {
    const { start, end } = barAt(meter, tick);
    const bar = { start, end: Math.min(end, project.end) };
    const target = range ?? bar;
    return menu("Playlist ruler", [
      { label: "Play from here", disabled: busy, run: () => playback(tick) },
      { label: "Select bar here", run: () => onRange(bar) },
      loopAction(target),
      ...(generate ? [{ label: "Generate for this range…", run: () => generate(range, selected?.laneId) }] : []),
      ...rangeActions(target, range ? "selected bars" : "bar here", () => onRange(target)),
    ]);
  }
  function sectionMenu(section: Project["sections"][number]) {
    const target = span(section);
    const update = (change: Partial<typeof section>, label: string) => updateTimeline(project.end,
      sections.map(item => item.id === section.id ? { ...item, ...change } : item).sort((a, b) => a.start - b.start), label);
    return menu(section.name, [
      { label: "Select section", run: () => onRange(target) },
      loopAction(target),
      ...(generate ? [{ label: "Generate for this range…", run: () => generate(target, selected?.laneId) }] : []),
      ...rangeActions(target, "section", () => onRange(target)),
      { label: "Rename section…", disabled: busy, run: () => setQuickEdit({
        kind: "text", title: "Rename section", label: "Section name", value: section.name, maxLength: 64,
        apply: name => { if (name !== section.name) update({ name }, "Rename section"); },
      }) },
      { label: "Resize section to selection", disabled: busy || !range || (range.start === target.start && range.end === target.end),
        run: () => { if (range) update({ start: range.start, duration: range.end - range.start }, "Resize section"); } },
      { label: "Remove section", disabled: busy, run: () =>
        updateTimeline(project.end, sections.filter(item => item.id !== section.id), "Remove section") },
    ]);
  }
  function addSection() {
    const name = sectionName.trim();
    if (!range || !name) return;
    const section = { id: uid("section"), name, start: range.start, duration: range.end - range.start };
    updateTimeline(project.end, [...sections, section].sort((a, b) => a.start - b.start), "Add section");
    setSectionName("");
  }

  function nameOf(clip: Placement) {
    if (clip.kind === "pattern") return project.patterns.find(item => item.id === clip.contentId)!.name;
    if (clip.kind === "automation") return project.automation.find(item => item.id === clip.contentId)!.name;
    const source = media.get(clip.contentId);
    const fallback = project.lanes.find(lane => lane.id === clip.laneId)?.name || "WAV";
    if (!source?.provenance) return fallback;
    if (source.provenance.startsWith("{")) {
      try { return JSON.parse(source.provenance).name ?? fallback; } catch { return source.provenance; }
    }
    return source.provenance;
  }
  function modify(gesture: Drag, clientX: number) {
    const { clip, mode } = gesture;
    const delta = Math.round((clientX - gesture.x) * project.end / gesture.width);
    const aligned = (tick: number) => snap ? snapTick(project.meter, Math.max(0, tick), snap) : tick;
    if (mode === "move") return { ...clip, start: clamp(aligned(clip.start + delta), 0, project.end - clip.duration) };
    const end = clip.start + clip.duration;
    if (mode === "left") {
      const start = clamp(aligned(clip.start + delta), Math.max(0, clip.start - clip.offset), end - 1);
      return { ...clip, start, offset: clip.offset + start - clip.start, duration: end - start };
    }
    const content = clip.kind === "pattern" ? project.patterns.find(item => item.id === clip.contentId)
      : project.automation.find(item => item.id === clip.contentId);
    const length = "audio" in clip ? clipSourceLength(clip.audio) : content?.length;
    const maxEnd = Math.min(project.end, length === undefined ? end : clip.start + length - clip.offset);
    return { ...clip, duration: clamp(aligned(end + delta), clip.start + 1, maxEnd) - clip.start };
  }
  function commitClip(next: Placement, label: string) {
    submit([{ type: "placement.edit", args: { placementId: next.id, laneId: next.laneId, start: next.start, duration: next.duration, offset: next.offset } }], label);
  }
  function stretchMaximum(audio: Extract<Placement, { audio: unknown }>["audio"]) {
    const seconds = audio.sourceLength * 60 / (project.ppq * audio.sourceBpm);
    return Math.min(200, Math.floor(3000 / seconds));
  }
  function audioFadeFields(clip: Extract<Placement, { audio: unknown }>) {
    const { audio, offset, duration } = clip;
    const millisecondsPerTick = 60000 / (project.ppq * audio.sourceBpm);
    const max = Math.ceil(duration * millisecondsPerTick);
    return (["in", "out"] as const).map(edge => {
      const current = "fades" in audio ? audio.fades[edge] : undefined;
      const visible = current ? Math.max(0, Math.min(offset + duration, current.offset + current.duration) - Math.max(offset, current.offset)) : 0;
      const value = Math.round(visible * millisecondsPerTick);
      return <label key={edge}>Fade {edge} (ms) <input className="playlist-fade-input" type="number" min={0} max={max} step={1}
        aria-label={`Fade ${edge} milliseconds`} disabled={busy} defaultValue={value} key={`${clip.id}:${value}`}
        onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
        onBlur={event => {
          const entered = event.currentTarget.valueAsNumber;
          event.currentTarget.value = String(value);
          if (!Number.isFinite(entered) || entered < 0 || entered > max || entered === value) return;
          const length = Math.min(duration, Math.round(entered / millisecondsPerTick));
          const fade = { offset: length && edge === "out" ? offset + duration - length : length ? offset : 0, duration: length };
          submit([{ type: "audio.fade", args: { placementId: clip.id, edge, fade } }], `Set fade ${edge}`);
        }}/></label>;
    });
  }
  function crossfadeAction(clip: Extract<Placement, { audio: unknown }>): Action {
    const alternatives = project.placements.flatMap(other => {
      if (!("audio" in other) || other.id === clip.id || other.laneId !== clip.laneId) return [];
      const [left, right] = clip.start < other.start ? [clip, other] : [other, clip];
      const end = left.start + left.duration, start = right.start;
      if (left.start >= start || end <= start || end >= right.start + right.duration) return [];
      const fades = [left, right].map(item => {
        const sourceTick = (tick: number) => item.offset + Math.round((frameAtTick(tempo, tick) - frameAtTick(tempo, item.start))
          * item.audio.sourceBpm * project.ppq / (48000 * 60));
        const offset = sourceTick(start), duration = sourceTick(end) - offset;
        return { offset, duration, end: offset + duration, length: clipSourceLength(item.audio) };
      });
      if (fades.some(fade => fade.duration <= 0 || fade.end > fade.length)) return [];
      const edits: Command[] = [left, right].map((item, index) => ({
        type: "audio.fade", args: { placementId: item.id, edge: index === 0 ? "out" : "in",
          fade: { offset: fades[index].offset, duration: fades[index].duration } },
      }));
      return [{ other, edits }];
    });
    return { label: "Crossfade with…", disabled: busy || !alternatives.length, run: () => {
      if (alternatives.length === 1) {
        submit(alternatives[0].edits, "Crossfade Playlist clips");
        return;
      }
      setQuickEdit({ kind: "choice", title: "Crossfade with", label: "Overlapping clip",
        choices: alternatives.map(({ other }) => ({ value: other.id, label: `${nameOf(other)} · bar ${barAt(meter, other.start).number}` })),
        apply: id => {
          const choice = alternatives.find(({ other }) => other.id === id);
          if (choice) submit(choice.edits, "Crossfade Playlist clips");
        },
      });
    } };
  }
  function splitAudio(clip: Placement, at: number) {
    const left = at - clip.start;
    submit([
      { type: "placement.edit", args: { placementId: clip.id, laneId: clip.laneId, start: clip.start, offset: clip.offset, duration: left } },
      { type: "placement.add", args: { ...clip, id: uid("audio"), start: at, offset: clip.offset + left, duration: clip.duration - left } },
    ], "Split audio clip");
  }
  function repeat(clip: Placement) {
    submit([{ type: "placement.add", args: { ...clip, id: uid("clip"), start: clip.start + clip.duration } }], "Repeat linked");
  }
  function unique(clip: Placement) {
    if (clip.kind === "automation") submit([{ type: "automation.make_unique", args: { placementId: clip.id, automationId: uid("automation") } }], "Make automation unique");
    else if (clip.kind === "pattern") submit([{ type: "pattern.make_unique", args: {
      placementId: clip.id, patternId: uid("pattern"), noteIds: project.patterns.find(item => item.id === clip.contentId)!.notes.map(() => uid("note")),
    } }], "Make pattern unique");
  }

  function chooseImport(start: number, laneId?: string) {
    if (!importAudio) return;
    pendingImport.current = wav => importAudio(wav, start, importTarget, laneId);
    file.current?.click();
  }
  function placeClip(clip: Omit<Placement, "laneId"> & Partial<Pick<Extract<Placement, { audio: unknown }>, "audio">>, laneId: string | undefined, name: string,
    label: string, edits: Command[] = []) {
    const destination = laneId ?? uid("lane");
    const lane: Command[] = laneId ? [] : [{ type: "lane.add", args: { id: destination, name } }];
    submit([...lane, ...edits, { type: "placement.add", args: { ...clip, laneId: destination } }], label, clip.id);
  }
  function emptyMenu(start: number, lane?: Project["lanes"][number]) {
    const canPlace = !busy && start < project.end;
    const saved = clipboard.current;
    const clip = saved?.clip;
    const routed = clip && "audio" in clip ? clip.audio.mixerId : undefined;
    const content = clip?.kind === "pattern" ? project.patterns : clip?.kind === "automation" ? project.automation : project.media;
    const canPaste = saved?.projectId === project.id && clip && canPlace && clip.duration <= project.end - start && content.some(item => item.id === clip.contentId)
      && (!routed || numbers.has(routed));
    const choices = project.patterns.filter(pattern => pattern.length <= project.end - start);
    return menu(lane?.name ?? "New track", [
      { label: "Paste here", disabled: !canPaste, run: () => {
        if (canPaste && saved) placeClip({ ...clip, id: uid("clip"), start }, lane?.id, saved.name, "Paste linked clip");
      } },
      { label: "Place existing pattern…", disabled: !canPlace || !choices.length, run: () => setQuickEdit({
        kind: "choice", title: "Place existing pattern", label: "Pattern",
        choices: choices.map(pattern => ({ value: pattern.id, label: pattern.name })),
        apply: id => {
          const pattern = choices.find(item => item.id === id);
          if (pattern) placeClip({ id: uid("clip"), kind: "pattern", contentId: id, start, duration: pattern.length, offset: 0 },
            lane?.id, pattern.name, "Place linked pattern");
        },
      }) },
      { label: "New pattern here", disabled: !canPlace, run: () => setQuickEdit({
        kind: "text", title: "New pattern", label: "Pattern name", value: "Pattern", maxLength: 64,
        apply: name => {
          const bar = barAt(meter, start), length = Math.min(bar.end - bar.start, project.end - start);
          const id = uid("pattern");
          placeClip({ id: uid("clip"), kind: "pattern", contentId: id, start, duration: length, offset: 0 },
            lane?.id, name, "Create and place pattern", [{ type: "pattern.add", args: { id, name, length, notes: [] } }]);
        },
      }) },
      ...(generate ? [{ label: "Generate for this range…", disabled: !canPlace, run: () => generate(range && range.start <= start && start < range.end ? range : { start: barAt(meter, start).start, end: Math.min(project.end, barAt(meter, start).end) }, lane?.id) }] : []),
      ...(importAudio ? [{ label: "Import audio here", disabled: !canPlace, run: () => chooseImport(start, lane?.id) }] : []),
    ]);
  }
  function gridMenu(lane?: Project["lanes"][number]) {
    return {
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        if (!dropTake || !event.dataTransfer.types.includes(takeDragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      },
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        const raw = event.dataTransfer.getData(takeDragType);
        if (!dropTake || !raw) return;
        event.preventDefault();
        let take: { id: string; mode: "raw" | "fitted"; extend?: boolean };
        try { take = JSON.parse(raw); } catch { return; }
        const at = tickAt(event.clientX, event.currentTarget.getBoundingClientRect());
        const start = Math.min(project.end - 1, snap ? snapTick(meter, at, snap) : at);
        dropTake(take.id, take.mode, start, lane?.id, take.extend === true);
      },
      onContextMenu(event: React.MouseEvent<HTMLDivElement>) {
        const tick = tickAt(event.clientX, event.currentTarget.getBoundingClientRect());
        emptyMenu(snap ? snapTick(meter, tick, snap) : tick, lane).onContextMenu?.(event);
      },
      onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
        if (event.target !== event.currentTarget) return;
        const tick = range?.start ?? 0;
        emptyMenu(snap ? snapTick(meter, tick, snap) : tick, lane).onKeyDown?.(event);
      },
    };
  }

  return <div className="arrangement">
    <div className="timeline-tools">
      {importAudio && <>
        <button disabled={busy} onClick={() => chooseImport(range?.start ?? selected?.start ?? 0)}>Import audio clip</button>
        <label>Import to FX <select aria-label="Import audio to FX" value={importTarget} disabled={busy}
          onChange={event => setImportMixer(event.target.value)}>{fxOptions}</select></label>
        <input ref={file} type="file" accept=".wav,.aif,.aiff,.mp3" hidden aria-label="Playlist audio file" onChange={event => {
          const wav = event.currentTarget.files?.[0]; event.currentTarget.value = "";
          const apply = pendingImport.current;
          pendingImport.current = undefined;
          if (wav) apply?.(wav);
        }}/>
      </>}
      {selected && "audio" in selected && <label>Clip FX <select aria-label="Clip FX channel" value={selected.audio.mixerId} disabled={busy}
        onChange={event => submit([{ type: "audio.route", args: { placementId: selected.id, mixerId: event.target.value } }],
          "Route Playlist WAV")}>{fxOptions}</select></label>}
      {selected && "audio" in selected && <label>Gain (dB) <input className="playlist-fade-input"
        aria-label="Clip gain dB" type="number" min={-60} max={18} step={0.1} disabled={busy}
        key={`${selected.id}:${clipGainDb(selected.audio)}`} defaultValue={clipGainDb(selected.audio)}
        onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
        onBlur={event => {
          const value = event.currentTarget.valueAsNumber, previous = clipGainDb(selected.audio);
          event.currentTarget.value = String(previous);
          if (Number.isFinite(value) && value >= -60 && value <= 18 && value !== previous) {
            submit([{ type: "audio.gain", args: { placementId: selected.id, gainDb: value } }], "Set Playlist clip gain");
          }
        }}/></label>}
      {selected && "audio" in selected && audioFadeFields(selected)}
      {stretchAvailable && selected && "audio" in selected && <label>Stretch (%) <input className="playlist-fade-input"
        type="number" aria-label="Clip stretch percent" min={50} max={Math.max(100, stretchMaximum(selected.audio))} step={1} disabled={busy}
        key={`${selected.id}:${clipStretch(selected.audio)}`} defaultValue={clipStretch(selected.audio)}
        onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
        onBlur={event => {
          const value = event.currentTarget.valueAsNumber, current = clipStretch(selected.audio);
          event.currentTarget.value = String(current);
          if (Number.isInteger(value) && value >= 50 && (value === 100 || value <= stretchMaximum(selected.audio)) && value !== current) {
            submit([{ type: "audio.stretch", args: { placementId: selected.id, percent: value } }], "Stretch Playlist WAV");
          }
        }}/></label>}
      <label>Zoom <select aria-label="Playlist zoom" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
        <option value={1}>Fit</option><option value={2}>2×</option><option value={4}>4×</option><option value={8}>8×</option>
      </select></label>
      <label>Snap <select aria-label="Playlist snap" value={snap} onChange={event => setSnap(Number(event.target.value))}>
        <option value={1}>Beat</option><option value={4}>¼ beat</option><option value={0}>Off</option>
      </select></label>
      <button disabled={busy || !selected || selected.kind === "audio"} onClick={() => selected && unique(selected)}>Make unique</button>
      <button disabled={busy || !selected || selected.start + selected.duration * 2 > project.end} onClick={() => selected && repeat(selected)}>Repeat linked</button>
      <button disabled={busy || !canExtend} onClick={() => updateTimeline(nextEnd, sections, "Extend arrangement")}>Add 8 bars</button>
      <span className="timeline-range-label">{range ? `Bars ${barAt(project.meter, range.start).number}–${barAt(project.meter, range.end - 1).number}` : "Drag ruler to select bars"}</span>
      {loop.enabled && <button disabled={busy} onClick={() =>
        submit([{ type: "loop.set", args: { ...loop, enabled: false } }], "Disable saved loop")}>Disable saved loop</button>}
      {range && <>
        <button onClick={() => onRange()}>Clear range</button>
        <form className="section-form" onSubmit={event => { event.preventDefault(); addSection(); }}>
          <input aria-label="Section name" placeholder="Section name" maxLength={64} value={sectionName}
            onChange={event => setSectionName(event.target.value)}/>
          <button disabled={busy || !sectionName.trim()}>Add section</button>
        </form>
      </>}
    </div>
    <div className="timeline-scroll">
      <div className="arrangement-content" style={{ width: `${zoom * 100}%` }}>
        <div className="arrangement-row arrangement-ruler">
          <div className="arrangement-lane-name">Track</div>
          <div ref={ruler} role="button" tabIndex={0} className="arrangement-time" aria-label="Playlist bar ruler. Drag or use arrow keys to select bars."
            onPointerDown={event => {
              if (event.button !== 0) return;
              const tick = tickAt(event.clientX, event.currentTarget.getBoundingClientRect());
              rangeDrag.current = { anchor: event.shiftKey && range ? range.start : tick, previous: range };
              event.currentTarget.setPointerCapture(event.pointerId);
              selectBars(rangeDrag.current.anchor, tick);
            }}
            onPointerMove={event => {
              if (rangeDrag.current) selectBars(rangeDrag.current.anchor, tickAt(event.clientX, event.currentTarget.getBoundingClientRect()));
            }}
            onPointerUp={() => { rangeDrag.current = null; }}
            onPointerCancel={() => { if (rangeDrag.current) onRange(rangeDrag.current.previous); rangeDrag.current = null; }}
            onContextMenu={event => {
              const tick = tickAt(event.clientX, event.currentTarget.getBoundingClientRect());
              const snapped = snap ? snapTick(meter, tick, snap) : tick;
              rulerMenu(Math.min(project.end - 1, snapped)).onContextMenu?.(event);
            }}
            onKeyDown={event => {
              if (event.key === "Escape") { onRange(); return; }
              if (!["ArrowLeft", "ArrowRight"].includes(event.key)) {
                rulerMenu(range?.start ?? selected?.start ?? 0).onKeyDown?.(event);
                return;
              }
              event.preventDefault();
              const here = range?.start ?? selected?.start ?? 0;
              const current = barAt(project.meter, here);
              const tick = event.key === "ArrowLeft" ? Math.max(0, current.start - 1) : Math.min(project.end - 1, current.end);
              selectBars(event.shiftKey ? here : tick, tick);
            }}>
            <TimeMarks marks={marks} start={0} end={project.end} labels/>
            {loop.enabled && <div className="playlist-saved-loop" title="Saved playback loop"
              style={{ left: position(loop.start), width: position(loop.end - loop.start) }}/>}
            {range && <div className="timeline-selection" style={{ left: position(range.start), width: position(range.end - range.start) }}/>}
          </div>
        </div>
        {sections.length > 0 && <div className="arrangement-row arrangement-sections">
          <div className="arrangement-lane-name">Sections</div>
          <div className="arrangement-lane">
            <TimeMarks marks={marks} start={0} end={project.end}/>
            {sections.map(section => <button key={section.id} type="button" title={section.name}
              className="arrangement-section" style={{ left: position(section.start), width: position(section.duration) }}
              aria-pressed={range?.start === section.start && range.end === section.start + section.duration}
              onClick={() => onRange({ start: section.start, end: section.start + section.duration })}
              {...sectionMenu(section)}>{section.name}</button>)}
          </div>
        </div>}
        {lanePlacements.map(lane => <div className="arrangement-row" key={lane.id}>
          <div className="arrangement-lane-name" title={lane.name}>{lane.name}</div>
          <div className="arrangement-lane" tabIndex={0} aria-label={`${lane.name} track grid`} {...gridMenu(lane)}
            style={{ minHeight: lane.rows * 64 }}>
            <TimeMarks marks={marks} start={0} end={project.end}/>
            {range && <div className="timeline-selection" style={{ left: position(range.start), width: position(range.end - range.start) }}/>}
            {lane.clips.map(({ clip, row }) => {
              const shown = draft?.id === clip.id ? draft : clip, name = nameOf(clip);
              const active = chosenId === clip.id, muted = "muted" in clip && clip.muted;
              const target = span(clip);
              const choose = () => { onRange(target); select(clip, target); };
              const mixerId = "audio" in clip ? clip.audio.mixerId : undefined;
              const handlersAt = (split: number) => menu(name, [
                  { label: "Select clip range", run: choose },
                  { label: "Copy clip", run: () => { clipboard.current = { projectId: project.id, clip, name }; } },
                  ...rangeActions(target, "clip", choose, "clip range"),
                  ...(mixerId ? [
                    { label: "Open FX strip", run: () => showMixer(mixerId) },
                    { label: "Route to FX…", disabled: busy, run: () => routeAudio(clip) },
                  ] : []),
                  ...("audio" in clip ? [
                    ...(replaceSection ? [{ label: "Replace selected section…",
                      disabled: busy || !range || range.start < clip.start || range.end > clip.start + clip.duration || clipStretch(clip.audio) !== 100,
                      run: () => { if (range) replaceSection(clip, range); } }] : []),
                    ...(splitStems ? [{ label: "Split stems…", disabled: busy, run: () => splitStems(clip) }] : []),
                    { label: muted ? "Unmute clip" : "Mute clip", disabled: busy,
                      run: () => submit([{ type: "audio.mute", args: { placementId: clip.id, muted: !muted } }], muted ? "Unmute clip" : "Mute clip") },
                    crossfadeAction(clip),
                  ] : []),
                  ...(clip.kind === "audio" ? [{ label: "Split here", run: () => splitAudio(clip, split),
                    disabled: busy || split <= clip.start || split >= clip.start + clip.duration }] : []),
                  { label: clip.kind === "automation" ? "Open automation" : "Open piano roll", run: () => open(clip), disabled: clip.kind === "audio" },
                  { label: "Make unique", run: () => unique(clip), disabled: busy || clip.kind === "audio" },
                  { label: "Repeat linked", run: () => repeat(clip), disabled: busy || clip.start + clip.duration * 2 > project.end },
                  { label: "Remove clip", run: () => submit([{ type: "placement.remove", args: { placementId: clip.id } }], "Remove clip"), disabled: busy },
                ]);
              return <div key={clip.id} role="button" tabIndex={0} aria-label={`Select ${clip.id}`} title={name}
                className={`playlist-clip clip-${clip.kind}${active ? " clip-selected" : ""}${muted ? " clip-muted" : ""}`}
                style={{ left: position(shown.start), width: position(shown.duration), top: row * 64 + 3 }}
                onContextMenu={event => {
                  const lanes = event.currentTarget.parentElement!.getBoundingClientRect();
                  const tick = tickAt(event.clientX, lanes);
                  handlersAt(snap ? snapTick(project.meter, tick, snap) : tick).onContextMenu?.(event);
                }}
                onPointerDown={event => {
                  moved.current = false;
                  if (event.button !== 0 || busy) return;
                  const edge = (event.target as HTMLElement).closest<HTMLElement>("[data-edge]");
                  const width = event.currentTarget.parentElement!.getBoundingClientRect().width;
                  if (!width) return;
                  const mode = edge?.dataset.edge === "left" ? "left" : edge ? "right" : "move";
                  drag.current = { clip, mode, x: event.clientX, width, active: !!edge };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={event => {
                  const gesture = drag.current;
                  if (!gesture || gesture.clip.id !== clip.id) return;
                  if (!gesture.active && !beyondSlop({ x: gesture.x, y: 0 }, { x: event.clientX, y: 0 })) return;
                  gesture.active = true;
                  moved.current = true;
                  setDraft(modify(gesture, event.clientX));
                }}
                onPointerUp={event => {
                  const gesture = drag.current;
                  drag.current = null;
                  setDraft(undefined);
                  if (!gesture?.active || !moved.current) return;
                  const next = modify(gesture, event.clientX);
                  select(clip);
                  if (next.start !== clip.start || next.duration !== clip.duration) commitClip(next, gesture.mode === "move" ? "Move clip" : "Trim clip");
                }}
                onPointerCancel={() => { drag.current = null; moved.current = false; setDraft(undefined); }}
                onClick={() => { if (!moved.current) select(clip); }}
                onDoubleClick={() => { if (!moved.current) open(clip); }}
                onKeyDown={event => {
                  if (event.key === "Enter") { event.preventDefault(); open(clip); }
                  if (event.key === " ") { event.preventDefault(); select(clip); }
                  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                    handlersAt(range?.start ?? clip.start + Math.floor(clip.duration / 2)).onKeyDown?.(event);
                  }
                }}>
                <span className="playlist-clip-label">{muted ? "Muted · " : ""}{name}</span>
                <ClipPreview project={project} clip={shown} peaks={waveforms[media.get(clip.contentId)?.sha256 ?? ""]}/>
                <span className="trim-handle" data-edge="left" aria-hidden="true"/>
                <span className="trim-handle" data-edge="right" aria-hidden="true"/>
              </div>;
            })}
            {playing && <div className="timeline-playhead" style={{ left: position(playTick) }}/>}
          </div>
        </div>)}
        <div className="arrangement-row arrangement-filler">
          <div className="arrangement-lane-name">New track</div>
          <div className="arrangement-lane" tabIndex={0} aria-label="New track grid" {...gridMenu()}>
            <TimeMarks marks={marks} start={0} end={project.end}/>
            {range && <div className="timeline-selection" style={{ left: position(range.start), width: position(range.end - range.start) }}/>}
            {playing && <div className="timeline-playhead" style={{ left: position(playTick) }}/>}
          </div>
        </div>
      </div>
    </div>
  </div>;
}
