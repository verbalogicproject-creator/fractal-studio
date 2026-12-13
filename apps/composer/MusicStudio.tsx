import React, { useEffect, useRef, useState } from "react";
import { vocalLanguages } from "../../packages/engine/music/vocal-languages.ts";
import { barAt } from "../../packages/engine/musical-grid.ts";
import type { Project } from "../../packages/project/src/model.ts";
import type { TimeRange } from "./Timeline.tsx";

export const takeDragType = "application/x-fractal-music-take";
export type MusicDestination = TimeRange & { laneId: string };
type Template = "percussion" | "lead" | "atmosphere" | "section" | "vocal";
type Mode = "raw" | "fitted";
type Take = {
  id: string; seed: number; favorite?: boolean;
  analysis: { seconds: number; rms: number; peaks: [number, number][]; tempo: { bpm: number; beats: number[] } | null;
    tonality: { key: string; scale: string } | null };
  fit?: { frames?: number; downbeat?: number; reason?: string };
};
type StemRole = "vocals" | "no_vocals" | "drums" | "bass" | "other";
const stemsLabels: Record<StemRole, string> = { vocals: "Vocals", no_vocals: "Backing", drums: "Drums", bass: "Bass", other: "Other" };
type JobStatus = {
  id: string; status: string; progress: number; message: string;
};
type MusicJob = JobStatus & {
  recipe: MusicDestination & { prompt: string; key: string; template: Template; bpm: number; caption: string; lyrics?: string; language?: string; songSeconds?: number };
  takes: Take[];
};
type StemJob = JobStatus & { stem: { source: { label: string; placementId?: string }; split: "two" | "four"; parts: { role: StemRole }[] } };
type RepaintJob = JobStatus & { repaint: TimeRange & { label: string; prompt: string; placementId: string; contentId: string;
  variants: { id: string; seed: number; sha256: string }[] };
};
type Job = MusicJob | StemJob | RepaintJob;

function StemCard({ job, busy, hasJobs, audition, place, cancel }: {
  job: StemJob; busy: boolean; hasJobs: boolean; audition: (role: StemRole) => void;
  place: (roles: StemRole[], muteOriginal: boolean) => void; cancel: () => void;
}) {
  const [excluded, setExcluded] = useState<StemRole[]>([]);
  const [muteOriginal, setMuteOriginal] = useState(false);
  const { source, split, parts } = job.stem;
  const roles = parts.map(part => part.role).filter(role => !excluded.includes(role));
  return <section className="music-job" aria-label={`Stems from ${source.label}`}>
    <div className="music-job-title"><strong>{source.label} · {split === "two" ? "Vocals + Backing" : "Four stems"}</strong><span>{job.status}</span></div>
    {job.message && <p>{job.message}</p>}
    {!terminal.has(job.status) && <div className="music-buttons"><progress max={100} value={job.progress}/>
      <button type="button" disabled={busy} onClick={cancel}>Cancel</button>
    </div>}
    {job.status === "done" && <>
      {parts.map(({ role }) => <div className="music-stem-row" key={role}>
        <label className="music-check"><input type="checkbox" checked={!excluded.includes(role)} onChange={event =>
          setExcluded(event.target.checked ? excluded.filter(item => item !== role) : [...excluded, role])}/>{stemsLabels[role]}</label>
        <button type="button" disabled={busy || hasJobs} onClick={() => audition(role)} aria-label={`Audition ${stemsLabels[role]}`}>Audition</button>
      </div>)}
      <div className="music-buttons">
        {source.placementId && <label className="music-check"><input type="checkbox" checked={muteOriginal}
          onChange={event => setMuteOriginal(event.target.checked)}/> Mute original clip</label>}
        <button type="button" disabled={busy || !roles.length} onClick={() => place(roles, muteOriginal)}>Place selected stems</button>
      </div>
    </>}
  </section>;
}

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
const languageOptions = vocalLanguages.map(code => ({ code, label: languageNames.of(code) ?? code }))
  .sort((a, b) => a.label.localeCompare(b.label));
const terminal = new Set(["done", "failed", "cancelled"]);
const audioPath = (take: Take, mode: Mode) => `/api/music/audio?takeId=${take.id}&mode=${mode}`;

export function MusicStudio({ project, destination, close, api, placed, stopTransport }: {
  project: Project; destination: MusicDestination; close: () => void;
  api: (path: string, body?: unknown) => Promise<any>;
  placed: (id: string, warning?: string) => Promise<void>;
  stopTransport: () => Promise<void>;
}) {
  const [target, setTarget] = useState(destination);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [prompt, setPrompt] = useState(""), [key, setKey] = useState("");
  const [template, setTemplate] = useState<Template>("section");
  const [lyrics, setLyrics] = useState(""), [language, setLanguage] = useState("en");
  const [songSeconds, setSongSeconds] = useState(60);
  const vocal = template === "vocal";
  const [seed, setSeed] = useState(""), [alternatives, setAlternatives] = useState(false);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [selected, setSelected] = useState("");
  const [bpm, setBpm] = useState(145), [downbeat, setDownbeat] = useState(0);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const audition = useRef<AudioContext | null>(null);
  const songPlayer = useRef<HTMLAudioElement | null>(null);
  const projectId = project.id;
  const expect = { projectId, expectedRevision: project.revision };
  const firstBar = barAt(project.meter, target.start).number;
  const lastBar = barAt(project.meter, Math.max(target.start, target.end - 1)).number;
  const hasJobs = jobs.some(job => !terminal.has(job.status));
  const takeJob = jobs.find((job): job is MusicJob => "recipe" in job && job.takes.some(take => take.id === selected));
  const take = takeJob?.takes.find(take => take.id === selected);

  useEffect(() => setTarget(destination), [destination]);
  useEffect(() => {
    let valid = true;
    let request = false;
    async function update() {
      if (request) return;
      request = true;
      try {
        const next: Job[] = await api("music/jobs");
        if (valid) setJobs(next);
      } catch (error) {
        if (valid) setMessage((error as Error).message);
      } finally { request = false; }
    }
    void update();
    const timer = setInterval(update, 1200);
    return () => { valid = false; clearInterval(timer); void stopPreview(); };
  }, [api, projectId]);

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await work(); setJobs(await api("music/jobs")); }
    catch (error) { setMessage((error as Error).message); }
    finally { setBusy(false); }
  }
  function selectLength(bars: number) {
    let end = target.start;
    for (let i = 0; i < bars && end < project.end; i++) end = barAt(project.meter, end).end;
    setTarget({ ...target, end: Math.min(project.end, end) });
  }
  function generate() {
    return act(async () => {
      await api("music/generate", { ...expect, ...target, prompt, template, key: key.trim(),
        seed: seed ? Number(seed) : "random", alternatives: alternatives ? 2 : 1,
        ...(vocal ? { lyrics, language, songSeconds } : {}) });
    });
  }
  function choose(item: Take) {
    setSelected(item.id);
    setBpm(item.analysis.tempo?.bpm ?? project.tempo.findLast(point => point.tick <= target.start)!.bpm);
    setDownbeat(item.fit?.downbeat ?? item.analysis.tempo?.beats.find(beat => beat >= 0) ?? 0);
  }
  async function stopPreview() {
    const song = songPlayer.current;
    songPlayer.current = null;
    if (song) {
      song.pause();
      song.removeAttribute("src");
      song.load();
    }
    const active = audition.current;
    audition.current = null;
    if (active && active.state !== "closed") await active.close();
  }
  async function auditionStream(path: string, volume: number) {
    void stopPreview();
    const audio = new Audio();
    audio.volume = volume;
    songPlayer.current = audio;
    try {
      await stopTransport();
      if (songPlayer.current !== audio) return;
      audio.src = path;
      await audio.play();
    }
    catch (error) {
      if (songPlayer.current === audio) await stopPreview();
      throw error;
    }
  }
  async function auditionTake(item: Take, inContext: boolean, raw = false) {
    void stopPreview();
    const audio = new AudioContext();
    audition.current = audio;
    try {
      await audio.resume();
      await stopTransport();
      const mode: Mode = !raw && item.fit?.frames ? "fitted" : "raw";
      const mix = inContext ? (await api("export", { range: { start: target.start, end: target.end } })).url : undefined;
      const buffers = await Promise.all([audioPath(item, mode), ...(mix ? [mix] : [])].map(async url => {
        const response = await fetch(url);
        if (!response.ok) throw new Error("Audition audio is unavailable.");
        return audio.decodeAudioData(await response.arrayBuffer());
      }));
      if (audition.current !== audio) return;
      const at = audio.currentTime + 0.06;
      buffers.forEach((buffer, index) => {
        const source = audio.createBufferSource(), level = audio.createGain();
        source.buffer = buffer;
        level.gain.value = index === 0 ? Math.min(1, 0.13 / Math.max(0.001, item.analysis.rms)) * (mix ? 0.7 : 1) : 0.8;
        source.connect(level).connect(audio.destination);
        source.start(at, 0, Math.min(buffer.duration, mix ? buffers[1].duration : buffer.duration));
        if (index === (mix ? 1 : 0)) source.onended = () => { if (audition.current === audio) void stopPreview(); };
      });
    } catch (error) {
      if (audition.current === audio) await stopPreview();
      throw error;
    }
  }
  function place(item: Take, mode: Mode, extend = false) {
    return act(async () => {
      const result = await api("music/place", { ...expect, start: target.start, laneId: target.laneId,
        takeId: item.id, fxChannel: 0, mode, ...(extend ? { extend } : {}) });
      if (result.fitRequired) throw new Error("This raw take extends past the arrangement. Extend the Playlist or place the fitted take.");
      await placed(result.placementId, result.warning);
    });
  }
  function reuse(job: MusicJob, fixedSeed?: number) {
    const r = job.recipe;
    setPrompt(r.prompt); setKey(r.key); setTemplate(r.template);
    setLyrics(r.lyrics ?? ""); setLanguage(r.language ?? "en"); setSongSeconds(r.songSeconds ?? 60);
    setTarget({ start: r.start, end: r.end, laneId: r.laneId });
    setSeed(fixedSeed === undefined ? "" : String(fixedSeed));
  }
  return <aside className="music-studio" aria-label="Music Generation Studio">
    <header><strong>Music Generation Studio</strong><button type="button" onClick={close} aria-label="Close Music Generation Studio">×</button></header>
    <form onSubmit={event => { event.preventDefault(); void generate(); }}>
      <div className="music-fields">
        <label>Track <select value={target.laneId} onChange={event => setTarget({ ...target, laneId: event.target.value })}>
          <option value="">New track</option>{project.lanes.map(lane => <option key={lane.id} value={lane.id}>{lane.name}</option>)}
        </select></label>
        {vocal ? <label>Duration <select value={songSeconds} onChange={event => setSongSeconds(Number(event.target.value))}>
          <option value={60}>60 seconds</option><option value={75}>75 seconds</option><option value={90}>90 seconds</option>
        </select></label> : <div className="music-length"><span>Bars {firstBar}–{lastBar}</span><div className="music-buttons">
          <button type="button" onClick={() => selectLength(4)}>4 bars</button>
          <button type="button" onClick={() => selectLength(8)}>8 bars</button>
        </div></div>}
        <label>Part <select value={template} onChange={event => setTemplate(event.target.value as Template)}>
          <option value="percussion">Percussion</option><option value="lead">Acid / Lead</option>
          <option value="atmosphere">Atmosphere</option><option value="section">Full Section</option>
          <option value="vocal">Vocal song</option>
        </select></label>
        <label>Key <input value={key} maxLength={16} placeholder="F# minor" onChange={event => setKey(event.target.value)}/></label>
      </div>
      <label className="music-brief">{vocal ? "Style" : "Musical brief"} <textarea required maxLength={350} rows={4} value={prompt}
        placeholder="Describe the groove, texture, and what to leave room for."
        onChange={event => setPrompt(event.target.value)}/></label>
      {vocal && <>
        <label className="music-brief">Lyrics <textarea required maxLength={2500} rows={8} value={lyrics}
          placeholder={"[Verse]\nWrite the words to sing.\n\n[Chorus]\nRepeat your hook."}
          onChange={event => setLyrics(event.target.value)}/></label>
        <div className="music-fields"><label>Vocal language <select value={language} onChange={event => setLanguage(event.target.value)}>
          {languageOptions.map(option => <option key={option.code} value={option.code}>{option.label}</option>)}
        </select></label></div>
      </>}
      <details><summary>Generation settings</summary>
        <div className="music-fields">
          <label>Seed <input type="number" min={0} max={2147483647} placeholder="Random" value={seed} onChange={event => setSeed(event.target.value)}/></label>
          <label className="music-check"><input type="checkbox" checked={alternatives} onChange={event => setAlternatives(event.target.checked)}/> Two takes</label>
        </div>
      </details>
      <button type="submit" disabled={busy || !prompt.trim() || (vocal && !lyrics.trim())}>{vocal ? "Generate vocal song" : "Generate instrumental"}</button>
    </form>
    {message && <p className="music-message" role="status">{message}</p>}
    <div className="music-takes-header"><strong>Takes</strong><button type="button" onClick={() => { void stopPreview(); }}>Stop audition</button>
      <label className="music-check"><input type="checkbox" checked={onlyFavorites} onChange={event => setOnlyFavorites(event.target.checked)}/> Favorites</label>
    </div>
    <div className="music-takes">
      {jobs.length === 0 && <p>Generated takes appear here.</p>}
      {jobs.map(job => {
        if ("stem" in job) return onlyFavorites ? null : <StemCard key={job.id} job={job} busy={busy} hasJobs={hasJobs}
          audition={role => void act(() => auditionStream(`/api/music/stem-audio?jobId=${job.id}&role=${role}`, 0.75))}
          place={(roles, muteOriginal) => void act(async () => {
            const result = await api("music/stems/place", { ...expect, jobId: job.id, roles, muteOriginal });
            await placed(result.placementId, result.warning);
          })}
          cancel={() => void act(async () => { await api("music/cancel", { projectId, jobId: job.id }); })}/>;
        if ("repaint" in job) {
          if (onlyFavorites) return null;
          const edit = job.repaint;
          const current = project.placements.find(clip => clip.id === edit.placementId);
          const canApply = current?.contentId === edit.contentId;
          const currentHash = project.media.find(media => media.id === current?.contentId)?.sha256;
          const hasAppliedTake = edit.variants.some(variant => variant.sha256 === currentHash);
          const preview = `/api/music/repaint-audio?jobId=${job.id}`;
          return <section className="music-job" aria-label={`Section replacement for ${edit.label}`} key={job.id}>
            <div className="music-job-title"><strong>Section replacement · {edit.label}</strong><span>{job.status}</span></div>
            <p>Bars {barAt(project.meter, edit.start).number}–{barAt(project.meter, edit.end - 1).number} · {edit.prompt}</p>
            {job.message && <p>{job.message}</p>}
            {!terminal.has(job.status) && <div className="music-buttons"><progress max={100} value={job.progress}/>
              <button type="button" disabled={busy} onClick={() => void act(async () => { await api("music/cancel", { projectId, jobId: job.id }); })}>Cancel</button>
            </div>}
            {edit.variants.length > 0 && <>
              <div className="music-buttons">
                <button type="button" disabled={busy || hasJobs} onClick={() => void act(() => auditionStream(preview, 0.8))}>Audition original</button>
              </div>
              {edit.variants.map((variant, index) => <div className="music-stem-row" key={variant.id}>
                <button type="button" disabled={busy || hasJobs} onClick={() => void act(() =>
                  auditionStream(`${preview}&variantId=${variant.id}`, 0.8))}>Audition replacement {index + 1}</button>
                <button type="button" disabled={busy || hasJobs || !canApply} onClick={() => void act(async () => {
                  const result = await api("music/repaint/commit", { ...expect, jobId: job.id, variantId: variant.id });
                  await placed(result.placementId, result.warning);
                })}>Apply take {index + 1}</button>
              </div>)}
              {!canApply && <p>{hasAppliedTake ? "Undo the current replacement to try another take."
                : "The clip’s source changed. Generate a replacement for the current source."}</p>}
            </>}
          </section>;
        }
        const song = job.recipe.template === "vocal";
        const visible = job.takes.filter(take => !onlyFavorites || take.favorite);
        if (onlyFavorites && !visible.length) return null;
        return <section className="music-job" key={job.id}>
          <div className="music-job-title"><strong>{job.recipe.prompt}</strong><span>{job.status}</span></div>
          <p>Requested {job.recipe.bpm} BPM{job.recipe.key ? ` · ${job.recipe.key}` : ""}</p>
          {job.message && <p>{job.message}</p>}
          {!terminal.has(job.status) && <div className="music-buttons"><progress max={100} value={job.progress}/>
            <button type="button" disabled={busy} onClick={() => void act(async () => { await api("music/cancel", { projectId, jobId: job.id }); })}>Cancel</button>
          </div>}
          {terminal.has(job.status) && <div className="music-buttons">
            <button type="button" onClick={() => {
              if (job.takes[0]) reuse(job, job.takes[0].seed); else reuse(job);
            }}>Reuse prompt</button>
            <button type="button" disabled={busy} onClick={() => void act(async () => {
              const { start, end, laneId, prompt, template, key, lyrics, language, songSeconds } = job.recipe;
              await api("music/generate", { ...expect, start, end, laneId, prompt, template, key, seed: "random", alternatives: 1,
                ...(song ? { lyrics, language, songSeconds } : {}) });
            })}>Reroll</button>
            <details><summary>Model prompt</summary><p>{job.recipe.caption}</p>
              {song && <p className="music-lyrics">{job.recipe.lyrics}</p>}</details>
          </div>}
          {visible.map((item, index) => <div className="music-take" key={item.id} draggable
            onDragStart={event => { event.dataTransfer.setData(takeDragType, JSON.stringify({ id: item.id, mode: item.fit?.frames ? "fitted" : "raw", extend: song })); event.dataTransfer.effectAllowed = "copy"; }}>
            <div className="music-buttons">
              <button type="button" aria-pressed={selected === item.id} onClick={() => choose(item)}>Take {index + 1}</button>
              <span>{item.analysis.tempo?.bpm ?? "Unknown"} BPM · {item.analysis.tonality ? `${item.analysis.tonality.key} ${item.analysis.tonality.scale}` : "Key unknown"}</span>
              <button type="button" aria-label={item.favorite ? "Remove favorite" : "Favorite take"} aria-pressed={Boolean(item.favorite)} disabled={busy}
                onClick={() => void act(async () => { await api("music/favorite", { projectId, takeId: item.id, favorite: !item.favorite }); })}>{item.favorite ? "★" : "☆"}</button>
            </div>
            <svg className="music-wave" aria-label="Take waveform" role="img" viewBox={`0 0 ${item.analysis.peaks.length} 32`} preserveAspectRatio="none"
              onClick={song ? undefined : event => {
                if (selected !== item.id) choose(item);
                const box = event.currentTarget.getBoundingClientRect();
                setDownbeat(Math.round((event.clientX - box.left) / box.width * item.analysis.seconds * 1000) / 1000);
              }}>
              {item.analysis.peaks.map(([min, max], i) => <line key={i} x1={i} x2={i} y1={16 - max * 15} y2={16 - min * 15} />)}
              {!song && (selected === item.id || item.fit?.downbeat !== undefined) && <line className="music-marker"
                x1={(selected === item.id ? downbeat : item.fit!.downbeat!) / item.analysis.seconds * item.analysis.peaks.length}
                x2={(selected === item.id ? downbeat : item.fit!.downbeat!) / item.analysis.seconds * item.analysis.peaks.length} y1={0} y2={32}/>}
            </svg>
            <div className="music-buttons">
              <button type="button" disabled={busy || hasJobs} onClick={() => void act(() => song ? auditionStream(audioPath(item, "raw"), Math.min(1, 0.13 / Math.max(0.001, item.analysis.rms))) : auditionTake(item, false))}>Audition</button>
              {item.fit?.frames ? <button type="button" disabled={busy || hasJobs} onClick={() => void act(() => auditionTake(item, false, true))}>Raw</button> : null}
              {!song && <button type="button" disabled={busy || hasJobs} onClick={() => void act(() => auditionTake(item, true))}>In context</button>}
              {item.fit?.frames ? <button type="button" disabled={busy} onClick={() => void place(item, "fitted")}>Place fitted</button> : null}
              <button type="button" disabled={busy} onClick={() => void place(item, "raw", song)}>{song ? "Place song (extend if needed)" : "Place as is"}</button>
            </div>
            <details className="music-split"><summary>Split stems…</summary><div className="music-buttons">
              {(["two", "four"] as const).map(split => <button type="button" key={split} disabled={busy} onClick={() => void act(async () => {
                await api("music/split", { ...expect, takeId: item.id, mode: item.fit?.frames ? "fitted" : "raw", split });
              })}>{split === "two" ? "Vocals + Backing" : "Four stems"}</button>)}
            </div></details>
            {item.fit?.reason && <p>{item.fit.reason}</p>}
          </div>)}
        </section>;
      })}
    </div>
    {take && takeJob && takeJob.recipe.template !== "vocal" && <form className="music-fit" onSubmit={event => {
      event.preventDefault();
      void act(async () => { await api("music/fit", { projectId, takeId: take.id, bpm, downbeat }); });
    }}>
      <label>Source BPM <input type="number" min={30} max={300} step={0.1} value={bpm} onChange={event => setBpm(Number(event.target.value))}/></label>
      <label>Downbeat (s) <input type="number" min={0} max={take.analysis.seconds} step={0.001} value={downbeat} onChange={event => setDownbeat(Number(event.target.value))}/></label>
      <button disabled={busy || !terminal.has(takeJob.status)}>Fit to original range</button>
    </form>}
  </aside>;
}
