import type { KeyboardEvent, MouseEvent } from "react";
import { formatTimecode } from "../../shared/timeline/timecode";
import type { Fps } from "../../shared/timeline/schema";
import { runAction } from "../keymap";

export function playheadSlider(duration: number) {
  return {
    role: "slider",
    tabIndex: duration ? 0 : -1,
    "aria-label": "Playhead",
    "aria-valuemin": 0,
    "aria-valuemax": Math.max(0, duration - 1),
    "aria-disabled": !duration || undefined,
    onClick(event: MouseEvent<HTMLDivElement>) {
      // After a pointer scrub, Up and Down should still jump between edits.
      if (event.detail) event.currentTarget.blur();
    },
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      if (
        !duration ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      // Left, Right, Home and End already have their usual playhead bindings.
      const action = (
        {
          ArrowUp: "controlStepForward",
          ArrowDown: "controlStepReverse",
          PageUp: "controlLargeStepForward",
          PageDown: "controlLargeStepReverse",
        } as const
      )[event.key];
      if (action && runAction(action)) event.preventDefault();
    },
  };
}

/** Share the tick's frame update without rendering the whole strip as it plays. */
export function writePlayheadValue(
  element: HTMLElement,
  frame: number,
  fps: Fps,
) {
  element.ariaValueNow = String(frame);
  element.ariaValueText = formatTimecode(frame, fps);
}
