import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BLEND_NAMES } from "../src/shared/timeline/elementStyle";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { MIXED_GREYS } from "./blend-greys";
import { BT709 } from "./export-fixture";
import { projectFixture } from "./project-fixture";

const WIDTH = 320;
const HEIGHT = 240;
/** Frames each blend mode, and each placement after them, holds. */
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

/** Blended pictures that do not simply fill the frame, over the footage. */
const PLACED = [
  {
    name: "scaled past an edge and faded",
    video: { style: { blend: "difference" }, scale: 0.5, x: 120, opacity: 0.6 },
    image: { style: { blend: "add" }, opacity: 0.5 },
  },
  {
    name: "cropped, off whole pixels",
    video: {
      style: { blend: "screen" },
      crop: { top: 40, right: 0, bottom: 0, left: 60 },
    },
    image: { style: { blend: "hard-light" }, scale: 0.777, x: 3, y: -5 },
  },
  {
    name: "scaled past the frame",
    video: { style: { blend: "add" }, scale: 1.5, x: 40, opacity: 0.4 },
    image: { style: { blend: "multiply" }, scale: 1.25 },
  },
  {
    name: "under a colour adjustment",
    video: { style: { blend: "overlay" } },
    image: { style: { blend: "soft-light" } },
  },
] as const;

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
      const h264 = ["-c:v", "libx264", "-crf", "4"];
      await generate(
        inside("base.mp4"),
        `testsrc2=s=${size}:r=30:d=3,format=rgb24,drawbox=w=${WIDTH / 2}:color=0x606060:t=fill,${BT709}`,
        h264,
      );
      await generate(
        inside("leak.mp4"),
        `color=0xa0a0a0:s=${size}:r=30:d=3,format=rgb24,${BT709}`,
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
      const spans = BLEND_NAMES.length + PLACED.length;
      const length = (spans * HOLD) / 30;
      await writeFile(
        inside("index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="${length}">
<video id="base" muted src="base.mp4" style="${box}" data-start="0" data-duration="${length}" data-track-index="0"></video>
${BLEND_NAMES.map(
  (name, index) =>
    `<video id="leak-${name}" muted src="leak.mp4" style="${box}" ${times(index)} data-track-index="1"></video>
<img id="glass-${name}" class="clip" src="glass.png" style="${box}" ${times(index)} data-track-index="2">`,
).join("\n")}
${PLACED.map(
  (_, index) =>
    `<video id="placed-${index}" muted src="base.mp4" style="${box}" ${times(BLEND_NAMES.length + index)} data-track-index="1"></video>
<img id="over-${index}" class="clip" src="glass.png" style="${box}" ${times(BLEND_NAMES.length + index)} data-track-index="2">`,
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
          commands: [
            ...BLEND_NAMES.flatMap((blend) =>
              ["leak", "glass"].map((clip) => ({
                type: "setClip",
                clipId: `${clip}-${blend}`,
                style: { blend },
              })),
            ),
            ...PLACED.flatMap(({ video, image }, index) => [
              { type: "setClip", clipId: `placed-${index}`, ...video },
              { type: "setClip", clipId: `over-${index}`, ...image },
            ]),
            {
              type: "insert",
              track: 3,
              at: (spans - 1) * HOLD,
              clip: {
                kind: "adjustment",
                duration: HOLD,
                grade: { adjust: { exposure: 0.4, saturation: -1 } },
              },
            },
          ],
        },
      );
      expect(edited.status, await edited.clone().text()).toBe(200);
      const html = await readFile(inside("index.html"), "utf8");
      expect(html).toContain("mix-blend-mode: plus-lighter");
      const plan = planDirectExport(html, { num: 30, den: 1 }, null);
      expect(plan).toHaveProperty("segments");
      expect(JSON.stringify(plan)).not.toContain('"kind":"capture"');

      const exported = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            range: { start: 0, end: spans * HOLD },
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

      for (const [index, name] of [
        ...BLEND_NAMES,
        ...PLACED.map(({ name }) => name),
      ].entries()) {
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
        const mode = BLEND_NAMES.find((mode) => mode === name);
        if (mode)
          for (const shown of [preview, video])
            expect(
              Math.abs(shown[left]! - MIXED_GREYS[mode]),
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

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a clip that blends with the page colour looks the same once another clip zooms",
  async () => {
    const f = await projectFixture();
    const api = createHyperframesApi(f.store, f.review);
    f.app
      .route("/api", api)
      .route("/api/cutroom", createTimelineRoutes(f.store, f.review));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: f.app.fetch,
    });
    try {
      const project = await f.store.create({
        name: "Blend beside a zoom",
        width: WIDTH,
        height: HEIGHT,
        duration: 2,
      });
      await generate(
        join(project.path, "grey.png"),
        `color=0xa0a0a0:s=${WIDTH}x${HEIGHT}`,
        ["-frames:v", "1"],
      );
      const box = "position:absolute;inset:0;width:100%;height:100%";
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#004080}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<img id="blended" class="clip" src="grey.png" style="${box}" data-start="0" data-duration="1" data-track-index="0">
<img id="zoomed" class="clip" src="grey.png" style="${box}" data-start="1" data-duration="1" data-track-index="0">
</main></body></html>`,
      );
      const edit = async (command: Record<string, unknown>) => {
        const { revision } = TimelineViewSchema.parse(
          await (await f.request(`/projects/${project.id}/timeline`)).json(),
        );
        const edited = await f.request(
          `/projects/${project.id}/commands`,
          "POST",
          {
            composition: "index.html",
            expectedRevision: revision,
            label: "Edit",
            commands: [command],
          },
        );
        expect(edited.status, await edited.clone().text()).toBe(200);
      };
      const pixel = async () => {
        const picture = await fetch(
          `${server.url.origin}/api/projects/${project.id}/thumbnail/index.html?t=0.5&format=png&output=source`,
        );
        expect(picture.ok, await picture.clone().text()).toBe(true);
        const bytes = await run(
          [
            ...["ffmpeg", "-v", "error", "-i", "pipe:0", "-frames:v", "1"],
            ...["-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
          ],
          await picture.bytes(),
        );
        return [...bytes.slice(0, 3)];
      };

      await edit({
        type: "setClip",
        clipId: "blended",
        style: { blend: "multiply" },
      });
      const before = await pixel();
      // 0xa0 multiplied by #004080.
      expect(before).toEqual([0, 40, 80]);
      await edit({
        type: "setClip",
        clipId: "zoomed",
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        },
      });
      expect(await pixel()).toEqual(before);
    } finally {
      await api.dispose();
      await server.stop(true);
      await f.close();
    }
  },
  60_000,
);
