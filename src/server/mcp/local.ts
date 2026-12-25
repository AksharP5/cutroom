import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { managedInstall } from "../../../scripts/install";
import { importSocketPath, requestMediaImport } from "../../local/mediaImport";
import { isConnectionRefused, localServerUrl } from "../../local/server";
import { AGENT_HEADER, AGENT_NAME_HEADER } from "../../shared/review";
import { UNAVAILABLE_HEADER } from "../lifetime";
import { createMcpServer, localApiBase } from "./server";

const RESTART_MS = 20_000;
const PackageSchema = z.object({ version: z.string() });
const ownRoot = resolve(import.meta.dir, "../../..");
// Read once: a later update removes the version this process came from.
const install = managedInstall(ownRoot);

/** Where this user's server is, whether or not it runs. */
export const serverUrl = () =>
  process.env.CUTROOM_URL
    ? localApiBase(process.env.CUTROOM_URL)
    : localServerUrl(process.env.CUTROOM_PORT);

/** The installed version by its own folder, since `current` can move on while this process runs. */
export const installedApp = async () =>
  appAt(await realpath(install?.root ?? ownRoot));

/** What runs the version in `root`. */
export async function appAt(root: string) {
  const { version } = PackageSchema.parse(
    JSON.parse(await readFile(join(root, "package.json"), "utf8")),
  );
  const runtimeBin = managedInstall(root) && resolve(root, "../runtime/bin");
  return {
    root,
    version,
    runtimeBin,
    env: runtimeBin
      ? process.env
      : { ...process.env, CUTROOM_BUN_PATH: process.execPath },
  };
}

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
