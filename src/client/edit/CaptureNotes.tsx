import type { ExportCaptureNote } from "../../shared/export";
import { clipName } from "../../shared/timeline/labels";
import type { Fps } from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";

export function CaptureNotes({
  notes,
  fps,
  clips,
}: {
  notes: ExportCaptureNote[];
  fps: Fps;
  clips: readonly Parameters<typeof clipName>[0][];
}) {
  const crops: ExportCaptureNote[] = [];
  const other: ExportCaptureNote[] = [];
  for (const note of notes) {
    if (/^\S+ crops part of a pixel$/.test(note.reason)) crops.push(note);
    else other.push(note);
  }

  // A reason names a clip by its id, first or in quotes. People know it by its name on the timeline.
  const named = (reason: string) =>
    reason.replace(/"[^"]+"|^\S+/g, (text) => {
      const id = text.replaceAll('"', "");
      const clip = clips.find((clip) => clip.id === id);
      return clip ? `"${clipName(clip)}"` : text;
    });

  const detail = ({ start, end, reason }: ExportCaptureNote) => (
    <p key={start} className="export-hint">
      Whole-frame capture at{" "}
      {end <= start
        ? "the entire timeline"
        : end === start + 1
          ? formatTimecode(start, fps)
          : `${formatTimecode(start, fps)} to ${formatTimecode(end - 1, fps)}`}
      . {named(reason)}.
    </p>
  );
  if (crops.length < 2) return notes.map(detail);
  return (
    <>
      {other.map(detail)}
      <details className="export-hint export-crops">
        <summary>
          Crop edges fall between pixels in {crops.length} ranges
        </summary>
        <div tabIndex={0}>{crops.map(detail)}</div>
      </details>
    </>
  );
}
