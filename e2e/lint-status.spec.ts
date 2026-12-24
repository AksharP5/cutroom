import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { menuRow } from "./menus";
import { waitForPreview } from "./preview-ready";

const composition = (video: string) =>
  `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8" data-no-timeline>
    <div id="title" class="clip" data-start="0" data-duration="2" data-track-index="1">Title</div>
    ${video}
  </main></body></html>`;

test("lint errors get a sibling red button that opens Code, a finding jumps to its clip, and the count follows a fix", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Lint findings" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    composition(
      `<video id="broll" class="clip" data-start="3" data-duration="2" data-track-index="0" src="assets/broll.mp4"></video>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  // The project title holds only the project name; errors live on a sibling button beside it.
  await expect(switcher).toHaveText("Lint findings");
  await expect(switcher).toHaveAccessibleDescription("2 errors");
  const errorButton = page.getByRole("button", {
    name: "2 lint errors, open Code",
  });
  await expect(errorButton).toHaveText("2");

  // Clicking the error button opens Code directly.
  await errorButton.click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toHaveText("2 errors");
  const finding = findings.getByRole("button").filter({ hasText: "#broll" });
  await expect(finding).toContainText("declares neither muted");
  await finding.click();
  await expect(page.locator('[data-clip="broll"]')).toHaveClass(/selected/);
  await expect(
    page.getByRole("button", { name: /^Current time/ }),
  ).toContainText("00:00:03:00");

  await writeFile(
    index,
    composition(
      `<video id="broll" class="clip" data-start="3" data-duration="2" data-track-index="0" src="assets/broll.mp4" muted></video>`,
    ),
  );
  const oneErrorButton = page.getByRole("button", {
    name: "1 lint error, open Code",
  });
  await expect(oneErrorButton).toHaveText("1");
  await expect(switcher).toHaveAccessibleDescription("1 error");
  await expect(findings.getByRole("heading")).toHaveText("1 error");
});

test("an authored timeline still seeks while lint notes its root script and CSS", async ({
  page,
  request,
}, testInfo) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Authored timeline" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const authored = [
    '<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script>',
    "<style>#title { color: rgb(40, 120, 200); font-size: 42px; }</style></head>",
    '<body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4">',
    '<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="0">Legacy title</div></main>',
    '<script>window.__timelines ??= {}; window.__timelines.main = gsap.timeline({paused:true}).fromTo("#title", { opacity: 0 }, { opacity: 1, duration: 2, ease: "none" }, 0);</script>',
    "</body></html>",
  ].join("\n");
  await writeFile(index, authored);

  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  await expect(switcher).toHaveText("Authored timeline");
  await expect(switcher).not.toHaveAccessibleDescription(/warning/);
  await expect(page.locator(".project-lint-errors")).toHaveCount(0);
  const title = page.frameLocator("iframe[data-live]").locator("#title");
  await expect(title).toHaveCSS("color", "rgb(40, 120, 200)");
  await expect(title).toHaveCSS("opacity", "0");
  await page.getByRole("button", { name: /^Current time/ }).click();
  const time = page.getByRole("textbox", { name: "Go to time" });
  await time.pressSequentially("00000100");
  await time.press("Enter");
  await expect(title).toHaveCSS("opacity", "0.5");
  await (await menuRow(page, "Project", "Code")).click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toHaveText("2 notes");
  const script = findings.getByRole("button", {
    name: /Move custom JavaScript/,
  });
  await expect(script).toContainText("index.html:5");
  await expect(
    findings.getByRole("button", { name: /Move custom stylesheets/ }),
  ).toContainText("index.html:2");
  await page.screenshot({ path: testInfo.outputPath("legacy-root-lint.png") });
  // A finding with no clip opens its file at its line.
  await script.click();
  await expect(page.locator(".code-path")).toHaveText("index.html");
  await expect(page.locator(".code-panel .cm-activeLine")).toContainText(
    "window.__timelines",
  );
  expect(await readFile(index, "utf8")).toBe(authored);
});

test("code-authoring lints on a managed root timeline are downgraded to info so the project button shows no badge while Code still lists them", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Large managed timeline" },
      })
    ).json(),
  );
  const clips = Array.from(
    { length: 420 },
    (_, index) =>
      `<div id="clip-${index}" class="clip" data-start="${index}" data-duration="1" data-track-index="0">Clip ${index}</div>`,
  ).join("\n");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="420" data-no-timeline>\n${clips}\n</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  await expect(switcher).toHaveText("Large managed timeline");
  await expect(page.locator(".project-lint-errors")).toHaveCount(0);

  await (await menuRow(page, "Project", "Code")).click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toContainText("note");
  await expect(findings.getByRole("button").first()).toHaveAttribute(
    "data-severity",
    "info",
  );
});

test("warnings with notes leave the header clean and Code's heading counts every listed severity", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Authored cut" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    [
      '<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script>',
      "<style>#title { color: rgb(235, 235, 240); font-size: 48px; transition: opacity 1s; }</style></head>",
      '<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="4">',
      '<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="0">Title</div></main>',
      "<script>window.__custom = true;</script>",
      "</body></html>",
    ].join("\n"),
  );
  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  await expect(switcher).toHaveText("Authored cut");
  await expect(switcher).toHaveAccessibleDescription("1 warning");
  await expect(page.locator(".project-lint-errors")).toHaveCount(0);

  await (await menuRow(page, "Project", "Code")).click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toHaveText("1 warning, 3 notes");
  await expect(findings.getByRole("button")).toHaveCount(4);
});

test("mixed errors and warnings show only the error count in the header while Code counts both", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Broken cut" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    [
      '<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="6" data-no-timeline>',
      '  <div id="title" class="clip" style="place-items:center; transition: opacity 1s" data-start="0" data-duration="2" data-track-index="1">Title</div>',
      '  <video id="broll" class="clip" data-start="2" data-duration="3" data-track-index="0" src="assets/broll.mp4"></video>',
      "</main></body></html>",
    ].join("\n"),
  );
  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  await expect(switcher).toHaveText("Broken cut");
  await expect(switcher).toHaveAccessibleDescription("2 errors, 1 warning");
  const errorButton = page.getByRole("button", {
    name: "2 lint errors, open Code",
  });
  await expect(errorButton).toHaveText("2");

  await errorButton.click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toHaveText(
    "2 errors, 1 warning, 1 note",
  );
  await expect(findings.getByRole("button")).toHaveCount(4);
});

test("opening a project draws its picture before checking it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Picture first" },
      })
    ).json(),
  );
  await writeFile(join(project.path, "index.html"), composition(""));
  const asked: string[] = [];
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname.endsWith("/lint")) asked.push(sent.url());
  });
  const held = Promise.withResolvers<void>();
  const wanted = Promise.withResolvers<void>();
  await page.route("**/isolated-preview?*", async (route) => {
    wanted.resolve();
    await held.promise;
    await route.continue();
  });
  await page.goto(`/#project/${project.id}`);
  await wanted.promise;
  await expect(page.locator('[data-clip="title"]')).toBeVisible();
  // A check used to start at once and again 400 ms after the timeline was read.
  await page.waitForTimeout(1_000);
  expect(asked).toEqual([]);
  held.resolve();
  await waitForPreview(page);
  await expect.poll(() => asked.length).toBe(1);
});
