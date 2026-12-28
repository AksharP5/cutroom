import { parseRateLane } from "@hyperframes/core/speed-ramp";
import { isAudioKind } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Timeline,
} from "../../shared/timeline/schema";
import { gradeForPaste, takesGrade } from "../../shared/timeline/grade";
import { isTitle } from "../../shared/timeline/title";
import { takesSpeed } from "../../shared/timeline/speed";
import { TimelineError } from "../../shared/timeline/errors";

const same = (a: unknown, b: unknown) =>
  a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The values that differ from the clip's own, so the edit is named by what it changes. */
const changed = <T extends Partial<Clip>>(clip: Clip, values: T) => {
  const changes = { ...values };
  for (const field in changes)
    if (same(changes[field], clip[field as keyof Clip])) delete changes[field];
  return changes;
};

type Attributes = Omit<
  Extract<CommandInput, { type: "setClips" }>,
  "type" | "clipIds"
>;
type Group = { attributes: Attributes; clipIds: string[] };

function collect(
  groups: Map<string, Group>,
  id: string,
  attributes: Attributes,
) {
  const key = JSON.stringify(attributes);
  const group = groups.get(key);
  if (group) group.clipIds.push(id);
  else groups.set(key, { attributes, clipIds: [id] });
}

/** A clipboard snapshot supplies the main clip plus any linked picture and sound. */
export function pasteAttributes(
  timeline: Timeline,
  copied: readonly Clip[],
  sourceId: string,
  selected: ReadonlySet<string>,
) {
  const source = copied.find(({ id }) => id === sourceId);
  if (!source)
    throw new TimelineError(
      "not_found",
      "Copy a clip before pasting its attributes.",
      undefined,
      undefined,
      undefined,
      [],
    );
  if (!selected.size)
    throw new TimelineError(
      "not_found",
      "Select clips to paste the attributes onto.",
      undefined,
      undefined,
      undefined,
      [],
    );
  const group = source.link
    ? copied.filter(({ link }) => link === source.link)
    : [source];
  const picture = !isAudioKind(source.kind)
    ? source
    : group.find((clip) => !isAudioKind(clip.kind));
  const sound = source.hasAudio ? source : group.find((clip) => clip.hasAudio);
  const timing = new Set<string>();
  const retimed = new Set<string>();
  const speeds: { playbackRate: number; clipIds: string[] }[] = [];
  const resets = new Map<string, Group>();
  const updates = new Map<string, Group>();
  const links = new Map<string, Clip[]>();
  for (const clip of timeline.clips) {
    if (!clip.link) continue;
    const linked = links.get(clip.link);
    if (linked) linked.push(clip);
    else links.set(clip.link, [clip]);
  }
  const ramp = group.some(({ automation }) => parseRateLane(automation));
  let skippedSpeed = 0;
  let compatible = false;
  for (const clip of timeline.clips) {
    if (!selected.has(clip.id)) continue;
    const video = picture && !isAudioKind(clip.kind) ? picture : undefined;
    const audio = sound && clip.hasAudio ? sound : undefined;
    const grade = video && takesGrade(video) && takesGrade(clip);
    const copiedGrade = grade && gradeForPaste(clip, video.grade);
    const region =
      video &&
      (!video.region || video.region.effect === "zoom" || clip.adjustment);
    const transform =
      video &&
      !clip.adjustment &&
      !video.adjustment &&
      !clip.sourceRestrictions?.transform &&
      !video.sourceRestrictions?.transform;
    const effects =
      audio && !audio.sourceRestrictions?.fx && !clip.sourceRestrictions?.fx;
    const clipId = clip.id;
    const speedSource = video && takesSpeed(video) ? video : audio;
    const key = clip.link ? `link:${clip.link}` : `clip:${clip.id}`;
    // Speed goes first: it moves the keyframes a clip has, and the copied ones fit the copied speed.
    if (
      speedSource &&
      takesSpeed(speedSource) &&
      takesSpeed(clip) &&
      !timing.has(key)
    ) {
      timing.add(key);
      const linked = clip.link ? links.get(clip.link)! : [clip];
      const speed = speedSource.playbackRate;
      if (ramp || linked.some(({ automation }) => parseRateLane(automation)))
        skippedSpeed++;
      else if (linked.some(({ playbackRate }) => playbackRate !== speed)) {
        // A composition linked to the clip would take the speed too, and refuses it.
        if (linked.every(takesSpeed)) {
          const last = speeds.at(-1);
          if (last?.playbackRate === speed) last.clipIds.push(clipId);
          else speeds.push({ playbackRate: speed, clipIds: [clipId] });
          retimed.add(key);
        } else skippedSpeed++;
      }
    }
    compatible ||= Boolean(grade || transform || region || audio);
    const newGrade = grade && !same(copiedGrade, clip.grade);
    const newEffects = effects && !same(audio.fx, clip.fx);
    // setClip merges grade and existing effect parameters, so clear the parts copied in full.
    if ((newGrade && clip.grade) || (newEffects && clip.fx.length))
      collect(resets, clipId, {
        ...(newGrade && clip.grade && { grade: null }),
        ...(newEffects && clip.fx.length && { fx: [] }),
      });
    const style = transform && {
      ...(video.style.blend !== clip.style.blend && {
        blend: video.style.blend ?? null,
      }),
      ...(!isTitle(clip) &&
        !isTitle(video) &&
        !same(video.style.mask, clip.style.mask) && {
          mask: video.style.mask ?? null,
        }),
    };
    const changes = {
      ...changed(clip, {
        ...(transform && {
          x: video.x,
          y: video.y,
          scaleX: video.scaleX,
          scaleY: video.scaleY,
          rotation: video.rotation,
          crop: video.crop,
          opacity: video.opacity,
        }),
        ...(region && { region: video.region }),
        ...(audio && { volume: audio.volume }),
      }),
      ...(style && Object.keys(style).length && { style }),
      // A pasted speed retimes the keyframes already here, so equal ones still go again.
      ...(transform &&
        (retimed.has(key) || !same(video.keyframes, clip.keyframes)) && {
          keyframes: video.keyframes,
        }),
      ...(newGrade && copiedGrade && { grade: copiedGrade }),
      ...(newEffects &&
        audio.fx.length && {
          fx: audio.fx.map(({ id, type, enabled, label, params }) => ({
            id,
            type,
            enabled,
            label,
            params,
          })),
        }),
    };
    if (Object.keys(changes).length) collect(updates, clipId, changes);
  }
  const commands: CommandInput[] = speeds.map(({ playbackRate, clipIds }) =>
    clipIds.length === 1
      ? { type: "setTiming", clipId: clipIds[0]!, playbackRate }
      : { type: "setPlaybackRate", clipIds, playbackRate },
  );
  // A speed change retimes keyframes. Reset old effects and grades before applying their replacements.
  for (const groups of [resets, updates])
    for (const { attributes, clipIds } of groups.values())
      commands.push(
        clipIds.length === 1
          ? { type: "setClip", clipId: clipIds[0]!, ...attributes }
          : { type: "setClips", clipIds, ...attributes },
      );
  if (!commands.length && !skippedSpeed && !compatible)
    throw new TimelineError(
      "unsupported",
      "The selected clips have no compatible attributes to paste.",
      undefined,
      undefined,
      undefined,
      [...selected],
    );
  return { commands, skippedSpeed };
}
