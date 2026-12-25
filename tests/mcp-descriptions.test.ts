import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server/mcp/server";

test("every tool description and the server's instructions reach Claude whole", async () => {
  // Claude cuts either at this many characters without telling the user or the agent.
  const limit = 4_096;
  const { server } = createMcpServer();
  const client = new Client({ name: "descriptions-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    expect(
      tools.flatMap(({ name, description = "" }) =>
        description.length > limit ? [`${name}: ${description.length}`] : [],
      ),
    ).toEqual([]);
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(limit);
  } finally {
    await client.close();
    await server.close();
  }
});
