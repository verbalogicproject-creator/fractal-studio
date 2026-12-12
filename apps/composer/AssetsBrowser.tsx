import React, { useEffect, useRef, useState } from "react";

export const assetDragType = "application/x-fractal-asset";
export type Asset = { id: string; name: string; folder: boolean };
type Group = "library" | "project" | "generated";
type Page = { items: Asset[]; more: boolean; partial: boolean; message: string };
type RowActions = (item: Asset) => Pick<React.HTMLAttributes<HTMLElement>, "onContextMenu" | "onKeyDown">;

type AssetRowsProps = {
  group: Group;
  folder?: string;
  query: string;
  active: string;
  revision: number;
  preview: (item: Asset) => void;
  actions: RowActions;
};

function AssetRows({ folder = "", ...props }: AssetRowsProps) {
  const { group, query, revision, active, preview, actions } = props;
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const params = new URLSearchParams({ group, folder, query, offset: String(offset) });
        const response = await fetch(`/api/assets/list?${params}`, { signal: controller.signal });
        const json = await response.json();
        if (!response.ok) throw new Error(json.message);
        if (controller.signal.aborted) return;
        setError("");
        setPage(json);
        if (json.partial) timer = setTimeout(() => void load(), 600);
      } catch (error) {
        if (!controller.signal.aborted) { setPage(undefined); setError((error as Error).message); }
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [group, folder, query, offset, revision]);

  return <div className="asset-rows">
    {error && <p role="status">{error}</p>}
    {!error && !page && <p role="status">Loading assets…</p>}
    {page?.items.map(item => item.folder
      ? <div key={item.id}>
        <button type="button" className="asset-row asset-folder" aria-expanded={open.has(item.id)} title={item.name}
          onClick={() => setOpen(old => {
            const next = new Set(old);
            if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
            return next;
          })}><span aria-hidden="true">{open.has(item.id) ? "▾" : "▸"}</span><span>{item.name}</span></button>
        {open.has(item.id) && <AssetRows {...props} folder={item.id}/>}
      </div>
      : <button type="button" key={item.id} className={`asset-row asset-sample ${active === item.id ? "asset-active" : ""}`}
        title={item.name} aria-pressed={active === item.id} onClick={() => preview(item)} draggable
        onDragStart={event => {
          event.dataTransfer.setData(assetDragType, item.id);
          event.dataTransfer.effectAllowed = "copy";
        }} {...actions(item)}><span aria-hidden="true">♪</span><span>{item.name}</span></button>)}
    {page?.partial && <p role="status">Indexing folders…</p>}
    {page?.message && <p role="status">{page.message}</p>}
    {page && !page.partial && !page.items.length && <p>No audio files found.</p>}
    {page && !page.partial && (page.more || offset > 0) && <div className="asset-pages">
      <button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 100))}>Previous</button>
      <button type="button" disabled={!page.more} onClick={() => setOffset(offset + 100)}>Next</button>
    </div>}
  </div>;
}

export function AssetsBrowser({ actions, projectKey, revision, width, resize }: {
  actions: RowActions; projectKey: string; revision: number; width: number; resize: (width: number) => void;
}) {
  const [group, setGroup] = useState<Group>("library");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [active, setActive] = useState("");
  const [volume, setVolume] = useState(0.6);
  const [failure, setFailure] = useState("");
  const audio = useRef<HTMLAudioElement>(null);
  const drag = useRef<{ x: number; width: number } | undefined>(undefined);
  const serial = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 200);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const player = audio.current;
    return () => { player?.pause(); player?.removeAttribute("src"); player?.load(); };
  }, []);
  useEffect(() => { if (audio.current) audio.current.volume = volume; }, [volume]);
  function stop() {
    ++serial.current;
    audio.current?.pause();
    audio.current?.removeAttribute("src");
    audio.current?.load();
    setActive("");
  }
  async function reload() {
    setFailure("");
    try {
      const response = await fetch(`/api/assets/list?group=${group}&refresh=1`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      setRefresh(value => value + 1);
    } catch (error) { setFailure((error as Error).message); }
  }
  function preview(item: Asset) {
    stop();
    const player = audio.current;
    if (!player) return;
    const request = serial.current;
    setFailure("");
    setActive(item.id);
    player.src = `/api/assets/preview?id=${encodeURIComponent(item.id)}`;
    void player.play().catch(() => {
      if (serial.current === request) { setFailure(`Could not preview ${item.name}.`); setActive(""); }
    });
  }
  return <aside className="assets-browser" aria-label="Assets Browser">
    <header><strong>Assets</strong><button type="button" onClick={() => void reload()}>Refresh</button></header>
    <nav aria-label="Asset views">
      {([["library", "Library"], ["project", "Project Media"], ["generated", "Generated Takes"]] as const).map(([id, name]) =>
        <button type="button" key={id} aria-pressed={group === id} onClick={() => { stop(); setFailure(""); setGroup(id); }}>{name}</button>)}
    </nav>
    <input className="asset-search" type="search" aria-label="Search asset filenames" placeholder="Search filenames"
      maxLength={200} value={search} onChange={event => setSearch(event.target.value)}/>
    <div className="asset-list"><AssetRows key={`${group}:${query}:${refresh}:${group === "project" ? projectKey : ""}`}
      {...{ group, query, active, preview, actions }} revision={group === "project" ? revision : 0}/></div>
    {failure && <p className="asset-failure" role="status">{failure}</p>}
    <footer><button type="button" disabled={!active} onClick={stop}>Stop preview</button>
      <input type="range" aria-label="Preview volume" min="0" max="1" step=".05" value={volume}
        onChange={event => setVolume(event.target.valueAsNumber)}/></footer>
    <audio ref={audio} onEnded={stop}/>
    <div className="asset-divider" role="separator" aria-label="Resize Assets Browser" aria-orientation="vertical"
      aria-valuemin={190} aria-valuemax={420} aria-valuenow={width} tabIndex={0}
      onKeyDown={event => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault(); resize(width + (event.key === "ArrowLeft" ? -12 : 12));
        }
      }}
      onPointerDown={event => { drag.current = { x: event.clientX, width }; event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { const start = drag.current; if (start) resize(start.width + event.clientX - start.x); }}
      onLostPointerCapture={() => { drag.current = undefined; }}/>
  </aside>;
}
