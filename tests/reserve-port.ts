import { hasCode } from "../src/local/mediaImport";

/** Held until this process ends, so no other test process chooses the same port. */
const held: { unref(): void }[] = [];

/**
 * A port for a server the test starts later. Systems choose ports from 32768 up when a program
 * does not name one, so nothing takes a lower port by chance before that server starts.
 */
export async function reservePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    try {
      // UDP ports are separate from TCP ones, so this never stops the server from starting.
      const hold = await Bun.udpSocket({ hostname: "127.0.0.1", port });
      hold.unref();
      held.push(hold);
      const probe = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: () => new Response(),
      });
      await probe.stop(true);
      return port;
    } catch (error) {
      if (!hasCode(error, "EADDRINUSE")) throw error;
    }
  }
}
