import {
  BLEND_MODES,
  BLEND_NAMES,
} from "../../../shared/timeline/elementStyle";
import type { Clip } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { editTimeline } from "../timeline";
import { Row } from "./TitleSection";

/** Composite's Blend row: how the clip mixes with the picture on the tracks beneath it. */
export function BlendRow({
  projectId,
  clip,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  disabled: boolean;
}) {
  return (
    <Row label="Blend">
      <SelectMenu
        label="Blend"
        value={clip.style.blend ?? "normal"}
        disabled={disabled}
        options={[
          { value: "normal", label: "Normal" },
          ...BLEND_NAMES.map((value) => ({
            value,
            label: BLEND_MODES[value].label,
          })),
        ]}
        onChange={(value) =>
          void editTimeline(projectId, "Edit blend mode", () => [
            {
              type: "setClip",
              clipId: clip.id,
              style: { blend: value === "normal" ? null : value },
            },
          ])
        }
      />
    </Row>
  );
}
