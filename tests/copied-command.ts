import { expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";

export async function expectCopiedCommandToList(
  port: number,
  projectId: string,
) {
  const response = await fetch(`http://127.0.0.1:${port}/api/cutroom/status`);
  const { mcpCommand } = z
    .object({ mcpCommand: z.string() })
    .parse(await response.json());
  const client = new Client({ name: "cutroom-port-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: "/bin/sh",
        args: ["-c", mcpCommand],
      }),
    );
    const result = await client.callTool({ name: "projects_list" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      result: {
        projects: expect.arrayContaining([
          expect.objectContaining({ id: projectId }),
        ]),
      },
    });
  } finally {
    await client.close();
  }
}
