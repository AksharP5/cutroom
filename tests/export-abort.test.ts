import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  extractMediaMetadata,
  runFfmpeg,
} from "@hyperframes/engine";
import type { runAudioStage } from "@hyperframes/producer";
import { exportDirect } from "../src/server/hyperframes/directExport";
import type { DirectPlan } from "../src/server/hyperframes/directSchema";
import { ExportStageError } from "../src/server/hyperframes/renderFailure";
import { sourcePictures } from "../src/server/media/pictureIndex";

const fps = { num: 30, den: 1 };
type AudioStage = typeof runAudioStage;
type AudioStageInput = Parameters<AudioStage>[0];
type AudioStageResult = Awaited<ReturnType<AudioStage>>;

const audioStage = (
  fn: (input: AudioStageInput) => Promise<AudioStageResult>,
): AudioStage => fn;

async function makeSource(dir: string, size: string, durationSeconds: number) {
  const path = join(dir, `source-${size}-${durationSeconds}s.mp4`);
  const child = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${size}:rate=30:duration=${durationSeconds}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-y",
      path,
    ],
    { stderr: "pipe" },
  );
  if ((await child.exited) !== 0)
    throw new Error(await new Response(child.stderr).text());
  const metadata = await extractMediaMetadata(path);
  const index = await sourcePictures(path);
  if (!index) throw new Error("The generated source has no picture index.");
  return { path, metadata, source: index };
}

function makePlan(width: number, height: number, frames: number): DirectPlan {
  return {
    width,
    height,
    durationFrames: frames,
    frames: { start: 0, end: frames },
    segments: [],
  };
}

function makePiece(
  src: Awaited<ReturnType<typeof makeSource>>,
  frames: number,
  overlays?: string[],
) {
  return {
    kind: "source" as const,
    src: "source.mp4",
    path: src.path,
    video: { metadata: src.metadata, source: src.source },
    cubes: [],
    adjustmentCubes: [],
    overTitleCubes: [],
    start: 0,
    end: frames,
    mediaStart: 0,
    ...(overlays && { overlays }),
  };
}

/** Tracks active "abort" listeners registered on `signal`. */
function trackAbortListeners(signal: AbortSignal) {
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  const wrappers = new Map<
    EventListenerOrEventListenerObject,
    EventListenerOrEventListenerObject
  >();

  signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort" && listener) {
      const once = typeof options === "object" && options?.once;
      const registered: EventListenerOrEventListenerObject = once
        ? (event) => {
            wrappers.delete(listener);
            if (typeof listener === "function") listener(event);
            else listener.handleEvent(event);
          }
        : listener;
      wrappers.set(listener, registered);
      origAdd(type, registered, options);
      return;
    }
    origAdd(type, listener as EventListenerOrEventListenerObject, options);
  }) as typeof signal.addEventListener;

  signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort" && listener) {
      const registered = wrappers.get(listener) ?? listener;
      wrappers.delete(listener);
      origRemove(type, registered, options);
      return;
    }
    origRemove(type, listener as EventListenerOrEventListenerObject, options);
  }) as typeof signal.removeEventListener;

  return () => wrappers.size;
}

/** Resolves after `ms`, or rejects immediately when `signal` aborts. */
function waitAbortable(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

test.skipIf(!Bun.which("ffmpeg"))(
  "an early audio rejection or audioError aborts video encoding fast and surfaces the real audio error",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-abort-audio-"));
    try {
      const src = await makeSource(root, "320x180", 1);
      const plan = makePlan(320, 180, 30);

      // 1. Audio rejects while a titled video part is blocked on a 5-second title capture.
      {
        const workDir = join(root, "reject-titled");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        const activeListeners = trackAbortListeners(ac.signal);
        const start = performance.now();
        let caught: unknown;
        try {
          await exportDirect({
            plan,
            pieces: [makePiece(src, 30, ["title-1"])],
            workDir,
            fps,
            quality: "standard",
            gpu: false,
            engineConfig: DEFAULT_CONFIG,
            titles: Bun.sleep(5_000).then(() => []),
            signal: ac.signal,
            html: "<html><body></body></html>",
            projectDir: root,
            outputPath: join(root, "out-1.mp4"),
            collectAudio: () => [],
            progress: () => {},
            audioStage: audioStage(async () => {
              throw new Error("corrupt audio stream");
            }),
          });
        } catch (error) {
          caught = error;
        }
        const elapsed = performance.now() - start;
        expect(elapsed).toBeLessThan(200);
        expect(caught).toBeInstanceOf(ExportStageError);
        const stageError = caught as ExportStageError;
        expect(stageError.stage).toBe("process_audio");
        expect(stageError.message).toBe("corrupt audio stream");
        expect(activeListeners()).toBe(0);
      }

      // 2. Audio resolves with { hasAudio: false, audioError } while video would wait 5s.
      {
        const workDir = join(root, "audio-error-result");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        const activeListeners = trackAbortListeners(ac.signal);
        const start = performance.now();
        let caught: unknown;
        try {
          await exportDirect({
            plan,
            pieces: [makePiece(src, 30, ["title-1"])],
            workDir,
            fps,
            quality: "standard",
            gpu: false,
            engineConfig: DEFAULT_CONFIG,
            titles: Bun.sleep(5_000).then(() => []),
            signal: ac.signal,
            html: "<html><body></body></html>",
            projectDir: root,
            outputPath: join(root, "out-2.mp4"),
            collectAudio: () => [],
            progress: () => {},
            audioStage: audioStage(async (stage) => ({
              audioOutputPath: join(stage.workDir, "mixed.m4a"),
              hasAudio: false,
              audioProcessMs: 5,
              audioError: "invalid audio filter graph",
            })),
          });
        } catch (error) {
          caught = error;
        }
        const elapsed = performance.now() - start;
        expect(elapsed).toBeLessThan(200);
        expect(caught).toBeInstanceOf(ExportStageError);
        const stageError = caught as ExportStageError;
        expect(stageError.stage).toBe("process_audio");
        expect(stageError.message).toBe("invalid audio filter graph");
        expect(activeListeners()).toBe(0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "an early video failure aborts the audio sibling immediately and surfaces the real video error",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-abort-video-"));
    try {
      const src = await makeSource(root, "320x180", 1);
      const plan = makePlan(320, 180, 30);
      const badPiece = {
        ...makePiece(src, 30),
        path: join(root, "missing-video.mp4"),
      };

      // 1. Fast-fail against a long abortable audio stage (< 200ms).
      {
        const workDir = join(root, "video-fails-fast");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        const activeListeners = trackAbortListeners(ac.signal);
        let audioAborted = false;
        const start = performance.now();
        let caught: unknown;
        try {
          await exportDirect({
            plan,
            pieces: [badPiece],
            workDir,
            fps,
            quality: "standard",
            gpu: false,
            engineConfig: DEFAULT_CONFIG,
            signal: ac.signal,
            html: "<html><body></body></html>",
            projectDir: root,
            outputPath: join(root, "out-video-fast.mp4"),
            collectAudio: () => [],
            progress: () => {},
            audioStage: audioStage(async (stage) => {
              stage.abortSignal?.addEventListener(
                "abort",
                () => {
                  audioAborted = true;
                },
                { once: true },
              );
              await waitAbortable(5_000, stage.abortSignal);
              return {
                audioOutputPath: join(stage.workDir, "mixed.m4a"),
                hasAudio: true,
                audioProcessMs: 5_000,
              };
            }),
          });
        } catch (error) {
          caught = error;
        }
        const elapsed = performance.now() - start;
        expect(audioAborted).toBe(true);
        expect(elapsed).toBeLessThan(200);
        expect(caught).toBeInstanceOf(ExportStageError);
        const stageError = caught as ExportStageError;
        expect(stageError.stage).toBe("encode");
        expect(stageError.message).toContain("Encoding from the source failed");
        expect(activeListeners()).toBe(0);
      }

      // 2. Real spawned FFmpeg audio sibling (5s) terminates early on video failure.
      {
        const workDir = join(root, "video-fails-ffmpeg");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        let audioAborted = false;
        let audioTermination: string | undefined;
        const start = performance.now();
        let caught: unknown;
        try {
          await exportDirect({
            plan,
            pieces: [badPiece],
            workDir,
            fps,
            quality: "standard",
            gpu: false,
            engineConfig: DEFAULT_CONFIG,
            signal: ac.signal,
            html: "<html><body></body></html>",
            projectDir: root,
            outputPath: join(root, "out-video-ffmpeg.mp4"),
            collectAudio: () => [],
            progress: () => {},
            audioStage: audioStage(async (stage) => {
              stage.abortSignal?.addEventListener(
                "abort",
                () => {
                  audioAborted = true;
                },
                { once: true },
              );
              const res = await runFfmpeg(
                [
                  "-re",
                  "-f",
                  "lavfi",
                  "-i",
                  "sine=frequency=440:duration=5",
                  "-c:a",
                  "aac",
                  "-y",
                  join(stage.workDir, "slow-audio.m4a"),
                ],
                { signal: stage.abortSignal },
              );
              audioTermination = res.terminationReason;
              stage.assertNotAborted();
              return {
                audioOutputPath: join(stage.workDir, "slow-audio.m4a"),
                hasAudio: res.success,
                audioProcessMs: res.durationMs,
              };
            }),
          });
        } catch (error) {
          caught = error;
        }
        const elapsed = performance.now() - start;
        expect(audioAborted).toBe(true);
        expect(audioTermination).toBe("abort");
        expect(elapsed).toBeLessThan(2_500);
        expect(caught).toBeInstanceOf(ExportStageError);
        const stageError = caught as ExportStageError;
        expect(stageError.stage).toBe("encode");
        expect(stageError.message).toContain("Encoding from the source failed");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "mid-encode audio failure terminates real video FFmpeg, cleans partial part files, and reports the audio error",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-abort-mid-"));
    try {
      // 10s 1080p clip takes several seconds to encode with libx264; aborting at 50ms kills it early.
      const src = await makeSource(root, "1920x1080", 8);
      const plan = makePlan(1920, 1080, 240);
      const workDir = join(root, "mid-encode");
      await mkdir(workDir, { recursive: true });
      const ac = new AbortController();
      const activeListeners = trackAbortListeners(ac.signal);
      const start = performance.now();
      let caught: unknown;
      try {
        await exportDirect({
          plan,
          pieces: [makePiece(src, 240)],
          workDir,
          fps,
          quality: "high",
          gpu: false,
          engineConfig: DEFAULT_CONFIG,
          signal: ac.signal,
          html: "<html><body></body></html>",
          projectDir: root,
          outputPath: join(root, "out-mid.mp4"),
          collectAudio: () => [],
          progress: () => {},
          audioStage: audioStage(async () => {
            await Bun.sleep(50);
            throw new Error("bad audio filter");
          }),
        });
      } catch (error) {
        caught = error;
      }
      const elapsed = performance.now() - start;
      expect(caught).toBeInstanceOf(ExportStageError);
      const stageError = caught as ExportStageError;
      expect(stageError.stage).toBe("process_audio");
      expect(stageError.message).toBe("bad audio filter");
      // Aborted encode removes its partial part output instead of leaving a truncated MP4 behind.
      const partFiles = await readdir(join(workDir, "parts")).catch(() => []);
      expect(partFiles).toEqual([]);
      expect(elapsed).toBeLessThan(3_000);
      expect(activeListeners()).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "external abort cancels both siblings, preserves external abort reason, and leaks no abort listeners",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-abort-external-"));
    try {
      const src = await makeSource(root, "320x180", 1);
      const plan = makePlan(320, 180, 30);

      // 1. External abort stops both video (waiting on titles) and audio cleanly.
      {
        const workDir = join(root, "external");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        const activeListeners = trackAbortListeners(ac.signal);
        const externalReason = new DOMException(
          "User cancelled export",
          "AbortError",
        );
        let audioAborted = false;
        const start = performance.now();
        setTimeout(() => ac.abort(externalReason), 30);
        let caught: unknown;
        try {
          await exportDirect({
            plan,
            pieces: [makePiece(src, 30, ["title-1"])],
            workDir,
            fps,
            quality: "standard",
            gpu: false,
            engineConfig: DEFAULT_CONFIG,
            titles: Bun.sleep(5_000).then(() => []),
            signal: ac.signal,
            html: "<html><body></body></html>",
            projectDir: root,
            outputPath: join(root, "out-external.mp4"),
            collectAudio: () => [],
            progress: () => {},
            audioStage: audioStage(async (stage) => {
              stage.abortSignal?.addEventListener(
                "abort",
                () => {
                  audioAborted = true;
                },
                { once: true },
              );
              await waitAbortable(5_000, stage.abortSignal);
              return {
                audioOutputPath: join(stage.workDir, "mixed.m4a"),
                hasAudio: true,
                audioProcessMs: 5_000,
              };
            }),
          });
        } catch (error) {
          caught = error;
        }
        const elapsed = performance.now() - start;
        expect(audioAborted).toBe(true);
        expect(elapsed).toBeLessThan(200);
        expect(caught).toBe(externalReason);
        expect(caught).not.toBeInstanceOf(ExportStageError);
        expect(activeListeners()).toBe(0);
      }

      // 2. Normal completion also removes every abort listener from the caller's signal.
      {
        const workDir = join(root, "success");
        await mkdir(workDir, { recursive: true });
        const ac = new AbortController();
        const activeListeners = trackAbortListeners(ac.signal);
        await exportDirect({
          plan,
          pieces: [makePiece(src, 30)],
          workDir,
          fps,
          quality: "draft",
          gpu: false,
          engineConfig: DEFAULT_CONFIG,
          signal: ac.signal,
          html: "<html><body></body></html>",
          projectDir: root,
          outputPath: join(root, "out-success.mp4"),
          collectAudio: () => [],
          progress: () => {},
          audioStage: audioStage(async (stage) => ({
            audioOutputPath: join(stage.workDir, "mixed.m4a"),
            hasAudio: false,
            audioProcessMs: 1,
          })),
        });
        expect(activeListeners()).toBe(0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg")).each(["before", "during"] as const)(
  "a title failure %s the mix stops the export and preserves the error",
  async (when) => {
    const root = await mkdtemp(join(tmpdir(), "export-abort-titles-"));
    try {
      const src = await makeSource(root, "320x180", 1);
      const plan = makePlan(320, 180, 30);
      const workDir = join(root, "titles-reject");
      await mkdir(workDir, { recursive: true });
      const ac = new AbortController();
      const activeListeners = trackAbortListeners(ac.signal);
      const titles = Promise.withResolvers<never>();
      const crash = new Error("overlay browser crashed");
      let audioStarted = false;
      let audioAborted = false;
      if (when === "before") titles.reject(crash);
      let caught: unknown;
      try {
        await exportDirect({
          plan,
          pieces: [makePiece(src, 30, ["title-1"])],
          workDir,
          fps,
          quality: "standard",
          gpu: false,
          engineConfig: DEFAULT_CONFIG,
          titles: titles.promise,
          signal: ac.signal,
          html: "<html><body></body></html>",
          projectDir: root,
          outputPath: join(root, "out-titles.mp4"),
          collectAudio: () => [],
          progress: () => {},
          audioStage: audioStage(async (stage) => {
            audioStarted = true;
            stage.abortSignal?.addEventListener(
              "abort",
              () => {
                audioAborted = true;
              },
              { once: true },
            );
            titles.reject(crash);
            await waitAbortable(5_000, stage.abortSignal);
            return {
              audioOutputPath: join(stage.workDir, "mixed.m4a"),
              hasAudio: true,
              audioProcessMs: 5_000,
            };
          }),
        });
      } catch (error) {
        caught = error;
      }
      expect(audioStarted).toBe(when === "during");
      expect(audioAborted).toBe(when === "during");
      expect(caught).toBeInstanceOf(ExportStageError);
      const stageError = caught as ExportStageError;
      expect(stageError.stage).toBe("encode");
      expect(stageError.message).toBe("overlay browser crashed");
      expect(activeListeners()).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
