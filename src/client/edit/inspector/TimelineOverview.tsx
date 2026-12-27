import type { TimelineView } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { useMemo, useState } from "react";
import { defaultFormat, rateLabel } from "../../../shared/projectFormat";
import { FormatDialog } from "./FormatDialog";
import { showSource } from "../source";
import { isTimelinePath } from "../../../shared/sourcePaths";
import { editTimeline, ROOT_COMPOSITION } from "../timeline";
import { Segments } from "./RegionSection";
import { transport } from "../transport";
import { ChangeList } from "./ChangeList";
import type { InspectorChange } from "../../../shared/timeline/reviewChanges";
import { VariablesSection } from "./VariablesSection";
import { ColorSection } from "./ColorSection";
import { MotionParts } from "./MotionParts";
import { PartsList } from "./PartSection";
import { NO_CLIP } from "../../../shared/preview";
import type { ClipPart } from "../../../shared/layerText";
import { lookClip } from "../../../shared/timeline/look";
import { useWorkspace } from "../../workspace";

const motionBlurOptions = [
  { value: "off", label: "Off" },
  { value: "subtle", label: "Subtle" },
  { value: "strong", label: "Strong" },
] as const;
const customMotionBlur = { value: "custom", label: "Custom" } as const;

/** With nothing selected, the inspector describes the timeline: its format, markers and history. */
export function TimelineOverview({
  projectId,
  projectPath,
  name,
  view,
  parts,
  edits,
  hold,
  lookOpen,
  onLookToggle,
}: {
  projectId: string;
  projectPath: string;
  name: string;
  /** Null until the timeline loads, when only the heading shows. */
  view: TimelineView | null;
  /** The elements outside every clip, once they are read. */
  parts?: readonly ClipPart[];
  edits: InspectorChange[];
  /** Passed to the Changes list: see `ChangeList`. */
  hold: boolean;
  /** Held by the inspector, so the Look section stays as it was left across selections. */
  lookOpen: boolean;
  onLookToggle(open: boolean): void;
}) {
  const timeline = view?.timeline;
  const [editing, setEditing] = useState<TimelineView | null>(null);
  const visible = useWorkspace((state) => state.inspector);
  const look = useMemo(() => timeline && lookClip(timeline), [timeline]);
  const heading = (
    <div className="inspector-timeline">
      <strong title={name}>{name}</strong>
    </div>
  );
  if (!view || !timeline || !look)
    return <div className="inspector-content">{heading}</div>;
  const { width, height } = view.size ?? defaultFormat;
  const { fps, duration, range, markers, motionBlur = "off" } = timeline;
  const time = (frame: number) => (
    <TimecodeText timecode={formatTimecode(frame, fps)} />
  );
  const seek = (frame: number) => {
    showSource(false);
    transport.seek(frame);
  };
  return (
    <div className="inspector-content">
      {heading}
      <section className="inspector-section">
        <h3>
          Format
          {view.composition === ROOT_COMPOSITION && (
            <button
              className="inspector-format-edit"
              type="button"
              aria-label="Edit project format"
              onClick={() => setEditing(view)}
            >
              Edit
            </button>
          )}
        </h3>
        <dl className="inspector-facts">
          <dt>Picture</dt>
          <dd>
            {width} × {height}
          </dd>
          <dt>Rate</dt>
          <dd>{rateLabel(fps)} fps</dd>
          <dt>Length</dt>
          <dd>{time(duration)}</dd>
          {isTimelinePath(view.composition) && (
            <>
              <dt>Motion blur</dt>
              <dd>
                <Segments
                  label="Motion blur"
                  options={
                    motionBlur === "custom"
                      ? [...motionBlurOptions, customMotionBlur]
                      : motionBlurOptions
                  }
                  value={motionBlur}
                  disabled={false}
                  onChange={(next) => {
                    if (next !== "custom")
                      void editTimeline(projectId, "Motion blur", () => [
                        { type: "setMotionBlur", motionBlur: next },
                      ]);
                  }}
                />
              </dd>
            </>
          )}
          {(range.in !== null || range.out !== null) && (
            <>
              <dt>In to out</dt>
              <dd>
                {time(range.in ?? 0)}{" "}
                <span className="inspector-range-join">to</span>{" "}
                {time((range.out ?? duration) - 1)}
              </dd>
            </>
          )}
        </dl>
        {isTimelinePath(view.composition) && motionBlur !== "off" && (
          <p className="inspector-format-note">
            Exports take longer with motion blur on.
          </p>
        )}
      </section>
      {parts && (
        <PartsList
          key={`${view.composition}:parts`}
          clipId={NO_CLIP}
          parts={parts}
        />
      )}
      <MotionParts
        key={`${projectId}:${view.composition}`}
        projectId={projectId}
        composition={view.composition}
        revision={view.revision}
        fps={fps}
      />
      <ColorSection
        projectId={projectId}
        composition={view.composition}
        clip={look}
        fps={fps}
        disabled={false}
        open={lookOpen}
        visible={visible}
        onToggle={onLookToggle}
      />
      {editing && (
        <FormatDialog
          projectId={projectId}
          view={editing}
          size={editing.size ?? defaultFormat}
          onClose={() => setEditing(null)}
        />
      )}
      <VariablesSection projectId={projectId} projectPath={projectPath} />
      {markers.length > 0 && (
        <section className="inspector-section">
          <h3>
            Markers <span className="inspector-count">{markers.length}</span>
          </h3>
          <ol className="inspector-markers">
            {markers
              .toSorted((a, b) => a.frame - b.frame)
              .map((marker) => (
                <li key={marker.id}>
                  <button
                    type="button"
                    data-color={marker.color}
                    title={marker.note || undefined}
                    onClick={() => seek(marker.frame)}
                  >
                    <span>{marker.name || "Marker"}</span>
                    <time>{time(marker.frame)}</time>
                  </button>
                </li>
              ))}
          </ol>
        </section>
      )}
      <ChangeList
        projectId={projectId}
        timeline={timeline}
        edits={edits.filter((edit) => edit.by === "human")}
        heading="Yours"
        shortTime
        limit={8}
        hold={hold}
      />
    </div>
  );
}
