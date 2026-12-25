import type { Options } from "@anthropic-ai/claude-agent-sdk/core";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentCapabilities, AgentProvider } from "../../shared/agent";
import { NO_ENV_FILE } from "../../local/server";
import { ClaudeRuntime, claudeCapabilities } from "./claude";
import { CodexClient } from "./codex-client";
import { CodexRuntime, codexCapabilities } from "./codex";
import { environmentVersion, findCommand } from "./environment";
import { describeFailure } from "./runtime";
import type { RuntimeFactory, RuntimeOptions } from "./runtime";

export function createNativeRuntimeFactory(
  studioUrl = process.env.CUTROOM_PORT
    ? `http://127.0.0.1:${process.env.CUTROOM_PORT}`
    : (process.env.CUTROOM_URL ?? "http://127.0.0.1:4317"),
  dataDir?: string,
): RuntimeFactory {
  let codex: CodexClient | undefined;
  const discoveries = new Set<AbortController>();
  const bridge = resolve(import.meta.dir, "../mcp/bridge.ts");
  const bridgeArguments = [NO_ENV_FILE, bridge];
  const command = Bun.which("bun") ?? process.execPath;
  const bridgeEnv = {
    CUTROOM_URL: studioUrl,
    ...(dataDir && { CUTROOM_DATA_DIR: dataDir }),
  };
  // A conversation's token lets the server credit its review actions to its own run.
  const studioMcp = (
    agentToken?: string,
  ): NonNullable<Options["mcpServers"]> =>
    existsSync(bridge)
      ? {
          cutroom_studio: {
            type: "stdio" as const,
            command,
            args: bridgeArguments,
            env: {
              ...bridgeEnv,
              ...(agentToken && { CUTROOM_AGENT_TOKEN: agentToken }),
            },
          },
        }
      : {};
  /** One process for every chat. One from an earlier environment is replaced once nothing uses it. */
  const codexClient = () => {
    if (codex?.connected) {
      if (codex.environment === environmentVersion || codex.busy) return codex;
      codex.retire();
    }
    if (!findCommand("codex"))
      throw new Error(
        "Codex is not installed. Install and sign in to Codex, then refresh.",
      );
    codex = new CodexClient({
      // Codex refuses to open a chat that another of its processes still has open.
      after: codex && Promise.race([codex.exited, Bun.sleep(5_000)]),
      args: [
        "app-server",
        "--listen",
        "stdio://",
        ...(existsSync(bridge)
          ? [
              "-c",
              `mcp_servers.cutroom_studio.command=${JSON.stringify(command)}`,
              "-c",
              `mcp_servers.cutroom_studio.args=${JSON.stringify(bridgeArguments)}`,
              ...Object.entries(bridgeEnv).flatMap(([name, value]) => [
                "-c",
                `mcp_servers.cutroom_studio.env.${name}=${JSON.stringify(value)}`,
              ]),
            ]
          : []),
      ],
    });
    return codex;
  };
  return {
    async capabilities(
      provider: AgentProvider,
      cwd: string,
    ): Promise<AgentCapabilities> {
      const controller = new AbortController();
      discoveries.add(controller);
      try {
        if (provider === "claude")
          return await claudeCapabilities(cwd, studioMcp(), controller.signal);
        const client = codexClient();
        return await client.during(() => codexCapabilities(client, cwd));
      } catch (error) {
        const { message, ...detail } = describeFailure(error);
        return {
          provider,
          available: false,
          skills: [],
          models: [],
          mcpServers: [],
          error: message,
          ...detail,
        };
      } finally {
        discoveries.delete(controller);
      }
    },
    create(provider: AgentProvider, options: RuntimeOptions) {
      // Codex starts MCP servers per thread and applies the thread's config overrides to them.
      return provider === "codex"
        ? new CodexRuntime(
            codexClient(),
            options,
            existsSync(bridge)
              ? {
                  "mcp_servers.cutroom_studio.env.CUTROOM_AGENT_TOKEN":
                    options.agentToken,
                }
              : {},
          )
        : new ClaudeRuntime(options, studioMcp(options.agentToken));
    },
    dispose() {
      for (const controller of discoveries) controller.abort();
      discoveries.clear();
      codex?.dispose();
      codex = undefined;
    },
  };
}
