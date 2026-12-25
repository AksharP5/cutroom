import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolResultSchema,
  LoggingMessageNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { hasCode, importSocketPath } from "../local/mediaImport";
import {
  connectLocalServer,
  isConnectionRefused,
  refusalMessage,
  requestStop,
} from "../local/server";
import { ActiveWorkSchema, workNames } from "../shared/activeWork";
import { AgentNameSchema } from "../shared/review";
import { version } from "../shared/version";
import { UNAVAILABLE_HEADER } from "./lifetime";
import { createLocalMcpServer, installedApp, serverUrl } from "./mcp/local";
import { externalHistoryCredential } from "./projects/historyActor";

const PICTURES_KEPT_MS = 24 * 60 * 60 * 1000;
const STDIN_NOTICE_MS = 2_000;
const STOP_MS = 15_000;
const baseUrl = serverUrl();
const dataDir = resolve(
  process.env.CUTROOM_DATA_DIR || join(homedir(), ".local", "share", "cutroom"),
);

/** What the person or agent at the shell must change, as opposed to a tool that failed. */
export class UsageError extends Error {}

/** The same tools an MCP client gets, from the same registry. */
async function openTools(
  name = "Shell",
  agentToken = externalHistoryCredential(),
) {
  const server = createLocalMcpServer(baseUrl, agentToken);
  const client = new Client({ name, version });
  client.setNotificationHandler(
    LoggingMessageNotificationSchema,
    ({ params }) => console.error(JSON.stringify(params.data)),
  );
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  return { client, registry: server.toolRegistry };
}

/** The same for every call under one name, so a later call can undo an earlier one's edit. */
async function shellCredential(name: string) {
  const path = join(dataDir, "shell-agent");
  const secret = await readFile(path, "utf8").catch(async () => {
    const draft = `${path}.${randomUUID()}`;
    await mkdir(dataDir, { recursive: true });
    await writeFile(draft, randomBytes(32).toString("hex"), { mode: 0o600 });
    try {
      await link(draft, path);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    } finally {
      await rm(draft);
    }
    return readFile(path, "utf8");
  });
  const digest = createHmac("sha256", secret).update(name).digest("hex");
  return `external:${digest.replace(
    /^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/,
    "$1-$2-4$3-8$4-$5",
  )}`;
}

/** A tool that takes a batch of commands, such as timeline_edit, each its own shape of input. */
const BatchInputSchema = z.looseObject({
  properties: z.looseObject({
    commands: z.looseObject({
      items: z.object({
        oneOf: z.array(
          z.looseObject({
            description: z.string().optional(),
            properties: z.looseObject({
              type: z.object({ const: z.string() }),
            }),
            required: z.array(z.string()),
          }),
        ),
      }),
    }),
  }),
});

export async function listTools(name?: string, command?: string) {
  const { client } = await openTools();
  const { tools } = await client.listTools();
  if (name === undefined) return summaries(tools);
  const tool = tools.find((tool) => tool.name === name);
  if (!tool) throw unknownTool(name);
  const about = (title: string, description = "", schema: string) =>
    `${title}\n\n${description}\n\nInput schema:\n${schema}`;
  const batch = BatchInputSchema.safeParse(tool.inputSchema).data;
  if (!batch) {
    if (command !== undefined)
      throw new UsageError(`${name} has no commands to show one of.`);
    return about(
      name,
      tool.description,
      JSON.stringify(tool.inputSchema, null, 2),
    );
  }
  const { commands } = batch.properties;
  if (command === undefined) {
    // Every command's input together is more than an agent's shell shows, so name them instead.
    const schema = {
      ...batch,
      properties: {
        ...batch.properties,
        commands: { ...commands, items: { type: "object" } },
      },
    };
    const names = commands.items.oneOf.map(({ description, properties }) => ({
      name: properties.type.const,
      description,
    }));
    return `${about(name, tool.description, JSON.stringify(schema, null, 2))}\n\nCommands, each named by its type. Run cutroom tools ${name} <command> for the input one takes.\n${summaries(names)}`;
  }
  const chosen = commands.items.oneOf.find(
    ({ properties }) => properties.type.const === command,
  );
  if (!chosen)
    throw new UsageError(
      `${name} has no command called ${command}. Run cutroom tools ${name} to see them all.`,
    );
  const { description, properties, ...rest } = chosen;
  const fields = Object.entries(properties).map(
    ([field, schema]) =>
      `    ${JSON.stringify(field)}: ${JSON.stringify(schema)}`,
  );
  return about(
    `${name} ${command}`,
    description,
    `{\n  "properties": {\n${fields.join(",\n")}\n  },\n${JSON.stringify(rest, null, 2).slice(2)}`,
  );
}

function summaries(items: readonly { name: string; description?: string }[]) {
  const width = Math.max(...items.map(({ name }) => name.length));
  return items
    .map(({ name, description = "" }) =>
      `${name.padEnd(width)}  ${firstSentence(description)}`.trimEnd(),
    )
    .join("\n");
}

const firstSentence = (description: string) =>
  /^.*?[.](?=\s|$)/s.exec(description)?.[0] ?? description;

const unknownTool = (name: string) =>
  new UsageError(
    `There is no tool called ${name}. Run cutroom tools to see them all.`,
  );

/** Runs one tool and answers with the JSON to print. */
export async function callTool(name: string | undefined, input?: string) {
  if (!name)
    throw new UsageError("Name a tool, such as cutroom call projects_list.");
  const args = await readInput(input);
  const agent = AgentNameSchema.parse(
    process.env.CUTROOM_AGENT_NAME || "Shell",
  );
  const { client, registry } = await openTools(
    agent,
    process.env.CUTROOM_AGENT_TOKEN ?? (await shellCredential(agent)),
  );
  if (!registry.has(name)) throw unknownTool(name);
  const app = await installedApp();
  const server = await connectLocalServer({
    ...app,
    baseUrl,
    expectedVersion: app.version,
  });
  try {
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, undefined, {
        timeout: 2 ** 31 - 1,
      }),
    );
    if (result.isError)
      throw new Error(
        result.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n"),
      );
    return JSON.stringify(
      result.structuredContent ?? { content: await savePictures(result) },
    );
  } finally {
    await server.stop();
  }
}

async function readInput(input?: string) {
  const json = (
    input === "-" || (input === undefined && !process.stdin.isTTY)
      ? await readStdin()
      : (input ?? "")
  ).trim();
  if (!json) return {};
  try {
    return z.record(z.string(), z.unknown()).parse(JSON.parse(json));
  } catch (error) {
    const reason = error instanceof SyntaxError ? ` (${error.message})` : "";
    throw new UsageError(`The tool's input must be a JSON object${reason}.`);
  }
}

/** Some agents leave a pipe open that never says anything, so waiting on one says why. */
async function readStdin() {
  const waiting = setTimeout(
    () =>
      console.error(
        "Waiting for the tool's input on stdin. Pass '{}' to call it without any.",
      ),
    STDIN_NOTICE_MS,
  );
  try {
    return await text(process.stdin);
  } finally {
    clearTimeout(waiting);
  }
}

/** Replaces each picture with the path of a copy, which a later call removes after a day. */
async function savePictures({ content }: CallToolResult) {
  const folder = join(dataDir, "shell-pictures");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const file of await readdir(folder)) {
    const path = join(folder, file);
    const info = await stat(path).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > PICTURES_KEPT_MS)
      await rm(path, { force: true });
  }
  return Promise.all(
    content.map(async (part) => {
      if (part.type !== "image") return part;
      const { type, mimeType, data } = part;
      const extension = mimeType.replace("image/", "").replace("jpeg", "jpg");
      const path = join(folder, `${randomUUID()}.${extension}`);
      await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
      return { type, mimeType, path };
    }),
  );
}

const StatusSchema = z.object({
  version: z.string().optional(),
  activeWork: ActiveWorkSchema,
});

async function readStatus() {
  const response = await fetch(`${baseUrl}/api/cutroom/status`, {
    signal: AbortSignal.timeout(5_000),
  }).catch((error: unknown) => {
    if (isConnectionRefused(error)) return undefined;
    throw new Error(`Cutroom did not answer at ${baseUrl}.`);
  });
  if (!response) return undefined;
  if (response.headers.has(UNAVAILABLE_HEADER))
    throw new Error("Cutroom is starting or closing. Try again in a moment.");
  const { data } = StatusSchema.safeParse(
    await response.json().catch(() => undefined),
  );
  if (!data) throw new Error(`Something else is answering at ${baseUrl}.`);
  return data;
}

export async function status() {
  const live = await readStatus();
  return JSON.stringify(
    live
      ? {
          running: true,
          version: live.version,
          url: baseUrl,
          work: workNames(live.activeWork),
        }
      : { running: false },
  );
}

export async function stop() {
  const live = await readStatus();
  if (!live) return JSON.stringify({ running: false });
  const answer = await requestStop(importSocketPath(baseUrl), "agent");
  if (!answer)
    throw new Error(
      `Cutroom ${live.version ?? ""} cannot be stopped from here. Close its window.`,
    );
  if (answer !== "stopping")
    throw new Error(refusalMessage(answer, live.version));
  const deadline = Date.now() + STOP_MS;
  while (await readStatus().catch(() => true)) {
    if (Date.now() > deadline)
      throw new Error("Cutroom is still closing. Check cutroom status.");
    await Bun.sleep(100);
  }
  return JSON.stringify({ running: false });
}
