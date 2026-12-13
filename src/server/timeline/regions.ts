import { toFrames, toSeconds } from "../../shared/timeline/apply";
import { RegionSchema } from "../../shared/timeline/region";
import type { Region } from "../../shared/timeline/region";
import type { Fps } from "../../shared/timeline/schema";

export function mapRegionTiming(
  region: Region,
  convert: (frames: number) => number,
): Region {
  const { zoomWindow } = region;
  return {
    ...region,
    in: convert(region.in),
    out: convert(region.out),
    ...(zoomWindow && {
      zoomWindow: {
        offset: convert(zoomWindow.offset),
        duration: convert(zoomWindow.duration),
        in: convert(zoomWindow.in),
        out: convert(zoomWindow.out),
      },
    }),
  };
}

/** The attribute value for a region: its settings as JSON, with the ramps in seconds. */
export const regionAttribute = (region: Region, fps: Fps) =>
  JSON.stringify(mapRegionTiming(region, (frames) => toSeconds(frames, fps)));

/**
 * A region from its attribute, or null when it is absent or is not one Cutroom writes. Every value
 * passes the schema, so only numbers and named choices reach the stylesheet.
 */
export function readRegion(
  attribute: string | undefined,
  fps: Fps,
): Region | null {
  if (attribute === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(attribute, (key, item: unknown) =>
      typeof item === "number" &&
      ["in", "out", "duration", "offset"].includes(key)
        ? toFrames(item, fps)
        : item,
    );
  } catch {
    return null;
  }
  const parsed = RegionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
