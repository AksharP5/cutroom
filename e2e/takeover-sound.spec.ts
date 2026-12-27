import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test.use({ viewport: { width: 1280, height: 840 } });

interface Heard {
  page: string;
  at: number;
  source: number;
}

const median = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

test("the sound runs on without a skip when a new preview takes over during Play", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  // The tone climbs 1 kHz each second, so what a page sends to the speakers names its source time.
  await page.addInitScript(() => {
    if (window === window.top) {
      const heard: object[] = [];
      Object.assign(window, { heard });
      addEventListener("message", ({ data }) => {
        if (data?.heardSource !== undefined)
          heard.push({
            page: data.page,
            at: data.at,
            source: data.heardSource,
          });
      });
      return;
    }
    const taps: AnalyserNode[] = [];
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
        taps.push(tap);
      }
      return connect.call(this, ...args);
    } as typeof AudioNode.prototype.connect;
    const levels = new Float32Array(2048);
    setInterval(() => {
      for (const tap of taps) {
        tap.getFloatFrequencyData(levels);
        const peak = levels.indexOf(Math.max(...levels));
        if (levels[peak]! < -50) continue;
        const { currentTime, sampleRate } = tap.context;
        const { contextTime, performanceTime } = (
          tap.context as AudioContext
        ).getOutputTimestamp();
        parent.postMessage(
          {
            page: new URLSearchParams(location.search).get("v"),
            at:
              (performance.timeOrigin + performanceTime!) / 1000 +
              currentTime -
              contextTime!,
            heardSource: ((peak * sampleRate) / tap.fftSize - 400) / 1000,
          },
          "*",
        );
      }
    }, 20);
  });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Takeover sound", width: 640, height: 360 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi"],
    ...["-i", "aevalsrc=0.4*sin(2*PI*(400*t+500*t*t)):s=48000:d=20"],
    join(project.path, "tone.wav"),
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    `<!doctype html><html><head><style>body{margin:0}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="20"><h1 id="title" class="clip" data-start="0" data-duration="20" data-track-index="0">Before</h1><audio id="tone" src="tone.wav" data-start="0" data-duration="20" data-media-start="0" data-track-index="1"></audio></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const heard = () =>
    page.evaluate(() => (window as unknown as { heard: Heard[] }).heard);

  await page.keyboard.press("Space");
  await expect.poll(async () => (await heard()).length).toBeGreaterThan(40);
  const [{ page: first }] = (await heard()) as [Heard];
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace("Before", "After"),
  );
  const after = async () =>
    (await heard()).filter((sample) => sample.page !== first);
  await expect
    .poll(async () => (await after()).length, { timeout: 15_000 })
    .toBeGreaterThan(20);

  const offset = (samples: Heard[]) =>
    median(samples.map(({ at, source }) => source - at));
  const before = (await heard()).filter((sample) => sample.page === first);
  const taken = await after();
  const skipped = offset(taken.slice(5, 20)) - offset(before.slice(-20, -5));
  const between = taken[0]!.at - before.at(-1)!.at;
  expect(Math.abs(skipped), "seconds of sound skipped").toBeLessThan(0.045);
  expect(
    Math.abs(between),
    "seconds with neither preview heard, or both",
  ).toBeLessThan(0.1);
});

test("Pause while a new preview falls into step returns Play to normal speed", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Takeover speed", width: 640, height: 360 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=20"],
    join(project.path, "tone.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="20"><audio id="tone" src="tone.wav" data-start="0" data-duration="20" data-track-index="0"></audio></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const send = (action: string, payload = {}) =>
    page.evaluate(
      ([action, payload]) =>
        document
          .querySelector<HTMLIFrameElement>("iframe[data-live]")!
          .contentWindow!.postMessage(
            {
              source: "cutroom-viewer",
              id: crypto.randomUUID(),
              action,
              ...payload,
            },
            "*",
          ),
      [action, payload] as const,
    );
  /** Timeline seconds the page plays in each second of the next 0.6 s. */
  const speed = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("body")
      .evaluate(async () => {
        const { __player } = window as unknown as {
          __player: { getTime(): number };
        };
        const [from, at] = [__player.getTime(), performance.now()];
        await new Promise((resolve) => setTimeout(resolve, 600));
        return ((__player.getTime() - from) * 1000) / (performance.now() - at);
      });
  await send("play");
  await expect.poll(speed).toBeGreaterThan(0.9);
  await send("nudge", { seconds: -0.99 });
  expect(await speed()).toBeLessThan(0.7);
  await send("pause");
  await send("play");
  await page.waitForTimeout(200);
  expect(await speed()).toBeGreaterThan(0.9);
});
