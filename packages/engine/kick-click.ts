import { createHash } from "node:crypto";
import type { Project } from "../project/src/model.ts";
import type { Command } from "../project/src/commands.ts";
import { initialState, physical, type ModuleDefinition } from "../../../module-sdk/src/index.ts";
import type { ResidentSample } from "./resident-wav.ts";

export type KickClick = Extract<Command, { type: "kick.click" }>["args"]["settings"];

export const defaultKickClick = (sampleSha256: string): KickClick =>
  ({ sampleSha256, start: 0, end: 1, tune: 0, level: -12, highPass: 20, lowPass: 20000, attackMs: 0, fadeMs: 6 });

export async function prepareKickClicks(project: Project, definitions: ModuleDefinition[], load: (hash: string) => Promise<ResidentSample>) {
  const derived = new Map<string, ResidentSample>();
  const kickSources = project.sources.filter(s => s.instrument.moduleId === "studio.synth.kick" && (s.instrument.state as { kickClick?: KickClick }).kickClick);
  if (!kickSources.length) return { project, derived, maxClickFrames: 0 };
  const p = structuredClone(project);
  const sampleDefinition = definitions.find(d => d.id === "studio.synth.samplesynth"), eqDefinition = definitions.find(d => d.id === "studio.synth.proeq");
  if (!sampleDefinition || !eqDefinition) throw new Error("The Kick click requires the Sample Synth and Pro EQ build");
  let maxClickFrames = 0, residentValues = 0;
  for (const source of kickSources) {
    const click = (source.instrument.state as { kickClick: KickClick }).kickClick;
    const sample = await load(click.sampleSha256);
    const start = Math.floor(sample.frames * click.start), end = Math.ceil(sample.frames * click.end);
    const frames = end - start;
    if (frames < 2 || frames > sample.rate * 3) throw new Error("Trim the Kick click to between 2 samples and 3 seconds");
    const sha256 = createHash("sha256").update(JSON.stringify(click)).digest("hex");
    const length = frames / sample.rate / Math.pow(2, click.tune / 12);
    maxClickFrames = Math.max(maxClickFrames, Math.ceil(length * 48000));
    if (!derived.has(sha256)) {
      residentValues += frames * sample.channels.length;
      if (residentValues > 6 * 1024 * 1024) throw new Error("Kick click buffers exceed the resident graph bound");
      const attack = Math.max(1, click.attackMs * sample.rate / 1000);
      const fade = Math.max(1, click.fadeMs * sample.rate / 1000);
      const channels = sample.channels.map(channel => Float32Array.from(channel.subarray(start, end), (value, index) => value * Math.min(1, index / attack, (frames - index - 1) / fade)));
      derived.set(sha256, { sha256, rate: sample.rate, frames, channels });
    }
    const key = createHash("sha256").update(source.instrument.id).digest("hex").slice(0, 20);
    const sourceId = `click-source-${key}`, mixerId = `click-mix-${key}`;
    const baked = (definition: ModuleDefinition, id: string, parameters: Record<string, number>, extra: Record<string, string> = {}) => {
      const state = initialState(definition);
      for (const [parameter, value] of Object.entries(parameters)) {
        const spec = definition.parameters.find(item => item.id === parameter);
        if (!spec) throw new Error(`Kick click module lacks ${parameter}`);
        state.params[parameter] = physical(spec, value);
      }
      return { id, kind: "builtin" as const, moduleId: definition.id, version: definition.release, stateVersion: definition.stateVersion, state: { ...state, ...extra }, availability: "available" as const };
    };
    const sampleNode = baked(sampleDefinition, `click-dsp-${key}`, { one_shot: 1, velocity: 0, attack: .0005, tune: click.tune, level: click.level }, { sampleSha256: sha256 });
    const filters = baked(eqDefinition, `click-eq-${key}`, { b1_on: 1, b1_type: 4, b1_freq: click.highPass, b2_on: 1, b2_type: 3, b2_freq: click.lowPass });
    p.mixers.push({ id: mixerId, name: "Kick click", kind: "channel", outputId: source.mixerId, gain: 1, pan: 0, mute: false, solo: false, inserts: [filters], sends: [] });
    p.sources.push({ id: sourceId, name: "Kick click", mixerId, instrument: sampleNode });
    for (const pattern of p.patterns) {
      const notes = pattern.notes.filter(n => n.sourceId === source.id);
      pattern.notes.push(...notes.map(note => ({ ...note, id: `click-note-${createHash("sha256").update(note.id).digest("hex").slice(0, 24)}`, sourceId, pitch: 60 })));
    }
  }
  return { project: p, derived, maxClickFrames };
}
