import {
  BLEND_MODES,
  BLEND_NAMES,
} from "../../../shared/timeline/elementStyle";
import type { BlendMode } from "../../../shared/timeline/elementStyle";
import { SelectMenu } from "../../components/SelectMenu";
import { Row } from "./TitleSection";

/** Composite's Blend row: how a clip, or a part of one, mixes with the picture beneath it. */
export function BlendRow({
  value,
  disabled,
  onChange,
}: {
  value: BlendMode | undefined;
  disabled: boolean;
  onChange(value: BlendMode | null): void;
}) {
  return (
    <Row label="Blend">
      <SelectMenu
        label="Blend"
        value={value ?? "normal"}
        disabled={disabled}
        options={[
          { value: "normal", label: "Normal" },
          ...BLEND_NAMES.map((value) => ({
            value,
            label: BLEND_MODES[value].label,
          })),
        ]}
        onChange={(value) => onChange(value === "normal" ? null : value)}
      />
    </Row>
  );
}
