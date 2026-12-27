// Modified by Cutroom to convert WebM capture colors, preserve alpha and label chroma positions.
export const SDR_RGB_TO_BT709_FILTER = "scale=out_color_matrix=bt709:out_range=tv:flags=neighbor";

export const SDR_BT709_TV_SETPARAMS_FILTER =
  "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";

export const SDR_RGB_TO_TAGGED_BT709_FILTER = `${SDR_RGB_TO_BT709_FILTER},${SDR_BT709_TV_SETPARAMS_FILTER}`;

export const SDR_CAPTURE_TO_BT709_FILTER = `scale=in_color_matrix=bt601:in_range=pc:flags=neighbor+accurate_rnd,format=gbrp,${SDR_RGB_TO_TAGGED_BT709_FILTER}`;

/**
 * FFmpeg copies "center" from a JPEG screenshot, but the capture filter keeps the colour sample of
 * each pair's left pixel. A player that follows the label would shift the colour by half a pixel.
 */
export const captureChromaLabelArgs = (codec: "h264" | "h265"): string[] => [
  "-bsf:v",
  `${codec === "h264" ? "h264" : "hevc"}_metadata=chroma_sample_loc_type=0`,
];

export const sdrFilterKeepingAlpha = (pixelFormat: string): string =>
  pixelFormat.startsWith("yuva") ? SDR_RGB_TO_TAGGED_BT709_FILTER : SDR_CAPTURE_TO_BT709_FILTER;

// Chrome captures sRGB. JPEG screenshots use BT.601 YUV, while PNG and raw
// frames arrive as RGB. Convert to limited-range BT.709 YUV and keep the sRGB transfer.
export const SDR_CAPTURE_TO_WEBM_FILTER =
  "scale=in_color_matrix=bt601:in_range=pc:out_color_matrix=bt709:out_range=tv:flags=neighbor+accurate_rnd,setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709:range=tv";
