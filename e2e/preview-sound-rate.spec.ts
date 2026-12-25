import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const run = promisify(execFile);

/** The level of each quarter second from the first sound, in decibels. */
function levels(samples: Float32Array, rate: number) {
  const start = samples.findIndex((sample) => Math.abs(sample) > 0.001);
  return Array.from({ length: 9 }, (_, i) => {
    const part = samples.subarray(
      start + Math.round((i * rate) / 4),
      start + Math.round(((i + 1) * rate) / 4),
    );
    const power = part.reduce((sum, sample) => sum + sample ** 2, 0);
    return 10 * Math.log10(power / part.length);
  });
}

test("Reverb sounds the same in the preview as in the export on a 44.1 kHz output", async ({
  page,
  request,
}, info) => {
  await page.addInitScript(() => {
    const Device = window.AudioContext;
    const heard = { rate: 0, blocks: [] as Float32Array[] };
    Object.assign(window, { heard });
    window.AudioContext = class extends Device {
      constructor(options?: AudioContextOptions) {
        super({ sampleRate: 44_100, ...options });
        heard.rate = this.sampleRate;
      }
    };
    const connect = AudioNode.prototype.connect as (
      this: AudioNode,
      ...args: unknown[]
    ) => unknown;
    AudioNode.prototype.connect = function (
      this: AudioNode,
      ...args: unknown[]
    ) {
      const { context } = this;
      if (args[0] === context.destination)
        void context.audioWorklet
          .addModule(
            // The preview page takes worklets from data: modules only.
            `data:text/javascript,${encodeURIComponent(`
              registerProcessor("heard", class extends AudioWorkletProcessor {
                process([[left]]) {
                  if (left) this.port.postMessage(left.slice());
                  return true;
                }
              });`)}`,
          )
          .then(() => {
            const tap = new AudioWorkletNode(context, "heard");
            tap.port.onmessage = ({ data }) => heard.blocks.push(data);
            // A node that leads nowhere is never run; this one adds only silence.
            connect.call(this, tap);
            connect.call(tap, context.destination);
          });
      return connect.call(this, ...args);
    } as typeof AudioNode.prototype.connect;
  });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Room", width: 640, height: 360 },
      })
    ).json(),
  );
  await run("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "aevalsrc=0.5*sin(2*PI*440*t)*lt(t\\,0.2):s=48000:d=4",
    join(project.path, "beep.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4.5"><audio id="beep" src="beep.wav" data-start="0.5" data-duration="4" data-track-index="0" data-fx-chain='{"version":1,"nodes":[{"id":"room","type":"reverb","params":{"size":0.6,"wet":1,"dry":0}}]}'></audio></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const heard = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("html")
      .evaluate(() => {
        const { rate, blocks } = (
          window as unknown as {
            heard: { rate: number; blocks: Float32Array[] };
          }
        ).heard;
        return { rate, samples: blocks.flatMap((block) => [...block]) };
      });
  await page.keyboard.press("Space");
  await expect
    .poll(async () => {
      const { rate, samples } = await heard();
      const start = samples.findIndex((sample) => Math.abs(sample) > 0.001);
      return start < 0 ? 0 : (samples.length - start) / rate;
    })
    .toBeGreaterThan(2.6);
  const { rate, samples } = await heard();

  const { jobId, outputPath } = await (
    await request.post(`/api/projects/${project.id}/render`, {
      data: {
        format: "wav",
        fps: 30,
        cutroom: {
          range: null,
          filename: "room.wav",
          directory: project.path,
        },
      },
    })
  ).json();
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/render/${jobId}`)).json()).status,
      { timeout: 60_000 },
    )
    .toBe("complete");
  const { stdout } = await run(
    "ffmpeg",
    [
      ...["-v", "error", "-i", outputPath, "-af", "pan=mono|c0=c0"],
      ...["-ar", "48000", "-f", "f32le", "-"],
    ],
    { encoding: "buffer", maxBuffer: 1 << 24 },
  );
  const exported = levels(
    new Float32Array(new Uint8Array(stdout).buffer),
    48_000,
  );
  const previewed = levels(Float32Array.from(samples), rate);
  await info.attach("Levels by quarter second", {
    body: JSON.stringify({ rate, previewed, exported }),
    contentType: "application/json",
  });
  for (const [i, level] of previewed.entries())
    expect(Math.abs(level - exported[i]!)).toBeLessThanOrEqual(0.5);
});
