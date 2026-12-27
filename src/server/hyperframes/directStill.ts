import { open, readFile } from "node:fs/promises";
import { projectPath } from "../projects/path.ts";
import {
  contentRect,
  coversFrame,
  cropsWholePixels,
  seeThrough,
  visibleRect,
} from "./directPlacement.ts";
import type { stillPainter, VectorSize } from "./redrawStill.ts";
import type {
  DirectPlan,
  DirectPlanRefusal,
  SourceLayer,
} from "./directSchema.ts";

type Still = {
  width: number;
  height: number;
  translucent: boolean;
  /** The plain PNG the browser redrew it as. */
  painted?: string;
};

/** The largest file the browser is asked to redraw. */
const MAX_REPAINT_BYTES = 100_000_000;
/** A file the browser draws differently from its stored pixels, so it is redrawn first. */
const REPAINT = "repaint";
/** PQ and HLG, as PNG and AVIF number them. */
const HDR_TRANSFERS = [16, 18];

/**
 * A PNG's size, if the browser draws its pixels as stored: no colour profile, gamma or
 * chromaticities to convert and no EXIF orientation.
 */
function png(bytes: Buffer): Still | string {
  let translucent = false;
  let repaint = false;
  let header: Omit<Still, "translucent"> | undefined;
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "IHDR") {
      header = {
        width: bytes.readUInt32BE(at + 8),
        height: bytes.readUInt32BE(at + 12),
      };
      // Grey with alpha, or colour with alpha.
      translucent ||= [4, 6].includes(bytes[at + 17]!);
    }
    if (type === "acTL") return "it is animated";
    if (type === "cICP" && HDR_TRANSFERS.includes(bytes[at + 9]!))
      return "it is HDR";
    repaint ||= ["cICP", "iCCP", "cHRM", "gAMA", "eXIf"].includes(type);
    if (type === "tRNS") translucent = true;
    if (type === "IDAT") {
      if (repaint) return REPAINT;
      return header ? { ...header, translucent } : "it has no header";
    }
    at += 12 + length;
  }
  return "it ends before its pixels";
}

/** The EXIF orientation in an APP1 segment, 1 when it has none. */
function orientation(exif: Buffer) {
  if (exif.toString("latin1", 0, 6) !== "Exif\0\0") return 1;
  const tiff = exif.subarray(6);
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (at: number) =>
    little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const u32 = (at: number) =>
    little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
  const directory = u32(4);
  for (let entry = 0; entry < u16(directory); entry++) {
    const at = directory + 2 + entry * 12;
    if (u16(at) === 0x0112) return u16(at + 8);
  }
  return 1;
}

/**
 * A baseline or progressive JPEG's size, if the browser draws it as decoded: grey or YCbCr, no
 * colour profile, no Adobe colour transform and no rotation.
 */
function jpeg(bytes: Buffer): Still | string {
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) return "its markers are unreadable";
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    const segment = bytes.subarray(at + 4, at + 2 + length);
    if (marker === 0xe1 && orientation(segment) !== 1) return REPAINT;
    if (
      marker === 0xe2 &&
      segment.toString("latin1", 0, 12) === "ICC_PROFILE\0"
    )
      return REPAINT;
    if (marker === 0xee) return REPAINT;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (marker > 0xc2) return REPAINT;
      const components = segment[5]!;
      if (components !== 1 && components !== 3) return REPAINT;
      return {
        height: segment.readUInt16BE(1),
        width: segment.readUInt16BE(3),
        translucent: false,
      };
    }
    if (marker === 0xda) break;
    at += 2 + length;
  }
  return "it has no frame header";
}

/** Why a WebP or AVIF cannot be drawn from one plain picture: it moves, or it is HDR. */
function modern(bytes: Buffer) {
  const tag = (at: number) => bytes.toString("latin1", at, at + 4);
  if (tag(0) === "RIFF" && tag(8) === "WEBP")
    return tag(12) === "VP8X" && bytes[20]! & 2 ? "it is animated" : REPAINT;
  if (tag(4) !== "ftyp") return "it is not a PNG, JPEG, WebP or AVIF";
  const brands = bytes.toString("latin1", 8, bytes.readUInt32BE(0));
  if (brands.includes("avis")) return "it is animated";
  if (!brands.includes("avif")) return "it is not a PNG, JPEG, WebP or AVIF";
  const colour = bytes.indexOf("nclx", 0, "latin1");
  return colour > 0 && HDR_TRANSFERS.includes(bytes.readUInt16BE(colour + 6))
    ? "it is HDR"
    : REPAINT;
}

/** Why an SVG cannot be drawn from one picture: it moves on its own, or has no size to scale from. */
function svg(bytes: Buffer) {
  const text = bytes.toString("utf8");
  if (/<(animate|set)|@keyframes|animation/i.test(text))
    return "it is animated";
  return /<svg[^>]*\sviewBox=/i.test(text) ? REPAINT : "it has no viewBox";
}

async function readPngSize(path: string) {
  await using file = await open(path);
  const { buffer } = await file.read(Buffer.alloc(24), 0, 24, 0);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function readStill(
  path: string,
  painter: ReturnType<typeof stillPainter>,
  vector: VectorSize | undefined,
): Promise<Still | string> {
  const bytes = await readFile(path);
  const isPng = bytes
    .subarray(0, 8)
    .equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"));
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const read = vector
    ? svg(bytes)
    : isPng
      ? png(bytes)
      : isJpeg
        ? jpeg(bytes)
        : modern(bytes);
  if (read !== REPAINT) return read;
  if (bytes.length > MAX_REPAINT_BYTES)
    return "it is too large to redraw first";
  const painted = await painter.paint(bytes, vector);
  const { width, height } = await readPngSize(painted.path);
  return {
    width,
    height,
    translucent: painted.translucent,
    painted: painted.path,
  };
}

/**
 * Reads each still the plan draws and gives it its size. A still FFmpeg cannot draw as the browser
 * does, or that would show what lies beneath it when nothing known lies there, goes to the browser,
 * and the server log says why. A still that hides everything beneath it drops the pictures there.
 * The plan names pictures the painter made, so the painter is released once the plan is drawn.
 */
export async function placeStills(
  plan: DirectPlan,
  projectDir: string,
  painter: ReturnType<typeof stillPainter>,
  signal?: AbortSignal,
): Promise<DirectPlan | DirectPlanRefusal> {
  try {
    return await place(plan, projectDir, painter, signal);
  } finally {
    await painter.close();
  }
}

/** Each SVG is drawn once, large enough for the largest size any run shows it at. */
function vectorSizes({ segments, width, height }: DirectPlan) {
  const sizes = new Map<string, VectorSize>();
  const layers = segments.flatMap((segment) =>
    segment.kind === "source"
      ? [
          segment,
          ...(segment.under ?? []),
          ...(segment.overlays ?? []).filter(
            (layer) => typeof layer !== "string",
          ),
        ]
      : [],
  );
  for (const { src, still, placement, moves } of layers) {
    if (!still || !placement || !/\.svg$/i.test(src)) continue;
    const scale = Math.max(
      ...(moves ?? [placement]).flatMap(({ scaleX, scaleY }) => [
        scaleX,
        scaleY,
      ]),
    );
    const known = sizes.get(src);
    sizes.set(src, {
      fills: known?.fills || still.fit !== "contain",
      width: Math.max(known?.width ?? 0, Math.ceil(width * scale)),
      height: Math.max(known?.height ?? 0, Math.ceil(height * scale)),
    });
  }
  return sizes;
}

async function place(
  plan: DirectPlan,
  projectDir: string,
  painter: ReturnType<typeof stillPainter>,
  signal: AbortSignal | undefined,
): Promise<DirectPlan | DirectPlanRefusal> {
  const stills = new Map<string, Still | string>();
  const segments: DirectPlan["segments"] = [];
  const frame = { width: plan.width, height: plan.height };
  const vectors = vectorSizes(plan);
  const size = async <Layer extends SourceLayer>(
    layer: Layer,
    lowest: boolean,
  ): Promise<{ layer: Layer; covers: boolean } | string> => {
    if (!layer.still || !layer.placement) return { layer, covers: false };
    const { placement } = layer;
    let still = stills.get(layer.src);
    if (still === undefined) {
      // The browser asks the capture server for the decoded path, which this same boundary checks.
      still = await Promise.resolve()
        .then(() =>
          projectPath({ path: projectDir }, decodeURIComponent(layer.src)),
        )
        .then((path) => readStill(path, painter, vectors.get(layer.src)))
        .catch((error: unknown) => {
          signal?.throwIfAborted();
          return error instanceof Error ? error.message : String(error);
        });
      stills.set(layer.src, still);
    }
    if (typeof still === "string") return `${layer.src}: ${still}`;
    const content = contentRect(layer.still.fit, still, frame);
    const shown = visibleRect(content, placement.crop, frame);
    if (!shown) return `${layer.src} is cropped away`;
    if (!cropsWholePixels(content, shown, still))
      return `${layer.src} is cropped between its pixels`;
    const covers =
      !still.translucent &&
      !layer.dissolve &&
      !layer.blend &&
      !layer.clipMask &&
      (layer.moves ?? [placement]).every((move) =>
        coversFrame({ ...placement, ...move }, shown, frame),
      );
    if (lowest && !placement.beneath && !covers)
      return `${layer.src} shows what lies beneath it`;
    return {
      layer: {
        ...layer,
        still: {
          ...layer.still,
          width: still.width,
          height: still.height,
          ...(still.translucent && { translucent: true as const }),
          ...(still.painted && { painted: still.painted }),
        },
      },
      covers,
    };
  };
  for (const segment of plan.segments) {
    let refusal: string | undefined;
    let placed = segment;
    if (segment.kind === "source") {
      const { under = [], ...picture } = segment;
      const top = await size(picture, !under.length);
      const beneath: { layer: (typeof under)[number]; covers: boolean }[] = [];
      for (const [index, layer] of under.entries()) {
        const sized = await size(layer, index === 0);
        if (typeof sized === "string") {
          refusal = sized;
          break;
        }
        beneath.push(sized);
      }
      const overlays: NonNullable<typeof segment.overlays> = [];
      for (const layer of segment.overlays ?? []) {
        const sized =
          typeof layer === "string" ? { layer } : await size(layer, false);
        if (typeof sized === "string") {
          refusal ??= sized;
          break;
        }
        overlays.push(sized.layer);
      }
      if (typeof top === "string") refusal = top;
      else if (!refusal) {
        const shown = top.covers
          ? []
          : beneath
              .slice(
                Math.max(
                  0,
                  beneath.findLastIndex(({ covers }) => covers),
                ),
              )
              .map(({ layer }) => layer);
        placed = {
          ...top.layer,
          ...(shown.length && { under: shown }),
          ...(overlays.length && { overlays }),
        };
        // A grade over a see-through picture waits for the whole stack, which must cover the page.
        const clear = [...shown.slice(1), top.layer].find(seeThrough);
        if (
          segment.adjustments?.length &&
          shown[0]?.placement?.beneath &&
          clear &&
          !clear.blend
        )
          refusal = `${clear.src} shows what lies beneath it`;
      }
    }
    if (refusal)
      console.info(
        `Capturing frames ${segment.start} to ${segment.end}: ${refusal}.`,
      );
    const drawn = refusal
      ? {
          kind: "capture" as const,
          start: segment.start,
          end: segment.end,
          reason: refusal,
        }
      : placed;
    const previous = segments.at(-1);
    if (
      drawn.kind === "capture" &&
      previous?.kind === "capture" &&
      previous.reason === drawn.reason
    )
      previous.end = drawn.end;
    else segments.push({ ...drawn });
  }
  if (!segments.some((segment) => segment.kind === "source"))
    return {
      reason: "No frame shows a clip FFmpeg can draw",
      captures: segments.filter((segment) => segment.kind === "capture"),
    };
  return { ...plan, segments };
}
