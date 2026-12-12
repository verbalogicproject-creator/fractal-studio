import { Application, createProject } from "../project/src/index.ts";
import { Catalogue, createModuleAuthority, initialState, type ModuleDefinition } from "../../../module-sdk/src/index.ts";

// Ordinary application commands build the starter; there is no privileged fixture
// state or second musical store. The same archive is editable by GUI and MCP.
export async function createStarter(definitions: ModuleDefinition[], projectId = "composition", name = "Fractal — first composition", seedNotes = true) {
  const catalogue = new Catalogue(); definitions.forEach(d => catalogue.register(d));
  const app = new Application(createProject(projectId), createModuleAuthority(catalogue));
  const module = (id: string, moduleId: string) => { const d = definitions.find(d => d.id === moduleId)!; return { id, kind: "builtin", moduleId, version: d.release, stateVersion: d.stateVersion, state: initialState(d), availability: "available" }; };
  const patternLength = 3840, end = patternLength * 8;
  const mix = (id: string, name: string) => ({ id, name, kind: "channel", outputId: "master", gain: .7, pan: 0, mute: false, solo: false, inserts: [], sends: [] });
  await app.execute({ projectId, expectedRevision: 0, key: "starter", label: "Kick and bass starter", operation: "edit", commands: [
    { type: "project.rename", args: { name } },
    { type: "mixer.add", args: mix("kickMix", "Kick") }, { type: "mixer.add", args: mix("bassMix", "Psy Bass") },
    { type: "source.add", args: { id: "kick", name: "Kick", mixerId: "kickMix", instrument: module("kickDSP", "studio.synth.kick") } },
    { type: "source.add", args: { id: "bass", name: "Psy Bass", mixerId: "bassMix", instrument: module("bassDSP", "studio.synth.psybass") } },
    { type: "insert.add", args: { mixerId: "bassMix", index: 0, instance: module("bassEQ", "studio.synth.proeq") } },
    { type: "instance.parameters", args: { instanceId: "kickDSP", values: [{ parameterId: "level", value: -12 }] } },
    { type: "instance.parameters", args: { instanceId: "bassDSP", values: [{ parameterId: "level", value: -18 }, { parameterId: "sync", value: 1 }] } },
    { type: "pattern.add", args: { id: "phrase", name: "Kick + rolling bass", length: patternLength, notes: seedNotes ? [
      ...Array.from({ length: 4 }, (_, beat) => ({ id: `kick${beat}`, sourceId: "kick", start: beat * 960, duration: 120, pitch: 36, velocity: .8 })),
      ...Array.from({ length: 16 }, (_, step) => step % 4 ? { id: `bass${step}`, sourceId: "bass", start: step * 240, duration: 220, pitch: 31, velocity: .8 } : null).filter(Boolean),
    ] : [] } },
    { type: "lane.add", args: { id: "musicLane", name: "Kick and bass" } },
    { type: "timeline.set", args: { tempo: [{ tick: 0, bpm: 145 }], meter: [{ tick: 0, numerator: 4, denominator: 4 }], sections: [], loop: { enabled: false, start: 0, end }, end } },
    ...Array.from({ length: 8 }, (_, bar) => ({ type: "placement.add", args: { id: `bar${bar}`, laneId: "musicLane", kind: "pattern", contentId: "phrase", start: bar * patternLength, duration: patternLength, offset: 0 } })),
  ] });
  return { app, catalogue };
}
