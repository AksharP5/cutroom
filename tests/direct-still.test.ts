import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { placeStills as placeWith } from "../src/server/hyperframes/directStill";
import type { DirectPlan } from "../src/server/hyperframes/directSchema";
import { stillPainter } from "../src/server/hyperframes/redrawStill";
import { browserExecutable } from "../src/server/hyperframes/render";
import { pngWith, withOrientation } from "./export-fixture";

async function placeStills(plan: DirectPlan, root: string) {
  const painter = stillPainter(root);
  try {
    return await placeWith(plan, root, painter);
  } finally {
    await painter.release();
  }
}
const placement = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
  crop: { top: 0, right: 0, bottom: 0, left: 0 },
  opacity: 1,
  beneath: null,
};
const plan = (src: string, beneath: string | null = null): DirectPlan => ({
  width: 640,
  height: 360,
  durationFrames: 20,
  frames: { start: 0, end: 20 },
  segments: [
    { kind: "source", start: 0, end: 10, src: "a.mp4", mediaStart: 0 },
    {
      kind: "source",
      start: 10,
      end: 20,
      src,
      mediaStart: 0,
      still: { fit: "contain" },
      placement: { ...placement, beneath },
    },
  ],
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a still FFmpeg would draw differently from the browser is redrawn once, and one that moves goes to the browser",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "direct-still-"));
    try {
      const make = (name: string, size: string) =>
        Bun.spawn([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}`],
          ...["-frames:v", "1", join(root, name)],
        ]).exited;
      await Promise.all([
        make(
          "wide.png",
          "640x360,format=rgb24,setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown",
        ),
        make("photo.jpg", "480x360"),
      ]);
      const jpeg = await readFile(join(root, "photo.jpg"));
      await writeFile(join(root, "upright.jpg"), withOrientation(jpeg, 1));
      // A phone photo stored sideways: the browser turns it upright, FFmpeg would not.
      await writeFile(join(root, "sideways.jpg"), withOrientation(jpeg, 6));
      const wide = await readFile(join(root, "wide.png"));
      await writeFile(
        join(root, "gamma.png"),
        pngWith(wide, "gAMA", Buffer.from([0, 0, 0xb1, 0x8f])),
      );
      await writeFile(
        join(root, "moving.png"),
        pngWith(wide, "acTL", Buffer.alloc(8)),
      );

      await writeFile(
        join(root, "moving.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect width="9" height="9"><animate attributeName="x" to="9" dur="1s"/></rect></svg>',
      );

      // Full frame: drawn from the file at its own size.
      for (const src of ["wide.png", "/wide.png"])
        expect(await placeStills(plan(src), root)).toMatchObject({
          segments: [
            { kind: "source" },
            { kind: "source", still: { width: 640, height: 360 } },
          ],
        });
      // A 4:3 photo is letterboxed, so it needs a known colour beneath it.
      expect(await placeStills(plan("photo.jpg"), root)).toMatchObject({
        segments: [{ kind: "source" }, { kind: "capture", start: 10 }],
      });
      expect(
        await placeStills(plan("upright.jpg", "#111111"), root),
      ).toMatchObject({
        segments: [
          { kind: "source" },
          { kind: "source", still: { width: 480, height: 360 } },
        ],
      });
      for (const [src, width, height] of [
        ["sideways.jpg", 360, 480],
        ["gamma.png", 640, 360],
      ] as const) {
        const first = await placeStills(plan(src, "#111111"), root);
        expect(first).toMatchObject({
          segments: [
            { kind: "source" },
            {
              kind: "source",
              still: {
                width,
                height,
                painted: expect.stringMatching(/cache\/stills\/\w+\.png$/),
              },
            },
          ],
        });
        // The next export uses the same picture again.
        expect(await placeStills(plan(src, "#111111"), root)).toEqual(first);
      }
      expect(await readdir(join(root, ".cutroom/cache/stills"))).toHaveLength(
        2,
      );
      for (const src of ["moving.png", "moving.svg"])
        expect(await placeStills(plan(src, "#111111"), root)).toMatchObject({
          segments: [{ kind: "source" }, { kind: "capture", start: 10 }],
        });
      // A file outside the project, or a name no address decodes to, is refused like any other.
      for (const src of [
        "../outside.png",
        "100%.png",
        "//wide.png",
        "%2Fwide.png",
      ])
        expect(await placeStills(plan(src), root)).toMatchObject({
          segments: [{ kind: "source" }, { kind: "capture" }],
        });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!browserExecutable())(
  "a redrawn picture stays until every export that draws from it ends, however full the cache is",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "direct-still-"));
    const square = (fill: string) =>
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" width="9" height="9"><rect width="9" height="9" fill="${fill}"/></svg>`,
      );
    const size = { fills: false, width: 90, height: 90 };
    const kept = async () =>
      (await readdir(join(root, ".cutroom/cache/stills"))).toSorted();
    const first = stillPainter(root, undefined, 1);
    const second = stillPainter(root, undefined, 1);
    try {
      const red = await first.paint(square("red"), size);
      const blue = await first.paint(square("blue"), size);
      const green = await second.paint(square("green"), size);
      expect(await second.paint(square("red"), size)).toEqual(red);

      await first.release();
      expect(await kept()).toEqual(
        [red, green].map(({ path }) => basename(path)).toSorted(),
      );
      expect(await Bun.file(blue.path).exists()).toBe(false);

      await second.release();
      expect(await kept()).toEqual([]);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a still on either side of a dissolve is sized, and one beneath that would show black goes to the browser",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "direct-still-"));
    try {
      const make = (name: string, size: string) =>
        Bun.spawn([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}`],
          ...["-frames:v", "1", join(root, name)],
        ]).exited;
      const untagged =
        "setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown";
      await Promise.all([
        make("wide.png", `640x360,format=rgb24,${untagged}`),
        make(
          "clear.png",
          `640x360,format=rgba,colorchannelmixer=aa=0.5,${untagged}`,
        ),
        make("photo.jpg", "480x360"),
      ]);
      const layer = (src: string) =>
        src.endsWith(".mp4")
          ? { src, mediaStart: 0 }
          : {
              src,
              mediaStart: 0,
              still: { fit: "contain" as const },
              placement,
            };
      const dissolve = (top: string, under: string): DirectPlan => ({
        width: 640,
        height: 360,
        durationFrames: 10,
        frames: { start: 0, end: 10 },
        segments: [
          {
            kind: "source",
            start: 0,
            end: 10,
            ...layer(top),
            dissolve: { start: 0, frames: 10, edge: "in" },
            under: [{ ...layer(under), clipStart: 0 }],
          },
        ],
      });
      expect(
        await placeStills(dissolve("wide.png", "a.mp4"), root),
      ).toMatchObject({
        segments: [{ kind: "source", still: { width: 640, height: 360 } }],
      });
      expect(
        await placeStills(dissolve("a.mp4", "wide.png"), root),
      ).toMatchObject({
        segments: [
          {
            kind: "source",
            under: [{ still: { width: 640, height: 360 } }],
          },
        ],
      });
      // Letterboxed or see-through, the still beneath would show black where the browser shows
      // the page through it.
      for (const under of ["photo.jpg", "clear.png"])
        expect(await placeStills(dissolve("a.mp4", under), root)).toMatchObject(
          {
            reason: "No frame shows a clip FFmpeg can draw",
            captures: [{ kind: "capture", start: 0, end: 10 }],
          },
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
