import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties, RefObject } from "react";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { frames, sourceAt, sourceSeconds } from "../../shared/timeline/piece";
import {
  ledgerChanges,
  pendingEdit,
} from "../../shared/timeline/reviewChanges";
import { TimelineViewSchema } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { formatTimecode, quietTimecode } from "../../shared/timeline/timecode";
import { clipVisible, trackMix } from "../../shared/timeline/tracks";
import { api } from "../api";
import { clipsByTrack, clipsInRange } from "../timeline/math";
import type { AgentSpan } from "../timeline/math";
import { peekTimelineTile } from "../timeline/media";

const DWELL_MS = 80;
const ClipEdits = TimelineViewSchema.pick({ clipEdits: true });
type Point = { frame: number; x: number };
type AgentLabel = { order: number; text: string };

export type FramePreviewControl = {
  point(frame: number, x: number): void;
  hide(immediately?: boolean): void;
};

const writeText = (node: Text, text: string) => {
  if (node.data !== text) node.data = text;
};

/** Paint one cached tile and its caption from the latest point in each display frame. */
export function FramePreview({
  control,
  projectId,
  composition,
  timeline,
  spans,
  reviewEntries,
  left,
  stageWidth,
}: {
  control: RefObject<FramePreviewControl | null>;
  projectId: string;
  composition: string;
  timeline: Timeline;
  spans: readonly AgentSpan[];
  reviewEntries: readonly string[] | undefined;
  left: number;
  stageWidth: number;
}) {
  const pointer = useRef<HTMLDivElement>(null);
  const position = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLCanvasElement>(null);
  const lead = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const labels = useRef(new Map<string, AgentLabel>());
  const refresh = useRef<(() => void) | null>(null);
  const marked = spans.length > 0;
  const reviewKey = reviewEntries?.join("\0");

  useEffect(() => {
    const abort = new AbortController();
    labels.current.clear();
    refresh.current?.();
    if (!marked) return;
    const query = new URLSearchParams({ composition, clipEdits: "1" });
    void api(
      `/projects/${encodeURIComponent(projectId)}/timeline?${query}`,
      ClipEdits,
      { signal: abort.signal },
    )
      .then(({ clipEdits }) => {
        if (abort.signal.aborted || !clipEdits) return;
        ledgerChanges(clipEdits).forEach((row, order) => {
          const text = row.agentLabel ?? row.label;
          for (const member of row.members)
            if (member.clipId !== null && pendingEdit(member))
              labels.current.set(member.clipId, { order, text });
        });
        refresh.current?.();
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          console.warn("Unable to read rail agent labels", error);
      });
    return () => abort.abort();
  }, [projectId, composition, marked, reviewKey]);

  const tracks = useMemo(() => {
    const mix = trackMix(timeline);
    return [
      ...clipsByTrack(
        timeline.clips.filter(
          (clip) =>
            (clip.kind === "video" || clip.kind === "image") &&
            clipVisible(clip, mix),
        ),
      ),
    ]
      .toSorted(([a], [b]) => b - a)
      .map(([, track]) => track);
  }, [timeline.clips, timeline.tracks, timeline.authoredAudioGroups]);
  const chapters = useMemo(
    () => timeline.markers.toSorted((a, b) => a.frame - b.frame),
    [timeline.markers],
  );

  useLayoutEffect(() => {
    const line = pointer.current;
    const card = position.current;
    const canvas = picture.current;
    const context = canvas?.getContext("2d", { alpha: false });
    const quiet = lead.current;
    const digits = time.current;
    const caption = label.current;
    if (!line || !card || !canvas || !context || !quiet || !digits || !caption)
      return;
    const leadText = new Text();
    const timeText = new Text();
    const labelText = new Text();
    quiet.replaceChildren(leadText);
    digits.replaceChildren(timeText);
    caption.replaceChildren(labelText);
    const fps = timeline.fps;
    let lastClip: Clip | undefined;
    let source: ReturnType<typeof resolveClip> | undefined;
    let lastImage: ImageBitmap | undefined;
    let lastIndex = -1;
    let latest: Point | undefined;
    let request = 0;
    let dwell: ReturnType<typeof setTimeout> | undefined;
    let open = false;

    const render = () => {
      request = 0;
      if (!latest || !open) return;
      const { frame, x } = latest;
      line.style.transform = `translateX(${x}px)`;
      card.style.transform = `translateX(clamp(${12 - left}px, calc(${x}px - var(--preview-width) / 2), calc(${stageWidth - left - 12}px - var(--preview-width))))`;

      let clip: Clip | undefined;
      for (const track of tracks) {
        clip = clipsInRange(track, { from: frame, to: frame + 1 }).at(-1);
        if (clip) break;
      }
      if (clip !== lastClip) {
        lastClip = clip;
        source = clip?.kind === "video" ? resolveClip(clip, fps) : undefined;
      }
      const tile = clip?.src
        ? peekTimelineTile(
            projectId,
            composition,
            clip.src,
            source && sourceSeconds(sourceAt(source, frames(frame, fps))),
          )
        : undefined;
      if (tile && (lastImage !== tile.image || lastIndex !== tile.index)) {
        const scale = Math.min(
          canvas.width / tile.width,
          canvas.height / tile.height,
        );
        const width = tile.width * scale;
        const height = tile.height * scale;
        if (width < canvas.width || height < canvas.height)
          context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(
          tile.image,
          tile.x,
          tile.y,
          tile.width,
          tile.height,
          (canvas.width - width) / 2,
          (canvas.height - height) / 2,
          width,
          height,
        );
        lastImage = tile.image;
        lastIndex = tile.index;
      }
      const missing = tile === undefined;
      if (canvas.hidden !== missing) canvas.hidden = missing;

      const agent = spans.find((span) => frame >= span.from && frame < span.to);
      let named: AgentLabel | undefined;
      for (const id of agent?.clips ?? []) {
        const candidate = labels.current.get(id);
        if (candidate && (!named || candidate.order > named.order))
          named = candidate;
      }
      const chapter = chapters.findLast((marker) => marker.frame <= frame);
      const clock = quietTimecode(formatTimecode(frame, fps));
      writeText(leadText, clock.lead);
      writeText(timeText, clock.value);
      writeText(labelText, named?.text ?? chapter?.name ?? "");
      caption.toggleAttribute("data-agent", named !== undefined);

      if (!card.hasAttribute("data-visible")) {
        delete card.dataset.instant;
        card.dataset.visible = "";
        line.dataset.visible = "";
      }
    };

    const schedule = () => {
      if (open && !request) request = requestAnimationFrame(render);
    };
    const hide = (immediately = false) => {
      latest = undefined;
      open = false;
      clearTimeout(dwell);
      dwell = undefined;
      cancelAnimationFrame(request);
      request = 0;
      card.toggleAttribute("data-instant", immediately);
      delete card.dataset.visible;
      delete line.dataset.visible;
    };
    control.current = {
      point(frame, x) {
        latest = { frame, x };
        if (!open && dwell === undefined) {
          dwell = setTimeout(() => {
            dwell = undefined;
            open = true;
            schedule();
          }, DWELL_MS);
        }
        schedule();
      },
      hide,
    };
    refresh.current = schedule;
    return () => {
      control.current = null;
      refresh.current = null;
      hide(true);
    };
  }, [
    control,
    projectId,
    composition,
    timeline.fps,
    tracks,
    chapters,
    spans,
    left,
    stageWidth,
  ]);

  return (
    <>
      <div aria-hidden="true" ref={pointer} className="frame-preview-pointer" />
      <div
        aria-hidden="true"
        ref={position}
        className="frame-preview-position"
        style={
          {
            "--preview-room": `${Math.max(0, stageWidth - 24)}px`,
          } as CSSProperties
        }
      >
        <div className="frame-preview-card">
          <canvas
            ref={picture}
            className="frame-preview-picture"
            width={176}
            height={99}
            hidden
          />
          <div className="frame-preview-caption">
            <span className="frame-preview-time">
              <span ref={lead} className="timecode-quiet" />
              <span ref={time} />
            </span>
            <span ref={label} className="frame-preview-label" />
          </div>
        </div>
      </div>
    </>
  );
}
