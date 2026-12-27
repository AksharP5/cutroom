import { expect, test } from "bun:test";
import { itemText, menuStep } from "../src/client/components/menu";
import type { MenuCommand } from "../src/client/components/menu";
import { clipMenuItems } from "../src/client/edit/clipMenu";
import { keymap, keymapAreas } from "../src/client/keymap";
import type { Action } from "../src/client/keymap";
import { normalizeTimeline } from "../src/shared/timeline/apply";

/** One clip, "a", on V1 from frame 30 to 90. */
const timeline = normalizeTimeline({
  fps: { num: 30, den: 1 },
  duration: 300,
  tracks: [
    {
      index: 0,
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
    },
  ],
  clips: [
    {
      id: "a",
      track: 0,
      kind: "video",
      start: 30,
      duration: 60,
      mediaStart: 0,
      playbackRate: 1,
      src: "a.mp4",
      sourceDuration: null,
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
      hasAudio: false,
      startRef: null,
    },
  ],
  markers: [],
  range: { in: null, out: null },
});

const rows = (
  state: Partial<Parameters<typeof clipMenuItems>[0]> & { selected?: string[] },
) =>
  clipMenuItems({
    timeline,
    selection: new Set(state.selected ?? []),
    frame: 0,
    clipboard: false,
    copiedStyle: null,
    inspector: false,
    onReveal: null,
    onInspector() {},
    onCopyStyle() {},
    onPasteStyle() {},
    copiedGrade: false,
    onCopyGrade() {},
    onPasteGrade() {},
    onMakeLook() {},
    onDuck() {},
    onCarve() {},
    onNormalize() {},
    onSync() {},
    beats: null,
    onBeats() {},
    onFreeze() {},
    onAddVersion() {},
    onBackground() {},
    ...state,
  })
    .flatMap((item) =>
      item !== "separator" && "items" in item ? item.items : item,
    )
    .filter((item): item is MenuCommand => item !== "separator");

const disabled = (items: MenuCommand[]) =>
  items.flatMap((item) => (item.disabled ? [itemText(item).label] : []));

test("a menu row for a keymap action shows the keymap's label and its first key", () => {
  expect(itemText({ action: "editDelete" })).toEqual({
    label: "Ripple delete",
    keys: "Shift+X",
  });
  expect(itemText({ label: "Reveal media", run() {} })).toEqual({
    label: "Reveal media",
    keys: undefined,
  });
  // Every edit in the clip menu is a keymap action, so none carries a label or key of its own.
  const actions: Action[] = [
    "editCut",
    "editCopy",
    "editPaste",
    "editPasteAttributes",
    "editPasteInsert",
    "editM2SplitClip",
    "editBackspace",
    "editDelete",
    "editClipEnabled",
    "editLink",
    "editSelectClipsSelectTrackAfter",
  ];
  const plain = [
    ...actions.map((action) => ({
      label: keymap[action].label,
      keys: keymap[action].keys[0],
    })),
    { label: "Add title", keys: "Alt+Shift+T" },
    { label: "Reveal media", keys: undefined },
    { label: "Inspector", keys: undefined },
  ];
  // The rows of its groups, such as Speed, sit between these.
  expect(
    rows({ selected: ["a"] })
      .map(itemText)
      .filter(({ label }) => plain.some((row) => row.label === label)),
  ).toEqual(plain);
});

test("keyframes can paste only onto a selected picture under the playhead", () => {
  const menu = (frame: number) =>
    disabled(rows({ selected: ["a"], clipboard: "keyframes", frame }));
  expect(menu(30)).not.toContain(keymap.editPaste.label);
  expect(menu(30)).toContain(keymap.editPasteInsert.label);
  expect(menu(30)).toContain(keymap.editPasteAttributes.label);
  expect(menu(90)).toContain(keymap.editPaste.label);
  expect(disabled(rows({ clipboard: "keyframes", frame: 30 }))).toContain(
    keymap.editPaste.label,
  );
});

test("the clip menu offers an edit only when its key would act on the selection", () => {
  // Nothing selected: only the rows that need no clip, and nothing copied to paste.
  expect(
    rows({}).flatMap((item) => ("action" in item ? item.action : [])),
  ).toEqual([
    "editPaste",
    "editPasteInsert",
    "editSelectClipsSelectTrackAfter",
    "cutroomAddTitle",
  ]);
  expect(disabled(rows({}))).toEqual([
    keymap.editPaste.label,
    keymap.editPasteInsert.label,
  ]);
  expect(disabled(rows({ clipboard: "clips" }))).toEqual([]);
  // A selected clip can be cut, lifted and turned off; split waits for the playhead inside it,
  // and one clip has nothing to link to. Its style pastes once a picture's style, not a
  // title's, has been copied, and its grade once a grade has.
  for (const frame of [30, 90])
    expect(
      disabled(rows({ selected: ["a"], clipboard: "clips", frame })),
    ).toEqual([
      keymap.editM2SplitClip.label,
      keymap.editLink.label,
      keymap.clipResetRetime.label,
      "Freeze frame",
      "Paste style",
      "Paste grade",
      "Reveal media",
    ]);
  expect(
    disabled(rows({ selected: ["a"], frame: 30, copiedGrade: true })),
  ).not.toContain("Paste grade");
  // A linked clip shows Link clips checked, and the row unlinks it.
  const linked = {
    ...timeline,
    clips: timeline.clips.map((clip) => ({ ...clip, link: "lk" })),
  };
  expect(
    rows({ timeline: linked, selected: ["a"] }).find(
      (item) => "action" in item && item.action === "editLink",
    ),
  ).toMatchObject({ disabled: false, checked: true });
  expect(
    disabled(
      rows({
        selected: ["a"],
        clipboard: "clips",
        frame: 31,
        copiedStyle: "title",
        copiedGrade: true,
        onReveal() {},
      }),
    ),
  ).toEqual([
    keymap.editLink.label,
    keymap.clipResetRetime.label,
    "Paste style",
  ]);
  expect(
    disabled(
      rows({
        selected: ["a"],
        clipboard: "clips",
        frame: 31,
        copiedStyle: "style",
        copiedGrade: true,
        onReveal() {},
      }),
    ),
  ).toEqual([keymap.editLink.label, keymap.clipResetRetime.label]);
});

test("the clip menu removes a video's background, keeps it once removed, and offers neither for sound", () => {
  const labels = (state: Parameters<typeof rows>[0]) =>
    rows(state).map((item) => itemText(item).label);
  expect(labels({ selected: ["a"] })).toContain("Remove background");
  const removed = {
    ...timeline,
    clips: timeline.clips.map((clip) => ({
      ...clip,
      background: { shrink: 1, soften: 1 },
    })),
  };
  expect(labels({ timeline: removed, selected: ["a"] })).toContain(
    "Keep background",
  );
  const sound = {
    ...timeline,
    clips: timeline.clips.map((clip) => ({ ...clip, kind: "audio" as const })),
  };
  const offered = labels({ timeline: sound, selected: ["a"] });
  expect(offered).not.toContain("Remove background");
  expect(offered).not.toContain("Keep background");
});

test("the shortcut sheet lists every keymap action once", () => {
  const listed = keymapAreas().flatMap(({ actions }) => actions);
  expect<string[]>(listed.toSorted()).toEqual(Object.keys(keymap).toSorted());
  expect(keymapAreas().every(({ actions }) => actions.length > 0)).toBe(true);
});

test("menu keys wrap at the ends and search labels by what was typed", () => {
  const labels = ["Cut", "Copy", "Paste", "Ripple delete", "Reveal media"];
  const key = (key: string) => ({
    key,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
  });
  const search = { text: "", at: 0 };
  expect(menuStep(key("ArrowUp"), labels, -1, search)).toBe(4);
  expect(menuStep(key("ArrowDown"), labels, 4, search)).toBe(0);
  expect(menuStep(key("End"), labels, 1, search)).toBe(4);
  // The same letter again steps to the next match; different letters narrow the search.
  expect(menuStep(key("r"), labels, 0, search)).toBe(3);
  expect(menuStep(key("r"), labels, 3, search)).toBe(4);
  search.at = 0;
  expect(menuStep(key("c"), labels, 4, search)).toBe(0);
  expect(menuStep(key("o"), labels, 0, search)).toBe(1);
  // More letters stay on the item they reached, though a later one matches too.
  search.at = 0;
  const copies = ["Paste", "Copy", "Copy style"];
  expect(menuStep(key("c"), copies, 0, search)).toBe(1);
  expect(menuStep(key("o"), copies, 1, search)).toBe(1);
  expect(
    menuStep({ ...key("x"), ctrlKey: true }, labels, 0, search),
  ).toBeNull();
  expect(menuStep(key("Enter"), labels, 0, search)).toBeNull();
  expect(menuStep(key("ArrowRight"), labels, 0, search)).toBeNull();

  // In a grid of three, up and down keep the column, and the short last row still counts.
  const step = (name: string, index: number) =>
    menuStep(key(name), labels, index, search, 3);
  expect(step("ArrowRight", 2)).toBe(3);
  expect(step("ArrowLeft", 0)).toBe(4);
  expect(step("ArrowDown", 1)).toBe(4);
  expect(step("ArrowDown", 2)).toBe(4);
  expect(step("ArrowDown", 4)).toBe(1);
  expect(step("ArrowUp", 4)).toBe(1);
  expect(step("ArrowUp", 0)).toBe(3);
  expect(step("ArrowUp", 2)).toBe(4);
});

test("ducking several selected music clips leaves the music out of the voices", () => {
  const on = (id: string, track: number) => ({
    ...timeline.clips[0]!,
    id,
    track,
    kind: "audio" as const,
    hasAudio: true,
  });
  const clips = [on("line", 0), on("intro", 1), on("outro", 1)];
  const ducked: string[][][] = [];
  const duck = (selected: string[], clicked: number) =>
    rows({
      timeline: { ...timeline, clips },
      selected,
      clicked: clips[clicked]!,
      onDuck: (beds, voices) =>
        ducked.push([beds, voices].map((side) => side.map(({ id }) => id))),
    }).find((item) => itemText(item).label.startsWith("Duck"))!;
  for (const row of [
    duck(["intro", "outro"], 1),
    duck(["line", "intro", "outro"], 2),
  ])
    if ("run" in row) row.run?.();
  expect(ducked).toEqual([
    [["intro", "outro"], []],
    [["intro", "outro"], ["line"]],
  ]);
});
