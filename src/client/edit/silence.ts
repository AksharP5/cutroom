import type { TimelineView } from "../../shared/timeline/schema";
import { mixSilences, trackMix } from "../../shared/timeline/tracks";
import { silenceMix } from "./preview";
import { useTimeline } from "./timeline";

type Shown = ReturnType<typeof useTimeline.getState>;

/** The strips that play nothing: silent tracks, and buses muted or with only silent clips. */
function silentStrips({ timeline }: TimelineView) {
  const { clips, authoredAudioGroups: buses = [] } = timeline;
  const mix = trackMix(timeline);
  const heard = new Set(
    clips
      .filter((clip) => !mixSilences(mix, clip))
      .map((clip) => clip.authoredAudioGroupId),
  );
  return new Set([
    ...[...mix.muted].map((index) => `track:${index}`),
    ...buses
      .filter(({ id, muted }) => muted || !heard.has(id))
      .map(({ id }) => `bus:${id}`),
  ]);
}

/** Lets a mute or solo be heard at once; the saved mix reaches the preview later. */
export function followSilence(projectId: string) {
  let composition: string | undefined;
  let strips = new Set<string>();
  const follow = ({ view, projectId: open }: Shown) => {
    if (!view || open !== projectId) return;
    const last = view.composition === composition ? strips : null;
    composition = view.composition;
    strips = silentStrips(view);
    for (const strip of new Set([...(last ?? []), ...strips]))
      if (last && last.has(strip) !== strips.has(strip))
        silenceMix({ projectId, composition }, strip, strips.has(strip));
  };
  follow(useTimeline.getState());
  return useTimeline.subscribe((shown, { view }) => {
    if (shown.view?.timeline !== view?.timeline) follow(shown);
  });
}
