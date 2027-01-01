import { expect, test } from "bun:test";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import { editLabel } from "../src/shared/timeline/labels";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { addTransition } from "../src/client/edit/keys";
import { countingIds } from "./clip-ids";

const mediaLengths = new Map([
  ["talk.mp4", 20],
  ["screen.mp4", 20],
]);
// Two shots that meet at 3 s with sound on A1, and a silent screen recording over them.
const cut = `<!doctype html>
<html><head></head>
<body><main id="main" data-composition-id="main" data-duration="6" data-fps="30">
<video id="a" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="0" data-link="la"></video>
<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="6" data-track-index="0"></video>
<video id="v" src="screen.mp4" muted data-start="1" data-duration="2" data-track-index="2"></video>
<audio id="sa" src="talk.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="1" data-link="la"></audio>
</main></body></html>
`;
const parse = (html: string) =>
  parseComposition(html, emptyTimelineSettings(), { mediaLengths });
const edit = (html: string, commands: CommandInput[]) => {
  const parsed = parse(html);
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  const output = patchComposition(parsed, timeline, origins);
  expect(
    timelineContent(
      parseComposition(output, settingsOf(timeline), { mediaLengths }).timeline,
    ),
  ).toEqual(timelineContent(timeline));
  return output;
};
const fades = (html: string) =>
  parse(html).timeline.clips.flatMap((clip) =>
    clip.pictureFadeIn || clip.pictureFadeOut
      ? [[clip.start, clip.pictureFadeIn ?? 0, clip.pictureFadeOut ?? 0]]
      : [],
  );
const faded = edit(cut, [
  { type: "setClip", clipId: "v", pictureFadeIn: 20, pictureFadeOut: 30 },
]);

test("a picture fade is saved on its own clip, and clearing it restores the source", () => {
  expect(fades(faded)).toEqual([[30, 20, 30]]);
  expect(
    edit(faded, [
      { type: "setClip", clipId: "v", pictureFadeIn: 0, pictureFadeOut: 0 },
    ]),
  ).toBe(cut);
});

test("a razor leaves each fade on the end it belongs to, and a trim shortens fades to fit", () => {
  expect(
    fades(edit(faded, [{ type: "split", at: 55, clipIds: ["v"] }])),
  ).toEqual([
    [30, 20, 0],
    [55, 0, 30],
  ]);
  const [[, fadeIn, fadeOut]] = fades(
    edit(faded, [{ type: "trim", clipId: "v", edge: "end", to: 60 }]),
  ) as [[number, number, number]];
  expect(fadeIn).toBeGreaterThan(0);
  expect(fadeOut).toBeGreaterThan(0);
  expect(fadeIn + fadeOut).toBe(30);
});

test("a fade that does not fit is refused with the longest that does", () => {
  expect(() =>
    edit(faded, [{ type: "setClip", clipId: "v", pictureFadeIn: 40 }]),
  ).toThrow(/30 frames/);
  expect(() =>
    edit(cut, [{ type: "setClip", clipId: "sa", pictureFadeIn: 10 }]),
  ).toThrow();
});

test("a dissolve replaces the fades on its cut and then owns that edge", () => {
  const dipped = edit(cut, [
    { type: "setClip", clipId: "a", pictureFadeIn: 15, pictureFadeOut: 15 },
    { type: "setClip", clipId: "b", pictureFadeIn: 15 },
  ]);
  const dissolved = edit(dipped, [
    {
      type: "setTransition",
      from: "a",
      to: "b",
      transition: { kind: "dissolve", duration: 30, alignment: "center" },
    },
  ]);
  expect(fades(dissolved)).toEqual([[0, 15, 0]]);
  expect(() =>
    edit(dissolved, [{ type: "setClip", clipId: "b", pictureFadeIn: 5 }]),
  ).toThrow(/transition/);
});

test("Ctrl+T fades the selected clip's open edge nearest the playhead, with its linked sound", () => {
  const { timeline } = parse(cut);
  const at = (frame: number, selection: string[]) => ({
    selection: new Set(selection),
    frame,
  });
  expect(addTransition(timeline, at(5, ["a", "sa"]), "both").commands).toEqual([
    { type: "setClip", clipId: "a", pictureFadeIn: 30 },
    { type: "setClip", clipId: "sa", fadeIn: 3 },
  ]);
  expect(addTransition(timeline, at(5, ["a", "sa"]), "video").commands).toEqual(
    [{ type: "setClip", clipId: "a", pictureFadeIn: 30 }],
  );
  expect(
    addTransition(timeline, at(80, ["a", "sa"]), "both").commands[0],
  ).toMatchObject({ type: "setTransition", from: "a", to: "b" });
  expect(
    addTransition(parse(faded).timeline, at(31, ["v"]), "both").note,
  ).toBeNull();
  expect(
    editLabel(
      addTransition(timeline, at(85, ["v"]), "both").commands.map((command) =>
        CommandSchema.parse(command),
      ),
      timeline,
      "Edit",
    ),
  ).toContain("icture fade out to");
});

test("a refused fade names an edit the clip does take", () => {
  const blurred = edit(cut, [
    {
      type: "insert",
      track: 3,
      at: 0,
      clip: { kind: "adjustment", id: "layer", duration: 60 },
    },
    { type: "setClip", clipId: "layer", region: { effect: "blur" } },
  ]);
  expect(() =>
    edit(blurred, [{ type: "setClip", clipId: "layer", pictureFadeIn: 10 }]),
  ).toThrow("setClip.region");
  expect(
    parse(
      edit(blurred, [
        {
          type: "setClip",
          clipId: "layer",
          region: { effect: "blur", in: 5 },
        },
      ]),
    ).timeline.clips.find((clip) => clip.id === "layer")?.region?.in,
  ).toBe(5);
});
