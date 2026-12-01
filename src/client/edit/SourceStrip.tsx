import { useEffect, useRef } from "react";
import { mediaSettings, peakLevels } from "../../shared/media";
import { PEAK_CHUNK, createTimelineMedia } from "../timeline/media";
import type { TimelineMedia } from "../timeline/media";
import type { MediaDrag } from "../timeline/mediaDrag";

/** The finest waveform level whose buckets for the whole file arrive in one request. */
function wholeFileLevel(seconds: number) {
  const samples =
    peakLevels.find(
      (samples) =>
        (seconds * mediaSettings.peakSampleRate) / samples <= PEAK_CHUNK,
    ) ?? peakLevels.at(-1)!;
  return {
    level: peakLevels.indexOf(samples),
    buckets: (seconds * mediaSettings.peakSampleRate) / samples,
  };
}

/**
 * A whole file's sound across a box of the canvas, one column per device pixel, from its centre
 * line. Draws nothing until the peaks have arrived; false then.
 */
export function drawFileWave(
  context: CanvasRenderingContext2D,
  media: TimelineMedia,
  file: Pick<MediaDrag, "path" | "seconds">,
  box: { x: number; y: number; width: number; height: number },
) {
  const { level, buckets } = wholeFileLevel(file.seconds);
  const pairs = media.peaks(file.path, level, 0, true);
  if (!pairs) return false;
  const perPixel = buckets / box.width;
  const middle = box.y + box.height / 2;
  for (let x = 0; x < box.width; x++) {
    const from = Math.floor(x * perPixel);
    const to = Math.max(from + 1, Math.floor((x + 1) * perPixel));
    let low = Infinity;
    let high = -Infinity;
    for (let at = from * 2; at < to * 2 && at + 1 < pairs.length; at += 2) {
      low = Math.min(low, pairs[at]!);
      high = Math.max(high, pairs[at + 1]!);
    }
    if (high < low) break;
    const top = Math.round(middle - (box.height / 2) * high);
    const bottom = Math.round(middle - (box.height / 2) * low);
    context.fillRect(box.x + x, top, 1, Math.max(1, bottom - top));
  }
  return true;
}

/**
 * The source as the timeline draws a clip: its filmstrip over its sound, across the scrub
 * track. It paints when its media arrives or its size changes, never per frame.
 */
export function SourceStrip({
  projectId,
  file,
  version,
}: {
  projectId: string;
  file: MediaDrag;
  version: string | null;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const pictured = file.kind === "video";
    const draw = () => {
      const context = element.getContext("2d");
      const dpr = devicePixelRatio;
      const width = Math.round(element.clientWidth * dpr);
      const height = Math.round(element.clientHeight * dpr);
      if (!context || !width || !height) return;
      element.width = width;
      element.height = height;
      const style = getComputedStyle(element);
      const band = file.hasAudio
        ? pictured
          ? Math.round(
              parseFloat(style.getPropertyValue("--size-source-wave")) * dpr,
            )
          : height
        : 0;
      const filmHeight = height - band;
      const film = pictured ? media.film(file.path) : undefined;
      if (film && filmHeight > 0) {
        const tile = Math.max(
          1,
          Math.round((filmHeight * film.tileWidth) / film.tileHeight),
        );
        for (let x = 0; x < width; x += tile) {
          // Each tile shows what plays under its middle.
          const time = ((x + tile / 2) / width) * file.seconds;
          const index = Math.min(
            film.count - 1,
            Math.floor(time / mediaSettings.filmstripInterval),
          );
          const sheet =
            film.sheets[Math.floor(index / mediaSettings.tilesPerSheet)];
          const sprite = sheet && media.sheet(sheet.spriteUrl);
          if (!sheet || !sprite) continue;
          const cell = index - sheet.start;
          context.drawImage(
            sprite,
            (cell % sheet.columns) * film.tileWidth,
            Math.floor(cell / sheet.columns) * film.tileHeight,
            film.tileWidth,
            film.tileHeight,
            x,
            0,
            tile,
            filmHeight,
          );
          context.fillStyle = style.getPropertyValue("--clip-filmstrip-seam");
          context.fillRect(x, 0, Math.max(1, Math.round(dpr)), filmHeight);
        }
      }
      if (band) {
        context.fillStyle = style.getPropertyValue(
          pictured ? "--wave-video" : "--wave-audio",
        );
        drawFileWave(context, media, file, {
          x: 0,
          y: filmHeight,
          width,
          height: band,
        });
      }
    };
    const media = createTimelineMedia(projectId, "index.html", draw, {
      [file.path]: version,
    });
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => {
      observer.disconnect();
      media.dispose();
    };
  }, [projectId, file, version]);
  return (
    <canvas ref={canvas} className="edit-source-strip" aria-hidden="true" />
  );
}
