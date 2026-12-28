import { expect, test } from "bun:test";
import { editKeys } from "../src/client/edit/keys";
import { closingTime } from "../src/client/edit/talk";
import { parseComposition } from "../src/server/timeline/composition";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { Timeline, Track } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";

const at = (track: number, start: number, duration: number) =>
  `data-track-index="${track}" data-start="${start}" data-duration="${duration}"`;
const video = (id: string, place: string, extra = "") =>
  `<video id="${id}" src="${id}.mp4" ${place} ${extra}></video>`;
const audio = (id: string, place: string, extra = "") =>
  `<audio id="${id}" src="${id}.wav" ${place} ${extra}></audio>`;
const title = (id: string, place: string) => `<h1 id="${id}" ${place}>Hi</h1>`;

function timelineOf(
  body: string,
  tracks: Partial<Track>[] = [],
  scripted: string[] = [],
): Timeline {
  const { timeline } = parseComposition(
    `<main data-composition-id="main" data-duration="20" data-fps="30">${body}</main>`,
    {
      ...emptyTimelineSettings(),
      tracks: tracks.map((track) => ({
        ...newTrack(track.index!, track.kind ?? "audio"),
        ...track,
      })),
    },
  );
  return {
    ...timeline,
    ...(scripted.length && {
      cutWords: Object.fromEntries(scripted.map((src) => [src, []])),
    }),
  };
}

function press(timeline: Timeline, selected: string[]) {
  let notice = "";
  const commands = editKeys.editDelete.commands(
    timeline,
    { selection: new Set(selected), frame: 0 },
    (text) => (notice = text),
  );
  return { commands, notice };
}
const closesTime = (timeline: Timeline, ...selected: string[]) => {
  const { commands, notice } = press(timeline, selected);
  const [command] = commands;
  if (command?.type !== "remove") throw new Error("Expected a remove");
  expect(notice.startsWith("Time not closed up")).toBe(!command.ripple);
  return command.ripple;
};

const whoosh = audio("whoosh", at(9, 4, 1));
const heading = title("heading", at(8, 4, 2));
const camera = video("camera", at(0, 0, 20));

test("Delete on a sound over the talk removes only that and says how to close the time", () => {
  const before = timelineOf(
    video("camera", at(0, 0, 20), 'data-link="take" muted') +
      audio("mic", at(2, 0, 20), 'data-link="take"') +
      audio("music", at(3, 0, 20)) +
      whoosh,
  );
  const { commands, notice } = press(before, ["whoosh"]);
  expect(notice).toBe(
    "Time not closed up because the talk plays there. To close it, mark In and Out, then Shift+X.",
  );
  const after = applyAll(
    before,
    commands.map((command) => CommandSchema.parse(command)),
  );
  expect(after.clips).toEqual(before.clips.filter(({ id }) => id !== "whoosh"));
});

test("what counts as the talk under a title or a sound", () => {
  const keeps = (body: string, ...rest: [Partial<Track>[]?, string[]?]) => {
    const timeline = timelineOf(body + whoosh + heading, ...rest);
    const kept = !closesTime(timeline, "heading");
    expect(!closesTime(timeline, "whoosh")).toBe(kept);
    return kept;
  };
  const silent = video("camera", at(0, 0, 20), "muted");
  const mic = audio("mic", at(2, 0, 20));

  expect(keeps(camera)).toBe(true);
  expect(keeps(silent + mic, [{ index: 2, role: "dialogue" }])).toBe(true);
  expect(keeps(silent + mic, [], ["mic.wav"])).toBe(true);
  expect(
    keeps(silent + audio("vo", at(2, 0, 20), 'data-cutroom-kind="voiceover"')),
  ).toBe(true);
  // Talk cut into short clips the title covers whole is kept too, where the ripple was refused.
  expect(
    keeps(
      [3, 4, 5].map((start) => video(`cut-${start}`, at(0, start, 1))).join(""),
    ),
  ).toBe(true);

  // No talk: silent footage, music, graphics, or a voice that has ended.
  expect(keeps(silent)).toBe(false);
  expect(keeps(silent + audio("song", at(2, 0, 20)))).toBe(false);
  expect(keeps(title("card", at(0, 0, 20)))).toBe(false);
  expect(keeps(video("camera", at(0, 0, 4)))).toBe(false);
  // Footage whose sound is muted, on the clip or its track.
  expect(keeps(camera, [{ index: 0, kind: "video", muted: true }])).toBe(false);
  // The role decides over the script, and a track that doesn't ripple loses nothing.
  expect(keeps(silent + mic, [{ index: 2, role: "music" }], ["mic.wav"])).toBe(
    false,
  );
  expect(
    keeps(silent + mic, [{ index: 2, role: "dialogue", syncLock: false }]),
  ).toBe(false);
});

test("a voice exactly between two selections does not block Delete, but one under the second does", () => {
  const overlays = title("first", at(8, 1, 2)) + title("last", at(8, 7, 2));
  const close = (duration: number) =>
    closesTime(
      timelineOf(overlays + video("talk", at(0, 3, duration))),
      "last",
      "first",
    );
  expect(close(4)).toBe(true);
  expect(close(5)).toBe(false);
});

test("deleting the talk still closes the time, alone or with what lies over it", () => {
  const linked = timelineOf(
    video("camera", at(1, 0, 6), 'data-link="take" muted') +
      video("screen", at(0, 0, 6), 'data-link="take" muted') +
      audio("mic", at(2, 0, 6), 'data-link="take"') +
      video("next", at(1, 6, 6)) +
      whoosh,
  );
  for (const selected of [["camera"], ["screen"], ["mic"], ["whoosh", "mic"]])
    expect(closesTime(linked, ...selected)).toBe(true);

  // Another speaker's track that overlaps the end of the shot, or B-roll with sound over it.
  const overlapped = timelineOf(
    video("first", at(0, 0, 5)) +
      video("second", at(1, 4.5, 5)) +
      video("broll", at(3, 0, 5)),
  );
  expect(closesTime(overlapped, "first")).toBe(true);
  expect(closesTime(overlapped, "second")).toBe(true);
});

test("footage with its own sound over the talk is removed alone", () => {
  const broll = video("broll", at(3, 4, 4));
  const over = (body: string, ...rest: [Partial<Track>[]?, string[]?]) =>
    closesTime(timelineOf(body + broll, ...rest), "broll");
  expect(over(camera)).toBe(false);
  expect(
    over(audio("vo", at(5, 0, 20)), [{ index: 5, role: "voiceover" }]),
  ).toBe(false);
  // An unlinked screen recording with sound lies over the camera; the camera is still the talk.
  const screen = timelineOf(camera + video("screen", at(1, 0, 20)));
  expect(closesTime(screen, "screen")).toBe(false);
  expect(closesTime(screen, "camera")).toBe(true);
  // With no talk under it, it is the footage being cut.
  expect(over("")).toBe(true);
  expect(over(video("silent", at(0, 0, 20), "muted"))).toBe(true);
});

test("closing time over sound that may be the talk names its track", () => {
  const silent = video("camera", at(0, 0, 20), "muted");
  const mic = audio("mic", at(2, 0, 20));
  const notice = (body: string, selected: string, tracks?: Partial<Track>[]) =>
    press(timelineOf(body + whoosh, tracks), [selected]).notice;

  expect(notice(silent + mic, "whoosh", [{ index: 2, name: "Mic" }])).toBe(
    "Also cut Mic. If that is the talk, undo and set its track's Role.",
  );
  expect(notice(silent + mic + audio("song", at(3, 0, 20)), "whoosh")).toBe(
    "Also cut A1, A2. If one is the talk, undo and set its track's Role.",
  );
  // Each track is named once while the project is open.
  const both = timelineOf(silent + mic + audio("song", at(3, 0, 20)) + whoosh);
  expect(closingTime(both, ["whoosh"], new Set([2]))).toEqual({
    ripple: true,
    tracks: [3],
    notice: "Also cut A2. If that is the talk, undo and set its track's Role.",
  });
  expect(closingTime(both, ["whoosh"], new Set([2, 3]))).toEqual({
    ripple: true,
  });
  // A role settles it, sound that isn't heard or isn't cut is no loss, and pictures aren't sound.
  for (const track of [
    { role: "music" },
    { muted: true },
    { locked: true },
    { syncLock: false },
  ] satisfies Partial<Track>[])
    expect(notice(silent + mic, "whoosh", [{ index: 2, ...track }])).toBe("");
  expect(notice(silent, "whoosh")).toBe("");
  // Deleting the talk says nothing about the music under it.
  expect(notice(camera + audio("song", at(3, 0, 20)), "camera")).toBe("");
});
