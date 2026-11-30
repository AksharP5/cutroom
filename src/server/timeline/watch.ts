import { statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { fileContentVersion } from "@hyperframes/studio-server";

const recentWrites = new Map<
  string,
  { origin: string; identity: string; version: string; confirmed: boolean }
>();

const identity = ({ dev, ino, ctimeNs, size }: BigIntStats) =>
  `${dev}:${ino}:${ctimeNs}:${size}`;

function fileIdentity(path: string) {
  try {
    const info = statSync(path, { bigint: true, throwIfNoEntry: false });
    return info?.isFile() ? identity(info) : null;
  } catch {
    // When the watcher cannot prove the identity, the tab reads the timeline normally.
    return null;
  }
}

/** A save's watcher echo must match its exact bytes and the same file on disk. A restore or an
 * outside rewrite can have the same bytes with a different identity. */
export function rememberTimelineWrite(
  path: string,
  version: () => string,
  origin?: string,
) {
  captureTimelineWrite(path, version, origin)?.();
}

/** A replay can identify its write at publication. Skipping a read also requires the response view. */
export function captureTimelineWrite(
  path: string,
  version: () => string,
  origin?: string,
) {
  if (!origin) return;
  const fresh = fileIdentity(path);
  if (!fresh) return;
  const written = {
    origin,
    version: version(),
    identity: fresh,
    confirmed: false,
  };
  recentWrites.delete(path);
  recentWrites.set(path, written);
  if (recentWrites.size > 256)
    recentWrites.delete(recentWrites.keys().next().value!);
  return () => {
    written.confirmed = true;
  };
}

export async function timelineWriteStatus(path: string, origin: string) {
  const written = recentWrites.get(path);
  if (written?.origin !== origin || fileIdentity(path) !== written.identity)
    return null;
  const file = await Bun.file(path)
    .bytes()
    .catch(() => null);
  if (
    file === null ||
    fileIdentity(path) !== written.identity ||
    fileContentVersion(file) !== written.version
  )
    return null;
  return written.confirmed ? "confirmed" : "unconfirmed";
}
