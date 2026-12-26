import { test as base, type BrowserContext, type Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { addStarterClips } from "../tests/starter-clips";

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
  request: async ({ playwright, baseURL }, use) => {
    const request = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { origin: new URL(baseURL!).origin },
    });
    // These tests were written when every new project started with three text clips on V1 to
    // V3. A project made through this API still gets them, before anything else reads it.
    const post = request.post.bind(request);
    request.post = async (url, options) => {
      const response = await post(url, options);
      if (url === "/api/cutroom/projects" && response.ok())
        await addStarterClips(ProjectSchema.parse(await response.json()));
      return response;
    };
    try {
      await use(request);
    } finally {
      await request.dispose();
    }
  },
});
export { expect } from "@playwright/test";

/** Start in selection mode for caption and selection toolbar commands. */
export async function selectScriptWords({ page }: { page: Page }) {
  await page.addInitScript(() => {
    if (
      window === window.top &&
      localStorage.getItem("cutroom.scriptQuickEdit") === null
    )
      localStorage.setItem("cutroom.scriptQuickEdit", "false");
  });
}

export async function openAgentEdits(page: Page) {
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Agent edits", exact: true }).click();
}
