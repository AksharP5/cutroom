import { z } from "zod";
import { describeWork } from "../shared/activeWork";
import type { ActiveWork } from "../shared/activeWork";
import { ROOT_HEADER } from "../local/server";
import type { LocalClient, StopRefusal } from "../local/server";

type StopSource = LocalClient | "idle";

/** Marks an answer from a server that is starting or closing, so nothing the request asked for ran. */
export const UNAVAILABLE_HEADER = "x-cutroom-unavailable";
export const unavailable = (error: string) =>
  Response.json(
    { app: "cutroom", ok: false, error },
    { status: 503, headers: { [UNAVAILABLE_HEADER]: "1" } },
  );

const EnvironmentSchema = z.record(z.string(), z.string());
const FIRST_CLIENT_MS = 30_000;
const DRAIN_MS = 5_000;
const CHECK_MS = 500;

/**
 * Decides when the server stops: when a client on the local socket asks and nothing is running, or
 * by itself after a quiet period. The public port offers neither.
 */
export function createLifetime(options: {
  work: () => Promise<Omit<ActiveWork, "changing">>;
  /** Open pages and MCP sessions on the public port. */
  connected: () => boolean;
  /** Undefined keeps the server up until someone stops it. */
  quietMs: () => number | undefined;
  /** This version's folder, while it is the one to use. */
  root?: () => string | undefined;
  /** Called with the environment of a window that connects. */
  adopt?: (environment: Record<string, string>) => void;
  close: () => void;
}) {
  const clients = new Map<object, { window: boolean; end: () => void }>();
  let changing = 0;
  let closing = false;
  let served = false;
  let quietSince = Date.now();
  let deciding: Promise<StopRefusal | undefined> | undefined;

  const refused = () =>
    unavailable("Cutroom is closing. Reopen the app to continue.");

  function close() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    for (const { end } of clients.values()) end();
    options.close();
  }

  const connected = () => clients.size > 0 || options.connected();
  const isChanging = () => changing > 0;

  async function decide(source: StopSource): Promise<StopRefusal | undefined> {
    const work = { ...(await options.work()), changing: isChanging() };
    // A new client can arrive while we check for unfinished work.
    if (source === "idle" && connected()) {
      quietSince = Date.now();
      return;
    }
    const windowOpen =
      source !== "window" && [...clients.values()].some(({ window }) => window);
    if (describeWork(work) || windowOpen) return { work, windowOpen };
    close();
  }

  /** Answers why the server stays up, or undefined once it is stopping. */
  async function stop(source: StopSource) {
    const deadline = Date.now() + DRAIN_MS;
    while (changing && Date.now() < deadline) await Bun.sleep(20);
    // Requests wait for the answer, so nothing can start between the check and the stop.
    while (deciding) await deciding;
    deciding = decide(source).finally(() => (deciding = undefined));
    return deciding;
  }

  let checking = false;
  async function check() {
    const quiet = options.quietMs();
    if (quiet === undefined || checking || closing) return;
    if (connected()) {
      quietSince = Date.now();
      return;
    }
    if (Date.now() - quietSince < (served ? quiet : FIRST_CLIENT_MS + quiet))
      return;
    checking = true;
    try {
      if (await stop("idle")) quietSince = Date.now();
    } finally {
      checking = false;
    }
  }
  const tick = () =>
    void check().catch((error: unknown) =>
      console.error("Cutroom could not check whether it is idle:", error),
    );
  const timer = setInterval(tick, CHECK_MS);

  function connect(window: boolean) {
    const client = {};
    const root = options.root?.();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          served = true;
          clients.set(client, { window, end: () => controller.close() });
          controller.enqueue(new Uint8Array([10]));
        },
        cancel() {
          clients.delete(client);
          quietSince = Date.now();
          tick();
        },
      }),
      { headers: root ? { [ROOT_HEADER]: encodeURIComponent(root) } : {} },
    );
  }

  return {
    close,
    isChanging,
    /** Every request to the public port passes here. */
    async admit(
      request: Request,
      handle: (request: Request) => Response | Promise<Response>,
    ) {
      while (deciding) await deciding;
      if (closing) return refused();
      // Asking whether the server is there is not a use of it.
      if (new URL(request.url).pathname !== "/health") quietSince = Date.now();
      if (["GET", "HEAD", "OPTIONS"].includes(request.method))
        return handle(request);
      changing++;
      try {
        return await handle(request);
      } finally {
        changing--;
      }
    },
    /** Requests for the server itself, answered only on the owner-only local socket. */
    async control(request: Request) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.method !== "POST") return undefined;
      const window = searchParams.has("window");
      if (pathname === "/connect") {
        const environment = window && (await request.text());
        if (closing) return refused();
        if (environment)
          options.adopt?.(EnvironmentSchema.parse(JSON.parse(environment)));
        return connect(window);
      }
      if (pathname !== "/stop") return undefined;
      const refusal = closing
        ? undefined
        : await stop(window ? "window" : "agent");
      return refusal
        ? Response.json(refusal, { status: 409 })
        : new Response(null, { status: 202 });
    },
  };
}
