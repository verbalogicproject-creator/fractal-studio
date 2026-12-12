import { Application } from "./application.ts";
import { Context, targetActions } from "./context.ts";
import { parseAction, parseQuery } from "./commands.ts";
import { fail } from "./schema.ts";
import { Jobs } from "./jobs.ts";

// GUI/SDK and adapters receive this same service, never a new state store.
export class ProjectService {
  readonly app: Application;
  readonly context: Context;
  readonly jobs = new Jobs();
  constructor(app: Application, context: Context) {
    if (!context.owns(app)) fail("INVALID", "context and application must share the same project authority");
    this.app = app; this.context = context;
  }
  query(value: unknown): unknown {
    const q = parseQuery(value);
    switch (q.type) {
      case "project.read": return this.app.snapshot();
      case "capabilities": return this.app.capabilities();
      case "context.read": return this.context.read();
      case "target.actions": return targetActions(this.app, q.args.target, q.args.expectedRevision);
      case "control.describe": return this.context.describe(q.args.controlId);
      case "job.read": return this.jobs.read(q.args.jobId);
    }
  }
  act(value: unknown): unknown {
    const a = parseAction(value);
    switch (a.type) {
      case "workspace.set": {
        const { expectedRevision, ...workspace } = a.args;
        this.context.workspace(workspace, expectedRevision); return this.context.read();
      }
      case "job.cancel": return this.jobs.cancel(a.args.jobId);
    }
  }
}
