import { expect, test } from "bun:test";
import { join } from "node:path";
import { sourcePictures } from "../src/server/media/pictureIndex";
import {
  ready,
  thirty,
  ntsc,
  ffmpeg,
  probe,
  source,
  labels,
  sequence,
  presentation,
  html,
  fixture,
} from "./export-picture-fixture";

test.skipIf(!ready)(
  "P13 and P13b: 2,000 exported frames wrap on the native end, including marked exports",
  async () => {
    await fixture(async (root, render) => {
      for (const { name, fps, count, ticks, mediaStart, outputFrames } of [
        {
          name: "integer.mp4",
          fps: thirty,
          count: 60,
          ticks: 60000,
          mediaStart: 0.5,
          outputFrames: 120,
        },
        {
          name: "45-pictures-ntsc.mp4",
          fps: ntsc,
          count: 60,
          ticks: 60060,
          mediaStart: 0.5005,
          outputFrames: 2000,
        },
        {
          name: "fraction.mp4",
          fps: ntsc,
          count: 61,
          ticks: 61061,
          mediaStart: 0.5005,
          outputFrames: 2000,
        },
      ]) {
        const path = join(root, name);
        await source(path, `${fps.num}/${fps.den}`, count, [
          "-video_track_timescale",
          "30000",
        ]);
        expect(await probe(path, "-show_entries", "stream=duration_ts")).toBe(
          String(ticks),
        );
        expect(await presentation(path)).toEqual(
          sequence(count, (i) => i * (ticks / count)),
        );
        expect(await labels(path)).toEqual(sequence(count));
        const cycle = count - 15;
        const expected = sequence(
          outputFrames,
          (frame) => 15 + (frame % cycle),
        );
        const project = html(name, fps, expected.length, mediaStart, "loop");
        await render(project, fps, expected, "capture");
        await render(
          project,
          fps,
          expected.slice(cycle, cycle + 3),
          "capture",
          { start: cycle, end: cycle + 3 },
        );
      }

      const mixed = join(root, "mixed.mp4");
      await ffmpeg(
        "-itsoffset",
        "0.300300",
        "-i",
        join(root, "fraction.mp4"),
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000",
        "-t",
        "4",
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-movie_timescale",
        "30000",
        mixed,
      );
      expect(
        await probe(mixed, "-show_entries", "stream=start_pts,duration_ts"),
      ).toBe("9009,61061");
      const mixedPictures = await sourcePictures(mixed);
      expect(mixedPictures?.end).toEqual({
        time: { n: 7007n, d: 3000n },
        from: "stream",
      });
      const project = html("mixed.mp4", ntsc, 96, 0.8008, "loop");
      await render(
        project,
        ntsc,
        sequence(96, (i) => 15 + (i % 46)),
        "capture",
      );
    });
  },
  180_000,
);
