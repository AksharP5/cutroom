import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { ExportDeliveredLoudnessSchema } from "../../shared/export";
import { localMediaPath } from "../../shared/media";
import type { MixInput } from "./loudnessWorker";
import {
  clipStems,
  LoudnessReportSchema,
  type LoudnessReport,
} from "../../shared/timeline/loudness";
import type { Timeline } from "../../shared/timeline/schema";
import { browserExecutable } from "../hyperframes/render";
import { mediaFingerprint } from "../media/cacheKeys";

/** A request waits this long for a scan, then answers that it is still measuring. */
const ANSWER_WITHIN_MS = 25_000;

export function startMixWorker(input: MixInput) {
  const node = Bun.which("node");
  if (!node)
    throw new HttpError(
      503,
      "Node.js 22.19 or newer is needed to render the mix.",
    );
  const chromium = browserExecutable();
  const worker = Bun.spawn(
    [
      node,
      "--experimental-strip-types",
      fileURLToPath(new URL("./loudnessWorker.ts", import.meta.url)),
    ],
    {
      // Bun owns a Blob's write, so a worker stopped before reading it cannot fail the server.
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "inherit",
      // The worker stops once this channel closes, which it does however the server ends.
      ipc() {},
      serialization: "json",
      detached: !!input.wav && process.platform !== "win32",
      env: {
        ...process.env,
        HYPERFRAMES_NO_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        ...(chromium ? { PRODUCER_HEADLESS_SHELL_PATH: chromium } : {}),
      },
    },
  );
  return { worker, events: workerEvents(worker.stdout) };
}

type MixWorkerHandle = {
  worker: Pick<ReturnType<typeof Bun.spawn>, "kill">;
  events: ReturnType<typeof workerEvents>;
};

type Scan = {
  requestKeys: Set<string>;
  key?: string;
  report: Promise<LoudnessReport>;
  waiters: number;
  stop(): void;
};
/** The scan running for each project and composition. */
const scans = new Map<string, Scan>();

async function fileStamp(path: string) {
  return stat(path, { bigint: true }).then(
    (info) => mediaFingerprint(path, info),
    () => null,
  );
}

/** Fast fingerprint of the inputs that start a loudness scan so unchanged retries reuse it. */
async function scanRequestKey(input: {
  project: Project;
  composition: string;
  timeline: Timeline;
  sources: Record<string, string>;
  clips: ReturnType<typeof clipStems>;
}) {
  const entry = resolve(input.project.path, input.composition);
  const paths = new Set<string>();
  if (!(entry in input.sources)) paths.add(entry);
  for (const clip of input.timeline.clips) {
    if (!clip.src || (!clip.hasAudio && clip.kind !== "composition")) continue;
    const local = clip.src.startsWith("/")
      ? localMediaPath("index.html", clip.src)
      : localMediaPath(input.composition, clip.src);
    if (!local) continue;
    const target = resolve(input.project.path, local);
    if (!(target in input.sources)) paths.add(target);
  }
  const stamps = await Promise.all(
    [...paths]
      .sort()
      .map(async (path) => [path, await fileStamp(path)] as const),
  );
  const sources = Object.entries(input.sources).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectDir: input.project.path,
        entryFile: input.composition,
        fps: input.timeline.fps,
        duration: input.timeline.duration,
        clips: input.clips,
        sources,
        stamps,
      }),
    )
    .digest("hex");
}

function createScan(
  id: string,
  requestKey: string,
  worker: MixWorkerHandle["worker"],
  events: MixWorkerHandle["events"],
  initial?: { key: string },
): Scan {
  let stopped = false;
  let finished = false;
  const result = Promise.withResolvers<LoudnessReport>();
  const stop = () => {
    if (stopped || finished) return;
    stopped = true;
    worker.kill();
    if (scans.get(id) === scan) scans.delete(id);
  };
  const scan: Scan = {
    requestKeys: new Set([requestKey]),
    key: initial?.key,
    waiters: 0,
    stop,
    report: result.promise,
  };
  void result.promise.catch(() => {});
  void (async () => {
    try {
      if (!initial) {
        const first = await events.next();
        if (first.done || first.value.type !== "key") {
          worker.kill();
          throw new Error("The loudness scan stopped before it began.");
        }
        scan.key = first.value.key;
        if (first.value.report) {
          result.resolve(first.value.report);
          return;
        }
      }
      for await (const event of events) {
        if (event.type === "report") {
          result.resolve(event.report);
          return;
        }
      }
      throw new HttpError(
        409,
        "The mix changed while it was measured. Ask again for the new mix.",
      );
    } catch (error) {
      result.reject(error);
    } finally {
      finished = true;
      if (scans.get(id) === scan) scans.delete(id);
    }
  })();
  return scan;
}

async function readFirstKey(
  worker: MixWorkerHandle["worker"],
  events: MixWorkerHandle["events"],
  signal?: AbortSignal,
) {
  if (signal?.aborted) {
    worker.kill();
    return null;
  }
  const aborted = Promise.withResolvers<null>();
  const onAbort = () => {
    worker.kill();
    aborted.resolve(null);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const next = events.next();
    void next.catch(() => {});
    const first = await Promise.race([next, aborted.promise]);
    if (first === null || signal?.aborted) return null;
    if (first.done || first.value.type !== "key") {
      worker.kill();
      throw new Error("The loudness scan stopped before it began.");
    }
    return first.value;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function waitForScan(
  scan: Scan,
  signal: AbortSignal | undefined,
  answerWithinMs: number,
): Promise<LoudnessReport | null> {
  if (signal?.aborted) return null;
  scan.waiters++;
  const done = Promise.withResolvers<null>();
  const onAbort = () => done.resolve(null);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => done.resolve(null), answerWithinMs);
  try {
    return await Promise.race([scan.report, done.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    scan.waiters--;
    if (signal?.aborted && scan.waiters === 0) scan.stop();
  }
}

/**
 * The timeline's mix measured from an audio-only render, or null while that render is still
 * running. A scan whose sound is already measured answers from the cache; a newer sound stops
 * the scan of an older one.
 */
export async function scanLoudness(
  input: {
    project: Project;
    composition: string;
    timeline: Timeline;
    /** Every composition as an export renders it, by absolute path. */
    sources: Record<string, string>;
    signal?: AbortSignal;
  },
  options: {
    startWorker?: (input: MixInput) => MixWorkerHandle;
    answerWithinMs?: number;
  } = {},
): Promise<LoudnessReport | null> {
  if (input.signal?.aborted) return null;
  const clips = clipStems(input.timeline);
  const requestKey = await scanRequestKey({
    project: input.project,
    composition: input.composition,
    timeline: input.timeline,
    sources: input.sources,
    clips,
  });
  if (input.signal?.aborted) return null;
  const id = `${input.project.id}\n${input.composition}`;
  const answerWithinMs = options.answerWithinMs ?? ANSWER_WITHIN_MS;
  const running = scans.get(id);
  if (running?.requestKeys.has(requestKey))
    return waitForScan(running, input.signal, answerWithinMs);

  const startWorker = options.startWorker ?? startMixWorker;
  const workerInput: MixInput = {
    projectDir: input.project.path,
    entryFile: input.composition,
    sources: input.sources,
    cacheDir: join(input.project.path, ".cutroom", "cache", "loudness"),
    fps: input.timeline.fps,
    durationFrames: input.timeline.duration,
    clips,
  };

  if (!running) {
    const { worker, events } = startWorker(workerInput);
    const scan = createScan(id, requestKey, worker, events);
    scans.set(id, scan);
    return waitForScan(scan, input.signal, answerWithinMs);
  }

  // Inputs changed while a scan is running: ask a worker for the semantic mix key
  // so non-audio edits still reuse the running scan instead of restarting it.
  const { worker, events } = startWorker(workerInput);
  const first = await readFirstKey(worker, events, input.signal);
  if (!first) return null;
  if (first.report) return first.report;
  const current = scans.get(id);
  if (current?.key === first.key) {
    worker.kill();
    current.requestKeys.add(requestKey);
    return waitForScan(current, input.signal, answerWithinMs);
  }
  current?.stop();
  const scan = createScan(id, requestKey, worker, events, { key: first.key });
  scans.set(id, scan);
  return waitForScan(scan, input.signal, answerWithinMs);
}

const WorkerEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("key"),
    key: z.string(),
    report: LoudnessReportSchema.optional(),
  }),
  z.object({ type: z.literal("report"), report: LoudnessReportSchema }),
  z.object({
    type: z.literal("progress"),
    stage: z.string(),
    progress: z.number(),
  }),
  z.object({
    type: z.literal("exported"),
    loudness: ExportDeliveredLoudnessSchema.optional(),
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    cancelled: z.boolean(),
  }),
]);

/** The worker's events, one JSON line each, until it exits. A failure ends them with its error. */
async function* workerEvents(stdout: ReadableStream<Uint8Array>) {
  const prefix = "CUTROOM_LOUDNESS:";
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of stdout) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      const event = WorkerEventSchema.parse(
        JSON.parse(line.slice(prefix.length)),
      );
      if (event.type !== "error") yield event;
      else if (!event.cancelled)
        throw new Error(`The mix could not be rendered: ${event.message}`);
    }
  }
}
