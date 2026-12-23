import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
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

test("a reload during Play waits only for the sound it moves, and Pause ends that wait", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Settling sound", width: 640, height: 360, duration: 30 },
      })
    ).json(),
  );
  for (const [name, seconds] of [
    ["bed", 30],
    ["later", 5],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
      join(project.path, `${name}.wav`),
    ]);
  const stylesheet = join(project.path, "look.css");
  await writeFile(stylesheet, "#look{background:#9a2338}");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><link rel="stylesheet" href="look.css">
    <style>body{margin:0} #look{position:absolute;inset:0}</style>
    <main data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="30">
      <div id="look" class="clip" data-start="0" data-duration="30" data-track-index="0"></div>
      <audio id="bed" data-start="0" data-duration="30" data-track-index="1" src="bed.wav"></audio>
      <audio id="later" data-start="20" data-duration="5" data-track-index="2" src="later.wav"></audio>
    </main>`,
  );
  await page.addInitScript(() => {
    if (window === window.top) {
      addEventListener("message", ({ data }) => {
        if (data?.settleRequested === true)
          document.documentElement.dataset.settleRequested = "";
      });
      return;
    }
    // Hold one sound in its first seek in each replacement document: one still to come,
    // then the one playing at the handoff.
    const stuck = { "2": "later", "3": "bed" }[
      new URL(location.href).searchParams.get("v") ?? ""
    ];
    if (!stuck) return;
    addEventListener("DOMContentLoaded", () => {
      const audio = document.getElementById(stuck);
      if (audio)
        Object.defineProperty(audio, "seeking", {
          configurable: true,
          get: () => true,
        });
    });
    addEventListener(
      "message",
      ({ data }) => {
        if (data?.source === "cutroom-viewer" && data.action === "settle-audio")
          parent.postMessage({ settleRequested: true }, "*");
      },
      true,
    );
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const live = page.locator("iframe[data-live]");
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");

  // A request times out after ten seconds, so a takeover within eight did not wait for the
  // clip at 20 s.
  const first = (await live.getAttribute("src"))!;
  await writeFile(stylesheet, "#look{background:#188155}");
  await expect(live).not.toHaveAttribute("src", first, { timeout: 8_000 });
  await waitForPreview(page);
  await expect(play).toHaveAttribute("aria-pressed", "true");

  const second = (await live.getAttribute("src"))!;
  await page.evaluate(() => {
    delete document.documentElement.dataset.settleRequested;
  });
  await writeFile(stylesheet, "#look{background:#3a4fb0}");
  await expect(page.locator("html")).toHaveAttribute("data-settle-requested");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(live).not.toHaveAttribute("src", second, { timeout: 4_000 });
  await expect(live.contentFrame().locator("#look")).toHaveCSS(
    "background-color",
    "rgb(58, 79, 176)",
  );
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("an image replaced during Play still reaches the preview when a fader moves before its page loads", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Replaced still", width: 320, height: 240, duration: 8 },
      })
    ).json(),
  );
  const still = (fill: string) =>
    writeFile(
      join(project.path, "still.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="${fill}"/></svg>`,
    );
  await still("red");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=8",
    join(project.path, "tone.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body style="margin:0"><main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-duration="8" data-fps="30"><img id="still" class="clip" src="still.svg" data-start="0" data-duration="8" data-track-index="0" style="position:absolute;inset:0;width:320px;height:240px"><audio id="tone" src="tone.wav" data-start="0" data-duration="8" data-track-index="1"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const fader = async (volume: number) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "setTrack", index: 1, volume }],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await fader(0.8);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const blue = async () => {
    // The live page can be swapped mid-screenshot; the next poll reads the new one.
    const shot = await page
      .locator("iframe[data-live]")
      .screenshot()
      .catch(() => null);
    if (!shot) return 0;
    const [red, , blue] = await sharp(shot)
      .resize(1, 1)
      .removeAlpha()
      .raw()
      .toBuffer();
    return blue! - red!;
  };
  await expect.poll(blue).toBeLessThan(-160);
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Space");
  await expect(page.locator(".edit-timecode button")).not.toHaveText(
    "00:00:00:00",
  );
  // The replaced image's page downloads slowly, so the fader moves before it loads.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(
    (url) =>
      (url.pathname.endsWith("/isolated-preview") ||
        url.pathname.endsWith("/preview")) &&
      url.searchParams.has("document"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await still("blue");
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-handoff",
    "loading",
  );
  await fader(0.5);
  // The fader reached the editor, so the viewer has seen it before the page arrives.
  await expect(page.getByText("-6.0", { exact: true })).toBeVisible();
  release();
  await expect.poll(blue, { timeout: 15_000 }).toBeGreaterThan(160);
});
