import { Hono } from "hono";
import { AGENT_HEADER } from "../../shared/review";
import { WebMediaDownloadSchema } from "../../shared/webMedia";
import { projectMutationGuard } from "./authorization";
import type { ReviewService } from "./review";
import { historyWho, parseInput } from "./routes";
import type { ProjectStore } from "./store";
import { createWebMedia } from "./webMedia";

export function createWebMediaRoutes(
  store: ProjectStore,
  reviews: ReviewService,
) {
  const api = new Hono();
  const web = createWebMedia(store, reviews);
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  api.get("/projects/:id/media/web", async (c) =>
    c.json(await web.status(await store.get(c.req.param("id")))),
  );
  api.post("/projects/:id/media/web", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { urls } = parseInput(WebMediaDownloadSchema, await c.req.json());
    return c.json(
      await web.start(project, new Set(urls), {
        token: c.req.header(AGENT_HEADER),
        who: historyWho(reviews, c, project),
      }),
      202,
    );
  });
  api.delete("/projects/:id/media/web", async (c) =>
    c.json(await web.cancel(await store.get(c.req.param("id")))),
  );
  return { api, running: web.running, dispose: () => web.dispose() };
}
