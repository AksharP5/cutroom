import { afterAll, expect, spyOn, test } from "bun:test";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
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

const { humanReason, openTimeline, readOutsideEdit, refreshTimeline } =
  await import("../src/client/edit/timeline");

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
