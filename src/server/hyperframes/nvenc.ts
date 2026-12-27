import { execFile } from "node:child_process";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";

/**
 * NVENC settings for each quality, chosen to match or beat libx264's quality at that tier on
 * camera, screen and grain footage. CQ is not CRF: CQ 23
 * lands where CRF 18 does. p5 is no better than p4 at the same CQ, within 0.02 VMAF and 1% in size on
 * camera and screen footage, and encodes at about half the speed.
 */
export const NVENC = {
  draft: { preset: "p3", quality: 30 },
  standard: { preset: "p4", quality: 23 },
  high: { preset: "p4", quality: 20 },
} as const;
export type NvencSettings = (typeof NVENC)[keyof typeof NVENC];

/** An NVENC encode failed, so the export can run again on libx264. */
export class NvencError extends Error {}

/** NVENC's own line from a failed encode's FFmpeg log, or the error's first line. */
export function nvencReason(error: unknown) {
  const lines = (error instanceof Error ? error.message : String(error)).split(
    "\n",
  );
  const own = lines.find((line) => line.startsWith("[h264_nvenc @"));
  return (own ?? lines[0]!).replace(/^\[h264_nvenc @ \w+\]\s*/, "");
}

/**
 * Whether the FFmpeg exports run can encode a 1080p frame with NVENC at Standard's settings. False
 * without an NVIDIA GPU, its driver, or an FFmpeg built with NVENC; about 0.4 s when it works.
 */
export function probeNvenc() {
  const { preset, quality } = NVENC.standard;
  return new Promise<boolean>((resolve) =>
    execFile(
      findFfBinary("ffmpeg") ?? "ffmpeg",
      [
        ...["-v", "error", "-nostdin", "-f", "lavfi", "-i"],
        "color=size=1920x1080:rate=30,format=yuv420p",
        ...["-frames:v", "1", "-c:v", "h264_nvenc", "-preset", preset],
        ...["-cq", String(quality), "-bf", "0", "-f", "null", "-"],
      ],
      { timeout: 15_000 },
      (error) => resolve(!error),
    ),
  );
}
