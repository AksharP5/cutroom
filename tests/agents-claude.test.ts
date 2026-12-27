import { expect, test } from "bun:test";
import type {
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk/core";
import { ClaudeRuntime } from "../src/server/agents/claude";
import type { AgentEvent } from "../src/shared/agent";

test.each([undefined, "previous-session"])(
  "Claude sends standing instructions and keeps turn content separate (resume: %s)",
  async (nativeSessionId) => {
    const queries: Options[] = [];
    const messages: SDKUserMessage[] = [];
    const cwd = "/projects/harbor";
    const runtime = new ClaudeRuntime(
      {
        cwd,
        nativeSessionId,
        agentToken: "test-token",
        emit: () => {},
        request: async ({ id }) => ({ requestId: id, decision: "deny" }),
      },
      {},
      ({ prompt, options }) => {
        queries.push(options);
        return {
          initializationResult: async () => ({
            commands: [],
            agents: [],
            output_style: "",
            available_output_styles: [],
            models: [],
            account: {},
          }),
          close: () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            for await (const message of prompt) {
              messages.push(message);
              yield {
                type: "result",
                subtype: "success",
                session_id: "test-session",
                uuid: crypto.randomUUID(),
                duration_ms: 1,
                duration_api_ms: 1,
                is_error: false,
                num_turns: 1,
                result: "",
                stop_reason: "end_turn",
                total_cost_usd: 0,
                usage: {
                  cache_creation: {
                    ephemeral_5m_input_tokens: 0,
                    ephemeral_1h_input_tokens: 0,
                  },
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                  fallback_credit: null,
                  inference_geo: "",
                  input_tokens: 0,
                  iterations: [],
                  output_tokens: 0,
                  output_tokens_details: { thinking_tokens: 0 },
                  server_tool_use: {
                    web_search_requests: 0,
                    web_fetch_requests: 0,
                  },
                  service_tier: "standard",
                  speed: "standard",
                },
                modelUsage: {},
                permission_denials: [],
              };
            }
          },
        };
      },
    );
    try {
      await runtime.send({
        text: "Animate the title.",
        context: "Playhead at 2 seconds",
        attachments: [
          { path: "/projects/harbor/notes.txt", mimeType: "text/plain" },
        ],
        skills: [],
      });
      await runtime.send({ text: "Thanks.", attachments: [], skills: [] });
      expect(queries).toHaveLength(1);
      expect(queries[0]?.resume).toBe(nativeSessionId);
      const prompt = queries[0]?.systemPrompt;
      if (!prompt || typeof prompt !== "object" || !("preset" in prompt))
        throw new Error("Expected the Claude Code preset.");
      expect(prompt.preset).toBe("claude_code");
      expect(prompt.snapshot).toBe(false);
      expect(prompt.append).toContain(cwd);
      expect(prompt.append).toContain(
        "load relevant installed HyperFrames skills",
      );
      expect(messages.map(({ message }) => message.content)).toEqual([
        [
          {
            type: "text",
            text: "Animate the title.\n\n<cutroom-context>\nPlayhead at 2 seconds\n</cutroom-context>\n\nAttached local files:\n/projects/harbor/notes.txt",
          },
        ],
        [{ type: "text", text: "Thanks." }],
      ]);
    } finally {
      runtime.dispose();
    }
  },
);

test("Claude hears which field was wrong before the user is asked to approve the call", async () => {
  const asked: string[] = [];
  let ask: Options["canUseTool"];
  const runtime = new ClaudeRuntime(
    {
      cwd: "/projects/harbor",
      agentToken: "test-token",
      emit: () => {},
      request: async ({ id, title }) => {
        asked.push(title);
        return { requestId: id, decision: "allow" };
      },
    },
    {},
    ({ options }) => {
      ask = options.canUseTool;
      throw new Error("Only the permission callback is needed.");
    },
  );
  try {
    await runtime
      .send({ text: "Fade it.", attachments: [], skills: [] })
      .catch(() => {});
    const edit = (fields: Record<string, unknown>) =>
      ask!(
        "mcp__cutroom_studio__timeline_edit",
        {
          projectId: "project",
          expectedRevision: "revision",
          commands: [{ type: "setClip", clipId: "title", ...fields }],
        },
        {
          signal: new AbortController().signal,
          requestId: "request",
          toolUseID: "edit",
        },
      );
    expect(await edit({ opacity: 0.5, fadein: 10 })).toEqual({
      behavior: "deny",
      message: expect.stringContaining(
        "Unknown field at commands[0].fadein. Did you mean fadeIn?",
      ),
    });
    expect(asked).toEqual([]);
    expect(await edit({ opacity: 0.5, fadeIn: 10 })).toMatchObject({
      behavior: "allow",
    });
    expect(asked).toEqual(["Edit a clip?"]);
  } finally {
    runtime.dispose();
  }
});

test("a stopped Claude turn ends quietly and keeps every paragraph of its message", async () => {
  const events: AgentEvent[] = [];
  const stopped = Promise.withResolvers<void>();
  const stream = (event: object) => ({ type: "stream_event", event });
  const write = (text: string) => [
    stream({ type: "content_block_start", content_block: { type: "text" } }),
    stream({
      type: "content_block_delta",
      delta: { type: "text_delta", text },
    }),
    {
      type: "assistant",
      message: { id: "reply", content: [{ type: "text", text }] },
    },
  ];
  // Only the fields Cutroom reads, as Claude Code writes them.
  const output: SDKMessage[] = JSON.parse(
    JSON.stringify([
      stream({ type: "message_start", message: { id: "reply" } }),
      ...write("The intro is slow."),
      ...write("I will trim it."),
    ]),
  );
  const interrupted: SDKMessage = JSON.parse(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a"],
    }),
  );
  const runtime = new ClaudeRuntime(
    {
      cwd: "/projects/harbor",
      agentToken: "test-token",
      emit: (event) => events.push(event),
      request: async ({ id }) => ({ requestId: id, decision: "deny" }),
    },
    {},
    () => ({
      initializationResult: async () => ({
        commands: [],
        agents: [],
        output_style: "",
        available_output_styles: [],
        models: [],
        account: {},
      }),
      close: () => {},
      interrupt: async () => {
        stopped.resolve();
        return undefined;
      },
      async *[Symbol.asyncIterator]() {
        yield* output;
        await stopped.promise;
        yield interrupted;
        await new Promise(() => {});
      },
    }),
  );
  try {
    const turn = runtime.send({
      text: "Tighten it.",
      attachments: [],
      skills: [],
    });
    await Bun.sleep(5);
    await runtime.interrupt();
    await turn;
    const reply = "The intro is slow.\n\nI will trim it.";
    expect(
      events.flatMap((event) => (event.type === "delta" ? event.text : [])),
    ).toEqual(["The intro is slow.", "\n\n", "I will trim it."]);
    expect(
      events.findLast((event) => event.type === "message")?.message,
    ).toMatchObject({ id: "reply", text: reply, status: "complete" });
    expect(events.some((event) => event.type === "error")).toBe(false);
  } finally {
    runtime.dispose();
  }
});
