import { Application, createProject, type Command, type Envelope, type Module } from "../src/index.ts";
export const instrument = (id = "synth"): Module => ({ id, kind: "builtin", moduleId: "psybass", version: "0.1.0", stateVersion: 1, state: { cutoff: 0.2 }, availability: "missing" });
export const setup: Command[] = [
  { type: "mixer.add", args: { id: "mix", name: "Bass", kind: "channel", outputId: "master", gain: 1, pan: 0, mute: false, solo: false, inserts: [instrument("fx1"), instrument("fx2")], sends: [] } },
  { type: "source.add", args: { id: "bass", name: "Psy Bass", mixerId: "mix", instrument: instrument() } },
  { type: "pattern.add", args: { id: "pattern", name: "Notes", length: 3840, notes: [{ id: "low", sourceId: "bass", start: 0, duration: 120, pitch: 0, velocity: 0.75 }, { id: "black", sourceId: "bass", start: 240, duration: 120, pitch: 61, velocity: 0.6 }, { id: "high", sourceId: "bass", start: 480, duration: 120, pitch: 127, velocity: 0.5 }] } },
  { type: "lane.add", args: { id: "lane", name: "Any content" } },
  { type: "placement.add", args: { id: "clip1", laneId: "lane", kind: "pattern", contentId: "pattern", start: 0, duration: 3840, offset: 0 } },
  { type: "placement.add", args: { id: "clip2", laneId: "lane", kind: "pattern", contentId: "pattern", start: 3840, duration: 3840, offset: 0 } },
];
export function envelope(app: Application, key: string, commands: Command[] = [], operation: Envelope["operation"] = "edit"): Envelope {
  return { projectId: app.snapshot().id, expectedRevision: app.snapshot().revision, key, label: key, operation, commands };
}
export async function fixture() { const app = new Application(createProject("song")); await app.execute(envelope(app, "setup", setup)); return app; }

