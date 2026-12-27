import { expect, test } from "bun:test";
import { parseComposition } from "../src/server/timeline/composition";
import { readSource } from "../src/server/projects/store";
import { projectFixture } from "./project-fixture";
import { applyAll } from "../src/shared/timeline/apply";
import { TimelineError } from "../src/shared/timeline/errors";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, TimelineView } from "../src/shared/timeline/schema";
import {
  outsideChanges,
  outsideMessage,
  overwriteFeedback,
  countRemovedClips,
  rangeFeedback,
  removedNotice,
} from "../src/client/edit/feedback";
import type { RemovedClips } from "../src/client/edit/feedback";
import { addStarterClips } from "./starter-clips";

const parsed = (body: string) =>
  parseComposition(
    `<main data-composition-id="main" data-duration="40" data-fps="30">${body}</main>`,
    emptyTimelineSettings(),
  ).timeline;
const shot =
  '<div id="shot" data-start="0" data-duration="30" data-track-index="0">A title</div>';
const title =
  '<div id="title" data-start="2" data-duration="2" data-track-index="1">Another title</div>';
const follower =
  '<div id="next" data-start="30" data-duration="10" data-track-index="0">Next</div>';
/** The notice the editor builds from the engine's ripple reports for one edit. */
const notice = (
  before: ReturnType<typeof parsed>,
  input: CommandInput[],
  options: Parameters<typeof applyAll>[2] = {},
) => {
  const removed: RemovedClips = new Map();
  applyAll(
    before,
    input.map((command) => CommandSchema.parse(command)),
    { ...options, onRippleCut: countRemovedClips(removed) },
  );
  return removedNotice(removed, before);
};
const report = (body: string, input: CommandInput[]) =>
  notice(parsed(body), input);

test("a ripple trim refuses to take a whole clip off another track, and only shortening one is fine", () => {
  // The title on V2 sits inside the removed time.
  const trim = (body: string, to: number) =>
    applyAll(parsed(body), [
      CommandSchema.parse({
        type: "trim",
        clipId: "shot",
        edge: "start",
        to,
        ripple: true,
      }),
    ]);
  expect(() => trim(shot + title + follower, 827)).toThrow(
    "Would also remove 1 clip on V2. Lift it with X first, or move it out of the way.",
  );
  // Removing 0:00 to 0:03 only shortens the title, which runs to 0:04.
  expect(
    trim(shot + title + follower, 90).clips.find(({ id }) => id === "title")
      ?.duration,
  ).toBe(30);
  expect(
    notice(parsed(shot + title + follower), [
      { type: "trim", clipId: "shot", edge: "start", to: 90, ripple: true },
    ]),
  ).toBe("");
  // Extending opens time, so it never refuses.
  expect(
    applyAll(parsed(shot + title + follower), [
      CommandSchema.parse({
        type: "trim",
        clipId: "shot",
        edge: "end",
        to: 1200,
        ripple: true,
      }),
    ]).clips.find(({ id }) => id === "next")?.start,
  ).toBe(1200);
  // Followers that only move were not cut.
  expect(
    report(shot + follower, [
      { type: "remove", clipIds: ["shot"], ripple: true },
    ]),
  ).toBe("");
});

test("a ripple delete refuses to remove a title above the shot unless it is selected too", () => {
  const before = parsed(shot + title + follower);
  const remove = (clipIds: string[]) =>
    applyAll(before, [
      CommandSchema.parse({ type: "remove", clipIds, ripple: true }),
    ]);
  expect(() => remove(["shot"])).toThrow(
    "Would also remove 1 clip on V2. Select it too, or lift with X.",
  );
  // The refusal names the clip in the way, so the editor marks it and an agent can add it.
  expect(() => remove(["shot"])).toThrow(
    expect.objectContaining({ clipIds: ["title"] }),
  );
  expect(remove(["shot", "title"]).clips.map(({ id }) => id)).toEqual(["next"]);
  expect(
    notice(before, [
      { type: "remove", clipIds: ["shot", "title"], ripple: true },
    ]),
  ).toBe("");
});

test("a sync-locked music bed that is only shortened or split stays silent", () => {
  const talk =
    '<video id="talk" src="talk.mp4" data-link="lk" data-start="0" data-duration="2" data-track-index="0"></video>' +
    '<audio id="talk-sound" src="talk.mp4" data-link="lk" data-start="0" data-duration="2" data-track-index="1"></audio>' +
    '<video id="next" src="talk.mp4" data-start="2" data-duration="2" data-track-index="0"></video>';
  const music =
    '<audio id="music" src="music.wav" data-start="0" data-duration="4" data-track-index="2"></audio>';
  const sting =
    '<audio id="sting" src="sting.wav" data-start="0.5" data-duration="1" data-track-index="3"></audio>';
  const remove: CommandInput[] = [
    { type: "remove", clipIds: ["talk"], ripple: true },
  ];
  expect(report(talk, remove)).toBe("");
  expect(report(talk + music, remove)).toBe("");
  // Ripple trims that cut the bed mid-clip stay silent too.
  expect(
    report(talk + music, [
      { type: "trim", clipId: "talk", edge: "end", to: 30, ripple: true },
    ]),
  ).toBe("");
  // A sound effect entirely inside the removed time would be gone, so the delete refuses.
  expect(() => report(talk + music + sting, remove)).toThrow(
    "Would also remove 1 clip on A3. Select it too, or lift with X.",
  );
});

test("an L-cut ripple that shortens the linked sound's tail is reported but silent", () => {
  // The dialogue runs a second past its picture, under the next shot.
  const lcut =
    '<video id="talk" src="talk.mp4" data-link="lk" data-start="0" data-duration="2" data-track-index="0"></video>' +
    '<audio id="talk-sound" src="talk.mp4" data-link="lk" data-start="0" data-duration="3" data-track-index="1"></audio>' +
    '<video id="next" src="next.mp4" data-start="2" data-duration="2" data-track-index="0"></video>' +
    '<audio id="music" src="music.wav" data-start="0" data-duration="4" data-track-index="2"></audio>';
  const before = parsed(lcut);
  const trim: CommandInput = {
    type: "trim",
    clipId: "talk",
    edge: "end",
    to: 45,
    ripple: true,
  };
  const reports: unknown[] = [];
  const after = applyAll(before, [CommandSchema.parse(trim)], {
    onRippleCut: (...report) => reports.push(report),
  });
  expect(after.clips.find((clip) => clip.id === "talk-sound")?.duration).toBe(
    75,
  );
  // The engine still reports the bed's lost half second; it took no clip whole.
  expect(reports).toEqual([[2, "A2", 15, 0]]);
  expect(notice(before, [trim])).toBe("");
});

test("a ripple delete reports a cut on the track of one of its targets", () => {
  // Closing the time of the whoosh cuts the talk, whose track also holds the other target.
  const before = parsed(
    '<audio id="talk" src="talk.wav" data-start="0" data-duration="10" data-track-index="0"></audio>' +
      '<audio id="cough" src="cough.wav" data-start="12" data-duration="1" data-track-index="0"></audio>' +
      '<audio id="whoosh" src="whoosh.wav" data-start="4" data-duration="1" data-track-index="1"></audio>',
  );
  const reports: unknown[] = [];
  const remove = (clipIds: string[]) =>
    applyAll(
      before,
      [CommandSchema.parse({ type: "remove", clipIds, ripple: true })],
      { onRippleCut: (...report) => reports.push(report) },
    );
  remove(["whoosh", "cough"]);
  expect(reports).toEqual([[0, "A1", 30, 0]]);
  // The targets themselves are not cuts.
  reports.length = 0;
  remove(["cough"]);
  expect(reports).toEqual([]);
});

test("ripple drops and Paste Insert open time without a notice", () => {
  const before = parsed(shot + title);
  const clipboards = new Map([["copy", [before.clips[0]!]]]);
  for (const input of [
    {
      type: "insert",
      track: 0,
      at: 0,
      mode: "insert",
      clip: { kind: "image", src: "still.png", duration: 60 },
    },
    { type: "paste", clipboardId: "copy", at: 0, mode: "insert" },
  ] satisfies CommandInput[])
    expect(notice(before, [input], { clipboards })).toBe("");
});

test("outside edits ignore attribution-only refreshes and distinguish moves, title updates and removal", () => {
  const timeline = parsed(shot + title);
  const before: TimelineView = {
    composition: "index.html",
    revision: "before",
    timeline,
  };
  const after: TimelineView = {
    ...before,
    revision: "after",
    timeline: {
      ...timeline,
      clips: timeline.clips.map((clip) => ({
        ...clip,
        start: clip.start + 30,
      })),
    },
    clipEdits: [
      {
        id: "agent-edit",
        clipId: "shot",
        composition: "index.html",
        label: "Moved",
        at: "now",
        by: "agent",
        accepted: false,
      },
      {
        id: "agent-title-edit",
        clipId: "title",
        composition: "index.html",
        label: "Moved",
        at: "now",
        by: "agent",
        accepted: false,
      },
    ],
  };
  const change = outsideChanges(before, after);
  expect(outsideMessage(change.changes, new Set([change.actor]))).toBe(
    "Agent moved 2 clips.",
  );
  expect(outsideChanges(before, { ...after, timeline }).timelineChanged).toBe(
    false,
  );
  const updated = {
    ...before,
    timeline: {
      ...timeline,
      clips: [{ ...timeline.clips[0]!, text: "New text" }],
    },
  };
  expect([...outsideChanges(before, updated).changes]).toEqual([
    ["shot", "updated"],
    ["title", "deleted"],
  ]);
});

test("the existing HTML parse supplies decoded first-line title text without scripts or inert templates", () => {
  const [clip] = parsed(
    '<div id="title" data-start="0" data-duration="3"><script>wrong()</script><style>.bad{}</style><template>not live</template><b>Hello &amp; welcome</b><br>Second line</div>',
  ).clips;
  expect(clip?.textPreview).toBe("Hello & welcome");
  expect(clip?.text).toBe("Hello & welcome\nSecond line");
});

test("owner history rows stay silent while unrelated agent and disk edits are reported", () => {
  const before: TimelineView = {
    composition: "index.html",
    revision: "before",
    timeline: parsed(shot + title),
  };
  const owner = {
    id: "owner-edit",
    clipId: "shot",
    composition: "index.html",
    label: "Edited title",
    at: "now",
    by: "human" as const,
    accepted: true,
  };
  const after: TimelineView = {
    ...before,
    revision: "after",
    timeline: parsed(shot.replace("A title", "Owner title") + title),
    clipEdits: [owner],
  };
  expect(outsideChanges(before, after).timelineChanged).toBe(false);
  const mixed: TimelineView = {
    ...after,
    timeline: parsed(
      shot.replace("A title", "Owner title") +
        title.replace('data-start="2"', 'data-start="3"'),
    ),
    clipEdits: [
      owner,
      {
        ...owner,
        id: "agent-edit",
        clipId: "title",
        by: "agent",
        accepted: false,
      },
    ],
  };
  const agent = outsideChanges(before, mixed);
  expect([...agent.changes]).toEqual([["title", "moved"]]);
  expect(agent.actor).toBe("Agent");
  const disk = outsideChanges(before, { ...mixed, clipEdits: [owner] });
  expect([...disk.changes]).toEqual([["title", "moved"]]);
  expect(disk.actor).toBe("Outside edit");
});

test("composition reads wait for an admitted edit and return its source with its attribution", async () => {
  const fixture = await projectFixture();
  const project = await fixture.store.create({
    name: "Consistent attribution",
  });
  await addStarterClips(project);
  const original = await readSource(project, "index.html");
  const changed = original.content.replaceAll(
    "Consistent attribution",
    "Owner title",
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writing = fixture.review.editComposition(
    project,
    "index.html",
    undefined,
    () =>
      fixture.store.mutateWithEntry(project, "Owner source save", async () => {
        entered.resolve();
        await release.promise;
        fixture.store.writeFiles(project, [
          {
            sourceFile: "index.html",
            absPath: `${project.path}/index.html`,
            before: original.content,
            after: changed,
            expectedVersion: original.version,
          },
        ]);
      }),
  );
  try {
    await entered.promise;
    const reading = fixture.review.readComposition(
      project,
      "index.html",
      async () => ({
        source: await readSource(project, "index.html"),
      }),
    );
    release.resolve();
    const view = await reading;
    expect(view.source.content).toBe(changed);
    expect(view.clipEdits).toContainEqual(
      expect.objectContaining({
        clipId: "headline",
        by: "human",
        label: "Owner source save",
      }),
    );
  } finally {
    release.resolve();
    await writing;
    await fixture.close();
  }
});

test("overwrite feedback names whole and partial replacements once, while a moved clip's partial cut and insert stay silent", () => {
  const before = parsed(shot + follower);
  const report = (input: CommandInput) => {
    const command = CommandSchema.parse(input);
    return overwriteFeedback(before, applyAll(before, [command]), [command]);
  };
  expect(
    report({
      type: "insert",
      track: 0,
      at: 0,
      mode: "overwrite",
      clip: { kind: "image", src: "still.png", duration: 900 },
    }),
  ).toBe("Replaced shot.");
  for (const [at, duration] of [
    [0, 30],
    [30, 30],
    [870, 30],
  ] as const)
    expect(
      report({
        type: "insert",
        track: 0,
        at,
        mode: "overwrite",
        clip: { kind: "image", src: "still.png", duration },
      }),
    ).toBe("Replaced part of shot.");
  // The follower goes whole and the shot loses its tail: each is named for what it lost.
  expect(
    report({
      type: "insert",
      track: 0,
      at: 870,
      mode: "overwrite",
      clip: { kind: "image", src: "still.png", duration: 330 },
    }),
  ).toBe("Replaced next and part of shot.");
  expect(
    report({
      type: "insert",
      track: 0,
      at: 0,
      mode: "insert",
      clip: { kind: "image", src: "still.png", duration: 900 },
    }),
  ).toBe("");
  expect(report({ type: "remove", clipIds: ["shot"] })).toBe("");
  expect(report({ type: "move", clipIds: ["next"], by: -900 })).toBe("");
  expect(
    report({ type: "move", clipIds: ["next"], by: -30, mode: "overwrite" }),
  ).toBe("");
  // The later title is entirely covered when the picture moves onto its track.
  const stacked = parsed(shot + title);
  const command = CommandSchema.parse({
    type: "move",
    clipIds: ["shot"],
    trackBy: 1,
  });
  expect(
    overwriteFeedback(stacked, applyAll(stacked, [command]), [command]),
  ).toBe("Replaced title.");
});

test("outside notices retain the caller name", () => {
  const before: TimelineView = {
    composition: "index.html",
    revision: "one",
    timeline: parsed(shot),
  };
  const after: TimelineView = {
    ...before,
    revision: "two",
    timeline: {
      ...before.timeline,
      clips: before.timeline.clips.map((clip) => ({ ...clip, start: 30 })),
    },
    clipEdits: [
      {
        id: "new",
        clipId: "shot",
        composition: "index.html",
        label: "Moved",
        by: "agent",
        agentName: "Checkpoint",
        at: "now",
        accepted: false,
      },
    ],
  };
  const change = outsideChanges(before, after);
  expect(outsideMessage(change.changes, new Set([change.actor]))).toBe(
    "Checkpoint moved 1 clip.",
  );
});

test("a range delete names clips it took whole off tracks besides the picture and its sound", () => {
  const talk =
    '<video id="talk" src="talk.mp4" data-link="lk" data-start="0" data-duration="10" data-track-index="0"></video>' +
    '<audio id="talk-sound" src="talk.mp4" data-link="lk" data-start="0" data-duration="10" data-track-index="1"></audio>';
  const music =
    '<audio id="music" src="music.wav" data-start="0" data-duration="10" data-track-index="2"></audio>';
  const broll =
    '<video id="broll" src="broll.mp4" data-link="b" data-start="1.1" data-duration="0.3" data-track-index="3"></video>' +
    '<audio id="broll-sound" src="broll.mp4" data-link="b" data-start="1.1" data-duration="0.3" data-track-index="4"></audio>';
  const title =
    '<div id="title" data-start="1.1" data-duration="0.2" data-track-index="5">Hello</div>' +
    '<div id="caption" data-start="1.2" data-duration="0.2" data-track-index="5">Hi</div>';
  for (const ripple of [true, false]) {
    const range = (body: string) =>
      notice(parsed(body), [{ type: "removeRange", from: 30, to: 45, ripple }]);
    expect(range(talk)).toBe("");
    // The bed under the range is only shortened.
    expect(range(talk + music)).toBe("");
    // B-roll and its sound, and two captions, all inside the range, lifted or rippled.
    expect(range(talk + music + broll + title)).toBe(
      "Also removed 4 clips on V2, V3, A3.",
    );
  }
});

test("a range that cuts no picture is aimed at the lowest track it cuts", () => {
  const music =
    '<audio id="music" src="music.wav" data-start="0" data-duration="10" data-track-index="0"></audio>';
  const sting =
    '<audio id="sting" src="sting.wav" data-start="1.1" data-duration="0.2" data-track-index="1"></audio>';
  const range = (body: string) =>
    notice(parsed(body), [
      { type: "removeRange", from: 30, to: 45, ripple: true },
    ]);
  expect(range(music)).toBe("");
  expect(range(sting)).toBe("");
  expect(range(music + sting)).toBe("Also removed 1 clip on A2.");
});

test("a range delete says when it removed or shortened a transition", () => {
  const shots =
    '<video id="a" src="a.mp4" data-start="0" data-duration="2" data-track-index="0"></video>' +
    '<video id="b" src="b.mp4" data-start="2" data-duration="2" data-media-start="1" data-track-index="0"></video>';
  const before = applyAll(parsed(shots), [
    CommandSchema.parse({
      type: "setTransition",
      from: "a",
      to: "b",
      transition: { kind: "dissolve", duration: 20 },
    }),
  ]);
  const notice = (from: number, to: number) => {
    const commands = [
      CommandSchema.parse({ type: "removeRange", from, to, ripple: true }),
    ];
    return rangeFeedback(before, applyAll(before, commands), commands);
  };
  expect(notice(55, 75)).toBe("Removed a transition.");
  expect(notice(0, 10)).toBe("");
});

test("a ripple delete under a selected music bed refuses to take unselected clips off any track", () => {
  // Three linked dialogue shots on V1 and A1 under one music bed on A2, and a title on V2.
  const shots = [0, 1, 2]
    .map(
      (n) =>
        `<video id="talk-${n}" src="talk.mp4" data-link="l${n}" data-start="${n}" data-duration="1" data-track-index="0"></video>` +
        `<audio id="voice-${n}" src="talk.mp4" data-link="l${n}" data-start="${n}" data-duration="1" data-track-index="2"></audio>`,
    )
    .join("");
  const music =
    '<audio id="music" src="music.wav" data-start="0" data-duration="3" data-track-index="3"></audio>' +
    '<div id="title" data-start="1.5" data-duration="1" data-track-index="1">Title</div>';
  const before = parsed(shots + music);
  const remove = (clipIds: string[], ripple = true) =>
    applyAll(before, [
      CommandSchema.parse({ type: "remove", clipIds, ripple }),
    ]);
  const refusal = (clipIds: string[], timeline = before) => {
    try {
      applyAll(timeline, [
        CommandSchema.parse({ type: "remove", clipIds, ripple: true }),
      ]);
    } catch (error) {
      if (error instanceof TimelineError)
        return {
          message: error.message,
          ids: error.clipIds,
          ...(error.reason === "long_selected" && { long: true }),
        };
    }
    throw new Error("The ripple delete ran");
  };
  // The bed stretches the closed time over two shots and a title nobody selected, so it is the
  // clip to deselect, and the red bracket marks it. A linked partner leaves with its clip, so
  // voice-1 takes talk-1 along.
  expect(refusal(["talk-0", "music"])).toEqual({
    message:
      "Command 1 (remove): Would also remove 5 clips on V1, V2, A1, because music.wav is selected. Deselect it to ripple delete the rest.",
    ids: ["music"],
    long: true,
  });
  expect(refusal(["talk-0", "voice-1", "music"]).message).toEndWith(
    "Would also remove 3 clips on V1, V2, A1, because music.wav is selected. Deselect it to ripple delete the rest.",
  );
  // The title crosses the cut between the two selected shots, so deselecting the bed would still
  // be refused: the advice stays.
  expect(refusal(["talk-1", "talk-2", "music"]).message).toEndWith(
    "Would also remove 3 clips on V1, V2, A1. Select them too, or lift with X.",
  );
  // Selected alone, the bed has nothing to be deselected for, and the advice stays.
  expect(refusal(["music"])).toEqual({
    message:
      "Command 1 (remove): Would also remove 7 clips on V1, V2, A1. Select them too, or lift with X.",
    ids: [
      "talk-0",
      "talk-1",
      "talk-2",
      "title",
      "voice-0",
      "voice-1",
      "voice-2",
    ],
  });
  // Two long clips are named; three or more are counted.
  const graded = parsed(
    shots +
      music +
      '<div id="grade" data-cutroom-adjustment data-start="0" data-duration="3" data-track-index="4"></div>' +
      '<audio id="room" src="room.wav" data-start="0" data-duration="3" data-track-index="5"></audio>',
  );
  expect(refusal(["talk-0", "music", "grade"], graded)).toEqual({
    message:
      "Command 1 (remove): Would also remove 6 clips on V1, V2, A1, A3, because music.wav and Adjustment layer are selected. Deselect them to ripple delete the rest.",
    ids: ["music", "grade"],
    long: true,
  });
  expect(
    refusal(["talk-0", "music", "grade", "room"], graded).message,
  ).toEndWith(
    "Would also remove 5 clips on V1, V2, A1, because 3 long clips are selected. Deselect them to ripple delete the rest.",
  );
  // Lifting leaves gaps, so it removes only the selection.
  expect(
    remove(["talk-0", "music"], false)
      .clips.map(({ id }) => id)
      .toSorted(),
  ).toEqual(["talk-1", "talk-2", "title", "voice-1", "voice-2"]);
  // With every clip in the closed time selected, the ripple runs and has nothing else to name.
  const all = ["talk-0", "talk-1", "talk-2", "music", "title"];
  expect(remove(all).clips).toEqual([]);
  expect(notice(before, [{ type: "remove", clipIds: all, ripple: true }])).toBe(
    "",
  );
  // A shot alone closes only its own time, cutting a second out of the bed.
  const bed = remove(["talk-1"]).clips.filter(({ track }) => track === 3);
  expect(bed.reduce((sum, { duration }) => sum + duration, 0)).toBe(60);
});

test("Shift+] and a faster speed refuse to take a whole title off the track above", () => {
  const talk =
    '<video id="talk" src="talk.mp4" data-start="0" data-duration="2" data-track-index="0"></video>' +
    '<video id="next" src="next.mp4" data-start="2" data-duration="2" data-track-index="0"></video>' +
    '<div id="title" data-start="1.2" data-duration="0.5" data-track-index="1">Name</div>';
  const before = parsed(talk);
  const edit = (input: CommandInput) =>
    applyAll(before, [CommandSchema.parse(input)]);
  const refusal =
    "Would also remove 1 clip on V2. Lift it with X first, or move it out of the way.";
  expect(() =>
    edit({
      type: "trimPlayhead",
      clipIds: ["talk"],
      edge: "end",
      at: 30,
      ripple: true,
    }),
  ).toThrow(refusal);
  // Twice the speed halves the clip, so the time from 0:01 to 0:02 goes on every track.
  expect(() =>
    edit({ type: "setTiming", clipId: "talk", playbackRate: 2 }),
  ).toThrow(refusal);
  expect(() => edit({ type: "setSpeed", clipId: "talk", speed: 2 })).toThrow(
    refusal,
  );
  // At 0:01.20 the trim only shortens the title.
  const title = edit({
    type: "trimPlayhead",
    clipIds: ["talk"],
    edge: "end",
    at: 45,
    ripple: true,
  }).clips.find(({ id }) => id === "title");
  expect([title?.start, title?.duration]).toEqual([36, 9]);
});

test("a ripple range delete refuses only for whole clips on tracks that follow with auto-select off", () => {
  const talk =
    '<video id="talk" src="talk.mp4" data-start="0" data-duration="4" data-track-index="0"></video>' +
    '<div id="title" data-start="1.2" data-duration="0.5" data-track-index="1">Name</div>';
  const following = applyAll(parsed(talk), [
    CommandSchema.parse({ type: "setTrack", index: 1, autoSelect: false }),
  ]);
  const range = (timeline: typeof following, ripple: boolean) =>
    applyAll(timeline, [
      CommandSchema.parse({ type: "removeRange", from: 30, to: 60, ripple }),
    ]);
  expect(() => range(following, true)).toThrow(
    "Would also remove 1 clip on V2. Turn on auto select there, or lift with X.",
  );
  // A lift never touches that track.
  expect(
    range(following, false).clips.find(({ id }) => id === "title")?.start,
  ).toBe(36);
  // With auto-select on, the range is what was marked there: it goes, and the header says so.
  const marked = parsed(talk);
  expect(range(marked, true).clips.map(({ id }) => id)).not.toContain("title");
  expect(
    notice(marked, [{ type: "removeRange", from: 30, to: 60, ripple: true }]),
  ).toBe("Also removed 1 clip on V2.");
  // When the shot's sound is on a track with auto-select off too, X would refuse as well, so the
  // advice stops at auto select.
  const linked = applyAll(
    parsed(
      talk.replace('id="talk"', 'id="talk" data-link="lk"') +
        '<audio id="talk-sound" src="talk.mp4" data-link="lk" data-start="0" data-duration="4" data-track-index="2"></audio>',
    ),
    [
      CommandSchema.parse({ type: "setTrack", index: 1, autoSelect: false }),
      CommandSchema.parse({ type: "setTrack", index: 2, autoSelect: false }),
    ],
  );
  expect(() => range(linked, false)).toThrow("Can't lift the range");
  expect(() => range(linked, true)).toThrow(
    /^Command 1 \(removeRange\): Would also remove 1 clip on V2\. Turn on auto select there\.$/,
  );
});
