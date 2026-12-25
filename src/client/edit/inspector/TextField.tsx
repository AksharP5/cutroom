import { useEffect, useId, useRef, useState } from "react";
import { canonicalText } from "../../../shared/timeline/schema";
import { showToast } from "../../workspace";

/**
 * A text clip's words. Enter or leaving the field commits one edit, Shift+Enter breaks the line,
 * and Escape puts the saved words back. `reason` says why the words cannot be edited here.
 * `onDraft` hears the words as they are typed, and null when the saved ones stand.
 */
export function TextField({
  label = "Text",
  value,
  disabled = false,
  reason,
  onDraft,
  onCommit,
}: {
  label?: string;
  value: string;
  disabled?: boolean;
  reason?: string;
  onDraft?(text: string | null): void;
  onCommit(text: string): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const shown = draft ?? value;
  const discard = useRef<(() => void) | null>(null);
  discard.current = draft === null ? null : () => onDraft?.(null);
  useEffect(() => () => discard.current?.(), []);
  return (
    <div className="inspector-text">
      <textarea
        aria-label={label}
        aria-describedby={reason ? `${id}-reason` : undefined}
        rows={Math.min(4, shown.split("\n").length)}
        disabled={disabled || Boolean(reason)}
        value={shown}
        onChange={(event) => {
          setDraft(event.target.value);
          onDraft?.(canonicalText(event.target.value));
        }}
        onBlur={() => {
          const kept = cancelled.current;
          cancelled.current = false;
          setDraft(null);
          if (draft === null) return;
          const text = kept ? value : canonicalText(draft);
          if (!text) showToast("Text cannot be empty.");
          if (text && text !== value) onCommit(text);
          else onDraft?.(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") event.stopPropagation();
          if (
            event.key === "Escape" ||
            (event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing)
          ) {
            event.preventDefault();
            cancelled.current = event.key === "Escape";
            // Leaving the field returns Space, undo and the other shortcuts to the editor.
            event.currentTarget.blur();
          }
        }}
      />
      {reason && (
        <small id={`${id}-reason`} className="inspector-field-hint">
          {reason}
        </small>
      )}
    </div>
  );
}
