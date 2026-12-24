import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { externalHistoryCredential } from "../projects/historyActor";
import { createLocalMcpServer, serverUrl } from "./local";

const server = createLocalMcpServer(
  serverUrl(),
  process.env.CUTROOM_AGENT_TOKEN ?? externalHistoryCredential(),
);
await server.connect(new StdioServerTransport());
