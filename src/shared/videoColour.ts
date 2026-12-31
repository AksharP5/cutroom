/** Codecs whose untagged video Chrome plays the same at every size, unlike H.264 and VP8. */
const sizelessCodecs = new Set(["vp9", "av1"]);

export const SOFTWARE_RENDERER =
  /swiftshader|llvmpipe|softpipe|software|basic render/i;

/**
 * The matrix and primaries Chrome assumes for an untagged video when it draws with the GPU. Drawing
 * in software, as test machines do, it plays every untagged VP9 and AV1 as BT.601.
 */
export const chromeColourGuess = (
  height: number,
  codec: string,
  alpha = false,
) =>
  (sizelessCodecs.has(codec) ? !alpha : height >= 720) ? "bt709" : "smpte170m";

/** The primaries and transfers the editor's footage compositor draws with matrix arithmetic. */
export function usesPreviewColourMatrix(primaries: string, transfer: string) {
  const plain = (value: string) => value === "bt709" || value === "smpte170m";
  return plain(primaries) && plain(transfer);
}

// Convert SMPTE 170M primaries to sRGB in linear light, as FFmpeg does for
// export. Both use a D65 white point.
export const smpte170mToSrgb = [
  [0.9395421, 0.0501814, 0.0102766],
  [0.0177722, 0.9657929, 0.0164349],
  [-0.0016216, -0.0043697, 1.0059913],
] as const;

// A canvas copy of a VideoFrame decodes its YCbCr matrix but skips the gamut
// conversion a colour-managed video element performs during playback.
const matrix = smpte170mToSrgb.map((row) => row.join(" ") + " 0 0").join(" ");
const filter = `<svg xmlns="http://www.w3.org/2000/svg"><filter id="rgb" x="0" y="0" width="1" height="1" color-interpolation-filters="linearRGB"><feColorMatrix values="${matrix} 0 0 0 1 0"/></filter></svg>`;
export const smpte170mFilter = `url("data:image/svg+xml,${encodeURIComponent(filter)}#rgb")`;
