import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { managedInstall } from "../../../scripts/install";
import {
  connectLocalServer,
  localServerUrl,
  NO_ENV_FILE,
} from "../../local/server";
import type { LocalServer } from "../../local/server";
import { externalHistoryCredential } from "../projects/historyActor";
import { localApiBase } from "./server";

/*
 * What an outside agent runs. It keeps the agent's connection and hands each message to a bridge of
 * the version that is serving, so an update replaces the bridge and not the connection.
 */
const ownRoot = resolve(import.meta.dir, "../../..");
// Read once: a later update removes the version this process came from.
const install = managedInstall(ownRoot);
const baseUrl = process.env.CUTROOM_URL
  ? localApiBase(process.env.CUTROOM_URL)
  : localServerUrl(process.env.CUTROOM_PORT);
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
const PackageSchema = z.object({ version: z.string() });
type Bridge = ReturnType<typeof startBridge>;

/** Requests a bridge has and has not answered. */
const unanswered = new Set<string | number>();
let drained = Promise.withResolvers<void>();
let initialize: { id: string | number; line: string } | undefined;
let initialized: string | undefined;
let server: LocalServer | undefined;
let bridge = startBridge(await installed());
let queue = Promise.resolve();

process.stdout.on("error", () => process.exit(1));
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  forgetCancelled(line);
  queue = queue.then(() => forward(line));
});
input.on("close", () => {
  void queue.then(() => bridge.close());
});

/** The installed version by its own folder, since `current` can move on while it runs. */
async function installed() {
  const root = await realpath(install?.root ?? ownRoot);
  const { version } = PackageSchema.parse(
    JSON.parse(await readFile(join(root, "package.json"), "utf8")),
  );
  return {
    root,
    version,
    runtimeBin: install && resolve(root, "../runtime/bin"),
  };
}

function startBridge({
  root,
  version,
  runtimeBin,
}: Awaited<ReturnType<typeof installed>>) {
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
      setTimeout(() => child.kill(), 5_000);
    },
  };
}

function answered(id: string | number) {
  if (!unanswered.delete(id) || unanswered.size) return;
  drained.resolve();
  drained = Promise.withResolvers();
}

/** A cancelled request gets no answer. */
function forgetCancelled(line: string) {
  const message = parse(line);
  if (message?.method !== "notifications/cancelled") return;
  const { data } = z
    .object({ requestId: z.union([z.string(), z.number()]) })
    .safeParse(message.params);
  if (data) answered(data.requestId);
}

function parse(line: string) {
  try {
    return MessageSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

async function forward(line: string) {
  const { id, method } = parse(line) ?? {};
  if (method === "initialize" && id !== undefined) initialize = { id, line };
  if (method === "notifications/initialized") initialized = line;
  if (method === "tools/call") {
    try {
      await serve();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      send({
        id,
        result: { content: [{ type: "text", text }], isError: true },
      });
      return;
    }
  }
  if (id !== undefined && method !== undefined) unanswered.add(id);
  bridge.write(line);
  forgetCancelled(line);
}

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

/** Joins or starts the server when the agent first uses a tool, and again after that server has gone. */
async function serve() {
  if (server) return;
  const install = await installed();
  const joined = await connectLocalServer({
    ...install,
    baseUrl,
    expectedVersion: install.version,
    env: install.runtimeBin
      ? process.env
      : { ...process.env, CUTROOM_BUN_PATH: process.execPath },
  });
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
  if (bridge.version === install.version) return;
  while (unanswered.size) await drained.promise;
  const outdated: Bridge = bridge;
  bridge = startBridge(install);
  outdated.replace();
  await bridge.open();
  send({ method: "notifications/tools/list_changed" });
}
