import { errorData } from "./application.ts";
import { fail, id } from "./schema.ts";

export type Job = {
  id: string; status: "queued" | "running" | "completed" | "cancelled" | "failed";
  progress: number; cancellationRequested: boolean; result?: unknown; error?: { code: string; message: string };
};
export class Jobs {
  #jobs = new Map<string, { job: Job; controller: AbortController; done: Promise<void> }>();
  start(key: string, work: (context: { signal: AbortSignal; progress: (fraction: number) => void }) => Promise<unknown>): Job {
    id.parse(key);
    if (this.#jobs.has(key)) fail("CONFLICT", "job identity already exists");
    if (this.#jobs.size >= 256) fail("LIMIT", "job history is full");
    const job: Job = { id: key, status: "queued", progress: 0, cancellationRequested: false };
    const controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      if (controller.signal.aborted) { job.status = "cancelled"; return; }
      job.status = "running";
      try {
        const result = await work({ signal: controller.signal, progress: fraction => {
          if (!Number.isFinite(fraction) || fraction < job.progress || fraction < 0 || fraction > 1) fail("INVALID", "job progress must increase within0..1");
          job.progress = fraction;
        } });
        // Cooperative cancellation: successful return means the operation reached
        // its commit point. A late cancel cannot relabel a committed write.
        job.result = structuredClone(result); job.status = "completed"; job.progress = 1;
      } catch (error) {
        job.error = errorData(error);
        job.status = job.error.code === "CANCELLED" ? "cancelled" : "failed";
      }
    });
    this.#jobs.set(key, { job, controller, done });
    return structuredClone(job);
  }
  read(key: string): Job { return structuredClone(this.#get(key).job); }
  async wait(key: string): Promise<Job> { await this.#get(key).done; return this.read(key); }
  cancel(key: string): Job {
    const entry = this.#get(key);
    if (["queued", "running"].includes(entry.job.status)) { entry.job.cancellationRequested = true; entry.controller.abort(); }
    return this.read(key);
  }
  #get(key: string) { return this.#jobs.get(key) ?? fail("MISSING", "job not found"); }
}
