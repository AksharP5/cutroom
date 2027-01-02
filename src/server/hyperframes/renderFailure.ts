import { MEDIA_PATTERN_HINT } from "../media/input.ts";
import type { ExportStage } from "../../shared/export.ts";

export async function diagnostics(stream: ReadableStream<Uint8Array>) {
  let tail = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream)
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8000);
  return tail;
}

export class ExportStageError extends Error {
  readonly stage: ExportStage["code"];

  constructor(stage: ExportStage["code"], cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.stage = stage;
  }
}

/** Why the worker won't start the export, worded for the editor. */
export class ExportRefusal extends Error {}

const stages = {
  compile: [
    "Preparing the composition",
    "Check that the project opens in the editor, then try again.",
  ],
  extract_video: [
    "Reading source video",
    "Check that the source clips play in the editor.",
  ],
  process_audio: [
    "Mixing audio",
    "Check that the audio clips play in the editor.",
  ],
  start_browsers: [
    "Starting Chromium",
    "Try again and check the Chromium installation if it repeats.",
  ],
  capture: ["Capturing frames", "Try again with a shorter marked range."],
  encode: [
    "Encoding video",
    "Try again with a shorter marked range or a lower output size.",
  ],
  assemble: [
    "Assembling the export",
    "Try exporting to another writable folder.",
  ],
} satisfies Record<ExportStage["code"], [string, string]>;

export const MISSING_BROWSER =
  "Cutroom needs Google Chrome or Chromium for this. Install one, then try again. Chromium from the Snap Store does not work.";

export const diskFull = (cause: string) =>
  /\b(?:ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded|MB of temporary frame storage/i.test(
    cause,
  );

/** HyperFrames refuses to export a film it found a fault in. The fault is in the film, not in a step. */
function faultInFilm(cause: string) {
  const fault =
    /Render blocked by \d+ correctness warnings?:\n- \w+: (.+)/.exec(
      cause,
    )?.[1];
  if (!fault) return;
  const thrown =
    /runtime-error:(?:([\w-]+) )?(\w*Error: .+?)(?: \[thrown at:|\)\. |…?$)/.exec(
      fault,
    );
  if (!thrown)
    return `The export stopped because the film would have come out wrong: ${fault.slice(0, 300)}`;
  const [, scene, error] = thrown;
  const place = scene ? `in the scene "${scene}"` : "in the film";
  const order = fault.includes("GSAP was not loaded yet")
    ? " Load GSAP before the first script that uses it."
    : "";
  return `The export stopped because a script ${place} failed: ${error}.${order}`;
}

/** Keep browser diagnostics and stacks in the server log, and give the editor a next step. */
export function renderFailure(reported: ExportStage["code"], cause: string) {
  // HyperFrames' chunk renderer fails inside capture, whichever startup step was last reported.
  const stage = /\[renderChunk\]/.test(cause) ? "capture" : reported;
  console.warn(`Export failed while ${stages[stage][0].toLowerCase()}:`, cause);
  const [label, retry] = stages[stage];
  const pattern = /\[FFmpeg\] refused media path "([^"\n]+)"/.exec(cause)?.[1];
  if (pattern) {
    const path = pattern.includes("[file]") ? "a media path" : `"${pattern}"`;
    return `Export cannot read ${path}. ${MEDIA_PATTERN_HINT}`;
  }
  const missing = /planDir missing extracted video frames for "([^"]+)"/.exec(
    cause,
  )?.[1];
  if (missing)
    return `${label} failed. The pictures extracted for clip ${missing} were not where frame capture looked for them. This is a Cutroom bug; try again, and report it if it repeats.`;
  if (/\[BrowserManager\] No verified browser/.test(cause))
    return MISSING_BROWSER;
  if (/Page crashed/i.test(cause))
    return "The browser page drawing the export crashed. Try again, and report it if it repeats.";
  const busy = /kept the page busy for (\d+)ms/.exec(cause)?.[1];
  if (busy)
    return `The browser page drawing the export did not respond for ${Math.round(Number(busy) / 1000)} seconds, so the export stopped. A script that never finishes or many videos playing at once can cause this.`;
  const prefix = `${label} failed.`;
  if (diskFull(cause))
    return `${prefix} Free space on the export and Cutroom data drives, then try again.`;
  const fault = faultInFilm(cause);
  if (fault) return fault;
  if (/\b(?:EPIPE|EIO)\b|unknown error, write|broken pipe/i.test(cause))
    return `${prefix} A write stopped before it finished. Check available disk space. ${retry}`;
  if (/Runtime\.evaluate timed out|Navigation timeout of/i.test(cause))
    return `${prefix} Chromium stopped responding. ${retry}`;
  if (/\[plan\]|\[Parallel\] Capture failed:|\[Browser:[A-Z]+\]/i.test(cause))
    return `${prefix} ${retry}`;
  const detail = (
    cause.match(/^Error(?: \[[^\]]+\])?: (.+)$/m)?.[1] ??
    cause.trim().split("\n", 1)[0]
  )?.trim();
  return [prefix, detail?.slice(0, 300), retry].filter(Boolean).join(" ");
}
