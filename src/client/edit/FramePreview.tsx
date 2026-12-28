import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties, RefObject } from "react";
import { createPortal } from "react-dom";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { frames, sourceAt, sourceSeconds } from "../../shared/timeline/piece";
import {
  ledgerChanges,
  pendingEdit,
} from "../../shared/timeline/reviewChanges";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { formatTimecode, quietTimecode } from "../../shared/timeline/timecode";
import { clipVisible, trackMix } from "../../shared/timeline/tracks";
import { clipsByTrack, clipsInRange } from "../timeline/math";
import { peekTimelineTile } from "../timeline/media";
import { useAgentEditsVisible } from "../workspace";
import { readReviewEntries, useTimeline } from "./timeline";
import "./programme-rail.css";

/** Default hover dwell for the programme rail; ruler skim passes dwellMs={0} and owns its 120ms dwell. */
const DWELL_MS = 80;
type AgentLabels = ReadonlyMap<string, AgentLabel>;
const reviewCache = new Map<string, Promise<AgentLabels>>();

/** The ruler and programme rail share the labels, without retaining every edit. */
function agentLabels(
  projectId: string,
  composition: string,
  reviewKey: string,
  pendingKey: string,
): Promise<AgentLabels> {
  const key = `${projectId}\0${composition}\0${reviewKey}\0\0${pendingKey}`;
  const existing = reviewCache.get(key);
  if (existing) return existing;
  if (reviewCache.size >= 8) {
    const oldest = reviewCache.keys().next().value;
    if (oldest !== undefined) reviewCache.delete(oldest);
  }
  const request = readReviewEntries(
    projectId,
    composition,
    reviewKey.split("\0"),
  )
    .then(({ clipEdits }) => {
      const pending = new Set(pendingKey.split("\0"));
      const labels = new Map<string, AgentLabel>();
      const edits =
        clipEdits?.filter(
          (edit) =>
            edit.clipId !== null &&
            pending.has(edit.clipId) &&
            pendingEdit(edit),
        ) ?? [];
      for (const row of ledgerChanges(edits)) {
        const text = row.agentLabel ?? row.label;
        for (const member of row.members)
          if (member.clipId !== null)
            labels.set(member.clipId, { at: member.at, text });
      }
      return labels;
    })
    .catch((error: unknown) => {
      if (reviewCache.get(key) === request) reviewCache.delete(key);
      throw error;
    });
  reviewCache.set(key, request);
  return request;
}

export type FramePreviewPlacement = {
  /** Fixed viewport X (px) of the card's left edge. */
  cardX: number;
  /** Fixed viewport Y (px) of the card's bottom edge. */
  cardBottomY: number;
  /** Available horizontal room (px) for the caption. */
  roomWidth: number;
  /** Safe horizontal room (px) to the left of the card inside its viewport. */
  leftRoom: number;
  /** Safe horizontal room (px) to the right of the card inside its viewport. */
  rightRoom: number;
  /** Edge clamp state of the preview card. */
  clamp: "left" | "right" | "none";
};

type Point = { frame: number; x: number; placement?: FramePreviewPlacement };
type AgentLabel = { at: string; text: string };

export type FramePreviewControl = {
  point(frame: number, x: number, placement?: FramePreviewPlacement): void;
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
  left = 0,
  stageWidth = 0,
  width = 176,
  height = 99,
  dwellMs = DWELL_MS,
  portal = false,
  showPointer = true,
  dismissOnKey = true,
  positionClassName = "frame-preview-position",
  onRender,
  onHide,
}: {
  control: RefObject<FramePreviewControl | null>;
  projectId: string;
  composition: string;
  timeline: Timeline;
  left?: number;
  stageWidth?: number;
  width?: number;
  height?: number;
  dwellMs?: number;
  portal?: boolean;
  showPointer?: boolean;
  dismissOnKey?: boolean;
  positionClassName?: string;
  onRender?: (frame: number, x: number) => void;
  onHide?: (immediately: boolean) => void;
}) {
  const pointer = useRef<HTMLDivElement>(null);
  const position = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLCanvasElement>(null);
  const lead = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const labels = useRef<AgentLabels | undefined>(undefined);
  const refresh = useRef<(() => void) | null>(null);
  const onRenderRef = useRef(onRender);
  onRenderRef.current = onRender;
  const onHideRef = useRef(onHide);
  onHideRef.current = onHide;
  const inspecting = useAgentEditsVisible();
  const review = useTimeline((state) =>
    inspecting &&
    state.projectId === projectId &&
    state.composition === composition
      ? state.view
      : undefined,
  );
  const agentChanges = review?.agentChanges;
  const pendingKey = agentChanges?.join("\0");
  const reviewKey = review?.reviewEntries?.join("\0");

  useEffect(() => {
    labels.current = undefined;
    if (!pendingKey || !reviewKey) return;
    let cancelled = false;
    void agentLabels(projectId, composition, reviewKey, pendingKey)
      .then((next) => {
        if (cancelled) return;
        labels.current = next;
        refresh.current?.();
      })
      .catch((error: unknown) => {
        if (!cancelled) console.warn("Unable to read rail agent labels", error);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, composition, pendingKey, reviewKey]);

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
  const pendingTracks = useMemo(() => {
    if (!agentChanges?.length) return [];
    const ids = new Set(agentChanges);
    return [
      ...clipsByTrack(timeline.clips.filter(({ id }) => ids.has(id))).values(),
    ];
  }, [timeline.clips, agentChanges]);
  const model = {
    fps: timeline.fps,
    tracks,
    chapters,
    pendingTracks,
    left,
    stageWidth,
  };
  const current = useRef(model);
  // A timeline edit can repaint a stationary hover without restarting its dwell.
  useLayoutEffect(() => {
    current.current = model;
    refresh.current?.();
  });

  useLayoutEffect(() => {
    const line = pointer.current;
    const card = position.current;
    const canvas = picture.current;
    const context = canvas?.getContext("2d", { alpha: false });
    const quiet = lead.current;
    const digits = time.current;
    const caption = label.current;
    if (
      (showPointer && !line) ||
      !card ||
      !canvas ||
      !context ||
      !quiet ||
      !digits ||
      !caption
    )
      return;
    const leadText = new Text();
    const timeText = new Text();
    const labelText = new Text();
    quiet.replaceChildren(leadText);
    digits.replaceChildren(timeText);
    caption.replaceChildren(labelText);
    let lastFps: Timeline["fps"] | undefined;
    let lastClip: Clip | undefined;
    let source: ReturnType<typeof resolveClip> | undefined;
    let lastImage: ImageBitmap | undefined;
    let lastIndex = -1;
    let lastRoomWidth = -1;
    let lastLeftRoom = -1;
    let lastRightRoom = -1;
    let lastClamp: FramePreviewPlacement["clamp"] | undefined;
    let latest: Point | undefined;
    let request = 0;
    let dwell: ReturnType<typeof setTimeout> | undefined;
    let open = false;

    const render = () => {
      request = 0;
      if (!latest || !open) return;
      const { frame, x, placement } = latest;
      const { fps, tracks, chapters, pendingTracks, left, stageWidth } =
        current.current;
      if (placement) {
        card.style.transform = `translate3d(${placement.cardX}px, ${placement.cardBottomY}px, 0)`;
        if (placement.roomWidth !== lastRoomWidth) {
          lastRoomWidth = placement.roomWidth;
          card.style.setProperty("--preview-room", `${placement.roomWidth}px`);
        }
        if (placement.leftRoom !== lastLeftRoom) {
          lastLeftRoom = placement.leftRoom;
          card.style.setProperty(
            "--preview-left-room",
            `${placement.leftRoom}px`,
          );
        }
        if (placement.rightRoom !== lastRightRoom) {
          lastRightRoom = placement.rightRoom;
          card.style.setProperty(
            "--preview-right-room",
            `${placement.rightRoom}px`,
          );
        }
        if (placement.clamp !== lastClamp) {
          lastClamp = placement.clamp;
          card.dataset.clamp = placement.clamp;
        }
      } else {
        if (line) line.style.transform = `translateX(${x}px)`;
        card.style.transform = `translateX(clamp(${12 - left}px, calc(${x}px - var(--preview-width) / 2), calc(${stageWidth - left - 12}px - var(--preview-width))))`;
      }

      let clip: Clip | undefined;
      for (const track of tracks) {
        clip = clipsInRange(track, { from: frame, to: frame + 1 }).at(-1);
        if (clip) break;
      }
      if (clip !== lastClip || fps !== lastFps) {
        lastClip = clip;
        lastFps = fps;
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
        const drawWidth = tile.width * scale;
        const drawHeight = tile.height * scale;
        if (drawWidth < canvas.width || drawHeight < canvas.height)
          context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(
          tile.image,
          tile.x,
          tile.y,
          tile.width,
          tile.height,
          (canvas.width - drawWidth) / 2,
          (canvas.height - drawHeight) / 2,
          drawWidth,
          drawHeight,
        );
        lastImage = tile.image;
        lastIndex = tile.index;
      }
      const missing = tile === undefined;
      if (canvas.hidden !== missing) canvas.hidden = missing;

      let named: AgentLabel | undefined;
      for (const track of pendingTracks) {
        for (const { id } of clipsInRange(track, {
          from: frame,
          to: frame + 1,
        })) {
          const candidate = labels.current?.get(id);
          if (candidate && (!named || candidate.at >= named.at))
            named = candidate;
        }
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
        if (line) line.dataset.visible = "";
      }
      onRenderRef.current?.(frame, x);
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
      if (line) delete line.dataset.visible;
      onHideRef.current?.(immediately);
    };
    control.current = {
      point(frame, x, placement) {
        latest = { frame, x, placement };
        if (!open) {
          if (dwellMs <= 0) {
            open = true;
          } else if (dwell === undefined) {
            dwell = setTimeout(() => {
              dwell = undefined;
              open = true;
              schedule();
            }, dwellMs);
          }
        }
        schedule();
      },
      hide,
    };
    refresh.current = schedule;
    const keydown = () => hide(true);
    if (dismissOnKey) window.addEventListener("keydown", keydown, true);
    return () => {
      if (dismissOnKey) window.removeEventListener("keydown", keydown, true);
      control.current = null;
      refresh.current = null;
      hide(true);
    };
  }, [control, projectId, composition, dwellMs, showPointer, dismissOnKey]);

  const cardNode = (
    <div
      aria-hidden="true"
      ref={position}
      className={positionClassName}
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
          width={width}
          height={height}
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
  );

  return (
    <>
      {showPointer && (
        <div
          aria-hidden="true"
          ref={pointer}
          className="frame-preview-pointer"
        />
      )}
      {portal ? createPortal(cardNode, document.body) : cardNode}
    </>
  );
}
