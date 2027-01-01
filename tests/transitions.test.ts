import { expect, test } from "bun:test";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import { editLabel } from "../src/shared/timeline/labels";
import {
  CommandBatchSchema,
  CommandSchema,
  MAX_BATCH_COMMANDS,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Transition } from "../src/shared/timeline/schema";
import type { Scene } from "../src/shared/timeline/scene";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { addTransition, editKeys } from "../src/client/edit/keys";
import { anchorsChanged, editAnchors } from "../src/client/edit/anchors";
import { transitionEdit } from "../src/client/edit/transitionEdit";
import { countingIds } from "./clip-ids";

const mediaLengths = new Map([["talk.mp4", 20]]);
const page = (body: string) =>
  `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="12" data-fps="30">\n${body}\n</main></body></html>\n`;
// Two shots from one interview: a has 6 s of media past its out point, b has 4 s before its in.
const shots = page(
  [
    `<video id="a" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="0" data-link="la"></video>`,
    `<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4" data-track-index="0" data-link="lb"></video>`,
    `<audio id="sa" src="talk.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="1" data-link="la"></audio>`,
    `<audio id="sb" src="talk.mp4" data-start="3" data-duration="3" data-media-start="4" data-track-index="1" data-link="lb"></audio>`,
  ].join("\n"),
);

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
  // What was written reads back as exactly the timeline the engine produced.
  expect(
    timelineContent(
      parseComposition(output, settingsOf(timeline), { mediaLengths }).timeline,
    ),
  ).toEqual(timelineContent(timeline));
  return output;
};
const clips = (html: string) =>
  Object.fromEntries(parse(html).timeline.clips.map((clip) => [clip.id, clip]));
const tag = (html: string, id: string) =>
  new RegExp(`<(?:video|audio) id="${id}"[^>]*>`).exec(html)![0];
const dissolve = (
  duration: number,
  alignment: Transition["alignment"] = "center",
): Extract<CommandInput, { type: "setTransition" }> => ({
  type: "setTransition",
  from: "a",
  to: "b",
  transition: { duration, alignment },
});
const second: Transition = {
  kind: "dissolve",
  duration: 30,
  alignment: "center",
};

test("a transition runs each clip's media past the cut, reads back as the same cut, and removing it restores the source", () => {
  const html = edit(shots, [dissolve(30)]);
  expect(tag(html, "a")).toBe(
    `<video id="a" src="talk.mp4" muted data-start="0" data-duration="3.5" data-media-start="1" data-track-index="0" data-link="la" data-transition-out="dissolve" data-transition-out-duration="1" data-transition-out-align="center" data-transition-out-under="">`,
  );
  expect(tag(html, "b")).toBe(
    `<video id="b" src="talk.mp4" muted data-start="2.5" data-duration="3.5" data-media-start="3.5" data-track-index="0" data-link="lb" data-transition-in="dissolve" data-transition-in-duration="1" data-transition-in-align="center">`,
  );
  expect(html.split("data-cutroom-transitions").length).toBe(2);
  const read = clips(html);
  expect(
    [read.a, read.b].map(({ start, duration, mediaStart }) => [
      start,
      duration,
      mediaStart,
    ]),
  ).toEqual([
    [0, 90, 1],
    [90, 90, 4],
  ]);
  expect([read.a!.transitionOut, read.b!.transitionIn]).toEqual([
    second,
    second,
  ]);

  const removed = edit(html, [{ ...dissolve(30), transition: null }]);
  expect(
    removed.replace(/<style data-cutroom-transitions[\s\S]*?<\/style>\n/, ""),
  ).toBe(shots);
  expect(
    editLabel(
      [CommandSchema.parse(dissolve(30))],
      parse(shots).timeline,
      "",
      "done",
    ),
  ).toBe("Added 1 s cross dissolve between talk.mp4 and talk.mp4");
});

test("a transition longer than the media past the cut is refused with the longest that fits, which then applies", () => {
  const short = shots.replace(
    'id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4"',
    'id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="0.2"',
  );
  expect(() => edit(short, [dissolve(30)])).toThrow(
    "Only 13 frames fit at this cut: talk.mp4 has 6 frames of media before its in point.",
  );
  expect(() => edit(short, [dissolve(7, "end")])).toThrow("Only 6 frames fit");
  // Starting on the cut needs no media before it.
  expect(clips(edit(short, [dissolve(60, "start")])).b!.transitionIn).toEqual({
    kind: "dissolve",
    duration: 60,
    alignment: "start",
  });
  expect(clips(edit(short, [dissolve(13)])).b!.transitionIn?.duration).toBe(13);
  // A still has no end to run out of.
  const stills = page(
    `<img id="a" class="clip" src="a.png" data-start="0" data-duration="3" data-track-index="0">\n<img id="b" class="clip" src="b.png" data-start="3" data-duration="3" data-track-index="0">`,
  );
  expect(clips(edit(stills, [dissolve(90)])).a!.transitionOut?.duration).toBe(
    90,
  );
});

test("razor, roll and trims keep a transition on its cut; trimming into it shortens it; moving or deleting a clip removes it", () => {
  const html = edit(shots, [dissolve(30)]);
  // A razor through a leaves the transition on the piece that still meets b, and none at the razor.
  const razored = clips(
    edit(html, [{ type: "split", at: 30, clipIds: ["a"] }]),
  );
  expect(
    Object.values(razored).flatMap((clip) =>
      clip.transitionIn || clip.transitionOut ? [clip.id] : [],
    ),
  ).toEqual(["a-2", "b", "sa-2", "sb"]);
  // A roll moves the cut and the transition with it.
  const rolled = clips(
    edit(html, [
      { type: "trim", clipId: "b", edge: "start", to: 100 },
      { type: "trim", clipId: "a", edge: "end", to: 100 },
    ]),
  );
  expect([rolled.a!.duration, rolled.b!.transitionIn]).toEqual([100, second]);
  // b keeps 15 frames of its own after the cut, so its tail trims the transition down to fit.
  const trimmed = clips(
    edit(html, [{ type: "trim", clipId: "b", edge: "end", to: 100 }]),
  );
  expect([
    trimmed.a!.transitionOut?.duration,
    trimmed.b!.transitionIn?.duration,
  ]).toEqual([20, 20]);
  for (const commands of [
    [{ type: "trim", clipId: "a", edge: "end", to: 80 }],
    [{ type: "move", clipIds: ["b"], by: 30 }],
    [{ type: "remove", clipIds: ["a"], ripple: true }],
  ] satisfies CommandInput[][]) {
    const after = clips(edit(html, commands));
    expect(
      Object.values(after).some(
        (clip) => clip.transitionIn || clip.transitionOut,
      ),
    ).toBe(false);
  }
  // Lifting a clip shortens its partner back to the cut.
  expect(tag(edit(html, [{ type: "remove", clipIds: ["a"] }]), "b")).toBe(
    `<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4" data-track-index="0" data-link="lb">`,
  );
});

test("rippling away a shot between matching dissolves leaves a hard cut and keeps the next dissolve", () => {
  const original = page(
    ["a", "b", "c", "d"]
      .flatMap((id, i) => {
        const attrs = `src="talk.mp4" data-start="${i * 2}" data-duration="2" data-media-start="${i * 3 + 1}" data-link="link-${id}"`;
        return [
          `<video id="${id}" muted ${attrs} data-track-index="0"></video>`,
          `<audio id="s${id}" ${attrs} data-track-index="1"></audio>`,
        ];
      })
      .join("\n"),
  );
  const html = edit(original, [
    dissolve(12),
    { ...dissolve(12), from: "b", to: "c" },
    { ...dissolve(12), from: "c", to: "d" },
  ]);
  for (const remove of [
    { type: "remove", clipIds: ["b"], ripple: true },
    { type: "removeRange", from: 60, to: 120, ripple: true },
    {
      type: "removeRanges",
      ranges: [
        { from: 60, to: 120 },
        { from: 210, to: 220 },
      ],
      ripple: true,
    },
  ] satisfies CommandInput[]) {
    const after = clips(edit(html, [remove]));
    for (const prefix of ["", "s"]) {
      expect(after[prefix + "a"]!.transitionOut).toBeNull();
      expect(after[prefix + "c"]).toMatchObject({
        start: 60,
        transitionIn: null,
        transitionOut: { duration: 12 },
      });
      expect(after[prefix + "d"]).toMatchObject({
        start: 120,
        transitionIn: { duration: 12 },
      });
    }
  }
});

test("linked sound crossfades on a quarter sine, a dip draws on both clips, and the later clip in the source fades", () => {
  const html = edit(shots, [dissolve(30)]);
  const read = clips(html);
  expect([read.sa!.transitionOut, read.sb!.transitionIn]).toEqual([
    second,
    second,
  ]);
  // The envelope is the transition's, not clip automation, so the clips read without one.
  expect([read.sa!.automation, read.sb!.automation, read.sb!.fadeIn]).toEqual([
    null,
    null,
    0,
  ]);
  const envelope = JSON.parse(
    /id="sb"[^>]*data-automation="([^"]*)"/
      .exec(html)![1]!
      .replaceAll("&quot;", '"'),
  ) as { lanes: { points: { t: number; v: number }[] }[] };
  const points = envelope.lanes[0]!.points;
  expect(points.slice(0, 5)).toEqual([
    { t: 0, v: 0 },
    { t: 0.125, v: 0.19509 },
    { t: 0.25, v: 0.382683 },
    { t: 0.375, v: 0.55557 },
    { t: 0.5, v: 0.707107 },
  ]);

  const dip = edit(shots, [
    { ...dissolve(30), transition: { kind: "dip", duration: 30 } },
  ]);
  expect(dip.match(/<(video|audio)[^>]*-under/g)).toBeNull();
  expect(tag(dip, "a")).toContain('data-transition-out="dip"');

  // With b first in the source, a is drawn on top, so a fades out over b instead.
  const reordered = shots.replace(
    /(<video id="a"[^\n]*\n)(<video id="b"[^\n]*\n)/,
    "$2$1",
  );
  const flipped = edit(reordered, [dissolve(30)]);
  expect(tag(flipped, "b")).toContain('data-transition-in-under=""');
  expect(tag(flipped, "a")).not.toContain("-under");
});

test("a transition's edge owns its fade, and transitions join only cuts between media", () => {
  const html = edit(shots, [dissolve(30)]);
  expect(() =>
    edit(html, [{ type: "setClip", clipId: "sb", fadeIn: 10 }]),
  ).toThrow("talk.mp4 has a transition on that edge");
  expect(() =>
    edit(shots, [
      {
        type: "setTransition",
        from: "a",
        to: "sb",
        transition: { duration: 10 },
      },
    ]),
  ).toThrow("talk.mp4 does not end where talk.mp4 starts on the same track.");
});

test("a transition into a scene keeps to the scene's own length, sits on the side with room, and fades its sound", () => {
  const scene = `<div id="b" data-composition-id="card" data-composition-src="card.html" data-start="3" data-duration="2" data-track-index="0"></div>`;
  const html = shots
    .replace(/<video id="b"[^>]*><\/video>/, scene)
    .replace(/<audio id="sb"[^>]*><\/audio>\n?/, "");
  const scenes = new Map([["card.html", { footage: false, length: 3 }]]);
  const options = { mediaLengths, scenes };
  const before = parseComposition(html, emptyTimelineSettings(), options);
  const added = addTransition(
    before.timeline,
    { selection: new Set(), frame: 90 },
    "both",
  );
  expect(added).toMatchObject({
    commands: [
      { from: "a", to: "b", transition: { duration: 30, alignment: "start" } },
    ],
    note: null,
  });
  const after = applyAll(
    before.timeline,
    added.commands.map((command) => CommandSchema.parse(command)),
  );
  const output = patchComposition(before, after, new Map());
  const host = /<div id="b"[^>]*>/.exec(output)![0];
  expect(host).toContain(`data-transition-in="dissolve"`);
  expect(host).toMatch(/data-automation="[^"]*&quot;v&quot;:0\.707107/);
  // The envelope belongs to the transition, so the scene reads back without one of its own.
  const read = parseComposition(output, settingsOf(after), options).timeline;
  expect(read.clips.find(({ id }) => id === "b")).toMatchObject({
    start: 90,
    duration: 60,
    automation: null,
    transitionIn: { duration: 30, alignment: "start" },
  });

  const out = (duration: number) =>
    applyAll(
      parseComposition(
        html.replace(
          scene,
          `${scene}<video id="c" src="talk.mp4" muted data-start="5" data-duration="3" data-media-start="4" data-track-index="0"></video>`,
        ),
        emptyTimelineSettings(),
        options,
      ).timeline,
      [
        CommandSchema.parse({
          type: "setTransition",
          from: "b",
          to: "c",
          transition: { duration, alignment: "start" },
        }),
      ],
    );
  expect(() => out(31)).toThrow("Only 30 frames fit at this cut");
  expect(out(30).clips.find(({ id }) => id === "c")!.transitionIn).toEqual({
    ...second,
    alignment: "start",
  });
});

test("Ctrl+T, Alt+T and Shift+T pick the nearest cut and shorten to fit with a reason; Delete removes a selected transition", () => {
  const timeline = parse(shots).timeline;
  const at = (frame: number, selection: string[] = []) => ({
    selection: new Set(selection),
    frame,
  });
  expect(addTransition(timeline, at(70), "both")).toEqual({
    commands: [
      {
        type: "setTransition",
        from: "a",
        to: "b",
        linked: true,
        transition: { kind: "dissolve", duration: 30, alignment: "center" },
      },
    ],
    note: null,
  });
  expect(addTransition(timeline, at(70), "audio").commands[0]).toMatchObject({
    from: "sa",
    to: "sb",
    linked: false,
  });
  expect(() => addTransition(timeline, at(70, ["sa"]), "video")).toThrow(
    "No cut between two picture clips to put a transition on at the selected clips.",
  );
  const short = parse(
    shots.replace(
      'id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4"',
      'id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="0.2"',
    ),
  ).timeline;
  const shortened = addTransition(short, at(0), "both");
  expect(shortened.note).toBe(
    "Shortened to 13 frames: talk.mp4 has 6 frames of media before its in point.",
  );
  expect(
    editKeys.editDelete.commands(parse(edit(shots, [dissolve(30)])).timeline, {
      ...at(0),
      transition: "b",
    }),
  ).toEqual([
    {
      type: "setTransition",
      from: "a",
      to: "b",
      transition: null,
      linked: false,
    },
    {
      type: "setTransition",
      from: "sa",
      to: "sb",
      transition: null,
      linked: false,
    },
  ]);
});

test("a sound transition ignores a hard picture cut, including its lack of handles", () => {
  const html = edit(
    shots.replace('data-media-start="4"', 'data-media-start="0"'),
    [{ ...dissolve(2), from: "sa", to: "sb", linked: false }],
  );
  const { timeline } = parse(html);
  const sound = transitionEdit(timeline, clips(html).sb!)!;
  expect(sound.maxDuration).toBeGreaterThanOrEqual(4);
  const resized = edit(html, sound.commands({ duration: 4 }));
  expect(clips(resized).sb!.transitionIn?.duration).toBe(4);
  for (const id of ["a", "b"]) expect(tag(resized, id)).toBe(tag(html, id));
});

test("changing picture alone preserves manual fades on linked sound", () => {
  const html = edit(shots, [
    { ...dissolve(30), linked: false },
    { type: "setClip", clipId: "sa", fadeOut: 6 },
    { type: "setClip", clipId: "sb", fadeIn: 3 },
  ]);
  const picture = transitionEdit(parse(html).timeline, clips(html).b!)!;
  const changed = edit(
    html,
    picture.commands({ kind: "dip", alignment: "end" }),
  );
  expect(clips(changed).b!.transitionIn).toEqual({
    kind: "dip",
    duration: 30,
    alignment: "end",
  });
  for (const id of ["sa", "sb"]) expect(tag(changed, id)).toBe(tag(html, id));
});

const twoSounds = shots.replace(
  "</main>",
  `<audio id="x" src="talk.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="2" data-link="la"></audio>
<audio id="y" src="talk.mp4" data-start="3" data-duration="3" data-media-start="4" data-track-index="2" data-link="lb"></audio></main>`,
);

test("retrying a paired sound edit does not pick up a picture cut rolled into place", () => {
  const roll = { type: "roll", from: "a", to: "b", linked: false } as const;
  const before = edit(twoSounds, [
    { ...roll, by: 30 },
    { ...dissolve(2), from: "sa", to: "sb" },
  ]);
  const sound = transitionEdit(parse(before).timeline, clips(before).sb!)!;
  const resize = sound.commands({ duration: 4 });
  const remove = sound.commands(null);
  const rolled = edit(before, [{ ...roll, by: -30 }]);
  const resized = clips(edit(rolled, resize));
  expect(resized.b!.transitionIn).toBeNull();
  expect(resized.sb!.transitionIn?.duration).toBe(4);
  expect(resized.y!.transitionIn?.duration).toBe(4);
  const manual = edit(rolled, [{ ...dissolve(30), linked: false }]);
  expect(clips(edit(manual, remove)).b!.transitionIn).toEqual(second);
});

test("resize and Delete follow matching linked transitions but leave a different one alone", () => {
  const html = edit(twoSounds, [
    dissolve(2),
    { ...dissolve(30), linked: false },
  ]);
  const { timeline } = parse(html);
  const sound = transitionEdit(timeline, clips(html).sb!)!;
  const resized = clips(edit(html, sound.commands({ duration: 4 })));
  expect(resized.sb!.transitionIn?.duration).toBe(4);
  expect(resized.y!.transitionIn?.duration).toBe(4);
  expect(resized.b!.transitionIn).toEqual(second);
  const remove = (linked: boolean) => {
    const commands = editKeys.editDelete.commands(timeline, {
      frame: 90,
      selection: new Set(),
      transition: "sb",
      linked,
    });
    return clips(edit(html, commands));
  };
  const together = remove(true);
  expect(together.sb!.transitionIn).toBeNull();
  expect(together.y!.transitionIn).toBeNull();
  expect(together.b!.transitionIn).toEqual(second);
  expect(remove(false).y!.transitionIn?.duration).toBe(2);
});

test("a linked transition edit refuses a locked or concurrently changed partner", () => {
  const html = edit(shots, [dissolve(30)]);
  const { timeline } = parse(html);
  const sound = transitionEdit(timeline, clips(html).sb!)!;
  const commands = sound
    .commands({ duration: 12 })
    .map((c) => CommandSchema.parse(c));
  const anchors = editAnchors(timeline, applyAll(timeline, commands), commands);
  const changed = edit(html, [{ ...dissolve(8), linked: false }]);
  expect(anchorsChanged(anchors, parse(changed).timeline)).toBe(true);
  const locked = {
    ...timeline,
    tracks: timeline.tracks.map((track) => ({
      ...track,
      locked: track.index === 0,
    })),
  };
  expect(() => applyAll(locked, commands)).toThrow("locked");
});

test("Alt+T dissolves the picture on show when a camera and screen take or B-roll share a cut", () => {
  const cut = (name: string, src: string, track: number) =>
    [0, 3]
      .map(
        (start, i) =>
          `<video id="${name}${i}" src="${src}" muted data-start="${start}" data-duration="3" data-media-start="${start + 2}" data-track-index="${track}" data-link="take${i}"></video>`,
      )
      .join("\n");
  const take = [cut("screen", "screen.mp4", 0), cut("camera", "camera.mp4", 1)];
  const picked = (
    commands: CommandInput[] = [],
    { above = "", selection = [] as string[] } = {},
  ) => {
    const { timeline } = parseComposition(
      page([...take, above].join("\n")),
      emptyTimelineSettings(),
      {
        mediaLengths: new Map(
          ["screen.mp4", "camera.mp4", "broll.mp4"].map((src) => [src, 20]),
        ),
      },
    );
    const edited = applyAll(
      timeline,
      [
        { type: "setSource", src: "camera.mp4", role: "camera" } as const,
        { type: "setSource", src: "screen.mp4", role: "screen" } as const,
        ...commands,
      ].map((command) => CommandSchema.parse(command)),
      { frameSize: { width: 1920, height: 1080 } },
    );
    return addTransition(
      edited,
      { selection: new Set(selection), frame: 80 },
      "video",
    ).commands;
  };
  const on = (name: string) => [
    expect.objectContaining({ from: `${name}0`, to: `${name}1` }),
  ];
  const scene = (scene: Scene, from = 0, to = 180): CommandInput => ({
    type: "setScene",
    from,
    to,
    scene,
  });
  // With no scene the camera above covers the screen.
  expect(picked()).toEqual(on("camera"));
  expect(picked([scene("camera")])).toEqual(on("camera"));
  // The screen selected by itself is still what gets it.
  expect(picked([scene("camera")], { selection: ["screen0"] })).toEqual(
    on("screen"),
  );
  expect(
    picked([scene("camera")], { selection: ["screen0", "camera0"] }),
  ).toEqual(on("camera"));
  expect(picked([scene("camera", 60, 120)])).toEqual(on("camera"));
  expect(picked([scene("screen")])).toEqual(on("screen"));
  expect(picked([scene("camera"), scene("screen", 60, 120)])).toEqual(
    on("screen"),
  );
  expect(picked([scene("inset", 60, 120)])).toEqual(on("screen"));
  expect(
    picked([scene("screen")], { above: cut("broll", "broll.mp4", 2) }),
  ).toEqual(on("broll"));
});

test("a selected sound run crossfades each cut for 2 frames, skips a continuing source and a cut without handles, and fades its open start", () => {
  const original = shots.replace(
    "</main>",
    `<audio id="sc" src="talk.mp4" data-start="6" data-duration="3" data-media-start="17" data-track-index="1"></audio>
<audio id="sd" src="talk.mp4" data-start="9" data-duration="3" data-media-start="0" data-track-index="1"></audio>
<audio id="se" src="talk.mp4" data-start="12" data-duration="3" data-media-start="4" data-track-index="1"></audio></main>`,
  );
  const result = addTransition(
    parse(original).timeline,
    { frame: 90, selection: new Set(["a", "b", "sa", "sb", "sc", "sd"]) },
    "audio",
  );
  expect(result.note).toBe("1 cut had too little media for a transition.");
  const cross: Transition = { ...second, duration: 2 };
  expect(result.commands).toEqual([
    {
      type: "setTransitions",
      cuts: [{ from: "sb", to: "sc", transition: cross }],
      fades: [{ clipId: "sa", fadeIn: 3 }],
    },
  ]);
  const changed = clips(edit(original, result.commands));
  expect(changed.sa).toMatchObject({
    fadeIn: 3,
    fadeOut: 0,
    transitionOut: null,
  });
  expect(changed.sb).toMatchObject({
    transitionIn: null,
    transitionOut: cross,
  });
  expect(changed.sd?.fadeOut).toBe(0);
  expect(changed.b?.transitionIn).toBeNull();
  expect(changed.sd?.transitionIn).toBeNull();
  expect(changed.se?.transitionIn).toBeNull();
});

test("batch fades give an open end only the frames its crossfade leaves, so the crossfade stays", () => {
  const original = page(
    [
      `<audio id="x" src="talk.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="0"></audio>`,
      `<audio id="y" src="talk.mp4" data-start="3" data-duration="0.1" data-media-start="10" data-track-index="0"></audio>`,
    ].join("\n"),
  );
  const cross: Transition = { ...second, duration: 2 };
  const crossed = edit(original, [
    { type: "setTransition", from: "x", to: "y", transition: cross },
  ]);
  const result = addTransition(
    parse(crossed).timeline,
    { frame: 0, selection: new Set(["x", "y"]) },
    "audio",
  );
  expect(result.commands).toEqual([
    {
      type: "setTransitions",
      cuts: [],
      fades: [
        { clipId: "x", fadeIn: 3 },
        { clipId: "y", fadeOut: 2 },
      ],
    },
  ]);
  expect(clips(edit(crossed, result.commands)).y).toMatchObject({
    transitionIn: cross,
    fadeOut: 2,
  });
});

test("batch fades keep a fade already on either side of a cut instead of crossfading over it", () => {
  const original = page(
    [
      `<audio id="w" src="talk.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="0" data-fade-out="0.2"></audio>`,
      `<audio id="x" src="talk.mp4" data-start="2" data-duration="2" data-media-start="5" data-track-index="0"></audio>`,
      `<audio id="y" src="talk.mp4" data-start="4" data-duration="2" data-media-start="9" data-track-index="0" data-fade-in="0.1"></audio>`,
      `<audio id="z" src="talk.mp4" data-start="6" data-duration="2" data-media-start="13" data-track-index="0"></audio>`,
    ].join("\n"),
  );
  const result = addTransition(
    parse(original).timeline,
    { frame: 0, selection: new Set(["w", "x", "y", "z"]) },
    "audio",
  );
  expect(result.note).toBe("Kept 2 existing transitions or fades.");
  const cross: Transition = { ...second, duration: 2 };
  expect(result.commands).toEqual([
    {
      type: "setTransitions",
      cuts: [{ from: "y", to: "z", transition: cross }],
      fades: [
        { clipId: "w", fadeIn: 3 },
        { clipId: "z", fadeOut: 3 },
      ],
    },
  ]);
  const changed = clips(edit(original, result.commands));
  expect(changed.w).toMatchObject({ fadeOut: 6, transitionOut: null });
  expect(changed.x).toMatchObject({ transitionIn: null, transitionOut: null });
  expect(changed.y).toMatchObject({ fadeIn: 3, transitionOut: cross });
});

test("Shift+T on a synced piece fades both of its sounds, while one clip with its linked sound takes the nearest cut", () => {
  const original = page(
    [
      `<video id="cam" src="camera.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="1" data-link="take"></video>`,
      `<video id="scr" src="screen.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="0" data-link="take"></video>`,
      `<audio id="camSound" src="camera.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="2" data-link="take"></audio>`,
      `<audio id="scrSound" src="screen.mp4" data-start="0" data-duration="3" data-media-start="1" data-track-index="3" data-link="take"></audio>`,
      `<video id="b" src="talk.mp4" muted data-start="3" data-duration="3" data-media-start="4" data-track-index="1" data-link="lb"></video>`,
      `<audio id="sb" src="talk.mp4" data-start="3" data-duration="3" data-media-start="4" data-track-index="2" data-link="lb"></audio>`,
    ].join("\n"),
  );
  const timeline = parse(original).timeline;
  const take = addTransition(
    timeline,
    { frame: 90, selection: new Set(["cam", "scr", "camSound", "scrSound"]) },
    "audio",
  );
  expect(take.commands).toEqual([
    {
      type: "setTransitions",
      cuts: [],
      fades: [
        { clipId: "camSound", fadeIn: 3 },
        { clipId: "scrSound", fadeIn: 3, fadeOut: 3 },
      ],
    },
  ]);
  expect(
    addTransition(
      timeline,
      { frame: 90, selection: new Set(["b", "sb"]) },
      "audio",
    ).commands,
  ).toEqual([
    {
      type: "setTransition",
      from: "camSound",
      to: "sb",
      linked: false,
      transition: { kind: "dissolve", duration: 2, alignment: "center" },
    },
  ]);
});

test("the nearest cut uses the first playable clip ending there on its own track", () => {
  const original = page(
    [
      `<video id="long" src="talk.mp4" muted data-start="0" data-duration="3" data-media-start="1" data-track-index="0"></video>`,
      `<video id="short" src="talk.mp4" muted data-start="1" data-duration="2" data-media-start="0" data-track-index="0"></video>`,
      `<video id="next" src="talk.mp4" muted data-start="3" data-duration="2" data-media-start="7" data-track-index="0"></video>`,
    ].join("\n"),
  );
  const target = { frame: 90, selection: new Set<string>() };
  expect(
    addTransition(parse(original).timeline, target, "video").commands,
  ).toMatchObject([{ type: "setTransition", from: "long", to: "next" }]);
});

test("only a neighbour on the same audio track prevents a fade at a selection edge", () => {
  const original = page(
    ["left", "first", "other", "second", "right"]
      .map(
        (id, i) =>
          `<audio id="${id}" src="talk.mp4" data-start="${i}" data-duration="1" data-media-start="1" data-track-index="${id === "other" ? 1 : 0}"></audio>`,
      )
      .join("\n"),
  );
  const result = addTransition(
    parse(original).timeline,
    { frame: 60, selection: new Set(["first", "second"]) },
    "audio",
  );
  expect(result.commands).toEqual([
    {
      type: "setTransitions",
      cuts: [],
      fades: [
        { clipId: "first", fadeOut: 3 },
        { clipId: "second", fadeIn: 3 },
      ],
    },
  ]);
});

test("batch fades on more sound clips than one edit's command limit land as one edit", () => {
  const count = MAX_BATCH_COMMANDS + 1;
  const original = page(
    Array.from(
      { length: count },
      (_, index) =>
        `<audio id="s${index}" src="talk.mp4" data-start="${index}" data-duration="0.5" data-media-start="0" data-track-index="0"></audio>`,
    ).join("\n"),
  );
  const result = addTransition(
    parse(original).timeline,
    {
      frame: 0,
      selection: new Set(Array.from({ length: count }, (_, i) => `s${i}`)),
    },
    "audio",
  );
  const batch = CommandBatchSchema.parse({
    commands: result.commands,
    expectedRevision: "r",
  });
  const faded = Object.values(clips(edit(original, batch.commands)));
  expect(faded).toHaveLength(count);
  for (const clip of faded)
    expect(clip).toMatchObject({ fadeIn: 3, fadeOut: 3 });
});

test("a clip's own volume points play on the frames they are drawn at when a transition starts its element early", () => {
  // sb's element starts 15 frames before its clip under a centred one-second dissolve.
  const html = edit(shots, [
    dissolve(30),
    {
      type: "setClip",
      clipId: "sb",
      automation: {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 60, gain: 0.5 },
        ],
      },
    },
  ]);
  const written = JSON.parse(
    /id="sb"[^>]*data-automation="([^"]*)"/
      .exec(html)![1]!
      .replaceAll("&quot;", '"'),
  ) as { lanes: { points: { t: number; v: number }[] }[] };
  expect(written.lanes[0]!.points).toEqual([
    { t: 0.5, v: 1 },
    { t: 2.5, v: 0.5 },
  ]);
  expect(clips(html).sb!.automation).toBe(
    JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "volume",
          points: [
            { t: 0, v: 1 },
            { t: 2, v: 0.5 },
          ],
        },
      ],
    }),
  );
});

test.each([
  { num: 30_000, den: 1001, source: 80, handle: 1 },
  { num: 60_000, den: 1001, source: 82, handle: 2 },
])(
  "a transition handle at $num/$den starts on its source frame",
  ({ num, den, source, handle }) => {
    const seconds = (frame: number) => ((frame * den) / num).toFixed(6);
    const input = shots
      .replace('data-fps="30"', `data-fps="${num}/${den}"`)
      .replaceAll('data-start="3"', `data-start="${seconds(90)}"`)
      .replaceAll('data-duration="3"', `data-duration="${seconds(90)}"`)
      .replaceAll(
        'data-media-start="4"',
        `data-media-start="${seconds(source)}"`,
      );
    const output = edit(input, [dissolve(handle * 2)]);
    expect(
      Number(/data-media-start="([^"]+)"/.exec(tag(output, "b"))![1]),
    ).toBe(Number(seconds(source - handle)));
  },
);
