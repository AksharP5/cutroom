import { useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { clipEnd } from "../../../shared/timeline/apply";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import { ROOT_COMPOSITION } from "../timeline";
import { useTransport } from "../transport";
import { MotionFields, useMotion } from "./MotionFields";

export function MotionSection({
  projectId,
  composition,
  clip,
  revision,
  fps,
  disabled,
}: {
  projectId: string;
  composition: string;
  clip: Clip;
  revision: string;
  fps: Fps;
  disabled: boolean;
}) {
  const clipId = clip.id;
  const scene = composition !== ROOT_COMPOSITION;
  const [open, setOpen] = useState(true);
  const motion = useMotion({
    projectId,
    composition,
    clipId,
    revision,
    active: open,
  });
  const { snapshot, error, codeBusy, readOnly, write, source } = motion;
  const blocked = disabled || motion.blocked;
  const fadeAvailable = scene && snapshot?.fadeReason === null;
  // Only crossing the clip's edges changes the action, even while playing.
  const underPlayhead = useTransport(
    ({ frame }) =>
      fadeAvailable && frame >= clip.start && frame < clipEnd(clip),
  );
  if (
    !error &&
    (!snapshot || (!scene && !snapshot.animations.length && !snapshot.reason))
  )
    return null;
  return (
    <details
      className="inspector-section inspector-motion"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        Motion
      </summary>
      <button
        className="inspector-section-reset inspector-motion-source"
        type="button"
        title={`Open ${composition}`}
        aria-label="Open motion source"
        onClick={() => void source()}
      >
        Source
      </button>
      {codeBusy && (
        <p className="inspector-warning" role="note">
          Save or discard code changes before editing motion.
        </p>
      )}
      {error ? (
        <p className="inspector-warning" role="status">
          {error}{" "}
          <button type="button" onClick={motion.retry}>
            Retry
          </button>
        </p>
      ) : snapshot ? (
        <>
          {snapshot.reason && (
            <p className="inspector-warning" role="note">
              {snapshot.reason}
            </p>
          )}
          {snapshot.notices
            .filter((notice) => notice !== snapshot.reason)
            .map((notice) => (
              <p className="inspector-field-hint" key={notice}>
                {notice}
              </p>
            ))}
          {scene && (
            <div className="inspector-motion-actions">
              <button
                className="text-button quiet"
                type="button"
                aria-disabled={blocked || readOnly || !underPlayhead}
                title={
                  snapshot.fadeReason ??
                  (underPlayhead
                    ? "Start the fade at the playhead"
                    : "Move the playhead over the clip")
                }
                onClick={() => {
                  if (!blocked && !readOnly && underPlayhead)
                    void write({ frame: useTransport.getState().frame });
                }}
              >
                Add fade in
              </button>
              {snapshot.fadeReason &&
                snapshot.fadeReason !== snapshot.reason &&
                !snapshot.animations.length && (
                  <p className="inspector-field-hint">{snapshot.fadeReason}</p>
                )}
            </div>
          )}
          {snapshot.animations.map((animation, index) => (
            <MotionFields
              key={`${motion.renderVersion}:${index}`}
              animation={animation}
              index={index}
              count={snapshot.animations.length}
              fps={fps}
              blocked={blocked}
              readOnly={readOnly}
              commit={(id, change) => void motion.commit(id, change)}
            />
          ))}
        </>
      ) : null}
    </details>
  );
}
