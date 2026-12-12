import { Application, createProject } from "../src/index.ts";
import { saveProject } from "../src/node.ts";

const app = new Application(createProject("song"));
await saveProject(app, process.argv[2], { expectedDiskRevision: 0, progress: n => {
  if (n === 0.75) {
    process.stdout.write("prepared\n");
    // Deliberately park after temp-file fsync but before atomic replacement.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
} });
