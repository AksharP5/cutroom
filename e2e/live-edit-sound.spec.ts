import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import type { APIRequestContext, Page } from "@playwright/test";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test.use({ viewport: { width: 1280, height: 840 } });

interface Heard {
  page: string;
  at: number;
  time: number;
  source: number;
  maxStep: number;
  leak: boolean;
  afterStall: boolean;
  /** Where in the footage the one video HyperFrames shows is, or null without exactly one. */
  picture: number | null;
}

/**
 * Opens five cuts of one tone at 3 s and never lets a second preview page load, so only the page
 * that plays can take an edit.
 */
async function open(
  page: Page,
  request: APIRequestContext,
  {
    gpu = true,
    speeds = false,
    voiceover = false,
    silentCopy = false,
    delayLast = false,
    isolated,
    busyAt,
    ntsc = false,
    sampleRate = 48_000,
  }: {
    gpu?: boolean;
    speeds?: boolean;
    voiceover?: boolean;
    silentCopy?: boolean;
    delayLast?: boolean;
    isolated?: "clip b" | "before d" | "from d";
    busyAt?: number;
    ntsc?: boolean;
    sampleRate?: number;
  } = {},
) {
  // The tone climbs 100 Hz each second, so what the speakers get names the source it came from.
  const silentChannel = isolated && (isolated === "from d" ? "right" : "left");
  const playback = { gpu, silentChannel, busyAt };
  await page.addInitScript(({ gpu, silentChannel, busyAt }) => {
    if (window === window.top) {
      localStorage.setItem("cutroom.footagePipeline", String(gpu));
      const heard: object[] = [];
      Object.assign(window, { heard });
      addEventListener("message", ({ data, source }) => {
        const frame = [...document.querySelectorAll("iframe")].find(
          (frame) => frame.contentWindow === source,
        );
        if (frame && data?.heardSource !== undefined)
          heard.push({
            page: new URL(frame.src).searchParams.get("v"),
            at: performance.now(),
            time: data.time,
            source: data.heardSource,
            maxStep: data.maxStep,
            leak: data.leak,
            afterStall: data.afterStall,
            picture: data.picture,
          });
      });
      return;
    }
    const taps: { tap: AnalyserNode; probe?: AnalyserNode }[] = [];
    const samples = new Float32Array(16384);
    const connect = AudioNode.prototype.connect as (
      this: AudioNode,
      ...args: unknown[]
    ) => unknown;
    AudioNode.prototype.connect = function (
      this: AudioNode,
      ...args: unknown[]
    ) {
      if (args[0] === this.context.destination) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 4096;
        tap.smoothingTimeConstant = 0;
        connect.call(this, tap);
        // A short burst of the old sound can hide under the main tone's frequency peak.
        if (silentChannel) {
          const channels = this.context.createChannelSplitter(2);
          const probe = this.context.createAnalyser();
          probe.fftSize = samples.length;
          connect.call(this, channels);
          channels.connect(probe, silentChannel === "left" ? 0 : 1);
          Object.assign(window, { cutChannel: probe });
          taps.push({ tap, probe });
        } else taps.push({ tap });
      }
      return connect.call(this, ...args);
    } as typeof AudioNode.prototype.connect;
    const levels = new Float32Array(2048);
    const waveform = new Float32Array(4096);
    setInterval(() => {
      const player = (
        window as unknown as {
          __player?: { getTime(): number; isPlaying(): boolean };
        }
      ).__player;
      if (!player?.isPlaying()) return;
      const time = player.getTime();
      const afterStall =
        busyAt !== undefined && time >= busyAt - 0.1 && time < busyAt;
      if (afterStall) {
        // Leave the page busy through the cut. On return the analyser holds
        // only the last 85 ms, all from after the cut.
        busyAt = undefined;
        const until = performance.now() + 200;
        while (performance.now() < until);
      }
      const shown = [...document.querySelectorAll("video")].filter(
        (video) =>
          getComputedStyle(video).visibility !== "hidden" &&
          // A piece a cut just added has no picture to show yet.
          video.videoWidth > 0 &&
          // The next video paints behind a mask before its cut.
          !video.hasAttribute("data-hf-paints-early"),
      );
      const picture = shown.length === 1 ? shown[0]!.currentTime : null;
      for (const { tap, probe } of taps) {
        probe?.getFloatTimeDomainData(samples);
        tap.getFloatFrequencyData(levels);
        const peak = levels.indexOf(Math.max(...levels));
        if (levels[peak]! < -60) continue;
        const hertz = (peak * tap.context.sampleRate) / tap.fftSize;
        tap.getFloatTimeDomainData(waveform);
        let maxStep = 0;
        for (let i = 1; i < waveform.length; i++)
          maxStep = Math.max(
            maxStep,
            Math.abs(waveform[i]! - waveform[i - 1]!),
          );
        parent.postMessage(
          {
            heardSource: (hertz - 400) / 100,
            maxStep,
            picture,
            time: player.getTime(),
            afterStall,
            leak: !!probe && samples.some((value) => Math.abs(value) > 1e-6),
          },
          "*",
        );
      }
    }, 50);
  }, playback);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Live edit sound", width: 640, height: 360 },
      })
    ).json(),
  );
  const fps = ntsc ? "30000/1001" : "30";
  // Keep the same frame numbers on both clocks.
  const time = (seconds: number) => (ntsc ? (seconds * 1001) / 1000 : seconds);
  // Cosine makes the first removed sample nonzero, even at a whole second.
  const tone = "0.4*cos(2*PI*(400*t+50*t*t))";
  const left =
    isolated === "clip b"
      ? `gte(t\\,${time(8)})*lt(t\\,${time(11)})`
      : `lt(t\\,${time(14)})`;
  const signal = isolated ? `${tone}*${left}|${tone}*not(${left})` : tone;
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi"],
    ...["-i", `testsrc2=s=320x180:r=${fps}:d=${time(40)}`, "-f", "lavfi"],
    ...["-i", `aevalsrc=${signal}:s=${sampleRate}:d=${time(40)}`],
    ...["-map", "0:v", "-c:v", "libx264", "-preset", "ultrafast"],
    ...["-pix_fmt", "yuv420p", join(project.path, "picture.mp4")],
    ...["-map", "1:a", join(project.path, "tone.wav")],
  ]);
  const copy = silentCopy
    ? '<audio id="scratch" src="tone.wav" data-start="0" data-duration="8" data-media-start="0" data-track-index="2" data-volume="0"></audio>'
    : "";
  const cuts = [
    ["a", 0, 8],
    ["b", 8, 3],
    ["c", 11, 3],
    ["d", 14, 3],
    ["e", 17, 23],
  ] as const;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>body{margin:0}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="${fps}" data-duration="${time(40)}">${cuts
      .map(([id, at, length]) => {
        const start = time(at);
        const duration = time(length);
        const effect =
          id === "e" && delayLast
            ? ` data-fx-chain='{"version":1,"nodes":[{"id":"echo","type":"delay","params":{"time":1200,"mix":1,"feedback":0.01}}]}'`
            : "";
        return `<video id="${id}" class="clip" muted src="picture.mp4" style="position:absolute;inset:0;width:100%;height:100%" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="0" data-link="${id}"></video><audio id="${id}-sound"${effect} ${voiceover ? 'data-cutroom-kind="voiceover"' : ""} src="tone.wav" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="1" data-link="${id}"></audio>`;
      })
      .join(
        "",
      )}${copy}${speeds ? `<audio id="fast" src="tone.wav" data-start="30" data-duration="4" data-media-start="2" data-track-index="2" data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":1,"v":1},{"t":3,"v":2}]}]}'></audio>` : ""}</main></body></html>`,
  );
  /** Applies commands as an agent does. */
  const edit = async (...commands: object[]) => {
    const base = `/api/cutroom/projects/${project.id}`;
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
    const edited = await request.post(`${base}/commands`, {
      data: { expectedRevision: revision, commands },
    });
    expect(edited.ok(), await edited.text()).toBe(true);
  };
  // The first edit gives a hand-written file its track styles, which needs a page of its own.
  if (!gpu) await edit({ type: "trim", clipId: "e", edge: "end", to: 1190 });
  await page.goto(`/#project/${project.id}`);
  // A page that opens before its speed changes are prepared is replaced once they are.
  await waitForPreview(page, { timing: true });
  // Every later page stays away, so only the playing page can take the edit.
  let laterPages = 0;
  const documents = /\/isolated-preview\?v=\d+&document=/;
  await page.route(documents, (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    laterPages += 1;
  });
  if (gpu)
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
  const seek = async (digits: string) => {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(digits);
    await page.keyboard.press("Enter");
  };
  await seek("00000300");
  const heard = () =>
    page.evaluate(() => (window as unknown as { heard: Heard[] }).heard);
  const lastTime = async () => (await heard()).at(-1)?.time ?? 0;
  return {
    seek,
    heard,
    edit,
    laterPages: () => laterPages,
    allowPages: () => page.unroute(documents),
    /** Cuts 5 s to 6 s out of the first sound as an agent does, which leaves a new piece at 5 s. */
    cutInside: () =>
      edit({ type: "removeRange", from: 150, to: 180, ripple: true }),
    /** Holds back every read of the sound file from now until the returned function runs. */
    async holdSound() {
      const held = Promise.withResolvers<void>();
      await page.route("**/tone.wav", async (route) => {
        await held.promise;
        await route.continue().catch(() => {});
      });
      return held.resolve;
    },
    select: async (id: string) => {
      await page.locator(`[data-clip="${id}"]`).click();
      await page
        .locator(`[data-clip="${id}-sound"]`)
        .click({ modifiers: ["Shift"] });
    },
    playPast: (time: number) =>
      expect.poll(lastTime, { timeout: 30_000 }).toBeGreaterThan(time),
    /** What is heard from `wait` ms from now, for at least ten readings. */
    async next(wait: number) {
      const from = (await page.evaluate(() => performance.now())) + wait;
      const later = async () => (await heard()).filter(({ at }) => at > from);
      await expect
        .poll(async () => (await later()).length, { timeout: 15_000 })
        .toBeGreaterThan(10);
      return later();
    },
  };
}
/** Readings whose source is not what `shift` says plays there. */
const misplaced = (samples: Heard[], shift: (time: number) => number) =>
  samples.filter(
    ({ time, source }) => Math.abs(source - time - shift(time)) > 0.3,
  );

test("a ripple delete during Play leaves its sound out before a new preview arrives, and Undo brings it back", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { select, heard, playPast, next } = await open(page, request, {
    isolated: "clip b",
  });
  await select("b");
  await page.keyboard.press("Space");
  await playPast(3.2);
  const soundReads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname.endsWith("/isolated-preview") &&
      url.searchParams.has("cutroom-sound-timing")
    )
      soundReads.push(url.href);
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  const reloaded = await page
    .frameLocator("iframe[data-live]")
    .locator("#b-sound")
    .evaluateHandle((clip) => {
      const events: string[] = [];
      clip.addEventListener("seeking", () => events.push(clip.id));
      return events;
    });
  try {
    await page.keyboard.press("Delete");
    await playPast(8.5);
    expect(await reloaded.jsonValue(), "the deleted sound stays idle").toEqual(
      [],
    );
  } finally {
    save.resolve();
    await reloaded.dispose();
  }
  await playPast(10);
  expect(soundReads.length).toBeLessThanOrEqual(1);
  const edited = await heard();
  expect(
    edited.filter(({ leak }) => leak),
    "the deleted clip is never heard",
  ).toEqual([]);
  expect(
    misplaced(
      edited.filter(({ time }) => time > 8.3),
      () => 3,
    ),
    "what follows it plays at its new place",
  ).toEqual([]);

  await page.keyboard.press("Control+z");
  expect(
    misplaced(await next(2_000), () => 0),
    "sound follows the restored edit",
  ).toEqual([]);
  expect(new Set((await heard()).map((sample) => sample.page))).toEqual(
    new Set(["1"]),
  );
});

test("a playing clip keeps its echo through a ripple save and the next preview", async ({
  page,
  request,
}) => {
  const { select, seek, heard, playPast, next, allowPages } = await open(
    page,
    request,
    {
      delayLast: true,
    },
  );
  await allowPages();
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  try {
    await select("b");
    await seek("00001800");
    await page.keyboard.press("Delete");
    await page.keyboard.press("l");
    await playPast(20);
  } finally {
    save.resolve();
  }
  await expect(
    page.frameLocator("iframe[data-live]").locator("#e-sound"),
  ).toHaveAttribute("data-start", "14");
  await expect
    .poll(async () => new Set((await heard()).map((s) => s.page)).size)
    .toBe(2);
  await next(0);
  await page.keyboard.press("k");
  const edited = (await heard()).filter(({ time }) => time > 19.6);
  // Three seconds cut, heard through a 1.2 second delay. Rebuilding the
  // effect at save leaves a full delay's worth of silence in the output.
  expect(misplaced(edited, () => 1.8)).toEqual([]);
  const intervals = edited
    .slice(1)
    .map(({ time }, index) => time - edited[index]!.time);
  expect(Math.max(...intervals)).toBeLessThan(0.8);
});

test("a ripple delete behind the playhead moves the sound during Play, and Undo moves it back", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { select, seek, heard, playPast, next } = await open(page, request);
  await select("b");
  await seek("00001130");
  await page.keyboard.press("Space");
  await playPast(11.7);
  await page.keyboard.press("Delete");
  const moved = await next(4_000);
  expect(
    misplaced(moved, () => 3),
    "sound follows the picture to its new place",
  ).toEqual([]);

  await page.keyboard.press("Control+z");
  const restored = await next(3_000);
  expect(
    misplaced(restored, () => 0),
    "sound follows the restored edit",
  ).toEqual([]);
  const [first, last] = [(await heard())[0]!, restored.at(-1)!];
  expect(
    (last.at - first.at) / 1000 - (last.time - first.time),
    "playback never stops to wait for the sound",
  ).toBeLessThan(0.4);
  expect(new Set((await heard()).map((sample) => sample.page))).toEqual(
    new Set(["1"]),
  );
});

for (const refused of [false, true])
  test(`quick deletes behind the playhead leave no sound playing unheard${refused ? " when the page cannot take them" : ""}`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => {
      const played = new Set<HTMLMediaElement>();
      Object.assign(window, { played });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        played.add(this);
        return play.call(this);
      };
    });
    const { select, seek, playPast, next } = await open(page, request);
    const preview = page.frameLocator("iframe[data-live]").locator("body");
    if (refused)
      await preview.evaluate(() => {
        const { __hf } = window as unknown as {
          __hf: { joinSounds: () => boolean };
        };
        __hf.joinSounds = () => false;
      });
    await select("b");
    await seek("00001710");
    await page.keyboard.press("Space");
    await playPast(17.5);
    await page.keyboard.press("Delete");
    for (const id of ["c", "d"]) {
      await select(id);
      await page.keyboard.press("Delete");
    }
    // Even a page that cannot adopt the edit must play the new sound while its replacement loads.
    const samples = await next(500);
    expect(samples[0]!.time).toBeLessThan(21);
    expect(misplaced(samples, () => 9)).toEqual([]);
    const detached = () =>
      preview.evaluate(() =>
        [
          ...(window as unknown as { played: Set<HTMLMediaElement> }).played,
        ].flatMap((sound) =>
          sound.isConnected || sound.paused ? [] : [sound.outerHTML],
        ),
      );
    // A refused page can keep only the sound we hear. Pause must release that one too.
    await expect
      .poll(async () => (await detached()).length)
      .toBeLessThanOrEqual(refused ? 1 : 0);
    await page.keyboard.press("k");
    await expect.poll(detached).toEqual([]);
  });

for (const key of ["l", "/", "Space"]) {
  test(`${key} starts with the edited sound before a ripple delete saves`, async ({
    page,
    request,
  }) => {
    const { select, seek, heard, next, playPast } = await open(page, request, {
      isolated: key === "Space" ? "before d" : undefined,
    });
    const save = Promise.withResolvers<void>();
    await page.route("**/commands", async (route) => {
      await save.promise;
      await route.continue();
    });
    try {
      await select("b");
      await seek("00001200");
      await page.keyboard.press("Delete");
      await page.keyboard.press(key);
      // No sample from the old mix, even the very first one. Play Around begins at 10 s.
      await next(0);
      if (key === "l") {
        // The save can take longer than the preview's eight seconds of upcoming audio.
        await playPast(21);
        const samples = await heard();
        expect(samples.some(({ time }) => time > 18 && time < 20)).toBe(true);
      }
      expect(misplaced(await heard(), () => 3)).toEqual([]);
    } finally {
      save.resolve();
    }
    if (key === "Space") {
      // The saved mix replaces the temporary one while the old playhead is still before 14 s.
      await expect(
        page.frameLocator("iframe[data-live]").locator("#d-sound"),
      ).toHaveAttribute("data-start", "11");
      await next(100);
      expect((await heard()).some((sample) => sample.leak)).toBe(false);
    }
    await page.keyboard.press("k");
  });
}

for (const { saved, sampleRate, ntsc } of [
  { saved: "before", sampleRate: 48_000 },
  // At 30000/1001, frame 330 is 11.011 s. Dividing by a rounded rate misses the cue.
  { saved: "after", sampleRate: 48_000, ntsc: true },
  { saved: "after", sampleRate: 44_100 },
]) {
  test(`Undo plays the restored ${sampleRate / 1000} kHz WAV when the save finishes ${saved} the cut`, async ({
    page,
    request,
  }) => {
    const { select, seek, playPast, heard, allowPages } = await open(
      page,
      request,
      {
        isolated: "from d",
        busyAt: ntsc ? 11.011 : 11,
        sampleRate,
        ntsc,
      },
    );
    await allowPages();
    await select("c");
    await page.keyboard.press("Delete");
    const preview = page.frameLocator("iframe[data-live]");
    if (sampleRate === 48_000) {
      // One WAV plays the saved edit, jumping from the end of b to the start of d.
      await expect(preview.locator("#a-sound")).toHaveJSProperty(
        "duration",
        ntsc ? 37.037 : 37,
      );
    } else {
      // Other sample rates play each clip separately.
      await expect(preview.locator("#d-sound")).toHaveAttribute(
        "data-start",
        "11",
      );
    }
    await seek("00001015");
    const save = Promise.withResolvers<void>();
    await page.route("**/history/undo", async (route) => {
      await save.promise;
      await route.continue();
    });
    try {
      await page.keyboard.press("Control+z");
      await page.keyboard.press("l");
      if (saved === "before") {
        await playPast(10.5);
        save.resolve();
      }
      await playPast(12);
      const restored = (await heard()).filter(({ time }) => time < 13.5);
      expect(restored.some(({ time }) => time > 11.5)).toBe(true);
      expect(misplaced(restored, () => 0)).toEqual([]);
      expect(restored.some(({ afterStall }) => afterStall)).toBe(true);
      expect(restored.some(({ leak }) => leak)).toBe(false);
    } finally {
      save.resolve();
    }
  });
}

test("without GPU playback a new start waits for the cut, even after the normal one-second wait", async ({
  page,
  request,
}) => {
  const { select, seek, heard, next } = await open(page, request, {
    gpu: false,
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  try {
    await select("b");
    await seek("00001200");
    await page.keyboard.press("Delete");
    await page.keyboard.press("Space");
    await page.waitForTimeout(1500);
    expect(await heard()).toEqual([]);
  } finally {
    save.resolve();
  }
  await next(0);
  expect(misplaced(await heard(), () => 3)).toEqual([]);
});

test("without GPU playback a ripple delete during Play resumes with the right audio even if the file event is lost", async ({
  page,
  request,
}) => {
  await page.routeWebSocket(/\/projects\/[^/]+\/events\?/, (client) => {
    const server = client.connectToServer();
    server.onMessage((data) => {
      if (typeof data === "string" && data.includes("event: file-change"))
        return;
      client.send(data);
    });
  });
  const { select, seek, heard, playPast } = await open(page, request, {
    gpu: false,
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  await select("b");
  await seek("00000600");
  await page.keyboard.press("Space");
  await playPast(6.2);
  const sceneReads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("cutroom-scene-timing="))
      sceneReads.push(request.url());
  });
  try {
    await page.keyboard.press("Delete");
    const play = page.getByRole("button", { name: "Play", exact: true });
    await expect(play).toHaveAttribute("aria-busy", "true");
    await expect(play).toHaveAttribute("aria-pressed", "false");
  } finally {
    save.resolve();
  }
  await playPast(9);
  expect(sceneReads).toEqual([]);
  const samples = await heard();
  expect(samples.filter(({ source }) => source > 8.2 && source < 10.8)).toEqual(
    [],
  );
  const after = samples.filter(({ time }) => time > 8.3);
  expect(after.length).toBeGreaterThan(0);
  expect(misplaced(after, () => 3)).toEqual([]);
});

test("cutting a later clip leaves the current voiceover audible during the save", async ({
  page,
  request,
}) => {
  const { select, playPast, next } = await open(page, request, {
    voiceover: true,
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  try {
    await select("e");
    await page.keyboard.press("Space");
    await playPast(3.3);
    await page.keyboard.press("Delete");
    const samples = await next(200);
    expect(samples[0]!.time).toBeLessThan(8);
    expect(misplaced(samples, () => 0)).toEqual([]);
  } finally {
    save.resolve();
  }
});

test("a cut during Play is heard at once, however long the save takes", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { select, seek, heard, playPast, next } = await open(page, request, {
    isolated: "clip b",
  });
  await page.route("**/commands", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.continue();
  });
  await select("b");
  await seek("00000815");
  await page.keyboard.press("Space");
  await playPast(8.8);
  const removal = await page
    .frameLocator("iframe[data-live]")
    .locator("#b-sound")
    .evaluateHandle(() => {
      const { __hf, cutChannel } = window as unknown as {
        __hf: { silenceSounds: (clips: ReadonlySet<HTMLMediaElement>) => void };
        cutChannel: AnalyserNode;
      };
      const silence = __hf.silenceSounds;
      const result = Promise.withResolvers<number>();
      __hf.silenceSounds = (clips) => {
        if (!clips.size) return silence(clips);
        __hf.silenceSounds = silence;
        const { context, fftSize } = cutChannel;
        const start = context.currentTime;
        silence(clips);
        // Only b is in the left channel. Read its last sample against the
        // audio clock, including the time before the next clip starts.
        setTimeout(() => {
          const samples = new Float32Array(fftSize);
          cutChannel.getFloatTimeDomainData(samples);
          const elapsed = context.currentTime - start;
          const last = samples.findLastIndex((v) => Math.abs(v) > 1e-6);
          result.resolve(elapsed - (fftSize - last - 1) / context.sampleRate);
        }, 100);
      };
      return { lastSample: result.promise };
    });
  const cut = await page.evaluate(() => performance.now());
  await page.keyboard.press("Delete");
  const tail = await removal.evaluate(({ lastSample }) => lastSample);
  await removal.dispose();
  expect(tail).toBeGreaterThan(-1 / 60);
  expect(tail).toBeLessThan(1 / 60);
  const edited = await next(2_500);
  expect(misplaced(edited, () => 3)).toEqual([]);
  // A reading covers the 85 ms before it.
  const late = (await heard()).filter(({ at }) => at > cut + 200);
  expect(
    misplaced(late, () => 3),
    "the cut clip is not heard",
  ).toEqual([]);
  expect(
    late.filter(({ at }) => at < cut + 1_400).length,
    "what follows the cut is heard before the save",
  ).toBeGreaterThan(5);
});

test("clearing the timeline stops the sound even while the editor is busy drawing", async ({
  page,
  request,
}) => {
  const { select, seek, playPast } = await open(page, request, {
    isolated: "clip b",
  });
  const hold = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await hold.promise;
    await route.continue();
  });
  await select("b");
  await page.keyboard.press("Control+a");
  await seek("00000815");
  await page.keyboard.press("Space");
  await playPast(8.8);

  const saved = page.waitForResponse("**/commands");
  const sound = page.frameLocator("iframe[data-live]").locator("#b-sound");
  const read = () =>
    sound.evaluate(() => {
      const { cutChannel } = window as unknown as { cutChannel: AnalyserNode };
      const samples = new Float32Array(cutChannel.fftSize);
      cutChannel.getFloatTimeDomainData(samples);
      return {
        audible: samples.some((sample) => Math.abs(sample) > 1e-6),
        windowMs: (1000 * samples.length) / cutChannel.context.sampleRate,
      };
    });
  try {
    const before = await read();
    expect(before.audible).toBe(true);
    await page.evaluate((ms) => {
      // Hold the editor past the analyser's whole window after Delete takes effect.
      window.addEventListener(
        "keydown",
        () => {
          const until = performance.now() + ms;
          while (performance.now() < until);
        },
        { once: true },
      );
    }, before.windowMs + 250);
    await page.keyboard.press("Delete");
    expect((await read()).audible).toBe(false);
  } finally {
    hold.resolve();
  }
  expect((await saved).ok()).toBe(true);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(0);
});

test("Alt+D silences a playing clip and brings it back in sync before either edit saves", async ({
  page,
  request,
}) => {
  const { select, playPast, heard, next } = await open(page, request, {
    silentCopy: true,
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  try {
    await select("a");
    await page.keyboard.press("Space");
    await playPast(3.2);
    await page.keyboard.press("Alt+d");
    const off = await page.evaluate(() => performance.now());
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => performance.now())) -
          (await heard()).at(-1)!.at,
      )
      .toBeGreaterThan(500);
    // The analyser includes up to 85 ms of sound from before the switch.
    expect((await heard()).filter(({ at }) => at > off + 200)).toEqual([]);

    await page.keyboard.press("Alt+d");
    const back = await next(0);
    expect(back[0]!.time).toBeLessThan(8);
    expect(misplaced(back, () => 0)).toEqual([]);
  } finally {
    save.resolve();
  }
});

test("without GPU playback muting A2 keeps A1 playing while the save waits", async ({
  page,
  request,
}) => {
  const { playPast, heard, next, laterPages } = await open(page, request, {
    gpu: false,
    silentCopy: true,
  });
  const save = Promise.withResolvers<void>();
  await page.route("**/commands", async (route) => {
    await save.promise;
    await route.continue();
  });
  await page.keyboard.press("Space");
  await playPast(3.2);
  const pending = page.waitForRequest("**/commands");
  try {
    await page.getByRole("button", { name: "Mute A2" }).first().click();
    await pending;
    const at = (await heard()).at(-1)!.time;
    await expect
      .poll(async () => (await heard()).at(-1)!.time, { timeout: 4_000 })
      .toBeGreaterThan(at + 0.5);
  } finally {
    save.resolve();
  }
  expect(misplaced(await next(0), () => 0)).toEqual([]);
  expect(laterPages()).toBe(0);
});

test("Mute and Unmute are heard during Play without a new preview", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { heard, playPast, next } = await open(page, request);
  const mute = page.getByRole("button", { name: "Mute A1" }).first();
  await page.keyboard.press("Space");
  await playPast(3.2);
  await mute.click();
  await expect
    .poll(
      async () => {
        const last = (await heard()).at(-1)!.at;
        return (await page.evaluate(() => performance.now())) - last;
      },
      { message: "ms since the muted track was last heard", timeout: 10_000 },
    )
    .toBeGreaterThan(1_000);

  const unmuted = await page.evaluate(() => performance.now());
  await mute.click();
  const resumed = await next(0);
  expect(
    misplaced(resumed, () => 0),
    "the track comes back in time with the picture",
  ).toEqual([]);
  // A skipped block clicks even if the dominant pitch still matches. Before 14 s this
  // 0.4-amplitude tone is below 1,800 Hz, so at 48 kHz adjacent samples differ by < 0.095.
  const first = (await heard()).find(({ at }) => at >= unmuted)!;
  expect(first.time).toBeLessThan(14);
  expect(first.maxStep, "the tone resumes without a click").toBeLessThan(0.12);
  expect(new Set((await heard()).map((sample) => sample.page))).toEqual(
    new Set(["1"]),
  );
});

test("an Undo the server refuses returns the sound to the saved edit", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { select, playPast, next } = await open(page, request);
  await page.route("**/history/undo", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.fulfill({ status: 500, json: { error: "The disk is full." } });
  });
  await select("b");
  await page.keyboard.press("Space");
  await playPast(3.2);
  await page.keyboard.press("Delete");
  await playPast(9);
  await page.keyboard.press("Control+z");
  expect(misplaced(await next(4_000), () => 3)).toEqual([]);
});

test("a second delete, a pause and a seek keep the sound on the newest edit", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { select, seek, heard, playPast, next } = await open(page, request);
  await select("b");
  await page.keyboard.press("Space");
  await playPast(3.2);
  await page.keyboard.press("Delete");
  await select("d");
  await page.keyboard.press("Delete");
  const shift = (time: number) => (time < 8 ? 0 : time < 11 ? 3 : 6);
  const settled = (samples: Heard[]) =>
    samples.filter(({ time }) =>
      [8, 11].every((cut) => time < cut || time > cut + 0.3),
    );
  await playPast(12);
  expect(misplaced(settled(await heard()), shift)).toEqual([]);
  await page.keyboard.press("k");
  await seek("00000900");
  await page.keyboard.press("Space");
  expect(misplaced(settled(await next(500)), shift)).toEqual([]);
});

test("an agent's cut inside one sound hands over to its later piece at the cut", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { cutInside, heard, playPast } = await open(page, request);
  await page.keyboard.press("Space");
  await playPast(3.1);
  await cutInside();
  await playPast(7);
  const samples = await heard();
  expect(
    samples.filter(({ source }) => source > 5.2 && source < 5.8),
    "the cut second is never heard",
  ).toEqual([]);
  expect(
    misplaced(
      samples.filter(({ time }) => Math.abs(time - 5) > 0.3),
      (time) => (time < 5 ? 0 : 1),
    ),
  ).toEqual([]);
});

for (const { edit, plays } of [
  { edit: "a cut", plays: true },
  { edit: "a title at the playhead", plays: false },
])
  test(`Play ${plays ? "starts on the open page" : "waits for the new page"} after ${edit} it cannot take in place`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    // Play's one-second limit would start it either way.
    await page.addInitScript(() => {
      const wait = window.setTimeout.bind(window);
      window.setTimeout = ((run: () => void, ms?: number) =>
        wait(run, ms === 1000 ? 60_000 : ms)) as typeof window.setTimeout;
    });
    const {
      cutInside,
      edit: apply,
      heard,
      playPast,
    } = await open(page, request);
    await page.route(/cutroom-timing=1/, (route) =>
      route.fulfill({ status: 503 }),
    );
    if (plays) await cutInside();
    else
      await apply({
        type: "insert",
        track: 2,
        at: 80,
        clip: { kind: "title", id: "headline", text: "Now", duration: 60 },
      });
    await page.keyboard.press("Space");
    if (!plays) {
      await page.waitForTimeout(2500);
      expect(await heard()).toEqual([]);
      return;
    }
    await expect
      .poll(async () => (await heard()).length, { timeout: 8_000 })
      .toBeGreaterThan(0);
    await playPast(7);
    const samples = await heard();
    expect(
      samples.filter(({ source }) => source > 5.2 && source < 5.8),
      "the cut second is never heard",
    ).toEqual([]);
    expect(new Set(samples.map((sample) => sample.page))).toEqual(
      new Set(["1"]),
    );
  });

test("an agent's ripple replaces the playing preview even when the fader check is unavailable", async ({
  page,
  request,
}) => {
  const { allowPages, cutInside, playPast } = await open(page, request);
  await allowPages();
  await page.route("**/isolated-preview?cutroom-mix=1&*", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.keyboard.press("Space");
  await playPast(3.1);
  const stage = page.locator(".edit-stage");
  const before = await stage.getAttribute("data-preview-ready");
  await cutInside();
  await waitForPreview(page, { after: before });
  const live = page.frameLocator("iframe[data-live]");
  await expect(live.locator("#b")).toHaveAttribute("data-start", "7");
  await expect(live.locator("#b-sound")).toHaveAttribute("data-start", "7");
});

test("playback runs on through an agent's cut whose sound has not loaded", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { cutInside, heard, holdSound, playPast } = await open(page, request);
  const release = await holdSound();
  await page.keyboard.press("Space");
  await playPast(3.1);
  await cutInside();
  const time = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("body")
      .evaluate(() =>
        (
          window as unknown as { __player: { getTime(): number } }
        ).__player.getTime(),
      );
  await expect.poll(time, { timeout: 5_000 }).toBeGreaterThan(6.5);
  expect(
    (await heard()).filter(({ time }) => time > 5.2),
    "the cut second is not heard instead",
  ).toEqual([]);
  release();
});

test("an Undo while a cut's sound still loads keeps the sound on the restored edit", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { cutInside, holdSound, next, playPast } = await open(page, request);
  const release = await holdSound();
  await page.keyboard.press("Space");
  await playPast(3.1);
  await cutInside();
  await expect(page.locator('[data-clip="a"]')).toHaveCount(1);
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(200);
  release();
  expect(misplaced(await next(0), () => 0)).toEqual([]);
  await playPast(6.5);
  expect(misplaced(await next(0), () => 0)).toEqual([]);
});

const sources = (samples: Heard[], cuts: number[]) =>
  samples
    .filter(({ time }) => cuts.every((cut) => Math.abs(time - cut) > 0.2))
    .map(({ time, source, picture }) => ({ time, source, picture }));
/** Readings where the picture or the sound is not from `at` in the footage. */
const wrong = (
  samples: ReturnType<typeof sources>,
  at: (time: number) => number,
) =>
  samples.filter(
    ({ time, source, picture }) =>
      Math.abs(source - at(time)) > 0.3 ||
      picture === null ||
      Math.abs(picture - at(time)) > 0.3,
  );

for (const { edit: name, commands, cuts, at, speeds } of [
  {
    edit: "two ripple deletes",
    commands: [
      [{ type: "removeRange", from: 240, to: 330, ripple: true }],
      [{ type: "removeRange", from: 270, to: 330, ripple: true }],
    ],
    cuts: [8, 9],
    at: (time: number) => (time < 8 ? time : time < 9 ? time + 3 : time + 5),
  },
  {
    edit: "a cut inside the clip that plays",
    commands: [[{ type: "removeRange", from: 180, to: 210, ripple: true }]],
    cuts: [6, 7],
    at: (time: number) => (time < 6 ? time : time + 1),
  },
  {
    edit: "a ripple delete before a sound that changes speed",
    commands: [[{ type: "removeRange", from: 240, to: 330, ripple: true }]],
    cuts: [8],
    at: (time: number) => (time < 8 ? time : time + 3),
    speeds: true,
  },
] as {
  edit: string;
  commands: object[][];
  cuts: number[];
  at: (time: number) => number;
  speeds?: boolean;
}[])
  test(`without GPU playback the playing page takes ${name} from an agent`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const { edit, heard, laterPages, playPast } = await open(page, request, {
      gpu: false,
      speeds,
    });
    await page.keyboard.press("Space");
    await playPast(3.1);
    for (const list of commands) await edit(...list);
    await playPast(10.5);
    const samples = await heard();
    expect(wrong(sources(samples, [3, ...cuts]), at)).toEqual([]);
    expect(
      Math.max(
        ...samples.slice(1).map(({ at }, index) => at - samples[index]!.at),
      ),
      "ms without sound",
    ).toBeLessThan(400);
    expect(laterPages()).toBe(0);
  });

for (const { edit: name, command } of [
  {
    edit: "a ripple delete behind the playhead",
    command: { type: "removeRange", from: 30, to: 60, ripple: true },
  },
  {
    edit: "a new look for the clip that plays",
    command: { type: "setClip", clipId: "a", opacity: 0.5 },
  },
  {
    edit: "a new speed for a clip and its sound",
    command: { type: "setSpeed", clipId: "b", speed: 2 },
  },
])
  test(`without GPU playback ${name} waits for a fresh page`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const { edit, heard, laterPages, next, playPast } = await open(
      page,
      request,
      { gpu: false },
    );
    await page.keyboard.press("Space");
    await playPast(3.1);
    await edit(command);
    await expect.poll(laterPages).toBeGreaterThan(0);
    await next(500);
    expect(
      wrong(sources(await heard(), [3]), (time) => time),
      "the page plays on unchanged",
    ).toEqual([]);
  });

test("a stopped page takes edits around a sound that changes speed, and a cut inside it loads a fresh page", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { edit, laterPages } = await open(page, request, {
    gpu: false,
    speeds: true,
  });
  const fast = page.frameLocator("iframe[data-live]").locator("#fast");
  await expect(fast).toHaveAttribute("src", /\/ramp-audio\//);
  const prepared = (await fast.getAttribute("src"))!;
  await edit({ type: "removeRange", from: 240, to: 330, ripple: true });
  await expect(fast).toHaveAttribute("data-start", "27");
  await edit({ type: "trim", clipId: "a", edge: "end", to: 210 });
  await expect(
    page.frameLocator("iframe[data-live]").locator("#a-sound"),
  ).toHaveAttribute("data-duration", "7");
  await expect(fast).toHaveAttribute("src", prepared);
  expect(laterPages()).toBe(0);
  await edit({ type: "split", at: 870, clipIds: ["fast"] });
  await expect.poll(laterPages).toBeGreaterThan(0);
});
