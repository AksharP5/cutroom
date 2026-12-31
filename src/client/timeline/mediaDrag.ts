import type { LibraryItem } from "../../shared/library";
import type { MediaInfo } from "../../shared/media";
import { ProjectFormatSchema } from "../../shared/projectFormat";
import type { ProjectFormat } from "../../shared/projectFormat";
import type {
  InsertClip,
  InsertComposition,
} from "../../shared/timeline/schema";

/** Marks a drag as project media, so the timeline takes it and the Media panel's importer does not. */
export const MEDIA_DRAG_TYPE = "application/x-cutroom-media";
/** Set while something in the page is dragged. Chromium offers an image dragged from it as Files too. */
export const pageDrag = { current: false };
/** Whether a drag carries files from outside the window, not a row or picture from inside it. */
export const hasFiles = (transfer: DataTransfer) =>
  transfer.types.includes("Files") &&
  !transfer.types.includes(MEDIA_DRAG_TYPE) &&
  !pageDrag.current;
export { STILL_SECONDS } from "../../shared/media";

export type MediaFormat = ProjectFormat & { matchSourceVersion: string };

export function mediaFormat(
  video: MediaInfo["video"],
  version: string | null | undefined,
): MediaFormat | undefined {
  if (!video || !version) return;
  const format = ProjectFormatSchema.safeParse({
    width: video.width,
    height: video.height,
    fps: video.matchFps,
  }).data;
  return format && { ...format, matchSourceVersion: version };
}

export interface MediaDrag {
  kind: InsertClip["kind"] | InsertComposition["kind"];
  /** The file's project-relative path. */
  path: string;
  /** How long it runs on the timeline: the whole file, or the part marked in the source viewer. */
  seconds: number;
  /** Seconds into the file where that part begins. */
  start?: number;
  /** Whether the browser plays the video file itself, if already known when opening the Source viewer. */
  browserPlays?: boolean;
  hasAudio: boolean;
  format?: MediaFormat;
  /** A Library item, which the server copies into the project as it lands. */
  library?: LibraryItem;
}

/**
 * The Media panel row or source viewer range being dragged. A browser hides a drag's data until the drop, and the
 * timeline needs the file's kind and length while it is still over a track.
 */
let dragged: MediaDrag | null = null;
const listeners = new Set<() => void>();
export function subscribeMediaDrag(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const setMediaDrag = (media: MediaDrag | null) => {
  dragged = media;
  for (const listener of listeners) listener();
};
export const mediaDrag = () => dragged;
