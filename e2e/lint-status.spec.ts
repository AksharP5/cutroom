import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { menuRow } from "./menus";

const composition = (video: string) =>
  `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8" data-no-timeline>
    <div id="title" class="clip" data-start="0" data-duration="2" data-track-index="1">Title</div>
    ${video}
  </main></body></html>`;

test("the project button counts lint problems, the code panel lists them, a finding jumps to its clip, and the count follows a fix", async ({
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
  const count = switcher.locator(".project-lint-count");
  // The video declares no sound and its file is missing.
  await expect(count).toHaveText("2");
  await expect(switcher).toHaveAccessibleDescription("2 errors");

  await (await menuRow(page, "Project", "Code")).click();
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
  await expect(count).toHaveText("1");
  await expect(switcher).toHaveAccessibleDescription("1 error");
});

test("an authored timeline still seeks while lint warns about root script and CSS", async ({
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
  await expect(switcher).toHaveAccessibleDescription("2 warnings");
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

test("code-authoring lints on a managed root timeline do not show a badge on the project button, but remain visible in Code", async ({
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
  await page.route(`**/api/projects/${project.id}/lint*`, (route) =>
    route.fulfill({
      json: {
        findings: [
          {
            code: "composition_file_too_large",
            severity: "warning",
            message: "Composition file is 1014 lines",
            file: "index.html",
          },
          {
            code: "timeline_track_too_dense",
            severity: "warning",
            message: "Track has 490 clips",
            file: "index.html",
          },
          {
            code: "missing_timeline_registry",
            severity: "error",
            message: "No window.__timelines registry found",
            file: "index.html",
          },
        ],
      },
    }),
  );
  await page.goto(`/#project/${project.id}`);
  const switcher = page.locator(".project-switcher");
  await expect(switcher).toBeVisible();
  await expect(switcher.locator(".project-lint-count")).toHaveCount(0);

  await (await menuRow(page, "Project", "Code")).click();
  const findings = page.getByRole("region", { name: "Lint findings" });
  await expect(findings.getByRole("heading")).toHaveText("1 error, 2 warnings");
  await expect(findings.getByRole("button")).toHaveCount(3);
});
