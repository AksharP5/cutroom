import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  statSync,
  truncateSync,
} from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { z } from "zod";
import { ActiveWorkSchema, describeWork } from "../shared/activeWork";
import { compareBaseVersion } from "../shared/version";
import {
  importSocketPath,
  openImportSocket,
  postImportSocket,
} from "./mediaImport";

/** Long enough to close and reopen the window, or for one agent to follow another, without a restart. */
const QUIET_MS = 10 * 60 * 1000;
const START_MS = 20_000;
const SETTLE_MS = 1_500;
const LOG_BYTES = 2 * 1024 * 1024;
/** Bun would load the .env of the folder it starts in, which may be an agent's project. */
export const NO_ENV_FILE = "--no-env-file";
/** Where the server's own version is, for a client of another version that uses its code. */
export const ROOT_HEADER = "x-cutroom-root";
/** The server's exit code when another process already has the port. */
export const PORT_TAKEN = 3;

export class PortConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortConflictError";
  }
}

export function localServerUrl(rawPort = "4317") {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("CUTROOM_PORT must be a valid TCP port.");
  return `http://127.0.0.1:${port}`;
}

export function localApiBase(raw = "http://127.0.0.1:4317"): string {
  const url = new URL(raw);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("Cutroom MCP connects only to its local HTTP server.");
  }
  return url.origin;
}

/** Where this user's server is, whether or not it runs. */
export const agentServerUrl = () =>
  process.env.CUTROOM_URL
    ? localApiBase(process.env.CUTROOM_URL)
    : localServerUrl(process.env.CUTROOM_PORT);

type HealthResult =
  | { status: "free" }
  | { status: "unresponsive" }
  | { status: "changing" }
  | { status: "ok"; version?: string };

/** Whether nothing was listening, so the request never arrived. */
export function isConnectionRefused(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  if ("code" in error) {
    const code = error.code;
    if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true;
  }
  if ("errors" in error && Array.isArray(error.errors)) {
    if (
      error.errors.length > 0 &&
      error.errors.every((item) => isConnectionRefused(item, depth + 1))
    )
      return true;
  }
  if ("cause" in error && isConnectionRefused(error.cause, depth + 1))
    return true;
  return false;
}

async function health(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<HealthResult> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/health`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(700)])
        : AbortSignal.timeout(700),
    });
  } catch (error: unknown) {
    signal?.throwIfAborted();
    return isConnectionRefused(error)
      ? { status: "free" }
      : { status: "unresponsive" };
  }
  const answer = z
    .object({
      app: z.literal("cutroom"),
      ok: z.boolean(),
      version: z.string().optional().catch(undefined),
    })
    .safeParse(await response.json().catch(() => undefined));
  if (!answer.success)
    throw new PortConflictError(
      "Another application is using Cutroom's port. Set CUTROOM_PORT to an available port.",
    );
  // Cutroom answers that it is not ready while it starts or closes.
  return response.ok && answer.data.ok
    ? { status: "ok", version: answer.data.version }
    : { status: "changing" };
}

const StopRefusalSchema = z.object({
  work: ActiveWorkSchema,
  windowOpen: z.boolean(),
});
export type StopRefusal = z.infer<typeof StopRefusalSchema>;

/** Such as "Cutroom 0.1.3 is still running an export." */
export const refusalMessage = (
  { work, windowOpen }: StopRefusal,
  version?: string,
) => {
  const name = version ? `Cutroom ${version}` : "Cutroom";
  const running = describeWork(work);
  if (running) return `${name} is still running ${running}.`;
  return windowOpen
    ? `The ${name} window is open. Close it first.`
    : `${name} is still working.`;
};

/**
 * Asks a server to stop. Only the owner-only local socket takes this, so no page, preview or MCP
 * tool can. Undefined means it has none, as before servers were shared.
 */
export async function requestStop(
  socket: string,
  client: LocalClient,
): Promise<"stopping" | StopRefusal | undefined> {
  const response = await postImportSocket(
    socket,
    client === "window" ? "/stop?window" : "/stop",
    "",
  ).catch(() => undefined);
  if (!response) return undefined;
  const body = await text(response);
  if (response.statusCode === 202) return "stopping";
  if (response.statusCode === 409)
    return StopRefusalSchema.parse(JSON.parse(body));
  return undefined;
}

export type LocalClient = "window" | "agent";

/**
 * Holds a request open while this process needs the server; the system closes it if we crash. A
 * window sends its environment along, so chats run in it even when an agent started the server.
 */
export async function holdServer(
  socket: string,
  client: LocalClient,
  environment?: NodeJS.ProcessEnv,
) {
  const response: IncomingMessage | undefined = await postImportSocket(
    socket,
    client === "window" ? "/connect?window" : "/connect",
    environment ? JSON.stringify(environment) : "",
  ).catch(() => undefined);
  if (response?.statusCode !== 200) {
    response?.resume();
    return response?.statusCode === 503 ? "closing" : undefined;
  }
  const closed = new Promise<void>((done) => response.once("close", done));
  response.on("error", () => {});
  response.resume();
  const root = response.headers[ROOT_HEADER];
  return {
    closed,
    release: () => response.destroy(),
    root: typeof root === "string" ? decodeURIComponent(root) : undefined,
  };
}

export interface LocalServer {
  baseUrl: string;
  version?: string;
  /** The folder of the server's version, unless that version has been replaced. */
  root?: string;
  /** Whether the server ends with this process, where servers cannot be shared. */
  owned: boolean;
  /** Settles when the server goes away. Undefined where it cannot say. */
  closed?: Promise<void>;
  /** Lets go of the server. A shared one stays for whoever still needs it. */
  stop: () => Promise<void>;
}

interface ServerOptions {
  root: string;
  runtimeBin?: string;
  baseUrl: string;
  env?: NodeJS.ProcessEnv;
}

/** Settings that choose an agent provider's account, endpoint or sandbox. */
const providerSetting = /^(ANTHROPIC|CLAUDE|CODEX|OPENAI)/;

/**
 * What the server runs with. An agent's own provider settings stay out of it, since they would reach
 * every chat; a window's are its owner's, apart from the marks of an agent that opened it.
 */
function serverEnvironment(
  { runtimeBin, baseUrl, env = process.env }: ServerOptions,
  client: LocalClient,
): NodeJS.ProcessEnv {
  const inherited =
    client === "window"
      ? env
      : Object.fromEntries(
          Object.entries(env).filter(([name]) => !providerSetting.test(name)),
        );
  return {
    ...inherited,
    CLAUDECODE: undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined,
    CLAUDE_CODE_SSE_PORT: undefined,
    CUTROOM_AGENT_TOKEN: undefined,
    CUTROOM_PORT: new URL(baseUrl).port,
    CUTROOM_URL: baseUrl,
    ...(runtimeBin && {
      PATH: `${runtimeBin}${delimiter}${env.PATH ?? ""}`,
    }),
    HYPERFRAMES_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
}

/** Starts a server of its own session, or a child where the private socket cannot exist. */
async function startServer(
  options: ServerOptions,
  dataDir: string,
  client: LocalClient,
) {
  const { root, runtimeBin, baseUrl, env = process.env } = options;
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  const shared = await openImportSocket(
    importSocketPath(baseUrl, dataDir),
    true,
  ).then(
    async ({ handle }) => {
      await handle.close();
      return true;
    },
    () => false,
  );
  const bundledBun =
    runtimeBin &&
    join(runtimeBin, process.platform === "win32" ? "bun.exe" : "bun");
  const bun =
    env.CUTROOM_BUN_PATH ||
    (bundledBun && existsSync(bundledBun) ? bundledBun : "bun");
  const log = join(dataDir, "logs", "server.log");
  if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > LOG_BYTES)
    truncateSync(log);
  const output = openSync(log, "a", 0o600);
  const from = fstatSync(output).size;
  const child = spawn(bun, [NO_ENV_FILE, join(root, "src/server/index.ts")], {
    cwd: root,
    detached: shared,
    stdio: shared
      ? ["ignore", output, output]
      : ["ignore", output, output, "ipc"],
    env: {
      ...serverEnvironment(options, client),
      ...(shared && {
        CUTROOM_QUIET_MS:
          // A checkout's next start should run its current code.
          env.CUTROOM_QUIET_MS ?? String(runtimeBin ? QUIET_MS : 0),
      }),
    },
  });
  closeSync(output);
  let startupError: Error | undefined;
  child.on("error", (error) => {
    startupError = error;
  });
  const exited = new Promise<void>((done) => child.once("close", () => done()));
  const stop = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      return;
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timeout);
  };
  return {
    owned: !shared,
    stop,
    /** Whether it is still starting; throws what stopped it. Losing the port to another start is fine. */
    async starting() {
      if (startupError)
        throw new Error(`Cutroom could not start Bun: ${startupError.message}`);
      if (child.exitCode === null && child.signalCode === null) return true;
      if (child.exitCode === PORT_TAKEN) return false;
      const file = await open(log, "r");
      try {
        const { size } = await file.stat();
        const start = Math.max(from, size - 8000);
        const { buffer, bytesRead } = await file.read({
          buffer: Buffer.alloc(Math.max(0, size - start)),
          position: start,
        });
        throw new Error(
          buffer.toString("utf8", 0, bytesRead).trim() ||
            "The local editor stopped before it was ready.",
        );
      } finally {
        await file.close();
      }
    },
    detach() {
      if (shared) child.unref();
    },
  };
}

/**
 * Joins the Cutroom server on this port, or starts one. Everyone who needs a server calls this, and
 * nobody owns the result. A server of another version is replaced once it is idle, unless
 * `joinNewer` accepts it.
 */
export async function connectLocalServer(
  options: ServerOptions & {
    client?: LocalClient;
    expectedVersion?: string;
    signal?: AbortSignal;
    /** The caller can work through the code in `root`, so only an older version is replaced. */
    joinNewer?: boolean;
    /** Called while another version is busy, and again when what it is doing changes. Without it, that is an error. */
    onBusy?: (message: string) => void;
  },
): Promise<LocalServer> {
  const { baseUrl, expectedVersion, signal, client = "agent" } = options;
  const env = options.env ?? process.env;
  const dataDir = resolve(
    env.CUTROOM_DATA_DIR || join(homedir(), ".local", "share", "cutroom"),
  );
  const socket = importSocketPath(baseUrl, dataDir);
  const { port } = new URL(baseUrl);
  let started: Awaited<ReturnType<typeof startServer>> | undefined;
  let deadline = Date.now() + START_MS;
  let blockedSince: number | undefined;
  let busy: string | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const live = await health(baseUrl, signal);
      const starting = await started?.starting();
      let blocked: string | undefined;
      if (live.status === "ok") {
        const { version } = live;
        const matches =
          !expectedVersion || !version || version === expectedVersion;
        const held =
          matches ||
          (options.joinNewer &&
            compareBaseVersion(version, expectedVersion) >= 0)
            ? await holdServer(
                socket,
                client,
                client === "window"
                  ? serverEnvironment(options, client)
                  : undefined,
              )
            : undefined;
        if (held !== "closing" && (matches || held?.root)) {
          signal?.throwIfAborted();
          started?.detach();
          return {
            baseUrl,
            version,
            root: held?.root,
            owned: Boolean(started?.owned),
            closed: held?.closed,
            stop: async () => {
              held?.release();
              if (started?.owned) await started.stop();
            },
          };
        }
        if (held !== "closing") held?.release();
        if (!matches) {
          const answer = await requestStop(socket, client);
          if (!answer)
            blocked = `Cutroom ${version} is already running on port ${port}. Quit it before opening Cutroom ${expectedVersion}.`;
          else if (answer !== "stopping") {
            const message = refusalMessage(answer, version);
            if (!options.onBusy)
              throw new PortConflictError(
                `${message} Cutroom ${expectedVersion} takes over after that.`,
              );
            if (message !== busy) options.onBusy(message);
            busy = message;
            await delay(1_000, signal);
          }
          deadline = Date.now() + START_MS;
        }
      }
      if (live.status === "free" && !starting)
        started = await startServer(options, dataDir, client);
      if (live.status === "unresponsive" && !starting)
        blocked = `Port ${port} is already in use and did not answer Cutroom's health check. Quit the other Cutroom or application on that port before opening Cutroom.`;
      // A server on its way out may still hold the port for a moment.
      if (!blocked) blockedSince = undefined;
      else if (Date.now() - (blockedSince ??= Date.now()) > SETTLE_MS)
        throw new PortConflictError(blocked);
      if (Date.now() > deadline)
        throw new Error("The local editor did not start within 20 seconds.");
      await delay(80, signal);
    }
  } catch (error) {
    // Once a shared server is ready, others may have joined it. It stops itself if nobody has.
    const ready =
      started &&
      !started.owned &&
      (await health(baseUrl).catch(() => undefined))?.status === "ok";
    if (ready) started?.detach();
    else await started?.stop();
    throw error;
  }
}

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      done();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
