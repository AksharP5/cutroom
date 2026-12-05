import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { waitForPreview } from "./preview-ready";

test("root clips measure dimensions after forcing position:absolute (inset clip and post-startup insert)", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Root clip layout", duration: 5 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
      html, body { margin: 0; padding: 0; background: #000; }
      main { position: relative; width: 320px; height: 180px; }
      #inset-box { inset: 20px; background: #e11d48; }
      #aspect-box { aspect-ratio: 2 / 1; background: #f59e0b; }
    </style></head><body>
      <main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-fps="30" data-duration="5">
        <div id="inset-box" class="clip" data-start="0" data-duration="5" data-track-index="0"></div>
        <div id="aspect-box" class="clip" data-start="0" data-duration="5" data-track-index="1"></div>
      </main>
    </body></html>`,
  );

  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);

  const main = page.frameLocator("iframe[data-live]").locator("#main");
  const initialMetrics = await main.evaluate((root) => {
    const read = (selector: string) => {
      const el = root.querySelector(selector) as HTMLElement;
      const style = window.getComputedStyle(el);
      return {
        position: style.position,
        width: Math.round(el.offsetWidth),
        height: Math.round(el.offsetHeight),
        inlineHeight: el.style.height,
      };
    };
    return {
      inset: read("#inset-box"),
      aspect: read("#aspect-box"),
    };
  });
  expect(initialMetrics).toEqual({
    inset: {
      position: "absolute",
      width: 280,
      height: 140,
      inlineHeight: "",
    },
    aspect: {
      position: "absolute",
      width: 320,
      height: 160,
      inlineHeight: "",
    },
  });

  // Insert an empty background clip after preview startup and let the runtime lay it out.
  await main.evaluate((root) => {
    const bg = document.createElement("div");
    bg.id = "late-bg";
    bg.className = "clip";
    bg.setAttribute("data-start", "0");
    bg.setAttribute("data-duration", "5");
    bg.style.background = "#2563eb";
    root.appendChild(bg);
  });
  await expect
    .poll(() =>
      main.evaluate((root) => {
        const bg = root.querySelector("#late-bg") as HTMLElement;
        const style = window.getComputedStyle(bg);
        return {
          position: style.position,
          width: Math.round(bg.offsetWidth),
          height: Math.round(bg.offsetHeight),
        };
      }),
    )
    .toEqual({
      position: "absolute",
      width: 320,
      height: 180,
    });
});

test("inactive nested clip switched into flow by :has([data-hf-clip-hidden]) collapses with display:none", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Flow hide order", duration: 5 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
      html, body { margin: 0; padding: 0; background: #000; }
      main { position: relative; width: 320px; height: 180px; }
      #stack { position: absolute; inset: 0; }
      #trigger { position: absolute; top: 0; left: 0; width: 40px; height: 20px; }
      #flow-target { position: absolute; top: 0; left: 0; width: 100px; height: 30px; }
      #stack:has(#trigger[data-hf-clip-hidden]) #flow-target { position: static; }
      #visible-below { position: static; width: 100px; height: 30px; background: #22c55e; }
    </style></head><body>
      <main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-fps="30" data-duration="5">
        <div id="stack" class="clip" data-start="0" data-duration="5" data-track-index="0">
          <div id="trigger" data-start="0" data-duration="2">trigger</div>
          <div id="flow-target" data-start="0" data-duration="2">flow target</div>
          <div id="visible-below" data-start="0" data-duration="5">visible</div>
        </div>
      </main>
    </body></html>`,
  );

  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);

  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0300");
  await page.getByLabel("Go to time").press("Enter");

  const main = page.frameLocator("iframe[data-live]").locator("#main");
  await expect
    .poll(() =>
      main.evaluate((root) => {
        const flowTarget = root.querySelector("#flow-target") as HTMLElement;
        const visibleBelow = root.querySelector(
          "#visible-below",
        ) as HTMLElement;
        return {
          triggerHidden: root
            .querySelector("#trigger")!
            .hasAttribute("data-hf-clip-hidden"),
          flowTargetDisplay: window.getComputedStyle(flowTarget).display,
          visibleBelowOffsetTop: Math.round(visibleBelow.offsetTop),
        };
      }),
    )
    .toEqual({
      triggerHidden: true,
      flowTargetDisplay: "none",
      visibleBelowOffsetTop: 0,
    });
});
