import { readFile } from "node:fs/promises";
import { projectPath } from "../projects/path.ts";
import {
  contentRect,
  coversFrame,
  cropsWholePixels,
  seeThrough,
  visibleRect,
} from "./directPlacement.ts";
import type {
  DirectPlan,
  DirectPlanRefusal,
  SourceLayer,
} from "./directSchema.ts";

type Still = { width: number; height: number; translucent: boolean };

/**
 * A PNG's size, if the browser draws its pixels as stored: no colour profile, gamma or
 * chromaticities to convert, no EXIF orientation and no animation.
 */
function png(bytes: Buffer): Still | string {
  let translucent = false;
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
    if (
      ["iCCP", "cICP", "cHRM", "gAMA", "mDCv", "cLLi", "eXIf", "acTL"].includes(
        type,
      )
    )
      return `it has a ${type} chunk`;
    if (type === "tRNS") translucent = true;
    if (type === "IDAT")
      return header ? { ...header, translucent } : "it has no header";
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
    if (marker === 0xe1 && orientation(segment) !== 1)
      return "it is rotated by EXIF";
    if (
      marker === 0xe2 &&
      segment.toString("latin1", 0, 12) === "ICC_PROFILE\0"
    )
      return "it has a colour profile";
    if (marker === 0xee) return "it has an Adobe colour transform";
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (marker > 0xc2) return "it is not a baseline or progressive JPEG";
      const components = segment[5]!;
      if (components !== 1 && components !== 3)
        return `it has ${components} colour components`;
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

async function readStill(path: string): Promise<Still | string> {
  const bytes = await readFile(path);
  if (bytes.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")))
    return png(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  return "it is not a PNG or JPEG";
}

/**
 * Reads each still the plan draws and gives it its size. A still FFmpeg cannot draw as the browser
 * does, or that would show what lies beneath it when nothing known lies there, goes to the browser,
 * and the server log says why. A still that hides everything beneath it drops the pictures there.
 */
export async function placeStills(
  plan: DirectPlan,
  projectDir: string,
): Promise<DirectPlan | DirectPlanRefusal> {
  const stills = new Map<string, Still | string>();
  const segments: DirectPlan["segments"] = [];
  const frame = { width: plan.width, height: plan.height };
  const size = async <Layer extends SourceLayer>(
    layer: Layer,
    lowest: boolean,
  ): Promise<{ layer: Layer; covers: boolean } | string> => {
    if (!layer.still || !layer.placement) return { layer, covers: false };
    let still = stills.get(layer.src);
    if (still === undefined) {
      // The browser asks the capture server for the decoded path, which this same boundary checks.
      still = await projectPath(
        { path: projectDir },
        decodeURIComponent(layer.src),
      )
        .then(readStill)
        .catch(() => "it is not a readable file in the project");
      stills.set(layer.src, still);
    }
    const { placement } = layer;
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
        placed = shown.length ? { ...top.layer, under: shown } : top.layer;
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
