import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PARALLEL_ENCODES,
  planCaptureBrowsers,
  planSourceParts,
  planTitleCapture,
} from "../src/server/hyperframes/exportMemory";
import {
  captureDocument,
  timedCaptureMedia,
} from "../src/server/hyperframes/captureWorkload";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";

const GiB = 1024 ** 3;

test("only a timeline whose media timings are all fixed is timed, transition handles included", () => {
  const html = `<!doctype html><html><head></head><body><main data-composition-id="main">
  <video data-start="0" data-duration="2.2"></video>
  <audio data-start="8" data-duration="2"></audio>
  </main></body></html>`;
  expect(timedCaptureMedia(html)).toEqual([
    { start: 0, end: 2.2 },
    { start: 8, end: 10 },
  ]);
  const scripted = html.replace(
    "</head>",
    "<script>document.querySelector('video').play()</script></head>",
  );
  expect(timedCaptureMedia(scripted)).toBeUndefined();
});

test("a capture document keeps its elements and detaches only idle video sources", () => {
  const html = `<!doctype html><html><head></head><body><main data-composition-id="main">
  <video id="early" muted src="early.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="10"></video>
  <video id="intro" muted src="intro.mp4" data-start="0" data-duration="8"></video>
  <video id="under" muted src="under.mp4" data-start="10" data-duration="10"></video>
  <video id="late" muted src="late.mp4" data-start="20" data-duration="10" data-transition-in="dissolve" data-transition-in-duration="1"></video>
  <video id="after" muted src="after.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="40" data-duration="10"></video>
  <video id="voice" src="voice.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="40" data-duration="10"></video>
  <video id="off" src="off.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="10" data-duration="20" data-hidden></video>
  <img id="still" src="still.png" data-start="0" data-duration="5">
  <audio id="sound" data-start="0" data-duration="50"></audio>
  <div id="title" class="clip" data-start="intro + 10" data-duration="1.5"><span>Title</span></div>
  </main></body></html>`;
  // A title from 18 s to 19.5 s at 60 fps.
  const kept = captureDocument(html, [{ start: 1080, end: 1170 }], {
    num: 60,
    den: 1,
  });
  expect(
    [...kept.matchAll(/ id="([a-z]+)"/g)].map((match) => match[1]),
  ).toEqual(
    // The dissolve into "late" can show it a second early.
    [
      "early",
      "intro",
      "under",
      "late",
      "after",
      "voice",
      "off",
      "still",
      "sound",
      "title",
    ],
  );
  expect(kept).toContain('id="early" muted data-cutroom-idle-src="early.mp4"');
  expect(kept).toContain('id="after" muted data-cutroom-idle-src="after.mp4"');
  expect(kept).toContain('id="intro" muted src="intro.mp4"');
  expect(kept).toContain('id="late" muted src="late.mp4"');
  expect(kept).toContain('id="still" src="still.png"');
  expect(kept).toContain('id="voice" src="voice.mp4"');
  // A disabled clip is neither drawn nor heard, even in range.
  expect(kept).toContain('id="off" data-cutroom-idle-src="off.mp4"');
  expect(kept).toContain(
    '<div id="title" class="clip" data-start="intro + 10"',
  );
  for (const layout of ["position:static", "width:auto", "height:auto"]) {
    const styled = html.replace(
      "</head>",
      `<style>#early{${layout} !important}</style></head>`,
    );
    expect(
      captureDocument(styled, [{ start: 1080, end: 1170 }], {
        num: 60,
        den: 1,
      }),
    ).toBe(styled);
  }
});

test("a clip the editor has restyled detaches like a freshly placed one", () => {
  const placed = parseComposition(
    `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="60" data-duration="50">
  <video id="early" muted src="early.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="10" data-track-index="0"></video>
  <video id="shown" muted src="shown.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="10" data-duration="40" data-track-index="0"></video>
  </main></body></html>`,
    emptyTimelineSettings(),
  );
  const scaled = patchComposition(
    placed,
    applyAll(
      placed.timeline,
      ["early", "shown"].map((clipId) =>
        CommandSchema.parse({
          type: "setClip",
          clipId,
          scaleX: 0.5,
          scaleY: 0.5,
        }),
      ),
      { mediaLengths: new Map() },
    ),
    new Map(),
  );
  expect(scaled).toContain("position:absolute; inset:0;");
  const kept = captureDocument(scaled, [{ start: 1080, end: 1170 }], {
    num: 60,
    den: 1,
  });
  expect(kept).toContain('data-cutroom-idle-src="early.mp4"');
  expect(kept).toContain(' src="shown.mp4"');
});

test("a 1,000-clip timeline of one take captures its whole 25 minutes like a 2-clip one", () => {
  // Refused on a 16 GB machine as needing 17.1 GB, at 12 MB a clip; one browser peaked at 1.2 GB.
  expect(
    planCaptureBrowsers({
      available: 14.7 * GiB,
      frames: 45_000,
      outputPixels: 1920 * 1080,
    }),
  ).toMatchObject({ browsers: 4 });
});

test("an export that would exhaust memory is refused with what it needs", () => {
  const plan = planCaptureBrowsers({
    available: 2.8 * GiB,
    frames: 150,
  });
  expect(plan).toEqual({
    refusal:
      "This export needs about 2.9 GB of free memory and 2.8 GB is free. Close other apps and try again.",
  });
});

test("the need is rounded up and the free memory down, so a refusal never reads as enough", () => {
  // 3.76 GiB needed with 3.75 GiB free once read as "3.8 GB ... and 3.8 GB is free".
  const plan = planCaptureBrowsers({
    available: 2.751 * GiB,
    frames: 10,
  });
  expect(plan).toEqual({
    refusal:
      "This export needs about 2.8 GB of free memory and 2.7 GB is free. Close other apps and try again.",
  });
});

test("an agent's refused export is told to close the window only when that frees enough", () => {
  const refusal = (available: number, closableWindow: boolean) =>
    planCaptureBrowsers({
      available: available * GiB,
      frames: 150,
      closableWindow,
    });
  expect(refusal(2.5, true)).toEqual({
    refusal:
      "This export needs about 2.9 GB of free memory and 2.5 GB is free. Close the Cutroom window and start it again. The export runs without the window.",
  });
  for (const plan of [refusal(2.5, false), refusal(2, true)])
    expect(plan).toMatchObject({
      refusal: expect.stringContaining("Close other apps and try again."),
    });
});

test("short memory runs fewer source encoders, then encodes before it captures, before it refuses", () => {
  // Review 7's 112 captured frames of a 1080p export, once refused whenever four encoders didn't fit.
  const plan = {
    frames: 112,
    sourcePixels: 1920 * 1080,
    outputPixels: 1920 * 1080,
  };
  const encoders = (available: number) => {
    const planned = planCaptureBrowsers({
      ...plan,
      available: available * GiB,
    });
    return planned;
  };
  expect(encoders(7.6)).toMatchObject({
    encoders: Math.min(PARALLEL_ENCODES, 4),
    overlap: true,
  });
  expect(encoders(6.7)).toMatchObject({
    encoders: Math.min(PARALLEL_ENCODES, 2),
    overlap: true,
  });
  expect(encoders(3.7)).toMatchObject({ encoders: 1, overlap: true });
  expect(encoders(3.6)).toEqual({ browsers: 1, encoders: 1, overlap: false });
  expect(encoders(2.8)).toEqual({
    refusal:
      "This export needs about 2.9 GB of free memory and 2.8 GB is free. Close other apps and try again.",
  });
});

test("1080p and 4K exports start on an 8 GB machine with the editor open", () => {
  // Refused as needing 5.4 GB with 5.3 GB free, where the same export took 1.6 GB.
  const plan = { available: 5.3 * GiB, frames: 1620 };
  const hd = 1920 * 1080;
  const uhd = 3840 * 2160;
  expect(
    planCaptureBrowsers({ ...plan, sourcePixels: hd, outputPixels: hd }),
  ).toEqual({ browsers: 1, encoders: 1, overlap: true });
  // Refused as needing 8.5 GB. Its encoder holds frames for each of its threads.
  const large = { ...plan, sourcePixels: uhd, outputPixels: uhd };
  for (const [threads, available] of [
    [2, 3.8],
    [8, 4.6],
  ] as const)
    expect(
      planCaptureBrowsers({ ...large, available: available * GiB, threads }),
    ).toEqual({ browsers: 1, encoders: 1, overlap: false });
  expect(
    planCaptureBrowsers({ ...large, available: 4.4 * GiB, threads: 8 }),
  ).toHaveProperty("refusal");
});

test("an export this computer can never fit says so, and offers 1080p where that fits", () => {
  const refusal = (plan: { total: number; fitsHd: boolean }) =>
    planCaptureBrowsers({
      available: 3 * GiB,
      frames: 1620,
      outputPixels: 3840 * 2160,
      codec: "prores",
      threads: 8,
      ...plan,
      total: plan.total * GiB,
    });
  const never =
    "This export needs about 4.8 GB of free memory and this computer has 3.8 GB in all.";
  expect(refusal({ total: 3.8, fitsHd: true })).toEqual({
    refusal: `${never} Export it at 1080p instead.`,
  });
  expect(refusal({ total: 3.8, fitsHd: false })).toEqual({
    refusal: `${never} Export it on a computer with more memory.`,
  });
  expect(refusal({ total: 7.8, fitsHd: true })).toEqual({
    refusal:
      "This export needs about 4.8 GB of free memory and 3.0 GB is free. Close other apps and try again.",
  });
});

test("source parts give up decoder threads, then encoders, before an export is refused", () => {
  // Two parts of eight 4K 10-bit HEVC sources ran an 8-core, 8 GB machine out of memory.
  const plan = (available: number, beside = 0) =>
    planSourceParts({
      available: available * GiB,
      total: 7.8 * GiB,
      beside: beside * GiB,
      parts: 2,
      pictureBytes: 8 * 3840 * 2160 * 3,
      outputPixels: 3840 * 2160,
      threads: 8,
      decodeThreads: 9,
    });
  expect(plan(60)).toEqual({ encoders: Math.min(PARALLEL_ENCODES, 2) });
  expect(plan(12)).toEqual(
    PARALLEL_ENCODES === 1
      ? { encoders: 1 }
      : { encoders: 2, decodeThreads: 4 },
  );
  expect(plan(6)).toEqual({ encoders: 1, decodeThreads: 2 });
  expect(plan(4.1)).toEqual({ encoders: 1, decodeThreads: 1 });
  expect(plan(3.8)).toEqual({
    refusal:
      "This export needs about 4.1 GB of free memory and 3.8 GB is free. Close other apps and try again.",
  });
  expect(plan(6, 3)).toHaveProperty("refusal");
});

test("a short range uses two browsers, a long one more", () => {
  const light = { available: 14 * GiB };
  expect(planCaptureBrowsers({ ...light, frames: 150 })).toMatchObject({
    browsers: 2,
  });
  expect(planCaptureBrowsers({ ...light, frames: 30 })).toMatchObject({
    browsers: 1,
  });
  const long = planCaptureBrowsers({ ...light, frames: 1350 });
  expect("browsers" in long && long.browsers).toBeGreaterThan(2);
});

test("browsers capturing beside FFmpeg's source encoders leave room for them", () => {
  // A 1080p timeline where some frames draw from the sources.
  const plan = { available: 3.5 * GiB, frames: 150 };
  expect(planCaptureBrowsers(plan)).toMatchObject({ browsers: 1 });
  expect(
    planCaptureBrowsers({ ...plan, sourcePixels: 1920 * 1080 }),
  ).toMatchObject({ overlap: false });
});

test("a 4K export leaves room for its encoder, which ProRes needs most of", () => {
  // At 4K the encoder held 2.3 GB for H.264 and 4.0 GB for ProRes beside the browsers.
  const plan = { frames: 150 };
  const uhd = 3840 * 2160;
  expect(
    planCaptureBrowsers({
      ...plan,
      available: 7 * GiB,
      outputPixels: 1920 * 1080,
    }),
  ).toMatchObject({ browsers: 2 });
  expect(
    planCaptureBrowsers({ ...plan, available: 5.1 * GiB, outputPixels: uhd }),
  ).toHaveProperty("refusal");
  expect(
    planCaptureBrowsers({ ...plan, available: 9.3 * GiB, outputPixels: uhd }),
  ).toMatchObject({ browsers: 2 });
  expect(
    planCaptureBrowsers({
      ...plan,
      available: 9.3 * GiB,
      outputPixels: uhd,
      codec: "prores",
    }),
  ).toMatchObject({ browsers: 1 });
});

test("titles capture beside the encode only when it costs them no browsers", () => {
  const pixels = 1920 * 1080;
  // A 4 s lower third wants two browsers, which fit beside the encoders.
  expect(
    planTitleCapture({ available: 12 * GiB, frames: 120, pixels }),
  ).toMatchObject({ browsers: 2, overlap: true });
  // With room for its one browser beside a single encoder, the title captures first rather
  // than hold the encode to that encoder, unless the machine encodes one part at a time anyway.
  expect(
    planTitleCapture({ available: 5.75 * GiB, frames: 120, pixels }),
  ).toMatchObject({ browsers: 1, overlap: PARALLEL_ENCODES === 1 });
  // Short of the full reserve, one browser runs and then one encoder, never both.
  expect(
    planTitleCapture({ available: 5 * GiB, frames: 120, pixels }),
  ).toMatchObject({ browsers: 1, overlap: false });
  // A title over most of a 3:00 cut gets more browsers first than the encoders leave room for,
  // and beside the encode nothing would hide the slower capture.
  expect(
    planTitleCapture({ available: 15.5 * GiB, frames: 5100, pixels }),
  ).toMatchObject({ browsers: 5, overlap: false });
});

test("scenes without video draw beside each other in the memory a second footage browser needs", () => {
  const pixels = 1080 * 1920;
  const scenes = (available: number) =>
    planTitleCapture({ available: available * GiB, frames: 120, pixels });
  expect(scenes(4)).toMatchObject({ browsers: 1, sceneBrowsers: 1 });
  expect(scenes(7)).toMatchObject({
    browsers: 1,
    sceneBrowsers: PARALLEL_ENCODES,
  });
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a capture page never loads the media it draws from extracted frames or mixes from the file",
  async () => {
    // Each clip that loaded its source kept about 48 MB, so a 1,000-clip timeline ran out of memory.
    const root = await mkdtemp(join(tmpdir(), "cutroom-capture-media-"));
    const logs = `${root}-logs`;
    const scratchDir = `${root}-scratch`;
    await mkdir(logs);
    process.env.CUTROOM_TEST_NET_LOGS = logs;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/net-log-render-worker.ts"),
      directExport: false,
    });
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i testsrc2=size=320x180:rate=30:duration=2 -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 -pix_fmt yuv420p -shortest ${join(root, "take.mp4")}`;
      const clips = [0, 1]
        .map(
          (i) =>
            `<video id="v${i}" src="take.mp4" muted data-start="${i}" data-duration="1" data-media-start="${i}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>\n<audio id="a${i}" src="take.mp4" data-start="${i}" data-duration="1" data-media-start="${i}" data-track-index="1"></audio>`,
        )
        .join("\n");
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body><main data-composition-id="main" data-width="320" data-height="180" data-duration="2">\n${clips}\n</main></body></html>`,
      );
      // A marked range renders in chunks; the whole timeline in one capture.
      for (const range of [{ start: 0, end: 60 }, null]) {
        await rm(logs, { recursive: true, force: true });
        await mkdir(logs);
        const name = range ? "range" : "whole";
        const state = workers.start(
          {
            project: { id: name, dir: root },
            outputPath: join(root, `${name}.mp4`),
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "draft",
            jobId: name,
          },
          { filename: `${name}.mp4`, directory: root, range },
        );
        const deadline = Date.now() + 60_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(20);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        const logged = await Promise.all(
          (await readdir(logs))
            .filter((file) => file.endsWith(".json"))
            .map((file) => readFile(join(logs, file), "utf8")),
        );
        // The probe page reads the file's metadata; the capture pages draw the extracted frames.
        const capturing = logged.filter((log) =>
          log.includes("__hyperframes_video_frames__"),
        );
        expect(capturing.length).toBeGreaterThan(0);
        expect(capturing.filter((log) => log.includes("take.mp4")).length).toBe(
          0,
        );
      }
    } finally {
      delete process.env.CUTROOM_TEST_NET_LOGS;
      await workers.cancelAll();
      for (const path of [root, logs, scratchDir])
        await rm(path, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a page that read an unstated length fetches no more sound once it captures",
  async () => {
    // It downloaded every sound it reached: a 3-minute capture of large recordings held 4.5 GB.
    const root = await mkdtemp(join(tmpdir(), "cutroom-capture-sound-"));
    const logs = `${root}-logs`;
    const scratchDir = `${root}-scratch`;
    await mkdir(logs);
    process.env.CUTROOM_TEST_NET_LOGS = logs;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/net-log-render-worker.ts"),
      directExport: false,
    });
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i testsrc2=size=320x180:rate=30:duration=6 -pix_fmt yuv420p ${join(root, "take.mp4")}`;
      await Bun.$`ffmpeg -v error -f lavfi -i anoisesrc=sample_rate=48000:duration=60 -ac 2 ${join(root, "sound.wav")}`;
      const clips = [0, 1, 2]
        .map(
          (i) =>
            `<video id="v${i}" src="take.mp4" muted data-start="${i}" data-duration="1" data-media-start="${i}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>\n<audio id="a${i}" src="sound.wav" data-start="${i}" data-duration="1" data-media-start="${i * 20}" data-track-index="1"></audio>`,
        )
        .join("\n");
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="0">\n${clips}\n</main></body></html>`,
      );
      const state = workers.start(
        {
          project: { id: "sound", dir: root },
          outputPath: join(root, "sound.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "sound",
        },
        { filename: "sound.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const pages = await Promise.all(
        (await readdir(logs))
          .filter((file) => file.endsWith(".json"))
          .map((file) => readFile(join(logs, file), "utf8")),
      );
      // The log is in time order, so a page's sound requests all come before its first frame.
      const captured = pages.flatMap((log) => {
        const first = log.indexOf("__hyperframes_video_frames__");
        return first === -1 ? [] : [[log.slice(0, first), log.slice(first)]];
      });
      expect(captured.some(([before]) => before!.includes("sound.wav"))).toBe(
        true,
      );
      expect(
        captured.filter(([, after]) => after!.includes("sound.wav")),
      ).toHaveLength(0);
    } finally {
      delete process.env.CUTROOM_TEST_NET_LOGS;
      await workers.cancelAll();
      for (const path of [root, logs, scratchDir])
        await rm(path, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a held video with a poster attribute is drawn at its source size",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-held-poster-"));
    const workers = createRenderWorkers({
      scratchDir: `${root}-scratch`,
      directExport: false,
    });
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i color=c=white:size=320x180:rate=30:duration=1 -pix_fmt yuv420p ${join(root, "take.mp4")}`;
      // The caption sub-composition leaves the document unscoped, as captions do.
      await writeFile(
        join(root, "caption.html"),
        `<template><div data-composition-id="caption" data-width="320" data-height="180" data-duration="1"></div></template>`,
      );
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="320" data-height="180" data-duration="1" style="background:#000">
<video id="v" src="take.mp4" poster="" muted data-start="0" data-duration="1" data-media-start="0" data-track-index="0" style="position:absolute;left:0;top:0"></video>
<div data-composition-id="caption" data-composition-src="caption.html" data-start="0" data-duration="1" data-track-index="1"></div>
</main></body></html>`,
      );
      const output = join(root, "range.mp4");
      const state = workers.start(
        {
          project: { id: "poster", dir: root },
          outputPath: output,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "poster",
        },
        {
          filename: "range.mp4",
          directory: root,
          range: { start: 0, end: 15 },
        },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      // A video left at the default 300x150 box leaves the bottom-right corner black.
      const corner =
        await Bun.$`ffmpeg -v error -i ${output} -vf crop=10:20:310:160 -frames:v 1 -f rawvideo -pix_fmt gray -`.arrayBuffer();
      const bytes = new Uint8Array(corner);
      expect(Math.min(...bytes)).toBeGreaterThan(200);
    } finally {
      await workers.cancelAll();
      for (const path of [root, `${root}-scratch`])
        await rm(path, { recursive: true, force: true });
    }
  },
  120_000,
);
