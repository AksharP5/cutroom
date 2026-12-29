import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { agentServerUrl } from "../../local/server";
import { externalHistoryCredential } from "../projects/historyActor";
import { createLocalMcpServer } from "./local";

const server = createLocalMcpServer(
  agentServerUrl(),
  process.env.CUTROOM_AGENT_TOKEN ?? externalHistoryCredential(),
);
await server.connect(new StdioServerTransport());
// A call the server never answers would keep this process after whoever started it has gone.
process.stdin.once("end", () => {
  setTimeout(process.exit, 5_000).unref();
  void server.close();
});
