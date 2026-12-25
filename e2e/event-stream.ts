import type { Page } from "@playwright/test";

/** Answers the page's event stream at `url` with these events, as the server writes them. */
export const routeEvents = (
  page: Page,
  url: string,
  events: string | ((address: string) => string),
) =>
  page.routeWebSocket(url, (socket) =>
    socket.send(typeof events === "string" ? events : events(socket.url())),
  );

export const snapshotEvent = (session: unknown, seq = 0) =>
  `data: ${JSON.stringify({ seq, event: { type: "snapshot", session } })}\n\n`;
