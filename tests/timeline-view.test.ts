import { waveformPeak } from "../src/client/timeline/math";
import { setRowHeight } from "../src/client/timeline/heights";
import { createViewport } from "../src/client/timeline/view";
import {
  rampSourceSeconds,
  resolveClip,
} from "../src/shared/timeline/clipTiming";
import { frames, pictureAt, sourceAt } from "../src/shared/timeline/piece";
import { expect, test } from "bun:test";
import { normalizeTimeline } from "../src/shared/timeline/apply";
import type { Clip, Timeline, Track } from "../src/shared/timeline/schema";
import {
  MAX_PPF,
  changedFrames,
  canvasPixel,
  clipBox,
  clipFitsCanvas,
  clipWidthZoom,
  clipWidthZooms,
  clipNamed,
  clipRuns,
  clipsByTrack,
  clipsInRange,
  cssEasing,
  cssMilliseconds,
  filmTileOffsets,
  fitPpf,
  frameAt,
  frameStep,
  majorTicks,
  agentSpans,
  clusterMarks,
  marksLabel,
  mountedRange,
  pageTarget,
  pictureSound,
  peakLevel,
  rowsBetween,
  scrollForAnchor,
  settledScroll,
  sliderToZoom,
  sourceSecondsPerPixel,
  tickStep,
  rulerLabel,
  tileTime,
  waveRanges,
  trackRows,
  zoomToSlider,
} from "../src/client/timeline/math";
import { localMediaPath, mediaName, sourceUrl } from "../src/shared/media";
import {
  clickSelection,
  emptySelection,
  gapStarts,
  marqueeSelection,
  pruneSelection,
  selectionAtPlayhead,
  autoSelectAt,
  selectionFromPlayhead,
  selectedSpan,
} from "../src/client/timeline/selection";
import { editKeys } from "../src/client/edit/keys";

const fps30 = { num: 30, den: 1 };
const ntsc = { num: 30_000, den: 1001 };

const clip = (
  id: string,
  track: number,
  start: number,
  duration: number,
  extra: Partial<Clip> = {},
): Clip => ({
  id,
  track,
  kind: "video",
  start,
  duration,
  mediaStart: 0,
  playbackRate: 1,
  src: "talk.mp4",
  sourceDuration: null,
  hasAudio: false,
  link: null,
  label: null,
  volume: null,
  opacity: null,
  x: null,
  y: null,
  scaleX: null,
  scaleY: null,
  rotation: null,
  crop: null,
  keyframes: null,
  text: null,
  title: null,
  region: null,
  adjustment: false,
  style: {},
  fadeIn: 0,
  fadeOut: 0,
  transitionIn: null,
  transitionOut: null,
  automation: null,
  fx: [],
  carve: null,
  grade: null,
  background: null,
  enabled: true,
  startRef: null,
  ...extra,
});
const track = (index: number, extra: Partial<Track> = {}): Track => ({
  index,
  kind: "video",
  name: null,
  locked: false,
  autoSelect: true,
  syncLock: true,
  enabled: true,
  muted: false,
  solo: false,
  volume: 1,
  fx: [],
  ...extra,
});
const timeline = (clips: Clip[], tracks: Track[]): Timeline =>
  normalizeTimeline({
    fps: fps30,
    duration: 900,
    tracks,
    clips,
    markers: [],
    range: { in: null, out: null },
  });

test("clip names and grouping switch at the exact projected widths", () => {
  const clips = [clip("a", 0, 0, 96), clip("b", 0, 96, 48)];
  const zooms = clipWidthZooms(clips);
  expect(clipNamed(96, clipWidthZoom(zooms, 0.499))).toBe(false);
  expect(clipNamed(96, clipWidthZoom(zooms, 0.5))).toBe(true);
  expect(clipNamed(48, clipWidthZoom(zooms, 0.999))).toBe(false);
  expect(clipNamed(48, clipWidthZoom(zooms, 1))).toBe(true);
  expect(clipRuns(clips, { bodyScale: 0.499 }).map((run) => run.clips)).toEqual(
    [clips],
  );
  expect(clipRuns(clips, { bodyScale: 0.5 })).toEqual([]);
});

test("after Fit only subpixel cuts stay on the canvas until both edges are usable", () => {
  const fit = 1 / 120;
  // A cut that filled a pixel at Fit gets its box as soon as the handoff ends.
  expect(clipFitsCanvas(120, fit)).toBe(true);
  expect(clipFitsCanvas(120, 1.5 * fit, fit)).toBe(false);
  // A half-pixel cut survives successive zoom steps, then gets a box at exactly 3 px.
  expect(clipFitsCanvas(60, 1.5 * fit, fit)).toBe(true);
  expect(clipFitsCanvas(60, 0.049, fit)).toBe(true);
  expect(clipFitsCanvas(60, 0.05, fit)).toBe(false);
});

test("a fractional display scale leaves no unpickable pixel between adjacent clips", () => {
  const ppf = 0.0219375;
  const before = clipBox({ start: 95_940, duration: 60 }, ppf);
  const after = clipBox({ start: 96_000, duration: 60 }, ppf);
  expect(Math.round(before.right * 1.25)).toBe(2633);
  expect(Math.round(after.left * 1.25)).toBe(2633);
  // A 92.8 CSS pixel pan at 125% moves the content by exactly 116 device pixels.
  const origin = 632 - 92.8;
  expect(canvasPixel(644, origin, 1.25)).toBe(131);
  expect(canvasPixel(643.9, origin, 1.25)).toBe(130);
  expect(canvasPixel(644, origin, 1.25, 0.8)).toBe(104);
});

test("a drag redraws the frames its clips held and hold, and whole joined bodies", () => {
  const a = clip("a", 0, 0, 40);
  const b = clip("b", 0, 40, 40);
  const c = clip("c", 0, 80, 40);
  const sound = clip("sound", 1, 0, 120, { kind: "audio" });
  const before = clipsByTrack([a, b, c, sound]);
  const trimmed = clipsByTrack([a, { ...b, duration: 30 }, c, sound]);
  // Wide clips: only the trimmed clip's old length, so its cut-off tail is cleared.
  expect(changedFrames(before, trimmed, 4)).toEqual({ from: 40, to: 80 });
  // Narrow clips of one source draw as one body, which the trim reshapes end to end.
  expect(changedFrames(before, trimmed, 0.01)).toEqual({ from: 0, to: 120 });
  expect(changedFrames(before, clipsByTrack([a, b, c]), 4)).toBeNull();
  // A graded clip's tiles bake for the whole view, so its edit redraws everything.
  const graded = { ...b, grade: { adjust: { exposure: 1 } } };
  expect(
    changedFrames(
      clipsByTrack([a, graded, c, sound]),
      clipsByTrack([a, { ...graded, duration: 30 }, c, sound]),
      4,
    ),
  ).toBeNull();
  // Trimming one narrow clip reshapes a graded neighbour drawn in the same body.
  const tinted = { ...c, grade: graded.grade };
  expect(
    changedFrames(
      clipsByTrack([a, b, tinted]),
      clipsByTrack([a, { ...b, duration: 30 }, tinted]),
      0.01,
    ),
  ).toBeNull();
  // Ending an overlap regroups the narrow clips after it, which are not the trimmed clip.
  const over = { ...a, duration: 50, src: "other.mp4" };
  expect(
    changedFrames(
      clipsByTrack([over, b, c]),
      clipsByTrack([{ ...over, duration: 40 }, b, c]),
      0.01,
    ),
  ).toBeNull();
});

test("same-source drawings stop at an intervening clip, overlap, gap or source change", () => {
  const a = clip("a", 0, 0, 4);
  const b = clip("b", 0, 4, 4, { mediaStart: 12 });
  const overlap = clip("overlap", 0, 6, 3, { src: "other.mp4" });
  const skipped = clip("skipped", 0, 8, 4, { src: "other.mp4" });
  const after = clip("after", 0, 12, 4);
  const beside = clip("beside", 0, 16, 4);
  const gap = clip("gap", 0, 21, 4);
  const source = clip("source", 0, 25, 4, { src: "other.mp4" });

  const grouped = (clips: Clip[]) =>
    clipRuns(clips, { bodyScale: 1 }).map((run) =>
      run.clips.map((part) => part.id),
    );
  expect(grouped([a, b, overlap, skipped, after, beside, gap, source])).toEqual(
    [["after", "beside"]],
  );
  expect(grouped([a, clip("wide", 0, 2, 12), b, after, beside])).toEqual([]);
  expect(grouped([a, b])).toEqual([["a", "b"]]);
  const partlyDisabled = [a, { ...b, enabled: false }];
  expect(grouped(partlyDisabled)).toEqual([]);
  expect(clipRuns(partlyDisabled).map((run) => run.clips)).toEqual([
    partlyDisabled,
  ]);
});

test("the ruler picks the smallest step that keeps labels 96px apart", () => {
  // 32 px per frame: every third frame would be 96px, but 3f is not a step, so 5f.
  expect(tickStep(32, fps30)).toEqual({ major: 5, minor: 1 });
  expect(tickStep(96, fps30)).toEqual({ major: 1, minor: null });
  // One second is exactly 96px wide.
  expect(tickStep(3.2, fps30)).toEqual({ major: 30, minor: 5 });
  // Just under: one second no longer fits, so two seconds, in six parts.
  expect(tickStep(3.19, fps30)).toEqual({ major: 60, minor: 10 });
  expect(tickStep(0.5, fps30)).toEqual({ major: 300, minor: 60 });
  // Two frames only split in half.
  expect(tickStep(48, fps30)).toEqual({ major: 2, minor: 1 });
  expect(tickStep(0.01, fps30)).toEqual({ major: 18_000, minor: 1_800 });
  // Beyond an hour per tick the ruler still keeps labels apart.
  expect(tickStep(0.000_01, fps30).major * 0.000_01).toBeGreaterThanOrEqual(96);
});

test("ruler steps count 30 frames per second at 29.97, as its timecode does", () => {
  expect(tickStep(3.2, ntsc)).toEqual({ major: 30, minor: 5 });
});

test("24 fps seconds divide into two-frame ticks, since five and ten do not fit", () => {
  expect(tickStep(4, { num: 24, den: 1 })).toEqual({ major: 24, minor: 2 });
});

test("ruler labels read in minutes and seconds, with frames at close zoom", () => {
  expect(rulerLabel(0, fps30, 30)).toBe("0:00");
  expect(rulerLabel(3_600, fps30, 30)).toBe("2:00");
  expect(rulerLabel(111_690, ntsc, 30)).toBe("1:02:03");
  expect(rulerLabel(155, ntsc, 5)).toBe("0:05 05f");
  expect(rulerLabel(111_690, ntsc, 5)).toBe("1:02:03 00f");
});

test("labelled ticks cover the mounted range from the step before it", () => {
  expect(majorTicks({ from: 70, to: 200 }, 60)).toEqual([60, 120, 180]);
  expect(majorTicks({ from: 60, to: 120 }, 60)).toEqual([60]);
});

test("a pixel maps to the frame under it and zoom holds the anchor frame still", () => {
  expect(frameAt(100, 0, 4)).toBe(25);
  expect(frameAt(101, 0, 4)).toBe(25);
  expect(frameAt(102, 0, 4)).toBe(26);
  expect(frameAt(100, 300, 4)).toBe(100);
  expect(frameAt(-50, 0, 4)).toBe(0);
  // Frame 100 sits under x=100 at 4 px per frame with 300px scrolled. Zooming to 8 keeps it there.
  const scroll = scrollForAnchor(100, 100, 8);
  expect(scroll).toBe(700);
  expect(frameAt(100, scroll, 8)).toBe(100);
  // Near the start there is nothing to scroll back to.
  expect(scrollForAnchor(5, 400, 8)).toBe(0);
});

test("zooming in from a wide fit keeps the anchor frame still, though the scroller keeps whole pixels", () => {
  // Ten minutes fitted in 976px is 0.054 px per frame: one pixel of scroll is 18 frames.
  const anchor = 613;
  let ppf = fitPpf(18_000, 1_008, fps30);
  let exact = 0;
  let native = 0;
  const frame = (exact + anchor) / ppf;
  while (ppf < MAX_PPF) {
    const from = settledScroll(exact, native);
    const under = (from + anchor) / ppf;
    ppf = Math.min(MAX_PPF, ppf * 1.05);
    exact = scrollForAnchor(under, anchor, ppf);
    native = Math.round(exact);
  }
  expect((settledScroll(exact, native) + anchor) / ppf).toBeCloseTo(frame, 6);
  // What is drawn is within the scroller's half pixel of it.
  expect(Math.abs((native + anchor) / ppf - frame)).toBeLessThan(0.02);
});

test("a scroll by the person, or the scroller's bounds, replaces the remembered offset", () => {
  expect(settledScroll(120.4, 120)).toBe(120.4);
  expect(settledScroll(120.4, 500)).toBe(500);
  expect(settledScroll(9_000.7, 8_640)).toBe(8_640);
});

test("looped playback pages once per wrap, and once each time the playhead nears the edge", () => {
  // 2 px per frame in a 1000px view, looping frames 100 to 900.
  const ppf = 2;
  const width = 1_000;
  let scroll = 0;
  const pages: number[] = [];
  const show = (frame: number) => {
    const target = pageTarget(frame * ppf - scroll, width, 1);
    if (target === null) return;
    scroll = Math.max(0, frame * ppf - target);
    pages.push(frame);
  };
  for (let frame = 100; frame < 900; frame++) show(frame);
  // 900px of the view is frame 450; the page puts it at 100px, so the next is 400 frames on.
  expect(pages).toEqual([450, 850]);
  for (let frame = 100; frame < 300; frame++) show(frame);
  // The wrap to the in point is one page back, not a page each way on consecutive frames.
  expect(pages).toEqual([450, 850, 100]);
  expect(scroll).toBe(100);
});

test("reverse playback pages at the left edge, and back to a playhead that is ahead of the view", () => {
  expect(pageTarget(101, 1_000, -1)).toBeNull();
  expect(pageTarget(100, 1_000, -1)).toBe(900);
  expect(pageTarget(1_200, 1_000, -1)).toBe(900);
  expect(pageTarget(-40, 1_000, -1)).toBe(900);
  // Forward: started past the threshold, or beyond the view, it still pages.
  expect(pageTarget(899, 1_000, 1)).toBeNull();
  expect(pageTarget(950, 1_000, 1)).toBe(100);
  expect(pageTarget(2_656, 1_000, 1)).toBe(100);
});

test("fit shows the whole timeline and the slider runs from fit to the closest zoom", () => {
  const fit = fitPpf(9_000, 1_232, fps30);
  expect(9_000 * fit).toBeCloseTo(1_200);
  // An empty timeline shows ten seconds; a few frames never zoom past the closest zoom.
  expect(fitPpf(0, 1_232, fps30)).toBe(4);
  expect(fitPpf(10, 1_232, fps30)).toBe(MAX_PPF);
  expect(zoomToSlider(fit, fit)).toBe(0);
  // A ripple holds the earlier scale until its gap closes, even when the new Fit is closer.
  expect(zoomToSlider(fit / 2, fit)).toBe(0);
  expect(zoomToSlider(MAX_PPF, fit)).toBe(1);
  expect(sliderToZoom(0.5, fit)).toBeCloseTo(Math.sqrt(fit * MAX_PPF));
  expect(zoomToSlider(sliderToZoom(0.3, fit), fit)).toBeCloseTo(0.3);
  expect(sliderToZoom(4, fit)).toBe(MAX_PPF);
});

test("video tracks stack upward from the divider and audio downward", () => {
  const sizes = { video: 56, audio: 44, seam: 1, divider: 2 };
  const layout = trackRows(
    [
      track(0),
      track(1, { kind: "audio" }),
      track(2),
      track(3, { kind: "audio" }),
    ],
    sizes,
  );
  expect(layout.rows.map((row) => [row.id, row.track.index, row.top])).toEqual([
    ["V2", 2, 0],
    ["V1", 0, 57],
    ["A1", 1, 116],
    ["A2", 3, 161],
  ]);
  expect(layout.dividerTop).toBe(114);
  expect(layout.height).toBe(206);
  expect(rowsBetween(layout.rows, 56, 117).map((row) => row.id)).toEqual([
    "V1",
    "A1",
  ]);
  // An empty timeline still shows one video and one audio track.
  expect(
    trackRows([], sizes).rows.map((row) => [
      row.id,
      row.track.index,
      row.track.kind,
    ]),
  ).toEqual([
    ["V1", 0, "video"],
    ["A1", 1, "audio"],
  ]);
  // A kind with no track yet gets an empty row on a free index, so it is never created over
  // an existing track or as the other kind.
  expect(
    trackRows([track(1, { kind: "audio", locked: true })], sizes).rows.map(
      (row) => [row.id, row.track.index, row.track.kind],
    ),
  ).toEqual([
    ["V1", 0, "video"],
    ["A1", 1, "audio"],
  ]);
  expect(
    trackRows([track(0), track(1)], sizes).rows.map((row) => [
      row.id,
      row.track.index,
    ]),
  ).toEqual([
    ["V2", 1],
    ["V1", 0],
    ["A1", 2],
  ]);
});

test("normal density shares the timeline's height, V1 and A1 first, and keeps a stored height", () => {
  const tracks = [
    track(0),
    track(1, { kind: "audio" }),
    track(2),
    track(3),
    track(4, { kind: "audio" }),
    track(5, { kind: "audio" }),
    track(6, { kind: "audio" }),
  ];
  const seams = 7 + 2;
  const heights = (height: number, saved = {}) =>
    trackRows(tracks, {
      video: 56,
      audio: 44,
      seam: 1,
      divider: 2,
      heights: saved,
      fill: { height, compact: 32 },
    }).rows.map((row) => row.height);
  const total = (rows: number[]) =>
    rows.reduce((sum, row) => sum + row, 0) + seams;
  // Too short for every lane: each keeps its least height, and the lanes scroll.
  const least = [32, 32, 46, 46, 32, 32, 32];
  expect(heights(120)).toEqual(least);
  expect(heights(total(least))).toEqual(least);
  // Rounding leaves less than a pixel a lane of a height they can fill.
  for (const height of [313, 400, 500]) {
    const [v3, v2, v1, a1, a2] = heights(height);
    // 16 px stay free under the last track, for a file dropped as new sound.
    expect(total(heights(height))).toBeLessThanOrEqual(height - 16);
    expect(total(heights(height))).toBeGreaterThan(height - 16 - tracks.length);
    expect(v3).toBe(v2!);
    expect(v1).toBeGreaterThan(a1!);
    expect(a1).toBeGreaterThan(v2!);
    expect(v2).toBeGreaterThan(a2!);
  }
  // Past every lane's most, the rest stays empty.
  expect(heights(900)).toEqual([64, 64, 128, 104, 56, 56, 56]);
  expect(heights(313, { 0: 72 })[2]).toBe(72);
  expect(heights(313, { 2: 51 })[1]).toBe(51);
  expect(total(heights(400, { 1: 72 }))).toBeGreaterThan(384 - tracks.length);
});

test("dragging a shared row back to its old height restores every lane exactly", () => {
  const tracks = [track(0), track(1, { kind: "audio" }), track(2)];
  const sizes = {
    video: 56,
    audio: 44,
    seam: 1,
    divider: 2,
    fill: { height: 230, compact: 32 },
  };
  const layout = trackRows(tracks, sizes);
  const v1 = layout.rows[1]!;
  const heights = setRowHeight(layout, sizes, v1, v1.height);
  expect(trackRows(tracks, { ...sizes, heights }).rows).toEqual(layout.rows);
});

test("new-track bands use the same row geometry as the created tracks", () => {
  const tracks = [track(0), track(1, { kind: "audio" })];
  for (const height of [28, 200]) {
    const sizes = {
      video: 96,
      audio: 80,
      seam: 1,
      divider: 2,
      heights: { "0": height, "1": height },
    };
    const layout = trackRows(tracks, { ...sizes, dropZones: true });
    for (const kind of ["video", "audio"] as const) {
      const preview = layout.newRows[kind];
      const created = trackRows([...tracks, preview.track], sizes).rows.find(
        (row) => row.track.index === preview.track.index,
      )!;
      expect(preview.height).toBe(created.height);
      expect(preview.top + preview.height).toBeLessThan(layout.height);
      expect(preview.top).toBe(created.top);
      expect(layout.rows).toEqual(trackRows(tracks, sizes).rows);
    }
  }
});

test("the mounted range holds until the view leaves it or it grows too long", () => {
  const first = mountedRange(null, { from: 100, to: 200 });
  expect(first).toEqual({ from: 50, to: 250 });
  // Scrolling inside the overscan keeps the same range, so nothing renders.
  expect(mountedRange(first, { from: 140, to: 240 })).toBe(first);
  expect(mountedRange(first, { from: 160, to: 260 })).toEqual({
    from: 110,
    to: 310,
  });
  // Zooming in keeps it until the view is under a quarter of what is mounted.
  expect(mountedRange(first, { from: 100, to: 150 })).toBe(first);
  expect(mountedRange(first, { from: 100, to: 140 })).toEqual({
    from: 80,
    to: 160,
  });
  expect(mountedRange(null, { from: 0, to: 100 }).from).toBe(0);
});

test("only clips touching the range are mounted, including a long clip that starts before it", () => {
  const clips = [
    clip("long", 0, 0, 500),
    clip("a", 0, 10, 10),
    clip("b", 0, 100, 50),
    clip("c", 0, 150, 50),
    clip("d", 0, 600, 10),
  ];
  const track = clipsByTrack(clips).get(0)!;
  const ids = (from: number, to: number) =>
    clipsInRange(track, { from, to }).map((item) => item.id);
  expect(ids(120, 160)).toEqual(["long", "b", "c"]);
  // Ranges are half-open: a clip ending at 150 is not in [150, 200).
  expect(ids(150, 200)).toEqual(["long", "c"]);
  expect(ids(500, 600)).toEqual([]);
  expect(ids(500, 601)).toEqual(["d"]);
  expect(ids(700, 900)).toEqual([]);
});

const edit = timeline(
  [
    clip("v1", 0, 0, 100, { link: "a" }),
    clip("v2", 0, 100, 100),
    clip("v3", 0, 200, 100),
    clip("a1", 1, 0, 100, { kind: "audio", link: "a" }),
    clip("a2", 1, 150, 100, { kind: "audio" }),
    clip("t1", 2, 120, 30),
    clip("m1", 3, 0, 300, { kind: "audio" }),
  ],
  [
    track(0),
    track(1, { kind: "audio" }),
    track(2),
    track(3, { kind: "audio", locked: true }),
  ],
);
// Top to bottom as displayed: V2, V1, A1, A2.
const order = [2, 0, 1, 3];
const plain = { toggle: false, range: false, alone: false };
const ids = (selection: { ids: ReadonlySet<string> }) =>
  [...selection.ids].sort();

test("a click selects a clip with its linked partner; Alt leaves the partner out", () => {
  const picked = clickSelection(edit, order, emptySelection, "v1", plain);
  expect(ids(picked)).toEqual(["a1", "v1"]);
  expect(picked.anchor).toBe("v1");
  expect(ids(clickSelection(edit, order, picked, "v2", plain))).toEqual(["v2"]);
  expect(
    ids(
      clickSelection(edit, order, emptySelection, "v1", {
        ...plain,
        alone: true,
      }),
    ),
  ).toEqual(["v1"]);
});

test("Ctrl-click adds and removes a clip without touching the rest", () => {
  const toggle = { ...plain, toggle: true };
  const one = clickSelection(edit, order, emptySelection, "v2", plain);
  const two = clickSelection(edit, order, one, "t1", toggle);
  expect(ids(two)).toEqual(["t1", "v2"]);
  expect(ids(clickSelection(edit, order, two, "v2", toggle))).toEqual(["t1"]);
  // Removing a linked clip removes its partner too.
  const linked = clickSelection(edit, order, two, "v1", toggle);
  expect(ids(linked)).toEqual(["a1", "t1", "v1", "v2"]);
  expect(ids(clickSelection(edit, order, linked, "a1", toggle))).toEqual([
    "t1",
    "v2",
  ]);
});

test("Shift-click selects everything between the anchor and the clip, across the tracks between", () => {
  const range = { ...plain, range: true };
  const anchor = clickSelection(edit, order, emptySelection, "t1", plain);
  // From the title on V2 down to a2 on A1: V2, V1 and A1 between frames 120 and 250.
  const picked = clickSelection(edit, order, anchor, "a2", range);
  expect(ids(picked)).toEqual(["a2", "t1", "v2", "v3"]);
  // The anchor stays, so a second Shift-click re-ranges from the same clip.
  expect(picked.anchor).toBe("t1");
  expect(ids(clickSelection(edit, order, picked, "v2", range))).toEqual([
    "t1",
    "v2",
  ]);
  // With nothing to range from, Shift-click is a plain click.
  expect(ids(clickSelection(edit, order, emptySelection, "v3", range))).toEqual(
    ["v3"],
  );
});

test("clips on a locked track cannot be selected by click, marquee, or Shift+V", () => {
  expect(clickSelection(edit, order, emptySelection, "m1", plain)).toBe(
    emptySelection,
  );
  expect(
    ids(marqueeSelection(edit, [0, 1, 2, 3], { from: 0, to: 900 })),
  ).toEqual(["a1", "a2", "t1", "v1", "v2", "v3"]);
  expect(ids(selectionAtPlayhead(edit, 130))).toEqual(["t1", "v2"]);
});

test("a marquee selects what it touches, plus linked partners, and adds to a held selection", () => {
  // Frames 90 to 100 on V1 only: v1 ends at 100, v2 starts there and is not touched.
  expect(ids(marqueeSelection(edit, [0], { from: 90, to: 100 }))).toEqual([
    "a1",
    "v1",
  ]);
  const held = clickSelection(edit, order, emptySelection, "v3", plain);
  expect(
    ids(marqueeSelection(edit, [2], { from: 100.5, to: 125.2 }, held)),
  ).toEqual(["t1", "v3"]);
  expect(ids(marqueeSelection(edit, [2], { from: 0, to: 100 }))).toEqual([]);
});

test("Shift+V selects the shot under the playhead and what sits within it, leaving out clips that reach past it", () => {
  const unlocked = timeline(edit.clips, [
    track(0),
    track(1, { kind: "audio" }),
    track(2),
    track(3, { kind: "audio" }),
  ]);
  // v2 runs 100 to 200: the title inside it comes along, the bed under all three shots does not.
  expect(ids(selectionAtPlayhead(unlocked, 130))).toEqual(["t1", "v2"]);
  // a2 starts inside v2 but runs on to 250, so Shift+X cuts it at the range instead.
  expect(ids(selectionAtPlayhead(unlocked, 160))).toEqual(["v2"]);
  // The shot's linked sound defines the span with it.
  expect(ids(selectionAtPlayhead(unlocked, 50))).toEqual(["a1", "v1"]);
});

test("Shift+V leaves out a clip whose linked sound runs past the shot", () => {
  // Shot and voice 0 to 10 s; B-roll on V2 4 to 8 s, its natural sound 4 to 13 s.
  const probe = timeline(
    [
      clip("a", 0, 0, 300, { link: "a" }),
      clip("a-voice", 1, 0, 300, { kind: "audio", link: "a" }),
      clip("broll", 2, 120, 120, { link: "b" }),
      clip("nat", 3, 120, 270, { kind: "audio", link: "b" }),
    ],
    [
      track(0),
      track(1, { kind: "audio" }),
      track(2),
      track(3, { kind: "audio" }),
    ],
  );
  // Taking the B-roll would close 0 to 13 s, cutting 3 s off the next shot.
  expect(ids(selectionAtPlayhead(probe, 150))).toEqual(["a", "a-voice"]);
});

test("in a picture gap, Shift+V and Q take the voice, not the grade or bed over it", () => {
  const gap = timeline(
    [
      clip("shot", 0, 0, 100),
      clip("voice", 1, 120, 60, { kind: "audio" }),
      clip("bed", 2, 0, 900, { kind: "audio" }),
      clip("grade", 3, 0, 900, {
        kind: "element",
        src: null,
        adjustment: true,
      }),
    ],
    [
      track(0),
      track(1, { kind: "audio" }),
      track(2, { kind: "audio" }),
      track(3),
    ],
  );
  expect(autoSelectAt(gap, 150).map(({ id }) => id)).toEqual([
    "voice",
    "bed",
    "grade",
  ]);
  expect(ids(selectionAtPlayhead(gap, 150))).toEqual(["voice"]);
  expect(
    editKeys.trimRippleStartToPlayhead.commands(gap, {
      selection: new Set(),
      frame: 150,
    }),
  ).toMatchObject([{ type: "trim", clipId: "voice", edge: "start" }]);
  // With nothing else under the playhead, the grade is the target.
  const alone = timeline(
    gap.clips.filter(({ id }) => id === "grade"),
    gap.tracks,
  );
  expect(ids(selectionAtPlayhead(alone, 150))).toEqual(["grade"]);
});

test("Shift+V skips tracks with auto-select off", () => {
  const off = timeline(
    edit.clips.filter((item) => item.track !== 3),
    [track(0, { autoSelect: false }), track(1, { kind: "audio" }), track(2)],
  );
  expect(ids(selectionAtPlayhead(off, 50))).toEqual(["a1"]);
  // The frame a clip ends on belongs to the next clip.
  expect(ids(selectionAtPlayhead(edit, 100))).toEqual(["v2"]);
});

test("Y selections compare starts, skip locked tracks, and do not pull in links from excluded tracks", () => {
  const off = timeline(edit.clips, [
    track(0),
    track(1, { kind: "audio", autoSelect: false }),
    track(2),
    track(3, { kind: "audio", locked: true }),
  ]);
  expect(ids(selectionFromPlayhead(off, 0, "forward"))).toEqual([
    "t1",
    "v1",
    "v2",
    "v3",
  ]);
  expect(ids(selectionFromPlayhead(off, 100, "forward"))).toEqual([
    "t1",
    "v2",
    "v3",
  ]);
  expect(ids(selectionFromPlayhead(off, 101, "forward"))).toEqual(["t1", "v3"]);
  expect(ids(selectionFromPlayhead(off, 100, "backward"))).toEqual([
    "v1",
    "v2",
  ]);
  expect(ids(selectionFromPlayhead(off, 0, "forward", true))).toEqual([
    "a1",
    "a2",
    "t1",
    "v1",
    "v2",
    "v3",
  ]);
  expect(ids(selectionFromPlayhead(off, 100, "backward", true))).toEqual([
    "a1",
    "v1",
    "v2",
  ]);
  expect(selectionFromPlayhead(off, 300, "forward")).toEqual(emptySelection);
});

test("a selection drops clips that were removed or whose track was locked", () => {
  const picked = marqueeSelection(edit, [0, 2], { from: 0, to: 900 });
  expect(pruneSelection(edit, picked)).toBe(picked);
  const locked = timeline(
    edit.clips.filter((item) => item.id !== "v3"),
    [track(0), track(1, { kind: "audio" }), track(2, { locked: true })],
  );
  expect(ids(pruneSelection(locked, { ...picked, anchor: "t1" }))).toEqual([
    "a1",
    "v1",
    "v2",
  ]);
  expect(pruneSelection(locked, { ...picked, anchor: "t1" }).anchor).toBeNull();
});

test("a stretch picked on the scene strip moves with its clips and is let go once they are trimmed", () => {
  const v1 = edit.clips.find(({ id }) => id === "v1")!;
  const picked = {
    ids: new Set(["v1"]),
    anchor: null,
    scene: { from: v1.start + 10, to: v1.start + 40, clips: [v1] },
  };
  const changed = (patch: Partial<Clip>) =>
    timeline(
      edit.clips.map((item) => (item === v1 ? { ...item, ...patch } : item)),
      edit.tracks,
    );
  expect(pruneSelection(changed({ label: "Renamed" }), picked)).toBe(picked);
  expect(
    pruneSelection(changed({ start: v1.start + 25 }), picked).scene,
  ).toMatchObject({ from: v1.start + 35, to: v1.start + 65 });
  expect(
    pruneSelection(changed({ duration: v1.duration - 5 }), picked),
  ).toEqual(emptySelection);
});

test("motion durations read the same from dev and minified CSS", () => {
  expect(cssMilliseconds("220ms")).toBe(220);
  expect(cssMilliseconds(" .22s")).toBe(220);
  // Reduced motion collapses movement to zero, which the timeline takes as no animation.
  expect(cssMilliseconds("0s")).toBe(0);
});

test("the canvas eases a sliding clip on the same curve the browser eases its box", () => {
  // A symmetric curve is half the way at half the time.
  expect(cssEasing("cubic-bezier(0.42, 0, 0.58, 1)")(0.5)).toBeCloseTo(0.5, 4);
  // The edit slide's curve as minified CSS writes it: slow to start, and always moving forward.
  const ease = cssEasing("cubic-bezier(.77, 0, .175, 1)");
  expect([ease(0), ease(1)]).toEqual([0, 1]);
  expect(ease(0.25)).toBeLessThan(0.1);
  const samples = Array.from({ length: 11 }, (_, step) => ease(step / 10));
  expect(samples).toEqual(samples.toSorted((a, b) => a - b));
  expect(cssEasing("ease")(0.3)).toBe(0.3);
});

test("a waveform is drawn from the coarsest level that still gives every pixel its own bucket", () => {
  // Buckets are 2 ms at level 0 and four times longer at each level after it.
  // At the closest zoom a pixel is about a millisecond: nothing is finer than level 0.
  expect(peakLevel(sourceSecondsPerPixel(32, fps30, 1))).toBe(0);
  // One frame per pixel is 33 ms a pixel: the 32 ms level, and 128 ms at four times the speed.
  expect(peakLevel(sourceSecondsPerPixel(1, fps30, 1))).toBe(2);
  expect(peakLevel(sourceSecondsPerPixel(1, fps30, 4))).toBe(3);
  // Ten minutes fitted in the lanes is 0.38 s a pixel: 128 ms buckets, three to a pixel.
  const fit = fitPpf(18_000, 1_620, fps30);
  expect(peakLevel(sourceSecondsPerPixel(fit, fps30, 1))).toBe(3);
  // A pixel exactly one bucket long uses that level; a hair shorter drops to the finer one.
  expect(peakLevel(0.008)).toBe(1);
  expect(peakLevel(0.007_9)).toBe(0);
  // A day in view still has a level: the coarsest.
  expect(peakLevel(100)).toBe(6);
});

const filmTiles = (
  clip: Pick<Clip, "mediaStart" | "playbackRate" | "sourceDuration">,
  width: number,
  perPixel: number,
  step: number,
  from: number,
  to: number,
  sourceAt?: (x: number) => number,
) =>
  Array.from(filmTileOffsets(width, from, to), (x) => ({
    x,
    time: tileTime(clip, x, perPixel, step, sourceAt),
  }));

test("filmstrip tiles start on the clip's first frame and show the source from its media start", () => {
  const cut = { mediaStart: 3, playbackRate: 1, sourceDuration: null };
  // At 2 px per frame a 71px tile spans 1.18 s, so the frames shown are a second apart.
  const perPixel = sourceSecondsPerPixel(2, fps30, 1);
  const step = frameStep(71 * perPixel);
  expect(step).toBe(1);
  expect(filmTiles(cut, 71, perPixel, step, 0, 200)).toEqual([
    { x: 0, time: 3 },
    { x: 71, time: 4 },
    { x: 142, time: 5 },
  ]);
  // Scrolled 100px into the clip, the tiles are the same ones in the same places.
  expect(filmTiles(cut, 71, perPixel, step, 100, 300)).toEqual([
    { x: 71, time: 4 },
    { x: 142, time: 5 },
    { x: 213, time: 6 },
    { x: 284, time: 7 },
  ]);
  // At double speed each tile covers twice the source: frames two seconds apart, from the trim.
  const fast = { mediaStart: 3, playbackRate: 2, sourceDuration: null };
  const fastPixel = sourceSecondsPerPixel(2, fps30, 2);
  expect(frameStep(71 * fastPixel)).toBe(2);
  expect(
    filmTiles(fast, 71, fastPixel, 2, 0, 200).map((tile) => tile.time),
  ).toEqual([3, 5, 7]);
});

test("a trimmed clip's first tile is its first frame, never footage from before the trim", () => {
  // Trimmed to 1.3 s and 3.1 s, off every step. The first tile is the trim point itself and
  // the rest count whole steps on from it.
  const perPixel = sourceSecondsPerPixel(32, fps30, 1);
  const step = frameStep(71 * perPixel);
  for (const mediaStart of [1.3, 3.1]) {
    const times = filmTiles(
      { mediaStart, playbackRate: 1, sourceDuration: null },
      71,
      perPixel,
      step,
      0,
      200,
    ).map((tile) => tile.time);
    expect(times[0]).toBe(mediaStart);
    expect(times[1]).toBeCloseTo(mediaStart + 0.0625, 9);
    expect(times[2]).toBeCloseTo(mediaStart + 0.125, 9);
  }
});

test("a file goes by its name on disk, spaces and percent signs included", () => {
  expect(mediaName("assets/Screen%20Recording%20at%2010.12.mp4")).toBe(
    "Screen Recording at 10.12.mp4",
  );
  expect(mediaName("assets/50%25%20off.png")).toBe("50% off.png");
});

test("filmstrip frames come from the sprite until a tile is shorter than its two seconds", () => {
  // Fitted, a tile spans far more than two seconds: one sprite frame each.
  expect(frameStep(71 * sourceSecondsPerPixel(0.09, fps30, 1))).toBe(2);
  // At the closest zoom a tile is 2.2 frames: frames a sixteenth of a second apart.
  expect(frameStep(71 * sourceSecondsPerPixel(32, fps30, 1))).toBe(0.0625);
});

test("a media source resolves to one project file for the server and the timeline", () => {
  expect(localMediaPath("index.html", "media/a%20b.mp4?v=2")).toBe(
    "media/a b.mp4",
  );
  expect(localMediaPath("index.html", "./footage.mp4#t=1")).toBe("footage.mp4");
  expect(localMediaPath("compositions/intro.html", "../media/a.mp4")).toBe(
    "media/a.mp4",
  );
  expect(localMediaPath("compositions/intro.html", "bed.wav")).toBe(
    "compositions/bed.wav",
  );
  // A leading slash still means the composition's own folder.
  expect(localMediaPath("compositions/intro.html", "/assets/a.mp4")).toBe(
    "compositions/assets/a.mp4",
  );
  // A path out of the project keeps its `..`, so the file lookup refuses it.
  expect(localMediaPath("compositions/intro.html", "../../secret.mp4")).toBe(
    "../secret.mp4",
  );
  expect(localMediaPath("index.html", "https://example.com/a.mp4")).toBeNull();
  expect(localMediaPath("index.html", "//example.com/a.mp4")).toBeNull();
  expect(localMediaPath("index.html", "take%20at%2050%.mp4")).toBe(
    "take at 50%.mp4",
  );
  expect(localMediaPath("index.html", "bad%zz.mp4")).toBe("bad%zz.mp4");
});

test("media placed in a composition is written from its folder and reads back as the same file", () => {
  for (const [composition, path, src] of [
    ["index.html", "media/talk.mp4", "media/talk.mp4"],
    ["compositions/intro.html", "media/talk.mp4", "../media/talk.mp4"],
    ["compositions/intro.html", "compositions/bed.wav", "bed.wav"],
    ["scenes/a/b.html", "scenes/c/d.png", "../c/d.png"],
    [
      "scenes/a/b.html",
      "media/hold#2 %23.png",
      "../../media/hold%232%20%2523.png",
    ],
  ] as const) {
    expect(sourceUrl(composition, path)).toBe(src);
    expect(localMediaPath(composition, src)).toBe(path);
  }
});

test("waveform dB mapping hides the noise floor and gives speech room without hitting the edges", () => {
  const height = (db: number) => waveformPeak(10 ** (db / 20));
  expect(waveformPeak(0)).toBe(0);
  // Noise below the floor reads as silence.
  expect(height(-60)).toBe(0);
  // Speech peaking near -3.5 dB fills most of the body.
  expect(height(-3.5)).toBeGreaterThan(0.7);
  // A loud music bed moving between -12 and -3 dB keeps visible dynamics, not a solid band.
  expect(height(-3) - height(-12)).toBeGreaterThan(0.25);
  // Quiet room tone stays small.
  expect(height(-40)).toBeLessThan(0.1);
  expect(waveformPeak(-(10 ** (-3.5 / 20)))).toBe(-height(-3.5));
  expect(waveformPeak(1)).toBe(0.9);
  expect(waveformPeak(2)).toBe(0.9);
});

test("a loop redraws picture and sound from its In point, even when a column crosses the wrap", () => {
  const take = clip("loop", 0, 0, 1800, {
    loop: true,
    mediaStart: 0.5,
    sourceDuration: 2,
    playbackRate: 2,
  });
  const heard = (from: number, to: number) => waveRanges(take, from, to);
  // The first visible column reads the tail followed by the first eighth of a second after In.
  expect(heard(61.875, 62.125)).toEqual([
    [1.875, 2],
    [0.5, 0.625],
  ]);
  expect(heard(62, 62.125)).toEqual([[0.5, 0.625]]);
  expect(heard(60, 99)).toEqual([[0.5, 2]]);
  expect(tileTime(take, 615, 0.1, 0.125)).toBe(0.5);
  expect(tileTime(take, 5, 0.1, 0.125, () => 62.25)).toBe(0.75);
  expect(tileTime({ ...take, mediaStart: 0.4 }, 80, 0.1, 0.125)).toBe(0.4);
});

test("a ramped clip's filmstrip and waveform show the source it plays, not a straight line", () => {
  // P6: 30 fps, 0.5x to 2x over 4 s, 5 s long. At frame 120 it plays 4.33 s of source, where a
  // straight line from the in-point at 1x says 4.00 s, ten frames earlier.
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 0.5 },
          { t: 4, v: 2 },
        ],
      },
    ],
  });
  const p6 = clip("p6", 0, 0, 150, { automation: ramp });
  const grid = { origin: frames(0, fps30), rate: fps30, count: 600n };
  const played = (frame: number) =>
    pictureAt(grid, sourceAt(resolveClip(p6, fps30), frames(frame, fps30)));
  expect(played(120)).toBe(129n);

  // The filmstrip tile at frame 142, at 2 px a frame with one-frame steps, shows that picture.
  const ppf = 2;
  const [tile] = filmTiles(
    p6,
    71,
    sourceSecondsPerPixel(ppf, fps30, 1),
    1 / 30,
    284,
    285,
    (x) => rampSourceSeconds(p6, fps30, x / ppf, 0, 1)![0]!,
  ).filter((each) => each.x === 284);
  expect(pictureAt(grid, tile!.time)).toBe(played(284 / ppf));
  expect(
    pictureAt(
      grid,
      filmTiles(
        p6,
        71,
        sourceSecondsPerPixel(ppf, fps30, 1),
        1 / 30,
        284,
        285,
      ).find((each) => each.x === 284)!.time,
    ),
  ).not.toBe(played(284 / ppf));

  // The waveform's column edges come from the same curve, here every frame from 100 to 130.
  const columns = rampSourceSeconds(p6, fps30, 100, 1 / 30, 31)!;
  for (let frame = 100; frame <= 130; frame++)
    expect(pictureAt(grid, columns[frame - 100]!)).toBe(played(frame));

  // A clip sliding between places sits between frames, and still plays the same curve.
  expect(
    rampSourceSeconds({ ...p6, start: 0.61 }, fps30, 100, 1 / 30, 31),
  ).toEqual(columns);

  // A constant clip keeps its straight line and asks nothing of the curve.
  expect(
    rampSourceSeconds(clip("plain", 0, 0, 150), fps30, 0, 1, 4),
  ).toBeNull();
});

test("a ramp whose curve starts before a clip at the top of its file reads no time before the file", () => {
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        offset: 0.266667,
        points: [
          { t: 0, v: 1, ease: "in-out" },
          { t: 0.266667, v: 0.25 },
          { t: 1.266667, v: 0.25 },
        ],
      },
    ],
  });
  const [first, second] = rampSourceSeconds(
    clip("music", 0, 0, 150, { automation: ramp }),
    fps30,
    0,
    1 / 30,
    2,
  )!;
  expect(first).toBe(0);
  expect(second).toBeCloseTo(0.25 / 30, 5);
});

test("gap keys stop where each unlocked auto-select track's empty time starts", () => {
  const state = timeline(
    [
      clip("a", 0, 30, 30),
      clip("b", 0, 90, 30),
      clip("c", 1, 0, 200),
      clip("d", 2, 0, 10),
      clip("e", 2, 50, 10),
      clip("f", 3, 0, 20),
      clip("g", 3, 40, 10),
    ],
    [
      track(0),
      track(1),
      track(2, { autoSelect: false }),
      track(3, { locked: true }),
    ],
  );
  expect(gapStarts(state)).toEqual([0, 60]);
});

test("/ plays around the selected clips, gap or cut, and the playhead when nothing is selected", () => {
  const state = timeline(
    [clip("a", 0, 0, 60), clip("b", 0, 60, 30), clip("c", 0, 120, 30)],
    [track(0)],
  );
  const selected = (ids: string[]) => ({
    ...emptySelection,
    ids: new Set(ids),
  });
  expect(selectedSpan(state, selected(["c", "a"]))).toEqual({
    from: 0,
    to: 150,
  });
  expect(
    selectedSpan(state, {
      ...emptySelection,
      editPoint: { from: "a", to: "b", mode: "roll" },
    }),
  ).toEqual({ from: 60, to: 60 });
  expect(
    selectedSpan(state, {
      ...emptySelection,
      gap: { track: 0, from: 90, to: 120 },
    }),
  ).toEqual({ from: 90, to: 120 });
  expect(selectedSpan(state, emptySelection)).toBeNull();
});

test("agent spans follow runs of changed clips and skip untouched footage", () => {
  const clips = [
    clip("a", 0, 0, 30),
    clip("b", 0, 30, 30),
    clip("c", 0, 60, 30),
    clip("d", 0, 90, 30),
    clip("e", 0, 120, 30),
    // Sound changed under the untouched picture at d joins the run that meets it.
    clip("f", 1, 100, 20),
    clip("g", 2, 200, 10),
  ];
  expect(agentSpans(clips, new Set(["e", "a", "b", "f", "g"]))).toEqual([
    { from: 0, to: 60, clips: ["a", "b"], marks: [] },
    { from: 100, to: 150, clips: ["f", "e"], marks: [] },
    { from: 200, to: 210, clips: ["g"], marks: [] },
  ]);
});

test("a cut that says what it removed shows inside changed clips, and close cuts draw as one", () => {
  const clips = [clip("a", 0, 0, 60), clip("b", 0, 60, 60)];
  const pause = { label: "Cut every pause", length: 12, words: "um," };
  const marks = [
    { frame: 60, label: "Ripple delete" },
    { frame: 30, ...pause },
    { frame: 32, ...pause, words: "uh" },
    { frame: 200, label: "Ripple delete" },
  ];
  const spans = agentSpans(clips, new Set(["a", "b"]), marks);
  // The bare frame at 60 lies in the changed clips and adds nothing; both cuts at 30 and 32 show.
  expect(spans.map(({ from, to }) => [from, to])).toEqual([
    [0, 120],
    [30, 30],
    [32, 32],
    [200, 200],
  ]);
  // At 1 px a frame the cuts 2 px apart overlap; at 10 px a frame each draws alone.
  const close = clusterMarks(spans, 6 / 1);
  expect(close.map(({ from, to, marks }) => [from, to, marks.length])).toEqual([
    [0, 120, 0],
    [30, 32, 2],
    [200, 200, 1],
  ]);
  expect(clusterMarks(spans, 6 / 10)).toHaveLength(4);
  const fps = { num: 30, den: 1 };
  expect(marksLabel([marks[1]!], fps)).toBe('Cut every pause · 0.4 s · "um,"');
  expect(marksLabel(close[1]!.marks, fps)).toBe(
    "Cut every pause · 2 cuts · 0.8 s",
  );
  expect(marksLabel([marks[3]!], fps)).toBe("Ripple delete");
  expect(marksLabel([{ frame: 0, label: "Cut", length: 2 }], fps)).toBe(
    "Cut · 2 frames",
  );
});

test("sound linked to a picture is its speech, other sound is not", () => {
  const clips = [
    clip("take", 0, 0, 30, { link: "take-link" }),
    clip("take-sound", 1, 0, 30, { kind: "audio", link: "take-link" }),
    // Two sound clips linked to each other have no picture to belong to.
    clip("music", 2, 0, 30, { kind: "audio", link: "bed" }),
    clip("music-tail", 2, 30, 30, { kind: "audio", link: "bed" }),
    clip("voice", 3, 0, 30, { kind: "voiceover", link: "take-link" }),
  ];
  expect([...pictureSound(clips)]).toEqual(["take-sound"]);
});

test("viewport zoom skips duplicate scroll notifications while preserving anchor and follow updates", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [
    "window",
    "document",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ].map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(globals, key),
    value: globals[key],
  }));

  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const on = (type: string, fn: (event: unknown) => void) => {
    const set = listeners.get(type) ?? new Set();
    set.add(fn);
    listeners.set(type, set);
  };
  const emit = (type: string, event: unknown = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };

  let rawScrollLeft = 0;
  let maxScroll = 0;
  const props = new Map<string, string>();
  const scroller = {
    clientWidth: 1120,
    clientHeight: 300,
    scrollTop: 0,
    get scrollLeft() {
      return rawScrollLeft;
    },
    set scrollLeft(value: number) {
      rawScrollLeft = Math.max(0, Math.min(maxScroll, Math.round(value)));
    },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1120,
      bottom: 300,
      width: 1120,
      height: 300,
    }),
    addEventListener: on,
  } as unknown as HTMLElement;
  const grid = {
    style: {
      setProperty: (name: string, value: string) => {
        props.set(name, value);
        if (name === "--ppf") {
          maxScroll = Math.max(0, Math.round(18_000 * Number(value) - 1000));
        }
      },
    },
    toggleAttribute: () => {},
  } as unknown as HTMLElement;
  const header = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 120,
      bottom: 24,
      width: 120,
      height: 24,
    }),
  } as unknown as HTMLElement;

  const stubTarget = { addEventListener: () => {} };
  Object.assign(globalThis, {
    window: stubTarget,
    document: stubTarget,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });

  try {
    let changes = 0;
    const anchorFrame = 7_425;
    const view = createViewport(
      scroller,
      grid,
      header,
      () => anchorFrame,
      () => {
        changes++;
      },
    );
    view.measure({ frames: 18_000, fps: fps30, footage: true });
    expect(changes).toBe(1);

    // Keep the playhead pinned and ignore the browser's matching scroll event.
    const anchor = anchorFrame * view.state().ppf;
    changes = 0;
    for (let step = 0; step < 6; step++) {
      view.zoomTo(view.state().ppf * 1.27, false);
      emit("scroll");
    }
    expect(changes).toBe(6);
    // Whole-pixel scrollLeft holds the anchor within half a pixel, while exact placement holds it exactly.
    const afterZoom = view.state();
    expect(
      Math.abs(
        (view.placement().scroll + anchor) / afterZoom.ppf - anchorFrame,
      ),
    ).toBeLessThan(1e-6);
    expect(
      Math.abs(
        (view.frameAtClient(120 + anchor) - anchorFrame) * afterZoom.ppf,
      ),
    ).toBeLessThan(1);

    // Zooming back out to Fit lands at scroll 0 without duplicate notifications.
    changes = 0;
    for (let step = 0; step < 8; step++) {
      view.zoomTo(view.state().ppf / 1.27, false);
      emit("scroll");
    }
    expect(view.state().frames.from).toBe(0);
    expect(changes).toBeLessThanOrEqual(6);

    // Pan the playhead off screen and zoom again before the scroll event arrives.
    view.zoomTo(view.state().ppf * 4, false);
    emit("scroll");
    scroller.scrollLeft = 0;
    view.zoomTo(view.state().ppf * 1.5);
    expect(anchorFrame * view.state().ppf - scroller.scrollLeft).toBeCloseTo(
      500,
      0,
    );
    emit("scroll");

    // The playhead has not moved. A seek still needs to reveal it after a pan in this frame.
    scroller.scrollLeft = 0;
    view.follow(anchorFrame, 0);
    expect(anchorFrame * view.state().ppf - scroller.scrollLeft).toBeCloseTo(
      500,
      0,
    );
    emit("scroll");

    // Verify follow() still notifies when its scroll event arrives.
    const publishedAt = scroller.scrollLeft;
    changes = 0;
    view.follow(12_000, 0);
    expect(changes).toBe(0);
    // If the browser returns scrollLeft to the last published offset before emitting scroll,
    // onScroll reconciles the cached viewport offset even when notification is skipped.
    scroller.scrollLeft = publishedAt;
    emit("scroll");
    expect(view.placement().scroll).toBe(publishedAt);
    expect(changes).toBe(0);

    view.follow(12_000, 0);
    expect(changes).toBe(0);
    emit("scroll");
    expect(changes).toBe(1);

    view.destroy();
  } finally {
    for (const { key, had, value } of saved) {
      if (had) globals[key] = value;
      else delete globals[key];
    }
  }
});
