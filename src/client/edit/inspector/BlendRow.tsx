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
  mixed = false,
  disabled,
  onChange,
}: {
  value: BlendMode | undefined;
  /** Several clips blend in different ways: choosing one sets them all. */
  mixed?: boolean;
  disabled: boolean;
  onChange(value: BlendMode | null): void;
}) {
  return (
    <Row label="Blend">
      <SelectMenu
        label="Blend"
        value={mixed ? "" : (value ?? "normal")}
        placeholder="Mixed"
        disabled={disabled}
        options={[
          { value: "normal" as const, label: "Normal" },
          ...BLEND_NAMES.map((value) => ({
            value,
            label: BLEND_MODES[value].label,
          })),
        ]}
        onChange={(value) =>
          onChange(value === "normal" || value === "" ? null : value)
        }
      />
    </Row>
  );
}
