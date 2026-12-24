import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";

/** A new project with nothing on its timeline: the `request` fixture adds starter clips. */
export async function createEmptyProject(
  page: Page,
  baseURL: string | undefined,
  data: { name: string; width?: number; height?: number },
) {
  const response = await page.request.post("/api/cutroom/projects", {
    headers: { origin: new URL(baseURL!).origin },
    data,
  });
  return ProjectSchema.parse(await response.json());
}
