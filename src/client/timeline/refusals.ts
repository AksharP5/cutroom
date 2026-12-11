import { create } from "zustand";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Command, Timeline } from "../../shared/timeline/schema";
import { selectedEditEdges } from "./selection";
import type { EditPoint } from "./selection";

/** A clip or edit edge that a refused key acted on. */
export type RefusalMark =
  | {
      kind: "clip";
      clipId: string;
      track: number;
      start: number;
      duration: number;
    }
  | {
      kind: "edge";
      id: string;
      track: number;
      frame: number;
      edge: "start" | "end";
    };

export interface RefusalTargetInput {
  /** Explicit clip ids resolved by the edit; an empty array means targetless (do not guess). */
  clipIds?: readonly string[];
  commands?: readonly Command[];
  selection?: ReadonlySet<string>;
  editPoint?: EditPoint;
  linked?: boolean;
  frame?: number;
}

interface ActiveRefusal {
  projectId: string;
  composition: string;
  /** Counts refusals so re-triggering on the same clip restarts its hold cleanly. */
  id: number;
  marks: RefusalMark[];
}

/** The clip or edge marks of the last refused key, until their fade ends. */
export const useRefusals = create<{ refusal: ActiveRefusal | null }>(() => ({
  refusal: null,
}));
let refusals = 0;

/** Draws `marks` on `composition`'s lanes, or clears any previous marks when empty. */
export function showRefusalMarks(
  projectId: string,
  composition: string,
  marks: readonly RefusalMark[],
) {
  if (!marks.length) {
    clearRefusalMarks();
    return;
  }
  useRefusals.setState({
    refusal: { projectId, composition, id: ++refusals, marks: [...marks] },
  });
}

/** Takes refusal `id` away once its fade ends, unless a newer refusal drew its own. */
export function endRefusal(id: number) {
  if (useRefusals.getState().refusal?.id === id)
    useRefusals.setState({ refusal: null });
}

/** Clears any active refusal marks, e.g. when leaving a project or composition. */
export function clearRefusalMarks() {
  if (useRefusals.getState().refusal) useRefusals.setState({ refusal: null });
}

function namedBy(command: Command): string[] {
  if ("clipIds" in command) return command.clipIds ?? [];
  if ("clipId" in command && command.clipId !== undefined)
    return [command.clipId];
  if (
    command.type === "roll" ||
    command.type === "join" ||
    command.type === "swap" ||
    command.type === "setTransition"
  )
    return [command.from, command.to];
  if (command.type === "setTransitions")
    return [
      ...command.cuts.flatMap(({ from, to }) => [from, to]),
      ...command.fades.map(({ clipId }) => clipId),
    ];
  return [];
}

const clipMark = (clip: Clip): RefusalMark => ({
  kind: "clip",
  clipId: clip.id,
  track: clip.track,
  start: clip.start,
  duration: clip.duration,
});

const spans = (clip: Clip, frame: number) =>
  clip.start <= frame && frame < clip.start + clip.duration;

function marksForClipIds(
  timeline: Timeline,
  ids: readonly string[],
): RefusalMark[] {
  if (!ids.length) return [];
  const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const seen = new Set<string>();
  const marks: RefusalMark[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const clip = byId.get(id);
    if (!clip) continue;
    seen.add(id);
    marks.push(clipMark(clip));
  }
  return marks;
}

/**
 * Resolves the clip(s) or edit edge that a refused keyboard edit acted on.
 * Returns empty when no specific clip or edge is targeted (e.g. empty timeline or gap).
 */
export function refusalTargets(
  timeline: Timeline,
  input: RefusalTargetInput,
): RefusalMark[] {
  if (input.clipIds !== undefined)
    return marksForClipIds(timeline, input.clipIds);

  if (input.editPoint) {
    const edges = selectedEditEdges(
      timeline,
      input.editPoint,
      input.linked ?? true,
    );
    if (edges.length) return edges.map((edge) => ({ kind: "edge", ...edge }));
  }

  if (input.commands?.length) {
    const marks = marksForClipIds(timeline, input.commands.flatMap(namedBy));
    if (marks.length) return marks;
  }

  if (input.selection?.size) {
    const selected = timeline.clips.filter((clip) =>
      input.selection!.has(clip.id),
    );
    if (selected.length) return selected.map(clipMark);
  }

  if (input.frame !== undefined) {
    const at = input.frame;
    const spanning = timeline.clips
      .filter((clip) => spans(clip, at))
      .toSorted(
        (a, b) =>
          Number(isAudioKind(a.kind)) - Number(isAudioKind(b.kind)) ||
          a.track - b.track,
      );
    if (!spanning.length) return [];
    const editable = new Set(
      timeline.tracks
        .filter((track) => track.autoSelect && !track.locked)
        .map((track) => track.index),
    );
    const active = spanning.filter((clip) => editable.has(clip.track));
    return (active.length ? active : spanning).map(clipMark);
  }

  return [];
}
