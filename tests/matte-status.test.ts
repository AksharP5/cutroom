import { expect, spyOn, test } from "bun:test";

test("matte status follows observation order across HTTP, events and project opens", async () => {
  class ProjectEvents {
    static current: ProjectEvents;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      ProjectEvents.current = this;
    }
    close() {}
  }
  const hear = (type: string, data = "{}") =>
    ProjectEvents.current.onmessage?.({
      data: `event: ${type}\ndata: ${data}\n\n`,
    });
  const globals = {
    WebSocket: ProjectEvents,
    localStorage: {
      getItem: (key: string) => (key === "cutroom.inspector" ? "false" : null),
    },
    sessionStorage: { getItem: () => null },
  };
  const originals = Object.entries(globals).map(([key, value]) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    return { key, original };
  });
  const pending: ((response: Response) => void)[] = [];
  const fetchStatus = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
      { preconnect: fetch.preconnect },
    ),
  );
  const snapshot = (observation: number) => ({
    observation,
    model: { status: "ready" },
    revisions: {},
    jobs: [],
    mattes: [],
  });
  const reply = (observation: number) =>
    pending.shift()!(Response.json(snapshot(observation)));
  const event = (observation: number) =>
    hear("matte", JSON.stringify(snapshot(observation)));
  const first = new AbortController();
  const reopened = new AbortController();

  try {
    const { retryMatte, stopMatte, useMattes, watchMattes } =
      await import("../src/client/edit/mattes");
    const observation = () => useMattes.getState().status?.observation;

    watchMattes("project", first.signal);
    const retry = retryMatte("project", { src: "video.mp4", from: 0, to: 1 });
    event(2);
    reply(1); // Late initial GET.
    await Bun.sleep(0);
    expect(observation()).toBe(2);
    reply(4); // A newer mutation still applies after an event arrived.
    await retry;
    expect(observation()).toBe(4);
    event(3); // An older event can't overwrite the mutation response either.
    expect(observation()).toBe(4);

    hear("ready");
    reply(5);
    await Bun.sleep(0);
    expect(observation()).toBe(5);

    const stop = stopMatte("project", "job");
    first.abort();
    watchMattes("project", reopened.signal);
    reply(6); // This response belongs to the previous open.
    await stop;
    expect(useMattes.getState().status).toBeNull();
    reply(1);
    await Bun.sleep(0);
    expect(observation()).toBe(1);
  } finally {
    first.abort();
    reopened.abort();
    fetchStatus.mockRestore();
    for (const { key, original } of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
