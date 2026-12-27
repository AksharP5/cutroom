import { useState } from "react";
import type { ReactNode } from "react";
import { SelectMenu } from "../../components/SelectMenu";
import type { ClipParts } from "../parts";
import { commitTextPreview, previewText } from "../preview";
import { TextField } from "./TextField";

export function LayerTextFields({
  clipId,
  parts: { snapshot, error, retry, codeBusy, save },
  disabled,
  fallback,
}: {
  clipId: string;
  parts: ClipParts;
  disabled?: boolean;
  fallback: ReactNode;
}) {
  const [layerId, setLayerId] = useState<string>();
  const layer =
    snapshot?.layers.find(({ id }) => id === layerId) ??
    snapshot?.layers.find(({ reason }) => !reason) ??
    snapshot?.layers[0];
  if (error)
    return (
      <>
        {fallback}
        <p className="inspector-warning" role="status">
          {error}{" "}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </p>
      </>
    );
  if (!snapshot || !layer) return fallback;

  const reason =
    layer.reason ??
    (disabled || snapshot.locked
      ? "This graphic is on a locked track."
      : codeBusy
        ? "Save or discard Source changes before editing layer text."
        : undefined);
  return (
    <div className="inspector-layer-text">
      <div className="inspector-field">
        <span className="inspector-label">Layer</span>
        <div className="inspector-value">
          <SelectMenu
            label="Text layer"
            value={layer.id}
            options={snapshot.layers.map(({ id }) => ({
              value: id,
              label: id,
            }))}
            onChange={setLayerId}
          />
        </div>
      </div>
      <TextField
        key={layer.id}
        label="Layer text"
        value={layer.text}
        reason={reason}
        onDraft={(text) => previewText(clipId, text, layer.id)}
        onCommit={(text) =>
          void commitTextPreview(() => save(layer.id, { text }))
        }
      />
    </div>
  );
}
