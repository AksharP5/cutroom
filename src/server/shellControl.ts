import { z } from "zod";
import { importSocketPath } from "../local/mediaImport";
import {
  isConnectionRefused,
  refusalMessage,
  requestStop,
  agentServerUrl,
} from "../local/server";
import { ActiveWorkSchema, workNames } from "../shared/activeWork";
import { UNAVAILABLE_HEADER } from "./lifetime";

const STOP_MS = 15_000;
export const baseUrl = agentServerUrl();

/** What the person or agent at the shell must change, as opposed to a tool that failed. */
export class UsageError extends Error {}

const StatusSchema = z.object({
  version: z.string().optional(),
  activeWork: ActiveWorkSchema,
});

async function readStatus() {
  const response = await fetch(`${baseUrl}/api/cutroom/status?detail=work`, {
    signal: AbortSignal.timeout(5_000),
  }).catch((error: unknown) => {
    if (isConnectionRefused(error)) return undefined;
    throw new Error(`Cutroom did not answer at ${baseUrl}.`);
  });
  if (!response) return undefined;
  if (response.headers.has(UNAVAILABLE_HEADER))
    throw new Error("Cutroom is starting or closing. Try again in a moment.");
  const { data } = StatusSchema.safeParse(
    await response.json().catch(() => undefined),
  );
  if (!data) throw new Error(`Something else is answering at ${baseUrl}.`);
  return data;
}

export async function status() {
  const live = await readStatus();
  return JSON.stringify(
    live
      ? {
          running: true,
          version: live.version,
          url: baseUrl,
          work: workNames(live.activeWork),
        }
      : { running: false },
  );
}

export async function stop() {
  const live = await readStatus();
  if (!live) return JSON.stringify({ running: false });
  const answer = await requestStop(importSocketPath(baseUrl), "agent");
  if (!answer)
    throw new Error(
      `Cutroom ${live.version ?? ""} cannot be stopped from here. Close its window.`,
    );
  if (answer !== "stopping")
    throw new Error(refusalMessage(answer, live.version));
  const deadline = Date.now() + STOP_MS;
  while (await readStatus().catch(() => true)) {
    if (Date.now() > deadline)
      throw new Error("Cutroom is still closing. Check cutroom status.");
    await Bun.sleep(100);
  }
  return JSON.stringify({ running: false });
}
