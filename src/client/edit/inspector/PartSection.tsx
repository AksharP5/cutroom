import { useState } from "react";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import type { ClipPart } from "../../../shared/layerText";
import {
  editStyle,
  styleDeclarations,
} from "../../../shared/timeline/elementStyle";
import type {
  ElementStyle,
  ElementStyleEdit,
} from "../../../shared/timeline/elementStyle";
import type { Fps } from "../../../shared/timeline/schema";
import { selectPart } from "../parts";
import type { ClipParts } from "../parts";
import {
  commitLookPreview,
  commitTextPreview,
  previewLook,
  previewText,
} from "../preview";
import { BlendRow } from "./BlendRow";
import { StyleSection } from "./StyleSection";
import { TextField } from "./TextField";
import { ValueField } from "./ValueField";

const SHOWN = 8;

function kindOf({ tag, text }: ClipPart) {
  if (text !== null) return "Text";
  if (tag === "img") return "Image";
  if (tag === "video") return "Video";
  if (tag === "svg" || tag === "canvas") return "Drawing";
  return "Box";
}

/** The elements inside a graphic, in source order, so one that something covers can be picked too. */
export function PartsList({
  clipId,
  parts,
}: {
  clipId: string;
  parts: readonly ClipPart[];
}) {
  const [showAll, setShowAll] = useState(false);
  if (!parts.length) return null;
  const shown = showAll ? parts : parts.slice(0, SHOWN);
  return (
    <section
      className="inspector-section inspector-motion inspector-parts"
      aria-label="Parts"
    >
      <h3>
        Parts <span className="inspector-count">{parts.length}</span>
      </h3>
      <ol className="inspector-markers">
        {shown.map((part) => (
          <li key={part.id}>
            <button
              type="button"
              style={{ "--part-depth": Math.min(part.depth, 6) }}
              onClick={() => selectPart(clipId, part.id)}
            >
              <span>{part.name}</span>
              <small>{kindOf(part)}</small>
            </button>
          </li>
        ))}
      </ol>
      {shown.length < parts.length && (
        <button
          type="button"
          className="text-button quiet"
          onClick={() => setShowAll(true)}
        >
          Show all {parts.length}
        </button>
      )}
    </section>
  );
}

/** The inline CSS a style change writes, as its live draft. */
function declarationsOf(style: ElementStyle, change: ElementStyleEdit) {
  const before: Record<string, string | null> = styleDeclarations(style);
  return Object.fromEntries(
    Object.entries(styleDeclarations(editStyle(style, change))).filter(
      ([property, value]) => value !== before[property],
    ),
  );
}

/** One element inside a graphic: its words, its look and how it mixes. */
export function PartSection({
  projectId,
  clipId,
  clipName,
  partId,
  parts: { snapshot, error, retry, codeBusy, save },
  fps,
  fonts,
  textOpen,
  onTextToggle,
}: {
  projectId: string;
  clipId: string;
  clipName: string;
  partId: string;
  parts: ClipParts;
  fps: Fps;
  fonts: readonly string[];
  textOpen: boolean;
  onTextToggle(open: boolean): void;
}) {
  const [styleOpen, setStyleOpen] = useState(true);
  const [compositeOpen, setCompositeOpen] = useState(true);
  const part = snapshot?.parts.find(({ id }) => id === partId);
  const blocked = snapshot?.locked
    ? "This graphic is on a locked track."
    : codeBusy
      ? "Save or discard Source changes before editing this graphic."
      : undefined;
  const disabled = blocked !== undefined;
  const kind = part && kindOf(part);
  const draft = (style: Parameters<typeof previewLook>[2]) =>
    previewLook(clipId, partId, style);
  const setStyle = (change: ElementStyleEdit) => {
    if (!part) return;
    draft(declarationsOf(part.style, change));
    void commitLookPreview(() => save(partId, { style: change }));
  };
  const setOpacity = (opacity: number | null) => {
    draft({ opacity: opacity === null ? null : String(opacity) });
    void commitLookPreview(() => save(partId, { opacity }));
  };
  const key = `${clipId}:${partId}`;
  return (
    <div className="inspector-content">
      <div
        className="inspector-clip"
        data-kind={
          kind === "Image" || kind === "Video" ? kind.toLowerCase() : undefined
        }
      >
        <strong title={part?.name}>{part?.name}</strong>
        <span>{kind}</span>
        <button
          type="button"
          className="text-button inspector-clip-action inspector-part-back"
          aria-label={`Back to ${clipName}`}
          data-tip="Back to the clip"
          data-tip-keys="Esc"
          onClick={() => selectPart(clipId, null)}
        >
          <CaretLeft size={12} aria-hidden />
          <span>{clipName}</span>
        </button>
      </div>
      {error && (
        <p className="inspector-warning" role="status">
          {error}{" "}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </p>
      )}
      {part && blocked && (
        <p className="inspector-warning inspector-part-blocked" role="note">
          {blocked}
        </p>
      )}
      {part && part.text !== null && (
        <details
          open={textOpen}
          onToggle={(event) => onTextToggle(event.currentTarget.open)}
          className="inspector-section"
        >
          <summary>
            <CaretRight size={10} aria-hidden />
            Text
          </summary>
          <TextField
            key={key}
            value={part.text}
            disabled={disabled}
            reason={part.reason ?? undefined}
            onDraft={(text) => previewText(clipId, text, partId)}
            onCommit={(text) =>
              void commitTextPreview(() => save(partId, { text }))
            }
          />
        </details>
      )}
      {part && (
        <>
          <StyleSection
            projectId={projectId}
            clip={{
              id: key,
              kind:
                kind === "Image"
                  ? "image"
                  : kind === "Video"
                    ? "video"
                    : "element",
              text: part.text,
              style: part.style,
            }}
            fps={fps}
            fonts={fonts}
            disabled={disabled}
            open={styleOpen}
            onToggle={setStyleOpen}
            onEdit={setStyle}
            onDraft={(change) =>
              draft(change && declarationsOf(part.style, change))
            }
          />
          <details
            open={compositeOpen}
            onToggle={(event) => setCompositeOpen(event.currentTarget.open)}
            className="inspector-section"
          >
            <summary>
              <CaretRight size={10} aria-hidden />
              Composite
            </summary>
            <ValueField
              key={`${key}:opacity`}
              label="Opacity"
              value={part.opacity}
              initial={null}
              unit="percent"
              allowAuto
              max={1}
              bounded
              half
              fps={fps}
              disabled={disabled}
              onReset={() => setOpacity(null)}
              onPreview={(opacity) => draft({ opacity: String(opacity) })}
              onCancel={() => draft(null)}
              onCommit={setOpacity}
            />
            <BlendRow
              value={part.style.blend}
              disabled={disabled}
              onChange={(blend) => setStyle({ blend })}
            />
          </details>
        </>
      )}
    </div>
  );
}
