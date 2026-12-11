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

/** Tools that act on the timeline, for the bar beside it. */
export const timelineTools = [
  { mode: "select", action: "editPointer", icon: Cursor },
  { mode: "trim", action: "editTrim", icon: SplitHorizontal },
  { mode: "blade", action: "editBlade", icon: Knife },
] as const;

/** Tools that act on the picture. Armed, one shows after Blade, so it is never armed unseen. */
export const pictureTools = [
  { mode: "draw", action: "cutroomDraw", icon: PencilSimple },
  { mode: "comment", action: "cutroomComment", icon: ChatCircle },
  { mode: "region", action: "cutroomRegion", icon: MagnifyingGlassPlus },
] as const;

type Tool = (typeof timelineTools)[number] | (typeof pictureTools)[number];

/**
 * Icon buttons named by the tooltip. Every group shares one mode, so one tool is armed on screen
 * at a time.
 */
export function ToolButtons({
  tools,
  mode,
  onMode,
}: {
  tools: readonly Tool[];
  mode: EditorMode;
  onMode(mode: Tool["mode"]): void;
}) {
  return (
    <div className="edit-tool-group">
      {tools.map((tool) => (
        <button
          key={tool.mode}
          className="edit-tool"
          data-mode={tool.mode}
          aria-label={`${keymap[tool.action].label} ${keymap[tool.action].keys[0]}`}
          aria-pressed={mode === tool.mode}
          data-tip={keymap[tool.action].label}
          data-tip-keys={keymap[tool.action].keys[0]}
          onClick={() => onMode(tool.mode)}
        >
          <tool.icon weight={mode === tool.mode ? "fill" : "regular"} />
        </button>
      ))}
    </div>
  );
}
