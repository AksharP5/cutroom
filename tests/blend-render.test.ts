import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BLEND_NAMES } from "../src/shared/timeline/elementStyle";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const WIDTH = 320;
const HEIGHT = 240;
/** Frames each blend mode holds. */
const HOLD = 6;

async function run(args: string[], input?: Uint8Array) {
  const child = Bun.spawn(args, {
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return bytes;
}
const generate = (path: string, source: string, args: string[]) =>
  run([
    ...["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", source],
    ...[...args, path],
  ]);

/** Grey 160 over grey 96 in each mode, from the W3C compositing formulas. */
const MIXED: Record<(typeof BLEND_NAMES)[number], number> = {
  screen: 196,
  add: 255,
  lighten: 160,
  "color-dodge": 255,
  multiply: 60,
  darken: 96,
  "color-burn": 2,
  overlay: 120,
  "soft-light": 111,
  "hard-light": 137,
  difference: 64,
};

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "every blend mode mixes video and transparent images with the footage alike in the preview and the export",
  async () => {
    const f = await projectFixture();
    const api = createHyperframesApi(f.store, f.review);
    f.app
      .route("/api", api)
      .route("/api/cutroom", createTimelineRoutes(f.store, f.review));
    // The preview's browser opens the page over HTTP.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: f.app.fetch,
    });
    try {
      const project = await f.store.create({
        name: "Blends",
        width: WIDTH,
        height: HEIGHT,
        duration: 3,
      });
      const inside = (name: string) => join(project.path, name);
      const size = `${WIDTH}x${HEIGHT}`;
      const h264 = [
        ...["-c:v", "libx264", "-crf", "4", "-pix_fmt", "yuv420p"],
        ...["-color_primaries", "bt709", "-color_trc", "bt709"],
        ...["-colorspace", "bt709"],
      ];
      const bt709 = "scale=out_color_matrix=bt709:out_range=tv";
      await generate(
        inside("base.mp4"),
        `testsrc2=s=${size}:r=30:d=3,format=rgb24,drawbox=w=${WIDTH / 2}:color=0x606060:t=fill,${bt709}`,
        h264,
      );
      await generate(
        inside("leak.mp4"),
        `color=0xa0a0a0:s=${size}:r=30:d=3,format=rgb24,${bt709}`,
        h264,
      );
      await generate(
        inside("glass.png"),
        `color=0xd08040@0.5:s=${size},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(gte(X,${WIDTH / 2}),128,0)'`,
        ["-frames:v", "1"],
      );
      const box = "position:absolute;inset:0;width:100%;height:100%";
      const times = (index: number) =>
        `data-start="${(index * HOLD) / 30}" data-duration="${HOLD / 30}"`;
      const length = (BLEND_NAMES.length * HOLD) / 30;
      await writeFile(
        inside("index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="${length}">
<video id="base" muted src="base.mp4" style="${box}" data-start="0" data-duration="${length}" data-track-index="0"></video>
${BLEND_NAMES.map(
  (name, index) =>
    `<video id="leak-${name}" muted src="leak.mp4" style="${box}" ${times(index)} data-track-index="1"></video>
<img id="glass-${name}" class="clip" src="glass.png" style="${box}" ${times(index)} data-track-index="2">`,
).join("\n")}
</main></body></html>`,
      );
      const { revision } = TimelineViewSchema.parse(
        await (await f.request(`/projects/${project.id}/timeline`)).json(),
      );
      const edited = await f.request(
        `/projects/${project.id}/commands`,
        "POST",
        {
          composition: "index.html",
          expectedRevision: revision,
          label: "Blend",
          commands: BLEND_NAMES.flatMap((blend) =>
            ["leak", "glass"].map((clip) => ({
              type: "setClip",
              clipId: `${clip}-${blend}`,
              style: { blend },
            })),
          ),
        },
      );
      expect(edited.status, await edited.clone().text()).toBe(200);
      expect(await readFile(inside("index.html"), "utf8")).toContain(
        "mix-blend-mode: plus-lighter",
      );

      const exported = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            range: { start: 0, end: BLEND_NAMES.length * HOLD },
            quality: "high",
            directory: project.path,
            filename: "blends.mp4",
          }),
        },
      );
      const { jobId } = z
        .object({ jobId: z.string() })
        .parse(await exported.json());
      const progress = await f.app.request(`/api/render/${jobId}/progress`);
      expect(await progress.text()).toContain('"status":"complete"');

      for (const [index, name] of BLEND_NAMES.entries()) {
        const frame = index * HOLD + HOLD / 2;
        const picture = await fetch(
          `${server.url.origin}/api/projects/${project.id}/thumbnail/index.html?t=${(frame + 0.5) / 30}&format=png&output=source`,
        );
        expect(picture.ok, await picture.clone().text()).toBe(true);
        const rgb = ["-frames:v", "1", "-pix_fmt", "rgb24"];
        const raw = [...rgb, "-f", "rawvideo", "pipe:1"];
        const preview = await run(
          ["ffmpeg", "-v", "error", "-i", "pipe:0", ...raw],
          await picture.bytes(),
        );
        const video = await run([
          ...["ffmpeg", "-v", "error", "-i", inside("blends.mp4")],
          ...["-vf", `select=eq(n\\,${frame})`, ...raw],
        ]);
        const left = (HEIGHT / 2) * WIDTH * 3 + (WIDTH / 4) * 3;
        for (const shown of [preview, video])
          expect(
            Math.abs(shown[left]! - MIXED[name]),
            `${name}: ${shown[left]}`,
          ).toBeLessThanOrEqual(3);
        let total = 0;
        for (let byte = 0; byte < video.length; byte++)
          total += Math.abs(video[byte]! - preview[byte]!);
        expect(total / video.length, name).toBeLessThan(4);
      }
    } finally {
      await api.dispose();
      await server.stop(true);
      await f.close();
    }
  },
  180_000,
);
