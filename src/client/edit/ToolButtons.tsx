import { Fragment, useEffect, useRef, useState } from "react";
import {
  ChatCircle,
  Cursor,
  Knife,
  MagnifyingGlassPlus,
  PencilSimple,
  SplitHorizontal,
} from "@phosphor-icons/react";
import type { EditorMode } from "../../shared/editor";
import { keymap } from "../keymap";
import { cssMilliseconds } from "../timeline/math";

/** Edit tools, then review tools; a separator falls between the groups. */
const groups = [
  [
    { mode: "select", action: "editPointer", icon: Cursor },
    { mode: "trim", action: "editTrim", icon: SplitHorizontal },
    { mode: "blade", action: "editBlade", icon: Knife },
    { mode: "region", action: "cutroomRegion", icon: MagnifyingGlassPlus },
  ],
  [
    { mode: "draw", action: "cutroomDraw", icon: PencilSimple },
    { mode: "comment", action: "cutroomComment", icon: ChatCircle },
  ],
] as const;
type Tool = (typeof groups)[number][number];

/** A tooltip asked for this soon after the last one closed opens at once. */
const TOOLTIP_REOPEN = 300;

/**
 * Icon buttons named by a tooltip. The first tooltip waits --delay-tooltip, so a pointer
 * passing by shows nothing; once one is up, or just after, the next opens at once.
 */
export function ToolButtons({
  mode,
  onMode,
}: {
  mode: EditorMode;
  onMode(mode: Tool["mode"]): void;
}) {
  const tip = useRef<HTMLSpanElement>(null);
  const timer = useRef<number>(undefined);
  const closed = useRef(-Infinity);
  const [shown, setShown] = useState<{
    tool: Tool;
    left: number;
    top: number;
    /** The trigger's centre, so the tooltip grows out of it. */
    origin: number;
  } | null>(null);
  useEffect(() => {
    if (shown) tip.current?.showPopover();
    else tip.current?.hidePopover();
  }, [shown]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const show = (tool: Tool, button: HTMLElement, wait: boolean) => {
    window.clearTimeout(timer.current);
    const place = () => {
      const box = button.getBoundingClientRect();
      setShown({
        tool,
        left: box.left,
        top: box.bottom + 4,
        origin: box.width / 2,
      });
    };
    if (!wait || performance.now() - closed.current < TOOLTIP_REOPEN)
      return place();
    const delay = getComputedStyle(document.documentElement).getPropertyValue(
      "--delay-tooltip",
    );
    timer.current = window.setTimeout(place, cssMilliseconds(delay) || 500);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    setShown(null);
  };
  // Only a pointer moving on opens the next tooltip at once; a press is not that.
  const hide = () => {
    if (shown) closed.current = performance.now();
    close();
  };
  return (
    <div className="edit-tool-group" onPointerLeave={hide}>
      {groups.map((group, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="edit-separator" />}
          {group.map((tool) => (
            <button
              key={tool.mode}
              className="edit-tool"
              aria-label={`${keymap[tool.action].label} ${keymap[tool.action].keys[0]}`}
              aria-pressed={mode === tool.mode}
              onClick={() => onMode(tool.mode)}
              onPointerEnter={(event) =>
                show(tool, event.currentTarget, shown === null)
              }
              onPointerDown={close}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible"))
                  show(tool, event.currentTarget, false);
              }}
              onBlur={hide}
            >
              <tool.icon
                size={16}
                weight={mode === tool.mode ? "fill" : "regular"}
              />
            </button>
          ))}
        </Fragment>
      ))}
      {/* The button's own name already says this; the tooltip is for sighted pointer users. */}
      <span
        ref={tip}
        popover="manual"
        aria-hidden="true"
        className="edit-tooltip"
        style={
          shown
            ? {
                left: shown.left,
                top: shown.top,
                transformOrigin: `${shown.origin}px -4px`,
              }
            : undefined
        }
      >
        {shown && (
          <>
            {keymap[shown.tool.action].label}
            <kbd>{keymap[shown.tool.action].keys[0]}</kbd>
          </>
        )}
      </span>
    </div>
  );
}
