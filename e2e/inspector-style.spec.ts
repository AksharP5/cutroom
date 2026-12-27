import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { historyStep, openMenuGroup } from "./menus";
import { scrubHandle } from "./position-helpers";
import { waitForPreview } from "./preview-ready";

const HistorySchema = z.object({
  entries: z.array(z.object({ undone: z.boolean() })),
});

/**
 * A starter project, whose headline and caption are ordinary HyperFrames text styled by its own
 * stylesheet, plus a plain shape on V4.
 */
async function styleProject(request: APIRequestContext, name: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1920, height: 1080, duration: 6 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8"))
      .replace(
        "</style>",
        ".badge { position: absolute; left: 12%; top: 18%; width: 240px; height: 120px; background: #3a6df0; }\n</style>",
      )
      .replace(
        "</main>",
        '<div id="badge" class="clip badge" data-start="0" data-duration="6" data-track-index="3" data-label="Badge"></div>\n</main>',
      ),
  );
  const steps = async () =>
    HistorySchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/history`)
      ).json(),
    ).entries.filter((entry) => !entry.undone).length;
  return { project, index, steps };
}

const controls = (page: Page) => {
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  return {
    inspector,
    type: async (field: string, value: string) => {
      const input = inspector.getByRole("textbox", {
        name: field,
        exact: true,
      });
      await input.fill(value);
      await input.press("Enter");
    },
    choose: async (menu: string, option: string) => {
      await inspector
        .getByRole("combobox", { name: menu, exact: true })
        .click();
      await page
        .getByRole("listbox", { name: `${menu} options`, exact: true })
        .getByRole("option", { name: option, exact: true })
        .click();
    },
  };
};
const shown = (page: Page, id: string) =>
  page.locator("iframe[data-live]").contentFrame().locator(`#${id}`);
const documentShown = (page: Page) =>
  page.locator("iframe[data-live]").getAttribute("src");

test("Style rows restyle authored text and a shape in place, one undo step each", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { project, index, steps } = await styleProject(request, "Styles");
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const loaded = await documentShown(page);
  const { inspector, type, choose } = controls(page);
  const headline = shown(page, "headline");
  await expect(headline).toHaveCSS("font-size", "96px");

  /** Runs one control change, then checks it took exactly one history step. */
  const change = async (act: () => Promise<void>) => {
    const before = await steps();
    await act();
    await expect.poll(steps).toBe(before + 1);
  };

  await page.locator('.tl-lanes [data-clip="headline"]').click();
  await expect(inspector).toContainText("Project title");
  // Style starts closed so Timing stays in view, and stays open once opened.
  const style = inspector.locator("details", {
    has: page.locator("summary", { hasText: /^Style$/ }),
  });
  await expect(style).not.toHaveAttribute("open");
  await style.locator("summary").click();
  await change(() => type("Size", "140"));
  await expect(headline).toHaveCSS("font-size", "140px");
  await change(() => choose("Weight", "Bold"));
  await expect(headline).toHaveCSS("font-weight", "700");
  await change(() => choose("Font", "Oswald"));
  await expect(headline).toHaveCSS("font-family", "Oswald, sans-serif");
  await change(() =>
    inspector.getByRole("checkbox", { name: "Colour", exact: true }).check(),
  );
  await change(() => type("Colour colour hex", "ffcc00"));
  await expect(headline).toHaveCSS("color", "rgb(255, 204, 0)");
  await change(() => choose("Case", "Uppercase"));
  await expect(headline).toHaveCSS("text-transform", "uppercase");
  await change(() => type("Tracking", "10%"));
  await expect(headline).toHaveCSS("letter-spacing", "14px");
  await change(() => type("Leading", "90%"));
  await expect(headline).toHaveCSS("line-height", "126px");
  await change(() => choose("Align", "Centre"));
  await expect(headline).toHaveCSS("text-align", "center");

  await page.locator('.tl-lanes [data-clip="badge"]').click();
  await expect(inspector).toContainText("Badge");
  // The shape has no words, so it offers no text style.
  await expect(
    inspector.getByRole("combobox", { name: "Font", exact: true }),
  ).toHaveCount(0);
  const badge = shown(page, "badge");
  // Colour starts from the one the page gives the shape.
  await change(() => choose("Fill", "Colour"));
  await expect(badge).toHaveCSS("background-color", "rgb(58, 109, 240)");
  await change(() => type("Fill colour hex", "#ff3366"));
  await change(() => type("Fill opacity", "50"));
  await change(() => type("Fill opacity", "100"));
  await expect(badge).toHaveCSS("background-color", "rgb(255, 51, 102)");
  await change(() => type("Radius", "60"));
  await expect(badge).toHaveCSS("border-radius", "60px");
  await change(() =>
    inspector.getByRole("checkbox", { name: "Shadow", exact: true }).check(),
  );
  await expect(badge).toHaveCSS(
    "filter",
    "drop-shadow(rgba(0, 0, 0, 0.7) 0px 4px 12px)",
  );
  await change(() => type("Width", "480"));
  await expect(badge).toHaveCSS("width", "480px");

  // Every change above patched the open document; none reloaded it.
  expect(await documentShown(page)).toBe(loaded);
  const source = await readFile(index, "utf8");
  expect(source).toContain(
    `style="font-size: 140px; font-weight: 700; font-family: &quot;Oswald&quot;, sans-serif; color: #ffcc00; text-transform: uppercase; letter-spacing: 0.1em; line-height: 0.9; text-align: center"`,
  );
  expect(source).toContain(
    `style="background: #ff3366; border-radius: 60px; filter: drop-shadow(0px 4px 12px #000000b3); width: 480px"`,
  );

  // Undo takes one change back, in place; Auto hands the value back to the stylesheet.
  await page.keyboard.press("Control+z");
  await expect(badge).toHaveCSS("width", "240px");
  await page.locator('.tl-lanes [data-clip="headline"]').click();
  await change(() => type("Size", "auto"));
  await expect(headline).toHaveCSS("font-size", "96px");
  expect(await documentShown(page)).toBe(loaded);
});

for (const [shape, width, height] of [
  ["landscape", 1920, 1080],
  ["portrait", 1080, 1920],
] as const)
  test(`Style shows the values a ${shape} page gives, then strokes, slants and rounds its text, box and part one undo step at a time`, async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Looks", width, height, duration: 4 },
        })
      ).json(),
    );
    const index = join(project.path, "index.html");
    const saved = (await readFile(index, "utf8"))
      .replace(
        "</style>",
        `#name{position:absolute;left:8%;top:8%;margin:0;font:800 120px/1.1 sans-serif;color:#ffd166}
#plate{position:absolute;left:8%;top:30%;width:480px;height:260px;background:#3a6df0;border:6px solid #9db8ff;border-radius:32px 32px 0 0}
#card{position:absolute;left:8%;top:62%;width:640px;height:300px}
.panel{position:absolute;inset:0;background:#26324a;border-radius:24px}
.label{position:absolute;left:40px;top:40px;margin:0;font:italic 600 64px sans-serif;color:#fff}
</style>`,
      )
      .replace(
        /(<main[^>]*>)[^]*<\/main>/,
        `$1
<h1 id="name" class="clip" data-start="0" data-duration="4" data-track-index="1">Spring</h1>
<div id="plate" class="clip" data-start="0" data-duration="4" data-track-index="2"></div>
<div id="card" class="clip" data-start="0" data-duration="4" data-track-index="3"><div class="panel"></div><p class="label">Monthly</p></div>
</main>`,
      );
    await writeFile(index, saved);
    const steps = async () =>
      HistorySchema.parse(
        await (
          await request.get(`/api/cutroom/projects/${project.id}/history`)
        ).json(),
      ).entries.filter((entry) => !entry.undone).length;
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const { inspector, type } = controls(page);
    const field = (name: string) =>
      inspector.getByRole("textbox", { name, exact: true });
    const unset = (target: Locator) =>
      expect(target).toHaveAccessibleDescription("Not set here");
    const source = () => readFile(index, "utf8");
    /** The file as it was before each step. */
    const files: string[] = [];
    const step = async (act: () => Promise<void>) => {
      const before = await steps();
      files.push(await source());
      await act();
      await expect.poll(steps).toBe(before + 1);
    };
    /** Drags a field's label and checks the picture on the way, with nothing saved until release. */
    const drag = async (
      name: string,
      by: number,
      live: () => Promise<void>,
    ) => {
      const box = (await (await scrubHandle(page, name)).boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + by, y, { steps: 4 });
      const file = await source();
      await live();
      expect(await source()).toBe(file);
      await page.mouse.up();
    };

    await page.locator('.tl-lanes [data-clip="name"]').click();
    await inspector.locator("summary", { hasText: /^Style$/ }).click();
    const name = shown(page, "name");
    await expect(field("Size")).toHaveValue("120 px");
    await unset(field("Size"));
    await expect(field("Leading")).toHaveValue("110%");
    await expect(field("Colour colour hex")).toHaveValue("#ffd166");
    const weight = inspector.getByRole("combobox", { name: "Weight" });
    await expect(weight).toHaveText("Extra bold");
    await unset(weight);
    const italic = inspector.getByRole("button", { name: "Italic" });
    await expect(italic).toHaveAttribute("aria-pressed", "false");
    await step(() => italic.click());
    await expect(name).toHaveCSS("font-style", "italic");
    await step(() =>
      inspector.getByRole("checkbox", { name: "Stroke", exact: true }).check(),
    );
    await step(() =>
      drag("Stroke thickness", 9, () =>
        expect(name).toHaveCSS("-webkit-text-stroke-width", "24px"),
      ),
    );
    await expect(field("Stroke thickness")).toHaveValue("12 px");

    // Ticking Border starts from the page's own line, and corners the page sets apart open apart.
    await page.locator('.tl-lanes [data-clip="plate"]').click();
    const plate = shown(page, "plate");
    await expect(field("Border thickness")).toHaveValue("6 px");
    await unset(field("Border thickness"));
    await expect(field("Top left radius")).toHaveValue("32");
    await unset(field("Bottom right radius"));
    await step(() =>
      inspector.getByRole("checkbox", { name: "Border", exact: true }).check(),
    );
    await step(() => type("Border thickness", "20"));
    await expect(plate).toHaveCSS("outline-width", "20px");
    await expect(plate).toHaveCSS("outline-style", "solid");
    await expect(plate).toHaveCSS("outline-color", "rgb(157, 184, 255)");
    await expect(plate).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    // On its way the corner matches the others, which must not close the four fields.
    await step(() =>
      drag("Bottom left radius", 32, () =>
        expect(plate).toHaveCSS("border-radius", "32px 32px 0px"),
      ),
    );
    await step(() =>
      drag("Bottom right radius", 80, () =>
        expect(plate).toHaveCSS("border-radius", "32px 32px 80px"),
      ),
    );
    await step(() =>
      inspector
        .locator(".inspector-label", { hasText: "Radius" })
        .getByText("Radius")
        .dblclick(),
    );
    await expect(plate).toHaveCSS("border-radius", "32px 32px 0px 0px");
    await unset(field("Top left radius"));

    await page.locator('.tl-lanes [data-clip="card"]').click();
    const parts = inspector.getByRole("region", { name: "Parts" });
    await parts.getByRole("button", { name: "Monthly" }).click();
    const label = page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator(".label");
    await expect(field("Size")).toHaveValue("64 px");
    await expect(italic).toHaveAttribute("aria-pressed", "true");
    await step(() => italic.click());
    await expect(label).toHaveCSS("font-style", "normal");
    await step(() =>
      inspector.getByRole("checkbox", { name: "Stroke", exact: true }).check(),
    );
    await expect(label).toHaveCSS("-webkit-text-stroke-width", "6px");

    const styled = await source();
    for (const style of [
      "font-style: italic; paint-order: stroke fill; -webkit-text-stroke: 24px #000000",
      "border-color: transparent; outline: 20px solid #9db8ff; outline-offset: -20px",
      "font-style: normal; -webkit-text-stroke: 6px #000000; paint-order: stroke fill",
    ])
      expect(styled).toContain(`style="${style}"`);
    for (const file of files.reverse()) {
      await historyStep(page, "Undo");
      await expect.poll(source).toBe(file);
    }
    expect(await source()).toBe(saved);
  });

for (const [shape, width, height] of [
  ["landscape", 1920, 1080],
  ["portrait", 1080, 1920],
] as const)
  test(`a gradient a ${shape} page draws takes, moves and drops colours on its bar, one undo step at a time`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Gradient", width, height, duration: 4 },
        })
      ).json(),
    );
    const index = join(project.path, "index.html");
    const saved = (await readFile(index, "utf8"))
      .replace(
        "</style>",
        `#plate{position:absolute;left:8%;top:12%;width:600px;height:400px;background:linear-gradient(to right,#ff0000,#0000ff)}
</style>`,
      )
      .replace(
        /(<main[^>]*>)[^]*<\/main>/,
        `$1
<div id="plate" class="clip" data-start="0" data-duration="4" data-track-index="2"></div>
</main>`,
      );
    await writeFile(index, saved);
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const { inspector, type, choose } = controls(page);
    await page.locator('.tl-lanes [data-clip="plate"]').click();
    await inspector.locator("summary", { hasText: /^Style$/ }).click();
    const source = () => readFile(index, "utf8");
    const image = () =>
      shown(page, "plate").evaluate(
        (element) => getComputedStyle(element).backgroundImage,
      );
    const files: string[] = [];
    /** One change, which must write exactly this fill. */
    const step = async (fill: string, act: () => Promise<void>) => {
      files.push(await source());
      await act();
      await expect
        .poll(source)
        .toBe(
          saved.replace(
            'data-track-index="2"',
            `data-track-index="2" style="background: ${fill}"`,
          ),
        );
    };
    const angle = inspector.getByRole("textbox", { name: "Angle" });
    await expect(angle).toHaveValue("90°");
    await expect(angle).toHaveAccessibleDescription("Not set here");
    const stops = inspector.getByRole("slider");
    await expect(stops).toHaveCount(2);

    // A click on the bar adds the colour drawn there.
    const bar = (await inspector.locator(".inspector-gradient").boundingBox())!;
    const y = bar.y + bar.height / 2;
    const x = (percent: number) => bar.x + (bar.width * percent) / 100;
    await step(
      "linear-gradient(90deg, #ff0000 0%, #800080 50%, #0000ff 100%)",
      () => page.mouse.click(x(50), y),
    );
    await step(
      "linear-gradient(90deg, #ff0000 0%, #00ff00 50%, #0000ff 100%)",
      () => type("Gradient colour hex", "#00ff00"),
    );

    // A drag shows at once and saves once, and Esc in the middle of one puts the colour back.
    await page.mouse.move(x(50), y);
    await page.mouse.down();
    await page.mouse.move(x(80), y, { steps: 4 });
    await expect.poll(image).toContain("rgb(0, 255, 0) 80%");
    expect(await source()).toContain("#00ff00 50%");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(image).toContain("rgb(0, 255, 0) 50%");
    expect(await source()).toContain("#00ff00 50%");
    await step(
      "linear-gradient(90deg, #ff0000 0%, #00ff00 80%, #0000ff 100%)",
      async () => {
        await page.mouse.move(x(50), y);
        await page.mouse.down();
        await page.mouse.move(x(80), y, { steps: 4 });
        await page.mouse.up();
      },
    );
    await step(
      "linear-gradient(90deg, #ff0000 0%, #00ff00 90%, #0000ff 100%)",
      () => stops.nth(1).press("Shift+ArrowRight"),
    );
    await step(
      "radial-gradient(ellipse farthest-corner at 50% 50%, #ff0000 0%, #00ff00 90%, #0000ff 100%)",
      () => choose("Gradient type", "Radial"),
    );
    await step(
      "radial-gradient(ellipse farthest-corner at 20% 50%, #ff0000 0%, #00ff00 90%, #0000ff 100%)",
      () => type("Centre X", "20"),
    );
    // Delete takes the colour, not the clip.
    await stops.nth(1).focus();
    await step(
      "radial-gradient(ellipse farthest-corner at 20% 50%, #ff0000 0%, #0000ff 100%)",
      () => page.keyboard.press("Delete"),
    );
    await step(
      "radial-gradient(ellipse farthest-corner at 20% 50%, #0000ff 0%, #ff0000 100%)",
      () => inspector.getByRole("button", { name: "Reverse gradient" }).click(),
    );
    await expect(
      inspector.getByRole("button", { name: "Remove colour" }),
    ).toBeDisabled();
    for (const file of files.reverse()) {
      await historyStep(page, "Undo");
      await expect.poll(source).toBe(file);
    }
    expect(await source()).toBe(saved);
  });

for (const [shape, width, height] of [
  ["landscape", 1920, 1080],
  ["portrait", 1080, 1920],
] as const)
  test(`a ${shape} box and a part of a graphic take a project image, fitted and placed one undo step at a time`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Image fill", width, height, duration: 4 },
        })
      ).json(),
    );
    await writeFile(
      join(project.path, "assets/paper (1).svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="40" height="40" fill="red"/></svg>',
    );
    const index = join(project.path, "index.html");
    const saved = (await readFile(index, "utf8"))
      .replace(
        "</style>",
        `#plate,#card{position:absolute;left:8%;top:12%;width:600px;height:400px;background:#3a6df0}
#card{top:55%}.panel{position:absolute;inset:40px;background:#26324a}
</style>`,
      )
      .replace(
        /(<main[^>]*>)[^]*<\/main>/,
        `$1
<div id="plate" class="clip" data-start="0" data-duration="4" data-track-index="2"></div>
<div id="card" class="clip" data-start="0" data-duration="4" data-track-index="3"><div class="panel"></div></div>
</main>`,
      );
    await writeFile(index, saved);
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const { inspector, choose } = controls(page);
    await page.locator('.tl-lanes [data-clip="plate"]').click();
    await inspector.locator("summary", { hasText: /^Style$/ }).click();
    const source = () => readFile(index, "utf8");
    const url = "url(&quot;assets/paper%20%281%29.svg&quot;)";
    const files: string[] = [];
    /** One change, which must write exactly this fill. */
    const step = async (fill: string, act: () => Promise<unknown>) => {
      files.push(await source());
      await act();
      await expect
        .poll(source)
        .toBe(
          saved.replace(
            'data-track-index="2"',
            `data-track-index="2" style="background: ${url} ${fill}"`,
          ),
        );
    };

    // Nothing is saved until there is an image, and Auto still leaves the page's own colour.
    const picker = inspector.getByRole("combobox", { name: "Fill image" });
    await choose("Fill", "Image");
    await expect(picker).toHaveText("Choose image");
    await choose("Fill", "Auto");
    await expect(picker).toHaveCount(0);
    await expect(
      inspector.getByRole("textbox", { name: "Fill colour hex" }),
    ).toHaveValue("#3a6df0");
    expect(await source()).toBe(saved);

    await choose("Fill", "Image");
    await step("50% 50% / cover no-repeat", () =>
      choose("Fill image", "assets/paper (1).svg"),
    );
    const plate = shown(page, "plate");
    await expect(plate).toHaveCSS("background-image", /paper/);
    await expect
      .poll(() =>
        plate.evaluate(async (element) => {
          const { backgroundImage } = getComputedStyle(element);
          const image = new Image();
          image.src = /url\("(.*)"\)/.exec(backgroundImage)![1]!;
          await image.decode();
          return image.naturalWidth;
        }),
      )
      .toBe(80);

    // A drag moves the picture at once and saves once.
    const box = (await (await scrubHandle(page, "Image X")).boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 20, y, { steps: 4 });
    await expect(plate).toHaveCSS("background-position", "70% 50%");
    await expect(plate).toHaveCSS("background-image", /paper/);
    expect(await source()).toContain("50% 50% / cover");
    await step("70% 50% / cover no-repeat", () => page.mouse.up());
    await step("70% 50% / auto no-repeat", () =>
      choose("Fill fit", "Original size"),
    );
    await step("70% 50% / auto repeat", () =>
      inspector.getByRole("button", { name: "Repeat image" }).click(),
    );
    await expect(plate).toHaveCSS("background-repeat", "repeat");

    await page.locator('.tl-lanes [data-clip="card"]').click();
    await inspector
      .getByRole("region", { name: "Parts" })
      .getByRole("button", { name: "panel" })
      .click();
    files.push(await source());
    await choose("Fill", "Image");
    await choose("Fill image", "assets/paper (1).svg");
    await expect
      .poll(source)
      .toContain(
        `class="panel" style="background: ${url} 50% 50% / cover no-repeat"`,
      );
    for (const file of files.reverse()) {
      await historyStep(page, "Undo");
      await expect.poll(source).toBe(file);
    }
    expect(await source()).toBe(saved);
  });

test("a corner dragged on footage rounds the picture before it is let go", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Footage", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=30:d=2"],
    ...["-pix_fmt", "yuv420p", join(project.path, "white.mp4")],
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="2"><video id="shot" src="white.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="2" data-track-index="0"></video></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const pipeline = page.locator(".edit-pipeline");
  await expect(pipeline).toHaveAttribute("data-frame", "0");
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  /** How bright the picture is just inside its top left and top right corners. */
  const corners = async () => {
    const shot = await page.screenshot({ clip: picture });
    return page.evaluate(async (png) => {
      const bytes = Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes]));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return [20, image.width - 20].map((x) =>
        context.getImageData(x, 20, 1, 1).data[0]! > 128 ? "white" : "black",
      );
    }, shot.toString("base64"));
  };
  const { inspector } = controls(page);
  await page.locator('.tl-lanes [data-clip="shot"]').click();
  await inspector.locator("summary", { hasText: /^Style$/ }).click();
  await inspector.getByRole("button", { name: "Link corners" }).click();
  expect(await corners()).toEqual(["white", "white"]);
  const label = await scrubHandle(page, "Top left radius");
  await label.scrollIntoViewIfNeeded();
  const box = (await label.boundingBox())!;
  await page.mouse.move(box.x + 6, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + 156, box.y + 6, { steps: 4 });
  await expect.poll(corners).toEqual(["black", "white"]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(corners).toEqual(["white", "white"]);
  await expect(pipeline).toHaveAttribute("data-frame", "0");
});

test("Copy style and Paste style carry one shape's look to other clips in one undo step", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { project, index, steps } = await styleProject(request, "Paste");
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const { type } = controls(page);
  const menu = async (clip: string) => {
    await page
      .locator(`.tl-lanes [data-clip="${clip}"]`)
      .click({ button: "right" });
    return openMenuGroup(page, "Look");
  };
  await page.locator('.tl-lanes [data-clip="badge"]').click();
  await page
    .getByRole("complementary", { name: "Inspector" })
    .locator("summary", { hasText: /^Style$/ })
    .click();
  await type("Radius", "24");
  await expect.poll(steps).toBe(1);
  await (
    await menu("badge")
  )
    .getByRole("menuitem", { name: "Copy style" })
    .click();
  await page.locator('.tl-lanes [data-clip="caption"]').click();
  await (
    await menu("caption")
  )
    .getByRole("menuitem", { name: "Paste style" })
    .click();
  await expect(shown(page, "caption")).toHaveCSS("border-radius", "24px");
  await expect.poll(steps).toBe(2);
  expect(await readFile(index, "utf8")).toContain(
    `data-label="Getting started" style="border-radius: 24px">Drop media in`,
  );
});

test("Blend mixes a shape with the picture beneath it, and Reset puts it back", async ({
  page,
  request,
}) => {
  const { project, index, steps } = await styleProject(request, "Blends");
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const { inspector, choose } = controls(page);
  await page.locator('.tl-lanes [data-clip="badge"]').click();
  await expect(inspector).toContainText("Badge");
  const blend = inspector.getByRole("combobox", { name: "Blend", exact: true });
  await expect(blend).toHaveText("Normal");
  const before = await steps();
  await choose("Blend", "Add");
  await expect(blend).toHaveText("Add");
  await expect(shown(page, "badge")).toHaveCSS(
    "mix-blend-mode",
    "plus-lighter",
  );
  await expect.poll(steps).toBe(before + 1);
  await inspector.getByRole("button", { name: "Reset composite" }).click();
  await expect(blend).toHaveText("Normal");
  await expect(shown(page, "badge")).toHaveCSS("mix-blend-mode", "normal");
  await expect
    .poll(async () => (await readFile(index, "utf8")).includes("mix-blend"))
    .toBe(false);
});

test("Mask shows a circle of a clip, takes a box and a soft edge, and None shows it all again", async ({
  page,
  request,
}) => {
  const { project, index, steps } = await styleProject(request, "Masks");
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const { inspector, type } = controls(page);
  await page.locator('.tl-lanes [data-clip="badge"]').click();
  await expect(inspector).toContainText("Badge");
  const mask = inspector.getByRole("radiogroup", { name: "Mask" });
  const option = (name: string) => mask.getByRole("radio", { name });
  const field = (name: string) =>
    inspector.getByRole("textbox", { name, exact: true });
  const css = () =>
    shown(page, "badge").evaluate((node) => getComputedStyle(node).maskImage);
  await expect(option("None")).toBeChecked();
  await expect(field("Soft edge")).toHaveCount(0);
  const before = await steps();
  await option("Ellipse").click();
  await expect(option("Ellipse")).toBeChecked();
  // The badge is 240 by 120 on a 1920 by 1080 page. The ellipse should be a 96 px circle.
  await expect(field("Mask width")).toHaveValue("40%");
  await expect(field("Soft edge")).toHaveValue("6 px");
  await expect(field("Mask height")).toHaveValue("80%");
  await expect.poll(css).toContain("radial-gradient");
  await expect.poll(steps).toBe(before + 1);
  const original = await css();
  const handle = await scrubHandle(page, "Mask width");
  await handle.scrollIntoViewIfNeeded();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 3, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 18, box.y + 4, { steps: 4 });
  await expect.poll(css).not.toBe(original);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(css).toBe(original);
  expect(await steps()).toBe(before + 1);
  await type("Mask width", "25%");
  await expect(field("Mask left")).toHaveValue("37.5%");
  await type("Soft edge", "20");
  await expect.poll(css).toContain("20px");
  await option("Rectangle").click();
  await expect(field("Mask width")).toHaveValue("25%");
  await expect.poll(css).toContain("linear-gradient");
  await option("None").click();
  await expect.poll(css).toBe("none");
  await expect
    .poll(async () => (await readFile(index, "utf8")).includes("mask"))
    .toBe(false);
});
