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
  | "pixelFormat"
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

const mayHaveAlpha = ({ hasAlpha, videoCodec, alphaPlaneDecoded }: SdrSource) =>
  hasAlpha ||
  (sidecarAlphaCodecs.has(videoCodec) && alphaPlaneDecoded !== false);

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
  const alpha = mayHaveAlpha(metadata);
  const guess = chromeColourGuess(metadata.height, metadata.videoCodec, alpha);
  const taggedMatrix = tagged(metadata.colorSpace?.colorSpace);
  const matrix = taggedMatrix ?? guess;
  const primary =
    tagged(metadata.colorSpace?.colorPrimaries) ??
    (matrix === "bt709" ? "bt709" : guess);
  const transfer = metadata.colorSpace?.colorTransfer ?? "";
  const drawnAsIs = primary === "bt709" && srgbTransfers.has(transfer);
  // FFmpeg's colorspace filter drops alpha, so transparent footage keeps the plain passthrough.
  const convertible =
    !alpha &&
    matrices.has(matrix) &&
    primaries.has(primary) &&
    transfers.has(transfer);
  if ((drawnAsIs && output === "rgb") || !convertible)
    return taggedMatrix ? [] : [`setparams=colorspace=${matrix}`];
  const full = metadata.colorRange === "pc";
  const sourceTransfer = srgbTransfers.has(transfer) ? "srgb" : transfer;
  const colorspace = `colorspace=ispace=${matrix}:iprimaries=${primary}:itrc=${sourceTransfer}`;
  // A yuvj format always means full range. The colorspace filter would keep it on the limited
  // picture it makes, and the next filter would squeeze the range a second time.
  const limited =
    full && metadata.pixelFormat?.startsWith("yuvj")
      ? metadata.pixelFormat.replace("yuvj", "yuv")
      : undefined;
  if (output === "rgb")
    return [
      ...(limited ? ["scale=out_range=tv", `format=${limited}`] : []),
      ...atEvenSize(
        metadata,
        `${colorspace}:irange=${full && !limited ? "pc" : "tv"}:space=bt709:primaries=bt709:trc=srgb:range=tv`,
      ),
    ];
  return [
    // FFmpeg 7 can negotiate full-range JPEG pixels at the preceding scale.
    // Keep limited-range input limited until colorspace expands it.
    ...(full ? [] : ["format=yuv420p"]),
    // Browsers decode a JPEG as full-range BT.601, regardless of the source's matrix.
    `${colorspace}:irange=${full ? "pc" : "tv"}:space=smpte170m:primaries=bt709:trc=srgb:range=pc`,
  ];
}

/** Match the footage compositor for the SDR footage it converts directly. */
export function previewSdrColourFilters(metadata: SdrSource) {
  const guess = chromeColourGuess(
    metadata.height,
    metadata.videoCodec,
    mayHaveAlpha(metadata),
  );
  const primaries = tagged(metadata.colorSpace?.colorPrimaries) ?? guess;
  const transfer = tagged(metadata.colorSpace?.colorTransfer) ?? guess;
  if (!usesPreviewColourMatrix(primaries, transfer))
    return chromeSdrColourFilters(metadata);
  return tagged(metadata.colorSpace?.colorSpace)
    ? []
    : [`setparams=colorspace=${guess}`];
}
