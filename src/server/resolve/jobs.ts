import { randomUUID } from "node:crypto";
import { HttpError } from "../../shared/errors";
import type { ExportQueue } from "../exportQueue";
import type { ResolveExport, ResolveExportJob } from "../../shared/export";

type ResolveJob = {
  state: ResolveExportJob;
  composition: string;
  done: Promise<ResolveExport>;
  cancel: () => Promise<void>;
};

type ResolveJobControl = {
  jobId: string;
  signal: AbortSignal;
  /** Without `progress`, the step can't say how far along it is. */
  update: (stage: string, progress?: number) => void;
};

export function createResolveJobs(queue: ExportQueue) {
  const jobs = new Map<string, ResolveJob>();
  const running = new Map<string, ResolveJob>();
  const listeners = new Set<(job: ResolveExportJob) => void>();
  const announce = (job: ResolveExportJob) => {
    for (const listener of listeners) listener(job);
  };
  let closing = false;
  const prune = () => {
    for (const [id, { state }] of jobs) {
      if (state.finishedAt !== null && Date.now() - state.finishedAt > 300_000)
        jobs.delete(id);
    }
  };
  return {
    active: (projectId?: string) =>
      projectId === undefined
        ? running.values().next().value
        : running.get(projectId),
    running: () => [...running.values()].map(({ state }) => state),
    subscribe(listener: (job: ResolveExportJob) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get(jobId: string) {
      prune();
      return jobs.get(jobId);
    },
    latest(projectId: string) {
      prune();
      return [...jobs.values()].findLast(
        (job) => job.state.projectId === projectId,
      );
    },
    start(
      projectId: string,
      composition: string,
      name: string,
      exportPackage: (control: ResolveJobControl) => Promise<ResolveExport>,
    ) {
      if (closing) throw new HttpError(503, "The renderer is shutting down.");
      prune();
      const cancel = new AbortController();
      const turn = queue.reserve(projectId, composition);
      const state: ResolveExportJob = {
        jobId: randomUUID(),
        projectId,
        name,
        format: "resolve",
        status: "rendering",
        stage: turn.waiting ? "Queued" : "Preparing Resolve export",
        progress: 0,
        outputPath: null,
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      const done = (async () => {
        try {
          if (turn.waiting) {
            await turn.wait(cancel.signal);
            state.stage = "Preparing Resolve export";
          } else {
            // Acknowledge admission before probing, copying or rendering.
            await Bun.sleep(0);
          }
          cancel.signal.throwIfAborted();
          const result = await exportPackage({
            jobId: state.jobId,
            signal: cancel.signal,
            update(stage, progress = 0) {
              state.stage = stage;
              state.progress = Math.max(state.progress, progress);
            },
          });
          state.status = "complete";
          state.stage = "Ready for Resolve";
          state.progress = 100;
          state.outputPath = result.outputPath;
          state.result = result;
          return result;
        } catch (error) {
          if (error === cancel.signal.reason) {
            state.status = "cancelled";
            state.stage = "Cancelled";
          } else {
            state.status = "failed";
            state.error =
              error instanceof Error ? error.message : String(error);
          }
          throw error;
        } finally {
          state.finishedAt = Date.now();
          running.delete(projectId);
          turn.release();
          announce(state);
        }
      })();
      // MCP callers poll state. The dialog still awaits the same job's final package.
      void done.catch(() => {});
      const job: ResolveJob = {
        state,
        composition,
        done,
        async cancel() {
          cancel.abort();
          await done.catch(() => {});
        },
      };
      jobs.set(state.jobId, job);
      running.set(projectId, job);
      announce(state);
      return job;
    },
    async close() {
      closing = true;
      await Promise.all([...running.values()].map((job) => job.cancel()));
    },
  };
}
