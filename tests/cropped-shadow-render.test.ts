import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import {
  parseComposition,
  patchComposition,
  refreshGeneratedStyles,
} from "../src/server/timeline/composition";
import { countingIds } from "./clip-ids";

const WIDTH = 320;
const HEIGHT = 240;

async function run(args: string[]) {
  const child = Bun.spawn(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return new Uint8Array(bytes);
}

const edit = (html: string, commands: CommandInput[]) => {
  const parsed = parseComposition(html, emptyTimelineSettings(), {
    scope: "document",
  });
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  return { html: patchComposition(parsed, timeline, origins), timeline };
};

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg")).each([
  ["an MP4", "mp4", []],
  [
    "a MOV, under an adjustment layer's grade,",
    "mov",
    [
      {
        type: "insert",
        track: 2,
        at: 0,
        clip: { id: "look", kind: "adjustment", duration: 60 },
      },
      {
        type: "setClip",
        clipId: "look",
        grade: { adjust: { exposure: 0.01 } },
      },
    ],
  ],
] satisfies [string, string, CommandInput[]][])(
  "%s keeps the shadow of a cropped clip along the crop, through a dip and an eased crop",
  async (_, format, layers) => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-cropped-shadow-"));
    const store = await createProjectStore({ dataDir: root });
    const api = createHyperframesApi(store, createReviewService(store));
    const app = new Hono().route("/api", api);
    try {
      const project = await store.create({
        name: "Cropped shadow",
        width: WIDTH,
        height: HEIGHT,
        duration: 2,
      });
      const source = (name: string, ...output: string[]) =>
        run(
          `ffmpeg -v error -nostdin -f lavfi -i color=c=red:s=${WIDTH}x${HEIGHT}:r=30:d=2`
            .split(" ")
            .concat(output, join(project.path, name)),
        );
      await source("shot.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p");
      await source("photo.png", "-frames:v", "1");
      const box = "position:absolute;width:160px;height:120px;object-fit:fill";
      const shadow = "filter: drop-shadow(0px 20px 0px #0000ff)";
      // Each clip's crop leaves 100 px across and 60 down from its box's top left.
      const saved = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}main{position:relative;width:100%;height:100%;overflow:hidden;background:#fff}</style></head><body><main data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="30" data-duration="2">
<video id="shot" muted src="shot.mp4" style="${box};left:0;top:0; clip-path: inset(0px 60px 60px 0px); ${shadow}" data-start="0" data-duration="2" data-track-index="0"></video>
<img id="photo" class="clip" src="photo.png" style="${box};left:160px;top:0; ${shadow}" data-start="0" data-duration="2" data-track-index="1">
</main></body></html>`;
      const opened = refreshGeneratedStyles(
        parseComposition(saved, emptyTimelineSettings(), { scope: "document" }),
      )!;
      const crop = (frame: number, right: number) => ({
        type: "setKeyframe" as const,
        clipId: "photo",
        property: "crop" as const,
        frame,
        value: { top: 0, right, bottom: 60, left: 0 },
      });
      const cut = edit(opened, [
        crop(0, 100),
        crop(40, 20),
        { type: "split", at: 30, clipIds: ["shot"] },
      ]);
      const to = cut.timeline.clips.find(
        ({ src, start }) => src === "shot.mp4" && start === 30,
      )!.id;
      const { html } = edit(cut.html, [
        {
          type: "setTransition",
          from: "shot",
          to,
          transition: { kind: "dip", duration: 20 },
        },
        ...layers,
      ]);
      await writeFile(join(project.path, "index.html"), html);

      const { jobId } = z.object({ jobId: z.string() }).parse(
        await (
          await app.request(`/api/projects/${project.id}/export`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              range: { start: 0, end: 60 },
              quality: "high",
              directory: project.path,
              format,
              filename: `shadows.${format}`,
            }),
          })
        ).json(),
      );
      const progress = await app.request(`/api/render/${jobId}/progress`);
      expect(await progress.text()).toContain('"status":"complete"');
      const video = await run([
        ...`ffmpeg -v error -i ${join(project.path, `shadows.${format}`)}`.split(
          " ",
        ),
        ..."-f rawvideo -pix_fmt rgb24 pipe:1".split(" "),
      ]);
      const at = (frame: number, x: number, y: number) => {
        const from = (frame * HEIGHT * WIDTH + y * WIDTH + x) * 3;
        const [r = 0, g = 0, b = 0] = video.subarray(from, from + 3);
        const near = (colour: number[]) =>
          [r, g, b].every((value, i) => Math.abs(value - colour[i]!) < 40);
        if (near([255, 255, 255])) return "page";
        if (near([255, 0, 0])) return "picture";
        if (near([0, 0, 255])) return "shadow";
        return near([128, 0, 0]) ? "dimmed" : `${r},${g},${b}`;
      };
      const column = (frame: number, x: number) =>
        [30, 70, 100].map((y) => at(frame, x, y));
      expect(column(5, 50)).toEqual(["picture", "shadow", "page"]);
      expect(column(5, 130)).toEqual(["page", "page", "page"]);
      expect(column(55, 50)).toEqual(["picture", "shadow", "page"]);
      // Halfway into the dip the picture is half as bright, and still cropped.
      expect(at(25, 50, 30)).toBe("dimmed");
      expect(at(25, 130, 30)).toBe("page");
      // The photo's right edge moves from 60 px of its box to 140, at 100 halfway.
      expect(column(20, 160 + 90)).toEqual(["picture", "shadow", "page"]);
      expect(column(20, 160 + 110)).toEqual(["page", "page", "page"]);
      expect(column(50, 160 + 130)).toEqual(["picture", "shadow", "page"]);
    } finally {
      await api.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
