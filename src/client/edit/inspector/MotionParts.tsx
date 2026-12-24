import { useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import type { MotionSnapshot } from "../../../shared/motion";
import { toFrames } from "../../../shared/timeline/apply";
import type { Fps } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { useWorkspace } from "../../workspace";
import { showSource } from "../source";
import { ROOT_COMPOSITION } from "../timeline";
import { transport } from "../transport";
import { MotionFields, useMotion } from "./MotionFields";

const SHOWN = 8;

/** The animated parts that aren't clips, one row for each target the script names. */
function partsOf({ animations }: MotionSnapshot) {
  const parts = new Map<string, MotionSnapshot["animations"]>();
  for (const animation of animations) {
    if (animation.onClip || !animation.targets.length) continue;
    const listed = parts.get(animation.selector);
    if (listed) listed.push(animation);
    else parts.set(animation.selector, [animation]);
  }
  return [...parts].map(([selector, animations]) => ({
    selector,
    animations,
    name: animations[0]!.name,
    elements: animations[0]!.targets.length,
    start: Math.min(
      ...animations.map(({ startsAt }) => startsAt ?? Number.POSITIVE_INFINITY),
    ),
  }));
}

export function MotionParts({
  projectId,
  composition,
  revision,
  fps,
}: {
  projectId: string;
  composition: string;
  revision: string;
  fps: Fps;
}) {
  const active = useWorkspace((state) => state.inspector);
  const motion = useMotion({ projectId, composition, revision, active });
  const [showAll, setShowAll] = useState(false);
  // The order the rows had when one opened, so an edited start doesn't move it under the pointer.
  const [open, setOpen] = useState<{
    selector: string;
    order: readonly string[];
  } | null>(null);
  const { snapshot } = motion;
  if (motion.error)
    return (
      <section className="inspector-section" aria-label="Animated parts">
        <h3>Animated parts</h3>
        <p className="inspector-warning" role="status">
          {motion.error}{" "}
          <button type="button" onClick={motion.retry}>
            Retry
          </button>
        </p>
      </section>
    );
  if (!snapshot) return null;
  const parts = partsOf(snapshot).toSorted((a, b) =>
    a.start === b.start ? 0 : a.start - b.start,
  );
  if (open)
    parts.sort(
      (a, b) => open.order.indexOf(a.selector) - open.order.indexOf(b.selector),
    );
  const coded = snapshot.animations.filter(
    ({ targets }) => !targets.length,
  ).length;
  if (!parts.length && (!coded || composition === ROOT_COMPOSITION))
    return null;
  const shown = parts.filter(
    ({ selector }, index) =>
      showAll || index < SHOWN || selector === open?.selector,
  );
  return (
    <section
      className="inspector-section inspector-motion inspector-parts"
      aria-label="Animated parts"
    >
      <h3>
        Animated parts <span className="inspector-count">{parts.length}</span>
      </h3>
      {motion.codeBusy && (
        <p className="inspector-warning" role="note">
          Save or discard code changes before editing motion.
        </p>
      )}
      {snapshot.reason && (
        <p className="inspector-warning" role="note">
          {snapshot.reason}
        </p>
      )}
      <ol className="inspector-markers">
        {shown.map(({ selector, name, elements, start, animations }) => {
          const expanded = selector === open?.selector;
          return (
            <li key={selector}>
              <button
                type="button"
                aria-expanded={expanded}
                title={selector}
                onClick={() => {
                  setOpen(
                    expanded
                      ? null
                      : {
                          selector,
                          order: parts.map(({ selector }) => selector),
                        },
                  );
                  if (expanded || !Number.isFinite(start)) return;
                  showSource(false);
                  transport.seek(toFrames(start, fps));
                }}
              >
                <CaretRight size={10} aria-hidden />
                <span>{name}</span>
                {elements > 1 && <small>{elements} elements</small>}
                {Number.isFinite(start) && (
                  <time>
                    <TimecodeText
                      timecode={formatTimecode(toFrames(start, fps), fps)}
                    />
                  </time>
                )}
              </button>
              {expanded &&
                animations.map((animation, index) => (
                  <MotionFields
                    key={`${motion.renderVersion}:${index}`}
                    animation={animation}
                    index={index}
                    count={animations.length}
                    part
                    fps={fps}
                    blocked={motion.blocked}
                    readOnly={motion.readOnly}
                    commit={(id, change) => void motion.commit(id, change)}
                  />
                ))}
            </li>
          );
        })}
      </ol>
      {shown.length < parts.length && (
        <button
          type="button"
          className="text-button quiet"
          onClick={() => setShowAll(true)}
        >
          Show all {parts.length}
        </button>
      )}
      {coded > 0 && (
        <p className="inspector-field-hint inspector-parts-coded">
          {coded === 1
            ? "1 more animation is made in code."
            : `${coded} more animations are made in code.`}{" "}
          <button
            type="button"
            className="text-button quiet"
            onClick={() => void motion.source()}
          >
            Open Source
          </button>
        </p>
      )}
    </section>
  );
}
