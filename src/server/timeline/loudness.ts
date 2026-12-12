import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { ExportDeliveredLoudnessSchema } from "../../shared/export";
import type { MixInput } from "./loudnessWorker";
import {
  LoudnessReportSchema,
  type LoudnessReport,
  type LoudnessStem,
} from "../../shared/timeline/loudness";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { browserExecutable } from "../hyperframes/render";

/** A request waits this long for a scan, then answers that it is still measuring. */
const ANSWER_WITHIN_MS = 25_000;

const stems = {
  dialogue: "dialogue",
  voiceover: "dialogue",
  music: "music",
  effects: "effects",
} as const;

/** The stem each clip with sound plays into: its track's role, or voice and music by kind. */
export function clipStems(timeline: Timeline) {
  const roles = new Map(
    timeline.tracks.map(({ index, role }) => [index, role]),
  );
  const pictured = new Set(
    timeline.clips.flatMap(({ kind, link }) =>
      kind === "video" && link ? [link] : [],
    ),
  );
  const voice = ({ kind, link }: Clip) =>
    kind === "voiceover" ||
    kind === "video" ||
    (link !== null && pictured.has(link));
  return Object.fromEntries(
    timeline.clips
      .filter((clip) => clip.hasAudio)
      .map((clip) => {
        const role = roles.get(clip.track);
        const stem: LoudnessStem = role
          ? stems[role]
          : voice(clip)
            ? "dialogue"
            : "music";
        return [clip.id, { stem, track: clip.track }];
      }),
  );
}

export function startMixWorker(input: MixInput) {
  const node = Bun.which("node");
  if (!node)
    throw new HttpError(
      503,
      "Node.js 22.18 or newer is needed to render the mix.",
    );
  const chromium = browserExecutable();
  const worker = Bun.spawn(
    [
      node,
      "--experimental-strip-types",
      fileURLToPath(new URL("./loudnessWorker.ts", import.meta.url)),
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      detached: !!input.wav && process.platform !== "win32",
      env: {
        ...process.env,
        HYPERFRAMES_NO_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        ...(chromium ? { PRODUCER_HEADLESS_SHELL_PATH: chromium } : {}),
      },
    },
  );
  worker.stdin.write(JSON.stringify(input));
  worker.stdin.end();
  return { worker, events: workerEvents(worker.stdout) };
}

type Scan = { key: string; report: Promise<LoudnessReport>; stop(): void };
/** The scan running for each project and composition. */
const scans = new Map<string, Scan>();

/**
 * The timeline's mix measured from an audio-only render, or null while that render is still
 * running. A scan whose sound is already measured answers from the cache; a newer sound stops
 * the scan of an older one.
 */
export async function scanLoudness(input: {
  project: Project;
  composition: string;
  timeline: Timeline;
  /** Every composition as an export renders it, by absolute path. */
  sources: Record<string, string>;
}) {
  const { worker, events } = startMixWorker({
    projectDir: input.project.path,
    entryFile: input.composition,
    sources: input.sources,
    cacheDir: join(input.project.path, ".cutroom", "cache", "loudness"),
    fps: input.timeline.fps,
    durationFrames: input.timeline.duration,
    clips: clipStems(input.timeline),
  });
  const first = await events.next();
  if (first.done || first.value.type !== "key")
    throw new Error("The loudness scan stopped before it began.");
  const { key, report } = first.value;
  if (report) return report;
  const id = `${input.project.id}\n${input.composition}`;
  const running = scans.get(id);
  if (running?.key === key) {
    worker.kill();
    return answer(running.report);
  }
  running?.stop();
  const scan: Scan = {
    key,
    report: (async () => {
      for await (const event of events)
        if (event.type === "report") return event.report;
      throw new HttpError(
        409,
        "The mix changed while it was measured. Ask again for the new mix.",
      );
    })(),
    stop: () => worker.kill(),
  };
  scans.set(id, scan);
  void scan.report
    .finally(() => {
      if (scans.get(id) === scan) scans.delete(id);
    })
    .catch(() => {});
  return answer(scan.report);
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

const answer = (report: Promise<LoudnessReport>) =>
  Promise.race([report, Bun.sleep(ANSWER_WITHIN_MS).then(() => null)]);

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
