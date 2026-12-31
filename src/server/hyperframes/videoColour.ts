import type { VideoMetadata } from "@hyperframes/engine";
import {
  chromeColourGuess,
  usesPreviewColourMatrix,
} from "../../shared/videoColour.ts";

type SdrSource = Pick<
  VideoMetadata,
  | "width"
  | "height"
  | "rotation"
  | "sampleAspectRatio"
  | "videoCodec"
  | "colorSpace"
  | "colorRange"
  | "hasAlpha"
  | "alphaPlaneDecoded"
>;

/** Codecs whose alpha HyperFrames decodes from a sidecar plane, unless a probe found none. */
const sidecarAlphaCodecs = new Set(["vp8", "vp9"]);
/** Transfers Chrome draws unchanged, as sRGB. */
const srgbTransfers = new Set([
  "",
  "unknown",
  "bt709",
  "smpte170m",
  "iec61966-2-1",
]);
/** Tags FFmpeg's colorspace filter converts from, as ffprobe names them. */
const matrices = new Set([
  "bt709",
  "fcc",
  "bt470bg",
  "smpte170m",
  "smpte240m",
  "bt2020nc",
]);
const primaries = new Set([
  "bt709",
  "bt470m",
  "bt470bg",
  "smpte170m",
  "smpte240m",
  "film",
  "bt2020",
]);
const transfers = new Set([
  ...srgbTransfers,
  "bt470m",
  "bt470bg",
  "smpte240m",
  "linear",
]);

const tagged = (value: string | undefined) =>
  value && value !== "unknown" ? value : undefined;

export { chromeColourGuess };

/**
 * FFmpeg's colorspace filter refuses an odd width or height, so an odd picture repeats its last
 * column or row for the conversion and loses it again afterwards.
 */
function atEvenSize(
  { width, height, rotation, sampleAspectRatio }: SdrSource,
  colorspace: string,
) {
  // Every caller stretches non-square pixels to an even width first.
  const stored = [sampleAspectRatio ? 0 : width % 2, height % 2];
  const [right, bottom] =
    Math.abs(rotation ?? 0) % 180 === 90 ? stored.toReversed() : stored;
  if (!right && !bottom) return [colorspace];
  return [
    `pad=iw+${right}:ih+${bottom}`,
    `fillborders=right=${right}:bottom=${bottom}:mode=smear`,
    colorspace,
    `crop=iw-${right}:ih-${bottom}:0:0:exact=1`,
  ];
}

/**
 * FFmpeg filters that give extracted SDR frames the colours Chrome draws for the same video.
 * Chrome uses a tagged BT.709 matrix to resolve missing primaries, then converts the gamut and
 * transfer to sRGB. HyperFrames copies only the matrix guess, so BT.601 footage, including every
 * untagged SD H.264 file, exported more saturated than the editor showed it.
 */
export function chromeSdrColourFilters(
  metadata: SdrSource,
  output: "rgb" | "jpeg" = "rgb",
) {
  const guess = chromeColourGuess(metadata.height, metadata.videoCodec);
  const taggedMatrix = tagged(metadata.colorSpace?.colorSpace);
  const matrix = taggedMatrix ?? guess;
  const primary =
    tagged(metadata.colorSpace?.colorPrimaries) ??
    (matrix === "bt709" ? "bt709" : guess);
  const transfer = metadata.colorSpace?.colorTransfer ?? "";
  const drawnAsIs = primary === "bt709" && srgbTransfers.has(transfer);
  // FFmpeg's colorspace filter drops alpha, so transparent footage keeps the plain passthrough.
  const mayHaveAlpha =
    metadata.hasAlpha ||
    (sidecarAlphaCodecs.has(metadata.videoCodec) &&
      metadata.alphaPlaneDecoded !== false);
  const convertible =
    !mayHaveAlpha &&
    matrices.has(matrix) &&
    primaries.has(primary) &&
    transfers.has(transfer);
  if ((drawnAsIs && output === "rgb") || !convertible)
    return taggedMatrix ? [] : [`setparams=colorspace=${matrix}`];
  const range = metadata.colorRange === "pc" ? "pc" : "tv";
  const sourceTransfer = srgbTransfers.has(transfer) ? "srgb" : transfer;
  // Browsers decode a JPEG as full-range BT.601, regardless of the source's matrix.
  const destination =
    output === "jpeg"
      ? "space=smpte170m:primaries=bt709:trc=srgb:range=pc"
      : "space=bt709:primaries=bt709:trc=srgb:range=tv";
  const colorspace = `colorspace=ispace=${matrix}:iprimaries=${primary}:itrc=${sourceTransfer}:irange=${range}:${destination}`;
  if (output === "rgb") return atEvenSize(metadata, colorspace);
  return [
    // FFmpeg 7 can negotiate full-range JPEG pixels at the preceding scale.
    // Keep limited-range input limited until colorspace expands it.
    ...(range === "tv" ? ["format=yuv420p"] : []),
    colorspace,
  ];
}

/** Match the footage compositor for the SDR footage it converts directly. */
export function previewSdrColourFilters(metadata: SdrSource) {
  const guess = chromeColourGuess(metadata.height, metadata.videoCodec);
  const primaries = tagged(metadata.colorSpace?.colorPrimaries) ?? guess;
  const transfer = tagged(metadata.colorSpace?.colorTransfer) ?? guess;
  if (!usesPreviewColourMatrix(primaries, transfer))
    return chromeSdrColourFilters(metadata);
  return tagged(metadata.colorSpace?.colorSpace)
    ? []
    : [`setparams=colorspace=${guess}`];
}
