import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  picturePiece,
  picturesAt,
  ordinalDecode,
} from "../src/server/hyperframes/pictureSelection";
import {
  bindPicturePlacement,
  capturePictures,
  extractPictures,
} from "../src/server/hyperframes/capturePictures";
import { extractVideoFramesRange } from "@hyperframes/engine";
import { sourcePictures } from "../src/server/media/pictureIndex";
import {
  ready,
  thirty,
  ntsc,
  command,
  ffmpeg,
  probe,
  source,
  labels,
  sequence,
  presentation,
  html,
  split,
  fixture,
} from "./export-picture-fixture";

test.skipIf(!ready)(
  "P1–P4: full, split and marked exports keep open-GOP pictures 58 and 59",
  async () => {
    await fixture(async (root, render) => {
      const path = join(root, "open.mp4");
      await source(path, "30", 100, [
        "-g",
        "30",
        "-bf",
        "2",
        "-x264-params",
        "open-gop=1:scenecut=0:b-adapt=0",
      ]);
      const pts = await presentation(path);
      expect(pts).toHaveLength(100);
      expect(pts.slice(58, 61)).toEqual([29696, 30208, 30720]);
      const packets = (
        await probe(path, "-show_entries", "packet=pts,dts,flags")
      ).split("\n");
      const nextKey = packets.findIndex((line) => /^30720,.*K/.test(line));
      expect(nextKey).toBeGreaterThan(0);
      expect(
        packets
          .slice(nextKey + 1, nextKey + 3)
          .map((line) => Number(line.split(",")[0])),
      ).toEqual([29696, 30208]);
      expect(await labels(path)).toEqual(sequence(100));

      const lane =
        'data-automation=\'{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":1}]}]}\'';
      const ramp = html("open.mp4", thirty, 100, 0, lane);
      await render(ramp, thirty, sequence(100), "capture");
      await render(split(ramp), thirty, sequence(100), "capture");
      await render(
        ramp,
        thirty,
        sequence(31, (i) => i + 59),
        "capture",
        { start: 59, end: 90 },
      );
      const plain = split(html("open.mp4", thirty, 100));
      for (const renderer of ["capture", "direct"] as const) {
        await render(plain, thirty, sequence(100), renderer);
        await render(plain, thirty, [59, 60, 61], renderer, {
          start: 59,
          end: 62,
        });
      }

      // Stream copy keeps decode preroll packets but presents only the edited window.
      const edit = join(root, "edited.mp4");
      await ffmpeg(
        "-ss",
        "0.5",
        "-i",
        path,
        "-t",
        "1.05",
        "-map",
        "0:v:0",
        "-c",
        "copy",
        edit,
      );
      expect(await probe(edit, "-show_entries", "packet=pts,flags")).toContain(
        "-7680,KD",
      );
      const editedPts = await presentation(edit);
      const editedLabels = await labels(edit);
      expect(editedPts).toEqual(sequence(editedLabels.length, (i) => i * 512));
      expect(editedLabels).toEqual(sequence(editedPts.length, (i) => i + 15));
      await render(
        html("edited.mp4", thirty, 45),
        thirty,
        sequence(
          45,
          (i) => editedLabels[Math.min(i, editedLabels.length - 1)]!,
        ),
        "capture",
      );
    });
  },
  180_000,
);

test.skipIf(!ready)(
  "P8–P12 and P14: source cadence, variable PTS and held tails agree in capture and direct MP4s",
  async () => {
    await fixture(async (root, render) => {
      for (const fixture of [
        {
          name: "p8.mp4",
          fps: ntsc,
          rate: "25",
          pts: [0, 512, 1024, 1536],
          expected: [0, 0, 1, 2, 3, 4, 5, 5, 6, 7],
        },
        {
          name: "p9.mp4",
          fps: ntsc,
          rate: "24000/1001",
          pts: [0, 1001, 2002, 3003],
          expected: [0, 0, 1, 2, 3, 4, 4, 5, 6, 7, 8],
        },
        {
          name: "p10.mp4",
          fps: ntsc,
          rate: "60000/1001",
          pts: [0, 1001, 2002, 3003],
          expected: sequence(12, (i) => 2 * i),
        },
        {
          name: "p11.mp4",
          fps: thirty,
          rate: "1000",
          pts: [0, 40, 50, 100, 120, 200],
          expected: [0, 0, 2, 3, 4, 4, 5],
        },
        {
          name: "p12.mkv",
          fps: { num: 60, den: 1 },
          rate: "60",
          pts: [0, 17, 33, 50],
          expected: sequence(10),
        },
        {
          name: "p14.mp4",
          fps: thirty,
          rate: "30",
          pts: [0, 512, 1024, 1536],
          expected: sequence(90, (i) => Math.min(i, 59)),
        },
      ]) {
        const { name, rate, fps, pts, expected } = fixture;
        const path = join(root, name);
        const count = rate === "1000" ? pts.length : 60;
        const extra =
          rate === "1000"
            ? [
                "-vf",
                "setpts='if(lt(N,3),if(eq(N,0),0,if(eq(N,1),40,50)),if(eq(N,3),100,if(eq(N,4),120,200)))'",
                // Give the last VFR packet one tick inside the MP4 edit list.
                "-bf",
                "0",
                "-bsf:v",
                "setts=duration=1",
                "-fps_mode",
                "vfr",
                "-enc_time_base",
                "1/1000",
                "-video_track_timescale",
                "1000",
              ]
            : [];
        await source(path, rate, count, extra);
        expect((await presentation(path)).slice(0, pts.length), name).toEqual(
          pts,
        );
        expect(await labels(path)).toEqual(sequence(count));
        if (name === "p12.mkv")
          expect((await sourcePictures(path))?.end?.from).toBe("packet");
        const project = html(name, fps, expected.length);
        for (const renderer of ["capture", "direct"] as const) {
          await render(project, fps, expected, renderer);
          await render(
            project,
            fps,
            expected.slice(expected.length - 3),
            renderer,
            { start: expected.length - 3, end: expected.length },
          );
        }
      }
    });
  },
  240_000,
);

test.skipIf(
  !Bun.which("ffmpeg") || !Bun.which("ffprobe") || !Bun.which("node"),
)(
  "a late video-only NTSC loop wraps at the native end and reuses the media worker's index",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "native-loop-index-"));
    try {
      const path = join(root, "late.mp4");
      await source(path, "30000/1001", 75, [
        "-video_track_timescale",
        "30000",
        "-movie_timescale",
        "30000",
        "-output_ts_offset",
        "0.3003",
        "-g",
        "15",
      ]);
      expect(
        await probe(path, "-show_entries", "stream=start_pts,duration_ts"),
      ).toBe("9009,75075");
      expect(await labels(path)).toEqual(sequence(75));
      let scans = 0;
      const index = await sourcePictures(path, {
        projectDir: root,
        probe: async (args, _signal, packets) => {
          if (packets) scans++;
          return (
            await command(["ffprobe", "-v", "error", ...args, path])
          ).toString();
        },
      });
      expect(scans).toBe(1);
      if (!index) throw new Error("The fixture has no picture index.");
      expect(index.end?.time).toEqual({ n: 7007n, d: 2500n });
      const piece = picturePiece(
        {
          id: "late",
          src: path,
          start: 0,
          end: 70,
          mediaStart: 0.8008,
          playbackRate: 1,
          loop: true,
        },
        ntsc,
        index,
      );
      expect(picturesAt(piece, index, ntsc, 0, 2000)).toEqual(
        sequence(2000, (frame) => 15 + (frame % 60)),
      );
      // A retry seeks two GOPs earlier, never back to the start of the file.
      const seekUs = (back: number) =>
        Number(ordinalDecode(index, [65], 0, back).args.at(-1)?.slice(0, -2));
      expect(seekUs(2)).toBeGreaterThan(0);
      expect(seekUs(2)).toBeLessThan(seekUs(0));

      const video = {
        id: "picture",
        src: "late.mp4",
        start: 0,
        end: (65 * 1001) / 30000,
        mediaStart: 0.8008,
        playbackRate: 1,
        loop: true,
        hasAudio: false,
      };
      bindPicturePlacement(
        [video],
        [video],
        html("late.mp4", ntsc, 65, 0.8008, "loop"),
        new Map(),
      );
      const plan = await capturePictures(
        video,
        path,
        root,
        ntsc,
        video.end,
        [{ start: 59, end: 62 }],
        undefined,
      );
      if (!plan)
        throw new Error("The marked range did not get a picture plan.");
      const images = join(root, "picked-%d.png");
      await extractPictures({
        plan,
        decodeArgs: [],
        filters: [],
        encodeArgs: ["-threads", "1", "-y", images],
        timeout: 5000,
        done: () => {},
      });
      const decoded = await labels(images);
      expect(
        plan.lookup.slots.map((slot) => (slot === null ? null : decoded[slot])),
      ).toEqual([74, 15, 16]);

      const module = import.meta.resolve("../src/server/media/pictureIndex.ts");
      const reopen = () =>
        command([
          "node",
          "--experimental-strip-types",
          "--input-type=module",
          "--eval",
          `import { sourcePictures } from ${JSON.stringify(module)};
         const [path, projectDir] = process.argv.slice(1);
         const result = await sourcePictures(path, { projectDir, probe() { throw Error("Unexpected rescan"); } });
         console.log(result?.packets.length, String(result?.end?.time.n), String(result?.end?.time.d));`,
          path,
          root,
        ]);
      expect((await reopen()).toString().trim()).toBe("75 7007 2500");
      // An index kept from before the clock was clamped at zero carries FFmpeg's start. FFmpeg 7
      // put that on Matroska's priming, before zero, and the index is read again.
      const [artifact] = await Array.fromAsync(
        new Bun.Glob(".cutroom/cache/*/picture-index.json").scan({
          cwd: root,
          absolute: true,
          dot: true,
        }),
      );
      const stored = await Bun.file(artifact!).json();
      const proxy = { timeBase: "1/1000", start: -0.021, audio: "aac" };
      await writeFile(artifact!, JSON.stringify({ ...stored, proxy }));
      await expect(reopen()).rejects.toThrow("Unexpected rescan");
      await writeFile(
        artifact!,
        JSON.stringify({ ...stored, proxy: { ...proxy, start: 0 } }),
      );
      expect((await reopen()).toString().trim()).toBe("75 7007 2500");

      const replacement = join(root, "replacement.mp4");
      await source(replacement, "30000/1001", 60);
      await rename(replacement, path);
      expect(
        (await sourcePictures(path, { projectDir: root }))?.packets.length,
      ).toBe(60);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!ready)(
  "marked capture crosses the late video-only loop at its native end",
  async () => {
    await fixture(async (root, render) => {
      await source(join(root, "late.mp4"), "30000/1001", 75, [
        "-video_track_timescale",
        "30000",
        "-movie_timescale",
        "30000",
        "-output_ts_offset",
        "0.3003",
      ]);
      await render(
        html("late.mp4", ntsc, 65, 0.8008, "loop"),
        ntsc,
        [74, 15, 16],
        "capture",
        { start: 59, end: 62 },
      );
    });
  },
  120_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a seek into Matroska with B-frames lands a GOP early and still keeps the wanted pictures",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mkv-seek-"));
    try {
      // As OBS writes: a millisecond clock and reordered frames.
      const path = join(root, "take.mkv");
      await source(path, "60", 600, ["-bf", "2", "-g", "60"]);
      const index = await sourcePictures(path);
      if (!index) throw new Error("The fixture has no picture index.");
      const wanted = sequence(120, (i) => 300 + i);
      const decode = ordinalDecode(index, wanted, 0);
      expect(decode.args).toContain("-ss");
      const images = join(root, "picked-%d.png");
      const child = Bun.spawn(
        [
          "ffmpeg",
          "-loglevel",
          "info",
          "-nostdin",
          "-copyts",
          ...decode.args,
          "-i",
          path,
        ].concat([
          "-vf",
          decode.filters.join(","),
          "-fps_mode",
          "passthrough",
          images,
        ]),
        { stdout: "ignore", stderr: "pipe" },
      );
      decode.read(await new Response(child.stderr).text());
      expect(await child.exited).toBe(0);
      expect(decode.unverified()).toBeUndefined();
      // The cells hold eight bits of each picture's ordinal.
      expect(await labels(images)).toEqual(
        wanted.map((ordinal) => ordinal % 256),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!ready)(
  "Matroska sound primed before zero, and MPEG-TS's late clock, leave every picture on its frame, on every FFmpeg",
  async () => {
    await fixture(async (root, render) => {
      // AAC in Matroska stores its priming 21 ms before zero. FFmpeg 7 and older reported that as
      // the file's start, and export and HyperFrames' reads showed the frame before, or two.
      await source(join(root, "silent.mkv"), "60", 240);
      await ffmpeg(
        ...["-i", join(root, "silent.mkv"), "-f", "lavfi", "-i"],
        "sine=frequency=440:sample_rate=48000:duration=4",
        ...["-c:v", "copy", "-c:a", "aac", "-shortest", join(root, "take.mkv")],
      );
      const sixty = { num: 60, den: 1 };
      const cuts = [1, 1.4567, 2.75];
      const page = html("take.mkv", sixty, 90).replace(
        /<video id="picture"[^>]*><\/video>/,
        cuts
          .map(
            (cut, index) =>
              `<video id="c${index}" src="take.mkv" muted data-start="${index / 2}" data-duration="0.5" data-media-start="${cut}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`,
          )
          .join(""),
      );
      const shown = (cut: number, frames: number) =>
        sequence(frames, (frame) => Math.floor(cut * 60 + frame + 1e-6) % 256);
      const expected = cuts.flatMap((cut) => shown(cut, 30));
      await render(page, sixty, expected, "direct");
      await render(page, sixty, expected, "capture");

      // Each read and the time its picture starts on the media clock.
      const reads: [string, number][] = [["take.mkv", 0]];
      // MPEG-TS starts its clock well after zero, and with sound FFmpeg 8 and later ignore
      // -seek_timestamp there. FFmpeg 7 misreads such a file whose sound the read leaves out,
      // as it did before. Every frame is a keyframe, since a TS seek lands on the next one.
      const version = (await command(["ffmpeg", "-version"])).toString();
      if (Number(/version n?(\d+)/.exec(version)?.[1]) >= 8) {
        await source(join(root, "intra.mkv"), "60", 240, ["-g", "1"]);
        await ffmpeg(
          ...["-i", join(root, "intra.mkv"), "-f", "lavfi", "-i"],
          "sine=frequency=440:sample_rate=48000:duration=4",
          ...["-c:v", "copy", "-c:a", "aac", "-shortest"],
          join(root, "take.ts"),
        );
        // The TS muxer moves the sound's priming to its start: 1,024 samples before the picture.
        reads.push(["take.ts", 1024 / 48000]);
      }
      for (const [file, lead] of reads) {
        const extracted = await extractVideoFramesRange(
          join(root, file),
          file,
          cuts[1]!,
          0.5,
          { fps: 60, outputDir: join(root, file + "-read"), format: "png" },
        );
        const read = await labels(join(extracted.outputDir, "frame_%05d.png"));
        expect({ file, read }).toEqual({
          file,
          read: shown(cuts[1]! - lead, 30),
        });
      }
    });
  },
  120_000,
);

test.skipIf(!ready)(
  "a video whose clock ticks once a picture exports from anywhere in it",
  async () => {
    await fixture(async (root, render) => {
      await source(join(root, "coarse.mp4"), "30", 200, [
        "-g",
        "30",
        "-video_track_timescale",
        "30",
      ]);
      const page = html("coarse.mp4", thirty, 200);
      for (const start of [0, 45, 59, 60, 100])
        await render(
          page,
          thirty,
          sequence(40, (i) => start + i),
          "direct",
          {
            start,
            end: start + 40,
          },
        );
    });
  },
  120_000,
);

test.skipIf(!ready)(
  "a video with an odd width and height exports",
  async () => {
    await fixture(async (root, render) => {
      const path = join(root, "odd.mp4");
      await source(path, "30", 20, [
        "-vf",
        "crop=95:53:0:0:exact=1",
        "-pix_fmt",
        "yuv444p",
      ]);
      expect(await probe(path, "-show_entries", "stream=width,height")).toBe(
        "95,53",
      );
      const page = html("odd.mp4", thirty, 20);
      for (const renderer of ["direct", "capture"] as const)
        await render(page, thirty, sequence(20), renderer);
    });
  },
  120_000,
);

test.skipIf(!ready)(
  "an animated GIF or WebP plays on the clip's clock in an export",
  async () => {
    await fixture(async (root, render) => {
      await source(join(root, "moving.mp4"), "10", 12);
      const moving = (name: string, ...args: string[]) =>
        ffmpeg("-i", join(root, "moving.mp4"), ...args, join(root, name));
      await moving("moving.gif", "-loop", "0");
      const webp = ["-c:v", "libwebp_anim", "-lossless", "1"];
      await moving("moving.webp", ...webp, "-loop", "0");
      await moving("once.webp", ...webp, "-loop", "1");
      const page = (name: string) =>
        html("moving.mp4", thirty, 60).replace(
          /<video id="picture"[^>]*><\/video>/,
          `<img id="picture" src="${name}" data-start="0.5" data-duration="1.5" style="position:absolute;inset:0;width:100%;height:100%">`,
        );
      const shown = (picture: (index: number) => number) =>
        sequence(45, (i) => picture(Math.floor(i / 3)));
      // Placed by a rule for images, in a clip that starts later than the film.
      const inClip = (name: string) =>
        html("moving.mp4", thirty, 60).replace(
          /<video id="picture"[^>]*><\/video>/,
          `<style>img{position:absolute;inset:0;width:100%;height:100%}</style><div id="picture" data-start="0.5" data-duration="1.5"><img src="${name}"></div>`,
        );
      const range = { start: 15, end: 60 };
      for (const picture of [
        page("moving.gif"),
        page("moving.webp"),
        inClip("moving.gif"),
      ])
        await render(
          picture,
          thirty,
          shown((index) => index % 12),
          "capture",
          range,
        );
      await render(
        page("once.webp"),
        thirty,
        shown((index) => Math.min(index, 11)),
        "capture",
        range,
      );
    });
  },
  60_000,
);

test.skipIf(!ready)(
  "a cut take with a title exports, marked or whole, extracting only the pictures under the title",
  async () => {
    await fixture(async (root, render) => {
      await source(join(root, "take.mp4"), "30", 120);
      // Three pieces of one take, and a small title over part of the last. Pieces outside a
      // marked range once shared one empty extraction, and capture found no folder for the second.
      const page = html("take.mp4", thirty, 90).replace(
        /<video id="picture"[^>]*><\/video>/,
        `<video id="a" src="take.mp4" muted data-start="0" data-duration="0.5" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<video id="c" src="take.mp4" muted data-start="0.5" data-duration="0.5" data-media-start="0.5" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<video id="b" src="take.mp4" muted data-start="1" data-duration="2" data-media-start="1.5" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<div id="title" class="clip" data-start="2" data-duration="0.5" data-track-index="1" style="position:absolute;left:0;top:0;width:8px;height:4px;background:#f00"></div>`,
      );
      const expected = sequence(90, (frame) =>
        frame < 30 ? frame : frame + 15,
      );
      await render(page, thirty, expected.slice(45, 80), "mixed", {
        start: 45,
        end: 80,
      });
      await render(page, thirty, expected, "mixed");
    });
  },
  240_000,
);

test.skipIf(!ready)(
  "a direct export joins square and nearly square pixels without dropping a picture",
  async () => {
    await fixture(async (root, render) => {
      await source(join(root, "camera.mkv"), "30", 60, ["-vf", "setsar=1"]);
      await source(join(root, "graphic.mp4"), "30", 30, [
        "-vf",
        "setsar=3801/3800:max=65535",
      ]);
      const page = html("camera.mkv", thirty, 60).replace(
        /<video id="picture"[^>]*><\/video>/,
        `<video id="camera" src="camera.mkv" muted data-start="0" data-duration="1" data-media-start="1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<video id="graphic" src="graphic.mp4" muted data-start="1" data-duration="1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`,
      );
      await render(
        page,
        thirty,
        [...sequence(30, (i) => i + 30), ...sequence(30)],
        "direct",
      );
    });
  },
  30_000,
);

test.skipIf(!ready)(
  "a mixed export that falls back to capture keeps every shot",
  async () => {
    await fixture(async (root, render) => {
      // An AVI has no presentation times, which only the render worker finds out.
      await source(join(root, "timeless.avi"), "30", 30, ["-bf", "0"]);
      await source(join(root, "wide.mp4"), "30", 90);
      const page = html("timeless.avi", thirty, 90)
        .replace(
          '<video id="picture" src="timeless.avi" muted data-start="0" data-duration="3.000000"',
          '<video id="picture" src="timeless.avi" muted data-start="0" data-duration="1"',
        )
        .replace(
          "</main>",
          `<video id="wide" src="wide.mp4" muted data-start="1" data-duration="2" data-media-start="1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<div id="title" class="clip" data-start="2" data-duration="1" data-track-index="1" style="position:absolute;left:0;top:0;width:8px;height:4px;background:#f00"></div></main>`,
        );
      const expected = sequence(90);
      await render(page, thirty, expected, "capture");
      await render(page, thirty, expected, "capture", undefined, true);
      await render(
        page,
        thirty,
        expected.slice(15, 75),
        "capture",
        { start: 15, end: 75 },
        true,
      );
    });
  },
  120_000,
);
