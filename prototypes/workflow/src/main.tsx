import React, { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Store, describe, type Control, type Command, type Point, xyBinding } from './model';
import './styles.css';

const ActionContext = createContext<(meta: Control, fn: () => void) => void>((_meta, fn) => fn());
function Button({ id, label, target = 'workspace', capability = 'context.inspect', onAction, children, className = '', disabled = false, style }: { id: string; label: string; target?: string; capability?: string; onAction: (meta: Control) => void; children?: ReactNode; className?: string; disabled?: boolean; style?: React.CSSProperties }) {
    const act = useContext(ActionContext);
    const meta = describe(id, label, target, capability);
    return <button type="button" data-control-id={id} aria-label={label} title={label} disabled={disabled} className={className} style={style} aria-pressed={/\b(active|selected|on)\b/.test(className) ? true : undefined} onClick={() => act(meta, () => onAction(meta))}>{children ?? label}</button>;
  }

function ParameterSlider({ meta, value, disabled, commit, min = 100, max = 8000, step = 100, unit = "Hz" }: { meta: Control; value: number; disabled: boolean; commit: (before: number, after: number) => void; min?: number; max?: number; step?: number; unit?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return <label>{meta.label} · {draft} {unit}<input type="range" min={min} max={max} step={step} value={draft} disabled={disabled} aria-label={meta.label} data-control-id={meta.id} onChange={e => setDraft(Number(e.target.value))} onPointerUp={() => commit(value, draft)} onPointerCancel={() => setDraft(value)} onKeyUp={e => { if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(e.key)) commit(value, draft); }} onBlur={() => { if (value !== draft) commit(value, draft); }}/></label>;
}

function App() {
  const store = useRef(new Store()).current;
  const [, render] = useState(0), [clipId, setClip] = useState('clip-4'), [sourceId, setSource] = useState('bass');
  const [inspected, inspect] = useState<Control | null>(null), [notice, setNotice] = useState('Select a block, then try a unique variation.');
  const [armed, setArmed] = useState(false), [points, setPoints] = useState<Point[]>([]), [xy, setXY] = useState({ x: .5, y: .5 });
  const [preview, setPreview] = useState(false), [takeId, selectTake] = useState(''), [pointIndex, selectPoint] = useState(0);
  const capture = useRef<{ source: string; effect: string; start: number; started: number | null; points: Point[] } | null>(null);
  const drag = useRef<{ pointer: number; before: { x: number; y: number }; captureLength: number; started: number | null } | null>(null);
  const xyCurrent = useRef(xy); xyCurrent.current = xy;
  const d = store.document, clip = d.clips.find(c => c.id === clipId) ?? d.clips[0];
  const pattern = d.patterns.find(p => p.id === clip.pattern)!, source = d.sources.find(s => s.id === sourceId) ?? d.sources[0];
  const binding = xyBinding(d, source.id);
  const takes = d.takes.filter(t => t.target === binding?.effect), take = d.takes.find(t => t.id === takeId) ?? takes.at(-1);
  const selectedPoint = Math.min(pointIndex, Math.max(0, (take?.points.length ?? 1) - 1));
  const plot = armed ? points : take?.points ?? points;
  const refresh = () => render(x => x + 1);
  function act(meta: Control, fn: () => void) {
    const sequence = store.context().lastSequence; fn();
    if (sequence === store.context().lastSequence) store.observe(meta);
    inspect(meta); refresh();
  }
  function run(meta: Control, c: Command, before?: unknown, after?: unknown) {
    if (store.command(meta, c, before, after)) setNotice(`${meta.label} · one undoable musical edit`);
    else setNotice(store.history.at(-1)?.error ?? 'Edit rejected');
  }
  function stopCapture(meta: Control) {
    const current = capture.current;
    if (current?.points.length) { run(meta, { type: 'automation.take', source: current.source, effect: current.effect, start: current.start, points: current.points }, undefined, { points: current.points.length, target: current.effect }); selectTake(store.document.takes.at(-1)?.id ?? ''); }
    else { store.observe(meta, undefined, undefined, 'cancelled'); setNotice('No XY movement captured.'); }
    capture.current = null; setArmed(false);
  }
  useEffect(() => {
    if (!preview || !take?.points.length) return;
    const start = performance.now(), duration = Math.max(.1, take.points.at(-1)!.beat) * 60000 / 145;
    let frame = 0;
    const tick = () => {
      const fraction = Math.min(1, (performance.now() - start) / duration), beat = fraction * take.points.at(-1)!.beat;
      const next = take.points.findIndex(p => p.beat >= beat), b = take.points[next < 0 ? take.points.length - 1 : next], a = take.points[Math.max(0, next - 1)];
      const t = b.beat === a.beat ? 1 : Math.max(0, Math.min(1, (beat - a.beat) / (b.beat - a.beat)));
      setXY({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      if (fraction < 1) frame = requestAnimationFrame(tick); else setPreview(false);
    };
    frame = requestAnimationFrame(tick); return () => cancelAnimationFrame(frame);
  }, [preview, take]);
  function padPosition(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const value = { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height)) };
    setXY(value); xyCurrent.current = value;
    const current = capture.current;
    if (current && current.points.length < 4096) {
      const now = performance.now(); current.started ??= now;
      current.points.push({ beat: (now - current.started) * 145 / 60000, ...value }); setPoints([...current.points]);
    }
  }
  // The same physical pad binds the current source. Identity includes instance, never labels/coordinates.
  const padMeta = describe(`xy.pad.${binding?.effect ?? source.id}`, 'Flanger XY performance', binding ? `${binding.effect}/[x,y]` : `${source.id}/unavailable-xy`, 'document.automation.take', 'xy-pad');
  const rangeMeta = describe(`cutoff.${source.id}`, `${source.name} cutoff`, source.id, 'document.param.set', 'slider');
  const routeMeta = describe(`route.${source.id}`, `${source.name} mixer routing`, source.id, 'document.source.route', 'select');
  const canEdit = !armed && !preview;
  const pointMeta = describe(`xy.point.${take?.id ?? 'none'}`, 'Select recorded XY point', take?.id ?? 'no-take', 'context.inspect', 'select');
  return <ActionContext.Provider value={act}><div className="app">
    <header className="topbar"><div className="brand"><span className="wordmark">FRACTAL<span style={{ color: '#a8d6b3' }}> /</span></span><span className="subtitle">WORKFLOW LAB · D1</span></div>
      <div className="transport"><span className="tag">SONG</span><strong>145 <small>BPM</small></strong><span className="muted">16 bars · visual simulation</span></div>
      <Button id="history.undo" label="Undo musical edit" capability="document.undo" disabled={!store.canUndo || !canEdit} onAction={m => { store.undo(m); setNotice('Undid the last musical transaction; click-only interactions do not affect undo.'); }}>↶ Undo</Button>
    </header>
    <div className="status-banner">INTERACTIVE DESIGN PROTOTYPE · No audio, plugin loading, recording device, AI connection or production MCP. Changes reset on reload.</div>
    <div className="workspace">
      <aside className="sidebar"><section className="panel"><div className="panel-head"><h2>Patterns</h2><span className="eyebrow">CONTENT</span></div><div className="pattern-list">{d.patterns.map(p => <Button key={p.id} id={`pattern.select.${p.id}`} label={`Select ${p.name}`} target={p.id} onAction={() => { const c = d.clips.find(x => x.pattern === p.id); if (c) setClip(c.id); }} className={`pattern-item ${p.id === pattern.id ? 'active' : ''}`}>{p.name}<small>{Object.keys(p.parts).length} source parts</small></Button>)}</div></section>
      <section className="panel"><div className="panel-head"><h2>Sound sources</h2><span className="eyebrow">INSTRUMENTS</span></div><div className="source-list">{d.sources.map(s => <Button key={s.id} id={`source.select.${s.id}`} label={`Select source ${s.name}`} target={s.id} className={`source-row ${s.id === source.id ? 'active' : ''}`} disabled={!canEdit} onAction={() => { setSource(s.id); selectTake(''); setPoints([]); }}><span className="source-dot" style={{ background: s.color }}/>{s.name}<small>→ Mix {s.route}</small></Button>)}</div><p className="browser-note">Patterns hold notes. Sources make sound. Mixer channels process their audio.</p></section>
      <section className="panel"><div className="panel-head"><h2>Try the journey</h2></div><ol className="browser-note"><li>Select the second bass block.</li><li>Make its pattern unique.</li><li>Toggle a note below.</li><li>Reorder its mixer effects.</li><li>Arm XY and drag; stop.</li><li>Inspect the recent control.</li></ol></section></aside>
      <main className="main-stage">
        <section className="panel playlist"><div className="panel-head"><div><span className="eyebrow">ARRANGEMENT / 01</span><h1>Build the groove. Shape the movement.</h1></div><span className="tag">PROPOSED INTERACTIONS</span></div>
          <div className="timeline-head"><span className="track-label">Playlist</span><div className="clip-lane" style={{ display: 'grid', gridTemplateColumns: 'repeat(16, minmax(28px, 1fr))' }}>{Array.from({ length: 16 }, (_, i) => <span className="time-label" key={i}>{i + 1}</span>)}</div></div>
          {['Drums', 'Bass'].map(row => <div className="track-row" key={row}><div className="track-label">{row}<small>pattern clips</small></div><div className="clip-lane" style={{ display: 'grid', gridTemplateColumns: 'repeat(16, minmax(28px, 1fr))' }}>{d.clips.filter(c => Object.keys(d.patterns.find(p => p.id === c.pattern)!.parts).some(s => s.startsWith('bass')) === (row === 'Bass')).map(c => <Button key={c.id} id={`clip.select.${c.id}`} label={`Select ${c.id}`} target={c.id} style={{ gridColumn: `${c.start + 1} / span ${c.length}` }} className={`clip ${row.toLowerCase()} ${clip.id === c.id ? 'selected' : ''}`} onAction={() => setClip(c.id)}><span style={{ display: 'none' }}/><span className="clip-title">{d.patterns.find(p => p.id === c.pattern)!.name}</span><span className="clip-detail">{d.clips.filter(x => x.pattern === c.pattern).length > 1 ? '↔ Linked content' : '◇ Unique content'} · bar {c.start + 1}</span></Button>)}</div></div>)}
          <div className="track-row movement-row"><div className="track-label">Movement<small>paired XY clips</small></div><div className="clip-lane">{d.takes.length ? d.takes.map(t => <Button key={t.id} id={`take.select.${t.id}`} label={`Select automation ${t.id}`} target={t.id} className={`clip automation ${take?.id === t.id ? 'selected' : ''}`} style={{ gridColumn: `${t.start + 1} / span ${t.length}` }} disabled={!canEdit} onAction={() => { selectTake(t.id); setSource(t.source); selectPoint(0); }}><span className="clip-title">XY · {t.id}</span><span className="clip-detail">FX {t.target} · bar {t.start + 1}</span></Button>) : <span className="muted">Arm XY to record a separately arranged modulation clip.</span>}</div></div>
          <div className="toolbar"><strong>{clip.id}</strong><Button id={`clip.repeat.${clip.id}`} label="Repeat linked pattern" target={clip.id} capability="document.clip.repeat" disabled={!canEdit} onAction={m => run(m, { type: 'clip.repeat', clip: clip.id })}>↔ Repeat linked</Button><Button id={`clip.unique.${clip.id}`} label="Make pattern unique" target={clip.id} capability="document.pattern.unique" disabled={!canEdit} onAction={m => run(m, { type: 'pattern.unique', clip: clip.id })}>◇ Make unique</Button><Button id={`clip.move.${clip.id}`} label="Move clip right one bar" target={clip.id} capability="document.clip.move" disabled={!canEdit} onAction={m => run(m, { type: 'clip.move', clip: clip.id, delta: 1 })}>Move +1 bar</Button></div>
          <p className="browser-note">Proposed default: repetitions share notes. “Make unique” forks notes only; the instrument and mixer remain shared.</p>
        </section>
        <div className="content-grid"><section className="panel rack"><div className="panel-head"><div><span className="eyebrow">CHANNEL RACK / PATTERN</span><h2>{pattern.name}</h2></div><span className="tag">16 STEPS</span></div>
          {d.sources.map(s => <div className="rack-row" key={s.id}><span style={{ color: s.color }}>{s.name}</span><div className="step-grid">{Array.from({ length: 16 }, (_, step) => <Button key={step} id={`step.${pattern.id}.${s.id}.${step}`} label={`${s.name} step ${step + 1}`} target={`${pattern.id}/${s.id}/${step}`} capability="document.step.toggle" className={`step ${pattern.parts[s.id]?.includes(step) ? 'on' : ''}`} disabled={!canEdit} onAction={m => run(m, { type: 'step.toggle', pattern: pattern.id, source: s.id, step })}>{step + 1}</Button>)}</div></div>)}
          <div className="panel-head"><h3>Piano roll · {source.name}</h3><span className="muted">single-pitch sketch</span></div><div className="piano-grid"><span className="piano-key">C2</span><div className="step-grid">{Array.from({ length: 16 }, (_, step) => <Button key={step} id={`note.${pattern.id}.${source.id}.${step}`} label={`${source.name} note ${step + 1}`} target={`${pattern.id}/${source.id}/${step}`} capability="document.step.toggle" className={`note-cell ${pattern.parts[source.id]?.includes(step) ? 'note' : ''}`} disabled={!canEdit} onAction={m => run(m, { type: 'step.toggle', pattern: pattern.id, source: source.id, step })}>{pattern.parts[source.id]?.includes(step) ? 'C2' : '·'}</Button>)}</div></div>
          <p className="browser-note">Both views edit the same simulated note content. Pitch/duration editing arrives in the production editor.</p>
        </section>
        <section className="panel mixer"><div className="panel-head"><div><span className="eyebrow">MIXER / SOURCE ROUTING</span><h2>{source.name} → Mix {source.route}</h2></div></div><label>Mixer assignment<select aria-label={routeMeta.label} data-control-id={routeMeta.id} value={source.route} disabled={!canEdit} onChange={e => act(routeMeta, () => run(routeMeta, { type: 'source.route', source: source.id, route: e.target.value }, source.route, e.target.value))}>{Object.keys(d.fx).map(route => <option key={route} value={route}>Mix {route} · {d.sources.filter(s => s.route === route).map(s => s.name).join(', ') || 'Unassigned'}</option>)}</select></label>
          <div className="fx-chain">{d.fx[source.route].map((effect, index, chain) => <div className="fx-slot" key={effect.id}><span className="eyebrow">{index + 1}</span><span className="fx-name">{effect.name}</span><Button id={`fx.up.${source.route}.${effect.id}`} label={`Move ${effect.name} earlier`} target={effect.id} capability="document.fx.move" disabled={index === 0 || !canEdit} onAction={m => run(m, { type: 'fx.move', route: source.route, index, delta: -1 })}>↑</Button><Button id={`fx.down.${source.route}.${effect.id}`} label={`Move ${effect.name} later`} target={effect.id} capability="document.fx.move" disabled={index === chain.length - 1 || !canEdit} onAction={m => run(m, { type: 'fx.move', route: source.route, index, delta: 1 })}>↓</Button></div>)}</div>
          <Button id={`source.clone.${source.id}`} label="Duplicate sound and effects" target={source.id} capability="document.source.duplicate" disabled={!canEdit} onAction={m => run(m, { type: 'source.duplicate', source: source.id })}>Duplicate sound + FX</Button><p className="browser-note">Creates a separate source and mixer chain; it does not rewrite existing notes.</p>
          <ParameterSlider key={source.id} meta={rangeMeta} value={source.cutoff} disabled={!canEdit} commit={(before, after) => act(rangeMeta, () => { if (before !== after) run(rangeMeta, { type: 'param.set', source: source.id, value: after }, before, after); })}/>
        </section></div>
        <section className="panel xy-section"><div className="panel-head"><div><span className="eyebrow">AUTOMATION / CONTROL PERFORMANCE</span><h2>Flanger XY · {source.name} / FX {binding?.effect ?? "unavailable"}</h2></div><span className="tag">{armed ? 'CAPTURING GESTURES' : 'VISUAL ONLY'}</span></div><div className="xy-layout">
          <div className="xy-pad" role="group" aria-label={padMeta.label} data-control-id={padMeta.id} tabIndex={0} onPointerDown={e => { if (preview || !binding) return; drag.current = { pointer: e.pointerId, before: xy, captureLength: capture.current?.points.length ?? 0, started: capture.current?.started ?? null }; e.currentTarget.setPointerCapture(e.pointerId); padPosition(e); inspect(padMeta); }} onPointerMove={e => { if (drag.current?.pointer === e.pointerId) padPosition(e); }} onPointerUp={e => { if (drag.current?.pointer !== e.pointerId) return; padPosition(e); store.observe(padMeta, drag.current.before, xyCurrent.current); drag.current = null; refresh(); }} onPointerCancel={() => { if (drag.current) { setXY(drag.current.before); xyCurrent.current = drag.current.before; if (capture.current) { capture.current.points.length = drag.current.captureLength; capture.current.started = drag.current.started; setPoints([...capture.current.points]); } store.observe(padMeta, drag.current.before, drag.current.before, 'cancelled'); } drag.current = null; refresh(); }} onKeyDown={e => { if (!e.key.startsWith('Arrow') || preview || !binding) return; e.preventDefault(); const before = xy, after = { x: Math.max(0, Math.min(1, xy.x + (e.key === 'ArrowRight' ? .05 : e.key === 'ArrowLeft' ? -.05 : 0))), y: Math.max(0, Math.min(1, xy.y + (e.key === 'ArrowUp' ? .05 : e.key === 'ArrowDown' ? -.05 : 0))) }; setXY(after); xyCurrent.current = after; if (capture.current && capture.current.points.length < 4096) { const now = performance.now(); capture.current.started ??= now; capture.current.points.push({ beat: (now - capture.current.started) * 145 / 60000, ...after }); setPoints([...capture.current.points]); } store.observe(padMeta, before, after); inspect(padMeta); refresh(); }}><div className="xy-crosshair"/><span className="xy-dot" style={{ left: `${xy.x * 100}%`, bottom: `${xy.y * 100}%` }}/><span className="muted" style={{ position: 'absolute', bottom: 8, left: 8 }}>X {xy.x.toFixed(2)} / Y {xy.y.toFixed(2)}</span></div>
          <div><div className="button-row"><Button id={`xy.arm.${binding?.effect ?? source.id}`} label={armed ? 'Stop XY capture' : 'Arm XY capture'} target={binding ? `${binding.effect}/[x,y]` : `${source.id}/unavailable-xy`} capability="document.automation.take" className={armed ? 'danger' : 'primary'} disabled={preview || !binding} onAction={m => { if (armed) stopCapture(m); else { capture.current = { source: source.id, effect: binding!.effect, start: clip.start, started: null, points: [] }; setPoints([]); setArmed(true); setNotice('Drag the XY pad or use arrow keys. Stop to commit one paired take.'); } }}>{armed ? '■ Stop & keep take' : '● Arm XY capture'}</Button><Button id={`xy.preview.${binding?.effect ?? source.id}`} label={preview ? 'Stop movement preview' : 'Preview recorded movement'} target={binding?.effect ?? source.id} disabled={!take || armed} onAction={() => setPreview(!preview)}>{preview ? 'Stop preview' : '▷ Preview movement'}</Button></div>
          <svg className="curves" role="img" aria-label="Recorded paired XY curves" viewBox="0 0 400 100" style={{ width: '100%', height: 110 }}>{['x', 'y'].map(axis => <polyline key={axis} fill="none" stroke={axis === 'x' ? '#9fd5af' : '#e9b26d'} strokeWidth="2" points={plot.map(p => `${p.beat / Math.max(.01, plot.at(-1)?.beat ?? 1) * 396 + 2},${98 - p[axis as 'x' | 'y'] * 96}`).join(' ')}/>)}</svg><p className="browser-note">X: mint · Y: amber · {plot.length} points. Browser-clock capture at145BPM; not engine timing. {take ? `${takes.length} take(s) retained for this source.` : 'No committed take for this source.'}</p>{!binding && <p className="browser-note">This mixer chain has no Flanger instance. Select a source routed to one.</p>}</div>
        </div>{take && <div className="automation-edit"><div className="toolbar"><strong>{take.id} · FX {take.target} · bar {take.start + 1}</strong><Button id={`take.move.${take.id}`} label="Move automation right one bar" target={take.id} capability="document.automation.move" disabled={!canEdit} onAction={m => run(m, { type: 'automation.move', take: take.id, start: take.start + 1 })}>Move XY +1 bar</Button><Button id={`take.duplicate.${take.id}`} label="Duplicate automation independently" target={take.id} capability="document.automation.duplicate" disabled={!canEdit} onAction={m => run(m, { type: 'automation.duplicate', take: take.id })}>Duplicate XY variation</Button></div>
          <label>Recorded point<select data-control-id={pointMeta.id} aria-label={pointMeta.label} value={selectedPoint} disabled={!canEdit} onChange={e => act(pointMeta, () => selectPoint(Number(e.target.value)))}>{take.points.map((p, i) => <option key={i} value={i}>Point {i + 1} · beat {p.beat.toFixed(3)}</option>)}</select></label>
          {(['x','y'] as const).map(axis => { const meta = describe(`take.point.${take.id}.${selectedPoint}.${axis}`, `Recorded ${axis.toUpperCase()} value`, `${take.target}/${axis}`, 'document.automation.point', 'slider'); return <ParameterSlider key={`${take.id}.${selectedPoint}.${axis}`} meta={meta} min={0} max={1} step={.01} unit="" disabled={!canEdit} value={take.points[selectedPoint][axis]} commit={(before, after) => act(meta, () => { if (before !== after) run(meta, { type: 'automation.point', take: take.id, index: selectedPoint, axis, value: after }, before, after); })}/>; })}
          <p className="browser-note">X and Y retain one time axis. Point edits, movement and independent duplication leave note patterns unchanged. Editing is visual; no audio engine runs.</p>
        </div>}</section>
      </main>
      <aside className="inspector"><section className="panel"><div className="panel-head"><h2>Context lens</h2><span className="eyebrow">LOCAL / NO AI</span></div><p className="browser-note">Click a control to see its exact semantic binding. These proposed capabilities make no network calls.</p>{inspected ? <div className="inspector-section"><h3>{inspected.label}</h3><dl className="metadata"><dt>Control ID</dt><dd>{inspected.id}</dd><dt>Instance / target</dt><dd>{inspected.target}</dd><dt>Capability reference</dt><dd>{inspected.capability}</dd><dt>Transport</dt><dd>Unbound prototype contract · no endpoint</dd><dt>Project revision</dt><dd>{d.revision}</dd></dl><details onToggle={e => { if (e.currentTarget.open) { store.observe(describe('context.source-details', 'Show code and context references', 'context', 'context.describe')); refresh(); } }}><summary data-control-id={describe("context.source-details", "Show code and context references", "context", "context.describe").id}>Code & context references</summary>{inspected.references.map(ref => <p className="code-ref" key={ref.path}>{ref.repository} / {ref.path}<br/><strong>{ref.symbol}</strong></p>)}<p className="browser-note">Prototype source only. Working-tree navigation hints, not a verified revision resolver. No DSP source is claimed.</p></details></div> : <p className="empty">Your next interaction appears here.</p>}</section>
        <section className="panel history"><div className="panel-head"><h2>Recent interactions</h2><span className="tag">{store.history.length}/8</span></div><p className="browser-note">Human gestures only · current source: {source.name}<br/>Editing pattern: {pattern.name}</p>{[...store.history].reverse().map(entry => <div className="history-entry" key={entry.sequence}><strong>#{entry.sequence} {entry.control.label}</strong><small>{entry.control.target} · {entry.status}</small>{entry.before !== undefined && <code>{JSON.stringify(entry.before)} → {JSON.stringify(entry.after)}</code>}<small>{entry.transaction ?? 'Context only · no undo transaction'}</small></div>)}{store.context().droppedThrough > 0 && <p className="browser-note">Older entries through #{store.context().droppedThrough} have expired.</p>}</section>
      </aside>
    </div><footer className="bottom-status" role="status">{notice}</footer>
  </div></ActionContext.Provider>;
}

createRoot(document.getElementById('root')!).render(<App/>);
