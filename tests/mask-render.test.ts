import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { BT709 } from "./export-fixture";
import { projectFixture } from "./project-fixture";

const WIDTH = 320;
const HEIGHT = 240;
/** Frames each case holds. */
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

const circle = {
  shape: "ellipse",
  box: { x: 0.2, y: 0.1, width: 0.6, height: 0.8 },
  feather: 30,
} as const;
const card = {
  shape: "rectangle",
  box: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 },
  feather: 24,
} as const;
/** Masked clips over the footage; the last has only the page colour beneath it. */
const CASES = [
  {
    name: "a soft circle, scaled into a corner",
    kind: "video",
    edit: { style: { mask: circle }, scale: 0.5, x: 80, y: 60 },
  },
  {
    name: "a soft rectangle, faded, off whole pixels",
    kind: "video",
    edit: {
      style: { mask: card },
      scale: 0.777,
      x: 3,
      opacity: 0.7,
    },
  },
  {
    name: "a hard ellipse",
    kind: "video",
    edit: { style: { mask: { ...circle, feather: 0 } } },
  },
  {
    name: "a fade wider than the box",
    kind: "video",
    edit: { style: { mask: { ...card, feather: 400 } } },
  },
  {
    name: "a blended circle",
    kind: "video",
    edit: { style: { mask: circle, blend: "screen" } },
  },
  {
    name: "a cropped image",
    kind: "image",
    edit: {
      style: { mask: card },
      crop: { top: 60, right: 0, bottom: 0, left: 0 },
    },
  },
  {
    name: "a rotated circle over video",
    kind: "video",
    edit: { style: { mask: circle }, scale: 0.8, rotation: 20 },
  },
  {
    name: "a translucent image with rounded corners behind the mask",
    kind: "image",
    edit: {
      style: {
        mask: { ...card, box: { x: 0, y: 0, width: 1, height: 1 } },
        borderRadius: 60,
      },
    },
  },
  {
    name: "a mask over a blurred edge",
    kind: "video",
    edit: { style: { mask: card, blur: 5 }, scale: 0.75 },
  },
  {
    name: "a hard rectangle on a half-pixel boundary",
    kind: "video",
    edit: {
      style: {
        mask: {
          shape: "rectangle",
          box: { x: 0.1, y: 0.10625, width: 0.5, height: 0.6 },
          feather: 0,
        },
      },
    },
  },
  {
    name: "a shadow clipped by an ellipse",
    kind: "video",
    edit: {
      style: {
        mask: circle,
        borderRadius: 120,
        shadow: { x: 20, y: 12, color: "#102030", blur: 4 },
      },
      scale: 0.75,
    },
  },
  {
    name: "under a colour adjustment",
    kind: "video",
    edit: { style: { mask: circle } },
  },
  {
    name: "turned, over the page colour",
    kind: "video",
    edit: { style: { mask: card }, rotation: 20 },
  },
] as const;

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a masked clip shows the same part, with the same soft edge, in the preview and the export",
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
        name: "Masks",
        width: WIDTH,
        height: HEIGHT,
        duration: 3,
      });
      const inside = (name: string) => join(project.path, name);
      const size = `${WIDTH}x${HEIGHT}`;
      const h264 = ["-c:v", "libx264", "-crf", "4"];
      for (const [name, source, args] of [
        [
          "base.mp4",
          `gradients=s=${size}:r=30:d=3:c0=0x203060:c1=0x60a040:speed=0.01:seed=1234,format=rgb24,${BT709}`,
          h264,
        ],
        [
          "cam.mp4",
          `color=0xe0c0a0:s=${size}:r=30:d=3,format=rgb24,${BT709}`,
          h264,
        ],
        [
          "photo.png",
          `color=0x4060c0@0.5:s=${size},format=rgba`,
          ["-frames:v", "1"],
        ],
      ] as const)
        await generate(inside(name), source, [...args]);
      const box = "position:absolute;inset:0;width:100%;height:100%";
      const length = (CASES.length * HOLD) / 30;
      await writeFile(
        inside("index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#204020}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="${length}">
<video id="base" muted src="base.mp4" style="${box}" data-start="0" data-duration="${length - HOLD / 30}" data-track-index="0"></video>
${CASES.map(({ kind }, index) => {
  const attributes = `id="masked-${index}" style="${box}" data-start="${(index * HOLD) / 30}" data-duration="${HOLD / 30}" data-track-index="1"`;
  return kind === "image"
    ? `<img class="clip" src="photo.png" ${attributes}>`
    : `<video muted src="cam.mp4" ${attributes}></video>`;
}).join("\n")}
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
          label: "Mask",
          commands: [
            ...CASES.map(({ edit }, index) => ({
              type: "setClip",
              clipId: `masked-${index}`,
              ...edit,
            })),
            {
              type: "insert",
              track: 2,
              at: (CASES.length - 2) * HOLD,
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
      const plan = planDirectExport(html, { num: 30, den: 1 }, null);
      expect(plan).toHaveProperty("segments");
      expect(JSON.stringify(plan)).not.toContain('"kind":"capture"');

      const exported = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            range: { start: 0, end: CASES.length * HOLD },
            quality: "high",
            directory: project.path,
            filename: "masks.mp4",
          }),
        },
      );
      const { jobId } = z
        .object({ jobId: z.string() })
        .parse(await exported.json());
      const progress = await f.app.request(`/api/render/${jobId}/progress`);
      expect(await progress.text()).toContain('"status":"complete"');

      for (const [index, { name }] of CASES.entries()) {
        const frame = index * HOLD + HOLD / 2;
        const picture = await fetch(
          `${server.url.origin}/api/projects/${project.id}/thumbnail/index.html?t=${(frame + 0.5) / 30}&format=png&output=source`,
        );
        expect(picture.ok, await picture.clone().text()).toBe(true);
        const raw = [
          ...["-frames:v", "1", "-pix_fmt", "rgb24"],
          ...["-f", "rawvideo", "pipe:1"],
        ];
        const preview = await run(
          ["ffmpeg", "-v", "error", "-i", "pipe:0", ...raw],
          await picture.bytes(),
        );
        const video = await run([
          ...["ffmpeg", "-v", "error", "-i", inside("masks.mp4")],
          ...["-vf", `select=eq(n\\,${frame})`, ...raw],
        ]);
        let total = 0;
        for (let byte = 0; byte < video.length; byte++)
          total += Math.abs(video[byte]! - preview[byte]!);
        expect(total / video.length, name).toBeLessThan(2.2);
      }
    } finally {
      await api.dispose();
      await server.stop(true);
      await f.close();
    }
  },
  180_000,
);
