import type { CDPSession, Page } from "@playwright/test";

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

/** Reports each event the server streams to the page, once `Network.enable` has been sent. */
export const onServerEvent = (
  network: CDPSession,
  heard: (type: string, data: string) => void,
) =>
  network.on("Network.webSocketFrameReceived", ({ response }) => {
    for (const block of response.payloadData.split("\n\n")) {
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data) heard(/^event: (.*)$/m.exec(block)?.[1] ?? "message", data);
    }
  });
