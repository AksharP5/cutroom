import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";

const CUTS = 13;
const SECONDS = 0.73;

test("each sound starts at its cut when frames come slowly", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Sound starts", width: 320, height: 240, duration: 10 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=30"],
    ...["-c:a", "aac", join(project.path, "voice.m4a")],
  ]);
  const seconds = (value: number) => Number(value.toFixed(6));
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="${seconds(CUTS * SECONDS)}">
${Array.from(
  { length: CUTS },
  (_, index) =>
    `<audio id="voice-${index}" src="voice.m4a" data-start="${seconds(index * SECONDS)}" data-duration="${SECONDS}" data-media-start="${index * 2 + 1}" data-track-index="0"></audio>`,
).join("\n")}
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top) return;
    window.requestAnimationFrame = (draw) =>
      window.setTimeout(() => draw(performance.now()), 100);
    window.cancelAnimationFrame = (id) => window.clearTimeout(id);
    const starts: Record<string, number> = {};
    Object.assign(window, { starts });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      starts[this.id] ??= performance.now();
      return play.call(this);
    };
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const preview = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"))!;
  const read = () =>
    preview.evaluate(
      () => (window as unknown as { starts: Record<string, number> }).starts,
    );
  await expect
    .poll(async () => Object.keys(await read()).length, { timeout: 30_000 })
    .toBe(CUTS);
  const starts = await read();
  // The first piece starts with Play itself, before the playhead moves.
  const late = Array.from({ length: CUTS - 2 }, (_, index) =>
    Math.abs(
      starts[`voice-${index + 2}`]! -
        starts[`voice-${index + 1}`]! -
        SECONDS * 1000,
    ),
  ).sort((a, b) => a - b);
  expect(late[late.length >> 1], late.join(" ")).toBeLessThan(10);
});

function listen() {
  if (window === window.top) return;
  const heard: number[][] = [];
  Object.assign(window, { heard });
  const connect = AudioNode.prototype.connect as (
    this: AudioNode,
    ...args: unknown[]
  ) => unknown;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const { context } = this;
    if (args[0] === context.destination)
      void context.audioWorklet
        .addModule(
          // The preview page takes worklets from data: modules only.
          `data:text/javascript,${encodeURIComponent(`
              registerProcessor("heard", class extends AudioWorkletProcessor {
                process([[left, right]]) {
                  if (right) this.port.postMessage([currentTime, Math.max(...left), Math.max(...right)]);
                  return true;
                }
              });`)}`,
        )
        .then(() => {
          const tap = new AudioWorkletNode(context, "heard");
          tap.port.onmessage = ({ data }) => heard.push(data);
          // A node that leads nowhere is never run; this one adds only silence.
          connect.call(this, tap);
          connect.call(tap, context.destination);
        });
    return connect.call(this, ...args);
  } as typeof AudioNode.prototype.connect;
}

test("a five millisecond click sounds once per placement, including beyond the preload window", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Short cues", width: 320, height: 240 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "sine=frequency=880:sample_rate=48000:duration=0.005",
    "-ac",
    "2",
    join(project.path, "click.wav"),
  ]);
  const starts = [0.8, 1.3, 1.8, 2.3, 2.8, 3.3];
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4">
    ${starts.map((start, i) => `<audio id="cue-${i}" src="click.wav" data-start="${start}" data-duration="0.033333" data-track-index="0"></audio>`).join("\n")}
    </main>`,
  );
  await page.addInitScript(listen);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).toHaveAttribute("aria-pressed", "false", {
    timeout: 15000,
  });
  const bursts = await page
    .frameLocator("iframe[data-live]")
    .locator("html")
    .evaluate(() => {
      const { heard } = window as unknown as {
        heard: [time: number, left: number, right: number][];
      };
      const times = heard.filter(([, left]) => left > 0.01).map(([at]) => at);
      return times.filter((at, i) => i === 0 || at - times[i - 1]! > 0.01);
    });
  expect(bursts).toHaveLength(starts.length);
  for (const [i, at] of bursts.entries()) {
    expect(Math.abs(at - bursts[0]! - (starts[i]! - starts[0]!))).toBeLessThan(
      0.05,
    );
  }
});

for (const { when, turnsDown, clips } of [
  {
    when: "the sound starts late",
    turnsDown: 2,
    clips: [{ start: 0, end: 4 }],
  },
  {
    when: "its next clip is about to start",
    turnsDown: 1.7,
    clips: [
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ],
  },
])
  test(`a bus turns down with its sound when ${when}`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Late sound", width: 320, height: 240, duration: 4 },
        })
      ).json(),
    );
    // The right side starts exactly where the bus turns down.
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `aevalsrc=0.4*sin(2*PI*440*t)|0.4*sin(2*PI*440*t)*gte(t\\,${turnsDown}):s=48000:d=4`,
      join(project.path, "tone.wav"),
    ]);
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4"><hf-audio-group id="music" data-label="Music" data-volume="1" data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},{"t":${turnsDown - 0.01},"v":1},{"t":${turnsDown},"v":0.3},{"t":4,"v":0.3}]}]}'></hf-audio-group>${clips.map(({ start, end }, i) => `<audio id="tone-${i}" src="tone.wav" data-audio-group="music" data-start="${start}" data-duration="${end - start}" data-media-start="${start}" data-track-index="0"></audio>`).join("")}</main></body></html>`,
    );
    await page.addInitScript(() => {
      if (window === window.top) return;
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = async function () {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return play.call(this);
      };
    });
    await page.addInitScript(listen);
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-preview-ready",
    );
    await page.getByRole("button", { name: "Play", exact: true }).click();
    const turn = () =>
      page
        .frameLocator("iframe[data-live]")
        .locator("html")
        .evaluate(() => {
          const { heard } = window as unknown as {
            heard: [time: number, left: number, right: number][];
          };
          const peak = (from: number, blocks: number) =>
            Math.max(
              ...heard.slice(from, from + blocks).map(([, left]) => left),
            );
          // A 440 Hz tone peaks within any 7 blocks of 128 samples. The bus stays down, where a
          // sound that is starting or being moved is back up within 40.
          const down = heard.findIndex(
            (_, i) =>
              heard.length > i + 40 && peak(i, 7) > 0.08 && peak(i, 40) < 0.2,
          );
          const begins = heard.findIndex(([, , right]) => right > 0.05);
          return down < 0 || begins < 0
            ? null
            : {
                late: (heard[down]![0] - heard[begins]![0]) * 1000,
                dips: heard
                  .slice(
                    heard.findIndex(([, left]) => left > 0.3),
                    Math.min(down, begins) - 7,
                  )
                  .filter(([, left]) => left < 0.3).length,
              };
        });
    await expect.poll(turn, { timeout: 15_000 }).not.toBeNull();
    const { late, dips } = (await turn())!;
    expect(Math.abs(late), `${late} ms`).toBeLessThan(20);
    expect(dips, "blocks turned down too early").toBe(0);
  });
