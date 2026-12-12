import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Application, createProject, Context, ProjectService, type Command } from "../src/index.ts";
import { saveProject, loadProject } from "../src/node.ts";

const app = new Application(createProject("example"));
const instance = { id: "bass-voice", kind: "builtin" as const, moduleId: "psybass", version: "0.1.0", stateVersion: 1, state: {}, availability: "missing" as const };
const commands: Command[] = [
  { type: "source.add", args: { id: "bass", name: "Psy Bass", mixerId: "master", instrument: instance } },
  { type: "pattern.add", args: { id: "phrase", name: "Phrase", length: 3840, notes: [{ id: "note", sourceId: "bass", start: 0, duration: 120, pitch: 43, velocity: 0.8 }] } },
  { type: "lane.add", args: { id: "lane", name: "Bass" } },
  { type: "placement.add", args: { id: "clip", laneId: "lane", kind: "pattern", contentId: "phrase", start: 0, duration: 3840, offset: 0 } },
];
const request = { projectId: "example", expectedRevision: 0, key: "phrase", label: "Create phrase", operation: "edit", commands };
const preview = await app.execute(request, true);
const receipt = await app.execute(request);
const folder = await mkdtemp(join(tmpdir(), "fractal-phase2-example-")), path = join(folder, "example.fractal");
await saveProject(app, path, { expectedDiskRevision: null });
const reopened = await loadProject(path);
await reopened.execute({ projectId: "example", expectedRevision: 1, key: "undo", label: "Undo phrase", operation: "undo", commands: [] });
const service = new ProjectService(reopened, new Context(reopened, "example-session"));
console.log(JSON.stringify({ path, preview, receipt, reopenedThenUndone: service.query({ type: "project.read", args: {} }) }, null, 2));
