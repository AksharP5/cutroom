import { mediaSettings } from "../../shared/media";

export function tileWidth(video: {
  width: number;
  height: number;
  pixelAspect: number;
}) {
  return Math.max(
    2,
    Math.round(
      (video.width * video.pixelAspect * mediaSettings.tileHeight) /
        video.height /
        2,
    ) * 2,
  );
}
export function scaleFilter(video: {
  width: number;
  height: number;
  pixelAspect: number;
}) {
  return `scale=${tileWidth(video)}:${mediaSettings.tileHeight},setsar=1`;
}

/** The displayed picture in square pixels, its shorter side at most `lines`, never enlarged. */
function cappedSize(
  video: { width: number; height: number; pixelAspect: number },
  lines: number,
) {
  const width = video.width * video.pixelAspect;
  const scale = Math.min(1, lines / Math.min(width, video.height));
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(width * scale), height: even(video.height * scale) };
}
function capped(
  video: Parameters<typeof cappedSize>[0],
  lines: number,
  onGpu: boolean,
) {
  const { width, height } = cappedSize(video, lines);
  const size = `${width}:${height}`;
  return onGpu
    ? `scale_cuda=${size}:interp_algo=bicubic:format=nv12,setsar=1`
    : `scale=${size},setsar=1,format=yuv420p`;
}
const SCRUB_LINES = 540;
/** Scrub proxies: small enough that a frame decodes at once while dragging. */
export const scrubFilter = (
  video: Parameters<typeof capped>[0],
  onGpu = false,
) => capped(video, SCRUB_LINES, onGpu);
export const scrubWidth = (video: Parameters<typeof capped>[0]) =>
  cappedSize(video, SCRUB_LINES).width;
/**
 * Editing proxies keep the source's own size up to 1080 lines. Larger sources play at 1080p:
 * the viewer is smaller than that, Chromium decodes H.264 in software, and export reads the
 * source.
 */
export const proxyFilter = (
  video: Parameters<typeof capped>[0],
  onGpu = false,
) => capped(video, 1080, onGpu);
