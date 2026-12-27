import { useEffect, useRef, useState } from "react";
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

export function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchMediaReadyResponse(
  url: string,
  signal: AbortSignal,
  pollMs: number,
  method: "GET" | "HEAD" = "GET",
  maxPollMs = pollMs,
  transientRetries = 0,
) {
  let retryMs = 150;
  let retries = 0;
  for (;;) {
    const response = await fetch(url, { signal, method });
    if (response.status === 202) {
      await response.body?.cancel();
      await waitForRetry(pollMs, signal);
      pollMs = Math.min(pollMs * 2, maxPollMs);
      continue;
    }
    if (response.status === 503 && retries < transientRetries) {
      retries++;
      await response.body?.cancel();
      await waitForRetry(retryMs, signal);
      retryMs *= 2;
      continue;
    }
    return response;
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

const MAX_TRANSIENT_PROBE_RETRIES = 2;
const inFlightProbes = new Map<string, ProbeEntry>();

async function fetchMediaProbeEntry(
  url: string,
  signal?: AbortSignal,
): Promise<ResolvedMediaProbe | null> {
  signal?.throwIfAborted();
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
      MAX_TRANSIENT_PROBE_RETRIES,
    )
      .then(async (response) => {
        if (!response.ok) return null;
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
export function useMediaProbeEntry(url: string | null) {
  const [probe, setProbe] = useState<{
    url: string;
    entry: ResolvedMediaProbe | null;
  }>();
  const latestRef = useRef<{
    url: string | null;
    entry: ResolvedMediaProbe | null | undefined;
  }>({ url, entry: undefined });
  if (latestRef.current.url !== url) {
    latestRef.current = {
      url,
      entry: probe?.url === url ? probe.entry : undefined,
    };
  }
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchMediaProbeEntry(url, signal)
      .catch((error: unknown) => {
        if (!signal.aborted) console.warn("Media probe failed", error);
        return null;
      })
      .then((entry) => {
        if (!signal.aborted) {
          latestRef.current = { url, entry };
          setProbe({ url, entry });
        }
      });
    return () => controller.abort();
  }, [url]);
  const current = probe?.url === url ? probe.entry : undefined;
  return { current, latestRef };
}

/** Undefined while loading, null if the file could not be probed. */
export function useMediaProbe(url: string | null) {
  const { current } = useMediaProbeEntry(url);
  return current === undefined ? undefined : (current?.info ?? null);
}
