import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { importSocketPath, requestMediaImport } from "../../local/mediaImport";
import { isConnectionRefused } from "../../local/server";
import { AGENT_HEADER, AGENT_NAME_HEADER } from "../../shared/review";
import { UNAVAILABLE_HEADER } from "../lifetime";
import { externalHistoryCredential } from "../projects/historyActor";
import { createMcpServer, localApiBase } from "./server";

const RESTART_MS = 20_000;
const baseUrl = localApiBase(process.env.CUTROOM_URL);
const agentToken =
  process.env.CUTROOM_AGENT_TOKEN ?? externalHistoryCredential();
const server = createMcpServer({
  baseUrl,
  agentToken,
  fetch: fetchThroughRestart,
  importMedia: (projectId, paths, signal, name, progress) =>
    requestMediaImport(importSocketPath(baseUrl), projectId, paths, {
      signal,
      headers: {
        [AGENT_HEADER]: agentToken,
        [AGENT_NAME_HEADER]: encodeURIComponent(name),
      },
      progress: ({ copied, total }) => progress(copied, total),
    }),
});
await server.connect(new StdioServerTransport());

/** A refused request never ran, so it can wait for the next server. One cut off midway only if it reads. */
async function fetchThroughRestart(url: string, init?: RequestInit) {
  const deadline = Date.now() + RESTART_MS;
  for (;;) {
    const response = await fetch(url, init).catch((error: unknown) => {
      if (
        (!isConnectionRefused(error) && init?.method !== "GET") ||
        init?.signal?.aborted ||
        Date.now() > deadline
      )
        throw error;
    });
    if (
      response &&
      (!response.headers.has(UNAVAILABLE_HEADER) || Date.now() > deadline)
    )
      return response;
    await Bun.sleep(100);
  }
}
