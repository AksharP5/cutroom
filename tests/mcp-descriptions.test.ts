import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server/mcp/server";

async function listTools() {
  const server = createMcpServer();
  const client = new Client({ name: "descriptions-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    return { tools, instructions: client.getInstructions() ?? "" };
  } finally {
    await client.close();
    await server.close();
  }
}

test("every tool description and the server's instructions reach Claude whole", async () => {
  // Claude cuts either at this many characters without telling the user or the agent.
  const limit = 4_096;
  const { tools, instructions } = await listTools();
  expect(
    tools.flatMap(({ name, description = "" }) =>
      description.length > limit ? [`${name}: ${description.length}`] : [],
    ),
  ).toEqual([]);
  expect(instructions.length).toBeLessThanOrEqual(limit);
});

test("every tool's input reaches Codex whole", async () => {
  // Codex strips notes, then nested fields, from an input past this many bytes.
  const limit = 5_000;
  /** Where a schema describes a list by position, which makes Codex drop the whole tool. */
  const positional = (value: unknown, path: string): string[] => {
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([key, item]) =>
      key === "prefixItems" || (key === "items" && Array.isArray(item))
        ? [`${path}.${key}`]
        : positional(item, `${path}.${key}`),
    );
  };
  const { tools } = await listTools();
  expect(
    tools.flatMap(({ name, inputSchema }) => {
      const bytes = Buffer.byteLength(JSON.stringify(inputSchema));
      return [
        ...(bytes > limit ? [`${name}: ${bytes} bytes`] : []),
        ...positional(inputSchema, name),
      ];
    }),
  ).toEqual([]);
});
