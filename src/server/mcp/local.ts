import { importSocketPath, requestMediaImport } from "../../local/mediaImport";
import { isConnectionRefused } from "../../local/server";
import { AGENT_HEADER, AGENT_NAME_HEADER } from "../../shared/agent";
import { UNAVAILABLE_HEADER } from "../lifetime";
import { createMcpServer } from "./server";

const RESTART_MS = 20_000;
/** Every tool, for an agent outside Cutroom on this computer. */
export const createLocalMcpServer = (baseUrl: string, agentToken: string) =>
  createMcpServer({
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
