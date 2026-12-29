import { afterAll, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { applyAll } from "../src/shared/timeline/apply";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { emptySelection, gapSelection } from "../src/client/timeline/selection";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";
import { parseComposition } from "../src/server/timeline/composition";

const g = globalThis as Record<string, unknown>;
// The timeline store runs in a browser. Stand in for the globals it reads at load, and put them
// back afterwards so no other test file sees them.
const patched = ["localStorage", "sessionStorage", "matchMedia"];
const originals = new Map(
  patched.map((name) => [name, Object.getOwnPropertyDescriptor(g, name)]),
);
afterAll(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(g, name, descriptor);
    else delete g[name];
  }
});
const storage = { getItem: () => null, setItem() {}, removeItem() {} };
g.localStorage = storage;
g.sessionStorage = storage;
g.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});

const {
  humanReason,
  loadTimeline,
  openTimeline,
  readOutsideEdit,
  refreshTimeline,
  useTimeline,
} = await import("../src/client/edit/timeline");
const { selectKeyframes } = await import("../src/client/edit/keyframeKeys");

/** Opens a timeline whose reads stay in flight until the editor closes. */
function editor() {
  const closing = new AbortController();
  const urls: string[] = [];
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input));
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Closed", "AbortError")),
          ),
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const projectId = crypto.randomUUID();
  openTimeline(projectId, closing.signal);
  return {
    projectId,
    signal: closing.signal,
    reads: () => urls.filter((url) => /\/timeline$/.test(url)).length,
    close() {
      closing.abort();
      fetches.mockRestore();
    },
  };
}
const ticks = async (count: number) => {
  for (let i = 0; i < count; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

test.each([
  ["before any file event", false],
  ["while a file event's read waits", true],
])(
  "a read after this tab's own save starts at once %s",
  async (_, eventFirst) => {
    const tab = editor();
    try {
      if (eventFirst) {
        void refreshTimeline(tab.projectId, tab.signal, "index.html");
        await ticks(5);
        expect(tab.reads()).toBe(0);
      }
      void refreshTimeline(tab.projectId, tab.signal, "index.html", {
        saveLanded: true,
      });
      await ticks(5);
      expect(tab.reads()).toBe(1);
    } finally {
      tab.close();
    }
  },
);

test("file events alone still wait out the quiet period and share one read", async () => {
  const tab = editor();
  try {
    const first = refreshTimeline(tab.projectId, tab.signal, "index.html");
    const second = refreshTimeline(tab.projectId, tab.signal, "style.css");
    expect(second).toBe(first);
    await ticks(5);
    expect(tab.reads()).toBe(0);
    while (!tab.reads()) await ticks(1);
    await ticks(5);
    expect(tab.reads()).toBe(1);
  } finally {
    tab.close();
  }
});

test.each([
  ["after its file events", true],
  ["before its file events", false],
])(
  "an outside edit's preview shares one read with the file events of its save, %s",
  async (_, eventsFirst) => {
    const tab = editor();
    const events = () => {
      void refreshTimeline(tab.projectId, tab.signal, "index.html");
      void refreshTimeline(
        tab.projectId,
        tab.signal,
        ".cutroom/review-ledger.json",
      );
    };
    try {
      if (eventsFirst) events();
      void readOutsideEdit(tab.projectId);
      if (!eventsFirst) events();
      await ticks(5);
      expect(tab.reads()).toBe(0);
      while (!tab.reads()) await ticks(1);
      await Bun.sleep(150);
      expect(tab.reads()).toBe(1);
    } finally {
      tab.close();
    }
  },
);

test("an outside edit's preview still reads when no file event follows", async () => {
  const tab = editor();
  try {
    void readOutsideEdit(tab.projectId);
    while (!tab.reads()) await ticks(1);
    expect(tab.reads()).toBe(1);
  } finally {
    tab.close();
  }
});

test("a refresh cannot redirect Delete to a replacement key, parent clip or marked range", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const closing = new AbortController();
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (path: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(fixture.app.request(String(path), init)),
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const { id, path } = await fixture.store.create({ name: "Keys" });
    await Bun.write(
      join(path, "index.html"),
      `<main data-composition-id="main" data-duration="4" data-fps="30"><div id="logo" data-start="0" data-duration="2" data-track-index="0" data-cutroom-keyframes="scale 0 1 1, 0.333333 2 2, 0.666667 2 2"></div></main>`,
    );
    openTimeline(id, closing.signal);
    await loadTimeline(id, closing.signal);
    const refresh = async (command: CommandInput) => {
      const result = await fixture.request(`/projects/${id}/commands`, "POST", {
        expectedRevision: useTimeline.getState().view!.revision,
        commands: [command],
      });
      expect(result.status).toBe(200);
      await loadTimeline(id, closing.signal);
    };
    selectKeyframes("logo", ["scale:10"]);
    const picked = useTimeline.getState().selection;
    const remove = {
      type: "removeKeyframe",
      clipId: "logo",
      property: "scale",
    } as const;
    await refresh({ ...remove, frame: 0 });
    expect(useTimeline.getState().selection).toBe(picked);

    // A different point with the same value now sits at 10.
    await refresh({ type: "trim", clipId: "logo", edge: "start", to: 10 });
    expect(useTimeline.getState().selection).toEqual(emptySelection);
    selectKeyframes("logo", ["scale:10"]);
    await refresh({ ...remove, frame: 10 });
    expect(useTimeline.getState().selection).toEqual(emptySelection);

    const range = { in: 20, out: 40 };
    const guarded = { ...emptySelection, protectedRange: range };
    await refresh({ type: "setRange", ...range });
    const gap = gapSelection(useTimeline.getState().view!.timeline, 0, 5)!;
    useTimeline.setState({ selection: gap });
    await refresh({ type: "move", clipIds: ["logo"], by: 5 });
    expect(useTimeline.getState().selection).toEqual(guarded);

    // Locking the key's track must not redirect Delete to another track.
    selectKeyframes("logo", ["scale:0"]);
    await refresh({ type: "setTrack", index: 0, locked: true });
    expect(useTimeline.getState().selection).toEqual(guarded);

    await refresh({ type: "setTrack", index: 0, locked: false });
    useTimeline.setState({
      selection: { ids: new Set(["logo"]), anchor: "logo" },
    });
    await refresh({ type: "remove", clipIds: ["logo"], ripple: false });
    expect(useTimeline.getState().selection).toEqual(guarded);
  } finally {
    closing.abort();
    fetches.mockRestore();
    await fixture.close();
  }
});

test("a message reads the current playhead and selection only for its own loaded timeline", async () => {
  const { editorContext } = await import("../src/client/edit/agentContext");
  const { useTransport } = await import("../src/client/edit/transport");
  const { timeline } = parseComposition(
    `<main data-composition-id="main" data-duration="10" data-fps="30"><div id="title" data-start="1" data-duration="3" data-track-index="0">Title</div></main>`,
    emptyTimelineSettings(),
  );
  const before = useTimeline.getState();
  const playhead = useTransport.getState();
  try {
    useTimeline.setState({
      projectId: "cut",
      composition: "index.html",
      view: { composition: "index.html", revision: "a", timeline },
      selection: { ids: new Set(["title"]), anchor: "title" },
    });
    useTransport.setState({
      frame: 75,
      fps: timeline.fps,
      duration: timeline.duration,
      range: { in: 30, out: 120 },
    });
    expect(editorContext("cut")).toMatchObject({
      currentTime: 2.5,
      selectedElementIds: ["title"],
      range: { in: 1, out: 4 },
    });
    expect(editorContext("other")).toBeNull();
    useTimeline.setState({ view: null });
    expect(editorContext("cut")).toBeNull();
  } finally {
    useTimeline.setState(before, true);
    useTransport.setState(playhead, true);
  }
});

test("a message distinguishes a gap, a roll, a picture-only dissolve and a keyframe on the same timeline", async () => {
  const { editorContext } = await import("../src/client/edit/agentContext");
  const base = parseComposition(
    `<main data-composition-id="main" data-duration="6" data-fps="30">
      <img id="a" src="first.png" data-link="one" data-start="1" data-duration="2" data-track-index="0" data-cutroom-keyframes="scale 0 1 1, 0.5 2 2">
      <img id="b" src="last.png" data-link="two" data-start="3" data-duration="2" data-track-index="0">
      <audio id="m" src="voice.wav" data-link="one" data-start="1" data-duration="2" data-track-index="1"></audio>
      <audio id="n" src="voice.wav" data-link="two" data-start="3" data-duration="2" data-track-index="1"></audio>
    </main>`,
    emptyTimelineSettings(),
  );
  const timeline = applyAll(base.timeline, [
    {
      type: "setTransition",
      from: "a",
      to: "b",
      linked: false,
      transition: { kind: "dissolve", duration: 10, alignment: "center" },
    },
  ]);
  const before = useTimeline.getState();
  try {
    useTimeline.setState({
      projectId: "cut",
      composition: "alt.html",
      view: { composition: "alt.html", revision: "v", timeline },
      linkedSelection: true,
      selection: gapSelection(timeline, 0, 11)!,
    });
    const queued = editorContext("cut");
    const editPoint = { from: "a", to: "b", mode: "roll" } as const;
    useTimeline.setState({ selection: { ...emptySelection, editPoint } });
    expect(editorContext("cut")?.selectedTarget).toEqual({
      kind: "editPoint",
      ...editPoint,
      linked: true,
    });
    useTimeline.setState({ selection: { ...emptySelection, transition: "b" } });
    expect(editorContext("cut")?.selectedTarget).toEqual({
      kind: "transition",
      cuts: [{ from: "a", to: "b", linked: false }],
    });
    selectKeyframes("a", ["scale:15"]);
    expect(editorContext("cut")?.selectedTarget).toEqual({
      kind: "keyframes",
      clipId: "a",
      clipFrames: { scale: [15] },
    });
    expect(queued).toMatchObject({
      compositionPath: "alt.html",
      selectedTarget: { kind: "gap", track: 0, fromFrame: 0, toFrame: 30 },
    });
  } finally {
    useTimeline.setState(before, true);
  }
});

test("a refusal names tracks and frames as the timeline does, and leaves clip and file names alone", () => {
  const { timeline } = parseComposition(
    `<main data-composition-id="main" data-duration="10" data-fps="30"><video id="shot" src="shot.mp4" data-start="0" data-duration="5" data-track-index="0"></video><audio id="song" src="Track 1.mp3" data-start="0" data-duration="5" data-track-index="1"></audio></main>`,
    emptyTimelineSettings(),
  );
  expect(humanReason("Clip song ends at frame 90.", timeline)).toBe(
    "Clip Track 1.mp3 ends at 00:00:03:00.",
  );
  expect(
    humanReason('"frame 30.png" would overlap shot on track 0.', timeline),
  ).toBe("frame 30.png would overlap shot.mp4 on V1.");
  expect(humanReason("Track 1 is locked.", timeline)).toBe("A1 is locked.");
});

test("a source viewer snapshot keeps media time separate from timeline marks and appends at the end", async () => {
  const { editorContext } = await import("../src/client/edit/agentContext");
  const { sourcePlayer, useSource } = await import("../src/client/edit/source");
  const { useTransport } = await import("../src/client/edit/transport");
  const { timeline } = parseComposition(
    '<main data-composition-id="main" data-duration="3" data-fps="30"><div id="intro" data-start="0" data-duration="3">Intro</div></main>',
    emptyTimelineSettings(),
  );
  const before = useTimeline.getState();
  const playhead = useTransport.getState();
  const source = useSource.getState();
  const player = sourcePlayer.use.getState();
  try {
    const composition = "compositions/intro.html";
    useTimeline.setState({
      projectId: "cut",
      composition,
      view: { composition, revision: "v", timeline },
      selection: emptySelection,
    });
    useTransport.setState({
      fps: timeline.fps,
      frame: 89,
      duration: 90,
      range: { in: 6, out: 36 },
    });
    sourcePlayer.use.setState({ frame: 0, fps: timeline.fps });
    useSource.setState({
      shown: true,
      file: {
        kind: "video",
        path: "media/Camera B.mp4",
        start: 1,
        seconds: 6,
        hasAudio: true,
      },
    });
    sourcePlayer.use.setState({
      state: { kind: "scrubbing" },
      frame: 30,
      range: { in: 15, out: 45 },
    });
    const queued = editorContext("cut");
    useSource.setState({ shown: false });
    expect(editorContext("cut")?.sourceViewer).toBeUndefined();
    expect(queued).toMatchObject({
      currentTime: 89 / 30,
      range: { in: 0.2, out: 1.2 },
      sourceViewer: {
        currentTime: 2,
        isPlaying: false,
        range: { in: 1.5, out: 2.5 },
        path: "media/Camera B.mp4",
        src: "../media/Camera%20B.mp4",
        mediaStart: 1.5,
        placementFrame: 90,
        durationFrames: 30,
      },
    });
  } finally {
    useSource.setState(source, true);
    sourcePlayer.use.setState(player, true);
    useTimeline.setState(before, true);
    useTransport.setState(playhead, true);
  }
});
