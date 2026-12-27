import { Repeat } from "@phosphor-icons/react";
import { IMAGE_FITS } from "../../../shared/timeline/elementStyle";
import type { ImageFill } from "../../../shared/timeline/elementStyle";
import type { Fps } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { ImageVariableMenu } from "../ImageVariableMenu";
import { useTimeline } from "../timeline";
import { FIT_LABELS } from "./StyleSection";
import { Row } from "./TitleSection";
import { FieldRow, ValueCell } from "./ValueField";

const DEFAULT_IMAGE = { fit: "cover", x: 50, y: 50, repeat: false } as const;

/** An image fill: which project image, how it fits the box and where it sits in it. */
export function ImageRows({
  value,
  fps,
  disabled,
  onEdit,
  onDraft,
}: {
  /** Undefined until an image is chosen. */
  value: ImageFill | undefined;
  fps: Fps;
  disabled: boolean;
  onEdit(value: ImageFill): void;
  /** Hears a value while it is dragged or stepped, and null when the saved one stands. */
  onDraft?(value: ImageFill | null): void;
}) {
  const composition = useTimeline((state) => state.composition);
  return (
    <>
      <Row label="Image">
        <ImageVariableMenu
          label="Fill image"
          value={value?.src ?? ""}
          composition={composition}
          disabled={disabled}
          onChange={(src) => onEdit({ ...DEFAULT_IMAGE, ...value, src })}
        />
      </Row>
      {value && (
        <Row label="Fit">
          <SelectMenu
            label="Fill fit"
            value={value.fit}
            disabled={disabled}
            options={IMAGE_FITS.map((fit) => ({
              value: fit,
              label: FIT_LABELS[fit],
            }))}
            onChange={(fit) => onEdit({ ...value, fit })}
          />
          <div className="inspector-segments">
            <button
              type="button"
              aria-label="Repeat image"
              aria-pressed={value.repeat}
              data-tip="Repeat across the box"
              disabled={disabled}
              onClick={() => onEdit({ ...value, repeat: !value.repeat })}
            >
              <Repeat size={14} aria-hidden />
            </button>
          </div>
        </Row>
      )}
      {value && value.fit !== "fill" && (
        <FieldRow
          label="Position"
          disabled={disabled}
          onReset={() => onEdit({ ...value, x: 50, y: 50 })}
        >
          {(["x", "y"] as const).map((axis) => (
            <ValueCell
              key={axis}
              axis={axis.toUpperCase()}
              label={`Image ${axis.toUpperCase()}`}
              value={value[axis] / 100}
              unit="percent"
              max={1}
              fps={fps}
              disabled={disabled}
              tip={
                axis === "x"
                  ? "0% lines up the left edges, 100% the right."
                  : "0% lines up the top edges, 100% the bottom."
              }
              onCommit={(next) => {
                if (next !== null)
                  onEdit({ ...value, [axis]: Number((next * 100).toFixed(2)) });
              }}
              {...(onDraft && {
                onPreview: (next: number) =>
                  onDraft({ ...value, [axis]: next * 100 }),
                onCancel: () => onDraft(null),
              })}
            />
          ))}
        </FieldRow>
      )}
    </>
  );
}
