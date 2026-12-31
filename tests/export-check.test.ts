import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkExport } from "../src/server/hyperframes/exportCheck";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";

test.skipIf(!Bun.which("ffmpeg"))(
  "readback counts decoded pictures and reports delayed audio without flagging a two-frame cut",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-readback-"));
    try {
      const path = join(root, "100% [final].mp4");
      const picture =
        "color=white:s=320x240:r=30:d=1,drawbox=color=black:t=fill:enable='between(n,3,4)'";
      await Bun.$`ffmpeg -v error -f lavfi -i ${picture} -itsoffset 0.125 -f lavfi -i anullsrc=r=48000:cl=stereo:d=0.85 -c:v libx264 -c:a aac ${path}`;
      const checks = await checkExport(
        path,
        { start: 30, end: 61 },
        await stat(path),
        new AbortController().signal,
      );
      if (checks.status === "complete")
        expect(checks.audio?.start).toBeGreaterThan(0.09);
      expect(checks).toMatchObject({
        status: "complete",
        frames: 30,
        expectedFrames: 31,
        codec: "h264",
        width: 320,
        height: 240,
        fps: { num: 30, den: 1 },
        flashes: [],
        videoStart: 0,
        audio: { codec: "aac", start: expect.any(Number) },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a stray frame in one half of a split screen is a flash, and a cut there is not",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-split-"));
    try {
      const path = join(root, "split.mp4");
      const top = (color: string, when: string) =>
        `drawbox=h=ih/2:color=${color}:t=fill:enable='${when}'`;
      const picture = [
        "color=gray:s=180x320:r=30:d=1",
        top("0x989898", "eq(n,10)"),
        top("0x989898", "gte(n,20)"),
      ].join(",");
      await Bun.$`ffmpeg -v error -f lavfi -i ${picture} -c:v libx264 -crf 10 ${path}`;
      expect(
        await checkExport(
          path,
          { start: 0, end: 30 },
          await stat(path),
          new AbortController().signal,
        ),
      ).toMatchObject({ frames: 30, flashes: [10] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a frame left between two different shots is a flash, and a stepped animation is not",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-between-"));
    try {
      const flashes = async (name: string, ...tops: [string, string][]) => {
        const path = join(root, name);
        const picture = [
          "color=gray:s=180x320:r=30:d=1.5",
          ...tops.map(
            ([color, when]) =>
              `drawbox=h=ih/2:color=${color}:t=fill:enable='${when}'`,
          ),
        ].join(",");
        await Bun.$`ffmpeg -v error -f lavfi -i ${picture} -c:v libx264 -crf 10 ${path}`;
        const checks = await checkExport(
          path,
          { start: 0, end: 45 },
          await stat(path),
          new AbortController().signal,
        );
        return checks.status === "complete" && checks.flashes;
      };
      expect(
        await flashes("cut.mp4", ["black", "gte(n,20)"], ["white", "eq(n,20)"]),
      ).toEqual([20]);
      expect(
        await flashes(
          "steps.mp4",
          ["black", "gte(n,20)"],
          ["white", "eq(n,20)"],
          ["gray", "gte(n,26)"],
          ["white", "eq(n,26)"],
        ),
      ).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a deleted export reports that the file is no longer available",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-deleted-"));
    try {
      const path = join(root, "gone.mp4");
      await Bun.$`ffmpeg -v error -f lavfi -i color=red:s=320x240:r=30:d=1 -c:v libx264 ${path}`;
      const published = await stat(path);
      await unlink(path);
      await expect(
        checkExport(
          path,
          { start: 0, end: 30 },
          published,
          new AbortController().signal,
        ),
      ).rejects.toThrow("The exported file is no longer available.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a replacement file cannot inherit a check or undo a completed export",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-replaced-"));
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
    });
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i color=red:s=320x240:r=30:d=1 -c:v libx264 ${join(root, "source.mp4")}`;
      await writeFile(
        join(root, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1" data-no-timeline>
      <video id="shot" src="source.mp4" data-start="0" data-duration="1" data-track-index="0" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
    </main>`,
      );
      const events: string[] = [];
      workers.subscribe((job) => {
        if (job.checks?.status === "checking")
          renameSync(join(root, "source.mp4"), job.outputPath);
        if (job.status === "complete" && job.checks)
          events.push(job.checks.status);
      });
      const job = workers.start(
        {
          project: { id: "test", dir: root },
          outputPath: join(root, "delivery.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "test",
        },
        {
          filename: "delivery.mp4",
          directory: root,
          range: null,
          checkRange: { start: 0, end: 30 },
        },
      );
      while (job.status === "rendering" || job.checks?.status === "checking")
        await Bun.sleep(20);
      await job.cancel();
      expect(job.status, job.error).toBe("complete");
      expect(events).toEqual(["checking", "failed"]);
      expect(job.checks).toMatchObject({
        error: "The exported file changed during the check.",
      });
      expect(await Bun.file(job.outputPath).exists()).toBe(true);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
