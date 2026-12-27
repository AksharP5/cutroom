import { Hono } from "hono";
import { z } from "zod";
import type { ProjectStore } from "../projects/store";
import { canonicalProjectPath } from "../projects/path";
import type { createTimelineRoutes } from "../timeline/routes";
import { clipBackground, matteNeeds } from "../../shared/matte";
import { canRemoveBackground } from "../../shared/timeline/background";
import { createMatteService } from "./service";
import type { MatteService } from "./service";

const RequestSchema = z.object({
  src: z.string().min(1).max(4096),
  from: z.number().finite().nonnegative(),
  to: z.number().finite().nonnegative(),
  retry: z.boolean().optional(),
  composition: z.string().transform(canonicalProjectPath).optional(),
});

/** Matte jobs and the model download, under `/api/cutroom`. */
export function createMatteRoutes(
  projects: ProjectStore,
  timelineSnapshot: ReturnType<typeof createTimelineRoutes>["timelineSnapshot"],
  mattes: MatteService = createMatteService(),
) {
  const api = new Hono();
  /** With `composition`, also each video clip's background as agents read it, by clip id. */
  api.get("/projects/:id/mattes", async (c) => {
    const project = await projects.get(c.req.param("id"));
    const status = await mattes.status(project);
    const path = c.req.query("composition");
    if (!path) return c.json(status);
    const composition = canonicalProjectPath(path);
    const view = await timelineSnapshot(project, composition);
    return c.json({
      ...status,
      clips: Object.fromEntries(
        (view.timeline?.clips ?? [])
          .filter(canRemoveBackground)
          // Null keeps the background, as setClip.background: null does.
          .map((clip) => [
            clip.id,
            clipBackground(status, composition, clip, view.timeline!.fps),
          ]),
      ),
    });
  });
  /**
   * Queues what the composition's Remove clips lack: after an edit, a trim past the handles, a
   * new version, or before an export. Already-made frames cost nothing.
   */
  api.post("/projects/:id/mattes/sync", async (c) => {
    const project = await projects.get(c.req.param("id"));
    // `retry` names clips whose failed matte should run again, as Remove on a failed clip asks.
    const retry = new Set(
      (c.req.query("retry") ?? "").split(",").filter(Boolean),
    );
    return c.json(
      await syncMattes(
        project,
        c.req.query("composition") ?? "index.html",
        retry,
      ),
    );
  });
  const sync = async (
    project: Awaited<ReturnType<ProjectStore["get"]>>,
    path: string,
    retry: ReadonlySet<string> = new Set(),
  ) => {
    const composition = canonicalProjectPath(path);
    const view = await timelineSnapshot(project, composition);
    if (!view.timeline) return mattes.status(project);
    const needs = matteNeeds(view.timeline, composition);
    await mattes.release(project, composition, needs);
    for (const { clip, ...need } of needs)
      // A source that is offline or unreadable shows its original picture, and its status says why.
      await mattes
        .request(project, { ...need, composition, retry: retry.has(clip) })
        .catch(() => {});
    return mattes.status(project);
  };
  // Read and reconcile each edit in order. Otherwise an earlier Remove can
  // queue work after a later Keep has already released it.
  const syncing = new Map<string, Promise<unknown>>();
  const syncMattes = async (...args: Parameters<typeof sync>) => {
    const { id } = args[0];
    const pending = (syncing.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => sync(...args));
    syncing.set(id, pending);
    try {
      return await pending;
    } finally {
      if (syncing.get(id) === pending) syncing.delete(id);
    }
  };
  api.post("/projects/:id/mattes", async (c) => {
    const project = await projects.get(c.req.param("id"));
    const request = RequestSchema.parse(await c.req.json());
    return c.json(await mattes.request(project, request));
  });
  api.delete("/projects/:id/mattes/:job", async (c) => {
    const project = await projects.get(c.req.param("id"));
    mattes.stop(project.id, c.req.param("job"));
    return c.json(await mattes.status(project));
  });
  // The weights are fetched only when someone presses Download.
  api.post("/mattes/model", (c) => {
    void mattes.downloadModel();
    return c.json({ ok: true }, 202);
  });
  api.delete("/mattes/model", (c) => {
    mattes.cancelDownload();
    return c.json({ ok: true });
  });
  return Object.assign(api, { mattes, syncMattes });
}
