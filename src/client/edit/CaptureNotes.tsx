import type { ExportCaptureNote } from "../../shared/export";
import type { Fps } from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";

export function CaptureNotes({
  notes,
  fps,
}: {
  notes: ExportCaptureNote[];
  fps: Fps;
}) {
  const crops: ExportCaptureNote[] = [];
  const other: ExportCaptureNote[] = [];
  for (const note of notes) {
    if (/^\S+ crops part of a pixel$/.test(note.reason)) crops.push(note);
    else other.push(note);
  }

  const detail = ({ start, end, reason }: ExportCaptureNote) => (
    <p key={start} className="export-hint">
      Whole-frame capture at{" "}
      {end <= start
        ? "the entire timeline"
        : end === start + 1
          ? formatTimecode(start, fps)
          : `${formatTimecode(start, fps)} to ${formatTimecode(end - 1, fps)}`}
      . {reason}.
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
