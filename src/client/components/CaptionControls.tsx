import { Fragment, useMemo, useState } from "react";
import {
  CaretDown,
  ClosedCaptioning,
  DownloadSimple,
} from "@phosphor-icons/react";
import { z } from "zod";
import {
  CAPTION_STYLES,
  CAPTION_WORD_TRANSFORM_DEFAULTS,
  CaptionWordTransformSchema,
  CAPTION_STYLE_LABELS,
  MAX_CAPTION_WORDS,
  captionPaint,
  CaptionsViewSchema,
  SubtitleFormatSchema,
  handEditsText,
} from "../../shared/captions";
import type {
  CaptionLayout,
  CaptionWordTransform,
  CaptionsEdit,
  CaptionsView,
  SubtitleFormat,
} from "../../shared/captions";
import type { TranscriptView } from "../../shared/project";
import { joinWords } from "../../shared/joinWords";
import { frameTime } from "../../shared/timeline/time";
import { useTransport } from "../edit/transport";
import { previewCaption } from "../edit/preview";
import { ValueCell } from "../edit/inspector/ValueField";
import { ColourSwatch } from "../edit/inspector/TitleSection";
import { CaptionDrag } from "./CaptionDrag";
import { MenuButton } from "./MenuButton";
import { SelectMenu } from "./SelectMenu";
import { api, json } from "../api";
import { FontMenu } from "../edit/inspector/FontMenu";

export const CaptionsListSchema = z.object({
  captions: z.array(CaptionsViewSchema),
});
const ExportSchema = z.object({
  format: SubtitleFormatSchema,
  filename: z.string(),
  text: z.string(),
});
const lineLengths = [
  { value: "auto", label: "Auto" },
  ...Array.from({ length: MAX_CAPTION_WORDS }, (_, i) => ({
    value: String(i + 1),
    label: String(i + 1),
  })),
];

/** Sends one captions edit; the server answers with the captions as they now are. */
export const editCaptions = (projectId: string, edit: CaptionsEdit) =>
  api(
    `/projects/${projectId}/captions`,
    CaptionsViewSchema,
    json("POST", edit),
  );

/** Says captions are out of date, with the button that lays them out again. */
export function StaleCaptions({
  projectId,
  captions,
  disabled,
  run,
}: {
  projectId: string;
  captions: readonly CaptionsView[];
  disabled: boolean;
  run(action: () => Promise<void>): void;
}) {
  const handEdits = [
    ...new Set(captions.flatMap(({ handEdits }) => handEdits)),
  ];
  return (
    <p className="script-captions-stale">
      {handEdits.length
        ? `These captions were edited by hand and no longer match the footage. Updating replaces their ${handEditsText(handEdits)}.`
        : "These captions don't match the footage or picture size."}
      <button
        type="button"
        className="text-button"
        disabled={disabled}
        onClick={() =>
          run(async () => {
            for (const { transcriptId, handEdits } of captions)
              await editCaptions(projectId, {
                action: "generate",
                transcriptId,
                replaceHandEdits: handEdits.length > 0,
              });
          })
        }
      >
        Update captions
      </button>
    </p>
  );
}

async function download(
  projectId: string,
  transcriptId: string,
  format: SubtitleFormat,
) {
  const file = await api(
    `/projects/${projectId}/captions/${encodeURIComponent(transcriptId)}/export?format=${format}`,
    ExportSchema,
  );
  const url = URL.createObjectURL(
    new Blob([file.text], {
      type: format === "vtt" ? "text/vtt" : "application/x-subrip",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** Add, restyle, change the font of, update and export one transcript's captions. */
export function CaptionControls({
  projectId,
  transcriptId,
  captions,
  words,
  onSeek,
  visible,
  busy,
  pendingLayout,
  onLayout,
  run,
}: {
  projectId: string;
  transcriptId: string;
  captions: CaptionsView | undefined;
  words: TranscriptView["words"];
  onSeek: (word: TranscriptView["words"][number]) => void;
  visible: boolean;
  busy: boolean;
  pendingLayout: CaptionLayout | undefined;
  onLayout: (change: CaptionLayout) => void;
  /** Runs an action with the panel's busy state and error line. */
  run: (action: () => Promise<unknown>, changesProject?: boolean) => void;
}) {
  const [open, setOpen] = useState(
    () => localStorage.getItem("cutroom:caption-layout") === "true",
  );
  const [position, setPosition] = useState<number | null>(null);
  if (!captions)
    return (
      <div className="script-captions">
        <button
          className="text-button"
          disabled={busy}
          onClick={() =>
            run(() =>
              editCaptions(projectId, { action: "generate", transcriptId }),
            )
          }
        >
          <ClosedCaptioning size={14} />
          Add captions
        </button>
      </div>
    );
  const layout = { ...captions.layout, ...pendingLayout };
  const disabled = (busy && !pendingLayout) || captions.handEdits.length > 0;
  const cancel = () => {
    setPosition(null);
    previewCaption(transcriptId, null, null);
  };
  const { fps } = useTransport.getState();
  return (
    <div className="script-captions" aria-label="Captions">
      <span className="field-label">Captions</span>
      <SelectMenu
        label="Caption style"
        value={captions.style}
        disabled={busy}
        options={CAPTION_STYLES.map((style) => ({
          value: style,
          label: CAPTION_STYLE_LABELS[style],
        }))}
        onChange={(style) =>
          run(() =>
            editCaptions(projectId, { action: "style", transcriptId, style }),
          )
        }
      />
      <FontMenu
        projectId={projectId}
        value={captions.font}
        fonts={captions.fonts}
        unset="Auto"
        disabled={busy}
        onChange={(font) =>
          run(() =>
            editCaptions(projectId, { action: "font", transcriptId, font }),
          )
        }
      />
      <button
        className="text-button caption-layout-toggle"
        aria-expanded={open}
        data-tip="Caption position, size, colours and line breaks"
        onClick={() => {
          localStorage.setItem("cutroom:caption-layout", String(!open));
          setOpen(!open);
        }}
      >
        Layout <CaretDown size={11} />
      </button>
      <MenuButton
        className="icon-button script-captions-export"
        label="Export captions"
        name="Export captions"
        tip="Export captions"
        end
        items={() =>
          (["srt", "vtt"] as const).map((format) => ({
            label: format.toUpperCase(),
            disabled: busy,
            run: () =>
              run(() => download(projectId, transcriptId, format), false),
          }))
        }
      >
        <DownloadSimple size={14} />
      </MenuButton>
      {open && visible && (
        <>
          <div className="inspector-field caption-layout">
            <ValueCell
              axis="Position"
              label="Caption position"
              tip="Distance from the bottom of the picture. Drag Position or the caption to move it."
              value={layout.bottom / 100}
              live={(position ?? layout.bottom) / 100}
              unit="percent"
              fps={fps}
              max={0.95}
              step={0.1}
              disabled={disabled}
              onPreview={(value) =>
                previewCaption(transcriptId, value * 100, layout.fontSize)
              }
              onCancel={cancel}
              onCommit={(value) =>
                value !== null &&
                onLayout({ bottom: Number((value * 100).toFixed(4)) })
              }
            />
            <ValueCell
              axis="Size"
              label="Caption font size"
              tip="Font size in picture pixels. Drag Size or use Up and Down."
              value={layout.fontSize}
              unit="pixels"
              fps={fps}
              min={1}
              max={1000}
              disabled={disabled}
              onPreview={(value) =>
                previewCaption(transcriptId, layout.bottom, value)
              }
              onCancel={cancel}
              onCommit={(value) =>
                value !== null && onLayout({ fontSize: value })
              }
            />
            <button
              className="text-button"
              aria-pressed={layout.hold}
              data-tip="Hold each line until the next starts"
              disabled={disabled}
              onClick={() => onLayout({ hold: !layout.hold })}
            >
              Hold
            </button>
          </div>
          <div className="caption-appearance">
            {(["textColor", "highlightColor"] as const).map((key) => {
              const label = key === "textColor" ? "Text" : "Highlight";
              const plain =
                key === "highlightColor" && captions.style === "plain";
              return (
                <label
                  key={key}
                  data-tip={
                    plain
                      ? "Choose Karaoke or Word highlight to highlight the spoken word"
                      : `${label} colour ${layout[key]}`
                  }
                >
                  {label}
                  <ColourSwatch
                    label={`Caption ${label.toLowerCase()} colour`}
                    value={layout[key]}
                    disabled={disabled || plain}
                    onPreview={(hex) =>
                      hex === null
                        ? cancel()
                        : previewCaption(
                            transcriptId,
                            layout.bottom,
                            layout.fontSize,
                            captionPaint(captions.style, {
                              ...layout,
                              [key]: hex,
                            }),
                          )
                    }
                    onCommit={(hex) => onLayout({ [key]: hex })}
                  />
                </label>
              );
            })}
            <span data-tip="Maximum words in automatic lines. Keeps your splits and joins.">
              Words per line
              <SelectMenu
                label="Words per line"
                value={layout.wordsPerLine?.toString() ?? "auto"}
                disabled={disabled}
                options={lineLengths}
                onChange={(length) =>
                  onLayout({
                    wordsPerLine: length === "auto" ? null : Number(length),
                  })
                }
              />
            </span>
          </div>
          <CaptionLines
            lines={layout.lines}
            edits={captions.edits}
            words={words}
            onSeek={onSeek}
            disabled={disabled}
            update={onLayout}
          />
          {!disabled && (
            <CaptionDrag
              transcriptId={transcriptId}
              sourceFile={captions.sourceFile}
              layout={layout}
              onMove={setPosition}
              onCommit={(bottom) => onLayout({ bottom })}
            />
          )}
        </>
      )}
      {captions.stale && (
        <StaleCaptions
          projectId={projectId}
          captions={[captions]}
          disabled={busy}
          run={run}
        />
      )}
    </div>
  );
}

function CaptionLines({
  lines,
  edits,
  words,
  onSeek,
  disabled,
  update,
}: {
  lines: CaptionsView["layout"]["lines"];
  edits: CaptionsView["edits"];
  words: TranscriptView["words"];
  onSeek: (word: TranscriptView["words"][number]) => void;
  disabled: boolean;
  update: (change: CaptionLayout) => void;
}) {
  const byId = useMemo(() => {
    const plays = new Map<string, typeof words>();
    for (const word of words) {
      const play = plays.get(word.id);
      if (play) play.push(word);
      else plays.set(word.id, [word]);
    }
    return plays;
  }, [words]);
  const shown = useMemo(() => {
    const joined = new Map<string, string | undefined>();
    let to: string | undefined;
    for (const { id } of words)
      if (edits[id] !== "") to = id;
      else if (!joined.has(id)) joined.set(id, to);
    let last: string | undefined;
    let reached = -Infinity;
    return lines.flatMap((ids, index) => {
      const placed = ids.flatMap((id, at) => {
        // A word with no text of its own shows as part of the one before it, when that plays.
        if (joined.has(id) && joined.get(id) === last) return [];
        const plays = (byId.get(id) ?? [])
          .filter(({ cut, timelineStart }) => !cut && timelineStart !== null)
          .sort((a, b) => a.timelineStart! - b.timelineStart!);
        // Lines run in time, so a word that plays twice is at its next place.
        const word =
          plays.find((play) => play.timelineStart! >= reached) ?? plays[0];
        if (!word) return [];
        last = id;
        reached = word.timelineStart!;
        return [{ at, word }];
      });
      return placed.length
        ? [{ index, placed, start: placed[0]!.word.timelineStart! }]
        : [];
    });
  }, [byId, edits, lines, words]);
  const active = useTransport(({ frame, fps }) => {
    const time = frameTime(frame, fps);
    let low = 0;
    let high = shown.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (shown[middle]!.start <= time) low = middle + 1;
      else high = middle;
    }
    return Math.max(0, low - 1);
  });
  const selected = shown[active];
  if (!selected) return null;
  const previous = shown[active - 1];
  const split = (at: number) => {
    const revised = lines.slice();
    const line = lines[selected.index]!;
    revised.splice(selected.index, 1, line.slice(0, at), line.slice(at));
    update({ lines: revised });
  };
  const join = () => {
    if (!previous) return;
    const revised = lines.slice();
    revised.splice(previous.index, 2, [
      ...lines[previous.index]!,
      ...lines[selected.index]!,
    ]);
    update({ lines: revised });
  };
  return (
    <div className="caption-lines">
      <div className="caption-line" dir="auto">
        {selected.placed.map(({ word, at }, index) => {
          const text = edits[word.id] || word.text;
          return (
            <Fragment key={word.id}>
              {index > 0 && (
                <button
                  className="caption-break"
                  disabled={disabled}
                  data-tip={`Split before “${text}”`}
                  aria-label={`Split before ${text}`}
                  onClick={() => split(at)}
                />
              )}
              <button
                className="caption-seek"
                data-tip={`Go to “${text}”`}
                onClick={() => onSeek(word)}
              >
                {text}
              </button>
            </Fragment>
          );
        })}
      </div>
      <button
        className="text-button"
        data-tip={
          previous
            ? `Join with “${joinWords(previous.placed.map(({ word }) => ({ id: word.id, text: edits[word.id] || word.text })))}”`
            : "First caption"
        }
        disabled={
          !previous ||
          previous.index + 1 !== selected.index ||
          disabled ||
          lines[previous.index]!.length + lines[selected.index]!.length > 100
        }
        onClick={join}
      >
        Join previous
      </button>
    </div>
  );
}

const wordFields = [
  {
    key: "x",
    label: "X",
    description: "Caption X position",
    unit: "px",
    factor: 1,
  },
  {
    key: "y",
    label: "Y",
    description: "Caption Y position",
    unit: "px",
    factor: 1,
  },
  {
    key: "scale",
    label: "Scale",
    description: "Caption scale",
    unit: "%",
    factor: 100,
  },
  {
    key: "rotation",
    label: "Angle",
    description: "Caption rotation",
    unit: "°",
    factor: 1,
  },
] as const;

export function CaptionTransformFields({
  captions,
  wordIds,
  busy,
  onApply,
  onCancel,
}: {
  captions: CaptionsView;
  wordIds: readonly string[];
  busy: boolean;
  onApply: (transform: CaptionWordTransform | null) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<
    Partial<Record<keyof CaptionWordTransform, string>>
  >({});
  const fields = useMemo(
    () =>
      wordFields.map((field) => {
        const valueOf = (id: string) =>
          captions.wordTransforms[id]?.[field.key] ??
          CAPTION_WORD_TRANSFORM_DEFAULTS[field.key];
        const first = wordIds[0] ? valueOf(wordIds[0]) : 0;
        const mixed = wordIds.some((id) => valueOf(id) !== first);
        return {
          ...field,
          initial: mixed
            ? ""
            : String(Number((first * field.factor).toFixed(6))),
          mixed,
        };
      }),
    [captions.wordTransforms, wordIds],
  );
  const canReset = wordIds.some((id) =>
    Object.hasOwn(captions.wordTransforms, id),
  );
  const entries = fields.flatMap(({ key, factor }) => {
    const value = draft[key];
    return value ? [[key, Number(value) / factor] as const] : [];
  });
  const transform = CaptionWordTransformSchema.safeParse(
    Object.fromEntries(entries),
  );
  return (
    <form
      className="script-caption-transform"
      aria-label="Caption word transform"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && transform.success && entries.length)
          onApply(transform.data);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onCancel();
      }}
    >
      {fields.map(({ key, label, description, unit, initial, mixed }) => (
        <label key={key}>
          <span>{label}</span>
          <input
            type="number"
            autoFocus={key === "x"}
            step="any"
            aria-label={description}
            aria-invalid={
              !transform.success &&
              transform.error.issues.some((issue) => issue.path[0] === key)
                ? true
                : undefined
            }
            placeholder={mixed ? "Mixed" : undefined}
            value={draft[key] ?? initial}
            onChange={(event) =>
              setDraft({ ...draft, [key]: event.currentTarget.value })
            }
            disabled={busy}
          />
          <span>{unit}</span>
        </label>
      ))}
      {!transform.success && (
        <p className="script-caption-transform-error" role="alert">
          {transform.error.issues[0]?.message}
        </p>
      )}
      <div className="script-caption-transform-actions">
        <button
          className="text-button"
          type="button"
          disabled={!canReset || busy}
          onClick={() => onApply(null)}
        >
          Reset
        </button>
        <button
          className="text-button"
          type="submit"
          disabled={busy || !transform.success || !entries.length}
        >
          Apply
        </button>
      </div>
    </form>
  );
}
