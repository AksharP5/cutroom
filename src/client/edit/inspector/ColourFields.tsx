import { AlphaColourFields } from "./TitleSection";

/** A colour and its opacity. Opaque values drop their alpha. */
export function ColourFields({
  label,
  value,
  unset = false,
  disabled,
  onCommit,
  onPreview,
}: {
  label: string;
  value: string;
  /** The page's colour, not one the clip sets. */
  unset?: boolean;
  disabled: boolean;
  onCommit(value: string): void;
  onPreview?(value: string | null): void;
}) {
  return (
    <div className="inspector-colour" data-unset={unset || undefined}>
      <AlphaColourFields
        label={label}
        value={value.length === 7 ? `${value}ff` : value}
        disabled={disabled}
        onCommit={(next) =>
          onCommit(next.endsWith("ff") ? next.slice(0, 7) : next)
        }
        onPreview={onPreview}
      />
    </div>
  );
}
