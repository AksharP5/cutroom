import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  connectLocalServer,
  NO_ENV_FILE,
  agentServerUrl,
} from "../../local/server";
import type { LocalServer } from "../../local/server";
import { externalHistoryCredential } from "../projects/historyActor";
import { appAt, installedApp } from "./installed";

/*
 * What an outside agent runs. It keeps the agent's connection and hands each message to a bridge of
 * the version that is serving, so an update replaces the bridge and not the connection.
 */
const baseUrl = agentServerUrl();
// One credential for the whole connection keeps the agent's undo history from bridge to bridge.
const agentToken =
  process.env.CUTROOM_AGENT_TOKEN ?? externalHistoryCredential();

const MessageSchema = z.object({
  jsonrpc: z.literal("2.0"),
  // Null answers a message whose own id could not be read.
  id: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((id) => id ?? undefined),
  method: z.string().optional(),
  params: z.unknown().optional(),
});
type Message = Pick<z.output<typeof MessageSchema>, "id" | "method">;
type Bridge = ReturnType<typeof startBridge>;

/** A call waiting for startup can be cancelled before the bridge sees it. */
const queued = new Map<string | number, Message>();
/** Requests the bridge has received but not yet answered. */
const unanswered = new Set<string | number>();
let drained = Promise.withResolvers<void>();
let initialize: { id: string | number; line: string } | undefined;
let initialized: string | undefined;
let server: LocalServer | undefined;
let bridge = startBridge(await installedApp());
let queue = Promise.resolve();

process.stdout.on("error", () => process.exit(1));
const connection = new AbortController();
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = parse(line) ?? {};
  if (method === "notifications/cancelled") {
    const { data } = z
      .object({ requestId: z.union([z.string(), z.number()]) })
      .safeParse(params);
    if (data) {
      if (queued.delete(data.requestId)) return;
      // A live call needs its cancellation now, even if the queue is waiting for a server.
      answered(data.requestId);
      bridge.write(line);
      return;
    }
  }
  const message = { id, method };
  if (method === "tools/call" && id !== undefined) queued.set(id, message);
  queue = queue.then(() => forward(line, message));
});
input.on("close", () => {
  connection.abort();
  bridge.close();
});

function startBridge({
  root,
  version,
  runtimeBin,
}: Awaited<ReturnType<typeof installedApp>>) {
  const child = spawn(
    runtimeBin ? join(runtimeBin, "bun") : process.execPath,
    [NO_ENV_FILE, join(root, "src/server/mcp/bridge.ts")],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        CUTROOM_URL: baseUrl,
        CUTROOM_AGENT_TOKEN: agentToken,
      },
    },
  );
  let current = true;
  let opened: (() => void) | undefined;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = parse(line);
    if (!message) {
      console.error(line);
      return;
    }
    const { id, method } = message;
    if (opened && id === initialize?.id) {
      opened();
      return;
    }
    if (id !== undefined && method === undefined) answered(id);
    process.stdout.write(`${line}\n`);
  });
  child.on("error", (error) => {
    console.error("Cutroom's MCP bridge could not start:", error);
    process.exit(1);
  });
  child.on("close", (code) => {
    if (current) process.exit(code ?? 1);
  });
  child.stdin.on("error", () => {});
  const write = (line: string) => child.stdin.write(`${line}\n`);
  return {
    version,
    write,
    /** Repeats the agent's opening messages, whose answer it already has. */
    async open() {
      if (!initialize) return;
      const answer = Promise.withResolvers<void>();
      opened = answer.resolve;
      write(initialize.line);
      await answer.promise;
      opened = undefined;
      if (initialized) write(initialized);
    },
    replace() {
      current = false;
      child.stdin.end();
    },
    close() {
      child.stdin.end();
    },
  };
}

function answered(id: string | number) {
  if (!unanswered.delete(id) || unanswered.size) return;
  drained.resolve();
  drained = Promise.withResolvers();
}

function parse(line: string) {
  try {
    return MessageSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

async function forward(line: string, message: Message) {
  if (connection.signal.aborted) return;
  const { id, method } = message;
  if (method === "initialize" && id !== undefined) initialize = { id, line };
  if (method === "notifications/initialized") initialized = line;
  if (method === "tools/call") {
    if (id !== undefined && queued.get(id) !== message) return;
    const text = await serve().catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    if (id !== undefined) {
      if (queued.get(id) !== message) return;
      queued.delete(id);
    }
    if (text !== undefined) {
      if (connection.signal.aborted) return;
      send({
        id,
        result: { content: [{ type: "text", text }], isError: true },
      });
      return;
    }
  }
  if (connection.signal.aborted) return;
  if (id !== undefined && method !== undefined) unanswered.add(id);
  bridge.write(line);
}

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

/** Joins or starts the server when the agent first uses a tool, and again after that server has gone. */
async function serve() {
  if (server) return;
  const app = await installedApp();
  const joined = await connectLocalServer({
    ...app,
    baseUrl,
    expectedVersion: app.version,
    joinNewer: true,
    signal: connection.signal,
  });
  const serving =
    joined.root && joined.version !== app.version
      ? await appAt(joined.root)
      : app;
  if (joined.closed) {
    server = joined;
    void joined.closed.then(() => {
      server = undefined;
      // Calls that have not been answered are waiting for the next server.
      if (unanswered.size)
        queue = queue.then(serve).catch((error: unknown) => {
          console.error("Cutroom could not start again:", error);
        });
    });
  }
  if (bridge.version === serving.version) return;
  while (unanswered.size) await drained.promise;
  if (connection.signal.aborted) return;
  const outdated: Bridge = bridge;
  bridge = startBridge(serving);
  outdated.replace();
  await bridge.open();
  send({ method: "notifications/tools/list_changed" });
}
