import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchCube, matchGrade } from "../src/server/grade/match";
import { readSourceStill } from "../src/server/hyperframes/captureStill";
import { parseComposition } from "../src/server/timeline/composition";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";

test("a missing skin sample uses one monotone fit even with repeated lightness anchors", () => {
  const grey = (values: number[]) =>
    Uint8Array.from(values.flatMap((v) => [v, v, v]));
  const { cube, anchors } = matchCube(
    grey([64, 64, 64, 128, 192]),
    grey([80, 80, 100, 150, 224]),
  );
  expect(anchors.whole).toBeDefined();
  expect(cube.size).toBe(33);
  const ramp = Array.from(
    { length: cube.size },
    (_, i) => cube.data[3 * i * (1 + 33 + 33 * 33)] * 255,
  );
  expect(ramp).toEqual(ramp.toSorted((a, b) => a - b));
  expect(ramp[8]).toBeCloseTo(90, -1);
  expect(ramp[24]).toBeCloseTo(224, -1);
});

test("skin needs at least two percent of both pictures to get its own anchors", () => {
  const frame = (count: number) =>
    Uint8Array.from(
      Array.from({ length: 100 }, (_, i) =>
        i < count ? [200, 130, 90] : [125, 125, 125],
      ).flat(),
    );
  expect(matchCube(frame(2), frame(1)).anchors.whole).toBeDefined();
  const { anchors } = matchCube(frame(2), frame(5));
  expect(anchors.skin?.before.a).toBeGreaterThan(10);
  expect(anchors.rest?.after.a).toBeCloseTo(0);
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a looped HDR clip matches the displayed picture on a late media clock",
  async () => {
    const path = await mkdtemp(join(tmpdir(), "match-loop-"));
    try {
      const render = async (...args: string[]) => {
        const child = Bun.spawn(["ffmpeg", "-v", "error", ...args], {
          cwd: path,
          stderr: "inherit",
        });
        expect(await child.exited).toBe(0);
      };
      await render(
        "-f",
        "lavfi",
        "-i",
        "color=black:s=96x54:r=30:d=2,drawbox=color=gray:t=fill:enable='between(t,0.8,1.2)'",
        "-c:v",
        "libx264",
        "-output_ts_offset",
        "2",
        "-color_trc",
        "smpte2084",
        "-colorspace",
        "bt2020nc",
        "-color_primaries",
        "bt2020",
        "camera.mp4",
      );
      const displayed = await readSourceStill(
        { path },
        "camera.mp4",
        () => 30,
        AbortSignal.timeout(5000),
      );
      await writeFile(join(path, "reference.png"), displayed);
      const { timeline } = parseComposition(
        `<main data-composition-id="main" data-width="96" data-height="54" data-fps="30" data-duration="10"><video id="shot" src="camera.mp4" muted loop data-start="0" data-media-start="2" data-duration="10" data-track-index="0"></video></main>`,
        emptyTimelineSettings(),
      );
      const { anchors } = await matchGrade(
        { path },
        timeline,
        "index.html",
        "camera.mp4",
        "reference.png",
      );
      expect(anchors.whole?.before.L[1]).toBeGreaterThan(60);
      expect(anchors.whole?.before).toEqual(anchors.whole?.after);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  },
);
