import { importSocketPath } from "../local/mediaImport";
import { holdServer, localServerUrl } from "../local/server";

/** The commands beside the window: the installed launcher passes them here without starting Electron. */
const [command] = process.argv.slice(2);
if (command === "mcp") await import("./mcp/stdio");
else if (command === "server") {
  const baseUrl = localServerUrl(process.env.CUTROOM_PORT);
  const running = await holdServer(importSocketPath(baseUrl), "agent");
  if (running && running !== "closing") {
    console.log(
      `Cutroom is already running at ${baseUrl}. It stays up until you press Ctrl+C.`,
    );
    await running.closed;
    console.log("Cutroom stopped.");
  } else await import("./index");
} else {
  console.error("Use cutroom mcp or cutroom server.");
  process.exitCode = 2;
}
