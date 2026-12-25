import type { Server, ServerWebSocket } from "bun";
import { STREAM_GONE } from "../shared/eventStream";

type EventSocket = {
  /** Null once the stream the tab asked for no longer exists. */
  events: ReadableStreamDefaultReader<Uint8Array> | null;
  drained?: () => void;
};

export const isEventSocket = (request: Request) =>
  request.headers.get("upgrade")?.toLowerCase() === "websocket";

/**
 * Answers a tab that asks for an event stream over a WebSocket. A browser gives one address six
 * ordinary connections across all its tabs, and an open stream keeps one of them.
 */
export async function openEventSocket(
  request: Request,
  server: Server<EventSocket>,
  handle: (request: Request) => Response | Promise<Response>,
) {
  const response = await handle(request);
  const streams = response.headers
    .get("content-type")
    ?.startsWith("text/event-stream");
  if (!streams && response.status !== 404) return response;
  const events = (streams && response.body?.getReader()) || null;
  if (server.upgrade(request, { data: { events } })) return;
  await events?.cancel();
  return new Response("This address needs a WebSocket.", { status: 426 });
}

async function send(socket: ServerWebSocket<EventSocket>) {
  const { events } = socket.data;
  if (!events) return socket.close(STREAM_GONE);
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await events.read();
    if (done) return socket.close();
    const drained = new Promise<void>((resolve) => {
      socket.data.drained = resolve;
    });
    // A tab that reads slowly holds the stream back, as it does over HTTP.
    if (socket.send(decoder.decode(value, { stream: true })) === -1)
      await drained;
  }
}

export const eventSockets = {
  data: {} as EventSocket,
  // The streams carry their own heartbeat. A suspended tab is still open.
  idleTimeout: 0,
  sendPings: false,
  open(socket: ServerWebSocket<EventSocket>) {
    void send(socket).catch((error: unknown) => {
      console.error("An event stream stopped:", error);
      socket.close();
    });
  },
  message() {},
  drain(socket: ServerWebSocket<EventSocket>) {
    socket.data.drained?.();
  },
  close(socket: ServerWebSocket<EventSocket>) {
    socket.data.drained?.();
    void socket.data.events?.cancel().catch(() => {});
  },
};
