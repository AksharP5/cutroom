import { useRef } from "react";
import {
  TRANSITION_ALIGNMENTS,
  TRANSITION_KINDS,
} from "../../../shared/timeline/schema";
import type { Timeline, Transition } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { TRANSITION_NAMES } from "../../../shared/timeline/transition";
import { SelectMenu } from "../../components/SelectMenu";
import { trackRows } from "../../timeline/math";
import { editTimeline, useTimeline } from "../timeline";
import { transitionEdit } from "../transitionEdit";
import { ValueField } from "./ValueField";

const ALIGNMENT_LABELS: Record<Transition["alignment"], string> = {
  center: "Centre on cut",
  start: "Start on cut",
  end: "End on cut",
};

/** The selected transition: its kind, length and where it sits on the cut, each one undo step. */
export function TransitionSection({
  projectId,
  timeline,
  incoming,
}: {
  projectId: string;
  timeline: Timeline;
  /** The clip the transition leads into. */
  incoming: string;
}) {
  const linked = useTimeline((state) => state.linkedSelection);
  const lengthEdit = useRef<(change: Partial<Transition>) => void>(null);
  const to = timeline.clips.find((clip) => clip.id === incoming);
  const selected = to && transitionEdit(timeline, to, linked);
  if (!to || !selected)
    return <p className="inspector-empty">Select a clip to inspect it.</p>;
  const { transition } = selected;
  const track = trackRows(timeline.tracks, {
    video: 0,
    audio: 0,
    seam: 0,
    divider: 0,
  }).rows.find((row) => row.track.index === to.track);
  const edit = (change: Partial<Transition>) =>
    void editTimeline(
      projectId,
      "Edit transition",
      () => selected.commands(change),
      timeline,
    );
  return (
    <div className="inspector-content">
      <div className="inspector-clip" data-kind={to.kind}>
        <strong>{TRANSITION_NAMES[transition.kind]}</strong>
        <span>
          Transition on {track?.id} ·{" "}
          <time>
            <TimecodeText timecode={formatTimecode(to.start, timeline.fps)} />
          </time>
        </span>
      </div>
      <section className="inspector-section inspector-transition">
        <div className="inspector-field">
          <span className="inspector-label">Kind</span>
          <div className="inspector-value">
            <SelectMenu
              label="Kind"
              value={transition.kind}
              options={TRANSITION_KINDS.map((kind) => ({
                value: kind,
                label: TRANSITION_NAMES[kind],
              }))}
              onChange={(kind) => edit({ kind })}
            />
          </div>
        </div>
        <ValueField
          key={`${to.id}:${transition.alignment}`}
          label="Length"
          value={transition.duration}
          unit="frames"
          min={1}
          max={selected.maxDuration}
          fps={timeline.fps}
          onStart={() => {
            lengthEdit.current = edit;
          }}
          onCommit={(duration) => {
            if (duration !== null) lengthEdit.current?.({ duration });
            lengthEdit.current = null;
          }}
          onCancel={() => {
            lengthEdit.current = null;
          }}
        />
        <div className="inspector-field">
          <span className="inspector-label">Alignment</span>
          <div className="inspector-value">
            <SelectMenu
              label="Alignment"
              value={transition.alignment}
              options={TRANSITION_ALIGNMENTS.map((alignment) => ({
                value: alignment,
                label: ALIGNMENT_LABELS[alignment],
              }))}
              onChange={(alignment) => edit({ alignment })}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
