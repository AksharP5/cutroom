import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test.use({ trace: "off", viewport: { width: 1280, height: 840 } });

for (const holdActivation of [false, true]) {
  test(`a CSS save during Play keeps titles and footage moving forward (${holdActivation ? "held" : "natural"} activation)`, async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: {
            name: "Frame stripes",
            width: 640,
            height: 360,
            duration: 30,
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
      "nullsrc=s=12x4:r=60:d=30",
      "-vf",
      "geq=lum='if(gte(X,11),235,16+219*mod(floor(N/pow(2,X)),2))':cb=128:cr=128,scale=384:100:flags=neighbor,setsar=1",
      "-filter_threads",
      "2",
      "-c:v",
      "libvpx-vp9",
      "-threads",
      "2",
      "-g",
      "60",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      join(project.path, "frames.webm"),
    ]);
    const stylesheet = join(project.path, "stripes.css");
    await writeFile(stylesheet, "#stripes{background:#9a2338}");
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><link rel="stylesheet" href="stripes.css">
    <script src="assets/vendor/gsap.min.js"></script>
    <style>
      body{margin:0}
      #frames{position:absolute;z-index:2;left:128px;top:240px;width:384px;height:100px}
      #stripes{position:absolute;inset:0;display:grid;place-content:center;grid-template-columns:repeat(12,32px)}
      #stripes i{width:28px;height:100px;background:#000}
    </style>
    <main data-composition-id="main" data-fps="60" data-width="640" data-height="360" data-duration="30">
      <video id="frames" class="clip" data-start="0" data-duration="30" data-track-index="1" src="frames.webm" muted></video>
      <div id="stripes" class="clip" data-start="0" data-duration="30" data-track-index="0">${"<i></i>".repeat(12)}</div>
    </main>
    <script>
      const cells = [...document.querySelectorAll("#stripes i")];
      const counter = { frame: 0 };
      window.__timelines = { main: gsap.timeline({paused:true}).to(counter, {
        frame:1800, ease:"none", duration:30, onUpdate() {
          const frame = Math.round(counter.frame);
          document.querySelector("#stripes").dataset.frame = frame;
          cells.forEach((cell, bit) => cell.style.backgroundColor = frame & (1 << bit) ? "#fff" : "#000");
        }
      }) };
    </script>`,
    );
    await page.addInitScript((holdActivation) => {
      if (window === window.top) {
        localStorage.setItem("cutroom.footagePipeline", "false");
        let activation: {
          id: string;
          source: MessageEventSource | null;
        } | null = null;
        addEventListener(
          "message",
          (event) => {
            const { data, source } = event;
            if (data?.holdActivation === true) {
              activation = { id: data.id, source };
              return;
            }
            if (
              !activation ||
              source !== activation.source ||
              data?.source !== "cutroom-preview" ||
              data.id !== activation.id
            )
              return;
            event.stopImmediatePropagation();
            activation = null;
            document.documentElement.dataset.activationHeld = "";
            addEventListener(
              "release-activation",
              () =>
                dispatchEvent(
                  new MessageEvent("message", {
                    source,
                    origin: event.origin,
                    data,
                  }),
                ),
              { once: true },
            );
          },
          true,
        );
      } else if (
        holdActivation &&
        new URL(location.href).searchParams.get("v") === "2"
      ) {
        let paints = 0;
        addEventListener(
          "message",
          ({ data }) => {
            if (
              data?.source === "cutroom-viewer" &&
              data.action === "paint" &&
              ++paints === 2
            )
              parent.postMessage({ holdActivation: true, id: data.id }, "*");
          },
          true,
        );
      }
    }, holdActivation);
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const live = page.locator("iframe[data-live]");
    const stripes = live.contentFrame().locator("#stripes");
    const old = (await live.getAttribute("src"))!;
    const box = (await live.boundingBox())!;
    const time = page.getByRole("button", { name: /^Current time/ });
    const seek = async (digits: string) => {
      await time.click();
      const input = page.getByRole("textbox", {
        name: "Go to time",
        exact: true,
      });
      await input.pressSequentially(digits);
      await input.press("Enter");
    };
    await expect(
      live.contentFrame().locator("canvas[data-cutroom-video-hold]"),
    ).toHaveCount(1);
    await seek("00000200");
    await expect(stripes).toHaveAttribute("data-frame", "120");
    const play = page.getByRole("button", {
      name: "Play",
      exact: true,
    });
    await play.click();
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(async () => Number(await stripes.getAttribute("data-frame")))
      .toBeGreaterThan(125);

    const reveal = await page.evaluateHandle(() => {
      const live = () => document.querySelector("iframe[data-live]");
      const outgoing = live();
      const mark = { at: 0 };
      const observer = new MutationObserver(() => {
        if (!live() || live() === outgoing) return;
        mark.at = Date.now() / 1000;
        observer.disconnect();
      });
      observer.observe(document.querySelector(".edit-stage")!, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-live"],
      });
      return mark;
    });
    const session = await page.context().newCDPSession(page);
    const shots: { data: string; metadata: { timestamp?: number } }[] = [];
    session.on("Page.screencastFrame", (shot) => {
      shots.push(shot);
      void session
        .send("Page.screencastFrameAck", {
          sessionId: shot.sessionId,
        })
        .catch(() => {});
    });
    await session.send("Page.startScreencast", {
      format: "png",
      everyNthFrame: 1,
    });
    try {
      await writeFile(stylesheet, "#stripes{background:#188155}");
      if (holdActivation) {
        await expect(page.locator("html")).toHaveAttribute(
          "data-activation-held",
        );
        const heldAt = Number(await stripes.getAttribute("data-frame"));
        await expect
          .poll(async () => Number(await stripes.getAttribute("data-frame")))
          .toBeGreaterThan(heldAt + 25);
        await expect(live).toHaveAttribute("src", old);
        await page.evaluate(() =>
          dispatchEvent(new Event("release-activation")),
        );
      }
      await expect(live).not.toHaveAttribute("src", old);
      await waitForPreview(page);
      await expect(
        live.contentFrame().locator("canvas[data-cutroom-video-hold]"),
      ).toHaveCount(0);
      const first = Number(await stripes.getAttribute("data-frame"));
      await expect
        .poll(async () => Number(await stripes.getAttribute("data-frame")))
        .toBeGreaterThan(first + 12);
      await expect(play).toHaveAttribute("aria-pressed", "true");
    } finally {
      await session.send("Page.stopScreencast");
      await session.detach();
    }

    const { at } = await reveal.jsonValue();
    await reveal.dispose();
    const nearReveal = shots.filter(
      ({ metadata }) =>
        metadata.timestamp !== undefined &&
        metadata.timestamp >= at - 0.6 &&
        metadata.timestamp <= at + 1.5,
    );
    const samples = await page.evaluate(
      async ({ box, shots }) => {
        const row = document.createElement("canvas");
        row.width = Math.ceil(box.width);
        row.height = 2;
        const canvas = row.getContext("2d", { willReadFrequently: true })!;
        const frames = [];
        for (const [shot, { data, metadata }] of shots.entries()) {
          const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          const image = await createImageBitmap(
            new Blob([bytes], { type: "image/png" }),
          );
          canvas.drawImage(
            image,
            Math.round(box.x),
            Math.round(box.y + box.height / 2),
            row.width,
            1,
            0,
            0,
            row.width,
            1,
          );
          canvas.drawImage(
            image,
            Math.round(box.x),
            Math.round(box.y + (box.height * 290) / 360),
            row.width,
            1,
            0,
            1,
            row.width,
            1,
          );
          image.close();
          const pixels = canvas.getImageData(0, 0, row.width, 1).data;
          const pixel = (x: number) => Math.round((x * box.width) / 640) * 4;
          const marker = pixel(80);
          const red = pixels[marker],
            green = pixels[marker + 1];
          if (!(red === 154 && green === 35) && !(red === 24 && green === 129))
            continue;
          let frame = 0;
          for (let bit = 0; bit < 12; bit++) {
            if (pixels[pixel(128 + bit * 32 + 14)]! > 245) frame |= 1 << bit;
          }
          const footage = canvas.getImageData(0, 1, row.width, 1).data;
          let sourceFrame: number | null = null;
          if (footage[pixel(494)]! > 225) {
            sourceFrame = 0;
            for (let bit = 0; bit < 11; bit++) {
              if (footage[pixel(128 + bit * 32 + 14)]! > 225)
                sourceFrame |= 1 << bit;
            }
          }
          frames.push({
            shot,
            frame,
            sourceFrame,
            revised: green === 129,
            at: metadata.timestamp ?? 0,
          });
        }
        return frames.sort((a, b) => a.at - b.at);
      },
      { box, shots: nearReveal },
    );
    const trace = info.outputPath("painted-frames.json");
    await writeFile(trace, JSON.stringify(samples, null, 2));
    await info.attach("painted frames", {
      path: trace,
      contentType: "application/json",
    });
    const cut = samples.findIndex((frame) => frame.revised);
    expect(cut).toBeGreaterThan(0);
    const lastOld = samples
      .slice(0, cut)
      .findLast((frame) => frame.sourceFrame !== null);
    expect(lastOld, "last outgoing footage sample").toBeDefined();
    const revised = samples.slice(cut);
    const failure = revised.find((frame, index) => {
      const previous = revised[index - 1] ?? lastOld!;
      return (
        !frame.revised ||
        frame.sourceFrame === null ||
        frame.sourceFrame < (previous.sourceFrame ?? 0) ||
        frame.frame < previous.frame
      );
    });
    for (const [label, frame] of [
      ["last old", lastOld!],
      ["first revised", revised[0]!],
      ["first wrong", failure],
    ] as const) {
      if (frame)
        await info.attach(label, {
          body: Buffer.from(nearReveal[frame.shot]!.data, "base64"),
          contentType: "image/png",
        });
    }
    expect(
      failure,
      "the revised picture keeps its footage and never rewinds",
    ).toBeUndefined();
    expect(revised.at(-1)?.sourceFrame).toBeGreaterThan(
      revised[0]!.sourceFrame!,
    );
    expect(revised.at(-1)?.frame).toBeGreaterThan(revised[0]!.frame);
    if (holdActivation) {
      // Play after a real backward seek must use the new seek, including when
      // this document used to own a newer handoff frame.
      await seek("00000100");
      await expect(stripes).toHaveAttribute("data-frame", "60");
      const held = live.contentFrame().locator("[data-cutroom-video-hold]");
      await expect(held).toHaveCount(1);
      await play.click();
      await expect(held).toHaveCount(0);
      await expect
        .poll(async () => Number(await stripes.getAttribute("data-frame")))
        .toBeGreaterThan(60);
    }
  });
}

test("a reload during Play brings the new preview in at the monitor volume", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Monitor level", width: 640, height: 360, duration: 20 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=20",
    "-f",
    "lavfi",
    "-i",
    "sine=f=330:d=20",
    "-c:v",
    "libvpx-vp9",
    "-threads",
    "2",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    "-c:a",
    "libopus",
    join(project.path, "footage.webm"),
  ]);
  const stylesheet = join(project.path, "color.css");
  await writeFile(stylesheet, "main{background:red}");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html>
<link rel="stylesheet" href="color.css">
<body style="margin:0">
<main data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="20">
  <video src="footage.webm" style="width:320px;height:180px" data-start="0" data-duration="20" data-track-index="0"></video>
</main>`,
  );
  await page.addInitScript(() => {
    if (window === window.top) {
      localStorage.setItem("cutroom.footagePipeline", "false");
      return;
    }
    const sound: { action: string; volume?: number; muted?: boolean }[] = [];
    Reflect.set(window, "cutroomSound", sound);
    addEventListener(
      "message",
      ({ data }) => {
        if (
          data?.source === "cutroom-viewer" &&
          (data.action === "volume" || data.action === "mute")
        )
          sound.push({
            action: data.action,
            volume: data.volume,
            muted: data.muted,
          });
      },
      true,
    );
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);

  // The monitor level is set from the fullscreen controls.
  await page.keyboard.press("KeyP");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);
  await page.mouse.move(600, 400);
  await page.mouse.move(640, 420);
  const controls = page.locator(".edit-viewer > .fs-controls");
  await expect(controls).toHaveAttribute("data-visible");
  const bar = controls.locator(".fs-bar");
  await bar.getByRole("button", { name: "Mute", exact: true }).hover();
  const slider = bar.getByRole("slider", { name: "Monitor volume" });
  await slider.fill("20");
  await slider.blur();
  await page.keyboard.press("KeyP");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);

  const live = page.locator("iframe[data-live]");
  const old = await live.getAttribute("src");
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  const video = live.contentFrame().locator("video");
  await expect
    .poll(() =>
      video.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0.5);

  await writeFile(stylesheet, "main{background:green}");
  await expect(live).not.toHaveAttribute("src", old!);
  await waitForPreview(page);
  await expect(play).toHaveAttribute("aria-pressed", "true");
  const sound = await live
    .contentFrame()
    .locator("main")
    .evaluate(
      () =>
        Reflect.get(window, "cutroomSound") as {
          action: string;
          volume?: number;
          muted?: boolean;
        }[],
    );
  const unmuted = sound.findIndex(
    ({ action, muted }) => action === "mute" && muted === false,
  );
  expect(unmuted, JSON.stringify(sound)).toBeGreaterThan(-1);
  // A new preview starts at full volume. It must hear the monitor level before its sound comes on.
  expect(
    sound.slice(0, unmuted).findLast(({ action }) => action === "volume")
      ?.volume,
    JSON.stringify(sound),
  ).toBe(0.2);
});
