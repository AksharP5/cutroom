import type { Page, WebSocketRoute } from "@playwright/test";
import type { AgentMessage, AgentSession } from "../src/shared/agent";
import { snapshotEvent } from "./event-stream";

const cutroom = (name: string) => `mcp__cutroom_studio__${name}`;
const note = "“Speed up the lower third's slide-in and hold it…”";

/**
 * A recorded-shaped Claude turn that applies one review note: many lookups, one failed
 * command, one timeline edit, and a short reply. `steps` is every tool call in order.
 */
export function agentTurn(projectId: string) {
  const at = new Date().toISOString();
  let next = 0;
  const message = (
    role: AgentMessage["role"],
    text: string,
    extra: Partial<AgentMessage> = {},
  ): AgentMessage => ({
    id: `m${next++}`,
    role,
    text,
    createdAt: at,
    status: "complete",
    ...extra,
  });
  const tool = (name: string, target?: string, text = "{}") =>
    message("tool", text, { tool: name, ...(target && { target }) });
  const ask = message("user", "Apply my review note.");
  const plan = message(
    "assistant",
    "I'll check the review queue, speed up the lower third's slide-in, and extend its hold by one second.",
  );
  const failed = message(
    "tool",
    'Exit code 1\nnpm error npx canceled due to missing packages and no YES option: ["hyperframes@0.9.26"]\nnpm error A complete log of this run can be found in: /home/me/.npm/_logs/2026-11-11T14_46_47_000Z-debug-0.log',
    {
      tool: "Bash",
      target: "npx --no-install hyperframes validate",
      status: "failed",
    },
  );
  const edit = tool(cutroom("timeline_edit"), "Lower third");
  const steps = [
    tool(cutroom("review_list")),
    tool(cutroom("review_claim"), note),
    tool(cutroom("timeline_read")),
    ...[
      "index.html",
      "compositions/lower-third.html",
      "compositions/kicker.html",
      "styles/type.css",
      "scripts/motion.js",
      "assets/brand.json",
    ].map((path) => tool("Read", path, `<contents of ${path}>`)),
    tool("Bash", "ls compositions", "kicker.html\nlower-third.html"),
    failed,
    tool("Bash", "rg --files assets", "assets/brand.json\nassets/broll.mp4"),
    edit,
    ...[60, 69, 240].map((frame) =>
      tool(cutroom("timeline_view"), undefined, `Frame ${frame}`),
    ),
    tool(cutroom("review_complete"), note),
  ];
  const reply = message(
    "assistant",
    "Applied the note. The lower third slides in twice as fast, taking 0.3s, and holds for 6s instead of 5s.\n\nAutomated validation was unavailable because the HyperFrames CLI isn't installed locally.",
  );
  const session = (
    messages: AgentMessage[],
    status: AgentSession["status"],
  ): AgentSession => ({
    id: "00000000-0000-4000-8000-00000000a6e7",
    projectId,
    provider: "claude",
    title: "Apply my review note.",
    createdAt: at,
    updatedAt: at,
    status,
    messages,
  });
  return { ask, plan, steps, failed, edit, reply, session };
}

/**
 * Serves a conversation from fixed snapshots. Each stage is one reconnect of the event
 * stream, held until `advance` releases it, so a test steps through a streaming turn.
 */
export async function playSession(page: Page, stages: AgentSession[]) {
  const [first] = stages;
  if (!first) throw new Error("A played session needs at least one stage.");
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: first.provider,
        available: true,
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
  await page.route("**/api/cutroom/agents/sessions?**", (route) =>
    route.fulfill({ json: { sessions: [first] } }),
  );
  let stage = 0;
  const chat = Promise.withResolvers<WebSocketRoute>();
  const show = (socket: WebSocketRoute) =>
    socket.send(snapshotEvent(stages[stage], stage));
  await page.routeWebSocket(
    `**/api/cutroom/agents/sessions/${first.id}/events`,
    (socket) => {
      show(socket);
      chat.resolve(socket);
    },
  );
  return {
    /** Delivers the next stage to the page's open chat. */
    async advance() {
      const socket = await chat.promise;
      stage = Math.min(stage + 1, stages.length - 1);
      show(socket);
    },
  };
}
