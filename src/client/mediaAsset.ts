import { useEffect, useState } from "react";
import { z } from "zod";
import { MediaInfoSchema } from "../shared/media";
import type { MediaInfo } from "../shared/media";
import { readPictureSource } from "../shared/timeline/pictureSource";

export function mediaAssetUrl(
  projectId: string,
  kind: string,
  path: string,
  version?: string | null,
) {
  const query = new URLSearchParams({ path });
  if (version) query.set("v", version);
  return `/api/cutroom/projects/${encodeURIComponent(projectId)}/media/${kind}?${query}`;
}

async function fetchMediaReadyResponse(
  url: string,
  signal: AbortSignal,
  pollMs: number,
  method: "GET" | "HEAD" = "GET",
  maxPollMs = pollMs,
) {
  for (;;) {
    const response = await fetch(url, { signal, method });
    if (response.status !== 202) return response;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    signal.throwIfAborted();
    pollMs = Math.min(pollMs * 2, maxPollMs);
  }
}

/** Media jobs answer 202 until the requested asset is ready to read. */
export async function fetchMediaReady(
  url: string,
  signal: AbortSignal,
  pollMs: number,
  method: "GET" | "HEAD" = "GET",
  maxPollMs = pollMs,
) {
  const response = await fetchMediaReadyResponse(
    url,
    signal,
    pollMs,
    method,
    maxPollMs,
  );
  return response.ok ? response : null;
}

export type ResolvedMediaProbe = {
  info: MediaInfo;
  etag: string | null;
};

type ProbeEntry = {
  controller: AbortController;
  done: boolean;
  waiters: number;
  promise: Promise<ResolvedMediaProbe | null>;
};

const PERMANENT_PROBE_FAILURES = new Set([404, 410, 415, 422]);
const inFlightProbes = new Map<string, ProbeEntry>();
const failedProbes = new Set<string>();

function rememberFailedProbe(url: string) {
  failedProbes.add(url);
  if (failedProbes.size > 200)
    failedProbes.delete(failedProbes.values().next().value!);
}

async function fetchMediaProbeEntry(
  url: string,
  signal?: AbortSignal,
): Promise<ResolvedMediaProbe | null> {
  signal?.throwIfAborted();
  if (failedProbes.has(url)) return null;
  let entry = inFlightProbes.get(url);
  if (!entry) {
    const controller = new AbortController();
    const created: ProbeEntry = {
      controller,
      done: false,
      waiters: 0,
      promise: Promise.resolve(null),
    };
    created.promise = fetchMediaReadyResponse(
      url,
      controller.signal,
      50,
      "GET",
      1000,
    )
      .then(async (response) => {
        if (!response.ok) {
          if (PERMANENT_PROBE_FAILURES.has(response.status))
            rememberFailedProbe(url);
          return null;
        }
        return {
          info: MediaInfoSchema.parse(await response.json()),
          etag: response.headers.get("etag"),
        };
      })
      .finally(() => {
        created.done = true;
        if (inFlightProbes.get(url) === created) inFlightProbes.delete(url);
      });
    entry = created;
    inFlightProbes.set(url, entry);
  }
  const active = entry;
  active.waiters++;
  if (!signal) {
    return active.promise.finally(() => {
      active.waiters--;
    });
  }
  return new Promise<ResolvedMediaProbe | null>((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (--active.waiters === 0 && !active.done) {
        if (inFlightProbes.get(url) === active) inFlightProbes.delete(url);
        active.controller.abort();
      }
    };
    const onAbort = () => {
      release();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    active.promise.then(
      (result) => {
        release();
        resolve(result);
      },
      (error: unknown) => {
        release();
        reject(error);
      },
    );
  });
}

export async function fetchMediaProbe(url: string, signal?: AbortSignal) {
  const result = await fetchMediaProbeEntry(url, signal);
  return result?.info ?? null;
}

export function resolveMediaProbe(url: string) {
  return fetchMediaProbeEntry(url).catch((error: unknown) => {
    console.warn("Media probe failed", error);
    return null;
  });
}

const MediaVersionSchema = z.object({
  version: z.string().nullable(),
  probeEtag: z.string().nullable(),
});

export async function fetchMediaVersion(projectId: string, path: string) {
  try {
    const response = await fetch(
      `/api/cutroom/projects/${encodeURIComponent(projectId)}/media/version?${new URLSearchParams({ path })}`,
      { cache: "no-store" },
    );
    if (!response.ok) return null;
    return MediaVersionSchema.parse(await response.json());
  } catch {
    return null;
  }
}

/** An unavailable index leaves the video on its own presentation clock. */
export async function fetchPictureSource(url: string, signal: AbortSignal) {
  return fetch(url, { signal })
    .then(async (response) =>
      response.ok ? readPictureSource(await response.json()) : null,
    )
    .catch(() => null);
}

/** Undefined while loading, null if the file could not be probed. */
export function useMediaProbe(url: string | null) {
  const [probe, setProbe] = useState<{ url: string; info: MediaInfo | null }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchMediaProbe(url, signal)
      .catch((error: unknown) => {
        if (!signal.aborted) console.warn("Media probe failed", error);
        return null;
      })
      .then((info) => {
        if (!signal.aborted) setProbe({ url, info });
      });
    return () => controller.abort();
  }, [url]);
  return probe?.url === url ? probe.info : undefined;
}
