import { useEffect, useState } from "react";
import type { ShownClip } from "../../shared/preview";
import { useOfflinePictures } from "./offlineMedia";
import { shownClips } from "./preview";
import { useTimeline } from "./timeline";
import { useTransport } from "./transport";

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
  const under = useTransport(({ frame }) =>
    (clips ?? [])
      .filter(
        (clip) =>
          offline.has(clip.id) &&
          clip.start <= frame &&
          frame < clip.start + clip.duration,
      )
      .map((clip) => clip.id)
      .join("\n"),
  );
  // A resting playhead asks for boxes again, since the clip may move across its span.
  const resting = useTransport(({ frame, state }) =>
    state.kind === "stopped" ? frame : null,
  );
  const [boxes, setBoxes] = useState<ShownClip[]>([]);
  useEffect(() => {
    if (!under) {
      setBoxes([]);
      return;
    }
    let current = true;
    const ids = new Set(under.split("\n"));
    void shownClips().then((shown) => {
      if (current) setBoxes(shown.filter((clip) => ids.has(clip.clipId)));
    });
    return () => {
      current = false;
    };
  }, [under, resting, revision, picture.gen]);
  if (!boxes.length) return null;
  const scale = box.width / picture.width;
  return (
    <div className="edit-offline" style={box}>
      {boxes.map(({ clipId, box: clip }) => {
        const width = clip.width * scale;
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
              height: clip.height * scale,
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
