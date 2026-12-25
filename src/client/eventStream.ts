import { STREAM_GONE } from "../shared/eventStream";

const RECONNECT_MS = 3_000;

/**
 * Follows one of the server's event streams, and comes back when it drops, as EventSource does.
 * Over a WebSocket it stays out of the six connections a browser gives one address in all its tabs.
 */
export class EventStream {
  private readonly events = new EventTarget();
  private socket: WebSocket;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly path: string) {
    this.socket = this.connect();
  }

  private connect() {
    const socket = new WebSocket(this.path);
    let text = "";
    socket.onmessage = ({ data }: MessageEvent<string>) => {
      const blocks = (text + data).split("\n\n");
      text = blocks.pop() ?? "";
      for (const block of blocks) {
        const fields = new Map(
          block.split("\n").map((line) => {
            const colon = line.indexOf(": ");
            return [line.slice(0, colon), line.slice(colon + 2)];
          }),
        );
        this.events.dispatchEvent(
          new MessageEvent(fields.get("event") ?? "message", {
            data: fields.get("data") ?? "",
          }),
        );
      }
    };
    socket.onclose = ({ code }) => {
      if (code === STREAM_GONE) return;
      this.retry = setTimeout(() => {
        this.socket = this.connect();
      }, RECONNECT_MS);
    };
    return socket;
  }

  /** Returns how to stop listening. */
  listen(type: string, listener: (event: MessageEvent<string>) => void) {
    const heard = (event: Event) => {
      if (event instanceof MessageEvent) listener(event);
    };
    this.events.addEventListener(type, heard);
    return () => this.events.removeEventListener(type, heard);
  }

  close() {
    clearTimeout(this.retry);
    const { socket } = this;
    socket.onmessage = null;
    socket.onclose = null;
    // Browsers report an error for a socket closed before it opened.
    if (socket.readyState === WebSocket.CONNECTING)
      socket.onopen = () => socket.close();
    else socket.close();
  }
}
