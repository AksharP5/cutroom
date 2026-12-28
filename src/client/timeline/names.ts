import type { Clip } from "../../shared/timeline/schema";
import { clipEnd } from "../../shared/timeline/apply";
import { CLIP_GAP, CLIP_LABEL_MIN_WIDTH } from "./math";
import type { ClipRun } from "./math";
import type { ViewState } from "./view";

export type ClipNames = ReturnType<typeof createClipNames>;

type Name = Clip | { run: ClipRun; selected?: Clip };

/** Let CSS fit the actual width of the text without a layout read. */
function placeTag(
  tag: HTMLElement,
  clip: Clip,
  { frames, ppf }: ViewState,
  offset = 0,
) {
  const left = (clip.start - frames.from) * ppf + offset;
  const right = (frames.to - clip.start) * ppf - offset;
  tag.style.visibility =
    right <= 0 || left + clip.duration * ppf <= 0 ? "hidden" : "";
  tag.style.translate = `clamp(${-left}px, 0px, ${right}px - 100%)`;
}

/** Only floating names and shared labels need to react to scrolling or a new hover. */
export function createClipNames() {
  const labels = new Map<HTMLElement, Name>();
  let view: ViewState | undefined;
  let hover: Clip | null = null;

  function place(label: HTMLElement, name: Name) {
    if (!view) return;
    if (!("run" in name)) {
      if (hover?.track === name.track) label.style.visibility = "hidden";
      else placeTag(label, name, view);
      return;
    }
    const { run, selected } = name;
    const { frames, ppf } = view;
    const clip =
      hover?.track === run.first.track &&
      hover.start >= run.start &&
      hover.start < run.end
        ? hover
        : selected;
    if (!clip || clip.start >= frames.to || clipEnd(clip) <= frames.from) {
      if (label.style.maxWidth) {
        label.style.visibility = "";
        label.style.maxWidth = "";
      }
      return;
    }
    const room =
      (clip.start - Math.max(run.start, frames.from)) * ppf - CLIP_GAP;
    label.style.visibility = room < CLIP_LABEL_MIN_WIDTH ? "hidden" : "";
    label.style.maxWidth = `${Math.max(0, (clip.start - run.start) * ppf - CLIP_GAP)}px`;
  }

  return {
    follow(label: HTMLDivElement | null, name: Name) {
      if (!label) return;
      labels.set(label, name);
      place(label, name);
      return () => {
        labels.delete(label);
        label.style.visibility = "";
        label.style.maxWidth = "";
        label.style.translate = "";
      };
    },
    hover(tag: HTMLElement, clip: Clip | null, offset?: number) {
      if (hover !== clip) {
        hover = clip;
        labels.forEach((name, label) => place(label, name));
      }
      if (clip && view) placeTag(tag, clip, view, offset);
    },
    refresh(state: ViewState) {
      if (
        view &&
        view.ppf === state.ppf &&
        view.frames.from === state.frames.from &&
        view.frames.to === state.frames.to
      )
        return;
      view = state;
      labels.forEach((name, label) => place(label, name));
    },
  };
}
