import { expect, test } from "bun:test";
import {
  PARALLEL_ENCODES,
  planCaptureBrowsers,
  planTitleCapture,
} from "../src/server/hyperframes/exportMemory";
import {
  captureDocument,
  countCaptureMedia,
  loadedMedia,
  timedCaptureMedia,
} from "../src/server/hyperframes/captureWorkload";

const GiB = 1024 ** 3;

test("capture memory follows selected runs in export time, including transition handles", () => {
  const html = `<!doctype html><html><head></head><body><main data-composition-id="main">
  <video data-start="0" data-duration="2.2"></video>
  <video data-start="1.8" data-duration="2.2"></video>
  <audio data-start="8" data-duration="2"></audio>
  <video data-start="16" data-duration="2"></video>
  </main></body></html>`;
  const workload = {
    mediaClips: 4,
    durationFrames: 540,
    fps: { num: 30, den: 1 },
    timedMedia: timedCaptureMedia(html),
  };
  const fps = { num: 60, den: 1 };
  const runs = [
    { start: 120, end: 125 },
    { start: 970, end: 975 },
  ];
  expect(countCaptureMedia(workload, fps, runs)).toBe(3);
  expect(countCaptureMedia(workload, fps, [{ start: 550, end: 575 }])).toBe(1);
  expect(countCaptureMedia(workload, fps, undefined)).toBe(4);
  const scripted = html.replace(
    "</head>",
    "<script>document.querySelector('video').play()</script></head>",
  );
  expect(
    countCaptureMedia(
      { ...workload, timedMedia: timedCaptureMedia(scripted) },
      fps,
      runs,
    ),
  ).toBe(4);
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
  // Disabled, as a Resolve layer leaves every other clip: neither drawn nor heard, even in range.
  expect(kept).toContain('id="off" data-cutroom-idle-src="off.mp4"');
  expect(loadedMedia(kept, true)).toBe(5);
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

test("capture browsers are charged for the media they load, not disabled clips or refused sound", () => {
  const html = `<!doctype html><html><head></head><body><main data-composition-id="main">
  <video data-start="0" data-duration="2"></video>
  <video data-start="2" data-duration="2" data-hidden></video>
  <audio data-start="0" data-duration="4"></audio>
  <div data-hidden><video data-start="4" data-duration="2"></video></div>
  </main></body></html>`;
  expect(loadedMedia(html, true)).toBe(2);
  expect(loadedMedia(html, false)).toBe(1);
});

test("a 280-clip timeline starts one capture browser where HyperFrames started five", () => {
  // Five started with 14 GiB free and took the machine to 3 GiB within seconds.
  expect(
    planCaptureBrowsers({ available: 14 * GiB, mediaClips: 280, frames: 150 }),
  ).toMatchObject({ browsers: 1 });
});

test("an export that would exhaust memory is refused with what it needs", () => {
  const plan = planCaptureBrowsers({
    available: 5 * GiB,
    mediaClips: 280,
    frames: 150,
  });
  expect(plan).toEqual({
    refusal:
      "This export needs about 7.3 GB of free memory and 5.0 GB is free. Close other apps and try again.",
  });
});

test("the need is rounded up and the free memory down, so a refusal never reads as enough", () => {
  // 3.76 GiB needed with 3.75 GiB free once read as "3.8 GB ... and 3.8 GB is free".
  const plan = planCaptureBrowsers({
    available: 3.751 * GiB,
    mediaClips: 1,
    frames: 0,
  });
  expect(plan).toEqual({
    refusal:
      "This export needs about 3.8 GB of free memory and 3.7 GB is free. Close other apps and try again.",
  });
});

test("short memory runs fewer source encoders beside the browser before it refuses", () => {
  // Review 7's 112 captured frames of a 1080p export, refused at 6.2 GB free for wanting 7.1 GB.
  const plan = {
    mediaClips: 3,
    frames: 112,
    sourcePixels: 1920 * 1080,
    outputPixels: 1920 * 1080,
  };
  const encoders = (available: number) => {
    const planned = planCaptureBrowsers({
      ...plan,
      available: available * GiB,
    });
    return "encoders" in planned ? planned.encoders : planned.refusal;
  };
  expect(encoders(7.1)).toBe(Math.min(PARALLEL_ENCODES, 4));
  expect(encoders(6.2)).toBe(Math.min(PARALLEL_ENCODES, 2));
  expect(encoders(4.8)).toBe(1);
  expect(encoders(4.6)).toBe(
    "This export needs about 4.7 GB of free memory and 4.6 GB is free. Close other apps and try again.",
  );
});

test("a short range uses two browsers, a long one on a light timeline more", () => {
  const light = { available: 14 * GiB, mediaClips: 16 };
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
  // A 280-clip timeline at 1080p, where some frames draw from the sources.
  const plan = { available: 7.5 * GiB, mediaClips: 280, frames: 150 };
  expect(planCaptureBrowsers(plan)).toMatchObject({ browsers: 1 });
  expect(
    planCaptureBrowsers({ ...plan, sourcePixels: 1920 * 1080 }),
  ).toHaveProperty("refusal");
});

test("a long timeline with short captured runs accounts for its inactive media", () => {
  expect(
    planCaptureBrowsers({
      available: 13 * GiB,
      mediaClips: 60,
      mediaClipsOutsideRange: 978,
      frames: 720,
      sourcePixels: 1920 * 1080,
    }),
  ).toMatchObject({ browsers: 1 });
});

test("a 4K export leaves room for its encoder, which ProRes needs most of", () => {
  // At 4K the encoder held 2.3 GB for H.264 and 4.0 GB for ProRes beside the browsers.
  const plan = { mediaClips: 2, frames: 150 };
  const uhd = 3840 * 2160;
  expect(
    planCaptureBrowsers({
      ...plan,
      available: 6 * GiB,
      outputPixels: 1920 * 1080,
    }),
  ).toMatchObject({ browsers: 2 });
  expect(
    planCaptureBrowsers({ ...plan, available: 6 * GiB, outputPixels: uhd }),
  ).toHaveProperty("refusal");
  expect(
    planCaptureBrowsers({ ...plan, available: 8 * GiB, outputPixels: uhd }),
  ).toMatchObject({ browsers: 2 });
  expect(
    planCaptureBrowsers({
      ...plan,
      available: 8 * GiB,
      outputPixels: uhd,
      prores: true,
    }),
  ).toMatchObject({ browsers: 1 });
});

test("titles capture beside the encode only when it costs them no browsers", () => {
  const pixels = 1920 * 1080;
  // A 4 s lower third wants two browsers, which fit beside the encoders.
  expect(
    planTitleCapture({ available: 12 * GiB, frames: 120, pixels }),
  ).toEqual({ browsers: 2, overlap: true });
  // With room for its one browser beside a single encoder, the title captures first rather
  // than hold the encode to that encoder, unless the machine encodes one part at a time anyway.
  expect(
    planTitleCapture({ available: 5.25 * GiB, frames: 120, pixels }),
  ).toEqual({ browsers: 1, overlap: PARALLEL_ENCODES === 1 });
  // A title over most of a 3:00 cut gets more browsers first than the encoders leave room for,
  // and beside the encode nothing would hide the slower capture.
  expect(
    planTitleCapture({ available: 16 * GiB, frames: 5100, pixels }),
  ).toEqual({ browsers: 8, overlap: false });
});
