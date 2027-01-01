import { clipFades } from "../../../shared/timeline/mix";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import { pictureFadeRoom } from "../../../shared/timeline/transition";
import { editTimeline } from "../timeline";
import { Row } from "./TitleSection";
import { FieldRow, ValueCell } from "./ValueField";

const SOUND_EDGES = [
  { field: "fadeIn", transition: "transitionIn", axis: "In" },
  { field: "fadeOut", transition: "transitionOut", axis: "Out" },
] as const;
const PICTURE_EDGES = [
  { field: "pictureFadeIn", transition: "transitionIn", axis: "In" },
  { field: "pictureFadeOut", transition: "transitionOut", axis: "Out" },
] as const;

/** The value every item shares, or null when they differ. */
const shared = <Value,>(values: readonly Value[]) =>
  values.every((value) => value === values[0]) ? values[0]! : null;

function transitionHint(clips: readonly Clip[]) {
  const [starts, ends] = SOUND_EDGES.map(({ transition }) =>
    clips.filter((clip) => clip[transition]),
  );
  if (!starts!.length && !ends!.length) return null;
  if (clips.length > 1) return "Edges with a transition keep its length.";
  if (starts!.length && ends!.length) return "Transitions set both fades.";
  return `The transition sets Fade ${starts!.length ? "in" : "out"}.`;
}

/** Sound or picture fades for one clip or a selection. An edge under a transition shows its length and stays put. */
export function FadeRow({
  projectId,
  clips,
  fps,
  picture = false,
  disabled,
}: {
  projectId: string;
  clips: readonly Clip[];
  fps: Fps;
  picture?: boolean;
  disabled?: boolean;
}) {
  const edges = picture ? PICTURE_EDGES : SOUND_EDGES;
  const [fieldIn, fieldOut] = edges.map(({ field }) => field);
  const free = edges.map(({ transition }) =>
    clips.filter((clip) => !clip[transition]),
  );
  const [only] = clips.length === 1 ? clips : [];
  const effective = only && { ...only, ...clipFades(only) };
  const hint = transitionHint(clips);
  return (
    <FieldRow
      label="Fade"
      disabled={disabled || free.every((each) => !each.length)}
      onReset={() =>
        void editTimeline(projectId, "Reset fades", () =>
          clips
            .filter((clip) => !clip.transitionIn || !clip.transitionOut)
            .map((clip) => ({
              type: "setClip",
              clipId: clip.id,
              ...(!clip.transitionIn && { [fieldIn!]: 0 }),
              ...(!clip.transitionOut && { [fieldOut!]: 0 }),
            })),
        )
      }
    >
      {edges.map(({ field, transition, axis }, index) => {
        const editable = free[index]!;
        const value = shared(
          editable.length
            ? editable.map((clip) => clip[field] ?? 0)
            : clips.map((clip) => clip[transition]!.duration),
        );
        return (
          <ValueCell
            key={field}
            axis={axis}
            label={`${picture ? "Picture fade" : "Fade"} ${axis.toLowerCase()}`}
            value={value}
            initial={0}
            mixed={value === null}
            unit="frames"
            fps={fps}
            disabled={disabled || !editable.length}
            hint={
              only && !only[transition] && effective![field] !== only[field]
                ? `${axis} plays as ${Math.round(effective![field] ?? 0)} f (scaled to fit)`
                : undefined
            }
            onCommit={(next) => {
              if (next === null) return;
              const ids = new Set(editable.map((clip) => clip.id));
              void editTimeline(
                projectId,
                clips.length > 1 ? "Edit fades" : "Edit fade",
                (current) =>
                  current.clips
                    .filter(
                      (clip) =>
                        ids.has(clip.id) &&
                        !clip[transition] &&
                        (clip[field] ?? 0) !== next,
                    )
                    .map((clip) => ({
                      type: "setClip",
                      clipId: clip.id,
                      [field]: picture
                        ? Math.min(
                            next,
                            pictureFadeRoom(clip, axis === "In" ? "in" : "out"),
                          )
                        : next,
                    })),
              );
            }}
          />
        );
      })}
      {hint && <small className="inspector-field-hint">{hint}</small>}
    </FieldRow>
  );
}

/** Mutes the sound a video plays itself, for one clip or every video in a selection. */
export function MuteRow({
  projectId,
  clips,
  disabled,
}: {
  projectId: string;
  clips: readonly Clip[];
  disabled?: boolean;
}) {
  const videos = clips.filter((clip) => clip.kind === "video");
  if (!videos.length) return null;
  const muted = videos.filter((clip) => clip.audioMuted).length;
  return (
    <Row label="Mute">
      <input
        type="checkbox"
        aria-label="Mute clip audio"
        ref={(input) => {
          if (input) input.indeterminate = muted > 0 && muted < videos.length;
        }}
        checked={muted === videos.length}
        disabled={disabled}
        onChange={(event) => {
          const audioMuted = event.target.checked;
          void editTimeline(
            projectId,
            audioMuted ? "Mute clip audio" : "Unmute clip audio",
            () =>
              videos
                .filter((clip) => !!clip.audioMuted !== audioMuted)
                .map((clip) => ({
                  type: "setClip",
                  clipId: clip.id,
                  audioMuted,
                })),
          );
        }}
        onKeyDown={(event) => event.stopPropagation()}
      />
    </Row>
  );
}
