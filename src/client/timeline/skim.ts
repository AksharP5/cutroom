import { frameAt } from "./math";

/** Dwell on the ruler before the skim preview opens, matching `--delay-skim`. */
export const SKIM_DELAY_MS = 120;
export const SKIM_PREVIEW_WIDTH = 128;
export const SKIM_PREVIEW_HEIGHT = 72;
export const SKIM_CAPTION_MAX_WIDTH = 260;
export const SKIM_ABOVE_RULER_PX = 6;
export const SKIM_EDGE_MARGIN_PX = 12;

export interface RulerGeometry {
  /** Viewport-space left edge of the visible ruler/lanes area (right of track heads). */
  left: number;
  /** Viewport-space top edge of the ruler. */
  top: number;
  /** Visible width of the ruler/lanes viewport in CSS pixels. */
  width: number;
  /** Current horizontal scroll offset of the timeline scroller. */
  scrollLeft: number;
  /** Pixels per frame at the current zoom. */
  ppf: number;
}

export type SkimClamp = "left" | "right" | "none";

export interface SkimPosition {
  /** Timeline frame under the pointer, clamped to [0, totalFrames]. */
  frame: number;
  /** Content-space X (px from frame 0) for the 1px vertical guide line in ruler & lanes. */
  lineX: number;
  /** Viewport-space left X (px) for the 128px preview card, clamped inside the ruler viewport. */
  cardX: number;
  /** Viewport-space bottom Y (px) for the preview card (6px above the ruler's top edge). */
  cardBottomY: number;
  /** Available horizontal room inside the timeline viewport for caption max-width. */
  roomWidth: number;
  /** Safe room (px, capped to caption max-width) to the left of the card inside the ruler viewport. */
  leftRoom: number;
  /** Safe room (px, capped to caption max-width) to the right of the card inside the ruler viewport. */
  rightRoom: number;
  /** Which viewport edge, if any, clamped the card. */
  clamp: SkimClamp;
}

/**
 * Pure projection from pointer `clientX` and cached ruler geometry to timeline frame,
 * guide-line position, and clamped floating card coordinates. Performs zero DOM reads.
 */
export function projectSkim(
  clientX: number,
  geometry: RulerGeometry,
  totalFrames: number,
  cardWidth = SKIM_PREVIEW_WIDTH,
): SkimPosition | null {
  if (geometry.width <= 0 || geometry.ppf <= 0 || totalFrames < 0) return null;
  const viewX = Math.max(0, Math.min(geometry.width, clientX - geometry.left));
  const frame = Math.min(
    totalFrames,
    frameAt(viewX, geometry.scrollLeft, geometry.ppf),
  );
  const lineX = Math.round(frame * geometry.ppf);
  const lineViewX = Math.max(
    0,
    Math.min(geometry.width, lineX - geometry.scrollLeft),
  );
  const roomWidth = Math.max(
    0,
    Math.round(geometry.width - SKIM_EDGE_MARGIN_PX * 2),
  );
  const effectiveCardWidth = Math.min(cardWidth, roomWidth);
  const minX = Math.round(geometry.left + SKIM_EDGE_MARGIN_PX);
  const maxX = Math.max(
    minX,
    Math.round(
      geometry.left + geometry.width - SKIM_EDGE_MARGIN_PX - effectiveCardWidth,
    ),
  );
  const rawX = Math.round(geometry.left + lineViewX - effectiveCardWidth / 2);
  const cardX = Math.min(maxX, Math.max(minX, rawX));
  const leftRoom = Math.min(SKIM_CAPTION_MAX_WIDTH, Math.max(0, cardX - minX));
  const rightRoom = Math.min(SKIM_CAPTION_MAX_WIDTH, Math.max(0, maxX - cardX));
  const clamp: SkimClamp =
    rawX < minX ? "left" : rawX > maxX ? "right" : "none";
  const cardBottomY = Math.round(geometry.top - SKIM_ABOVE_RULER_PX);
  return {
    frame,
    lineX,
    cardX,
    cardBottomY,
    roomWidth,
    leftRoom,
    rightRoom,
    clamp,
  };
}

export interface SkimCallbacks {
  onShow(position: SkimPosition): void;
  onHide(immediately: boolean): void;
}

export interface SkimTimer {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface SkimController {
  /** Pointer entered the ruler with freshly cached geometry. Starts the 120ms dwell. */
  enter(clientX: number, geometry: RulerGeometry, totalFrames: number): void;
  /** Pointer moved on the ruler. Tracks position with zero layout reads. */
  move(clientX: number): void;
  /** Cached geometry changed (resize, scroll, zoom). Re-projects if active. */
  updateGeometry(geometry: RulerGeometry, totalFrames?: number): void;
  /** Timeline duration changed. Re-projects if active. */
  updateTotalFrames(totalFrames: number): void;
  /** Pointer press, key press, or drag start: cancels dwell and hides immediately. */
  dismiss(immediately?: boolean): void;
  /** Pointer left the ruler: cancels dwell, clears geometry, and hides immediately. */
  leave(): void;
  isActive(): boolean;
  isPending(): boolean;
}

const defaultTimer: SkimTimer = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

/**
 * Pure state machine for the ruler skim's 120ms dwell, live pointer tracking,
 * and immediate dismissal on press, key, or drag.
 */
export function createSkimController(
  callbacks: SkimCallbacks,
  options?: {
    delayMs?: number;
    cardWidth?: number;
    timer?: SkimTimer;
  },
): SkimController {
  const delayMs = options?.delayMs ?? SKIM_DELAY_MS;
  const cardWidth = options?.cardWidth ?? SKIM_PREVIEW_WIDTH;
  const timer = options?.timer ?? defaultTimer;

  let geometry: RulerGeometry | null = null;
  let totalFrames = 0;
  let lastClientX: number | null = null;
  let active = false;
  let dwell: ReturnType<typeof setTimeout> | undefined;

  const cancelDwell = () => {
    if (dwell === undefined) return;
    timer.clearTimeout(dwell);
    dwell = undefined;
  };

  const emit = () => {
    if (!geometry || lastClientX === null) return;
    const position = projectSkim(lastClientX, geometry, totalFrames, cardWidth);
    if (!position) return;
    active = true;
    callbacks.onShow(position);
  };

  const startDwell = () => {
    if (active || dwell !== undefined) return;
    dwell = timer.setTimeout(() => {
      dwell = undefined;
      emit();
    }, delayMs);
  };

  return {
    enter(clientX, nextGeometry, nextTotalFrames) {
      geometry = nextGeometry;
      totalFrames = nextTotalFrames;
      lastClientX = clientX;
      if (active) emit();
      else startDwell();
    },
    move(clientX) {
      if (!geometry) return;
      lastClientX = clientX;
      if (active) emit();
      else startDwell();
    },
    updateGeometry(nextGeometry, nextTotalFrames) {
      if (!geometry) return;
      geometry = nextGeometry;
      if (nextTotalFrames !== undefined) totalFrames = nextTotalFrames;
      if (active) emit();
    },
    updateTotalFrames(nextTotalFrames) {
      totalFrames = nextTotalFrames;
      if (active) emit();
    },
    dismiss(immediately = true) {
      const wasVisible = active;
      cancelDwell();
      active = false;
      lastClientX = null;
      if (wasVisible) callbacks.onHide(immediately);
    },
    leave() {
      const wasVisible = active;
      cancelDwell();
      active = false;
      geometry = null;
      lastClientX = null;
      if (wasVisible) callbacks.onHide(true);
    },
    isActive: () => active,
    isPending: () => dwell !== undefined,
  };
}
