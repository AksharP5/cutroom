import { useEffect, useState } from "react";
import type { PictureBox } from "../../shared/preview";
import { elementBounds } from "../../shared/timeline/clipTiming";
import { useOfflinePictures } from "./offlineMedia";
import { shownClips } from "./preview";
import { useTimeline } from "./timeline";
import { useTransport } from "./transport";

interface Sign {
  clipId: string;
  box: PictureBox;
  /** The boxes of shown clips on higher tracks, which draw over this one. */
  above: PictureBox[];
}

/** Below these screen widths the sign drops its file name, then its words. */
const NAME_PX = 160;
const WORDS_PX = 80;
/** The file name's end, which stays whole when the name is cut in the middle. */
const NAME_TAIL = 10;

/**
 * Marks each offline picture clip under the playhead in its box on the picture. The editor draws
 * it over the preview, so exports, frame captures and agents' frames never carry it.
 */
export function OfflineSigns({
  projectId,
  box,
  picture,
}: {
  projectId: string;
  /** The picture's place on the stage, in screen pixels. */
  box: { left: number; top: number; width: number; height: number };
  /** The shown document and the composition's size in its own pixels. */
  picture: { gen: number; width: number; height: number };
}) {
  const offline = useOfflinePictures(projectId);
  if (!offline.size) return null;
  return <Signs offline={offline} box={box} picture={picture} />;
}

function Signs({
  offline,
  box,
  picture,
}: {
  offline: ReadonlyMap<string, string>;
  box: { left: number; top: number; width: number; height: number };
  picture: { gen: number; width: number; height: number };
}) {
  const clips = useTimeline((state) => state.view?.timeline.clips);
  const revision = useTimeline((state) => state.view?.revision);
  // The frame and the offline clips drawn at it, or nothing while none is.
  const under = useTransport(({ frame }) => {
    const ids = (clips ?? [])
      .filter((clip) => {
        const { start, end } = elementBounds(clip);
        return offline.has(clip.id) && start <= frame && frame < end;
      })
      .map((clip) => clip.id);
    return ids.length ? [frame, ...ids].join(" ") : "";
  });
  const [boxes, setBoxes] = useState<Sign[]>([]);
  useEffect(() => {
    if (!under || !clips) {
      setBoxes([]);
      return;
    }
    let current = true;
    const ids = new Set(under.split(" ").slice(1));
    const tracks = new Map(clips.map((clip) => [clip.id, clip.track]));
    // Asked again each frame: an offline clip can move, fade in or slip under another layer.
    void shownClips().then((shown) => {
      if (!current) return;
      setBoxes(
        shown
          .filter(({ clipId }) => ids.has(clipId))
          .map(({ clipId, box }) => {
            const track = tracks.get(clipId) ?? 0;
            return {
              clipId,
              box,
              above: shown
                .filter(({ clipId: other }) => (tracks.get(other) ?? 0) > track)
                .map((other) => other.box),
            };
          }),
      );
    });
    return () => {
      current = false;
    };
  }, [under, clips, revision, picture.gen]);
  if (!boxes.length) return null;
  const scale = box.width / picture.width;
  return (
    <div className="edit-offline" style={box}>
      {boxes.map(({ clipId, box: clip, above }) => {
        const width = clip.width * scale;
        const height = clip.height * scale;
        // Layers above the offline clip still show through its sign.
        const holes = above
          .map(
            (hole) =>
              `M${(hole.x - clip.x) * scale} ${(hole.y - clip.y) * scale}h${hole.width * scale}v${hole.height * scale}h${-hole.width * scale}Z`,
          )
          .join("");
        const name = (offline.get(clipId) ?? "").split("/").at(-1) ?? "";
        return (
          <div
            key={clipId}
            className="edit-offline-sign"
            data-clip={clipId}
            style={{
              left: clip.x * scale,
              top: clip.y * scale,
              width,
              height,
              clipPath: holes
                ? `path(evenodd, "M0 0H${width}V${height}H0Z${holes}")`
                : undefined,
            }}
          >
            {width >= WORDS_PX && <span>Media offline</span>}
            {width >= NAME_PX && (
              <span className="edit-offline-name" title={name}>
                <span>{name.slice(0, -NAME_TAIL)}</span>
                <span>{name.slice(-NAME_TAIL)}</span>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
