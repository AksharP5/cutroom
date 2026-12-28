import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { managedInstall, TRIAL_MARKER } from "../../scripts/install";
import {
  hasCode,
  importSocketPath,
  openImportSocket,
} from "../local/mediaImport";
import { localServerUrl, PORT_TAKEN } from "../local/server";
import { version } from "../shared/version";
import { createApp } from "./app";
import { HistoryBusyError, takeHistoryOwnership } from "./history/ownerLock";
import { adoptEnvironment } from "./agents/environment";
import { eventSockets, isEventSocket, openEventSocket } from "./eventSockets";
import { createLifetime, unavailable } from "./lifetime";

// Register before startup so quitting the desktop during initialization is remembered.
const desktopClosed = process.connected
  ? new Promise<void>((resolve) => process.once("disconnect", resolve))
  : undefined;
const baseUrl = localServerUrl(process.env.CUTROOM_PORT || undefined);
const port = Number(new URL(baseUrl).port);
const dataDir = resolve(
  process.env.CUTROOM_DATA_DIR || join(homedir(), ".local", "share", "cutroom"),
);
const quietMs = process.env.CUTROOM_QUIET_MS
  ? Number(process.env.CUTROOM_QUIET_MS)
  : undefined;
const root = resolve(import.meta.dir, "../..");
const install = managedInstall(root);
const startedOnTrial = onTrial();

let runtime: Awaited<ReturnType<typeof createApp>> | undefined;
let ready = false;
let release: (() => void) | undefined;
let stopImports: (() => Promise<void>) | undefined;

const lifetime = createLifetime({
  work: async () => {
    if (!runtime) throw new Error("Cutroom is still starting.");
    return runtime.activeWork();
  },
  connected: () =>
    !rolledBack() &&
    (server.pendingRequests > 0 ||
      server.pendingWebSockets > 0 ||
      !!runtime?.mcpSessions()),
  quietMs: () =>
    quietMs !== undefined && (onTrial() || !isInstalled()) ? 0 : quietMs,
  root: () => (isInstalled() ? root : undefined),
  adopt: adoptEnvironment,
  close: () => {
    void stop().catch((error: unknown) => {
      console.error("Cutroom could not close cleanly:", error);
      process.exitCode = 1;
    });
  },
});

/** Whether `current` still names this version. An update or a rollback moves it on. */
function isInstalled() {
  if (!install) return true;
  return (
    existsSync(install.current) && readlinkSync(install.current) === version
  );
}

/** Whether this version was switched on and its window has not opened yet. */
function onTrial() {
  if (!install) return false;
  const marker = join(install.installRoot, TRIAL_MARKER);
  return existsSync(marker) && readFileSync(marker, "utf8").trim() === version;
}

/** The version going back in needs the port at once, whatever the failed window left connected. */
function rolledBack() {
  return startedOnTrial && !isInstalled();
}

// The port comes first: opening projects clears unfinished exports, which another server may be writing.
const server = listen();
try {
  release = await takeHistoryOwnership(join(dataDir, "server"), 0, baseUrl);
  runtime = await createApp({
    dataDir,
    port,
    allowDevOrigin: process.env.CUTROOM_DEV === "1",
    isChanging: lifetime.isChanging,
  });
  stopImports = await listenLocally(importSocketPath(baseUrl, dataDir)).catch(
    (error: unknown) => {
      if (quietMs !== undefined) throw error;
      console.warn("Local media import is unavailable:", error);
      return undefined;
    },
  );
  ready = true;
} catch (error) {
  console.error(
    error instanceof HistoryBusyError
      ? `Cutroom is already open${error.url ? ` at ${error.url}` : ""} with the same projects. Close it, or set CUTROOM_DATA_DIR to use another folder.`
      : error,
  );
  release?.();
  process.exit(1);
}
console.log(`Cutroom is ready at ${server.url}`);

function listen() {
  try {
    return Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 120,
      // The upload route accepts 500 MB of media per request; leave room for multipart framing.
      maxRequestBodySize: 512 * 1024 * 1024,
      fetch(request, server) {
        if (!runtime || !ready) return unavailable("Cutroom is starting.");
        const { fetch } = runtime.app;
        const answer = (request: Request) => lifetime.admit(request, fetch);
        return isEventSocket(request)
          ? openEventSocket(request, server, answer)
          : answer(request);
      },
      websocket: eventSockets,
    });
  } catch (error) {
    if (!hasCode(error, "EADDRINUSE")) throw error;
    console.error(
      `Port ${port} is already in use, by Cutroom or another application.`,
    );
    process.exit(PORT_TAKEN);
  }
}

async function listenLocally(socket: string) {
  // Clients hold a silent connection while they need the server. Bun honours this on a Unix
  // socket, though its types only offer it on a port.
  const neverIdle: object = { idleTimeout: 0 };
  const { address, handle } = await openImportSocket(socket, true);
  try {
    // Owning the TCP port also means no other Cutroom server owns this port's socket.
    const stale = lstatSync(address, { throwIfNoEntry: false });
    if (stale) {
      if (!stale.isSocket() || stale.uid !== process.getuid?.())
        throw new Error("Cutroom's media import socket path is occupied.");
      unlinkSync(address);
    }
    const imports = Bun.serve({
      unix: address,
      ...neverIdle,
      async fetch(request) {
        return (
          (await lifetime.control(request)) ??
          runtime?.mediaImport.fetch(request) ??
          new Response(null, { status: 404 })
        );
      },
    });
    return async () => {
      try {
        await imports.stop(true);
        unlinkSync(address);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) console.warn(error);
      } finally {
        await handle.close();
      }
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function stop() {
  try {
    await runtime?.dispose();
  } finally {
    try {
      await stopImports?.();
    } finally {
      release?.();
      await server.stop(true);
      if (process.connected) process.disconnect();
    }
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, lifetime.close);
if (desktopClosed) void desktopClosed.then(lifetime.close);
