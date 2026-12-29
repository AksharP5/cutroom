import { afterAll, expect, test } from "bun:test";
import { PREVIEW_FRAME_TIMEOUT } from "../src/shared/preview";

type Listener = (event: { source: unknown; data: unknown }) => void;
const listeners = new Set<Listener>();
const g = globalThis as Record<string, unknown>;
// The preview bridge runs in a browser. Stand in for the few globals it reads, and put them
// back afterwards so no other test file sees them.
const patched = [
  "window",
  "localStorage",
  "sessionStorage",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];
const originals = new Map(
  patched.map((name) => [name, Object.getOwnPropertyDescriptor(g, name)]),
);
afterAll(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(g, name, descriptor);
    else delete g[name];
  }
});
g.window = Object.assign(Object.create(globalThis), {
  addEventListener: (_: string, l: Listener) => listeners.add(l),
  removeEventListener: (_: string, l: Listener) => listeners.delete(l),
  setTimeout,
  clearTimeout,
});
const store = new Map<string, string>();
g.localStorage ??= {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
  removeItem: (k: string) => store.delete(k),
};
g.sessionStorage ??= {
  getItem: () => null,
  setItem() {},
  removeItem() {},
};
g.matchMedia ??= () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
g.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
g.cancelAnimationFrame ??= (h: number) => clearTimeout(h);

const { connectPreview } = await import("../src/client/edit/preview");
const { useWorkspace } = await import("../src/client/workspace");
const { usePipeline } = await import("../src/client/pipeline/setting");

const sent: { id: string; action: string }[] = [];
const contentWindow = {
  postMessage: (m: { id: string; action: string }) => sent.push(m),
};
const attrs = new Set<string>();
const frame = {
  contentWindow,
  dataset: {} as Record<string, string>,
  src: "http://x/?a=1",
  setAttribute: (n: string) => attrs.add(n),
  removeAttribute: (n: string) => attrs.delete(n),
  toggleAttribute: (n: string, enabled: boolean) => {
    if (enabled) attrs.add(n);
    else attrs.delete(n);
  },
  hasAttribute: (n: string) => attrs.has(n),
} as unknown as HTMLIFrameElement;
const state = {
  ready: true,
  root: true,
  error: null,
  width: 320,
  height: 240,
  fps: "30",
  time: 0,
  playing: false,
  mixSignature: "s",
};
const deliver = (data: object) => {
  for (const l of listeners)
    l({
      source: contentWindow,
      data: { source: "cutroom-preview", state, ...data },
    });
};
const viewerError = () => useWorkspace.getState().editorErrors.viewer ?? null;
const answer = async (action: string, reply: object = {}) => {
  for (let i = 0; i < 50 && !sent.some((m) => m.action === action); i++)
    await new Promise((r) => setTimeout(r, 1));
  const m = sent.splice(
    sent.findIndex((x) => x.action === action),
    1,
  )[0]!;
  return m.id;
};

test("late replies to abandoned requests stay quiet; current and unsolicited errors still surface", async () => {
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: {} as never,
  });
  deliver({}); // establishes mixSignature
  const activating = preview.activate();
  deliver({ id: await answer("paint") });
  await activating;
  const snapshot = {
    signature: "s",
    compositions: ["index.html"],
    gains: {},
  } as never;

  // 1. Abandoned request: its late error reply says nothing.
  const abort = new AbortController();
  const abandoned = preview.mix(snapshot, abort.signal);
  const abandonedId = await answer("track-gains");
  abort.abort();
  await expect(abandoned).rejects.toBeDefined();
  deliver({
    id: abandonedId,
    error: "The preview timing update was superseded.",
  });
  expect(viewerError()).toBeNull();

  // 2. The current request's error rejects that request (its caller decides what to show).
  const current = preview.mix(snapshot);
  deliver({ id: await answer("track-gains"), error: "real failure" });
  await expect(current).rejects.toThrow("real failure");

  // 3. An error reply for an id never abandoned (e.g. an unknown request) is still reported.
  deliver({ id: "never-sent", error: "unexpected" });
  expect(viewerError()).toBe("unexpected");

  // 4. The abandoned id is forgotten after its reply: a second reply with that id reports again.
  useWorkspace.setState((s) => ({
    editorErrors: { ...s.editorErrors, viewer: null },
  }));
  deliver({ id: abandonedId, error: "dup" });
  expect(viewerError()).toBe("dup");
  preview.dispose();
});

test("a late seek cannot rewind the clock or put a timeout back after recovery", async () => {
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: { projectId: "take", composition: "index.html" },
  });
  try {
    const activating = preview.activate();
    deliver({ id: await answer("paint") });
    await activating;
    preview.present();
    preview.player.seek(1);
    const stale = await answer("seek");
    preview.player.seek(2);
    deliver({ id: await answer("seek"), error: PREVIEW_FRAME_TIMEOUT });
    expect(useWorkspace.getState().editorErrors.previewFrame).toBe(
      PREVIEW_FRAME_TIMEOUT,
    );
    preview.player.seek(3);
    deliver({ id: await answer("seek"), state: { ...state, time: 3 } });
    expect(useWorkspace.getState().editorErrors.previewFrame).toBeNull();
    deliver({
      id: stale,
      error: PREVIEW_FRAME_TIMEOUT,
      state: { ...state, time: 1 },
    });
    expect(preview.player.time()).toBe(3);
    expect(viewerError()).not.toBe(PREVIEW_FRAME_TIMEOUT);
  } finally {
    preview.dispose();
  }
});

test("frame steps skip superseded pictures and Play starts on the final step", async () => {
  const { createTransport } = await import("../src/client/edit/transport");
  const transport = createTransport();
  const count = sent.length;
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: { projectId: "steps", composition: "index.html" },
  });
  try {
    const activating = preview.activate();
    deliver({ id: await answer("paint") });
    await activating;
    preview.present();
    transport.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 300,
      range: { in: null, out: null },
    });
    transport.attach(preview.player, 0);
    const start = sent.length;
    const actions = () =>
      sent
        .slice(start)
        .filter(({ action }) => ["pause", "seek", "play"].includes(action));
    transport.step(1);
    const first = await answer("seek");
    transport.step(1);
    transport.step(3);
    await Promise.resolve();
    expect(transport.use.getState().frame).toBe(5);
    expect(actions()).toEqual([]);
    deliver({ id: first, error: PREVIEW_FRAME_TIMEOUT });
    expect(preview.player.time()).toBe(5 / 30);
    expect(useWorkspace.getState().editorErrors.previewFrame).toBeNull();
    await Bun.sleep(0);
    expect(actions()).toMatchObject([
      { action: "seek", time: 5 / 30, scrub: false },
    ]);
    const latest = await answer("seek");
    transport.step(-1);
    transport.dispatch({ type: "toggle" });
    deliver({ id: latest, state: { ...state, time: 5 / 30 } });
    await Bun.sleep(0);
    expect(actions().slice(-2)).toMatchObject([
      { action: "seek", time: 4 / 30 },
      { action: "play" },
    ]);
    expect(preview.player.time()).toBe(4 / 30);
  } finally {
    transport.attach(null);
    preview.dispose();
    sent.length = count;
  }
});

test("an abandoned mix confirmation cannot replace the current playing level", async () => {
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: { projectId: "take", composition: "index.html" },
  });
  try {
    deliver({});
    const abort = new AbortController();
    const sent = preview.mix(
      { signature: "s", compositions: ["index.html"], gains: [] },
      abort.signal,
    );
    const id = await answer("track-gains");
    abort.abort();
    await expect(sent).rejects.toBeDefined();
    deliver({ state: { ...state, mixSignature: "current" } });
    deliver({ id, mixApplied: true, state: { ...state, mixSignature: "old" } });
    expect(preview.state.mixSignature).toBe("current");
  } finally {
    preview.dispose();
  }
});

test("parking videos in a playing preview keeps its clock", async () => {
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: {} as never,
  });
  usePipeline.setState({ active: true });
  try {
    deliver({});
    const activating = preview.activate();
    deliver({ id: await answer("paint") });
    await activating;
    preview.player.play();
    deliver({
      id: await answer("play"),
      state: { ...state, playing: true, time: 10 },
    });
    // A replacement repaints after parking; its document keeps playing meanwhile.
    preview.pipeline(true, ["v0"], []);
    deliver({
      type: "clock",
      time: 12,
      at: performance.timeOrigin + performance.now(),
    });
    expect(preview.player.time(performance.now())).toBeGreaterThanOrEqual(12);
  } finally {
    usePipeline.setState({ active: false });
    preview.dispose();
  }
});

test("Play uses an already drawn frame but seeks when the playhead gets ahead of it", async () => {
  const { createTransport } = await import("../src/client/edit/transport");
  const transport = createTransport();
  const count = sent.length;
  const preview = connectPreview(frame, {
    onUnload() {},
    onRampFailure() {},
    mixScope: { projectId: "resume", composition: "index.html" },
  });
  try {
    const activating = preview.activate();
    deliver({ id: await answer("paint") });
    await activating;
    transport.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 90,
      range: { in: null, out: null },
    });
    transport.attach(preview.player, 0);
    const start = () => {
      const before = sent.length;
      transport.dispatch({ type: "toggle" });
      return sent.slice(before);
    };
    transport.seek(30);
    deliver({ id: await answer("seek"), state: { ...state, time: 1 } });
    expect(start()).toMatchObject([{ action: "play" }]);

    // The second seek has not painted yet. Play still has to land there.
    transport.seek(60);
    expect(start().slice(-2)).toMatchObject([
      { action: "seek", time: 2 },
      { action: "play" },
    ]);

    transport.seek(89);
    const last = sent.findLast(({ action }) => action === "seek")!;
    deliver({ id: last.id, state: { ...state, time: 89 / 30 } });
    expect(start().slice(-2)).toMatchObject([
      { action: "seek", time: 0 },
      { action: "play" },
    ]);
  } finally {
    transport.attach(null);
    preview.dispose();
    sent.length = count;
  }
});
