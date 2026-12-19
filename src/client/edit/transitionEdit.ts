import {
  clipEnd,
  linkedCuts,
  transitionRoom,
} from "../../shared/timeline/apply";
import type {
  Clip,
  CommandInput,
  Timeline,
  Transition,
} from "../../shared/timeline/schema";
import { sameTransition } from "../../shared/timeline/transition";

export function transitionEdit(timeline: Timeline, to: Clip, linked = true) {
  const transition = to.transitionIn;
  if (!transition) return;
  const from = timeline.clips.find(
    (clip) =>
      clip.track === to.track &&
      clipEnd(clip) === to.start &&
      sameTransition(clip.transitionOut, transition),
  );
  if (!from) return;
  const cuts = linked
    ? linkedCuts(timeline.clips, from, to)
    : [[from, to] as const];
  const matches = cuts.filter(([, incoming]) =>
    sameTransition(transition, incoming.transitionIn),
  );
  return {
    transition,
    maxDuration: Math.min(
      ...matches.map(
        ([left, right]) =>
          transitionRoom(timeline.fps, left, right, transition.alignment)
            .frames,
      ),
    ),
    commands(change: Partial<Transition> | null): CommandInput[] {
      const next = change && { ...transition, ...change };
      if (matches.length > 1 && matches.length === cuts.length)
        return [
          { type: "setTransition", from: from.id, to: to.id, transition: next },
        ];
      return matches.map(([left, right]) => ({
        type: "setTransition",
        from: left.id,
        to: right.id,
        linked: false,
        transition: next,
      }));
    },
  };
}
