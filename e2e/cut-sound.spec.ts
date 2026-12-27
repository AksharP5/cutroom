import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const CUT = 2;
const JUMP = 3;

test("a cut is heard on time while the preview is busy", async ({
  page,
  request,
}) => {
  // The page is busy across the cut, so its sound is read afterwards from what the output last played.
  await page.addInitScript((cut) => {
    if (window === window.top) return;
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
        tap.fftSize = 32768;
        connect.call(this, tap);
        taps.push(tap);
      }
      return connect.call(this, ...args);
    } as typeof AudioNode.prototype.connect;
    let blocked = false;
    const watch = setInterval(() => {
      const { __player } = window as unknown as {
        __player?: { getTime(): number };
      };
      const time = __player?.getTime() ?? 0;
      if (!blocked && time > cut - 0.1 && time < cut) {
        blocked = true;
        const until = performance.now() + 250;
        while (performance.now() < until);
      }
      if (time < cut + 0.35) return;
      clearInterval(watch);
      const heard = new Float32Array(32768);
      for (const tap of taps) {
        const samples = new Float32Array(32768);
        tap.getFloatTimeDomainData(samples);
        samples.forEach((sample, i) => (heard[i]! += sample));
      }
      Object.assign(window, {
        heard: { samples: [...heard], rate: taps[0]?.context.sampleRate },
      });
    }, 5);
  }, CUT);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Cut sound", width: 640, height: 360 },
      })
    ).json(),
  );
  // The tone climbs 1 kHz each second, so its pitch names the source time.
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi"],
    ...["-i", "aevalsrc=0.4*sin(2*PI*(400*t+500*t*t)):s=48000:d=12"],
    join(project.path, "tone.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="6"><audio id="one" src="tone.wav" data-start="0" data-duration="${CUT}" data-media-start="0" data-track-index="0"></audio><audio id="two" src="tone.wav" data-start="${CUT}" data-duration="4" data-media-start="${CUT + JUMP}" data-track-index="1"></audio></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.keyboard.press("Space");
  const read = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("body")
      .evaluate(
        () =>
          (
            window as unknown as {
              heard?: { samples: number[]; rate: number };
            }
          ).heard ?? null,
      );
  await expect.poll(async () => (await read()) !== null).toBe(true);
  const { samples, rate } = (await read())!;

  const step = 1024;
  const sources: { at: number; source: number }[] = [];
  for (let from = 0; from + step <= samples.length; from += step) {
    const crossings: number[] = [];
    for (let i = from + 1; i < from + step; i += 1) {
      const [a, b] = [samples[i - 1]!, samples[i]!];
      if (a < 0 && b >= 0) crossings.push(i - 1 + a / (a - b));
    }
    if (crossings.length < 3) continue;
    // A stretch that spans the change of clips holds two pitches and names no source time.
    const periods = crossings.slice(1).map((at, i) => at - crossings[i]!);
    if (Math.max(...periods) > 1.2 * Math.min(...periods)) continue;
    const pitch =
      ((crossings.length - 1) * rate) / (crossings.at(-1)! - crossings[0]!);
    sources.push({
      at: (crossings[0]! + crossings.at(-1)!) / 2 / rate,
      source: (pitch - 400) / 1000,
    });
  }
  const before = sources.filter(({ source }) => source < CUT + 1);
  const after = sources.filter(({ source }) => source > CUT + 1);
  const median = (all: typeof sources) =>
    all.map(({ at, source }) => source - at).sort((a, b) => a - b)[
      Math.floor(all.length / 2)
    ]!;
  expect(before.length).toBeGreaterThan(4);
  expect(after.length).toBeGreaterThan(4);
  expect(
    Math.max(...before.map(({ source }) => source)) - CUT,
    "seconds the first clip is heard past the cut",
  ).toBeLessThan(0.03);
  expect(
    Math.abs(median(after) - median(before) - JUMP),
    "seconds the second clip is out of step with the first",
  ).toBeLessThan(0.03);
});
