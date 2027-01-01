import {
  copyFile,
  mkdir,
  readFile,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { decodedUrlPath } from "@hyperframes/parsers/asset-paths";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  registerRenderIsolation,
  spliceSourceParts,
} from "./renderIsolation.ts";
import { adjustmentSources } from "./adjustmentCapture.ts";
import { projectPath } from "../projects/path.ts";
import { DirectPlanSchema, foregroundSpans } from "./directSchema.ts";
import type { TitleLayer, VideoEncoder } from "./directExport.ts";
import { PARALLEL_ENCODES, planSourceParts } from "./exportMemory.ts";
import { NVENC, NvencError, nvencReason, type NvencSettings } from "./nvenc.ts";
import {
  ExportFormatSchema,
  ExportLoudnessSchema,
  ExportQualitySchema,
  ExportRangeSchema,
  GifLoopSchema,
} from "../../shared/export.ts";
import type {
  RenderHost,
  RenderProgress,
} from "@hyperframes/engine/render-host";
import type { ExportDeliveryGain } from "../../shared/export.ts";
import { FpsSchema } from "../../shared/timeline/schema.ts";
import { sampleGridAudio } from "./audioClock.ts";
import { diskFull, ExportRefusal, ExportStageError } from "./renderFailure.ts";
import { lockFrameCache } from "./renderCache.ts";
import { losslessFrames } from "./pngFrameBytes.ts";
import { mountRenderSources } from "./renderPaths.ts";
import { workerAbort } from "../workerAbort.ts";

// Without a usable GPU, pages that need WebGPU draw it on the CPU instead of ending the export.
process.env.PRODUCER_ALLOW_SOFTWARE_WEBGPU ??= "true";

const Input = z.object({
  projectDir: z.string(),
  originalDir: z.string().optional(),
  outputPath: z.string(),
  options: z.looseObject({
    fps: FpsSchema,
    format: ExportFormatSchema.exclude(["wav"]),
    quality: ExportQualitySchema,
    entryFile: z.string().optional(),
  }),
  sources: z.record(z.string(), z.string()).default({}),
  holds: z.array(z.int().nonnegative()).optional(),
  /** Ramp audio runs the server prepared, by `runId`. */
  rampRuns: z.record(z.string(), z.string()).default({}),
  range: ExportRangeSchema.nullish(),
  loudness: ExportLoudnessSchema.optional(),
  gifTransparent: z.boolean().default(false),
  scopedMedia: z.boolean().default(false),
  scratchDir: z.string(),
  frameCacheDir: z.string().optional(),
  /** Free disk for lossless frames, in place of the frame cache drive's. */
  freeBytes: z.number().nonnegative().optional(),
  /** Frames drawn from the sources, and frames captured beside them, encode with NVENC, which the server's probe found working. */
  gpu: z.boolean(),
  /** The server's plan to draw every frame from the sources. The worker still checks each source. */
  direct: z
    .object({
      plan: DirectPlanSchema,
      html: z.string(),
      /** What the source parts are budgeted against, and what captures beside them. */
      memory: z.object({
        available: z.number(),
        total: z.number(),
        closableWindow: z.boolean().optional(),
        threads: z.int().positive(),
        decodeThreads: z.int().positive(),
        beside: z.number(),
      }),
      /** The entry document with idle video sources detached. */
      captureSource: z.string().optional(),
      layers: z
        .object({
          documents: z.record(z.string(), z.string()),
          /** The frames each overlay changes on, and the sources it draws them from. */
          holds: z
            .record(
              z.string(),
              z.object({
                sources: z.record(z.string(), z.string()).optional(),
                holds: z.array(z.int().nonnegative()),
              }),
            )
            .optional(),
          browsers: z.int().positive(),
          /** Browsers that draw scenes without video at once, shared between the scenes. */
          sceneBrowsers: z.int().positive(),
          /** Memory allows capturing them while the footage encodes. */
          overlap: z.boolean().default(false),
        })
        .optional(),
      captureBrowsers: z.int().positive().optional(),
      /** Source encoders at once. */
      captureEncoders: z.int().positive().optional(),
      /** Memory is too short for both at once: the source parts encode before the browsers start. */
      encodeFirst: z.boolean().default(false),
      /** Why frame capture would not fit in memory; a fallback fails with it instead of starting. */
      captureRefusal: z.string().optional(),
    })
    .optional(),
});
class TitleCaptureError extends Error {
  constructor(overlay: string, cause: unknown) {
    super(`Could not capture "${overlay}" on a transparent layer`, { cause });
  }
}
const abort = workerAbort();
const send = (event: unknown) =>
  process.stdout.write(`CUTROOM_RENDER:${JSON.stringify(event)}\n`);
const progress = (job: RenderProgress) => {
  send({
    type: "progress",
    progress: job.progress,
    stage: job.currentStage,
    stageProgress: job.stageProgress,
  });
};

const OverlayBatchInput = z.object({
  overlayBatch: z.object({
    projectDir: z.string(),
    entryFile: z.string(),
    fps: FpsSchema,
    browsers: z.int().positive(),
    scratchDir: z.string(),
    overlays: z.array(
      z.object({
        index: z.int().nonnegative(),
        overlay: z.string(),
        html: z.string(),
        sources: z.record(z.string(), z.string()).default({}),
        holds: z.array(z.int().nonnegative()).optional(),
        contained: z.boolean(),
        start: z.int().nonnegative(),
        end: z.int().nonnegative(),
        outputPath: z.string(),
        scratchDir: z.string(),
      }),
    ),
  }),
});

type OverlayBatch = z.infer<typeof OverlayBatchInput>["overlayBatch"];

/** Starting a browser takes as long as capturing about this many overlay frames. */
const FRAMES_PER_OVERLAY_BROWSER = 40;

const VIRTUAL_TIME_SCRIPT_PATTERN =
  /\b(?:Date|Math\.random|performance\.now|requestAnimationFrame|setTimeout|setInterval)\b/;
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(/;
const STATIC_IMPORT_PATTERN = /\bimport\b/;

function isExecutableScriptType(typeAttr: string | undefined): boolean {
  if (!typeAttr) return true;
  const trimmed = typeAttr.trim().toLowerCase();
  if (!trimmed || trimmed === "module") return true;
  const mime = trimmed.split(";", 1)[0]?.trim() ?? "";
  return /^(?:text|application)\/(?:x-)?(?:java|ecma)script(?:1\.[0-5])?$|^text\/(?:jscript|livescript)$/.test(
    mime,
  );
}

/**
 * Checks whether an HTML document (including `<template>` contents in mounted scenes) needs
 * virtual time. Any external `<script src>` (or module/dynamic `import`) is treated as
 * ineligible for the no-virtual-time batch fast path because external files—and any modules
 * they transitively import—can use `requestAnimationFrame`, `Date`, `performance.now`, or
 * timers without appearing inline. Ordinary managed titles and captions have no external
 * scripts, so they stay on the fast path.
 */
function scanScripts(html: string, checkInline: boolean): boolean {
  if (!/<script\b/i.test(html)) return false;
  const visit = (node: DefaultTreeAdapterTypes.Node): boolean => {
    if (defaultTreeAdapter.isElementNode(node) && node.tagName === "script") {
      const typeAttr = node.attrs.find((attr) => attr.name === "type")?.value;
      if (isExecutableScriptType(typeAttr)) {
        const srcAttr = node.attrs.find((attr) => attr.name === "src")?.value;
        if (srcAttr && srcAttr.trim().length > 0) return true;
        if (checkInline) {
          const body = node.childNodes
            .filter(defaultTreeAdapter.isTextNode)
            .map((child) => child.value)
            .join("");
          const isModule = typeAttr?.trim().toLowerCase() === "module";
          if (
            VIRTUAL_TIME_SCRIPT_PATTERN.test(body) ||
            DYNAMIC_IMPORT_PATTERN.test(body) ||
            (isModule && STATIC_IMPORT_PATTERN.test(body))
          ) {
            return true;
          }
        }
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) {
        if (visit(child)) return true;
      }
    }
    if ("content" in node && visit(node.content)) return true;
    return false;
  };
  return visit(parse(html));
}

function hasVirtualTimeScript(html: string): boolean {
  return scanScripts(html, true);
}

function hasExternalScript(html: string): boolean {
  return scanScripts(html, false);
}

/**
 * Whether a colour adjustment grades what lies beneath it, in the entry document or any
 * recursively mounted scene, along with the videos and spans that must extract lossless frames,
 * and every document it read.
 */
async function collectAdjustments(
  projectDir: string,
  entryPath: string,
  entryHtml: string,
  sources: Record<string, string>,
) {
  const seen = new Set([entryPath]);
  // The videos a grade reaches, whose frames are extracted lossless: a grade's slope multiplies
  // a JPEG frame's error, and exposure +1.5 with contrast 0.8 made frame capture's colours up to
  // 15/255 off where direct export stays within 4/255.
  const lossless = {
    videos: new Set<string>(),
    spans: [] as { start: number; end: number }[],
    all: false,
  };
  const documents: string[] = [];
  const grades = async (html: string, scene: boolean): Promise<boolean> => {
    documents.push(html);
    const found = adjustmentSources(html);
    let adjustment = found.adjustment;
    found.graded.videos.forEach((id) => lossless.videos.add(id));
    // A scene's times start where it is mounted, so a grade anywhere in it reaches every video.
    lossless.all ||=
      found.graded.all ||
      (scene && found.graded.videos.size + found.graded.spans.length > 0);
    if (!scene) lossless.spans.push(...found.graded.spans);
    for (const src of found.scenes) {
      if (src.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(src)) continue;
      // Mounted composition paths resolve from the project root in the producer.
      const local = [decodedUrlPath(src), src].map((path) =>
        path.replace(/^(?:\.?[\\/])+/, ""),
      );
      for (const path of new Set(local)) {
        const file = await projectPath({ path: projectDir }, path).catch(
          () => null,
        );
        if (!file || seen.has(file)) continue;
        seen.add(file);
        const source =
          sources[join(projectDir, path)] ??
          sources[file] ??
          (await readFile(file, "utf8").catch(() => ""));
        adjustment = (await grades(source, true)) || adjustment;
      }
    }
    return adjustment;
  };
  const adjustment = await grades(entryHtml, false);
  return { adjustment, lossless, documents };
}

const requiresWebGpu = (html: string) =>
  /<[^>]+\bdata-requires-webgpu\b/.test(html);

function isInsideDir(baseDir: string, candidate: string): boolean {
  const root = resolve(baseDir);
  const resolved = resolve(candidate);
  return resolved === root || resolved.startsWith(root + sep);
}

async function runOverlayBatch(batch: OverlayBatch) {
  const activeSources: Record<string, string> = {};
  const entryPath = join(batch.projectDir, batch.entryFile);

  registerRenderIsolation(
    { dir: batch.projectDir, sources: activeSources },
    {
      range: undefined,
      progress: () => {},
      scratchDir: batch.scratchDir,
      projectDir: batch.projectDir,
      scopedMedia: true,
      quality: "high",
    },
    false,
    {},
  );

  // Prevent Chromium's shared HTTP cache from returning an earlier overlay's HTML
  // or per-overlay assets when later overlays navigate to the same localhost server.
  const { renderHost, setRenderHost } =
    await import("@hyperframes/engine/render-host");
  const currentHost = renderHost();
  const baseCaptureHeaders = currentHost.captureHeaders;
  setRenderHost({
    ...currentHost,
    captureHeaders: (url) => ({
      ...(baseCaptureHeaders ? baseCaptureHeaders(url) : {}),
      "Cache-Control": "no-store",
    }),
  });

  // Dynamic imports stay after registerRenderIsolation so Puppeteer and engine hooks are active.
  const {
    compileForRender,
    createConsoleLogger,
    createFileServer,
    resolveConfig,
  } = await import("@hyperframes/producer");
  const {
    acquireBrowser,
    buildChromeArgs,
    captureFrame,
    closeCaptureSession,
    compositionRequiresWebGpu,
    createCaptureSession,
    drainBrowserPool,
    encodeFramesFromDir,
    getCompositionDuration,
    getEncoderPreset,
    initializeSession,
  } = await import("@hyperframes/engine");
  const { capturedFrames, holdProRes } = await import("./holdProRes.ts");

  const logger = createConsoleLogger("warn");
  const batchCompiledDir = join(batch.scratchDir, "compiled");
  await mkdir(batchCompiledDir, { recursive: true });

  const fileServer = await createFileServer({
    projectDir: batch.projectDir,
    compiledDir: batchCompiledDir,
    port: 0,
    framesOnly: true,
    fps: batch.fps,
  });

  const captureCfg = {
    ...resolveConfig({
      forceScreenshot: true,
      useDrawElement: false,
      staticFrameDedup: false,
      enableBrowserPool: true,
    }),
    browserGpuMode: "software" as const,
    forceScreenshot: true,
    useDrawElement: false,
    staticFrameDedup: false,
    enableBrowserPool: true,
  };

  type Lease = Awaited<ReturnType<typeof acquireBrowser>>;
  type Session = Awaited<ReturnType<typeof createCaptureSession>>;
  const keepAliveLeases = new Map<string, Lease>();
  const activeSessions = new Set<Session>();

  const onAbort = () => {
    for (const lease of keepAliveLeases.values()) lease.forceRelease();
    for (const session of activeSessions) session.browserLease?.forceRelease();
  };
  abort.signal.addEventListener("abort", onAbort, { once: true });

  const preset = getEncoderPreset("high", "mov");
  const encodeState: {
    pending: Promise<void> | null;
    failure?: { index: number; overlay: string; message: string };
  } = { pending: null };

  const waitPendingEncode = async () => {
    if (!encodeState.pending) return;
    const current = encodeState.pending;
    encodeState.pending = null;
    await current;
  };

  const emitEncodeFailure = () => {
    const failure = encodeState.failure;
    if (!failure) return false;
    send({
      type: "overlay-error",
      index: failure.index,
      overlay: failure.overlay,
      message: failure.message,
    });
    process.exitCode = 1;
    return true;
  };

  try {
    for (const item of batch.overlays) {
      abort.signal.throwIfAborted();
      if (emitEncodeFailure()) return;
      try {
        for (const key of Object.keys(activeSources)) delete activeSources[key];
        Object.assign(activeSources, item.sources, { [entryPath]: item.html });

        const { adjustment, documents } = await collectAdjustments(
          batch.projectDir,
          entryPath,
          item.html,
          item.sources,
        );
        const fallback = {
          type: "overlay-fallback",
          index: item.index,
          video: documents.some((html) => /<video\b/i.test(html)),
        };
        if (
          adjustment ||
          (!item.contained && documents.some(hasVirtualTimeScript))
        ) {
          await waitPendingEncode();
          if (emitEncodeFailure()) return;
          send(fallback);
          continue;
        }

        const compiled = await compileForRender(
          batch.projectDir,
          entryPath,
          join(item.scratchDir, "downloads"),
          {
            log: logger,
            failClosedFontFetch: false,
            abortSignal: abort.signal,
            entryFile: batch.entryFile,
          },
        );
        abort.signal.throwIfAborted();

        const subHtmls = Array.from(compiled.subCompositions.values());
        const needsFallback =
          compiled.videos.length > 0 ||
          compiled.audios.length > 0 ||
          adjustmentSources(compiled.html).adjustment ||
          subHtmls.some((subHtml) => adjustmentSources(subHtml).adjustment) ||
          (!item.contained &&
            (compiled.renderModeHints.reasons.some(
              (reason) => reason.code === "requestAnimationFrame",
            ) ||
              hasVirtualTimeScript(item.html) ||
              subHtmls.some(hasVirtualTimeScript) ||
              hasExternalScript(compiled.html)));
        if (needsFallback) {
          await waitPendingEncode();
          if (emitEncodeFailure()) return;
          send(fallback);
          continue;
        }

        if (compiled.width <= 0 || compiled.height <= 0) {
          throw new Error("Composition has invalid dimensions.");
        }
        const totalSpanFrames = item.end - item.start;
        if (totalSpanFrames <= 0) {
          throw new Error("Invalid overlay frame range.");
        }
        const hasAnyScript =
          /<script\b/i.test(item.html) ||
          subHtmls.some((subHtml) => /<script\b/i.test(subHtml));
        if (compiled.staticDuration <= 0 && !hasAnyScript) {
          throw new Error("Composition has no duration.");
        }

        const framesToCapture = capturedFrames(item);
        const useHolds = framesToCapture.length < totalSpanFrames;

        // Swap the compiled overlay HTML & sub-compositions in the shared compiledDir.
        await rm(batchCompiledDir, { recursive: true, force: true });
        await mkdir(batchCompiledDir, { recursive: true });
        await writeFile(
          join(batchCompiledDir, "index.html"),
          compiled.html,
          "utf8",
        );
        for (const [srcPath, subHtml] of compiled.subCompositions) {
          const outPath = join(batchCompiledDir, srcPath);
          if (!isInsideDir(batchCompiledDir, outPath)) continue;
          await mkdir(dirname(outPath), { recursive: true });
          await writeFile(outPath, subHtml, "utf8");
        }
        for (const [relativePath, absolutePath] of compiled.externalAssets) {
          const outPath = join(batchCompiledDir, relativePath);
          if (!isInsideDir(batchCompiledDir, outPath)) continue;
          await mkdir(dirname(outPath), { recursive: true });
          await copyFile(absolutePath, outPath);
        }

        const requiresWebGpu = compositionRequiresWebGpu(compiled.html);
        const leaseKey = `${compiled.width}x${compiled.height}:${requiresWebGpu ? 1 : 0}`;
        if (!keepAliveLeases.has(leaseKey)) {
          send({
            type: "progress",
            index: item.index,
            stage: "Starting Chromium",
            stageProgress: { code: "start_browsers", done: 0, total: 1 },
          });
          const chromeArgs = buildChromeArgs(
            {
              width: compiled.width,
              height: compiled.height,
              captureMode: "screenshot",
              requiresWebGpu,
              injectsVideoFrames: false,
            },
            captureCfg,
          );
          keepAliveLeases.set(
            leaseKey,
            await acquireBrowser(chromeArgs, {
              ...captureCfg,
              withoutWaylandDisplay: false,
            }),
          );
        }
        abort.signal.throwIfAborted();

        const framesDir = join(item.scratchDir, "frames");
        await rm(framesDir, { recursive: true, force: true });
        await mkdir(framesDir, { recursive: true });

        const captureOptions = {
          width: compiled.width,
          height: compiled.height,
          fps: batch.fps,
          format: "png" as const,
          deviceScaleFactor: 1,
          subTimelineWaitMemo: {},
          pageMotionBlur: "distributed-render" as const,
          lockWarmupTicks: true,
          requiresWebGpu,
          injectsVideoFrames: false,
        };

        const openSession = async (config: typeof captureCfg) => {
          const session = await createCaptureSession(
            fileServer.url,
            framesDir,
            captureOptions,
            null,
            config,
          );
          activeSessions.add(session);
          await initializeSession(session);
          abort.signal.throwIfAborted();
          return session;
        };
        let next = 0;
        let done = 0;
        let lastReportedAt = 0;
        const captureNext = async (session: Session) => {
          while (next < framesToCapture.length) {
            abort.signal.throwIfAborted();
            const index = next++;
            const frame = framesToCapture[index]!;
            const time = (frame * batch.fps.den) / batch.fps.num;
            await captureFrame(session, index, time);
            done++;
            const now = Date.now();
            if (
              done === 1 ||
              done === framesToCapture.length ||
              now - lastReportedAt >= 250
            ) {
              lastReportedAt = now;
              send({
                type: "progress",
                index: item.index,
                stage: `Capturing frame ${done}/${framesToCapture.length}`,
                stageProgress: {
                  code: "capture",
                  done,
                  total: framesToCapture.length,
                },
              });
            }
          }
        };
        // Any frame of Cutroom's own captions and titles, the layers with holds, and of a contained
        // scene can be drawn without the ones before it. Another script may count on their order.
        const browsers =
          item.holds || item.contained
            ? Math.min(
                batch.browsers,
                PARALLEL_ENCODES,
                Math.ceil(framesToCapture.length / FRAMES_PER_OVERLAY_BROWSER),
              )
            : 1;
        try {
          const first = async () => {
            const session = await openSession(captureCfg);
            if (compiled.staticDuration <= 0) {
              const dynamicDuration = await getCompositionDuration(session);
              if (!dynamicDuration || dynamicDuration <= 0) {
                throw new Error("Composition has no duration.");
              }
            }
            await captureNext(session);
          };
          // A further browser that cannot start leaves its frames to the others.
          const further = async () => {
            const session = await openSession({
              ...captureCfg,
              enableBrowserPool: false,
            }).catch((error: unknown) => {
              console.warn("Could not start another overlay browser:", error);
            });
            if (session) await captureNext(session);
          };
          const lanes = [
            first(),
            ...Array.from({ length: browsers - 1 }, further),
          ].map((lane) =>
            lane.catch((error: unknown) => {
              next = framesToCapture.length;
              throw error;
            }),
          );
          await Promise.allSettled(lanes);
          await Promise.all(lanes);
        } finally {
          await Promise.all(
            Array.from(activeSessions, (session) =>
              closeCaptureSession(session).catch(() => {}),
            ),
          );
          activeSessions.clear();
        }
        abort.signal.throwIfAborted();

        // Wait for the previous overlay's encode before starting the next one so at most
        // one ProRes encode overlaps with Chromium capture at any time.
        await waitPendingEncode();
        if (emitEncodeFailure()) return;

        const overlayWidth = compiled.width;
        const overlayHeight = compiled.height;
        encodeState.pending = (async () => {
          try {
            const encodeTarget = useHolds
              ? join(item.scratchDir, "caption-samples.mov")
              : item.outputPath;
            let lastEncodeReportedAt = 0;
            send({
              type: "progress",
              index: item.index,
              stage: "Encoding video",
              stageProgress: {
                code: "encode",
                done: 0,
                total: framesToCapture.length,
              },
            });
            const encoded = await encodeFramesFromDir(
              framesDir,
              "frame_%06d.png",
              encodeTarget,
              {
                fps: batch.fps,
                width: overlayWidth,
                height: overlayHeight,
                codec: preset.codec,
                preset: preset.preset,
                quality: preset.quality,
                pixelFormat: preset.pixelFormat,
                useGpu: false,
                hdr: preset.hdr,
                lockGopForChunkConcat: true,
                gopSize: framesToCapture.length,
              },
              abort.signal,
              { ffmpegEncodeTimeout: captureCfg.ffmpegEncodeTimeout },
              (done) => {
                const now = Date.now();
                if (
                  done === framesToCapture.length ||
                  now - lastEncodeReportedAt >= 250
                ) {
                  lastEncodeReportedAt = now;
                  send({
                    type: "progress",
                    index: item.index,
                    stage: "Encoding video",
                    stageProgress: {
                      code: "encode",
                      done: Math.min(done, framesToCapture.length),
                      total: framesToCapture.length,
                    },
                  });
                }
              },
            );
            abort.signal.throwIfAborted();
            if (!encoded.success) {
              throw new Error(encoded.error ?? "Encoding failed");
            }
            if (useHolds) {
              await holdProRes({
                samples: encodeTarget,
                directory: item.scratchDir,
                output: item.outputPath,
                frames: framesToCapture,
                end: item.end,
                fps: batch.fps,
                repeat: false,
                signal: abort.signal,
              });
            }
            send({
              type: "progress",
              index: item.index,
              stage: "Encoding video",
              stageProgress: {
                code: "encode",
                done: framesToCapture.length,
                total: framesToCapture.length,
              },
            });
            send({
              type: "overlay-complete",
              index: item.index,
              outputPath: item.outputPath,
            });
            await rm(framesDir, { recursive: true, force: true }).catch(
              () => {},
            );
          } catch (error) {
            if (abort.signal.aborted) return;
            encodeState.failure ??= {
              index: item.index,
              overlay: item.overlay,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        })();
      } catch (error) {
        if (abort.signal.aborted) throw error;
        await waitPendingEncode();
        send({
          type: "overlay-error",
          index: item.index,
          overlay: item.overlay,
          message: error instanceof Error ? error.message : String(error),
        });
        process.exitCode = 1;
        return;
      }
    }
    await waitPendingEncode();
    if (emitEncodeFailure()) return;
    send({ type: "complete" });
  } finally {
    abort.signal.removeEventListener("abort", onAbort);
    await waitPendingEncode().catch(() => {});
    if (abort.signal.aborted) {
      for (const lease of keepAliveLeases.values()) lease.forceRelease();
    } else {
      await Promise.all(
        Array.from(keepAliveLeases.values(), (lease) =>
          lease.release().catch(() => {}),
        ),
      );
    }
    keepAliveLeases.clear();
    await drainBrowserPool().catch(() => {});
    fileServer.close();
    await rm(batchCompiledDir, { recursive: true, force: true }).catch(
      () => {},
    );
  }
}

async function runExport(raw: unknown) {
  const input = Input.parse(raw);
  const { originalDir, projectDir } = input;
  if (originalDir) {
    mountRenderSources(input.sources, originalDir, projectDir);
    for (const hold of Object.values(input.direct?.layers?.holds ?? {}))
      mountRenderSources(hold.sources, originalDir, projectDir);
  }
  let cacheDir: string | undefined;
  if (input.frameCacheDir) {
    try {
      const lock = lockFrameCache(input.frameCacheDir);
      if (lock) {
        cacheDir = input.frameCacheDir;
        process.env.HYPERFRAMES_EXTRACT_CACHE_DIR = cacheDir;
        // Hold through process exit so a sweep cannot remove frames a browser still needs.
        process.once("exit", () => lock.close());
      }
    } catch (error) {
      console.warn("Could not open the export frame cache:", error);
    }
  }
  const entryPath = join(
    input.projectDir,
    input.options.entryFile ?? "index.html",
  );
  const entry =
    input.direct?.html ??
    input.sources[entryPath] ??
    (await readFile(entryPath, "utf8").catch(() => ""));
  const { adjustment, lossless, documents } = await collectAdjustments(
    input.projectDir,
    entryPath,
    entry,
    input.sources,
  );
  const capture = input.direct?.plan.segments.filter(
    (segment) => segment.kind === "capture",
  );
  // A whole export that captures some frames runs as a marked export of every frame, so the
  // browser draws only its runs and the span joins them with the frames drawn from the sources.
  const range =
    input.range ?? (capture?.length ? input.direct?.plan.frames : undefined);
  // Every video's frames are extracted before the browser draws, and a lossless frame of grainy
  // 1080p takes about 2 MB, ten times a JPEG's, so 25 minutes could take 90 GB. Graded videos'
  // frames may take half the free disk, so they never fill it, on a large volume or a small tmpfs
  // alike, judged by a few of the frames each extracts, written as extraction writes them; past
  // that, they keep JPEG frames and the Export dialog says so. The other half stays free for the
  // output file, which is written after the frames.
  const { bavail, bsize } = await statfs(cacheDir ?? input.scratchDir);
  const free = input.freeBytes ?? bavail * bsize;
  const seconds = (frame: number) =>
    (frame * input.options.fps.den) / input.options.fps.num;
  // A colour adjustment counts only where it is exported.
  const graded = lossless.spans.flatMap(({ start, end }) => {
    const from = Math.max(start, range ? seconds(range.start) : start);
    const to = Math.min(end, range ? seconds(range.end) : end);
    return to > from ? [{ start: from, end: to }] : [];
  });
  const size = (amount: number) =>
    amount < 1024 ** 3
      ? `${Math.round(amount / 1024 ** 2)} MB`
      : `${(amount / 1024 ** 3).toFixed(1)} GB`;
  const fits = losslessFrames(
    free / 2,
    (bytes, left) =>
      send({
        type: "note",
        note: `Graded footage was exported from compressed frames, so its colours can be a few levels off. Exporting it exactly needs at least ${size(free - 2 * left + 2 * bytes)} free; ${size(free)} is free now.`,
      }),
    abort.signal,
  );
  const videoFrameFormat: NonNullable<RenderHost["videoFrameFormat"]> = async (
    video,
    path,
    metadata,
    pictures,
  ) => {
    if (
      !lossless.all &&
      !lossless.videos.has(video.id) &&
      !graded.some(({ start, end }) => start < video.end && video.start < end)
    )
      return undefined;
    const { width, height } = metadata;
    return (await fits({ path, width, height, ...pictures }))
      ? "png"
      : undefined;
  };
  let spanProgress = progress;
  // The span runs again when NVENC fails, so the last mix's gain is the delivered one.
  let deliveredGain: ExportDeliveryGain | undefined;
  registerRenderIsolation(
    { dir: input.projectDir, originalDir, sources: input.sources },
    {
      range: range ? { fps: input.options.fps, frames: range } : undefined,
      progress: (job) => spanProgress(job),
      scratchDir: input.scratchDir,
      projectDir: input.projectDir,
      holds: input.holds && {
        frames: input.holds,
        fps: input.options.fps,
        signal: abort.signal,
      },
      scopedMedia: input.scopedMedia,
      quality: input.options.quality,
      webm: input.options.format === "webm",
      opaqueFrames: input.options.format === "gif" && !input.gifTransparent,
      transparent:
        input.options.format === "gif"
          ? input.gifTransparent
          : input.options.format !== "mp4",
      deliveryLoudness: input.loudness && {
        targetLufs: input.loudness,
        applied: (gain) => (deliveredGain = gain),
      },
    },
    adjustment,
    input.rampRuns,
    videoFrameFormat,
  );
  const {
    createConsoleLogger,
    createRenderJob,
    executeRenderJob,
    parseRenderRequest,
    renderConfigFromRequest,
    renderSpan,
    runAudioStage,
    collectRenderMedia,
    resolveConfig,
  } = await import("@hyperframes/producer");
  // It imports the engine, so it loads only once the isolation hooks are registered.
  const { encodeSourceParts, exportDirect, prepareDirectExport, sourceLoad } =
    await import("./directExport.ts");
  const direct =
    input.direct &&
    (await prepareDirectExport(
      input.direct.plan,
      input.projectDir,
      input.options.entryFile ?? "index.html",
      join(input.scratchDir, "direct"),
      input.options.fps,
      abort.signal,
      cacheDir !== undefined,
    ));
  const fallback = (reason: string) => {
    if (!input.direct) return;
    if (input.direct.captureRefusal)
      throw new ExportRefusal(input.direct.captureRefusal);
    console.warn(`Exporting with frame capture: ${reason}.`);
    send({
      type: "capture-fallback",
      note: { ...input.direct.plan.frames, reason },
    });
  };
  if (direct && "reason" in direct) fallback(direct.reason);
  let pieces = direct && "pieces" in direct ? direct.pieces : undefined;
  const layers = input.direct?.layers;
  const { plan: directPlan, memory } = input.direct ?? {};
  const planParts =
    pieces && directPlan && memory
      ? (beside: number) =>
          planSourceParts({
            ...memory,
            ...sourceLoad(pieces!, directPlan),
            outputPixels: directPlan.width * directPlan.height,
            beside,
          })
      : undefined;
  let sourceParts = planParts?.(memory!.beside);
  // The sources can need more than the server planned for: then nothing captures beside them.
  const alone = !!memory?.beside && !!sourceParts && "refusal" in sourceParts;
  if (alone) sourceParts = planParts?.(0);
  if (sourceParts && "refusal" in sourceParts)
    throw new ExportRefusal(sourceParts.refusal);
  const overlap = !!layers?.overlap && !alone;
  const spans =
    pieces && layers && input.direct
      ? foregroundSpans(input.direct.plan.segments).map((span) => {
          const held = layers.holds?.[span.overlay];
          const holds = held && [
            span.start,
            ...held.holds.filter(
              (frame) => frame > span.start && frame < span.end,
            ),
          ];
          return {
            ...span,
            // The parent's sources carry the timeline's track mix into each scene it plays.
            sources: { ...input.sources, ...held?.sources },
            holds,
            frames: holds?.length ?? span.end - span.start,
          };
        })
      : [];
  const titleFrames = spans.reduce((sum, { frames }) => sum + frames, 0);
  const outputFrames = input.direct
    ? input.direct.plan.frames.end - input.direct.plan.frames.start
    : 0;
  let titlesRendered = 0;
  let titleFramesCaptured = 0;
  let titleFramesEncoded = 0;
  let titleStage: "capture" | "encode" = "capture";
  let directFramesEncoded = 0;
  const withTitlesPercent = () =>
    5 +
    (90 * (titleFramesCaptured + titleFramesEncoded + directFramesEncoded)) /
      (2 * titleFrames + outputFrames);
  const reportTitles = () =>
    send({
      type: "progress",
      progress: withTitlesPercent(),
      stage:
        titleStage === "capture" ? "Capturing overlays" : "Encoding overlays",
      stageProgress: {
        code: titleStage,
        done:
          titleStage === "capture" ? titleFramesCaptured : titleFramesEncoded,
        total: titleFrames,
      },
    });
  // A failed encode stops the title captures; a failed title stops the encode and falls back.
  const titlesStop = new AbortController();
  const encodeStop = new AbortController();
  let titleFailure: TitleCaptureError | undefined;
  const titleFallback = (error: TitleCaptureError) => {
    console.warn("Transparent title capture failed:", error.cause);
    fallback(error.message);
  };
  const captureTitles = async () => {
    const { renderForegroundBatch, ForegroundOverlayError } =
      await import("./renderForeground.ts");
    const items = spans.map((span, index) => {
      const html = layers?.documents[span.overlay];
      if (!html)
        throw new Error(`Missing transparent layer for "${span.overlay}".`);
      return {
        overlay: span.overlay,
        html,
        sources: span.sources,
        holds: span.holds,
        start: span.start,
        end: span.end,
        scratchDir: join(input.scratchDir, `overlay-${index}`),
      };
    });
    let reused = 0;
    const capturedByIndex = new Array<number>(spans.length).fill(0);
    const encodedByIndex = new Array<number>(spans.length).fill(0);
    const syncTitleCounts = () => {
      titleFramesCaptured = capturedByIndex.reduce((sum, n) => sum + n, 0);
      titleFramesEncoded = encodedByIndex.reduce((sum, n) => sum + n, 0);
    };
    const results = await renderForegroundBatch({
      projectDir: input.projectDir,
      entryFile: input.options.entryFile ?? "index.html",
      fps: input.options.fps,
      cache: !!input.frameCacheDir,
      browsers: layers!.browsers,
      sceneBrowsers: layers!.sceneBrowsers,
      scratchDir: input.scratchDir,
      signal: AbortSignal.any([abort.signal, titlesStop.signal]),
      spans: items,
      progress: (index, event) => {
        const frames = spans[index]?.frames ?? 0;
        send({
          type: event.type,
          stage: event.stage,
          stageProgress: event.stageProgress,
          progress: 0,
          lane: `title-${index}`,
        });
        const stage = event.stageProgress;
        if (stage?.code === "capture" && stage.done !== undefined) {
          titleStage = "capture";
          capturedByIndex[index] = Math.max(
            capturedByIndex[index] ?? 0,
            Math.min(stage.done, frames),
          );
        }
        if (stage?.code === "encode" && stage.done !== undefined) {
          titleStage = "encode";
          capturedByIndex[index] = frames;
          encodedByIndex[index] = Math.max(
            encodedByIndex[index] ?? 0,
            Math.min(stage.done, frames),
          );
        }
        syncTitleCounts();
        reportTitles();
      },
      onOverlayDone: (index, layer) => {
        const frames = spans[index]!.frames;
        if (layer.reused) reused++;
        titlesRendered += frames;
        capturedByIndex[index] = frames;
        encodedByIndex[index] = frames;
        titleStage = titlesRendered >= titleFrames ? "encode" : "capture";
        syncTitleCounts();
        reportTitles();
      },
    }).catch((error: unknown) => {
      abort.signal.throwIfAborted();
      const overlay =
        error instanceof ForegroundOverlayError
          ? error.overlay
          : (spans[0]?.overlay ?? "overlay");
      throw new TitleCaptureError(overlay, error);
    });
    const found: TitleLayer[] = results.map((layer, index) => ({
      path: layer.path,
      start: layer.start,
      end: spans[index]!.end,
      overlay: spans[index]!.overlay,
    }));
    send({
      type: "note",
      note: `Overlays: ${found.length - reused} rendered, ${reused} reused.`,
    });
    return found;
  };
  let titles: Promise<TitleLayer[]> | undefined;
  if (spans.length && !overlap) {
    const found = await captureTitles().catch((error: unknown) => {
      if (!(error instanceof TitleCaptureError)) throw error;
      titleFallback(error);
      return undefined;
    });
    titles = found && Promise.resolve(found);
    if (!found) pieces = undefined;
  }
  if (pieces && input.direct?.captureSource !== undefined)
    input.sources[entryPath] = input.direct.captureSource;
  const browsers = pieces && capture?.length && input.direct?.captureBrowsers;
  // The local span's chunk resolves its worker count from the environment.
  // Keep the fallback budget until the direct sources have passed verification.
  if (browsers) {
    process.env.PRODUCER_MAX_WORKERS = String(browsers);
    process.env.PRODUCER_MIN_PARALLEL_FRAMES = String(Number.MAX_SAFE_INTEGER);
  }
  // The browser grades a page with a colour adjustment in WebGL, several times faster on a GPU,
  // and draws WebGPU pages there without slowing the rest of the film.
  // HyperFrames checks that the GPU works, and spans read its mode from the environment.
  const triesGpu =
    (adjustment || documents.some(requiresWebGpu)) &&
    process.env.PRODUCER_BROWSER_GPU_MODE === undefined;
  if (triesGpu) process.env.PRODUCER_BROWSER_GPU_MODE = "auto";
  const engineConfig = resolveConfig({
    ...(adjustment && { forceScreenshot: true, useDrawElement: false }),
    ...(browsers && {
      concurrency: browsers,
      // HyperFrames otherwise starts two browsers for 120 frames or more, whatever the limit.
      minParallelFrames: Number.MAX_SAFE_INTEGER,
    }),
  });
  // A GIF is made from a ProRes 4444 render, which keeps its alpha. HyperFrames' own GIF builds
  // its palette from frame differences, which turns a title that appears and stays black.
  const { gifLoop, ...options } = input.options;
  const gif = options.format === "gif";
  const request = parseRenderRequest({
    version: 1,
    projectDir: input.projectDir,
    outputPath: gif ? join(input.scratchDir, "gif.mov") : input.outputPath,
    options: {
      // The viewer and its grades are SDR, so HDR footage exports as they show it.
      hdrMode: "force-sdr",
      ...options,
      ...(gif && { format: "mov" }),
      engineConfig,
    },
  });
  /**
   * Renders pages, once more in software when a GPU that passed its check fails to draw them. A
   * full disk, and the sound, encode and assembly that `ExportStageError` marks, would fail again.
   */
  const drawPages = async (render: () => Promise<void>) => {
    await render().catch(async (error: unknown) => {
      if (
        !triesGpu ||
        abort.signal.aborted ||
        error instanceof ExportStageError ||
        diskFull(String(error))
      )
        throw error;
      const { probedHardwareGpu } = await import("@hyperframes/engine");
      if (!(await probedHardwareGpu())) throw error;
      console.warn("The GPU could not draw this export:", error);
      process.env.PRODUCER_BROWSER_GPU_MODE = "software";
      if (request.options.engineConfig)
        request.options.engineConfig.browserGpuMode = "software";
      await render();
    });
  };
  const entryFile = request.options.entryFile ?? "index.html";
  if (request.options.variables) {
    // Its compiler import must see the render isolation hooks registered above.
    const { rebaseImageOverrides } = await import("./imageVariables.ts");
    request.options.variables = rebaseImageOverrides(
      input.projectDir,
      entryFile,
      request.options.variables,
    );
  }
  const logger = createConsoleLogger("warn");
  let audioLoweredDb: number | undefined;
  let encoder: VideoEncoder | undefined;
  let gpuFailure: string | undefined;
  // Beside the encode, titles start only once nothing else stands between them and the encode,
  // whose failure stops them.
  if (spans.length && overlap) {
    titles = captureTitles();
    titles.catch((error: unknown) => {
      if (!(error instanceof TitleCaptureError)) return;
      titleFailure = error;
      encodeStop.abort();
    });
  }
  let encoding = input.direct &&
    pieces && {
      plan: input.direct.plan,
      pieces,
      html: input.direct.html,
      workDir: join(input.scratchDir, "direct"),
      fps: request.options.fps,
      quality: request.options.quality,
      crf: request.options.crf,
      bitrate: request.options.videoBitrate,
      maxBitrate: request.options.maxBitrate,
      bufferSize: request.options.bufferSize,
      gpu: input.gpu,
      ...sourceParts,
      partCache: cacheDir
        ? { dir: cacheDir, projectDir: input.projectDir }
        : undefined,
      engineConfig,
      titles,
      signal: AbortSignal.any([abort.signal, encodeStop.signal]),
    };
  const exported =
    encoding &&
    !capture?.length &&
    (await exportDirect({
      ...encoding,
      projectDir: request.projectDir,
      outputPath: request.outputPath,
      audioStage: runAudioStage,
      collectAudio: (html) =>
        sampleGridAudio(collectRenderMedia(html).audios, html),
      progress: (event) => {
        if (event.stageProgress?.code === "encode" && titleFrames) {
          directFramesEncoded = event.stageProgress.done ?? 0;
          if (titlesRendered < titleFrames) return reportTitles();
          event = { ...event, progress: withTitlesPercent() };
        }
        send({ type: "progress", ...event });
      },
    }).catch((error: unknown) => {
      if (!titleFailure) {
        titlesStop.abort();
        throw error;
      }
      titleFallback(titleFailure);
      encoding = undefined;
      return undefined;
    }));
  if (exported) ({ audioLoweredDb, encoder, gpuFailure } = exported);
  else if (range) {
    const options = request.options;
    const { num, den } = options.fps;
    // Source frames encode while the span plans and captures; its progress stands for both. The
    // captured runs join them without re-encoding, so both use one encoder: NVENC where the probe
    // found it, unless either side fails with it, when libx264 exports the whole range again.
    const captureSpan = async (nvenc?: NvencSettings) => {
      const attempt = new AbortController();
      const signal = AbortSignal.any([abort.signal, attempt.signal]);
      const totalFrames = range.end - range.start;
      const sourceFrames =
        encoding && capture
          ? encoding.pieces.reduce(
              (sum, { start, end }) => sum + end - start,
              0,
            )
          : 0;
      const encodeFirst =
        sourceFrames > 0 && (alone || !!input.direct?.encodeFirst);
      const encoders = Math.min(
        input.direct?.captureEncoders ?? Infinity,
        encoding?.encoders ?? Infinity,
      );
      const sourceShare = sourceFrames / totalFrames;
      let sourceEncoded = 0;
      let capturing = !encodeFirst;
      let span: RenderProgress = {
        progress: 0,
        currentStage: "Preparing selected frames",
      };
      const report = () => {
        if (!capturing)
          return progress({
            progress: (90 * sourceEncoded) / totalFrames,
            currentStage: "Encoding video",
            stageProgress: {
              code: "encode",
              done: sourceEncoded,
              total: sourceFrames,
            },
          });
        const stage = span.stageProgress;
        if (!sourceFrames || stage?.code === "assemble") return progress(span);
        const percent = encodeFirst
          ? 90 * sourceShare + (1 - sourceShare) * span.progress
          : Math.min(span.progress, 5 + (85 * sourceEncoded) / sourceFrames);
        if (stage?.code !== "encode" || stage.done === undefined)
          return progress({ ...span, progress: percent });
        progress({
          progress: percent,
          currentStage: "Encoding video",
          stageProgress: {
            code: "encode",
            done: stage.done + sourceEncoded,
            total: totalFrames,
          },
        });
      };
      spanProgress = (job) => {
        span = { ...job };
        report();
      };
      // Failed source parts stop the span at once, and theirs is the failure to report.
      let failed: ExportStageError | undefined;
      const parts =
        encoding &&
        capture &&
        encodeSourceParts({
          ...encoding,
          gpu: nvenc !== undefined,
          nvencOnly: true,
          encoders,
          signal: AbortSignal.any([encoding.signal, attempt.signal]),
          onFrames: (frames) => {
            const previous = 5 + (85 * sourceEncoded) / sourceFrames;
            sourceEncoded += frames;
            if (
              !capturing ||
              span.stageProgress?.code === "encode" ||
              previous < span.progress
            )
              report();
          },
        }).then(
          ({ parts }) => parts,
          (error: unknown) => {
            failed = new ExportStageError("encode", error);
            attempt.abort();
            throw failed;
          },
        );
      if (parts && capture)
        spliceSourceParts(
          capture,
          parts,
          nvenc,
          encodeFirst ? encoders : undefined,
        );
      // Testing the GPU encoder takes over half a second. Asked now, the answer is ready when the
      // captured frames are, and a failed test is asked again there.
      if (nvenc && encoding) {
        const { width, height } = encoding.plan;
        const { gpuEncoderFor } = await import("@hyperframes/engine");
        gpuEncoderFor({ width, height }).catch(() => {});
      }
      report();
      try {
        if (encodeFirst) {
          await parts;
          capturing = true;
        }
        await renderSpan(
          request.projectDir,
          {
            // Placeholders the public type requires. The planner takes the size from
            // the composition, and the render host supplies the
            // exact request fps, which the public type can only express as an integer.
            fps: 30,
            width: 1920,
            height: 1080,
            format:
              input.options.format === "gif" ? "mov" : input.options.format,
            quality: options.quality,
            crf: options.crf,
            bitrate: options.videoBitrate,
            maxBitrate: options.maxBitrate,
            bufferSize: options.bufferSize,
            keyframeIntervalSeconds: options.keyframeIntervalSeconds,
            outputResolution: options.outputResolution,
            outputResolutionAspectAgnostic:
              options.outputResolutionAspectAgnostic,
            entryFile: options.entryFile,
            variables: options.variables,
            pageMotionBlur: options.pageMotionBlur,
            engineConfig: {
              ...options.engineConfig,
              // The span keeps its BeginFrame default unless screenshots were requested explicitly.
              forceScreenshot:
                adjustment || process.env.PRODUCER_FORCE_SCREENSHOT === "true",
            },
            logger,
            abortSignal: signal,
            maxParallelChunks: 1,
          },
          {
            startSeconds: (range.start * den) / num,
            endSeconds: (range.end * den) / num,
          },
          request.outputPath,
        );
      } catch (error) {
        throw failed ?? error;
      } finally {
        // Every source encode has exited before another attempt writes the same parts.
        attempt.abort();
        await parts?.catch(() => {});
      }
      if (encoding) encoder = nvenc ? "h264_nvenc" : "libx264";
    };
    const nvenc =
      encoding && capture && encoding.gpu && encoding.crf === undefined
        ? NVENC[encoding.quality]
        : undefined;
    await drawPages(() =>
      captureSpan(nvenc).catch(async (error: unknown) => {
        if (
          !nvenc ||
          abort.signal.aborted ||
          !(
            error instanceof ExportStageError &&
            error.cause instanceof NvencError
          ) ||
          diskFull(error.message)
        )
          throw error;
        gpuFailure = nvencReason(error.cause);
        console.warn(
          "NVENC could not encode this export, so libx264 encodes it:",
          error.message,
        );
        await captureSpan();
      }),
    );
  } else {
    await drawPages(async () => {
      const job = createRenderJob(renderConfigFromRequest(request, { logger }));
      await executeRenderJob(
        job,
        request.projectDir,
        request.outputPath,
        progress,
        abort.signal,
      );
      audioLoweredDb = job.audioLoweredDb;
    });
  }
  if (gif) {
    send({
      type: "progress",
      progress: 99,
      stage: "Encoding GIF",
      stageProgress: { code: "encode" },
    });
    const { encodeGif } = await import("./gif.ts");
    await encodeGif({
      videoPath: request.outputPath,
      outputPath: input.outputPath,
      fps: request.options.fps,
      loop: GifLoopSchema.default(0).parse(gifLoop),
      signal: abort.signal,
    });
  }
  send({
    type: "complete",
    audioLoweredDb,
    deliveredGain,
    renderer: !encoding
      ? "capture"
      : capture?.length
        ? "mixed"
        : layers
          ? "layered"
          : "direct",
    // HyperFrames chooses frame capture's encoder.
    encoder: encoding ? (encoder ?? "libx264") : undefined,
    gpuFailure,
  });
}

try {
  process.stdin.setEncoding("utf8");
  let body = "";
  for await (const chunk of process.stdin)
    body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const raw: unknown = JSON.parse(body);
  // Both end on their own. `process.exit` can wait forever for a compiler thread that is itself
  // waiting for this one to collect garbage, and the export would wait with it.
  if (raw && typeof raw === "object" && "overlayBatch" in raw)
    await runOverlayBatch(OverlayBatchInput.parse(raw).overlayBatch);
  else await runExport(raw);
} catch (error) {
  send({
    type: "error",
    cancelled: abort.signal.aborted,
    message: error instanceof Error ? error.message : String(error),
    stage: error instanceof ExportStageError ? error.stage : undefined,
    refused: error instanceof ExportRefusal,
  });
  process.exitCode = 1;
}
