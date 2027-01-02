import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

for (const { scheme, canvas, text } of [
  { scheme: "", canvas: "rgb(255, 255, 255)", text: "rgb(0, 0, 0)" },
  {
    scheme: ":root { color-scheme: dark; }",
    canvas: "rgb(18, 18, 18)",
    text: "rgb(255, 255, 255)",
  },
])
  test(`system colours follow ${scheme ? "a dark film" : "the film, not the dark editor"}`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Scheme", width: 640, height: 360, duration: 2 },
        })
      ).json(),
    );
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head><style>${scheme} body { margin: 0; } #card { position: absolute; inset: 0; background: Canvas; } @media (prefers-color-scheme: dark) { #card { border-top: 9px solid red; } }</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="2"><div id="card" class="clip" data-start="0" data-duration="2" data-track-index="0">Words</div></main></body></html>`,
    );
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-preview-ready",
    );
    const card = page.frameLocator("iframe[data-live]").locator("#card");
    await expect(card).toHaveCSS("background-color", canvas);
    await expect(card).toHaveCSS("color", text);
    await expect(card).toHaveCSS("border-top-width", "0px");
  });
