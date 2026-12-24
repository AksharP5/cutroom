import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CaptionsView } from "../../shared/captions";
import type { PictureBox } from "../../shared/preview";
import { captionInset } from "../../shared/safeZones";
import {
  captionBounds,
  previewCaption,
  watchCaptionFrame,
} from "../edit/preview";
import { useTimeline } from "../edit/timeline";
import { useTransport } from "../edit/transport";
import { useWorkspace } from "../workspace";

export function CaptionDrag({
  transcriptId,
  sourceFile,
  layout,
  onMove,
  onCommit,
}: {
  transcriptId: string;
  sourceFile: string;
  layout: CaptionsView["layout"];
  onMove: (bottom: number | null) => void;
  onCommit: (bottom: number) => void;
}) {
  const size = useTimeline((state) =>
    state.composition === sourceFile ? state.view?.size : null,
  );
  const frame = useTransport(({ state, frame }) =>
    state.kind === "stopped" ? frame : null,
  );
  const [box, setBox] = useState<PictureBox | null>(null);
  const drag = useRef<{
    y: number;
    height: number;
    value: number;
    release: () => void;
  } | null>(null);
  const width = size?.width;
  const height = size?.height;
  useEffect(() => {
    if (!width || !height || frame === null) return;
    let current = 0;
    const measure = () => {
      const id = ++current;
      void captionBounds(transcriptId)
        .then((bounds) => {
          if (id === current && !drag.current && bounds !== undefined)
            setBox(bounds);
        })
        .catch(() => {
          if (id === current) setBox(null);
        });
    };
    const stop = watchCaptionFrame(measure);
    const pending = requestAnimationFrame(measure);
    return () => {
      current++;
      cancelAnimationFrame(pending);
      stop();
      if (drag.current) {
        drag.current.release();
        drag.current = null;
        onMove(null);
        previewCaption(transcriptId, null, null);
      }
    };
  }, [
    width,
    height,
    frame,
    layout.bottom,
    layout.fontSize,
    onMove,
    transcriptId,
  ]);
  const picture = document.querySelector<HTMLElement>(
    ".edit-picture:not([data-fullscreen],[data-empty])",
  );
  if (!picture || !box || !size || frame === null) return null;
  const inset = captionInset(size);
  const end = (commit: boolean) => {
    const draft = drag.current;
    if (!draft) return;
    draft.release();
    drag.current = null;
    onMove(null);
    if (commit && draft.value !== layout.bottom) onCommit(draft.value);
    else previewCaption(transcriptId, null, null);
  };
  return createPortal(
    <>
      {drag.current && (
        <span
          className="caption-baseline"
          style={{
            bottom: `${inset.bottom}%`,
            left: `${inset.side}%`,
            right: `${inset.side}%`,
          }}
        />
      )}
      <button
        className="caption-move"
        aria-label="Move all captions vertically"
        data-tip="Drag to move all captions up or down"
        data-dragging={drag.current ? "" : undefined}
        style={{
          left: `calc(${(100 * box.x) / size.width}% - 4px)`,
          top: `calc(${(100 * box.y) / size.height + layout.bottom - (drag.current?.value ?? layout.bottom)}% - 4px)`,
          width: `calc(${(100 * box.width) / size.width}% + 8px)`,
          height: `calc(${(100 * box.height) / size.height}% + 8px)`,
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          const cancel = (key: KeyboardEvent) => {
            if (key.key !== "Escape") return;
            key.preventDefault();
            key.stopImmediatePropagation();
            end(false);
          };
          window.addEventListener("keydown", cancel, true);
          useWorkspace.setState({ gesture: true });
          drag.current = {
            y: event.clientY,
            height: picture.getBoundingClientRect().height,
            value: layout.bottom,
            release() {
              window.removeEventListener("keydown", cancel, true);
              useWorkspace.setState({ gesture: false });
            },
          };
        }}
        onPointerMove={(event) => {
          const draft = drag.current;
          if (!draft || !event.isPrimary) return;
          const value =
            layout.bottom + ((draft.y - event.clientY) * 100) / draft.height;
          draft.value = Math.min(95, Math.max(0, Number(value.toFixed(1))));
          onMove(draft.value);
          previewCaption(transcriptId, draft.value, layout.fontSize);
        }}
        onPointerUp={(event) => event.isPrimary && end(true)}
        onLostPointerCapture={() => end(false)}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            const step = event.key === "ArrowUp" ? 1 : -1;
            const next = Math.min(95, Math.max(0, layout.bottom + step));
            if (next !== layout.bottom) onCommit(Number(next.toFixed(4)));
          }
        }}
      />
    </>,
    picture,
  );
}
