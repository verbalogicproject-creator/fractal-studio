// The merge-arrival rule follows the pinned Studio pure graph planner
// (packages/synth/src/engine/graph.ts). Fractal routes use its existing acyclic
// mixer model and always feed a master. Musical delay is not processor latency.
import type { Project } from "../project/src/model.ts";

type Mixer = Project["mixers"][number];
type Send = { output: number; gain: number; pre: boolean; delay: number };
export type MixerRoute = { output: number; dry: boolean; outputDelay: number; inputDelay: number; sends: Send[] };

export function planMixer(project: Project, latencyOf: (id: string) => number) {
  const pending = [...project.mixers], ordered: Mixer[] = [];
  const outputs = (m: Mixer) => [...(m.outputId ? [m.outputId] : []), ...m.sends.map(s => s.targetId)];
  while (pending.length) {
    const index = pending.findIndex(m => !pending.some(other => outputs(other).includes(m.id)));
    if (index < 0) throw new Error("Mixer cycle");
    ordered.push(...pending.splice(index, 1));
  }
  const indices = new Map(ordered.map((m, i) => [m.id, i]));
  const solos = ordered.filter(m => m.solo).map(m => m.id);
  const feed = new Set(solos), hear = new Set(solos);
  for (const mixer of [...ordered].reverse()) {
    if (outputs(mixer).some(id => feed.has(id))) feed.add(mixer.id);
  }
  for (const mixer of ordered) {
    if (hear.has(mixer.id)) for (const id of outputs(mixer)) hear.add(id);
  }
  const contributes = (m: Mixer, target: string) => !m.mute && (
    !solos.length || feed.has(m.id) && feed.has(target) || hear.has(m.id) && hear.has(target)
  );
  const sourceEnabled = (m: Mixer) => !solos.length || feed.has(m.id);
  const arrivals = ordered.map(() => 0), departures = ordered.map(() => 0);
  const routes: MixerRoute[] = ordered.map(m => ({
    output: m.outputId ? indices.get(m.outputId)! : -1,
    dry: !m.outputId || contributes(m, m.outputId),
    outputDelay: 0, inputDelay: 0,
    sends: m.sends.filter(s => s.gain > 0 && contributes(m, s.targetId)).map(s => ({
      output: indices.get(s.targetId)!, gain: s.gain, pre: s.position === "pre", delay: 0,
    })),
  }));
  for (const [i, route] of routes.entries()) {
    const departure = arrivals[i] + ordered[i].inserts.reduce((sum, module) => sum + latencyOf(module.moduleId), 0);
    departures[i] = departure;
    if (route.dry && route.output >= 0) arrivals[route.output] = Math.max(arrivals[route.output], departure);
    for (const send of route.sends) arrivals[send.output] = Math.max(arrivals[send.output], departure);
  }
  let delayFrames = 0;
  const master = ordered.at(-1)!;
  const localSources = new Set(project.sources.map(s => s.mixerId));
  for (const clip of project.placements) if (clip.kind === "audio") {
    localSources.add("audio" in clip ? clip.audio.mixerId : master.id);
  }
  for (const [i, route] of routes.entries()) {
    if (sourceEnabled(ordered[i]) && localSources.has(ordered[i].id)) route.inputDelay = arrivals[i];
    if (route.dry && route.output >= 0) route.outputDelay = arrivals[route.output] - departures[i];
    delayFrames += route.inputDelay + route.outputDelay;
    for (const send of route.sends) {
      send.delay = arrivals[send.output] - departures[i];
      delayFrames += send.delay;
    }
  }
  if (delayFrames > 48000 * 8) throw new Error("Mixer compensation buffer bound exceeded");
  return { ordered, indices, routes, arrivals, sourceEnabled, latency: departures.at(-1) ?? 0 };
}
