import { test as base, type BrowserContext, type Page } from "@playwright/test";
import { z } from "zod";
import { ExportJobSchema } from "../src/shared/export";
import { ProjectSchema } from "../src/shared/project";
import { addStarterClips } from "../tests/starter-clips";

/** FFmpeg's generated SD bars use a 601 matrix. Keep sRGB primaries for exact pixel checks. */
export const sdColourFilter =
  "setparams=colorspace=smpte170m:color_primaries=bt709:color_trc=bt709:range=tv";
export const sdColourTags = ["-vf", sdColourFilter];

/** Seeds the left column's layout for a context made outside the fixture, unless one was chosen. */
export const seedLeftLayout = (
  context: BrowserContext,
  layout: "focus" | "split",
) =>
  context.addInitScript((layout) => {
    // Previews run in sandboxed frames, which have no storage.
    if (window !== window.top) return;
    if (localStorage.getItem("cutroom.leftLayout") === null)
      localStorage.setItem("cutroom.leftLayout", layout);
  }, layout);

/** API test setup is a native client; browser Origin headers remain browser-owned. */
export const test = base.extend<{ leftLayout: "focus" | "split" | null }>({
  // Specs written before the full-height left panel find Media above Agent, as they did then.
  // A spec of the default left column sets this to null.
  leftLayout: ["split", { option: true }],
  // CI installs no agent, and an unavailable agent turns the composer off. Specs that need
  // another answer route it on the page, which wins over this context route.
  context: async ({ context, leftLayout }, use) => {
    if (leftLayout) await seedLeftLayout(context, leftLayout);
    await context.route("**/api/cutroom/agents/capabilities?**", (route) =>
      route.fulfill({
        json: {
          provider: new URL(route.request().url()).searchParams.get("provider"),
          available: true,
          skills: [],
          models: [],
          mcpServers: [],
        },
      }),
    );
    await use(context);
  },
  request: async ({ playwright, baseURL }, use, testInfo) => {
    const projects = new Set<string>();
    const request = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { origin: new URL(baseURL!).origin },
    });
    // These tests were written when every new project started with three text clips on V1 to
    // V3. A project made through this API still gets them, before anything else reads it.
    const post = request.post.bind(request);
    request.post = async (url, options) => {
      const response = await post(url, options);
      if (url === "/api/cutroom/projects" && response.ok()) {
        const project = ProjectSchema.parse(await response.json());
        projects.add(project.id);
        await addStarterClips(project);
      }
      return response;
    };
    try {
      await use(request);
      // A long render left by a failed test takes over the next editor's Export button.
      if (projects.size && testInfo.status !== "passed") {
        const response = await request.get("/api/export-jobs");
        const { jobs } = z
          .object({ jobs: z.array(ExportJobSchema) })
          .parse(await response.json());
        await Promise.all(
          jobs
            .filter((job) => projects.has(job.projectId))
            .map((job) =>
              request.post(
                `/api/render/${encodeURIComponent(job.jobId)}/cancel`,
                {
                  failOnStatusCode: true,
                },
              ),
            ),
        );
      }
    } finally {
      await request.dispose();
    }
  },
});
export { expect } from "@playwright/test";

export async function openAgentEdits(page: Page) {
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Agent edits", exact: true }).click();
}
