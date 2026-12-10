import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

for (const scenario of [
  "rejected Play",
  "media error",
  "missing Play reply",
  "Stop",
  "seek",
  "superseding edit",
] as const) {
  const cancel =
    scenario === "Stop" ||
    scenario === "seek" ||
    scenario === "superseding edit";
  test(`a CSS reload recovers from ${scenario} during startup`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: {
            name: "Preview startup failure",
            width: 640,
            height: 360,
            duration: 45,
          },
        })
      ).json(),
    );
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=320x180:r=30:d=45",
      "-c:v",
      "libvpx-vp9",
      "-threads",
      "2",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      join(project.path, "footage.webm"),
    ]);
    await writeFile(join(project.path, "broken-media.webm"), "not a video");
    const stylesheet = join(project.path, "color.css");
    await writeFile(stylesheet, "main{background:red}");
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html>
<link rel="stylesheet" href="color.css">
<body style="margin:0">
<main data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="45">
  <video src="footage.webm" style="width:320px;height:180px" muted data-start="0" data-duration="45" data-track-index="0"></video>
</main>`,
    );

    await page.addInitScript(
      ({ scenario, holdReply }) => {
        if (window === window.top) {
          localStorage.setItem("cutroom.footagePipeline", "false");
          let pendingId: string;
          addEventListener(
            "message",
            (event) => {
              if (event.data?.startupProbe) {
                document.documentElement.dataset.playAttempted = "";
                if (holdReply) pendingId = event.data.startupProbe;
              } else if (pendingId && event.data?.id === pendingId) {
                event.stopImmediatePropagation();
                pendingId = "";
                if (!event.data?.state?.playing) return;
                document.documentElement.dataset.playReplyHeld = "";
                const { data, origin, source } = event;
                addEventListener(
                  "release-startup-reply",
                  () => {
                    dispatchEvent(
                      new MessageEvent("message", { data, origin, source }),
                    );
                  },
                  { once: true },
                );
              }
            },
            true,
          );
          return;
        }
        if (new URL(location.href).searchParams.get("v") !== "2") return;
        addEventListener(
          "message",
          ({ data }) => {
            if (data?.source !== "cutroom-viewer" || data.action !== "play")
              return;
            parent.postMessage({ startupProbe: data.id }, "*");
            if (scenario === "rejected Play") {
              const player = Reflect.get(window, "__player");
              Reflect.set(player, "play", () => {
                throw new Error("Injected replacement Play failure");
              });
            }
            if (scenario === "media error") {
              const video = document.querySelector("video")!;
              // Present but undecodable: a missing file is left out of the picture instead.
              video.src = "broken-media.webm";
              video.load();
            }
          },
          true,
        );
      },
      { scenario, holdReply: cancel || scenario === "missing Play reply" },
    );

    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const live = page.locator("iframe[data-live]");
    const old = await live.getAttribute("src");
    const video = live.contentFrame().locator("video");
    const timecode = page.getByRole("button", { name: /^Current time/ });
    const play = page.getByRole("button", {
      name: "Play",
      exact: true,
    });
    await play.click();
    const mediaTime = () =>
      video.evaluate((element: HTMLVideoElement) => element.currentTime);
    await expect.poll(mediaTime).toBeGreaterThan(0.5);

    await writeFile(stylesheet, "main{background:green}");
    await expect(page.locator("html")).toHaveAttribute(
      "data-play-attempted",
      "",
    );
    if (cancel) {
      // Keep a real successful startup reply in flight. The user still sees the old version.
      await expect(page.locator("html")).toHaveAttribute(
        "data-play-reply-held",
        "",
      );
      await expect(live).toHaveAttribute("src", old!);
      if (scenario === "Stop") {
        await page.getByRole("button", { name: "Play", exact: true }).click();
      } else if (scenario === "seek") {
        await timecode.click();
        const input = page.getByRole("textbox", { name: "Go to time" });
        await input.pressSequentially("00000100");
        await input.press("Enter");
      } else {
        await writeFile(stylesheet, "main{background:blue}");
        await expect(page.locator('iframe[src*="v=2&"]')).toHaveCount(0);
      }
      await page.evaluate(() =>
        dispatchEvent(new Event("release-startup-reply")),
      );
      await waitForPreview(page);
      await expect(page.locator("iframe")).toHaveCount(1);
      if (scenario === "superseding edit") {
        await expect(live.contentFrame().locator("main")).toHaveCSS(
          "background-color",
          "rgb(0, 0, 255)",
        );
        await expect(play).toHaveAttribute("aria-pressed", "true");
        return;
      }
      await expect(play).toHaveAttribute("aria-pressed", "false");
      await expect(video).toHaveJSProperty("paused", true);
      await expect(
        live.contentFrame().locator("[data-cutroom-video-hold]"),
      ).toHaveCount(1);
      if (scenario === "seek") await expect.poll(mediaTime).toBeCloseTo(1, 1);
      return;
    }
    const message =
      scenario === "rejected Play"
        ? "Injected replacement Play failure"
        : scenario === "media error"
          ? "The replacement preview could not play"
          : "The replacement preview did not confirm playback in time";
    // The outgoing generation should still be running after the replacement reports failure.
    await expect(
      page.getByRole("alert").filter({ hasText: message }),
    ).toBeVisible();
    await expect(live).toHaveAttribute("src", old!);
    await expect(page.locator("iframe")).toHaveCount(1);
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect(live.contentFrame().locator("main")).toHaveCSS(
      "background-color",
      "rgb(255, 0, 0)",
    );
    await expect(
      live.contentFrame().locator("[data-cutroom-video-hold]"),
    ).toHaveCount(0);
    const time = await timecode.innerText();
    const picture = await mediaTime();
    await expect.poll(mediaTime).toBeGreaterThan(picture + 0.4);
    await expect(timecode).not.toHaveText(time);

    await page.getByRole("button", { name: "Play", exact: true }).click();
    const parked = await timecode.textContent();
    await expect(live.contentFrame().locator("main")).toHaveCSS(
      "background-color",
      "rgb(0, 128, 0)",
    );
    await waitForPreview(page);
    expect(await timecode.textContent()).toBe(parked);
    await expect(video).toHaveJSProperty("paused", true);
  });
}
