import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { probeNvenc } from "../src/server/hyperframes/nvenc";
import { hyperframesPage } from "./hyperframes-page";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import {
  WIDTH,
  HEIGHT,
  BAND,
  command,
  BT709,
  UNTAGGED,
  source,
  project,
  expectParity,
} from "./export-fixture";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "plain footage exports straight from the source with the frames, colours and sound frame capture gives",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-direct-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const gpu = createRenderWorkers({ scratchDir, gpu: probeNvenc });
    const nvenc = await probeNvenc();
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await Promise.all([
        // 29.97 BT.709 at the timeline's size, with sound.
        source(join(root, "ntsc.mp4"), "640x360", "30000/1001", BT709, true),
        // 25 fps untagged SD, which Chromium draws as BT.601.
        source(join(root, "sd.mp4"), "640x360", "25", UNTAGGED),
        // 59.94 BT.709 at twice the size.
        source(join(root, "hd.mp4"), "1280x720", "60000/1001", BT709),
        // 23.976 untagged at half the size.
        source(join(root, "small.mp4"), "320x180", "24000/1001", UNTAGGED),
        // 29.97 BT.709, darkened below its frame number.
        source(
          join(root, "dark.mp4"),
          "640x360",
          "30000/1001",
          `drawbox=x=0:y=${BAND}:w=${WIDTH}:h=${HEIGHT - BAND}:color=black@0.15:t=fill,${BT709}`,
        ),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=6",
          join(root, "bed.wav"),
        ]),
      ]);
      const cases = [
        {
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 20, mediaStart: 1.2 },
            { src: "sd.mp4", start: 20, frames: 18, mediaStart: 0.52 },
            { src: "hd.mp4", start: 38, frames: 16, mediaStart: 2 },
          ],
          ranges: [null, { start: 10, end: 46 }],
          renderer: "direct",
        },
        {
          // Graded footage and b-roll under both titles draw from source, the first title
          // running from the b-roll onto the footage, and a look over everything grades the
          // titles with them. The second title, on two lines, sits on a punch-in. Chromium captures the titles.
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 20, mediaStart: 1.2 },
            { src: "sd.mp4", start: 20, frames: 20, mediaStart: 0.52 },
          ],
          broll: { src: "hd.mp4", start: 3, frames: 7, mediaStart: 3 },
          grade: { adjust: { exposure: 0.2, contrast: 0.1 } },
          // Half a stop down greys the white title, so a title the look missed stands out, and
          // leaves the frame number's white cells bright enough to read.
          look: {
            adjust: { exposure: -0.5, temperature: 0.3, saturation: -0.2 },
          },
          // The look ends partway through the second title, so its later frames lay the title
          // over the footage without a grade above it.
          lookEnd: 29,
          // Moved so the scaled frame number, lowest bit included, stays in frame.
          punch: { 1: { scale: 1.15, x: 30, y: 20 } },
          titles: [
            { start: 5, frames: 15 },
            { start: 22, frames: 15 },
          ],
          ranges: [null, { start: 3, end: 34 }],
          renderer: "layered",
        },
        {
          fps: { num: 24000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 18, mediaStart: 0.7 },
            { src: "small.mp4", start: 18, frames: 18, mediaStart: 1 },
          ],
          ranges: [null],
          renderer: "direct",
        },
        {
          // A dissolve from a graded punch-in into a darker, graded punch-in, under a look. Each
          // side keeps its own grade and placement, and the look grades the blend. The darker
          // cut is 15% dimmer below its frame number, so a ramp a frame off differs by about
          // 7/255. Darker, frame capture's own bias under the look neared 1.5/255 with CI's
          // FFmpeg. The second range starts inside the dissolve.
          fps: { num: 30000, den: 1001 },
          clips: [
            { src: "ntsc.mp4", start: 0, frames: 21, mediaStart: 1.2 },
            { src: "dark.mp4", start: 12, frames: 22, mediaStart: 0.5 },
          ],
          grade: { adjust: { exposure: 0.2, contrast: 0.1 } },
          look: { adjust: { temperature: 0.3, saturation: -0.2 } },
          punch: {
            0: { scale: 1.1, x: 16, y: 12 },
            1: { scale: 1.2, x: 48, y: 28 },
          },
          dissolve: { clip: 1, frames: 9 },
          ranges: [null, { start: 16, end: 30 }],
          renderer: "direct",
        },
      ] as const;
      const vendor = join(root, "assets", "vendor");
      await mkdir(vendor, { recursive: true });
      await copyFile(
        fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
        join(vendor, "gsap.min.js"),
      );
      let exported = 0;
      for (const testCase of cases) {
        const { fps, clips, ranges } = testCase;
        const html = project(fps, [...clips], {
          broll: "broll" in testCase ? testCase.broll : undefined,
          titles: "titles" in testCase ? [...testCase.titles] : undefined,
          grade: "grade" in testCase ? testCase.grade : undefined,
          look: "look" in testCase ? testCase.look : undefined,
          lookEnd: "lookEnd" in testCase ? testCase.lookEnd : undefined,
          punch: "punch" in testCase ? testCase.punch : undefined,
          dissolve: "dissolve" in testCase ? testCase.dissolve : undefined,
        });
        if (testCase.renderer === "layered") {
          // Both ways of laying a title over its footage: under a look and without one.
          const plan = planDirectExport(html, fps, null);
          if ("reason" in plan) throw new Error(plan.reason);
          const titled = plan.segments.flatMap((run) =>
            run.kind === "source" && run.overlays ? [!!run.overTitle] : [],
          );
          expect(titled).toContain(true);
          expect(titled).toContain(false);
        }
        await writeFile(
          join(root, "index.html"),
          testCase.renderer === "layered"
            ? html.replace(
                "</head>",
                '<script src="assets/vendor/gsap.min.js"></script></head>',
              )
            : html,
        );
        for (const range of ranges) {
          const outputs = [];
          for (const [workers, renderer, encoder] of [
            [capture, "capture", undefined],
            [direct, testCase.renderer, "libx264"],
            // Without NVENC, as in CI, this repeats the export above byte for byte.
            ...(nvenc
              ? ([[gpu, testCase.renderer, "h264_nvenc"]] as const)
              : []),
          ] as const) {
            const filename = `export-${exported++}.mp4`;
            const state = workers.start(
              {
                project: { id: "direct", dir: root },
                outputPath: join(root, filename),
                format: "mp4",
                fps,
                quality: "high",
                jobId: filename,
              },
              { filename, directory: root, range },
            );
            const deadline = Date.now() + 90_000;
            while (state.status === "rendering" && Date.now() < deadline)
              await Bun.sleep(50);
            expect(state.error).toBeUndefined();
            expect(state.renderer).toBe(renderer);
            expect(state.encoder).toBe(encoder);
            outputs.push(state.outputPath);
          }
          const end = Math.max(
            ...clips.map((clip) => clip.start + clip.frames),
          );
          const titles = "titles" in testCase ? testCase.titles : [];
          const punch: Partial<
            Record<number, { scale: number; x: number; y: number }>
          > = "punch" in testCase ? testCase.punch : {};
          const dissolve = "dissolve" in testCase ? testCase.dissolve : null;
          // The cut whose frame number a frame shows: the one on top, or the one more than half
          // opaque in a dissolve, whose odd length keeps every cell clear of the threshold.
          const shown = (at: number) => {
            const top = clips.findLastIndex(
              (clip) => at >= clip.start && at < clip.start + clip.frames,
            );
            const fading = at - (clips[top]?.start ?? 0);
            return dissolve?.clip === top && 2 * fading < dissolve.frames
              ? top - 1
              : top;
          };
          for (const output of outputs.slice(1))
            await expectParity(
              output,
              outputs[0]!,
              range ? range.end - range.start : end,
              (frame) => {
                // Read a punched-in cut's frame number where its scale moved the counter.
                const moved = punch[shown(frame + (range?.start ?? 0))];
                return moved === undefined
                  ? undefined
                  : (x, y) => [
                      WIDTH / 2 + moved.scale * (x - WIDTH / 2) + moved.x,
                      HEIGHT / 2 + moved.scale * (y - HEIGHT / 2) + moved.y,
                    ];
              },
              (frame) => {
                const at = frame + (range?.start ?? 0);
                return titles.some(
                  (title) =>
                    at >= title.start && at < title.start + title.frames,
                );
              },
            );
        }
      }
    } finally {
      await Promise.all([
        direct.cancelAll(),
        gpu.cancelAll(),
        capture.cancelAll(),
      ]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  // Fourteen exports, or twenty-one with NVENC, seven of them capturing up to 54 frames in Chromium.
  420_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an edit made in HyperFrames and Studio exports straight from the source with the frames, colours and sound frame capture gives",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-hyperframes-"));
    const scratchDir = `${root}-scratch`;
    const direct = createRenderWorkers({ scratchDir });
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    try {
      await source(join(root, "a.mp4"), "640x360", "60", BT709, true);
      await writeFile(
        join(root, "index.html"),
        hyperframesPage(
          WIDTH,
          HEIGHT,
          `<audio id="voice" class="clip" src="a.mp4" data-start="0.25" data-duration="1.6" data-track-index="1" data-volume="1" style="z-index: 2"></audio>`,
        ),
      );
      const outputs = [];
      for (const [workers, renderer] of [
        [capture, "capture"],
        [direct, "direct"],
      ] as const) {
        const filename = `${renderer}.mp4`;
        const state = workers.start(
          {
            project: { id: "hyperframes", dir: root },
            outputPath: join(root, filename),
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "high",
            jobId: filename,
          },
          { filename, directory: root, range: null },
        );
        while (state.status === "rendering") await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.renderer).toBe(renderer);
        outputs.push(state.outputPath);
      }
      await expectParity(outputs[1]!, outputs[0]!, 60);
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);
