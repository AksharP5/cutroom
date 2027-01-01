import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildEncoderArgs,
  cpuBudget,
  displaySize,
  extractMediaMetadata,
  getEncoderPreset,
  hdrCanvasColourFilters,
  isHdrColorSpace,
  parseMasterFxChain,
  runFfmpeg,
  sdrCanvasColourFilters,
} from "@hyperframes/engine";
import type {
  AudioElement,
  EngineConfig,
  VideoMetadata,
} from "@hyperframes/engine";
import type { runAudioStage } from "@hyperframes/producer";
import {
  alignRangeAudio,
  mixRangeAudio,
  rangeAudioProgress,
} from "./rangeAudio.ts";
import type { RenderProgress } from "@hyperframes/engine/render-host";
import { browserOnly } from "./directShapes.ts";
import { ExportStageError } from "./renderFailure.ts";
import { pooled } from "../pooled.ts";
import { projectSourcePath } from "../projects/path.ts";
import {
  bakeGrade,
  composeCubes,
  readBakedGrade,
  steepness,
  writeBakedGrade,
  writeCube,
} from "../grade/luts.ts";
import type { CubeLut3D } from "@hyperframes/core/color-luts";
import type { BlendMode } from "../../shared/timeline/elementStyle.ts";
import { maskPixels } from "../../shared/timeline/mask.ts";
import type { Mask as ClipMask } from "../../shared/timeline/mask.ts";
import type { Grade } from "../../shared/timeline/grade.ts";
import { PARALLEL_ENCODES } from "./exportMemory.ts";
import { regionMask } from "./regionMask.ts";
import { vignetteMask } from "./vignette.ts";
import { NVENC, NvencError, nvencReason } from "./nvenc.ts";
import {
  restoreSourcePart,
  saveSourcePart,
  sourcePartCache,
  validSourcePart,
} from "./sourcePartCache.ts";
import type {
  DirectPlan,
  Finish,
  Placement,
  SourceSegment,
} from "./directSchema.ts";
import {
  contentRect,
  cropSize,
  placeOnFrame,
  roundedCorners,
  seeThrough,
  visibleRect,
  wholePixels,
} from "./directPlacement.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import type { ExportStage } from "../../shared/export.ts";
import { frames, pictureAt, sourceAt } from "../../shared/timeline/piece.ts";
import { readPictureRevision } from "../media/cacheKeys.ts";
import { localMediaInputOptions, withoutSourceTags } from "../media/input.ts";
import { sourcePictures, type SourcePictures } from "../media/pictureIndex.ts";
import {
  ordinalDecode,
  picturePiece,
  picturesAt,
  RETRY_KEYFRAMES,
} from "./pictureSelection.ts";

type Progress = (event: {
  progress: number;
  stage: string;
  stageProgress?: ExportStage;
}) => void;

/** A part encodes this many frames at most, so a long clip still spreads across processes. */
const PART_FRAMES = 300;
/** Inputs one FFmpeg process opens at a time; each holds a decoder. */
const PART_INPUTS = 8;
/**
 * Numbers a held picture's frames. `setpts` cuts a fraction off, which alone would put some frames
 * one early at most rates, so footage over them would repeat a frame and skip the next.
 */
const HELD_TIMES = "setpts=round(N/FRAME_RATE/TB)";

type MediaInput = {
  path: string;
  video?: {
    metadata: VideoMetadata;
    source: SourcePictures;
    /** The filters that tone map HDR as the browser path does. */
    toneMap?: string[];
    revision?: string;
  };
};
/** A run with its file on disk and, when graded, the baked grade FFmpeg reads. */
/** A run as one picture; the pictures beneath it are pieces of their own. */
type Picture = Omit<
  SourceSegment,
  "under" | "overlays" | "underFinish" | "finish"
>;
type Mask = { path: string; digest: string };
/** A finish with what FFmpeg reads for it: a grade's lookups, or a box's mask. */
type FinishStep =
  | { cubes: string[] }
  | (Extract<Finish, { box: unknown }> &
      Omit<ReturnType<typeof regionMask>, "mask"> & { mask: Mask });
type Piece = Picture &
  MediaInput & {
    /** Lookups for the clip's grade, and the adjustments above it when they follow at once. */
    cubes: string[];
    /** Captured layer ids, cutouts and stills, in track order. */
    overlays?: (string | Piece)[];
    foregrounds?: (TitleLayer | Piece)[];
    adjustmentCubes: string[];
    overTitleCubes: string[];
    /** What draws the vignette over everything, and the one under the overlays. */
    mask?: Mask;
    underMask?: Mask;
    /** What draws the clip's own vignette, in RGB. */
    ownMask?: Mask;
    underFinish?: FinishStep[];
    finish?: FinishStep[];
    /** The pictures beneath this one that still show, bottom-up. */
    under?: Piece[];
  };
/** An overlay captured on its own transparent layer, over the export's frames start to end. */
export type TitleLayer = {
  overlay: string;
  path: string;
  start: number;
  end: number;
};
/** An encoded run of frames, in the export's frame numbers. */
export type EncodedPart = { start: number; end: number; path: string };

/**
 * Splits the source runs into parts of at most PART_FRAMES frames and PART_INPUTS sources. A part
 * never spans a gap, which frame capture fills.
 */
function partition(pieces: Piece[]) {
  const parts: Piece[][] = [];
  let part: Piece[] = [];
  let frames = 0;
  let inputs = 0;
  for (const piece of pieces)
    for (let start = piece.start; start < piece.end;) {
      // A dissolve opens the pictures above the fading one twice.
      const layers = [...(piece.under ?? []), piece];
      const fade = layers.findIndex((layer) => layer.dissolve);
      const opens =
        layers.length + (fade === -1 ? 0 : layers.length - fade - 1);
      if (
        frames === PART_FRAMES ||
        inputs + opens > PART_INPUTS ||
        (part.length &&
          (part.at(-1)!.end !== start ||
            piece.overlays ||
            part.at(-1)!.overlays))
      ) {
        parts.push(part);
        part = [];
        frames = 0;
        inputs = 0;
      }
      const end = Math.min(piece.end, start + PART_FRAMES - frames);
      part.push({
        ...piece,
        start,
        end,
        clipStart: piece.clipStart ?? piece.start,
        ...(piece.under && {
          under: piece.under.map((layer) => ({ ...layer, start, end })),
        }),
      });
      frames += end - start;
      inputs += opens;
      start = end;
    }
  if (part.length) parts.push(part);
  return parts;
}

/** What `planSourceParts` counts: the parts, and one picture from each source of the heaviest. */
export function sourceLoad(
  pieces: Piece[],
  frame: { width: number; height: number },
) {
  const picture = ({ video }: Piece) => {
    if (!video) return 0;
    const { width, height, pixelFormat = "" } = video.metadata;
    const samples = /444|rgb/.test(pixelFormat)
      ? 3
      : /422/.test(pixelFormat)
        ? 2
        : 1.5;
    return (
      width * height * samples * (/1[0246](le|be)/.test(pixelFormat) ? 2 : 1)
    );
  };
  const parts = partition(pieces);
  const opened = (piece: Piece) => {
    const layers = [...(piece.under ?? []), piece];
    const fade = layers.findIndex((layer) => layer.dissolve);
    return [
      // A dissolve opens the pictures above the fading one twice.
      ...[...layers, ...(fade === -1 ? [] : layers.slice(fade + 1))].map(
        picture,
      ),
      // A title layer is ProRes 4444: four samples of two bytes.
      ...(piece.overlays ?? []).map((layer) =>
        typeof layer === "string"
          ? frame.width * frame.height * 8
          : picture(layer),
      ),
    ].reduce((total, bytes) => total + bytes, 0);
  };
  return {
    parts: parts.length,
    pictureBytes: Math.max(
      0,
      ...parts.map((part) =>
        part.reduce((total, piece) => total + opened(piece), 0),
      ),
    ),
  };
}

/**
 * Checks every source the plan uses. Returns why the browser must draw it instead: FFmpeg reads
 * only indexed SDR video of the shape it was planned at. Only prepared cutouts carry alpha.
 */
export async function prepareDirectExport(
  plan: DirectPlan,
  projectDir: string,
  entryFile: string,
  workDir: string,
  fps: Fps,
  signal: AbortSignal,
  cacheEnabled = false,
): Promise<{ pieces: Piece[] } | { reason: string }> {
  const segments = plan.segments.filter(
    (segment): segment is SourceSegment => segment.kind === "source",
  );
  const cacheSources = new Set(
    cacheEnabled ? segments.filter(plainVideo).map(({ src }) => src) : [],
  );
  // The pictures beneath a run draw over the same frames as the one on top.
  const beneath = ({
    start,
    end,
    under = [],
  }: SourceSegment): SourceSegment[] =>
    under.map((layer) => ({ kind: "source", start, end, ...layer }));
  const overlaysOf = ({ start, end, overlays }: SourceSegment) =>
    overlays?.map((layer) =>
      typeof layer === "string"
        ? layer
        : { ...layer, kind: "source" as const, start, end },
    );
  const layers: SourceSegment[] = segments.flatMap((segment) => [
    ...beneath(segment),
    segment,
    ...(overlaysOf(segment) ?? []).filter((layer) => typeof layer !== "string"),
  ]);
  const readSource = async ({
    src,
    still,
    cutout,
    shape,
  }: SourceSegment): Promise<MediaInput | { reason: string }> => {
    if (still?.painted) return { path: still.painted };
    const path = await projectSourcePath(projectDir, src).catch(
      () => undefined,
    );
    if (!path) return { reason: `${src} is not a file in the project` };
    // The server read the still's header when it planned the export.
    if (still) return { path };
    signal.throwIfAborted();
    // Bind the cache to the file both probes read, before either can retain a result.
    const before = cacheSources.has(src)
      ? await readPictureRevision(path).catch(() => undefined)
      : undefined;
    const metadata = await extractMediaMetadata(path);
    signal.throwIfAborted();
    const refusal = browserOnly(metadata, cutout);
    if (refusal)
      return { reason: `${src} needs the whole frame because ${refusal}` };
    const size = displaySize(metadata);
    const { width, height } = shape ?? plan;
    if (size.width * height !== size.height * width)
      return { reason: `${src} is not the shape it was planned at` };
    const toneMap = isHdrColorSpace(metadata.colorSpace)
      ? await hdrCanvasColourFilters(path, metadata)
      : undefined;
    if (toneMap === null)
      return { reason: `${src} is HDR, and this FFmpeg cannot tone map it` };
    const source = await sourcePictures(path, {
      projectDir: cutout ? undefined : projectDir,
      signal,
    });
    if (!source) return { reason: `${src} has no presentation index` };
    const after =
      before && (await readPictureRevision(path).catch(() => undefined));
    const revision =
      before && before.revision === after?.revision
        ? before.revision
        : undefined;
    return { path, video: { metadata, source, toneMap, revision } };
  };
  const sources = new Map<string, MediaInput>();
  const uses = new Map(layers.map((layer) => [layer.src, layer]));
  let refusal: { reason: string } | undefined;
  await pooled([...uses.values()], async (layer) => {
    if (refusal) return;
    const read = await readSource(layer);
    if ("reason" in read) refusal ??= read;
    else sources.set(layer.src, read);
  });
  if (refusal) return refusal;
  for (const segment of layers) {
    const video = sources.get(segment.src)?.video;
    if (!video) continue;
    const piece = directPiece(segment, fps, video.source);
    if (
      pictureAt(
        video.source.index,
        sourceAt(piece, frames(segment.start, fps)),
      ) === null
    )
      return {
        reason: `${segment.src} has no picture at the start of the segment`,
      };
  }
  // Grades drawn one straight after another fold into one LUT, so a picture usually runs one lookup
  // per stack: the clip's grade and the adjustments above it when nothing resizes, zooms or places
  // the picture between them, and otherwise each stack alone. A grade that would make the fold
  // steep starts another lookup. Each distinct grade is baked once at 65 points, and its cube is
  // parsed once if a fold needs it. Write one cube per distinct run for its FFmpeg parts. Drop
  // each parsed cube after its last stack, and delete its file unless a run uses it alone.
  const baked = new Map<string, string>();
  const finishes = segments.flatMap(({ underFinish, finish }) => [
    ...(underFinish ?? []),
    ...(finish ?? []),
  ]);
  const finishGrades = finishes.flatMap((step) =>
    "grade" in step ? [step.grade] : [],
  );
  const grades = [
    ...layers.flatMap(({ grade, adjustments, overTitle }) => [
      ...(grade ? [grade] : []),
      ...(adjustments ?? []),
      ...(overTitle ?? []),
    ]),
    ...finishGrades,
  ];
  for (const grade of grades) {
    const key = JSON.stringify(grade);
    if (baked.has(key)) continue;
    const text = await bakeGrade(
      { path: projectDir },
      entryFile,
      grade,
      65,
    ).catch((error: unknown) => (error instanceof Error ? error : null));
    if (text instanceof Error || text === null)
      return { reason: `a grade cannot be baked (${text?.message})` };
    const path = join(workDir, "grades", `${baked.size}.cube`);
    await writeBakedGrade(path, text);
    baked.set(key, path);
  }
  const stacksOf = (segment: SourceSegment) => {
    const video = sources.get(segment.src)!.video;
    const size = video && displaySize(video.metadata);
    const adjacent =
      !!size &&
      !segment.placement &&
      !segment.dissolve &&
      !segment.dip &&
      !segment.under &&
      !segment.zoom &&
      size.width === plan.width &&
      size.height === plan.height;
    const grade = segment.grade ? [segment.grade] : [];
    const adjustments = segment.adjustments ?? [];
    return {
      cubes: adjacent ? [...grade, ...adjustments] : grade,
      adjustmentCubes: adjacent ? [] : adjustments,
      overTitleCubes: segment.overTitle ?? [],
    };
  };
  const pending = new Map<string, number>();
  const distinct = new Map(
    [
      ...layers.flatMap((segment) => Object.values(stacksOf(segment))),
      ...finishGrades.map((grade) => [grade]),
    ].map((stack) => [JSON.stringify(stack), stack]),
  );
  for (const stack of distinct.values())
    for (const key of new Set(stack.map((grade) => JSON.stringify(grade))))
      pending.set(key, (pending.get(key) ?? 0) + 1);
  const alone = new Set<string>();
  const parsed = new Map<string, CubeLut3D>();
  const lut = async (grade: Grade) => {
    const key = JSON.stringify(grade);
    const known = parsed.get(key);
    if (known) return known;
    const read = await readBakedGrade(baked.get(key)!);
    parsed.set(key, read);
    return read;
  };
  const stacks = new Map<string, string[]>();
  const files = new Map<string, string>();
  const lookups = async (stack: Grade[]) => {
    const known = stacks.get(JSON.stringify(stack));
    if (known) return known;
    // A run of several grades carries the cube they fold into.
    const runs: { grades: Grade[]; folded?: CubeLut3D }[] = [];
    for (const grade of stack) {
      const run = runs.at(-1);
      const folded =
        run &&
        composeCubes([
          run.folded ?? (await lut(run.grades[0]!)),
          await lut(grade),
        ]);
      // A steep fold drifts between its 65 points: exported under a look, exposure +1.5 with
      // contrast 0.8 (5.1) put 2.8% of colours more than 4/255 from the grades' maths folded,
      // against 0.3% in two lookups. Exposure +1.5 alone (2.8) stayed at 0.2%. So a run folds only
      // while what it folds into stays gentle.
      if (run && folded && steepness(folded) <= 3) {
        run.grades.push(grade);
        run.folded = folded;
      } else runs.push({ grades: [grade] });
    }
    const paths = [];
    for (const { grades, folded } of runs) {
      if (!folded) {
        const key = JSON.stringify(grades[0]);
        alone.add(key);
        paths.push(baked.get(key)!);
        continue;
      }
      const key = JSON.stringify(grades);
      const written = files.get(key);
      if (written) {
        paths.push(written);
        continue;
      }
      const path = join(workDir, "grades", `stack-${files.size}.cube`);
      await writeBakedGrade(path, writeCube(folded, "Grades"));
      files.set(key, path);
      paths.push(path);
    }
    stacks.set(JSON.stringify(stack), paths);
    for (const key of new Set(stack.map((grade) => JSON.stringify(grade)))) {
      const left = pending.get(key)! - 1;
      pending.set(key, left);
      if (left > 0) continue;
      parsed.delete(key);
      if (!alone.has(key)) await rm(baked.get(key)!, { force: true });
    }
    return paths;
  };
  const masks = new Map<string, Mask>();
  /** Writes a mask once for every run that draws with it. */
  const saveMask = async (data: Buffer) => {
    const digest = createHash("sha256").update(data).digest("hex");
    const saved = masks.get(digest);
    if (saved) return saved;
    const path = join(workDir, "grades", `${masks.size}.yuv`);
    if (!masks.size) await mkdir(join(workDir, "grades"), { recursive: true });
    await writeFile(path, data);
    const mask = { path, digest };
    masks.set(digest, mask);
    return mask;
  };
  const vignettes = new Map<string, Mask>();
  const boxes = new Map<
    string,
    Omit<Extract<FinishStep, { mask: Mask }>, "box" | "fade">
  >();
  const finishSteps = async (steps: Finish[] = []) => {
    const drawn: FinishStep[] = [];
    for (const step of steps) {
      if ("grade" in step) {
        drawn.push({ cubes: await lookups([step.grade]) });
        continue;
      }
      const key = JSON.stringify(step.box);
      let drawing = boxes.get(key);
      if (!drawing) {
        const { mask, ...parts } = regionMask(step.box, plan);
        drawing = { ...parts, mask: await saveMask(mask) };
        boxes.set(key, drawing);
      }
      drawn.push({ ...step, ...drawing });
    }
    return drawn;
  };
  const vignetted = async (vignette: Picture["vignette"], rgb = false) => {
    if (!vignette) return;
    const key = JSON.stringify([vignette, rgb]);
    const saved = vignettes.get(key);
    if (saved) return saved;
    const levels = vignetteMask(plan.width, plan.height, vignette);
    const channel = levels.subarray(0, plan.width * plan.height);
    const mask = await saveMask(
      rgb ? Buffer.concat([channel, channel, channel]) : levels,
    );
    vignettes.set(key, mask);
    return mask;
  };
  const piece = async (segment: Picture): Promise<Piece> => {
    const { cubes, adjustmentCubes, overTitleCubes } = stacksOf(segment);
    const mask = await vignetted(segment.vignette);
    const underMask = await vignetted(segment.underVignette);
    const ownMask = await vignetted(segment.ownVignette, true);
    return {
      ...segment,
      ...(mask && { mask }),
      ...(underMask && { underMask }),
      ...(ownMask && { ownMask }),
      ...sources.get(segment.src)!,
      cubes: await lookups(cubes),
      adjustmentCubes: await lookups(adjustmentCubes),
      overTitleCubes: await lookups(overTitleCubes),
    };
  };
  const pieces: Piece[] = [];
  for (const segment of segments) {
    const under = [];
    for (const layer of beneath(segment)) under.push(await piece(layer));
    const overlays = [];
    for (const layer of overlaysOf(segment) ?? [])
      overlays.push(typeof layer === "string" ? layer : await piece(layer));
    const underFinish = await finishSteps(segment.underFinish);
    const finish = await finishSteps(segment.finish);
    pieces.push({
      ...(await piece(segment)),
      underFinish,
      finish,
      ...(under.length && { under }),
      ...(overlays.length && { overlays }),
    });
  }
  return { pieces };
}

function directPiece(segment: Picture, fps: Fps, source: SourcePictures) {
  const seconds = (frame: number) => (frame * fps.den) / fps.num;
  return picturePiece(
    {
      id: segment.src,
      src: segment.src,
      start: seconds(segment.clipStart ?? segment.start),
      end: seconds(segment.end),
      mediaStart: segment.mediaStart,
      playbackRate: segment.playbackRate ?? 1,
    },
    fps,
    source,
  );
}

/**
 * A path as a filter option inside a graph: escaped once for the option, once for the graph.
 * Only numbers, validated colours and this path reach the graph.
 */
const graphPath = (path: string) =>
  path.replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&");

/**
 * The grade through the LUT baked from it, with chroma interpolated as the browser decodes it.
 * FFmpeg's fast lookup is the tetrahedral one at 16 bits. The browser grades a picture rounded to 8
 * bits, whose rounding a contrasty grade multiplies; this one is rounded once, after the grade.
 */
const gradeLookup = (cube: string) =>
  `lut3d=file=${graphPath(cube)}:interp=tetrahedral`;

const decoded = "scale=flags=accurate_rnd+full_chroma_int";
/** Decodes and resizes at once, on the scaler's own finer levels. */
const decodedAt = ({ width, height }: { width: number; height: number }) =>
  `scale=${width}:${height}:flags=bicubic+accurate_rnd+full_chroma_int,setsar=1`;

const gradeFilters = (cubes: string[], clear = false, decode = decoded) => {
  const format = clear ? "format=gbrap" : "format=gbrp";
  return cubes.length
    ? [decode, `${format}16`, ...cubes.map(gradeLookup), format]
    : [];
};

/** The grades over a picture already in RGB, which keeps its alpha if it has one. */
const adjustmentFilters = (cubes: string[]) =>
  cubes.length
    ? ["format=gbrp16|gbrap16", ...cubes.map(gradeLookup), "format=gbrp|gbrap"]
    : [];

/**
 * One number per frame as an expression of `counter`, which counts those frames from `first`: cubics,
 * each as long as it stays within `error` of every value it stands for. A term per frame would
 * outgrow a command line.
 */
function curve(
  values: number[],
  counter: string,
  first: number,
  error = 0.005,
) {
  const spans: { from: number; text: string }[] = [];
  for (let from = 0; from < values.length;) {
    let text = "";
    let to = from;
    while (to < values.length) {
      const next = cubic(values, from, to, error);
      if (!next) break;
      text = next(counter, first + from);
      to++;
    }
    spans.push({ from, text });
    from = to;
  }
  const pick = (from: number, to: number): string => {
    if (to - from === 1) return spans[from]!.text;
    const mid = (from + to) >>> 1;
    return `if(lt(${counter}\\,${first + spans[mid]!.from})\\,${pick(from, mid)}\\,${pick(mid, to)})`;
  };
  return pick(0, spans.length);
}

/** The cubic through four of the values from `from` to `to`, or null when it strays from another. */
function cubic(values: number[], from: number, to: number, error: number) {
  const length = to - from;
  const nodes = [
    ...new Set([0, 1, 2, 3].map((n) => Math.round((n * length) / 3))),
  ];
  // Newton's divided differences.
  const terms = nodes.map((node) => values[from + node]!);
  for (let order = 1; order < nodes.length; order++)
    for (let at = nodes.length - 1; at >= order; at--)
      terms[at] =
        (terms[at]! - terms[at - 1]!) / (nodes[at]! - nodes[at - order]!);
  for (let at = 0; at <= length; at++) {
    const value = terms.reduceRight(
      (sum, term, order) => term + (at - nodes[order]!) * sum,
      0,
    );
    if (Math.abs(value - values[from + at]!) > error) return null;
  }
  return (counter: string, origin: number) =>
    terms.reduceRight((sum, term, order) => {
      const number = String(Number(term.toPrecision(12)));
      return sum
        ? `${number}+(${counter}-${origin + nodes[order]!})*(${sum})`
        : Number(number) || !order
          ? number
          : "";
    }, "");
}

type Point = { x: number; y: number };
/**
 * Draws each frame with its corners where `corners` puts them for that frame: top left, top right,
 * bottom left and bottom right. Bilinear, as the compositor samples a transformed layer.
 */
function warp(corners: Point[][]) {
  // perspective counts its output frames from 1.
  const at = [0, 1, 2, 3].flatMap((corner) =>
    (["x", "y"] as const).map(
      (axis) =>
        `${axis}${corner}=${curve(
          corners.map((frame) => frame[corner]![axis]),
          "on",
          1,
        )}`,
    ),
  );
  return `perspective=${at.join(":")}:sense=destination:interpolation=linear:eval=frame`;
}

/** The entry of `runs` that covers each frame of a piece, in order. */
const perFrame = <Run extends { start: number; end: number }>(
  runs: Run[],
  { start, end }: { start: number; end: number },
) =>
  runs.flatMap((run) =>
    Array.from(
      {
        length: Math.max(
          0,
          Math.min(run.end, end) - Math.max(run.start, start),
        ),
      },
      () => run,
    ),
  );

/**
 * A zoom's punch-in over this piece's frames, as the browser draws it: each frame's picture scaled
 * about the frame's top left and moved.
 * The browser maps pixel centres and `perspective` maps pixel indices, so the corners move by
 * (scale - 1) / 2 to sample where the browser does.
 */
function zoomFilter(
  piece: Piece,
  zoom: NonNullable<Piece["zoom"]>,
  frame: { width: number; height: number },
) {
  return warp(
    perFrame(zoom, piece).map(({ x, y, scale }) => {
      const left = x + (scale - 1) / 2;
      const top = y + (scale - 1) / 2;
      const right = left + scale * frame.width;
      const bottom = top + scale * frame.height;
      return [
        { x: left, y: top },
        { x: right, y: top },
        { x: left, y: bottom },
        { x: right, y: bottom },
      ];
    }),
  );
}

/** One channel of each mode as CSS defines it: the picture beneath in register 0, the blended one in 1. */
const BLEND_CHANNEL: Record<Exclude<BlendMode, "add">, string> = {
  screen: "ld(0)+ld(1)-ld(0)*ld(1)",
  lighten: "max(ld(0),ld(1))",
  "color-dodge": "if(lte(ld(0),0),0,if(gte(ld(1),1),1,min(1,ld(0)/(1-ld(1)))))",
  multiply: "ld(0)*ld(1)",
  darken: "min(ld(0),ld(1))",
  "color-burn":
    "if(gte(ld(0),1),1,if(lte(ld(1),0),0,1-min(1,(1-ld(0))/ld(1))))",
  overlay: "if(lte(ld(0),0.5),2*ld(0)*ld(1),1-2*(1-ld(0))*(1-ld(1)))",
  "soft-light":
    "if(lte(ld(1),0.5),ld(0)-(1-2*ld(1))*ld(0)*(1-ld(0)),ld(0)+(2*ld(1)-1)*(if(lte(ld(0),0.25),((16*ld(0)-12)*ld(0)+4)*ld(0),sqrt(ld(0)))-ld(0)))",
  "hard-light": "if(lte(ld(1),0.5),2*ld(0)*ld(1),1-2*(1-ld(0))*(1-ld(1)))",
  difference: "abs(ld(0)-ld(1))",
};

/**
 * The lookup that mixes two RGB frames as the browser's `mix-blend-mode` does, faded by `opacity`:
 * a table of every pair of 8-bit values, so its cost does not depend on the mode.
 */
function blendFilter(mode: BlendMode, opacity = 1) {
  const mixed =
    mode === "add"
      ? `min(255,x+y*${opacity})`
      : `x+(255*(${BLEND_CHANNEL[mode]})-x)*${opacity}`;
  const channel = `'st(0,x/255);st(1,y/255);${mixed}+0.5'`;
  return `lut2=c0=${channel}:c1=${channel}:c2=${channel}`;
}

/**
 * Alpha of a mask on a picture `size` pixels large that shows `shown` of the
 * clip's box: each pixel's centre, through the gradient the browser draws there.
 */
function maskAlpha(
  mask: ClipMask,
  frame: { width: number; height: number },
  shown: { left: number; top: number; right: number; bottom: number },
  size: { width: number; height: number },
) {
  const drawn = maskPixels(mask, frame);
  const x = `(${shown.left}+(X+0.5)*${(shown.right - shown.left) / size.width})`;
  const y = `(${shown.top}+(Y+0.5)*${(shown.bottom - shown.top) / size.height})`;
  const ramp = (at: string, from: number, to: number, fade: number) =>
    fade
      ? `clip(min(${at}-${from},${to}-${at})/${fade},0,1)`
      : `gte(${at},${from})*lt(${at},${to})`;
  return drawn.shape === "ellipse"
    ? `clip((1-hypot((${x}-${(drawn.left + drawn.right) / 2})/${(drawn.right - drawn.left) / 2},(${y}-${(drawn.top + drawn.bottom) / 2})/${(drawn.bottom - drawn.top) / 2}))/${drawn.fade},0,1)`
    : `${ramp(x, drawn.left, drawn.right, drawn.across)}*${ramp(y, drawn.top, drawn.bottom, drawn.down)}`;
}

/**
 * Multiplies a picture's alpha by one opacity per frame. `eq` is the filter that takes a level per
 * frame; a gamma a hair from 1 keeps it on its exact table, as its fast path rounds to 1%.
 */
const fadeAlpha = (index: number, opacities: number[]) => {
  const opacity = curve(opacities, "n", 0, 0.0005);
  return `split[f${index}q][g${index}q];[g${index}q]alphaextract,eq=contrast=${opacity}:brightness=(${opacity}-1)/2+0.002:gamma=1.0001:eval=frame[h${index}q];[f${index}q][h${index}q]alphamerge`;
};

/** Pixels of transparent margin around a placed picture, so resampling at its edges blends to nothing. */
const MARGIN = 2;

// Normalize every input before concat. Older FFmpeg versions use the first input's
// matrix for a scale after concat, even when later inputs carry different tags.
// Without full chroma, changing BT.601 to BT.709 rounds greys towards magenta.
const deliveryMatrix =
  "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int";
const deliveryFormat = "format=yuv420p";
// The probe treats near-square pixels as square. Concat compares the exact ratios.
const deliveryTags =
  "setsar=1,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
const delivered = [deliveryMatrix, deliveryFormat, deliveryTags];

/** How many times smaller a picture can be before a Gaussian this wide shows it. */
const shrinkFor = (sigma: number) =>
  2 ** Math.max(0, Math.floor(Math.log2(sigma / 2)));

/**
 * The finished picture labelled `from` with blur and highlight boxes drawn on it and the grades above
 * them, in order, labelled `to`: each box's part of the picture, blurred then darkened, merged by its
 * mask, whose strength follows the box's fade.
 */
function finishChains(
  piece: Piece,
  steps: FinishStep[],
  from: string,
  to: string,
  openMask: (mask: Mask, size: { width: number; height: number }) => number,
  { fps, width, height }: EncodePart,
) {
  const rate = `${fps.num}/${fps.den}`;
  const frames = piece.end - piece.start;
  const timed = `${from}t`;
  const chains = [`[${from}]settb=${fps.den}/${fps.num},setpts=N[${timed}]`];
  let below = timed;
  for (const [order, step] of steps.entries()) {
    const name = (part: string) => `${from}${order}${part}`;
    const next = order === steps.length - 1 ? to : name("n");
    if ("cubes" in step) {
      chains.push(
        `[${below}]${[...gradeFilters(step.cubes), ...delivered].join(",")}[${next}]`,
      );
      below = next;
      continue;
    }
    const { area, reads, box } = step;
    const cut = ({ x, y, width, height }: typeof area) =>
      `crop=${width}:${height}:${x}:${y}`;
    const part = area.width !== width || area.height !== height;
    const light = 1 - box.dim;
    const shrink = shrinkFor(box.blur);
    const small = {
      width: Math.ceil(reads.width / shrink),
      height: Math.ceil(reads.height / shrink),
    };
    // Past the frame's edge the browser blurs the picture mirrored.
    const edge = Math.min(
      Math.ceil((3 * box.blur) / shrink),
      small.width,
      small.height,
    );
    const effect = [
      ...(part ? [cut(reads)] : []),
      ...(box.blur
        ? [
            ...(shrink > 1
              ? [`scale=${small.width}:${small.height}:flags=area`]
              : []),
            "format=yuv444p",
            `pad=${small.width + 2 * edge}:${small.height + 2 * edge}:${edge}:${edge}`,
            `fillborders=${Array(4).fill(edge).join(":")}:mirror`,
            `gblur=sigma=${box.blur / shrink}:steps=3`,
            `crop=${small.width}:${small.height}:${edge}:${edge}`,
            `scale=${reads.width}:${reads.height}:flags=bicubic`,
            deliveryFormat,
          ]
        : []),
      ...(box.effect === "highlight" && box.dim
        ? [
            `lutyuv=y='round(16+(val-16)*${light})':u='round(128+(val-128)*${light})':v='round(128+(val-128)*${light})'`,
          ]
        : []),
      ...(part
        ? [
            cut({
              ...area,
              x: area.x - reads.x,
              y: area.y - reads.y,
            }),
          ]
        : []),
    ].join(",");
    const mask = openMask(step.mask, area);
    const strength = step.fade && name("s");
    if (step.fade) {
      const at = piece.start - step.fade.start;
      const values = step.fade.opacity
        .slice(at, at + frames)
        .map((value) => value * 255);
      const value = curve(values, "N", 0, 0.5);
      chains.push(
        `color=black:s=2x2:r=${rate},format=yuv420p,trim=end_frame=${frames},geq=lum=${value}:cb=${value}:cr=${value},${deliveryTags},scale=${area.width}:${area.height}:flags=neighbor[${name("f")}]`,
        `[${name("f")}][${mask}:v]blend=all_mode=multiply[${strength}]`,
      );
    }
    const by = `[${strength ?? `${mask}:v`}]`;
    if (part)
      chains.push(
        `[${below}]${deliveryFormat},split=3[${name("k")}][${name("a")}][${name("b")}]`,
        `[${name("a")}]${cut(area)}[${name("c")}]`,
        `[${name("b")}]${effect}[${name("e")}]`,
        `[${name("c")}][${name("e")}]${by}maskedmerge[${name("m")}]`,
        `[${name("k")}][${name("m")}]overlay=x=${area.x}:y=${area.y},${deliveryTags}[${next}]`,
      );
    else
      chains.push(
        `[${below}]${deliveryFormat},split[${name("k")}][${name("b")}]`,
        `[${name("b")}]${effect}[${name("e")}]`,
        `[${name("k")}][${name("e")}]${by}maskedmerge,${deliveryTags}[${next}]`,
      );
    below = next;
  }
  return chains;
}

/**
 * The filter graph that draws a placed picture as the browser composites it: cropped in its box,
 * scaled, rotated and moved about the frame's centre, faded by its opacity, over the page colour
 * beneath it, or over the RGB composite labelled `onto`. It works in RGB, as the browser does;
 * `after` continues from the composited RGB frame, so it delivers it like the plain parts or
 * composites more over it. The graph ends unlabelled, for the caller to name. An ungraded picture
 * reaches RGB as a graded one does, rounded and with chroma interpolated as the browser decodes
 * it. `hold` runs on the placed picture before it composites, and `blend` mixes it with `onto`.
 * Only numbers, validated colours and Cutroom's own formulas reach the graph.
 */
function placed({
  index,
  fit,
  picture,
  placement,
  moves,
  frame,
  rate,
  after,
  before = [],
  grading = [],
  adjustments = [],
  hold = [],
  stream = "v",
  onto,
  blend,
  mask,
  opaque = false,
  translucent = false,
}: {
  index: number;
  fit: "contain" | "cover" | "fill";
  picture: { width: number; height: number };
  placement: Placement;
  /** Where it sits in each frame instead, when it moves. */
  moves?: Placement[];
  frame: { width: number; height: number };
  rate: string;
  after: string[];
  before?: string[];
  grading?: string[];
  adjustments?: string[];
  hold?: string[];
  stream?: number | "v";
  onto?: string;
  blend?: BlendMode;
  mask?: ClipMask;
  /** The picture has no alpha of its own, as a video hasn't. */
  opaque?: boolean;
  /** The picture's alpha varies, as a logo's does. */
  translucent?: boolean;
}) {
  const content = contentRect(fit, picture, frame);
  const visible = visibleRect(content, placement.crop, frame);
  if (!visible)
    throw new Error("A placed clip with nothing visible was planned.");
  const across = (content.right - content.left) / picture.width;
  const down = (content.bottom - content.top) / picture.height;
  // Round each source edge independently. An Inset can cut between samples even though
  // its destination below lands on whole pixels.
  const x = Math.round((visible.left - content.left) / across);
  const y = Math.round((visible.top - content.top) / down);
  const crop = {
    x,
    y,
    width: Math.round((visible.right - content.left) / across) - x,
    height: Math.round((visible.bottom - content.top) / down) - y,
  };
  // Unrotated on whole pixels, it is resized to its box and laid there with no warp.
  const landing = moves ? null : wholePixels(placement, visible, frame);
  // Resample once to about the size it is drawn at, so the warp below moves it by less than a pixel.
  // A moving picture is shrunk to its largest size and left to the warp to enlarge, as the browser does.
  const largest = (axis: "scaleX" | "scaleY") =>
    moves
      ? Math.min(1, Math.max(...moves.map((move) => move[axis])))
      : placement[axis];
  const drawn = landing ?? {
    width: Math.max(
      1,
      Math.round((visible.right - visible.left) * largest("scaleX")),
    ),
    height: Math.max(
      1,
      Math.round((visible.bottom - visible.top) * largest("scaleY")),
    ),
  };
  const { radius } = placement;
  const shadow =
    placement.shadow && castShadow(index, placement.shadow, drawn, visible);
  const cast = shadow ?? { size: drawn, shown: visible };
  const laid = landing && {
    ...cast.size,
    left: landing.left - (shadow?.left ?? 0),
    top: landing.top - (shadow?.top ?? 0),
  };
  const soft =
    placement.blur &&
    softened(placement.blur, cast.size, cast.shown, laid, frame);
  // From here on, the picture is the sheet it lies on with its shadow and the reach of its blur.
  const { size, shown } = soft || cast;
  const target = soft ? soft.target : laid;
  const canvas = {
    width: Math.max(size.width, frame.width) + 2 * MARGIN,
    height: Math.max(size.height, frame.height) + 2 * MARGIN,
  };
  // Where each canvas corner lands, in output pixel indexes: pixel i is centred on i + 0.5.
  const corners = (moves ?? [placement]).map((placement) => {
    const place = placeOnFrame(placement, frame);
    return [0, canvas.height].flatMap((y) =>
      [0, canvas.width].map((x) => {
        const at = place({
          x:
            shown.left +
            ((x - MARGIN + 0.5) * (shown.right - shown.left)) / size.width,
          y:
            shown.top +
            ((y - MARGIN + 0.5) * (shown.bottom - shown.top)) / size.height,
        });
        return { x: at.x - 0.5 + MARGIN, y: at.y - 0.5 + MARGIN };
      }),
    );
  });
  const opacities = moves?.map(({ opacity }) => opacity);
  const beneath = (placement.beneath ?? "#000000").replace("#", "0x");
  // A blend reads both pictures at the frame's size, so the placed one is cut and padded to it.
  const blended = blend && onto ? { mode: blend, onto } : null;
  const inside = target && {
    left: Math.max(0, target.left),
    top: Math.max(0, target.top),
    right: Math.min(frame.width, target.left + target.width),
    bottom: Math.min(frame.height, target.top + target.height),
  };
  if (
    blended &&
    inside &&
    (inside.left >= inside.right || inside.top >= inside.bottom)
  )
    throw new Error("A blended clip outside the frame was planned.");
  const fills =
    !!target &&
    opaque &&
    !mask &&
    !radius &&
    !shadow &&
    !soft &&
    fillsFrame(target, frame);
  const toFrame =
    blended && target && inside
      ? [
          `crop=${inside.right - inside.left}:${inside.bottom - inside.top}:${inside.left - target.left}:${inside.top - target.top}`,
          `pad=${frame.width}:${frame.height}:${inside.left}:${inside.top}:color=black@0`,
        ]
      : [];
  // Resampled as it is, a clear pixel's own colour would bleed into the edge beside it.
  const weigh = (
    filter: "premultiply" | "unpremultiply",
    clear = translucent,
  ) => (clear ? [`${filter}=inplace=1`] : []);
  // Nothing shows through or around it, so it needs no alpha and nothing beneath it.
  const alone = fills && !blended && !onto && placement.opacity === 1 && target;
  // Multiply the existing alpha. Premultiplied pictures need the same weight on the colours.
  const stencil = (
    label: string,
    area: { width: number; height: number },
    alpha: string,
    premultiplied: boolean,
  ) => {
    const channels = ["r", "g", "b", "a"]
      .map(
        (channel) =>
          `${channel}='${premultiplied || channel === "a" ? alpha : 255}'`,
      )
      .join(":");
    const grey = `color=s=${area.width}x${area.height}:r=${rate},format=gbrap,trim=end_frame=1,geq=${channels}`;
    return `null[r${index}${label}];${grey}[e${index}${label}];[r${index}${label}][e${index}${label}]blend=${premultiplied ? "all" : "c3"}_mode=multiply`;
  };
  const premultiplied = !!soft || (shadow ? !target : translucent);
  const picturePart = [
    ...before,
    ...(grading.length
      ? grading
      : ["scale=flags=accurate_rnd+full_chroma_int"]),
    alone ? "format=gbrp" : "format=gbrap",
    ...weigh("premultiply"),
    ...(crop.x ||
    crop.y ||
    crop.width !== picture.width ||
    crop.height !== picture.height
      ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`]
      : []),
    ...(drawn.width !== crop.width || drawn.height !== crop.height
      ? [`scale=${drawn.width}:${drawn.height}:flags=bicubic`]
      : []),
    ...(radius
      ? [
          stencil(
            "r",
            drawn,
            roundedCorners(radius, visible, drawn, frame),
            translucent,
          ),
        ]
      : []),
    ...(shadow
      ? [
          ...weigh("unpremultiply"),
          shadow.filter,
          ...(target && !soft ? [] : weigh("premultiply", true)),
        ]
      : []),
    ...(soft
      ? [
          // A blurred edge fades out with its colour, weighed by its alpha. Newer FFmpeg tags a still's
          // alpha as straight, and only this filter clears the tag that turns the last step off.
          ...(shadow
            ? []
            : weigh("premultiply", !translucent && (!!radius || !opaque))),
          ...soft.filters,
        ]
      : []),
    ...(mask
      ? [
          stencil(
            "m",
            size,
            `255*${maskAlpha(mask, frame, shown, size)}+0.5`,
            premultiplied,
          ),
        ]
      : []),
    ...(target
      ? []
      : [
          `pad=${canvas.width}:${canvas.height}:${MARGIN}:${MARGIN}:color=black@0`,
          // A still is drawn once up to here, then moved.
          ...(moves ? hold : []),
          warp(corners),
          `crop=${frame.width}:${frame.height}:${MARGIN}:${MARGIN}`,
        ]),
    ...weigh("unpremultiply", premultiplied),
    ...(alone ? [cropToFrame(alone, frame)] : []),
    // The clip is now where it paints in the lower composite. Keep its alpha
    // while grading so the page backdrop shows through with its own colour.
    ...adjustments,
    ...toFrame,
    // The lookup fades a picture that fills the frame.
    ...(!moves && placement.opacity < 1 && !(blended && fills)
      ? [`colorchannelmixer=aa=${placement.opacity}`]
      : []),
    ...(opacities?.some((opacity) => opacity < 1)
      ? [fadeAlpha(index, opacities)]
      : []),
    ...(moves ? [] : hold),
  ];
  if (blended) {
    const picture = `[${index}:${stream}]${picturePart.join(",")}`;
    if (fills)
      return [
        `${picture},format=gbrp[q${index}]`,
        `[${blended.onto}][q${index}]${[blendFilter(blended.mode, placement.opacity), ...after].join(",")}`,
      ].join(";");
    // Add sums what each picture contributes, which is the picture over black.
    if (blended.mode === "add")
      return [
        `${picture}[a${index}q]`,
        `[${blended.onto}]split[b${index}k][u${index}k]`,
        `[b${index}k]lutrgb=0:0:0[z${index}k]`,
        `[z${index}k][a${index}q]overlay=format=gbrp[q${index}]`,
        `[u${index}k][q${index}]${[blendFilter(blended.mode), ...after].join(",")}`,
      ].join(";");
    // The mix shows through the picture's own alpha. Naming the format keeps FFmpeg from choosing
    // one without alpha for the filters before it.
    return [
      `${picture},format=gbrap,split[a${index}q][c${index}q]`,
      `[a${index}q]alphaextract[a${index}k]`,
      `[c${index}q]format=gbrp[c${index}k]`,
      `[${blended.onto}]split[b${index}k][u${index}k]`,
      `[b${index}k][c${index}k]${blendFilter(blended.mode)}[m${index}k]`,
      `[m${index}k][a${index}k]alphamerge[q${index}]`,
      `[u${index}k][q${index}]${["overlay=format=gbrp", ...after].join(",")}`,
    ].join(";");
  }
  if (alone)
    return `[${index}:${stream}]${[...picturePart, ...after].join(",")}`;
  return [
    `[${index}:${stream}]${picturePart.join(",")}[q${index}]`,
    ...(onto
      ? []
      : [
          `color=c=${beneath}:s=${frame.width}x${frame.height}:r=${rate},format=gbrp[b${index}]`,
        ]),
    // The page colour never ends, so the picture ends the composite. Over a composite, a still's
    // last frame has no duration, so the composite beneath ends it.
    `[${onto ?? `b${index}`}][q${index}]${[`overlay=format=gbrp${target ? `:x=${target.left}:y=${target.top}` : ""}${onto ? "" : ":shortest=1"}`, ...after].join(",")}`,
  ].join(";");
}

type Landing = { left: number; top: number; width: number; height: number };
type FrameSize = { width: number; height: number };

const fillsFrame = ({ left, top, width, height }: Landing, frame: FrameSize) =>
  left <= 0 &&
  top <= 0 &&
  left + width >= frame.width &&
  top + height >= frame.height;

/**
 * The part of a picture laid over the whole frame that shows. Resizing to whole pixels can leave a
 * pixel shape just off square, which FFmpeg would refuse to join with other parts.
 */
const cropToFrame = ({ left, top }: Landing, frame: FrameSize) =>
  `crop=${frame.width}:${frame.height}:${-left}:${-top},setsar=1`;

/**
 * Lays a straight-alpha picture drawn at `size` for the box rectangle `rect` on a larger sheet
 * with its shadow beneath: the size and box rectangle of the sheet, where the picture lies on it,
 * and the filter. The first frame casts the shadow of the whole run.
 */
function castShadow(
  index: number,
  { x, y, blur, color }: NonNullable<Placement["shadow"]>,
  size: { width: number; height: number },
  rect: { left: number; top: number; right: number; bottom: number },
) {
  const across = size.width / (rect.right - rect.left);
  const down = size.height / (rect.bottom - rect.top);
  const reach = (shift: number) => Math.max(0, Math.ceil(shift + 3 * blur));
  const left = Math.ceil(reach(-x) * across);
  const top = Math.ceil(reach(-y) * down);
  const sheet = {
    width: left + size.width + Math.ceil(reach(x) * across),
    height: top + size.height + Math.ceil(reach(y) * down),
  };
  const [red, green, blue, alpha = 255] = color
    .slice(1)
    .match(/../g)!
    .map((channel) => Number.parseInt(channel, 16));
  const cast = [
    "trim=end_frame=1",
    `pad=${sheet.width}:${sheet.height}:${left + Math.round(x * across)}:${top + Math.round(y * down)}:color=black@0`,
    ...(blur
      ? [`gblur=sigma=${blur * across}:sigmaV=${blur * down}:steps=4:planes=8`]
      : []),
    `lutrgb=r=${red}:g=${green}:b=${blue}:a=val*${alpha / 255}`,
    "loop=loop=-1:size=1",
    HELD_TIMES,
  ];
  return {
    left,
    top,
    size: sheet,
    shown: {
      left: rect.left - left / across,
      top: rect.top - top / down,
      right: rect.left + (sheet.width - left) / across,
      bottom: rect.top + (sheet.height - top) / down,
    },
    filter: `split[n${index}][h${index}];[h${index}]${cast.join(",")}[o${index}];[o${index}][n${index}]overlay=x=${left}:y=${top}:format=gbrp:shortest=1`,
  };
}

/**
 * A premultiplied picture blurred on a larger sheet that holds the blur's reach, as `castShadow` lays
 * one out. A picture laid unwarped at `laid` keeps only the part of the sheet inside the frame.
 */
function softened(
  blur: number,
  size: { width: number; height: number },
  rect: { left: number; top: number; right: number; bottom: number },
  laid: { left: number; top: number } | null,
  frame: { width: number; height: number },
) {
  const across = size.width / (rect.right - rect.left);
  const down = size.height / (rect.bottom - rect.top);
  // The sheet is a whole number of the smaller picture's pixels, so enlarging it moves nothing.
  const shrink = shrinkFor(blur * Math.min(across, down));
  const whole = (length: number) => shrink * Math.ceil(length / shrink);
  const left = whole(3 * blur * across);
  const top = whole(3 * blur * down);
  const sheet = {
    width: whole(2 * left + size.width),
    height: whole(2 * top + size.height),
  };
  const small = { width: sheet.width / shrink, height: sheet.height / shrink };
  const filters = [
    `pad=${sheet.width}:${sheet.height}:${left}:${top}:color=black@0`,
    ...(shrink > 1 ? [`scale=${small.width}:${small.height}:flags=area`] : []),
    `gblur=sigma=${(blur * across) / shrink}:sigmaV=${(blur * down) / shrink}:steps=3`,
  ];
  if (!laid)
    return {
      size: small,
      shown: {
        left: rect.left - left / across,
        top: rect.top - top / down,
        right: rect.left + (sheet.width - left) / across,
        bottom: rect.top + (sheet.height - top) / down,
      },
      target: null,
      filters,
    };
  // A pixel more on each side, which the enlarged edge reads.
  const within = (start: number, length: number, limit: number) => {
    const from = Math.min(
      length - 1,
      Math.max(0, Math.floor(-start / shrink) - 1),
    );
    const to = Math.min(length, Math.ceil((limit - start) / shrink) + 1);
    return { from, length: Math.max(1, to - from) };
  };
  const x = within(laid.left - left, small.width, frame.width);
  const y = within(laid.top - top, small.height, frame.height);
  const kept = { width: x.length * shrink, height: y.length * shrink };
  const dx = x.from * shrink - left;
  const dy = y.from * shrink - top;
  return {
    size: kept,
    shown: {
      left: rect.left + dx / across,
      top: rect.top + dy / down,
      right: rect.left + (dx + kept.width) / across,
      bottom: rect.top + (dy + kept.height) / down,
    },
    target: { ...kept, left: laid.left + dx, top: laid.top + dy },
    filters: [
      ...filters,
      `crop=${x.length}:${y.length}:${x.from}:${y.from}`,
      ...(shrink > 1
        ? [`scale=${kept.width}:${kept.height}:flags=bicubic`]
        : []),
    ],
  };
}

const secondsOf = (frames: number, fps: Fps) =>
  Number(((frames * fps.den) / fps.num).toFixed(6));

/** Runs a `fade` timed from a transition's own start, which can come before this run's. */
const fadeFrom = (
  transition: { start: number },
  start: number,
  fps: Fps,
  fade: string,
) => {
  const into = secondsOf(start - transition.start, fps);
  return [`setpts=round(PTS+${into}/TB)`, fade, `setpts=round(PTS-${into}/TB)`];
};

/** A dissolve's opacity ramp on a picture with alpha, which can begin before this run. */
const dissolveFade = (
  dissolve: NonNullable<Piece["dissolve"]>,
  start: number,
  fps: Fps,
) => [
  "format=gbrap",
  ...fadeFrom(
    dissolve,
    start,
    fps,
    `fade=t=${dissolve.edge}:st=0:d=${secondsOf(dissolve.frames, fps)}:alpha=1`,
  ),
];

/** The half of a dip in which its picture shows, to or from black. It can end between frames. */
const dipFade = (dip: NonNullable<Piece["dip"]>, start: number, fps: Fps) => {
  const half = secondsOf(dip.frames / 2, fps);
  return [
    `settb=${fps.den}/${2 * fps.num}`,
    ...fadeFrom(
      dip,
      start,
      fps,
      `fade=t=${dip.edge}:st=${dip.edge === "in" ? half : 0}:d=${half}`,
    ),
    `settb=${fps.den}/${fps.num}`,
  ];
};

/** The size a placed video is resampled to before it is cropped, and how that fits its box. */
function fittedPicture(
  { shape, video, moves }: Piece,
  placement: Placement,
  frame: { width: number; height: number },
) {
  // A 1:1 punch-in needs only a crop. Shrinking it to the frame and enlarging
  // it again would lose the detail the Camera scene zoomed in to keep.
  if (
    !shape &&
    video &&
    !moves &&
    placement.scaleX > 1 &&
    placement.scaleX === placement.scaleY &&
    Object.values(placement.crop).every((edge) => edge === 0)
  ) {
    const target = wholePixels(
      placement,
      contentRect("fill", frame, frame),
      frame,
    );
    const stored = displaySize(video.metadata);
    if (target?.width === stored.width && target.height === stored.height)
      return { fit: "fill" as const, picture: stored };
  }
  if (!shape || shape.fit === "fill")
    return { fit: "fill" as const, picture: frame };
  const content = contentRect(shape.fit, shape, frame);
  const shown = visibleRect(content, placement.crop, frame);
  const picture = shown && cropSize(content, shown, shape, placement);
  if (!picture)
    throw new Error("A placed clip cropped between its pixels was planned.");
  return { fit: shape.fit, picture };
}

/**
 * Where an opaque, ungraded video placed on whole pixels lands, when it can stay in the delivery's
 * YUV, as a plain cut does, without the trip through RGB. Its edges must be even, for 4:2:0, unless
 * they all lie outside the frame, as a punch-in's do. Null otherwise.
 */
function yuvPlacement(piece: Piece, frame: { width: number; height: number }) {
  const { placement } = piece;
  if (
    !placement ||
    piece.still ||
    piece.cutout ||
    piece.blend ||
    piece.clipMask ||
    piece.cubes.length ||
    piece.ownMask ||
    piece.dip ||
    piece.moves ||
    placement.radius ||
    placement.shadow ||
    placement.blur ||
    placement.opacity < 1
  )
    return null;
  const { fit, picture } = fittedPicture(piece, placement, frame);
  const content = contentRect(fit, picture, frame);
  const shown = visibleRect(content, placement.crop, frame);
  const target = shown && wholePixels(placement, shown, frame);
  if (!shown || !target) return null;
  const across = picture.width / (content.right - content.left);
  const down = picture.height / (content.bottom - content.top);
  const pixels = (value: number) => Number(value.toFixed(6));
  const crop = {
    left: pixels((shown.left - content.left) * across),
    top: pixels((shown.top - content.top) * down),
    width: pixels((shown.right - shown.left) * across),
    height: pixels((shown.bottom - shown.top) * down),
  };
  const edges = [...Object.values(crop), ...Object.values(target)];
  const even = edges.every((value) => value % 2 === 0);
  const covers = fillsFrame(target, frame);
  return even || (covers && edges.every(Number.isInteger))
    ? {
        crop,
        target,
        even,
        covers,
        whole: crop.width === picture.width && crop.height === picture.height,
      }
    : null;
}

export type VideoEncoder = "libx264" | "h264_nvenc";
type EncoderOptions = Parameters<typeof buildEncoderArgs>[0];

/**
 * The encoder settings for every part of one export: the capture path's libx264 preset, or
 * NVENC's equivalent tier.
 */
export function sourceEncoder(
  input: Pick<
    Encoding,
    "plan" | "fps" | "quality" | "crf" | "bitrate" | "maxBitrate" | "bufferSize"
  >,
  encoder: VideoEncoder,
): EncoderOptions {
  const preset = getEncoderPreset(input.quality, "mp4");
  const gpu = encoder === "h264_nvenc" ? NVENC[input.quality] : undefined;
  return {
    fps: input.fps,
    width: input.plan.width,
    height: input.plan.height,
    codec: "h264",
    preset: gpu?.preset ?? preset.preset,
    quality: gpu?.quality ?? input.crf ?? preset.quality,
    bitrate: input.crf === undefined ? input.bitrate : undefined,
    maxBitrate: input.maxBitrate,
    bufferSize: input.bufferSize,
    pixelFormat: preset.pixelFormat,
    useGpu: gpu !== undefined,
  };
}

/** Encodes one closed GOP so parts join without re-encoding. */
export function partEncoderArgs({
  encoder,
  frames,
  inputs,
  playing,
  graph,
  outputPath,
  workers,
  cpus,
  decodeThreads,
}: Pick<
  EncodePart,
  "encoder" | "outputPath" | "workers" | "cpus" | "decodeThreads"
> & {
  frames: number;
  inputs: string[][];
  /** The most inputs any one piece draws from. The pieces play in turn, so only these decode at once. */
  playing: number;
  graph: string;
}) {
  const worker = Math.max(1, Math.floor(cpus / workers));
  const decoder = Math.min(
    decodeThreads ?? Infinity,
    Math.max(1, Math.floor(worker / playing)),
  );
  const args = buildEncoderArgs(
    {
      ...encoder,
      threads: { worker, decoder },
      lockGopForChunkConcat: true,
      gopSize: frames,
    },
    // HyperFrames locks the GOP for libx264 only. NVENC starts each part on an IDR frame, and
    // one GOP keeps it free of later I-frames. NVENC refuses a GOP no longer than its B-frames
    // plus one (3 at p5 and p7, and H.264 allows 4), so a part of a few frames takes a GOP of 6,
    // which still ends with the part.
    [
      ...["-loglevel", "info", "-copyts"],
      ...["-filter_complex_threads", String(worker)],
      // The encoder sets the first input's limit. FFmpeg resets it at every -i.
      ...inputs.flatMap((args, index) =>
        index === 0 ? args : ["-threads", String(decoder), ...args],
      ),
      ...["-filter_complex", graph, "-map", "[v]"],
      // An MXF's timecode would also become a track that no other piece of the film has.
      ...withoutSourceTags,
      ...["-frames:v", String(frames)],
      ...(encoder.useGpu ? ["-g", String(Math.max(frames, 6))] : []),
    ],
    outputPath,
    encoder.useGpu ? "nvenc" : null,
  );
  // The encoder arguments convert screenshots. These frames are converted in the graph.
  const capture = args.indexOf("-vf");
  if (capture === -1 || args.lastIndexOf("-vf") !== capture)
    throw new Error(
      "Cutroom's direct export no longer matches HyperFrames' encoder arguments. Review the HyperFrames upgrade.",
    );
  args.splice(capture, 2);
  return args;
}

type EncodePart = {
  pieces: Piece[];
  outputPath: string;
  fps: Fps;
  width: number;
  height: number;
  encoder: EncoderOptions;
  signal: AbortSignal;
  timeout: number;
  cpus: number;
  workers: number;
  decodeThreads?: number;
  onFrames: (frames: number) => void;
  cache?: NonNullable<Awaited<ReturnType<typeof sourcePartCache>>>;
};

function plainVideo(piece: SourceSegment | Piece) {
  return (
    !piece.overlays &&
    !piece.still &&
    !piece.placement &&
    !piece.grade &&
    !piece.adjustments?.length &&
    !piece.dissolve &&
    !piece.dip &&
    !piece.under &&
    !piece.zoom
  );
}

function cacheablePiece(piece: Piece) {
  return !!piece.video?.revision && plainVideo(piece);
}

/** Encodes one part's pieces in a single FFmpeg process, retrying only the pieces that missed. */
async function encodePart(input: EncodePart) {
  let reported = 0;
  const report = (frames: number) => {
    if (frames <= reported) return;
    input.onFrames(frames - reported);
    reported = frames;
  };
  const first = await encodePartAttempt(input, new Set(), report);
  if (!first.size) return;
  for (const { ordinal, src } of first.values())
    console.warn(
      `Picture ${ordinal} of ${src} did not verify after its seek, so its part decodes again from ${RETRY_KEYFRAMES} keyframes earlier.`,
    );
  const second = await encodePartAttempt(input, new Set(first.keys()), report);
  const missed = second.values().next().value;
  if (missed) {
    const { ordinal, src } = missed;
    throw new Error(
      `Could not verify picture ${ordinal} in ${src} after decoding again from ${RETRY_KEYFRAMES} keyframes earlier.`,
    );
  }
}

async function encodePartAttempt(
  input: EncodePart,
  retry: ReadonlySet<number>,
  report: (frames: number) => void,
) {
  const { fps, width, height, pieces } = input;
  // Each picture opens its own input: the pieces in order, then the pictures beneath them and the
  // title layers, as they come.
  const inputs: string[][] = [];
  const sources: string[] = [];
  const chains: string[] = [];
  const maskInputs = new Map<string, { index: number; digest: string }>();
  /** Opens a mask as one held picture, and returns its input. */
  const openMask = (
    { path, digest }: Mask,
    { width, height }: { width: number; height: number },
    rgb = false,
  ) => {
    const open = maskInputs.get(path);
    if (open) return open.index;
    const index = opened++;
    inputs[index] = [
      "-f",
      "rawvideo",
      "-pixel_format",
      ...(rgb
        ? ["gbrp", "-color_range", "pc"]
        : ["yuv420p", "-colorspace", "bt709", "-color_range", "tv"]),
      "-video_size",
      `${width}x${height}`,
      "-framerate",
      rate,
      "-i",
      path,
    ];
    maskInputs.set(path, { index, digest });
    return index;
  };
  const checks = new Map<number, ReturnType<typeof ordinalDecode>>();
  const rate = `${fps.num}/${fps.den}`;
  const frame = { width, height };
  let opened = pieces.length;
  /**
   * One picture's run from input `index`, graded, resized and placed, over the RGB composite
   * labelled `onto` when it has one, then the lower composite's `adjustments`, unlabelled: in RGB
   * for more compositing, or delivered.
   */
  const draw = (
    piece: Piece,
    index: number,
    adjustments: string[],
    rgb: boolean,
    onto?: string,
    /** Fades a still by its own dissolve, which the stack does for the pictures in it. */
    fades = false,
  ) => {
    const frames = piece.end - piece.start;
    const stored = piece.video && displaySize(piece.video.metadata);
    // Looking up colours is most of an export's work, so a larger picture shrinks before its grade.
    const shrinks =
      !!stored &&
      !piece.placement &&
      width <= stored.width &&
      height <= stored.height &&
      width * height < stored.width * stored.height;
    const graded = gradeFilters(
      piece.cubes,
      piece.cutout || piece.still?.translucent,
      shrinks ? decodedAt(frame) : decoded,
    );
    const dimmed = piece.dip ? dipFade(piece.dip, piece.start, fps) : [];
    const finish = rgb ? [] : delivered;
    const moves =
      piece.moves &&
      perFrame(piece.moves, piece).map((move) => ({
        ...piece.placement!,
        ...move,
      }));
    sources[index] = piece.src;
    if (piece.zoom && (piece.still || piece.placement))
      throw new Error(`${piece.src} was planned zoomed and placed.`);
    if (piece.still) {
      const { still, placement } = piece;
      if (!placement || !still.width || !still.height)
        throw new Error(`${piece.src} was planned without its size.`);
      inputs[index] = ["-framerate", rate, "-i", piece.path];
      // A still is drawn once, then held for the run: alone, as its composite over the page colour.
      const hold = [
        "trim=end_frame=1",
        `loop=loop=${frames - 1}:size=1:start=0`,
        HELD_TIMES,
        // An adjustment grades the dimmed picture.
        ...(dimmed.length ? [...dimmed, ...adjustments] : []),
        ...(fades && piece.dissolve
          ? dissolveFade(piece.dissolve, piece.start, fps)
          : []),
      ];
      const early = onto || dimmed.length || moves;
      return placed({
        index,
        fit: still.fit,
        picture: { width: still.width, height: still.height },
        placement,
        moves,
        frame,
        rate,
        after: early ? finish : [...finish, ...hold],
        grading: graded,
        adjustments: dimmed.length ? [] : adjustments,
        hold: early ? hold : [],
        onto,
        blend: piece.blend,
        mask: piece.clipMask,
        translucent: still.translucent,
      });
    }
    // Dimming the finished picture spares it a trip through RGB, which would soften its colour.
    const last = !rgb && !adjustments.length && !piece.placement;
    const grade =
      dimmed.length && !graded.length && !last
        ? ["scale=flags=accurate_rnd+full_chroma_int", "format=gbrp", ...dimmed]
        : [...graded, ...(last ? [] : dimmed)];
    // Resizing first can make older FFmpeg versions infer a different source matrix.
    // For plain footage, do the colour conversion at source size and resize afterwards.
    if (!piece.video || !stored)
      throw new Error(`${piece.src} was planned without a presentation index.`);
    const { metadata, source, toneMap } = piece.video;
    const fitted =
      piece.placement && fittedPicture(piece, piece.placement, frame);
    // Tone mapping is slow, so a larger HDR picture shrinks first, as the preview's copy of it does.
    const drawn = fitted?.picture ?? frame;
    const shrunk =
      toneMap && drawn.width <= stored.width && drawn.height <= stored.height;
    const size = shrunk ? drawn : stored;
    const slots = picturesAt(
      directPiece(piece, fps, source),
      source,
      fps,
      piece.start,
      piece.end,
    );
    const ordinals: number[] = [];
    const starts: number[] = [];
    for (const [slot, ordinal] of slots.entries()) {
      if (ordinal === null)
        throw new Error(
          `${piece.src} has no picture at export frame ${piece.start + slot}.`,
        );
      if (ordinals.at(-1) !== ordinal) {
        ordinals.push(ordinal);
        starts.push(slot);
      }
    }
    const decode = ordinalDecode(
      source,
      ordinals,
      index,
      retry.has(index) ? RETRY_KEYFRAMES : 0,
    );
    checks.set(index, decode);
    inputs[index] = [
      ...localMediaInputOptions,
      ...decode.args,
      "-i",
      piece.path,
    ];
    // Set each selected ordinal on its first output slot. The extra EOF frame gives
    // the fps filter a definite end, even when the final picture spans many slots.
    starts.push(frames);
    const slotAt = (start: number, end: number): string => {
      if (end - start === 1) return String(starts[start]);
      const mid = (start + end) >>> 1;
      return `if(lt(N\\,${mid})\\,${slotAt(start, mid)}\\,${slotAt(mid, end)})`;
    };
    const slot = starts.every((frame, index) => frame === index)
      ? "N"
      : slotAt(0, starts.length);
    const layer = [
      ...decode.filters,
      "tpad=stop_mode=clone:stop=1",
      `settb=1/${fps.num}`,
      `setpts=(${slot})*${fps.den}`,
      `fps=${rate}:start_time=0`,
      ...(shrunk
        ? [`scale=${drawn.width}:${drawn.height}:flags=bicubic,setsar=1`]
        : []),
      ...(toneMap ?? sdrCanvasColourFilters(metadata)),
    ];
    const shade = piece.ownMask
      ? [
          `null[own${index}];color=black:s=${width}x${height}:r=${rate},format=gbrp,trim=end_frame=1[own${index}k];[own${index}][own${index}k][${openMask(piece.ownMask, frame, true)}:v]maskedmerge`,
        ]
      : [];
    const sampleSize = piece.placement ? frame : size;
    if (
      fitted &&
      (size.width !== fitted.picture.width ||
        size.height !== fitted.picture.height)
    )
      // Without the matrix, FFmpeg 7 drops the one the colour filters just set and converts twice.
      layer.push(
        `scale=${fitted.picture.width}:${fitted.picture.height}:out_color_matrix=bt709:flags=bicubic`,
      );
    const resize =
      (sampleSize.width === width && sampleSize.height === height) ||
      (shrinks && graded.length)
        ? null
        : `scale=${width}:${height}:flags=bicubic${piece.shape ? ",setsar=1" : ""}`;
    // Keep finer chroma until after resampling. Ordinary 4:2:0 needs no intermediate.
    const format =
      resize && !/^yuvj?420p/.test(metadata.pixelFormat ?? "")
        ? ["format=yuv444p", resize, deliveryFormat]
        : [deliveryFormat, ...(resize ? [resize] : [])];
    const trim = [`trim=end_frame=${frames}`, "setpts=PTS-STARTPTS"];
    // The graded picture in RGB at the frame's size, under the lower composite's grades.
    const composite = [
      ...(!grade.length
        ? ["scale=flags=accurate_rnd+full_chroma_int", "format=gbrp"]
        : []),
      ...(resize ? [resize] : []),
      ...shade,
      ...(piece.zoom ? [zoomFilter(piece, piece.zoom, frame)] : []),
      ...adjustments,
    ];
    const delivery =
      adjustments.length || piece.zoom || shade.length
        ? [...composite, deliveryMatrix, deliveryFormat]
        : [deliveryMatrix, ...format];
    const yuv = !rgb && yuvPlacement(piece, frame);
    if (yuv && (!adjustments.length || (yuv.covers && !onto))) {
      const { crop, target, even, covers, whole } = yuv;
      const resized =
        target.width !== crop.width || target.height !== crop.height;
      const picture = [
        ...layer,
        // 4:2:0 cannot be cut at an odd pixel, so the chroma is kept whole until the frame is.
        ...(whole && !even
          ? [
              `scale=${target.width}:${target.height}:out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int`,
              "format=yuv444p",
            ]
          : [
              deliveryMatrix,
              even ? deliveryFormat : "format=yuv444p",
              `crop=${crop.width}:${crop.height}:${crop.left}:${crop.top}`,
              ...(resized
                ? [`scale=${target.width}:${target.height}:flags=bicubic`]
                : []),
            ]),
        ...(covers ? [cropToFrame(target, frame)] : []),
        ...(adjustments.length
          ? [decoded, ...adjustments, deliveryMatrix]
          : []),
        ...(covers ? [deliveryFormat] : []),
      ];
      if (covers && !onto)
        return `[${index}:${source.stream}]${[...picture, deliveryTags, ...trim].join(",")}`;
      const at = covers ? { left: 0, top: 0 } : target;
      // The page colour is converted once and held, one frame longer than the picture's run.
      const canvas = `color=c=${(piece.placement!.beneath ?? "#000000").replace("#", "0x")}:s=${width}x${height}:r=${rate},format=gbrp,${deliveryMatrix},${deliveryFormat},trim=end_frame=1,loop=loop=${frames}:size=1[b${index}];[b${index}]`;
      return [
        `[${index}:${source.stream}]${picture.join(",")}[q${index}]`,
        `${onto ? `[${onto}]` : canvas}[q${index}]${[`overlay=x=${at.left}:y=${at.top}${onto ? "" : ":shortest=1"}`, ...trim, deliveryTags].join(",")}`,
      ].join(";");
    }
    if (piece.placement && fitted)
      return placed({
        index,
        ...fitted,
        placement: piece.placement,
        moves,
        frame,
        rate,
        after: [...finish, ...trim],
        before: layer,
        grading: shade.length
          ? [...(grade.length ? grade : [decoded, "format=gbrp"]), ...shade]
          : grade,
        adjustments,
        stream: source.stream,
        onto,
        blend: piece.blend,
        mask: piece.clipMask,
        opaque: !piece.cutout,
      });
    if (onto) throw new Error(`${piece.src} was planned over another picture.`);
    return `[${index}:${source.stream}]${[...layer, ...grade, ...(rgb ? composite : [...delivery, deliveryTags]), ...(last ? dimmed : []), ...trim].join(",")}`;
  };
  /**
   * The pictures composited bottom-up, each from its own input: the lowest drawn whole or over
   * the RGB composite labelled `onto`, each above placed over the ones before it. Unlabelled, like
   * `draw`. Delivered, several composite in YUV when every placed picture can.
   */
  const stack = (
    layers: { piece: Piece; input: number }[],
    adjustments: string[],
    rgb: boolean,
    onto?: string,
  ) => {
    const [only] = layers;
    if (layers.length === 1)
      return draw(only!.piece, only!.input, adjustments, rgb, onto);
    // A blend or a see-through picture reads finished colours, so grades over the stack wait for the whole of it.
    const over = layers.some(
      ({ piece }, order) => piece.blend || (order && seeThrough(piece)),
    )
      ? adjustments
      : [];
    const each = over.length ? [] : adjustments;
    const yuv =
      !rgb &&
      !adjustments.length &&
      layers.every(({ piece }) =>
        piece.placement ? yuvPlacement(piece, frame) : !piece.still,
      );
    const composite = layers.reduce<string | undefined>(
      (below, { piece, input }) => {
        if (below === undefined) return draw(piece, input, each, !yuv, onto);
        chains.push(`${below}[c${input}]`);
        return draw(piece, input, each, !yuv, `c${input}`);
      },
      undefined,
    )!;
    return [composite, ...over, ...(yuv || rgb ? [] : delivered)].join(",");
  };
  /** The first input each piece opens beyond its own. */
  const further: number[] = [];
  for (const [index, piece] of pieces.entries()) {
    further.push(opened);
    const composited = piece.finish?.length ? `c${index}_0` : `p${index}`;
    if (piece.finish?.length)
      chains.push(
        ...finishChains(
          piece,
          piece.finish,
          composited,
          `p${index}`,
          openMask,
          input,
        ),
      );
    const out = piece.mask ? `lit${index}` : composited;
    const darken = (mask: Mask, from: string, to: string) =>
      chains.push(
        `color=black:s=${width}x${height}:r=${rate},format=yuv420p,trim=end_frame=1[${from}k]`,
        `[${from}][${from}k][${openMask(mask, frame)}:v]maskedmerge,${deliveryTags}[${to}]`,
      );
    if (piece.mask) darken(piece.mask, out, composited);
    const adjustments = adjustmentFilters(piece.adjustmentCubes);
    const overTitle = adjustmentFilters(piece.overTitleCubes);
    const layers = [
      ...(piece.under ?? []).map((layer) => ({
        piece: layer,
        input: opened++,
      })),
      { piece, input: index },
    ];
    // Whether the finished picture is in YUV until the grades over a title, and hides the page.
    const ungraded =
      !adjustments.length &&
      layers.every(({ piece }, order) => {
        if (piece.cubes.length || piece.ownMask || piece.dissolve) return false;
        if (!piece.placement) return !piece.still && !piece.zoom;
        const placed = yuvPlacement(piece, frame);
        return !!placed && (order > 0 || placed.covers);
      });
    // Cutouts and stills over a title composite in RGB, and so do titles under a grade over any other
    // picture. Otherwise a title blends in matching BT.709 YUV so fully clear title pixels leave the
    // normalized source samples alone.
    const rgb =
      !!piece.foregrounds &&
      ((overTitle.length > 0 && !ungraded) ||
        piece.foregrounds.some((layer) => !("overlay" in layer)));
    // A vignette or box under a title reads the picture as delivered.
    const bareRgb = rgb && !piece.underMask && !piece.underFinish?.length;
    const fade = layers.findIndex((layer) => layer.piece.dissolve);
    const fading = layers[fade];
    let page: string | null | undefined;
    let base: string;
    if (fading?.piece.dissolve) {
      // The browser fades one picture with a linear opacity ramp over the ones beneath it, in
      // RGB, then grades the blend: the stack drawn with that picture, laid over the stack drawn
      // without it. The pictures above it open again for the second. The fade counts from the
      // dissolve's own start, which can come before this run's.
      const { dissolve } = fading.piece;
      const ramp = dissolveFade(dissolve, piece.start, fps).join(",");
      const lower = stack(layers.slice(0, fade), [], true);
      const above = layers.slice(fade + 1);
      const covering = !fading.piece.placement && !fading.piece.still;
      chains.push(
        covering
          ? `${lower}[m${index}]`
          : `${lower},split[l${index}][m${index}]`,
        `${stack([fading, ...above], [], true, covering ? undefined : `l${index}`)}[a${index}]`,
      );
      const without = above.length ? `u${index}` : `m${index}`;
      if (above.length)
        chains.push(
          `${stack(
            above.map((layer) => ({ ...layer, input: opened++ })),
            [],
            true,
            `m${index}`,
          )}[u${index}]`,
        );
      chains.push(`[a${index}]${ramp}[f${index}]`);
      base = `[${without}][f${index}]${["overlay=format=gbrp", ...adjustments, ...(bareRgb ? [] : delivered)].join(",")}`;
    } else {
      // Upper adjustments grade the transparent track composite, not the page behind it.
      page =
        rgb && overTitle.length ? layers[0]!.piece.placement?.beneath : null;
      if (page)
        chains.push(
          `color=c=black@0:s=${width}x${height}:r=${rate},format=gbrap,trim=end_frame=${piece.end - piece.start}[clear${index}]`,
        );
      base = stack(
        layers,
        adjustments,
        bareRgb,
        page ? `clear${index}` : undefined,
      );
    }
    if (!piece.foregrounds) {
      chains.push(`${base}[${out}]`);
      continue;
    }
    if (piece.underMask || piece.underFinish?.length) {
      // These work on the finished picture, before the title is drawn on it.
      const bare = rgb ? `g${index}` : `s${index}_0`;
      const boxed = piece.underFinish?.length ? `v${index}_0` : bare;
      const lit = piece.underMask ? `u${index}_0` : boxed;
      chains.push(`${base}[${lit}]`);
      if (piece.underMask) darken(piece.underMask, lit, boxed);
      if (piece.underFinish?.length)
        chains.push(
          ...finishChains(
            piece,
            piece.underFinish,
            boxed,
            bare,
            openMask,
            input,
          ),
        );
      if (rgb) chains.push(`[${bare}]${decoded},format=gbrp[s${index}_0]`);
    } else chains.push(`${base}[s${index}_0]`);
    const finish = rgb
      ? [...overTitle, ...(page ? ["format=gbrap"] : delivered)].join(",")
      : overTitle.length
        ? [decoded, ...overTitle, ...delivered].join(",")
        : deliveryTags;
    // Each overlay draws over the ones below it, as the browser stacks their tracks.
    for (const [order, foreground] of piece.foregrounds.entries()) {
      const layer = opened++;
      const below = `s${index}_${order}`;
      const last = order === piece.foregrounds.length - 1;
      const above = last
        ? `,${finish}[${page ? `graded${index}` : out}]`
        : `[s${index}_${order + 1}]`;
      if (!("overlay" in foreground)) {
        const picture = draw(foreground, layer, [], true, below, true);
        chains.push(`${picture}${above}`);
        continue;
      }
      const offset = piece.start - foreground.start;
      // A held picture is stored once, so start from the one showing when this piece begins.
      inputs[layer] = [
        ...(offset > 0
          ? [
              ...["-noaccurate_seek", "-ss"],
              `${Math.floor((offset * fps.den * 1e6) / fps.num)}us`,
            ]
          : []),
        "-i",
        foreground.path,
      ];
      const title = `[${layer}:v]`;
      const held = [
        // Repeat the last picture before `fps`, which drops one that ends before the piece begins.
        "tpad=stop=-1:stop_mode=clone",
        `fps=${rate}:start_time=${(offset * fps.den) / fps.num}`,
        `trim=end_frame=${piece.end - piece.start}`,
        `settb=1/${fps.num}`,
        `setpts=N*${fps.den}`,
      ].join(",");
      // The title layer is limited-range BT.709 with straight alpha; naming the matrix keeps the
      // conversion from depending on how FFmpeg carries the tag.
      if (rgb)
        chains.push(
          `${title}scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd,format=gbrap,${held}[title${index}_${order}]`,
          `[${below}][title${index}_${order}]overlay=shortest=1:format=gbrp:alpha=straight${above}`,
        );
      else
        chains.push(
          `${title}${deliveryMatrix},format=yuva420p,${held}[title${index}_${order}]`,
          `[${below}][title${index}_${order}]overlay=shortest=1:format=yuv420:alpha=straight${above}`,
        );
    }
    if (page)
      chains.push(
        `color=c=${page.replace("#", "0x")}:s=${width}x${height}:r=${rate},format=gbrp[page${index}]`,
        `[page${index}][graded${index}]overlay=shortest=1:format=gbrp,${delivered.join(",")}[${out}]`,
      );
  }
  const total = pieces.reduce((sum, piece) => sum + piece.end - piece.start, 0);
  // Each piece is tagged BT.709 limited-range 4:2:0, as the capture path writes.
  const graph =
    `${chains.join(";")};${pieces.map((_, index) => `[p${index}]`).join("")}concat=n=${pieces.length}:v=1:a=0,settb=${fps.den}/${fps.num},setpts=N[v]`
      // A graded picture that is delivered at once goes from 16 bits straight to 4:2:0.
      .replaceAll(
        /(?<=:interp=tetrahedral),format=gbrp(\|gbrap)?(?=,scale=out_color_matrix)/g,
        "",
      );
  const args = partEncoderArgs({
    ...input,
    frames: total,
    inputs,
    playing: Math.max(
      ...further.map(
        (from, index) => 1 + (further[index + 1] ?? opened) - from,
      ),
    ),
    graph,
  });
  const cached =
    input.cache &&
    !retry.size &&
    input.cache.path(
      pieces.map(({ video, start, end, clipStart, mediaStart }) => [
        video?.revision,
        start,
        end,
        clipStart,
        mediaStart,
      ]),
      args.slice(0, -1).map((arg) => maskInputs.get(arg)?.digest ?? arg),
    );
  const fresh = async () => {
    if (input.signal.aborted) return false;
    const [runtimeMatches, revisions] = await Promise.all([
      input.cache?.runtimeMatches(),
      Promise.all(pieces.map(({ path }) => readPictureRevision(path))),
    ]);
    return (
      runtimeMatches === true &&
      !input.signal.aborted &&
      pieces.every(
        ({ video }, index) => video?.revision === revisions[index]?.revision,
      )
    );
  };
  const valid = (path: string) => validSourcePart(path, total, input.signal);
  if (cached) {
    const restored = await restoreSourcePart(
      cached,
      input.outputPath,
      fresh,
      valid,
    ).catch(() => false);
    if (input.signal.aborted) {
      await rm(input.outputPath, { force: true }).catch(() => {});
      input.signal.throwIfAborted();
    }
    if (restored) {
      report(total);
      return new Map<number, { ordinal: number; src: string }>();
    }
    // Unlink rejected hits and partial copies before FFmpeg can overwrite the cached inode.
    await rm(input.outputPath, { force: true });
  }
  let reported = 0;
  const result = await runFfmpeg(args, {
    signal: input.signal,
    timeout: input.timeout,
    onStderr: (chunk) => {
      const counts = [...chunk.matchAll(/frame=\s*(\d+)/g)];
      const frames = Number(counts.at(-1)?.[1] ?? reported);
      if (frames > reported) {
        reported = frames;
        report(frames);
      }
      for (const decode of checks.values()) decode.read(chunk);
    },
  });
  if (input.signal.aborted) {
    await rm(input.outputPath, { force: true }).catch(() => {});
    input.signal.throwIfAborted();
  }
  const mismatches = new Map(
    [...checks].flatMap(([index, decode]) => {
      const ordinal = decode.unverified();
      return ordinal === undefined
        ? []
        : [[index, { ordinal, src: sources[index]! }] as const];
    }),
  );
  const empty = /nothing was written|output file is empty/i.test(result.stderr);
  if (!result.success && (!mismatches.size || !empty))
    throw new Error(
      `Encoding from the source failed: ${result.stderr.slice(-2000)}`,
    );
  if (!mismatches.size) {
    if (cached)
      await saveSourcePart(input.outputPath, cached, fresh, valid).catch(
        () => {},
      );
    input.signal.throwIfAborted();
    report(total);
  }
  return mismatches;
}

type Encoding = {
  plan: DirectPlan;
  pieces: Piece[];
  workDir: string;
  fps: Fps;
  quality: "draft" | "standard" | "high";
  crf?: number;
  bitrate?: string;
  maxBitrate?: string;
  bufferSize?: string;
  /** Encode with NVENC, which the server's probe found working. */
  gpu: boolean;
  /** Parts encoding at once, fewer than `PARALLEL_ENCODES` when memory is short. */
  encoders?: number;
  /** Additional limit per decoder when memory is short. */
  decodeThreads?: number;
  engineConfig: EngineConfig;
  partCache?: { dir: string; projectDir: string };
  /** The title layers, which may still be capturing: parts with a title wait for them. */
  titles?: Promise<TitleLayer[]>;
  signal: AbortSignal;
};

/**
 * An AbortController that forwards aborts from `parent` and returns an `unlink`
 * cleanup so `parent` never retains the listener after the scope settles.
 */
function linkAbort(parent: AbortSignal) {
  const controller = new AbortController();
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, unlink: () => {} };
  }
  const forward = () => controller.abort(parent.reason);
  parent.addEventListener("abort", forward, { once: true });
  return {
    controller,
    unlink: () => parent.removeEventListener("abort", forward),
  };
}

/**
 * Awaits `titles` unless `signal` aborts first, removing the abort listener as
 * soon as `titles` settles.
 */
function awaitTitles(
  titles: Promise<TitleLayer[]>,
  signal: AbortSignal,
): Promise<TitleLayer[]> {
  if (signal.aborted) {
    titles.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<TitleLayer[]>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    titles.then(
      (layers) => {
        signal.removeEventListener("abort", onAbort);
        resolve(layers);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Encodes the plan's source runs a few parts at once, each one closed GOP, so they join with
 * each other and with captured parts without re-encoding. With `gpu`, NVENC encodes them; if any
 * part fails, libx264 encodes every part again, so an export never mixes the two encoders. A
 * chosen CRF is libx264's scale, so it always encodes with libx264.
 */
export async function encodeSourceParts(
  input: Encoding & {
    onFrames: (frames: number) => void;
    /** Throw `NvencError` when NVENC fails, for a caller that encodes more than the parts again. */
    nvencOnly?: boolean;
  },
): Promise<{
  parts: EncodedPart[];
  encoder: VideoEncoder;
  /** Why NVENC failed, when libx264 encoded the parts instead. */
  gpuFailure?: string;
}> {
  input.signal.throwIfAborted();
  const { plan, fps } = input;
  const partsDir = join(input.workDir, "parts");
  await mkdir(partsDir, { recursive: true });
  const parts = partition(input.pieces).map((pieces, index) => ({
    pieces,
    start: pieces[0]!.start,
    end: pieces.at(-1)!.end,
    path: join(partsDir, `source-${String(index).padStart(4, "0")}.mp4`),
  }));
  const titled = (part: (typeof parts)[number]) =>
    part.pieces.some((piece) =>
      piece.overlays?.some((layer) => typeof layer === "string"),
    );
  // Untitled parts go first, so they encode while the title layers are captured.
  const queue = [
    ...parts.filter((part) => !titled(part)),
    ...parts.filter(titled),
  ];
  const layered = async (part: (typeof parts)[number], signal: AbortSignal) => {
    const layers =
      titled(part) && input.titles
        ? await awaitTitles(input.titles, signal)
        : [];
    return part.pieces.map((piece) => {
      if (!piece.overlays) return piece;
      const foregrounds = piece.overlays.map((overlay) => {
        if (typeof overlay !== "string")
          return { ...overlay, start: piece.start, end: piece.end };
        const layer = layers.find(
          (layer) =>
            layer.overlay === overlay &&
            layer.start <= piece.start &&
            piece.start < layer.end,
        );
        if (!layer)
          throw new Error(`Missing transparent layer for "${overlay}".`);
        return layer;
      });
      return { ...piece, foregrounds };
    });
  };
  const cpus = cpuBudget();
  const workers = Math.min(
    input.encoders ?? PARALLEL_ENCODES,
    parts.length,
    cpus,
  );
  const encodeAll = async (encoder: VideoEncoder) => {
    const options = sourceEncoder(input, encoder);
    // The first failure stops the other parts; every FFmpeg has exited once they settle.
    const { controller: failed, unlink } = linkAbort(input.signal);
    const { signal } = failed;
    let firstFailure: PromiseRejectedResult | undefined;
    let encoded = 0;
    let results: PromiseSettledResult<void>[];
    try {
      const cache =
        encoder === "libx264" &&
        input.partCache &&
        parts.some(({ pieces }) => pieces.every(cacheablePiece))
          ? await sourcePartCache(
              input.partCache.dir,
              input.partCache.projectDir,
              signal,
            ).catch(() => undefined)
          : undefined;
      input.signal.throwIfAborted();
      let next = 0;
      results = await Promise.allSettled(
        Array.from({ length: workers }, async () => {
          while (next < queue.length && !signal.aborted) {
            const part = queue[next++]!;
            await layered(part, signal)
              .then((pieces) =>
                encodePart({
                  pieces,
                  outputPath: part.path,
                  fps,
                  width: plan.width,
                  height: plan.height,
                  encoder: options,
                  signal,
                  timeout: input.engineConfig.ffmpegEncodeTimeout,
                  workers,
                  cpus,
                  decodeThreads: input.decodeThreads,
                  cache:
                    cache && part.pieces.every(cacheablePiece)
                      ? cache
                      : undefined,
                  onFrames: (frames) => {
                    encoded += frames;
                    input.onFrames(frames);
                  },
                }),
              )
              .catch((error: unknown) => {
                if (!signal.aborted) {
                  firstFailure ??= { status: "rejected", reason: error };
                  failed.abort();
                }
                throw error;
              });
          }
        }),
      );
    } finally {
      unlink();
    }
    input.signal.throwIfAborted();
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    // The lane that failed, not a sibling its failure stopped.
    const failure =
      firstFailure ??
      rejected.find(
        ({ reason }) =>
          !(reason instanceof Error && reason.name === "AbortError"),
      ) ??
      rejected[0];
    return { failure, encoded };
  };
  const done = (encoder: VideoEncoder) => ({
    encoder,
    parts: parts.map(({ start, end, path }) => ({ start, end, path })),
  });
  let gpuFailure: string | undefined;
  if (input.gpu && input.crf === undefined) {
    const nvenc = await encodeAll("h264_nvenc");
    if (!nvenc.failure) return done("h264_nvenc");
    // A failed title capture is not the encoder's failure: it stops the export here.
    if (input.titles) await awaitTitles(input.titles, input.signal);
    const { reason } = nvenc.failure;
    if (input.nvencOnly)
      throw new NvencError(
        reason instanceof Error ? reason.message : String(reason),
        { cause: reason },
      );
    gpuFailure = nvencReason(reason);
    console.warn(
      "NVENC could not encode this export, so libx264 encodes it:",
      reason instanceof Error ? reason.message : reason,
    );
    input.onFrames(-nvenc.encoded);
  }
  const x264 = await encodeAll("libx264");
  if (x264.failure) throw x264.failure.reason;
  return { ...done("libx264"), gpuFailure };
}

/** Exports a range drawn entirely from its sources, with the planner's own audio mix. */
export async function exportDirect(
  input: Encoding & {
    html: string;
    projectDir: string;
    outputPath: string;
    audioStage: typeof runAudioStage;
    collectAudio: (html: string) => AudioElement[];
    progress: Progress;
  },
) {
  const { plan, fps, signal, engineConfig } = input;
  const frames = plan.frames.end - plan.frames.start;
  let pendingAudio = true;
  let videoFinished = false;
  let audioProgress: RenderProgress | undefined;
  const reportAudio = (update: RenderProgress) =>
    input.progress({
      progress: update.progress,
      stage: update.currentStage,
      stageProgress: update.stageProgress,
    });
  let encoded = 0;
  const audioWork = join(input.workDir, "audio", "plan", "work");
  const { controller: branches, unlink } = linkAbort(signal);
  const branchSignal = branches.signal;
  // Record the first sibling failure before aborting its peers, so the real
  // failure is surfaced instead of an aborted sibling's AbortError.
  let firstFailure: ExportStageError | undefined;
  let settled = false;
  const fail = (stage: "encode" | "process_audio", error: unknown) => {
    if (settled || signal.aborted || branchSignal.aborted) return;
    firstFailure ??= new ExportStageError(stage, error);
    branches.abort();
  };
  const report = (done: number) => {
    if (branchSignal.aborted) return;
    encoded += done;
    input.progress({
      progress: 5 + (90 * encoded) / frames,
      stage: `Encoding frame ${encoded}/${frames} from the source`,
      stageProgress: { code: "encode", done: encoded, total: frames },
    });
  };
  let videoResult: PromiseSettledResult<
    Awaited<ReturnType<typeof encodeSourceParts>>
  >;
  let audioResult: PromiseSettledResult<
    Awaited<ReturnType<typeof input.audioStage>>
  >;
  try {
    // Capture is already running. Handle its failure before the first await,
    // even if the first video part doesn't need titles.
    input.titles?.then(undefined, (error: unknown) => {
      fail("encode", error);
    });
    signal.throwIfAborted();
    await mkdir(audioWork, { recursive: true });
    signal.throwIfAborted();
    if (firstFailure) throw firstFailure;
    const masterFxChain = parseMasterFxChain(input.html);
    const audios = input.collectAudio(input.html);
    signal.throwIfAborted();
    report(0);
    const video = encodeSourceParts({
      ...input,
      signal: branchSignal,
      onFrames: report,
    }).then(
      (result) => {
        videoFinished = true;
        if (pendingAudio && audioProgress && !branchSignal.aborted)
          reportAudio(audioProgress);
        return result;
      },
      (error: unknown) => {
        fail("encode", error);
        throw error;
      },
    );
    const onProgress = rangeAudioProgress(95, 98, (update) => {
      if (branchSignal.aborted) return;
      audioProgress = update;
      if (videoFinished) reportAudio(update);
    });
    const audio = mixRangeAudio(
      {
        composition: {
          audios,
          masterFxChain,
        },
        totalFrames: plan.durationFrames,
        workDir: audioWork,
      },
      { fps, frames: plan.frames },
      (stage) =>
        input.audioStage({
          ...stage,
          masterFxChain,
          projectDir: input.projectDir,
          workDir: audioWork,
          ffmpegProcessTimeout: engineConfig.ffmpegProcessTimeout,
          audioGain: engineConfig.audioGain,
          abortSignal: branchSignal,
          assertNotAborted: () => branchSignal.throwIfAborted(),
          onProgress,
        }),
    ).then(
      (result) => {
        pendingAudio = false;
        if (result.audioError && !result.hasAudio)
          fail("process_audio", result.audioError);
        return result;
      },
      (error: unknown) => {
        fail("process_audio", error);
        throw error;
      },
    );
    // Settle both before reading either, so every FFmpeg process has exited.
    [videoResult, audioResult] = await Promise.allSettled([video, audio]);
  } finally {
    settled = true;
    unlink();
  }
  signal.throwIfAborted();
  if (firstFailure) throw firstFailure;
  if (videoResult.status === "rejected")
    throw new ExportStageError("encode", videoResult.reason);
  if (audioResult.status === "rejected")
    throw new ExportStageError("process_audio", audioResult.reason);

  if (audioResult.value.audioError && !audioResult.value.hasAudio)
    throw new ExportStageError("process_audio", audioResult.value.audioError);

  input.progress({
    progress: 98,
    stage: "Assembling",
    stageProgress: { code: "assemble" },
  });
  await alignRangeAudio({
    videoPath: videoResult.value.parts.map((part) => part.path),
    audioPath: audioResult.value.hasAudio
      ? audioResult.value.audioOutputPath
      : null,
    outputPath: input.outputPath,
    fps,
    frames: plan.frames,
    signal,
  });
  return {
    audioLoweredDb: audioResult.value.audioLoweredDb,
    encoder: videoResult.value.encoder,
    gpuFailure: videoResult.value.gpuFailure,
  };
}
