import { expect, test } from "bun:test";
import {
  emptyPicture,
  framesToCheck,
  textProblems,
} from "../src/server/hyperframes/pictureCheck";
import type { FoundText } from "../src/server/hyperframes/pictureCheck";
import { parseComposition } from "../src/server/timeline/composition";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";

const timelineOf = (duration: number, body: string) =>
  parseComposition(
    `<main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="${duration}" data-no-timeline>${body}</main>`,
    emptyTimelineSettings(),
  ).timeline;
const text = (id: string, track: number, start: number, duration: number) =>
  `<div id="${id}" data-start="${start}" data-duration="${duration}" data-track-index="${track}">${id}</div>`;
const scene = (id: string, start: number, duration: number) =>
  `<div id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${start}" data-duration="${duration}" data-track-index="3"></div>`;
const found = (part: Partial<FoundText>): FoundText => ({
  code: "canvas_overflow",
  selector: "#a",
  text: "Words",
  clipId: "a",
  otherClipId: null,
  otherText: "",
  overflow: { right: 100 },
  ...part,
});

test("one frame shows titles that share the screen, and each title that stands alone", () => {
  const timeline = timelineOf(
    20,
    text("a", 1, 0, 4) + text("b", 2, 2, 6) + text("alone", 1, 12, 2),
  );
  // a and b stand together from 2 to 4 s; nothing needs a frame of a alone.
  expect(framesToCheck(timeline).checked).toEqual([90, 390]);
});

test("a stretch with sound but no picture is reported, and a timeline without clips is not", () => {
  const timeline = timelineOf(
    10,
    text("a", 1, 1, 3) +
      text("b", 2, 5, 3) +
      `<audio id="music" src="music.mp3" data-start="0" data-duration="10" data-track-index="0"></audio>`,
  );
  expect(emptyPicture(timeline).map(({ from, to }) => [from, to])).toEqual([
    [0, 30],
    [120, 150],
    [240, 300],
  ]);
  expect(emptyPicture(timelineOf(10, ""))).toEqual([]);
});

test("text moving across the edge of a scene is left out, and text that stays there is kept", () => {
  const timeline = timelineOf(10, scene("a", 0, 4));
  const looks = (overflows: FoundText["overflow"][]) =>
    textProblems(
      timeline,
      overflows.map((overflow, index) => ({
        frame: 30 * (index + 1),
        found: Object.keys(overflow).length ? [found({ overflow })] : [],
      })),
    ).map(({ message }) => message);
  expect(looks([{ left: 300 }, {}, {}])).toEqual([]);
  expect(looks([{ left: 300 }, { left: 40 }, {}])).toEqual([]);
  expect(looks([{ right: 100 }, { right: 101 }, { right: 100 }])).toEqual([
    '"Words" runs past the right edge by 100 px.',
  ]);
});

test("overlapping titles are reported once, for the time both are on screen", () => {
  const timeline = timelineOf(10, text("a", 1, 0, 4) + text("b", 2, 2, 6));
  const overlap = found({
    code: "content_overlap",
    otherClipId: "b",
    otherText: "Other",
    overflow: {},
  });
  expect(
    textProblems(timeline, [
      { frame: 80, found: [overlap] },
      { frame: 90, found: [overlap] },
    ]),
  ).toEqual([
    {
      code: "text_overlap",
      from: 60,
      to: 120,
      frame: 80,
      clipIds: ["a", "b"],
      message: '"Words" and "Other" overlap.',
    },
  ]);
});
