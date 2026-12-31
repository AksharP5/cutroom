import { once } from "node:events";
import {
  lstat,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  utimes,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, join } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import {
  MediaInfoSchema,
  drawsFromProxy,
  isMkvRecording,
  makesProxy,
} from "../../shared/media";
import { HttpError } from "../../shared/errors";
import { createJobMachine } from "../../shared/jobs";
import type { JobState } from "../../shared/jobs";
import type { Project } from "../../shared/project";
import { isMatroska, needsSoundTime } from "./input";
import { projectPath } from "../projects/store";
import { isMissing, projectStatePath } from "../projects/path";
import {
  mediaArtifacts,
  mediaCacheFolder,
  mediaCacheKey,
  mediaFingerprint,
} from "./cacheKeys";
import { footageHeader, needsPlaybackCopy } from "./header";
import {
  FilmstripSchema,
  MediaProbeSchema,
  PiecesSchema,
  filmstripLayout,
} from "./protocol";
import type {
  Filmstrip,
  MediaKind,
  MediaTask,
  Pieces,
  RampTask,
  VideoEncoder,
} from "./protocol";
import { rampWavBytes, runKey } from "../../shared/timeline/rampRuns";
import type { RampRun, RunSlice } from "../../shared/timeline/rampRuns";
import {
  fragmentsStart,
  pieceAt,
  pieceRange,
  pieceSpans,
  proxySamplesFile,
} from "./pieces";
import { ownerMark } from "../unfinished";
import { startMediaWorker } from "./process";
import { writeMediaProbe } from "./probe";
import { probeNvenc } from "../hyperframes/nvenc";
import type { z } from "zod";

async function fingerprint(source: string) {
  const info = await stat(source, { bigint: true });
  if (!info.isFile()) throw new HttpError(400, "Choose a media file.");
  return mediaFingerprint(source, info);
}
type MediaResult = {
  key: string;
  info?: MediaTask["info"];
  artifact?: string;
  metadata?: z.infer<typeof FilmstripSchema>;
  /** An editing proxy's pieces, once they are planned. */
  pieces?: Pieces;
  state: Readonly<JobState>;
  job?: MediaJob;
};
/**
 * Pieces one FFmpeg run makes at most. The run lists their cuts as keyframe times in one
 * argument, which Linux caps at 128 KiB and Windows' whole command line at 32,767 characters;
 * a thousand cuts stay under 20 KB.
 */
const piecesPerRun = 1000;

/** An editing proxy made piece by piece, the pieces the preview asks for first. */
type ProxyWork = {
  pieces: Pieces;
  /** Where the pieces and the joined file are made, beside the cache entry. */
  directory: string;
  encoder?: VideoEncoder;
  done: Set<number>;
  encodedSeconds: number;
  /** Requests waiting for a piece, by index; `first` waits for any. */
  waiters: Map<
    number | "first",
    Set<ReturnType<typeof Promise.withResolvers<void>>>
  >;
  /** Requests waiting now, which keep this proxy ahead of the others. */
  waiting: number;
  /** When the preview last asked whether it is ready, by `performance.now()`. */
  polledAt: number;
  /** When a piece was last asked for, by request order. */
  askedAt: number;
  /** Where the encoder goes on when nothing is asked: after its last run. */
  cursor: number;
  run?: { next: number; end: number; stop(): void };
};
/** A filmstrip made a sheet at a time, the sheets the timeline asks for first. */
type FilmWork = {
  layout: Filmstrip;
  done: Set<number>;
  /** Tiles up to where the decoded video ends, which the probe can overstate. */
  end: number;
  /** Sheets asked for: when first, and when last polled, by `performance.now()`. */
  asked: Map<number, { at: number; polledAt: number }>;
};
export type GrowingRamp = {
  frames: number;
  hold: (until: AbortSignal) => void;
  read: (from: number, to: number, signal: AbortSignal) => Promise<Uint8Array>;
};

type MediaJob = {
  kind: MediaKind;
  sequence: number;
  machine: ReturnType<typeof createJobMachine>;
  run: () => Promise<void>;
  cancel?: () => void;
  retryAt?: number;
  work?: ProxyWork;
  film?: FilmWork;
  /** The PCM worker appends samples in playback order until this file is published. */
  partialPcm?: string;
  partialRamp?: {
    path: string;
    verify: () => Promise<void>;
    checked?: Promise<void>;
  };
  rampChanges?: EventTarget;
  rampReady?: Promise<boolean>;
  ready?: ReturnType<typeof Promise.withResolvers<boolean>>;
  /** A ramp run an export waits for: it goes ahead of the background passes. */
  foreground?: boolean;
  /**
   * An editing proxy of a video that plays without it: it is made alone, once no other pass is
   * left, and waits while the viewer plays.
   */
  spare?: boolean;
};
/**
 * A clip with no editing proxy shows no picture at all, so its proxy comes before strips. A
 * filmstrip takes seconds a sheet and a scrub proxy minutes, so strips go first.
 */
const priority = {
  frame: 0,
  probe: 1,
  peaks: 1,
  pieces: 1,
  proxy: 2,
  ramp: 2,
  sound: 2,
  copy: 2,
  pcm: 3,
  scrub: 3,
  filmstrip: 4,
  thumbnail: 5,
} satisfies Record<MediaKind, number>;
/**
 * The preview waits on this proxy: a request waits for one of its pieces, or the preview asked
 * whether it is ready within its polling interval.
 */
const wanted = (job: MediaJob) =>
  !!job.work &&
  (job.work.waiting > 0 || performance.now() - job.work.polledAt < 3000);
const SHARED_WORKERS = 2;
/**
 * Frames and the probes they wait on have their own workers, so a picture the viewer waits on
 * never queues behind a proxy or a filmstrip. Two keep a newest frame from waiting on a stale one.
 * Media thumbnails can run alongside a header read, but wait behind an actual
 * frame request and never take a frame's worker.
 */
const FRAME_WORKERS = 2;
const framed = (kind: MediaKind) =>
  kind === "frame" || kind === "probe" || kind === "thumbnail";
/** A sheet the timeline polled this recently is still on screen. */
const SHEET_POLL_MS = 3000;
/** A paint asks for the sheets it shows together, within this long of each other. */
const SHEET_VIEW_MS = 1000;
/** The first sheet of the latest view the timeline still polls, else the first not made. */
const nextSheet = (film: FilmWork, making: ReadonlyMap<number, unknown>) => {
  const now = performance.now();
  const open = film.layout.sheets.filter(
    ({ index, start }) =>
      !film.done.has(index) && !making.has(index) && start < film.end,
  );
  const polled = open.flatMap(({ index }) => {
    const ask = film.asked.get(index);
    return ask && now - ask.polledAt < SHEET_POLL_MS
      ? [{ index, at: ask.at }]
      : [];
  });
  const latest = Math.max(...polled.map(({ at }) => at));
  return (polled.find(({ at }) => at > latest - SHEET_VIEW_MS) ?? open[0])
    ?.index;
};
const background = (kind: MediaKind) =>
  kind === "filmstrip" || kind === "scrub" || kind === "ramp" || kind === "pcm";

export type MediaService = ReturnType<typeof createMediaService>;
export type SoundChecks = Map<string, true | (() => Promise<boolean>)>;
export type SoundOptions = {
  pins?: RampPins;
  soundChecks?: SoundChecks;
  /** The viewer can switch to the recording's copy on its next pause. */
  pending?: Promise<boolean>[];
};
// A linked MKV can keep playing the original while its copy is prepared.
export const canKeepSound = (
  path: string,
  format: "m4a" | "wav" | null | undefined,
) => format === null || (!!format && isMkvRecording(path));
export type RampPins = { hold(file: string): void; release(): void };
const RUNS = ".cutroom/cache/ramp-runs";
const rampPath = (key: string) => `${RUNS}/${key}.wav`;
const CACHE_KEEP_MS = 24 * 60 * 60 * 1000;
/** Room previews past the budget leave on the disk, for saves, history and an export. */
const DISK_ROOM = 5 * 2 ** 30;
/** About the most a frame of a 1080p editing proxy takes. */
const PROXY_FRAME_BYTES = 90_000;

export function createMediaService(
  options: {
    workerUrl?: URL;
    stopTimeoutMs?: number;
    failureTtlMs?: number;
    /** Bytes of previews each of a project's cache folders keeps. Recent ones stay even past it. */
    cacheBytes?: number;
    /** Free bytes on the disk that holds a cache folder. */
    freeBytes?: (cache: string) => Promise<number>;
    removeDirectory?: (directory: string) => Promise<void>;
    /** Whether NVENC works here; asked once, before the first editing proxy. */
    nvenc?: () => Promise<boolean>;
    /** Bytes of ramp audio runs a project keeps. Runs in use stay even past it. */
    rampRunBytes?: number;
    ffmpeg?: string;
  } = {},
) {
  const budget = process.env.CUTROOM_RAMP_CACHE_MB?.trim() || "1024";
  if (options.rampRunBytes === undefined && !(Number(budget) > 0))
    throw new Error(
      `CUTROOM_RAMP_CACHE_MB must be a positive number of MiB, not "${budget}".`,
    );
  const cacheBytes = options.cacheBytes ?? 10 * 2 ** 30;
  const freeBytes =
    options.freeBytes ??
    (async (cache: string) => {
      const { bavail, bsize } = await statfs(cache);
      return bavail * bsize;
    });
  const rampRunBytes = options.rampRunBytes ?? Number(budget) * 2 ** 20;
  /**
   * How many holders keep each ramp run file or sound copy folder: an open preview document or
   * a running export.
   */
  const pinned = new Map<string, number>();
  /** Projects whose last trim ended over budget, by run folder, so each says so once per crossing. */
  const overBudget = new Set<string>();
  let nvenc: Promise<boolean> | undefined;
  const fastestEncoder = async (): Promise<VideoEncoder> =>
    (await (nvenc ??= (options.nvenc ?? probeNvenc)())) ? "cuda" : "x264";
  const jobs = new Map<string, MediaJob>();
  const checking = new Map<string, Promise<string | null>>();
  // Nested projects can use the same recording, but each has its own sheets.
  const filmKey = (project: Project, key: string) => `${project.id}\0${key}`;
  const films = new Map<string, FilmWork>();
  const cpus = availableParallelism();
  const viewerLimit = cpus >= 4 ? 4 : 1;
  const thumbnailLimit = cpus >= 4 ? 2 : 1;
  const sheetLimit =
    process.platform === "win32" ? Math.max(1, Math.floor(cpus / 4)) : cpus;
  const previews = new Set<ReturnType<typeof startMediaWorker>>();
  let resume: ReturnType<typeof setTimeout> | undefined;
  const yieldToViewer = async (worker: ReturnType<typeof startMediaWorker>) => {
    previews.add(worker);
    try {
      if (resume) worker.pause(true);
      await worker.done;
    } finally {
      previews.delete(worker);
    }
  };
  /** Sheet decodes running across every strip. */
  let decoding = 0;
  const decoderWaiters: (() => void)[] = [];
  const decoder = async () => {
    if (decoding < sheetLimit) decoding++;
    else await new Promise<void>((resolve) => decoderWaiters.push(resolve));
  };
  const freeDecoder = () => {
    const next = decoderWaiters.shift();
    if (next) next();
    else decoding--;
  };
  const queue: MediaJob[] = [];
  const running = new Map<MediaJob, Promise<void>>();
  let lastFinished = -Infinity;
  const cleanupErrors: Error[] = [];
  let closing = false;
  let sequence = 0;
  let maintenance = Promise.resolve();
  /** Bytes each cache folder can take before it is measured again. */
  const roomLeft = new Map<string, number>();
  const entrySize = async (path: string) => {
    const files = await readdir(path).catch(() => []);
    const infos = await Promise.all(
      files.map((name) => stat(join(path, name)).catch(() => null)),
    );
    return infos.reduce((sum, info) => sum + (info?.size ?? 0), 0);
  };
  /**
   * Removes the least recently used artifacts once a folder is over its budget. Those used in the
   * last day stay even past it while the disk has room: a project whose footage needs more would
   * otherwise make the same strips, waveforms and proxies again without end.
   */
  const trimCache = (cache: string, current: string) => {
    const task = maintenance.then(async () => {
      const left = roomLeft.get(cache);
      if (left !== undefined) {
        const next = left - (await entrySize(current));
        roomLeft.set(cache, next);
        if (next >= 0) return;
      }
      const directories: { path: string; modified: number; size: number }[] =
        [];
      for (const entry of await readdir(cache, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name))
          continue;
        const path = join(cache, entry.name);
        const { mtimeMs: modified } = await stat(path);
        directories.push({ path, modified, size: await entrySize(path) });
      }
      directories.sort((a, b) => a.modified - b.modified);
      let total = directories.reduce((sum, { size }) => sum + size, 0);
      const inUse = Date.now() - CACHE_KEEP_MS;
      let free = total > cacheBytes ? await freeBytes(cache) : Infinity;
      for (const { path, modified, size } of directories) {
        if (total <= cacheBytes || (modified > inUse && free >= DISK_ROOM))
          break;
        if (path === current || jobs.has(path) || pinned.has(path)) continue;
        await removeDirectory(path);
        total -= size;
        free += size;
      }
      roomLeft.set(cache, cacheBytes - total);
    });
    maintenance = task.catch(() => {});
    return task;
  };
  /** The project's run folder, made if missing; refused if it or a folder above it is a link. */
  const runFolder = async (project: Project) => {
    await mkdirWithinProjectAsync(
      project.path,
      await projectStatePath(project, RUNS, true),
    );
    return projectStatePath(project, RUNS);
  };
  const covers = async (file: string, frames: number) => {
    const info = await lstat(file).catch(() => null);
    return !!info?.isFile() && info.size >= rampWavBytes(frames);
  };
  /** Remove the least recently used ramp runs until the project is under its budget. */
  const trimRuns = (runs: string) => {
    const task = maintenance.then(async () => {
      const files = await Promise.all(
        (await readdir(runs, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith(".wav"))
          .map(async (entry) => {
            const path = join(runs, entry.name);
            const info = await stat(path).catch(() => null);
            return info && { path, size: info.size, used: info.mtimeMs };
          }),
      );
      const present = files.filter((file) => file !== null);
      let total = present.reduce((sum, file) => sum + file.size, 0);
      if (total <= rampRunBytes) {
        overBudget.delete(runs);
        return;
      }
      present.sort((a, b) => a.used - b.used);
      for (const { path, size } of present) {
        if (total <= rampRunBytes) break;
        if (pinned.has(path)) continue;
        await rm(path, { force: true });
        total -= size;
      }
      if (total <= rampRunBytes) {
        overBudget.delete(runs);
        return;
      }
      if (overBudget.has(runs)) return;
      overBudget.add(runs);
      console.warn(
        `Ramp audio in use takes ${Math.ceil(total / 2 ** 20)} MB, over the ${Math.round(rampRunBytes / 2 ** 20)} MB budget. It stays until it is no longer used.`,
      );
    });
    maintenance = task.catch(() => {});
    return task;
  };
  const removeDirectory =
    options.removeDirectory ??
    ((directory: string) => rm(directory, { recursive: true, force: true }));
  // An export waits on its ramp runs before it can start, as the preview waits on a probe.
  const rank = (job: MediaJob) => (job.foreground ? 1 : priority[job.kind]);
  const pump = () => {
    // Live readers take turns. With only playlist polls, serve the newest request first.
    const askedAt = (job: MediaJob) =>
      job.work && !job.work.waiting && wanted(job) ? job.work.askedAt : -1;
    queue.sort(
      (a, b) =>
        Number(!!a.spare) - Number(!!b.spare) ||
        rank(a) - rank(b) ||
        Number(!!b.work?.waiting) - Number(!!a.work?.waiting) ||
        askedAt(b) - askedAt(a) ||
        (a.kind === "frame"
          ? b.sequence - a.sequence
          : a.sequence - b.sequence),
    );
    while (!closing && queue.length) {
      const active = [...running.keys()];
      const regular = active.filter(
        (job) => job.kind !== "filmstrip" && !framed(job.kind) && !job.spare,
      );
      // Live encodes can overlap on a multicore host. They share the proxy slot
      // so a probe or a sound request can still start immediately.
      const encoding = regular.filter(
        ({ work }) => work && work.done.size <= work.pieces.cuts.length,
      ).length;
      const strips = [...active, ...queue].some(
        (job) => job.kind === "filmstrip",
      );
      const decoding = active.filter((job) => framed(job.kind));
      const frames = decoding.filter((job) => job.kind !== "thumbnail").length;
      const index = queue.findIndex((job) => {
        // Strips share the sheet decoders rather than a slot, and hold the other background
        // passes back until they are made.
        if (job.kind === "filmstrip") return true;
        if (job.kind === "thumbnail")
          return (
            decoding.length - frames < thumbnailLimit &&
            !decoding.some((active) => active.kind === "frame")
          );
        if (job.spare)
          return !resume && !active.length && queue.every(({ spare }) => spare);
        if (framed(job.kind)) return frames < FRAME_WORKERS;
        if (regular.length >= SHARED_WORKERS + Math.max(0, encoding - 1))
          return false;
        // A shuttle needs its audio before it lets the paused previews resume.
        if (resume && job.kind === "pcm")
          return !regular.some(
            (other) => background(other.kind) && other.kind !== "scrub",
          );
        // Starting a job that would immediately give way just requeues it and
        // pumps again, starving the event loop.
        if (job.kind === "proxy") {
          const limit = job.work?.waiting ? viewerLimit : 1;
          return encoding < limit && !givesWay(job);
        }
        return (
          job.foreground ||
          !background(job.kind) ||
          (!strips && !regular.some((other) => background(other.kind)))
        );
      });
      if (index === -1) break;
      const job = queue.splice(index, 1)[0]!;
      // A proxy that gave way to another keeps its progress.
      job.machine.transition({
        status: "running",
        progress:
          job.machine.state.status === "running"
            ? job.machine.state.progress
            : 0,
      });
      const task = job.run().finally(() => {
        running.delete(job);
        lastFinished = performance.now();
        pump();
      });
      running.set(job, task);
    }
  };
  /** Lets the requests waiting for a piece, or for any piece, go on. */
  const settle = (work: ProxyWork, piece: number | "first", error?: Error) => {
    for (const waiter of work.waiters.get(piece) ?? [])
      if (error) waiter.reject(error);
      else waiter.resolve();
    work.waiters.delete(piece);
  };
  /** Pieces of finished or abandoned proxies, removed once nothing can be reading them. */
  const retiring = new Map<string, ReturnType<typeof setTimeout>>();
  const retire = (directory: string, delay = 30_000) => {
    clearTimeout(retiring.get(directory));
    retiring.set(
      directory,
      setTimeout(() => {
        retiring.delete(directory);
        removeDirectory(directory).catch((error: unknown) =>
          cleanupErrors.push(
            error instanceof Error ? error : new Error(String(error)),
          ),
        );
      }, delay),
    );
  };
  /**
   * The preview waits for a piece of this proxy, or for any piece: the piece is made next,
   * and this proxy takes the encoder from one nobody waits on.
   */
  const onItsWay = (work: ProxyWork, piece: number) =>
    !!work.run &&
    piece >= work.run.next &&
    piece <= work.run.next + 1 &&
    piece < work.run.end;
  /** Most recently requested missing piece that still has an active waiter. */
  const wantedPiece = (work: ProxyWork) => {
    let latest: number | undefined;
    for (const [key, waiters] of work.waiters)
      if (typeof key === "number" && waiters.size > 0 && !work.done.has(key))
        latest = key;
    return latest;
  };
  const demand = (job: MediaJob, piece?: number) => {
    const work = job.work!;
    work.askedAt = sequence++;
    if (piece !== undefined) {
      // Repeated seeks must not keep interrupting a piece another reader still needs.
      if (
        onItsWay(work, piece) ||
        (work.run &&
          (work.waiters.has("first") || work.waiters.has(work.run.next)))
      )
        return;
      work.run?.stop();
    }
    pump();
    if (running.has(job)) return;
    for (const other of running.keys()) {
      if (other.work?.run && givesWay(other)) {
        other.work.run.stop();
        break;
      }
    }
  };
  /** A piece cut from a finished proxy, for a preview that started on its pieces. */
  const extract = async (
    file: string,
    pieces: Pieces,
    piece: number,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    const ffmpeg = options.ffmpeg ?? Bun.which("ffmpeg");
    if (!ffmpeg)
      throw new HttpError(
        503,
        "FFmpeg and ffprobe are required for timeline media previews.",
      );
    const { from, to, audioFrom } = pieceRange(pieces, piece, piece + 1);
    const sound = pieces.audio === "aac";
    // Copying starts at the keyframe before the cut; the packets before it are the last piece's.
    const drop = (start = 0) => `noise=drop=lt(pts*tb\\,${start})`;
    const child = Bun.spawn(
      [
        ...[ffmpeg, "-nostdin", "-v", "error", "-copyts"],
        ...(from === undefined ? [] : ["-ss", String(from)]),
        ...["-i", file],
        ...(to === undefined ? [] : ["-to", String(to)]),
        ...["-map", "0:v:0", ...(sound ? ["-map", "0:a:0"] : [])],
        ...["-c", "copy", "-bsf:v", drop(from)],
        ...(sound ? ["-bsf:a", drop(audioFrom)] : []),
        ...["-avoid_negative_ts", "disabled", "-fflags", "+bitexact"],
        ...["-f", "mp4", "-movflags"],
        "+frag_keyframe+empty_moov+default_base_moof+frag_discont+skip_trailer",
        "pipe:1",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const abort = () => {
      child.kill();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) child.kill();
    try {
      const [bytes, errors, code] = await Promise.all([
        new Response(child.stdout).bytes(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      signal?.throwIfAborted();
      if (code !== 0)
        throw new Error(errors.trim() || `FFmpeg exited with code ${code}.`);
      return bytes;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  };
  const waitingReader = () =>
    queue.some((job) => !job.spare && job.work?.waiting);
  /** A waiting piece goes before a recent playlist poll, which goes before background work. */
  const givesWay = (job: MediaJob, rotate = false) => {
    if (job.spare) return queue.some((other) => !other.spare);
    if (job.work?.waiting && !rotate) return false;
    if (wanted(job)) return waitingReader();
    return queue.some((other) =>
      other.kind === "proxy"
        ? !other.spare && wanted(other)
        : !background(other.kind) && !framed(other.kind),
    );
  };
  const runProxy = async (
    job: MediaJob,
    work: ProxyWork,
    context: Pick<MediaTask, "source" | "ffmpeg" | "ffprobe" | "info"> & {
      identity: string;
      project: string;
      directory: string;
      cache: string;
    },
  ) => {
    const { machine } = job;
    const { pieces } = work;
    const spans = pieceSpans(pieces);
    // Build eight seconds of buffer per viewer first. Longer turns after that keep
    // FFmpeg running between consecutive requests, without blocking a cold seek.
    const opening = !work.done.size;
    const deadline = performance.now() + 1800;
    let stopped = false;
    const shouldYield = () => {
      const turnOver = opening
        ? work.done.size >= 2
        : work.done.size + 2 < spans.length && performance.now() >= deadline;
      return givesWay(job, stopped || turnOver);
    };
    const task = (proxy: MediaTask["proxy"]) =>
      startMediaWorker(
        {
          kind: "proxy",
          source: context.source,
          directory: work.directory,
          ffmpeg: context.ffmpeg,
          ffprobe: context.ffprobe,
          info: context.info,
          encoder: work.encoder,
          proxy,
        },
        options.workerUrl,
        options.stopTimeoutMs ?? 1000,
        (event) => {
          if (event.type !== "piece") return;
          work.done.add(event.index);
          work.encodedSeconds += spans[event.index]!.length;
          work.cursor = event.index + 1;
          if (work.run) work.run.next = event.index + 1;
          settle(work, event.index);
          settle(work, "first");
          if (machine.state.status === "running")
            machine.transition({
              status: "running",
              progress: (0.99 * work.encodedSeconds) / pieces.end,
            });
          const next = wantedPiece(work);
          if (
            work.run &&
            work.run.next < work.run.end &&
            (shouldYield() || (next !== undefined && !onItsWay(work, next)))
          )
            work.run.stop();
        },
      );
    let failure: string | undefined;
    try {
      if (work.encoder === undefined) {
        work.encoder = await fastestEncoder();
        // Pieces a crash or an earlier attempt left are not trusted.
        clearTimeout(retiring.get(work.directory));
        retiring.delete(work.directory);
        await removeDirectory(work.directory);
        await mkdirWithinProjectAsync(context.project, work.directory);
      }
      while (work.done.size < spans.length) {
        if (machine.state.status !== "running") return;
        if (shouldYield()) {
          job.sequence = sequence++;
          queue.push(job);
          return;
        }
        // The last still-waiting piece, else the next one on from the last run, so the pieces
        // after the playhead follow it.
        const missing = (index: number) => !work.done.has(index);
        const first =
          wantedPiece(work) ??
          [...spans.keys()].find(
            (index) => index >= work.cursor && missing(index),
          ) ??
          [...spans.keys()].find(missing)!;
        let end = first + 1;
        while (end < spans.length && end - first < piecesPerRun && missing(end))
          end++;
        if (opening && waitingReader())
          end = Math.min(end, first + 2 - work.done.size);
        stopped = false;
        const worker = task({ step: "encode", pieces, first, end });
        work.run = {
          next: first,
          end,
          stop() {
            stopped = true;
            worker.cancel();
          },
        };
        job.cancel = worker.cancel;
        try {
          await (job.spare ? yieldToViewer(worker) : worker.done);
        } catch (error) {
          if (stopped || machine.state.status !== "running") continue;
          // The GPU can lack a decoder for the video, and NVENC can still fail on a frame wider
          // than 4096 pixels or at the driver's session limit. Pieces from two encoders do not
          // join, so the next one makes them all again.
          if (work.encoder === "x264") throw error;
          work.encoder = work.encoder === "cuda" ? "nvenc" : "x264";
          work.done.clear();
          work.encodedSeconds = 0;
          await removeDirectory(work.directory);
          await mkdirWithinProjectAsync(context.project, work.directory);
        } finally {
          job.cancel = undefined;
          work.run = undefined;
        }
      }
      if (machine.state.status !== "running") return;
      // Joining the completed pieces no longer needs the video encoder.
      pump();
      const joining = task({ step: "join", pieces });
      job.cancel = joining.cancel;
      try {
        await joining.done;
      } finally {
        job.cancel = undefined;
      }
      if (machine.state.status !== "running") return;
      if ((await fingerprint(context.source)) !== context.identity)
        throw new Error(
          "The source media changed during preview generation. Request it again.",
        );
      await mkdirWithinProjectAsync(context.project, context.directory);
      await rename(
        join(work.directory, mediaArtifacts.proxy),
        join(context.directory, mediaArtifacts.proxy),
      );
      await trimCache(context.cache, context.directory);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      // A proxy that gave way is still queued, with its pieces.
      if (!queue.includes(job)) {
        if (machine.state.status === "cancelling")
          machine.transition({
            status: "cancelled",
            progress: machine.state.progress,
          });
        else if (failure)
          machine.transition({
            status: "failed",
            progress: machine.state.progress,
            error: failure,
          });
        else machine.transition({ status: "done", progress: 1 });
        const ended =
          machine.state.status === "done"
            ? undefined
            : new Error(
                machine.state.status === "failed"
                  ? machine.state.error
                  : "The editing proxy was cancelled.",
              );
        if (ended) work.done.clear();
        for (const piece of [...work.waiters.keys()])
          settle(work, piece, ended);
        if (machine.state.status === "failed")
          job.retryAt = Date.now() + (options.failureTtlMs ?? 30_000);
        else jobs.delete(context.directory);
        // A preview that started on the pieces may still ask for one, which the finished file
        // then answers; the pieces go once nothing can be reading them.
        retire(work.directory);
      }
    }
  };
  const request = async (
    project: Project,
    path: string,
    requested: MediaKind | { completedProbe: string },
    time = 0,
    ramp?: RampTask & { foreground?: boolean; expectedKey?: string },
    pins?: RampPins,
  ): Promise<MediaResult> => {
    const kind = typeof requested === "string" ? requested : "probe";
    if (closing)
      throw new HttpError(503, "The media service is shutting down.");
    const requestSequence = sequence++;
    const source = await projectPath(project, path);
    const identity = await fingerprint(source);
    const copyAudio = kind === "copy" && (await needsPlaybackCopy(source));
    let info: z.infer<typeof MediaProbeSchema> | undefined;
    let frame: number | undefined;
    if (kind !== "probe" && kind !== "ramp") {
      const probe = await request(project, path, "probe");
      if (!probe.artifact) return probe;
      info = MediaProbeSchema.parse(await Bun.file(probe.artifact).json());
      if ((kind === "peaks" || kind === "pcm") && !info.channels)
        throw new HttpError(422, "The media has no audio stream.");
      if (
        (kind === "filmstrip" ||
          kind === "scrub" ||
          kind === "proxy" ||
          kind === "pieces" ||
          (kind === "copy" && !copyAudio)) &&
        !info.video
      )
        throw new HttpError(422, "The media has no video stream.");
      if (
        (kind === "proxy" || kind === "pieces") &&
        !drawsFromProxy(info.video!)
      )
        throw new HttpError(422, "This video needs no editing proxy.");
      if (kind === "copy" && info.video) {
        const { codec, alpha, hdr } = info.video;
        if (codec !== "h264" || alpha || hdr)
          throw new HttpError(422, "This video needs no editing proxy.");
      }
      if (kind === "sound" && !info.soundCopy)
        throw new HttpError(422, "This media has no sound to copy.");
      if (kind === "frame" || kind === "thumbnail") {
        if (!info.video)
          throw new HttpError(422, "The media has no video stream.");
        const { fps, duration, start = 0, ffmpegOffset = 0 } = info.video;
        const videoStart = Math.max(0, start - ffmpegOffset);
        if (kind === "thumbnail") {
          time = videoStart + Math.min(0.1, Math.max(0, duration - 1 / fps));
        } else {
          frame = Math.floor(time * fps + 1e-7);
          time = frame / fps;
        }
        if (time >= videoStart + duration && duration > 0)
          throw new HttpError(400, "The frame time is outside the video.");
      }
    }
    let pieces: Pieces | undefined;
    if (kind === "proxy") {
      const plan = await request(project, path, "pieces");
      if (!plan.artifact) return plan;
      pieces = PiecesSchema.parse(await Bun.file(plan.artifact).json());
    }
    // Editing and scrub proxies count from FFmpeg's start, never below zero. Those made before counted
    // from a start FFmpeg 7 put on Matroska's priming, before zero: only those are made again.
    let variant: string | number = frame ?? "";
    if (ramp) variant = runKey(ramp);
    else if (copyAudio) variant = "with-audio";
    else if (
      (kind === "proxy" || kind === "pieces" || kind === "scrub") &&
      info?.video?.proxyOffset !== info?.video?.ffmpegOffset
    )
      variant = "clamped-start";
    else if (
      (kind === "pcm" || kind === "peaks") &&
      isMatroska(path) &&
      (!info?.soundCopy || info.soundCopy === "m4a")
    )
      variant = "recording-clock";
    else if (kind === "peaks" && needsSoundTime(source, info))
      variant = "media-time";
    if (info?.audioStream && (kind === "pieces" || kind === "proxy"))
      variant += `-audio-${info.audioStream}`;
    const key = mediaCacheKey(kind, identity, variant);
    if (typeof requested !== "string" && key !== requested.completedProbe)
      throw new HttpError(409, "The source changed during its probe.");
    if (ramp?.expectedKey && key !== ramp.expectedKey)
      throw new HttpError(404, "The ramp audio is no longer prepared.");
    const cachePath = mediaCacheFolder(kind);
    const cache = await projectStatePath(project, cachePath, true);
    await mkdirWithinProjectAsync(project.path, cache);
    // A run is one file in its own tier, kept within a byte budget rather than an entry count.
    // Its folder is app state: a link there is refused, so no write or removal leaves it.
    const runs = kind === "ramp" ? await runFolder(project) : "";
    const directory =
      kind === "ramp" ? join(runs, `${key}.wav`) : join(cache, key);
    pins?.hold(directory);
    const spare = kind === "proxy" && !makesProxy(info!.video!);
    const checkDirectory = async () => {
      const file = await projectPath(
        project,
        `${cachePath}/${key}/${mediaArtifacts[kind]}`,
      ).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      });
      if (file) return file;
      if (
        copyAudio &&
        (await freeBytes(cache)) < DISK_ROOM + (await stat(source)).size
      )
        throw new HttpError(
          503,
          "There is not enough free disk space for a playback copy.",
        );
      if (spare) {
        const { duration, fps } = info!.video!;
        // Its pieces and the file they are joined into exist side by side for a moment.
        const room = DISK_ROOM + 2 * duration * fps * PROXY_FRAME_BYTES;
        if ((await freeBytes(cache)) < room)
          throw new HttpError(
            503,
            "There is not enough free disk space to make an editing proxy.",
          );
      }
      return null;
    };

    let cached: string | null = null;
    if (kind === "ramp") {
      if (ramp && (await covers(directory, ramp.frames))) cached = directory;
    } else {
      // Share the lookup before the job starts, then follow the job through cache eviction.
      // A late miss after the worker has finished would start the same render again.
      const running = jobs.get(directory);
      if (!running || running.machine.state.status === "failed") {
        let check = checking.get(directory);
        if (!check) {
          check = checkDirectory().finally(() => checking.delete(directory));
          checking.set(directory, check);
        }
        cached = await check;
      }
    }
    if (cached) {
      if (ramp || cached === join(directory, mediaArtifacts[kind])) {
        const now = new Date();
        await utimes(directory, now, now).catch(() => {});
      }
      return {
        key,
        info,
        artifact: cached,
        metadata:
          kind === "filmstrip"
            ? FilmstripSchema.parse(await Bun.file(cached).json())
            : undefined,
        pieces,
        state: { status: "done", progress: 1 },
      };
    }
    if (typeof requested !== "string")
      throw new HttpError(409, "The completed probe is no longer available.");
    if (closing)
      throw new HttpError(503, "The media service is shutting down.");
    for (const [key, job] of jobs)
      if (job.retryAt !== undefined && job.retryAt <= Date.now())
        jobs.delete(key);
    const existing = jobs.get(directory);
    if (existing && ramp?.foreground && !existing.foreground) {
      existing.foreground = true;
      pump();
    }
    if (existing) {
      if (kind === "frame" && existing.machine.state.status === "queued")
        existing.sequence = Math.max(existing.sequence, requestSequence);
      return {
        key,
        pieces,
        info,
        metadata: existing.film?.layout,
        state: existing.machine.state,
        job: existing,
      };
    }
    const ffmpeg = Bun.which("ffmpeg");
    const ffprobe = Bun.which("ffprobe");
    if (!ffmpeg || !ffprobe)
      throw new HttpError(
        503,
        "FFmpeg and ffprobe are required for timeline media previews.",
      );
    const machine = createJobMachine();
    const job: MediaJob = {
      kind,
      spare,
      sequence: requestSequence,
      machine,
      ready:
        ramp || copyAudio || kind === "sound" || kind === "probe"
          ? Promise.withResolvers<boolean>()
          : undefined,
      foreground: ramp?.foreground,
      run: async () => {
        let scratch: string | undefined;
        let failure: string | undefined;
        let cleanupFailure: string | undefined;
        const verify = async () => {
          if ((await fingerprint(source)) !== identity)
            throw new Error(
              "The source media changed during preview generation. Request it again.",
            );
        };
        try {
          const made = (scratch = await mkdtemp(
            join(cache, `.media-${ownerMark()}-`),
          ));
          if (machine.state.status === "cancelling") return;
          if (kind === "pcm")
            job.partialPcm = join(
              cachePath,
              basename(made),
              mediaArtifacts.pcm,
            );
          if (kind === "ramp")
            job.partialRamp = {
              path: join(cachePath, basename(made), mediaArtifacts.ramp),
              verify,
            };
          // A strip runs a worker per sheet, several at once; cancelling stops them all.
          const cancels = new Set<() => void>();
          job.cancel = () => {
            for (const cancel of cancels) cancel();
          };
          const work = async (sheet?: number) => {
            let tiles = 0;
            // A file it cannot read goes to the worker without one, which says why it failed.
            const header =
              (kind === "probe" &&
                (await footageHeader(source).catch(() => null))) ||
              undefined;
            const encoder =
              kind === "scrub" ? await fastestEncoder() : undefined;
            if (machine.state.status !== "running") return tiles;
            // ffprobe already finished. Packaging its small header needs no new process.
            if (header && !options.workerUrl) {
              await writeMediaProbe(made, header);
              return tiles;
            }
            const worker = startMediaWorker(
              {
                kind,
                source,
                directory: made,
                ...(kind === "pieces" && { projectDir: project.path }),
                ffmpeg,
                ffprobe,
                header,
                ...(copyAudio && { copyAudio }),
                encoder,
                info,
                time,
                ramp: ramp && { run: ramp.run, frames: ramp.frames },
                sheet,
              },
              options.workerUrl,
              options.stopTimeoutMs ?? 1000,
              (event) => {
                if (event.type === "tiles") tiles = event.count;
                if (
                  event.type === "progress" &&
                  machine.state.status === "running"
                ) {
                  machine.transition({
                    status: "running",
                    progress: event.progress,
                  });
                  if (job.partialRamp) job.partialRamp.checked = undefined;
                  job.rampChanges?.dispatchEvent(new Event("change"));
                }
              },
            );
            cancels.add(worker.cancel);
            try {
              if (kind === "filmstrip" || kind === "scrub")
                await yieldToViewer(worker);
              else await worker.done;
              if (
                (kind === "frame" || kind === "thumbnail") &&
                !(await Bun.file(join(made, mediaArtifacts[kind])).exists())
              )
                throw new Error("No video frame exists at that time.");
            } finally {
              cancels.delete(worker.cancel);
            }
            return tiles;
          };
          const { film } = job;
          if (film) {
            // Each sheet is served from the cache entry as soon as it is made; the strip's
            // metadata, written last, marks the entry complete.
            await mkdirWithinProjectAsync(
              project.path,
              await projectStatePath(project, `${cachePath}/${key}`, true),
            );
            const making = new Map<number, Promise<void>>();
            let failed: unknown;
            const make = async (sheet: number) => {
              try {
                const tiles = await work(sheet);
                if (machine.state.status !== "running") return;
                const { start, count } = film.layout.sheets[sheet]!;
                if (tiles < count) film.end = Math.min(film.end, start + tiles);
                const name = `sprite-${sheet}.jpg`;
                if (tiles)
                  await rename(join(made, name), join(directory, name));
                film.done.add(sheet);
                machine.transition({
                  status: "running",
                  progress: film.done.size / film.layout.sheets.length,
                });
              } catch (error) {
                failed ??= error;
              } finally {
                making.delete(sheet);
                freeDecoder();
              }
            };
            for (;;) {
              // Strips being made share the decoders evenly.
              if (making.size >= Math.ceil(sheetLimit / films.size)) {
                await Promise.race(making.values());
                continue;
              }
              await decoder();
              const sheet =
                machine.state.status === "running" && failed === undefined
                  ? nextSheet(film, making)
                  : undefined;
              if (sheet !== undefined) {
                making.set(sheet, make(sheet));
                continue;
              }
              freeDecoder();
              if (!making.size) break;
              await Promise.race(making.values());
            }
            if (failed !== undefined) throw failed;
            if (machine.state.status !== "running") return;
            const { end, layout } = film;
            if (!end) throw new Error("The media has no decoded video frames.");
            // The probe can count a container's length for a shorter video stream.
            await writeFile(
              join(made, mediaArtifacts.filmstrip),
              JSON.stringify(
                end === layout.count
                  ? layout
                  : FilmstripSchema.parse({
                      ...layout,
                      count: end,
                      sheets: layout.sheets
                        .filter((sheet) => sheet.start < end)
                        .map((sheet) => ({
                          ...sheet,
                          count: Math.min(sheet.count, end - sheet.start),
                        })),
                    }),
              ),
            );
          } else await work();
          if (machine.state.status !== "running") return;
          await verify();
          if (machine.state.status !== "running") return;
          if (kind === "ramp") {
            // Resolved again: the folder may have been replaced while the run was made.
            if ((await runFolder(project)) !== runs)
              throw new Error("The ramp audio folder moved while it was made.");
            await rename(join(scratch, mediaArtifacts.ramp), directory);
            await removeDirectory(scratch);
            scratch = undefined;
            await trimRuns(runs);
          } else if (job.film) {
            await rename(
              join(scratch, mediaArtifacts.filmstrip),
              join(directory, mediaArtifacts.filmstrip),
            );
            await trimCache(cache, directory);
          } else {
            await rename(scratch, directory);
            scratch = undefined;
            await trimCache(cache, directory);
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        } finally {
          try {
            if (scratch) await removeDirectory(scratch);
          } catch (error) {
            cleanupFailure = `Media cleanup failed for ${scratch}: ${error instanceof Error ? error.message : String(error)}`;
            cleanupErrors.push(new Error(cleanupFailure));
          }
          if (cleanupFailure)
            machine.transition({
              status: "failed",
              progress: machine.state.progress,
              error: cleanupFailure,
            });
          else if (machine.state.status === "cancelling")
            machine.transition({
              status: "cancelled",
              progress: machine.state.progress,
            });
          else if (failure)
            machine.transition({
              status: "failed",
              progress: machine.state.progress,
              error: failure,
            });
          else machine.transition({ status: "done", progress: 1 });
          job.ready?.resolve(machine.state.status === "done");
          job.rampChanges?.dispatchEvent(new Event("change"));
          if (job.film) films.delete(filmKey(project, key));
          if (machine.state.status === "failed")
            job.retryAt = Date.now() + (options.failureTtlMs ?? 30_000);
          else jobs.delete(directory);
        }
      },
    };
    if (pieces) {
      const work: ProxyWork = {
        pieces,
        directory: join(cache, `.pieces-${ownerMark()}-${key}`),
        done: new Set(),
        encodedSeconds: 0,
        waiters: new Map(),
        waiting: 0,
        polledAt: -Infinity,
        askedAt: 0,
        cursor: 0,
      };
      job.work = work;
      job.run = () =>
        runProxy(job, work, {
          source,
          project: project.path,
          identity,
          info,
          ffmpeg,
          ffprobe,
          directory,
          cache,
        });
    }
    if (kind === "filmstrip" && info?.video) {
      const layout = filmstripLayout(info.video);
      job.film = {
        layout,
        done: new Set(),
        end: layout.count,
        asked: new Map(),
      };
      films.set(filmKey(project, key), job.film);
    }
    jobs.set(directory, job);
    queue.push(job);
    pump();
    return {
      key,
      pieces,
      info,
      metadata: job.film?.layout,
      state: machine.state,
      job,
    };
  };
  /** A video's job of this kind, started if it has none; null when the media has no such job. */
  const jobOf = (
    project: Project,
    path: string,
    kind: "probe" | "proxy" | "filmstrip",
  ) =>
    request(project, path, kind).catch((error: unknown) => {
      if (
        error instanceof HttpError &&
        (error.status === 422 || error.status === 404)
      )
        return null;
      throw error;
    });
  /** Pins for the ramp runs and sound copies one document or export uses, released together. */
  const rampPins = (): RampPins => {
    const held = new Set<string>();
    // Once released, a late request from the same document or export pins nothing.
    let released = false;
    return {
      hold(file) {
        if (released || held.has(file)) return;
        held.add(file);
        pinned.set(file, (pinned.get(file) ?? 0) + 1);
      },
      release() {
        released = true;
        for (const file of held) {
          const count = (pinned.get(file) ?? 1) - 1;
          if (count) pinned.set(file, count);
          else pinned.delete(file);
        }
        held.clear();
      },
    };
  };
  const streamRamp = (
    job: MediaJob,
    project: Project,
    key: string,
    frames: number,
    finished: Promise<boolean>,
  ): GrowingRamp => {
    const changes = (job.rampChanges ??= new EventTarget());
    return {
      frames,
      hold(until) {
        until.throwIfAborted();
        const pins = rampPins();
        pins.hold(join(project.path, rampPath(key)));
        until.addEventListener("abort", pins.release, { once: true });
      },
      async read(from, to, signal) {
        for (;;) {
          signal.throwIfAborted();
          const { status, progress } = job.machine.state;
          if (status !== "running" && status !== "queued") break;
          const available = rampWavBytes(Math.round(progress * frames));
          const partial = job.partialRamp;
          if (!partial || available <= from) {
            await once(changes, "change", { signal });
            continue;
          }
          // Share one source check per published block across listeners. The file can
          // change after the URL was planned but before FFmpeg opens the recording.
          await (partial.checked ??= partial.verify());
          signal.throwIfAborted();
          try {
            const path = await projectStatePath(project, partial.path);
            const bytes = await Bun.file(path)
              .slice(from, Math.min(to, available))
              .bytes();
            if (bytes.length) return bytes;
          } catch (error) {
            if (
              !isMissing(error) &&
              !(error instanceof HttpError && error.status === 404)
            )
              throw error;
          }
          // Publication can rename the working file between resolving and reading it.
          break;
        }
        if (!(await finished))
          throw new HttpError(404, "The ramp audio could not be prepared.");
        signal.throwIfAborted();
        const path = await projectStatePath(project, rampPath(key));
        return Bun.file(path).slice(from, to).bytes();
      },
    };
  };
  /**
   * A ramp run of a source file, built once per key. Holding it in `pins` first keeps it
   * from being evicted while the document or export that asked for it is open. An export, or
   * an active slice request rebuilding a missing run, asks in the foreground, ahead of
   * background passes.
   */
  const rampRun = async (
    project: Project,
    path: string,
    run: RampRun,
    frames: number,
    pins?: RampPins,
    foreground = false,
    expectedKey?: string,
  ) => {
    const ramp = { run, frames, foreground, expectedKey };
    const result = await request(project, path, "ramp", 0, ramp, pins);
    const job = result.job;
    let pending: Promise<boolean> | undefined;
    if (
      job?.ready &&
      (result.state.status === "queued" || result.state.status === "running")
    ) {
      // All ranges of the same run share one final coverage check, including abandoned seeks.
      pending = job.rampReady ??= job.ready.promise
        .then(async (made) => {
          if (!made) return false;
          const built = join(await runFolder(project), `${result.key}.wav`);
          return covers(built, frames);
        })
        .catch(() => false);
    }
    return {
      key: result.key,
      available: Boolean(result.artifact),
      pending,
      ...(pending &&
        foreground &&
        job && {
          progressive: streamRamp(job, project, result.key, frames, pending),
        }),
    };
  };
  const probeFormat = async ({ artifact }: MediaResult) => {
    if (!artifact) return undefined;
    const { soundCopy } = MediaInfoSchema.parse(
      await Bun.file(artifact).json(),
    );
    if (!soundCopy) return null;
    return soundCopy === "m4a" ? "m4a" : "wav";
  };
  return {
    request,
    /** Serve the same media clock in Source and the preview when Chromium skips the start. */
    async playbackCopy(project: Project, path: string) {
      const source = await projectPath(project, path);
      if (!(await needsPlaybackCopy(source))) return null;
      // A cold request can first return the probe job, then the copy job.
      let result = await request(project, path, "copy");
      for (const kind of ["probe", "copy"]) {
        if (result.job?.kind !== kind) continue;
        if (!(await result.job.ready?.promise)) break;
        result = await request(project, path, "copy");
      }
      if (!result.artifact)
        throw new HttpError(503, "The playback copy could not be prepared.");
      return result.artifact;
    },
    async soundFormat(project: Project, path: string) {
      return probeFormat(await request(project, path, "probe"));
    },
    rampRun,
    /** Resolve each recording once. A preview's distant clips don't need a worker until the browser asks for sound. */
    planRamps(project: Project) {
      const recordings = new Map<string, Promise<string>>();
      return async (source: string, slice: RunSlice, pins: RampPins) => {
        let identity = recordings.get(source);
        if (!identity) {
          identity = fingerprint(source);
          recordings.set(source, identity);
        }
        const key = mediaCacheKey("ramp", await identity, runKey(slice));
        pins.hold(join(project.path, rampPath(key)));
        return key;
      };
    },
    yieldToViewer,
    viewerActive() {
      if (closing || process.platform === "win32") return;
      if (resume) {
        resume.refresh();
        return;
      }
      for (const worker of previews) worker.pause(true);
      // A tab that closes or stops sending updates must not strand a paused encode.
      resume = setTimeout(() => {
        resume = undefined;
        for (const worker of previews) worker.pause(false);
        pump();
      }, 2000);
      pump();
    },
    /** Whether a media job ran at any time in the last `ms`. */
    workedWithin(ms: number) {
      return running.size > 0 || performance.now() - lastFinished < ms;
    },
    rampRunFile(project: Project, key: string) {
      return projectStatePath(project, rampPath(key));
    },
    /** Whether a run file holds `frames` settled samples. */
    rampRunCovers: covers,
    rampPins,
    /**
     * The requested piece's presentation times, with its neighbours at either boundary, and
     * whether the piece is made yet.
     */
    async proxySamples(project: Project, path: string, time: number) {
      const plan = await request(project, path, "pieces").catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 422) return null;
          throw error;
        },
      );
      if (!plan) return null;
      if (!plan.artifact)
        throw new HttpError(409, "The editing proxy is not planned yet.");
      const pieces = PiecesSchema.parse(await Bun.file(plan.artifact).json());
      const index = pieceAt(pieces, time);
      const file = Bun.file(
        await projectPath(
          project,
          `.cutroom/cache/${plan.key}/${proxySamplesFile}`,
        ),
      );
      const width = Float64Array.BYTES_PER_ELEMENT;
      const offsets = new Float64Array(
        await file.slice(index * width, (index + 2) * width).arrayBuffer(),
      );
      const header = pieces.cuts.length + 2;
      const first = header + Math.max(0, offsets[0]! - 1);
      const last = header + offsets[1]! + (index < pieces.cuts.length ? 1 : 0);
      const bytes = await file.slice(first * width, last * width).arrayBuffer();
      const proxy = await request(project, path, "proxy");
      return {
        from: pieces.cuts[index - 1] ?? null,
        to: pieces.cuts[index] ?? null,
        times: Array.from(new Float64Array(bytes)),
        made: !!proxy.artifact || !!proxy.job?.work?.done.has(index),
      };
    },
    /** A sheet's file, or undefined while its strip is still being made: asking puts it first. */
    async sprite(project: Project, key: string, sheet = 0) {
      const film = films.get(filmKey(project, key));
      if (film && sheet < film.layout.sheets.length && !film.done.has(sheet)) {
        const now = performance.now();
        const ask = film.asked.get(sheet);
        film.asked.set(sheet, {
          at: ask && now - ask.polledAt < SHEET_POLL_MS ? ask.at : now,
          polledAt: now,
        });
        return undefined;
      }
      return projectPath(project, `.cutroom/cache/${key}/sprite-${sheet}.jpg`);
    },
    scrub(project: Project, key: string) {
      return projectPath(
        project,
        `.cutroom/cache/${key}/${mediaArtifacts.scrub}`,
      );
    },
    /** The editing proxy job of a video that cannot play without one, started if it has none. */
    async proxyState(project: Project, path: string) {
      const probe = await jobOf(project, path, "probe");
      if (!probe?.artifact) return probe?.state ?? null;
      const { video } = MediaInfoSchema.parse(
        await Bun.file(probe.artifact).json(),
      );
      if (!video || !makesProxy(video)) return null;
      return (await jobOf(project, path, "proxy"))?.state ?? null;
    },
    /** A video's filmstrip job, started if it has none: done once every sheet is made. */
    filmstripState: async (project: Project, path: string) =>
      (await jobOf(project, path, "filmstrip"))?.state ?? null,
    /**
     * A video's sound alone, for the preview's `<audio>`, which asking starts: the copy's format,
     * and its file once made. Null until the video is probed, and for media whose sound it does
     * not copy. `pins` keep the copy through cache eviction.
     */
    async sound(
      project: Project,
      path: string,
      { pins, soundChecks, pending }: SoundOptions = {},
    ) {
      const probe = await request(project, path, "probe");
      const format = await probeFormat(probe);
      if (canKeepSound(path, format)) soundChecks?.set(path, true);
      const copy = () => request(project, path, "sound", 0, undefined, pins);
      // The viewer may open before the first probe finishes. A replacement file
      // belongs to a new preview, so only follow the probe we actually saw.
      if (!format) {
        const { key, job, state } = probe;
        if (!job || (state.status !== "queued" && state.status !== "running"))
          return null;
        const checked = async () =>
          probeFormat(await request(project, path, { completedProbe: key }));
        soundChecks?.set(
          path,
          async () =>
            job.machine.state.status === "done" &&
            canKeepSound(path, await checked()),
        );
        if (pending && isMkvRecording(path) && job.ready)
          pending.push(
            job.ready.promise
              .then(async (done) => {
                if (!done || !(await checked())) return false;
                const result = await copy();
                return (
                  !!result.artifact || (result.job?.ready?.promise ?? false)
                );
              })
              .catch((error: unknown) => {
                if (!(error instanceof HttpError && error.status === 409))
                  console.warn(
                    "Could not prepare the recording's sound:",
                    error,
                  );
                return false;
              }),
          );
        return null;
      }
      const { artifact, state, job } = await copy();
      if (isMkvRecording(path) && job?.ready) pending?.push(job.ready.promise);
      return { format, artifact: artifact ?? null, state };
    },
    /** A video's editing proxy as the preview asks for it, which marks it as waited on. */
    async proxyPoll(project: Project, path: string) {
      const result = await request(project, path, "proxy");
      if (result.job?.work && !result.artifact) {
        result.job.work.polledAt = performance.now();
        demand(result.job);
      }
      return result;
    },
    /**
     * One piece of a video's editing proxy, or the header every piece shares, for the preview's
     * playlist: made next if it is not made yet, and cut from the finished file once that
     * exists. Null for a video that needs no proxy.
     */
    async proxyPiece(
      project: Project,
      path: string,
      piece: number | "init",
      signal: AbortSignal,
    ): Promise<Blob | null> {
      const result = await request(project, path, "proxy").catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 422) return null;
          throw error;
        },
      );
      if (!result) return null;
      const { pieces, job } = result;
      if (!pieces)
        throw new HttpError(409, "The editing proxy is not planned yet.");
      if (piece !== "init" && piece > pieces.cuts.length)
        throw new HttpError(404, "The editing proxy has no such piece.");
      if (result.artifact) {
        const bytes = await extract(
          result.artifact,
          pieces,
          piece === "init" ? 0 : piece,
          signal,
        );
        const start = fragmentsStart(bytes);
        return new Blob([
          piece === "init" ? bytes.subarray(0, start) : bytes.subarray(start),
        ]);
      }
      const work = job?.work;
      if (!work || result.state.status === "failed")
        throw new HttpError(
          422,
          result.state.status === "failed"
            ? result.state.error
            : "The editing proxy is not being made.",
        );
      const made = () =>
        piece === "init" ? work.done.size > 0 : work.done.has(piece);
      if (!made()) {
        if (signal.aborted) throw signal.reason;
        const waiter = Promise.withResolvers<void>();
        const key = piece === "init" ? "first" : piece;
        const waiters = work.waiters.get(key) ?? new Set();
        // Move the demanded piece to the end so Map order tracks demand recency.
        work.waiters.delete(key);
        work.waiters.set(key, waiters.add(waiter));
        const abort = () => waiter.reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        work.waiting++;
        try {
          demand(job, piece === "init" ? undefined : piece);
          await waiter.promise;
        } finally {
          work.waiting--;
          waiters.delete(waiter);
          if (!waiters.size) work.waiters.delete(key);
          signal.removeEventListener("abort", abort);
          if (
            signal.aborted &&
            (job.machine.state.status === "running" ||
              job.machine.state.status === "queued")
          ) {
            const next = wantedPiece(work);
            if (next !== undefined) demand(job, next);
            else if (givesWay(job)) work.run?.stop();
          }
        }
      }
      return Bun.file(
        join(
          work.directory,
          "pieces",
          `${piece === "init" ? "init" : piece}.mp4`,
        ),
      );
    },
    async dispose() {
      closing = true;
      clearTimeout(resume);
      for (const job of jobs.values()) {
        if (
          job.machine.state.status !== "queued" &&
          job.machine.state.status !== "running"
        )
          continue;
        job.machine.transition({
          status: "cancelling",
          progress: job.machine.state.progress,
        });
        job.cancel?.();
      }
      for (const job of queue.splice(0)) {
        job.machine.transition({
          status: "cancelled",
          progress: job.machine.state.progress,
        });
        job.ready?.resolve(false);
        job.rampChanges?.dispatchEvent(new Event("change"));
        if (!job.work) continue;
        for (const piece of [...job.work.waiters.keys()])
          settle(
            job.work,
            piece,
            new Error("The editing proxy was cancelled."),
          );
        retire(job.work.directory, 0);
      }
      await Promise.all([...running.values()]);
      await Promise.all(
        [...retiring].map(([directory, timer]) => {
          clearTimeout(timer);
          retiring.delete(directory);
          return removeDirectory(directory).catch((error: unknown) =>
            cleanupErrors.push(
              error instanceof Error ? error : new Error(String(error)),
            ),
          );
        }),
      );
      if (cleanupErrors.length)
        throw new AggregateError(
          cleanupErrors,
          "Media cancellation cleanup failed.",
        );
    },
  };
}
