import { useEffect, useRef, useState } from "react";
import { Trash, X } from "@phosphor-icons/react";
import type { Marker } from "../../shared/timeline/schema";
import "./markers.css";

// Keep the engine's stored colour names; the design maps these to a quieter palette.
const colors = [
  ["blue", "Grey", "--marker-grey"],
  ["green", "Green", "--marker-green"],
  ["purple", "Violet", "--marker-violet"],
  ["pink", "Rose", "--marker-rose"],
  // The stored key stays "yellow", so no project changes; it shows as teal.
  ["yellow", "Teal", "--marker-teal"],
] as const satisfies readonly (readonly [Marker["color"], string, string])[];

export function markerColor(color: Marker["color"]) {
  const key = color === "cyan" ? "blue" : color === "red" ? "pink" : color;
  return colors.find(([value]) => value === key)!;
}

export function MarkerEditor({
  marker,
  latestName,
  onReload,
  anchor,
  onClose,
  onSave,
  onDelete,
}: {
  marker: Marker;
  latestName: string;
  onReload(): void;
  anchor: { x: number; y: number };
  onClose(): void;
  /** Only the fields this editor changed; the rest stay as the marker now is. */
  onSave(changes: Partial<Pick<Marker, "name" | "color">>): Promise<boolean>;
  onDelete(): Promise<boolean>;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(marker.name);
  const [color, setColor] = useState(marker.color);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const opener = document.activeElement;
    popover.current?.showPopover();
    field.current?.focus();
    field.current?.select();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    // Tab can leave this nonmodal popover. Escape still belongs to its open editor.
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("keydown", escape, true);
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  const renamed = !saving && latestName !== marker.name;

  async function save(remove = false) {
    if (saving || renamed) return;
    if (!remove && name === marker.name && color === marker.color) {
      onClose();
      return;
    }
    setSaving(true);
    const accepted = remove
      ? await onDelete()
      : await onSave({
          ...(name !== marker.name && { name }),
          ...(color !== marker.color && { color }),
        });
    if (accepted) onClose();
    else setSaving(false);
  }

  return (
    <div
      ref={popover}
      popover="auto"
      className="marker-editor"
      role="dialog"
      aria-label="Edit marker"
      style={{
        "--marker-editor-x": `${anchor.x}px`,
        "--marker-editor-y": `${anchor.y}px`,
      }}
      onToggle={(event) => {
        if (event.newState === "closed") onClose();
      }}
      onKeyDown={(event) => {
        // Keys pressed in the editor are for the editor: Space picks a colour, never plays.
        event.stopPropagation();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="marker-editor-heading">
          <label htmlFor="marker-name">Marker name</label>
          <button
            type="button"
            className="icon-button"
            aria-label="Close marker"
            onClick={onClose}
          >
            <X />
          </button>
        </div>
        <input
          id="marker-name"
          ref={field}
          value={name}
          readOnly={renamed || saving}
          maxLength={500}
          onChange={(event) => setName(event.target.value)}
        />
        {renamed ? (
          <div className="marker-conflict">
            <span role="status" title={latestName}>
              {latestName ? `Renamed to “${latestName}”` : "Name cleared"}
            </span>
            <button type="button" className="text-button" onClick={onReload}>
              Load latest
            </button>
          </div>
        ) : (
          <div
            className="marker-colors"
            role="group"
            aria-label="Marker colour"
          >
            {colors.map(([value, label, token]) => (
              <button
                key={value}
                type="button"
                aria-label={label}
                disabled={saving}
                data-tip={label}
                aria-pressed={markerColor(color)[0] === value}
                style={{ "--marker": `var(${token})` }}
                onClick={() => setColor(value)}
              />
            ))}
          </div>
        )}
        <div className="marker-editor-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Delete marker"
            disabled={saving || renamed}
            onClick={() => void save(true)}
          >
            <Trash />
          </button>
          <button className="secondary-button" disabled={saving || renamed}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
