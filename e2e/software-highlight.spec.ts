import { expect, test } from "./fixtures";
import { createPositionProject, seekFrame } from "./position-helpers";

// The desktop app on a machine whose graphics Chromium cannot use.
test.use({
  launchOptions: async ({ launchOptions }, use) => {
    await use({
      ...launchOptions,
      args: [...(launchOptions.args ?? []), "--disable-gpu-compositing"],
    });
  },
});

test("a highlight dims the picture behind it without graphics hardware", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    Object.assign(window, { cutroomDesktop: { gpuCompositing: "0" } });
  });
  const project = await createPositionProject(
    request,
    { name: "Software highlight", width: 1920, height: 1080, duration: 2 },
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}#halves{position:absolute;inset:0;background:linear-gradient(to right,#c00 50%,#00c 50%)}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="2"><div id="halves" class="clip" data-start="0" data-duration="2" data-track-index="0"></div></main></body></html>`,
  );
  const route = `/api/cutroom/projects/${project.id}`;
  const edit = async (command: object) => {
    const { revision } = await (await request.get(`${route}/timeline`)).json();
    const change = await request.post(`${route}/commands`, {
      data: { expectedRevision: revision, commands: [command] },
    });
    expect(change.ok(), await change.text()).toBe(true);
  };
  await edit({
    type: "insert",
    track: 1,
    at: 0,
    clip: { kind: "adjustment", id: "focus", duration: 60 },
  });
  await edit({
    type: "setClip",
    clipId: "focus",
    region: {
      effect: "highlight",
      box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
      blur: 12,
      dim: 0.5,
    },
  });
  await page.goto(`/#project/${project.id}`);
  await seekFrame(page, 30);

  const pixels = async () => {
    const png = await page.locator(".edit-picture").screenshot();
    return page.evaluate(async (source) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext(
        "2d",
      )!;
      context.drawImage(image, 0, 0);
      return [0.1, 0.45, 0.55, 0.9].map((x) => [
        ...context
          .getImageData(
            Math.round(image.width * x),
            Math.round(image.height * 0.5),
            1,
            1,
          )
          .data.slice(0, 3),
      ]);
    }, png.toString("base64"));
  };
  await expect.poll(pixels).toEqual([
    [102, 0, 0],
    [204, 0, 0],
    [0, 0, 204],
    [0, 0, 102],
  ]);
});
