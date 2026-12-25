import { ArrowCounterClockwise, CaretRight } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  isMediaItem,
  localMediaPath,
  mediaKind,
  mediaName,
  sourceUrl,
} from "../../../shared/media";
import {
  adjustmentScale,
  editGrade,
  GRADE_PRESETS,
  LUT_DIRECTORY,
  LutInfoSchema,
  needsGradeCapture,
  vignetteDefaults,
  writeGrade,
} from "../../../shared/timeline/grade";
import type {
  Grade,
  GradeEdit,
  LutInfo,
  Vignette,
} from "../../../shared/timeline/grade";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import {
  LOOK_ID,
  gradeCommand,
  savedGrade,
} from "../../../shared/timeline/look";
import { ApiError, api } from "../../api";
import { SelectMenu } from "../../components/SelectMenu";
import { showToast, useWorkspace } from "../../workspace";
import {
  cancelGradePreview,
  commitGradePreview,
  previewGrade,
  useGradeBypass,
  usePreviewGrade,
} from "../preview";
import {
  editCompositionSource,
  editTimeline,
  stillOpen,
  useTimeline,
} from "../timeline";
import { useTransport } from "../transport";
import { drawsHtml, usePipeline } from "../../pipeline/setting";
import { Row } from "./TitleSection";
import { ValueField } from "./ValueField";
import { CurveEditor, GradeCurvePlot, IDENTITY } from "./CurveEditor";
import type { CurveChannel, CurvePoint } from "./CurveEditor";
import { ColourWheel } from "./ColourWheel";
import type { WheelEdit, WheelRange } from "./ColourWheel";
import { HslSecondaries } from "./HslSecondaries";
import { drawPresets } from "./presetPictures";

const WHEELS = {
  shadows: "Shadows",
  midtones: "Midtones",
  highlights: "Highlights",
} satisfies Record<WheelRange, string>;

type GradeCurve = readonly (readonly [number, number])[];
type HueCurve = keyof NonNullable<Grade["hueCurves"]>;
const HUE_CURVES = {
  hueVsHue: { label: "Hue vs hue", range: 180 },
  hueVsSaturation: { label: "Hue vs saturation", range: 1 },
  hueVsLuma: { label: "Hue vs luma", range: 1 },
} satisfies Record<HueCurve, { label: string; range: number }>;
const NEUTRAL_HUE: CurvePoint[] = [
  [0, 0],
  [120, 0],
  [240, 0],
];

type AdjustKey = keyof NonNullable<Grade["adjust"]>;

type Control<Key> = {
  key: Key;
  label: string;
  tip: string;
};
const BASIC: readonly Control<AdjustKey>[] = [
  {
    key: "temperature",
    label: "Temperature",
    tip: "Positive is warmer, negative cooler.",
  },
  {
    key: "tint",
    label: "Tint",
    tip: "Positive is magenta, negative green.",
  },
  {
    key: "exposure",
    label: "Exposure",
    tip: "Stops of light: 1 doubles it.",
  },
  {
    key: "contrast",
    label: "Contrast",
    tip: "Spread about mid grey.",
  },
  {
    key: "highlights",
    label: "Highlights",
    tip: "Bright tones: negative recovers them.",
  },
  {
    key: "shadows",
    label: "Shadows",
    tip: "Dark tones: positive lifts them.",
  },
  {
    key: "whites",
    label: "Whites",
    tip: "The white point.",
  },
  {
    key: "blacks",
    label: "Blacks",
    tip: "The black point: positive crushes, negative lifts.",
  },
  {
    key: "saturation",
    label: "Saturation",
    tip: "100 is unchanged, 0 black and white.",
  },
  {
    key: "vibrance",
    label: "Vibrance",
    tip: "Saturation that spares skin and colour already strong.",
  },
];

const VIGNETTE: readonly Control<keyof Vignette>[] = [
  {
    key: "vignette",
    label: "Vignette",
    tip: "Darken the edges of the picture.",
  },
  {
    key: "vignetteMidpoint",
    label: "Midpoint",
    tip: "Size of the clear centre.",
  },
  {
    key: "vignetteRoundness",
    label: "Roundness",
    tip: "Move from square corners to a round edge.",
  },
  {
    key: "vignetteFeather",
    label: "Feather",
    tip: "Soften the edge of the vignette.",
  },
];
const controls = [
  ...BASIC.map((control) => ({ ...control, section: "adjust" as const })),
  ...VIGNETTE.map((control) => ({ ...control, section: "details" as const })),
];

const SLIDER_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
/** How long the keys rest before a run of slider steps saves. */
const KEY_PAUSE = 400;
const NONE = "";
const CUSTOM = "custom";
const IMPORT = "\u0000import";

/** Read the project's LUTs when the section opens and when its .cube files change. */
function useLuts(projectId: string, open: boolean) {
  const [luts, setLuts] = useState<LutInfo[] | null>(null);
  const files = useWorkspace((state) => open && state.fileChanges);
  const version = useMemo(
    () =>
      files &&
      JSON.stringify(
        Object.entries(files).filter(
          ([path]) =>
            path.startsWith(`${LUT_DIRECTORY}/`) && /\.cube$/i.test(path),
        ),
      ),
    [files],
  );
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api(
      `/projects/${encodeURIComponent(projectId)}/luts`,
      z.object({ luts: z.array(LutInfoSchema) }),
      { signal: controller.signal },
    ).then(
      ({ luts }) => setLuts(luts),
      (error: unknown) => {
        if (!controller.signal.aborted)
          showToast(
            error instanceof Error ? error.message : "The LUTs did not load.",
          );
      },
    );
    return () => controller.abort();
  }, [projectId, open, version]);
  return luts;
}

/**
 * A slider beside a basic control's value. It follows the pointer and drafts each step into the
 * viewer, and saves once when it lets go; a double-click puts the control back to neutral.
 */
export function GradeSlider({
  label,
  value,
  min,
  max,
  neutral = min,
  step,
  disabled,
  onPreview,
  onCommit,
  onReset,
  onCancel,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  /** Where the control changes nothing. The line is lit from here to the value. */
  neutral?: number;
  step: number;
  disabled: boolean;
  onPreview(value: number): void;
  onCommit(value: number): void;
  onReset(): void;
  onCancel?(): void;
}) {
  // The slider shows its own value until the saved one catches up, so a held arrow key keeps
  // stepping from where it is rather than from the value before the last save.
  const [live, setLive] = useState<number | null>(null);
  // Key and pointer handlers read the latest step, which a render may not have caught up with.
  const latest = useRef<number | null>(null);
  const saved = useRef<number | null>(null);
  const dragging = useRef(false);
  const drafting = useRef(false);
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  // Saves land in order; an earlier one arriving between key presses must not move the slider,
  // while external updates clear stale live state when no gesture or timer owns the thumb.
  useEffect(() => {
    if (latest.current === null) return;
    if (
      value !== latest.current &&
      (dragging.current || pause.current !== undefined || drafting.current)
    )
      return;
    setLive(null);
    latest.current = null;
    saved.current = null;
  }, [value]);
  useEffect(
    () => () => {
      clearTimeout(pause.current);
      pause.current = undefined;
      if (drafting.current) {
        drafting.current = false;
        cancelRef.current?.();
      }
    },
    [],
  );
  const settle = () => {
    clearTimeout(pause.current);
    pause.current = undefined;
    const next = latest.current;
    if (next === null || next === value || next === saved.current) {
      const hadDraft = drafting.current;
      drafting.current = false;
      if (next === null || next === value || hadDraft) {
        setLive(null);
        latest.current = null;
        if (next === value) saved.current = null;
        if (hadDraft) onCancel?.();
      }
      return;
    }
    drafting.current = false;
    saved.current = next;
    onCommit(next);
  };
  const shown = live ?? value;
  const along = (position: number) => (position - min) / (max - min);
  return (
    <input
      type="range"
      className="inspector-slider"
      style={{ "--from": along(neutral), "--at": along(shown) }}
      data-default={shown === neutral || undefined}
      aria-label={label}
      min={min}
      max={max}
      step={step}
      value={shown}
      disabled={disabled}
      onPointerDown={() => {
        dragging.current = true;
      }}
      onChange={(event) => {
        const next = Number(event.currentTarget.value);
        latest.current = next;
        drafting.current = true;
        setLive(next);
        onPreview(next);
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        settle();
        // A drag leaves the arrow keys to the playhead; keyboard focus stays for keyboard users.
        event.currentTarget.blur();
      }}
      onPointerCancel={() => {
        dragging.current = false;
        settle();
      }}
      // A run of key presses saves once, when the keys pause.
      onKeyUp={() => {
        clearTimeout(pause.current);
        pause.current = setTimeout(settle, KEY_PAUSE);
      }}
      onBlur={settle}
      // The slider's own keys stay with it; Shift+D and the editor's other keys pass through.
      onKeyDown={(event) => {
        if (
          (SLIDER_KEYS.has(event.key) ||
            event.key === "Enter" ||
            event.key === " ") &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          event.stopPropagation();
          if (event.key === "Enter" || event.key === " ")
            event.preventDefault();
        }
      }}
      onDoubleClick={onReset}
    />
  );
}

type Props = {
  projectId: string;
  composition: string;
  clip: Clip;
  fps: Fps;
  disabled: boolean;
  open: boolean;
  visible: boolean;
  onToggle(open: boolean): void;
};

/**
 * A video or image clip's grade. Each control drafts into the viewer while it is dragged or
 * stepped, and saves once, as one undo step, when it lets go.
 */
/**
 * In a browser without HTML-in-Canvas, the viewer grades an adjustment layer only on footage the
 * pipeline draws. Under the layer it says when a frame, or the titles on it, show ungraded, since
 * export grades them.
 */
function UngradedHere({ clip }: { clip: Clip }) {
  const pipelineDraws = usePipeline((state) => state.active);
  const htmlUngraded = usePipeline((state) =>
    state.htmlUngraded.includes(clip.id),
  );
  const bypass = useGradeBypass((state) => state.bypass);
  const graded = usePreviewGrade(
    (state) =>
      !!(state.draft?.clipId === clip.id ? state.draft.grade : clip.grade),
  );
  const trackOn = useTimeline(
    (state) =>
      state.view?.timeline.tracks.find(({ index }) => index === clip.track)
        ?.enabled ?? true,
  );
  const under = useTransport(
    ({ frame }) => frame >= clip.start && frame < clip.start + clip.duration,
  );
  if (
    drawsHtml ||
    (pipelineDraws && !htmlUngraded) ||
    bypass ||
    !graded ||
    !clip.enabled ||
    !trackOn ||
    !under
  )
    return null;
  return (
    <p className="inspector-color-note">
      {pipelineDraws
        ? "Titles and images on this frame show ungraded here. Export grades them."
        : "This frame shows ungraded here. Export grades it."}
    </p>
  );
}

function MatchSource({
  projectId,
  composition,
  src,
  disabled,
}: {
  projectId: string;
  composition: string;
  src: string;
  disabled: boolean;
}) {
  const files = useWorkspace((state) => state.fileChanges);
  const [busy, setBusy] = useState(false);
  const stills = Object.keys(files)
    .filter(
      (path) =>
        files[path] && isMediaItem(path) && mediaKind(path)?.kind === "image",
    )
    .sort();
  const match = async (reference: string) => {
    setBusy(true);
    try {
      await editCompositionSource(projectId, composition, () =>
        api(
          `/projects/${encodeURIComponent(projectId)}/grade/match`,
          z.object({ path: z.string() }),
          {
            method: "POST",
            body: JSON.stringify({ composition, src, reference }),
          },
        ),
      );
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : "Could not match colours.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row label="Reference">
      {stills.length ? (
        <SelectMenu
          label="Match"
          placeholder={busy ? "Matching…" : "Match"}
          value=""
          disabled={disabled || busy}
          options={stills.map((path) => ({ value: path, label: path }))}
          onChange={(path) => void match(path)}
        />
      ) : (
        <button
          type="button"
          className="text-button quiet"
          disabled={disabled}
          onClick={() =>
            showToast("Import a reference still into Media first.")
          }
        >
          Match
        </button>
      )}
    </Row>
  );
}

/** The built-in looks, each drawn on the clip's own picture when the menu opens. */
function PresetRow({
  projectId,
  clip,
  grade,
  disabled,
  onChoose,
}: {
  projectId: string;
  clip: Clip;
  grade: Grade | null;
  disabled: boolean;
  onChoose(preset: (typeof GRADE_PRESETS)[number]): void;
}) {
  const [pictures, setPictures] = useState<ReadonlyMap<string, ImageData>>();
  const tall = useTimeline(({ view }) =>
    view?.size ? view.size.height > view.size.width : false,
  );
  const drawing = useRef<AbortController>(undefined);
  useEffect(() => () => drawing.current?.abort(), []);
  const draw = () => {
    drawing.current?.abort();
    const { signal } = (drawing.current = new AbortController());
    drawPresets(projectId, clip, grade, signal)
      .catch((error: unknown) => {
        if (!signal.aborted) console.warn("The presets were not drawn.", error);
        return new Map<string, ImageData>();
      })
      .then((drawn) => {
        if (!signal.aborted) setPictures(drawn);
      });
  };
  const preset = GRADE_PRESETS.find((each) =>
    BASIC.every(({ key }) => (grade?.adjust?.[key] ?? 0) === each.adjust[key]),
  );
  return (
    <Row label="Preset">
      <SelectMenu
        label="Preset"
        value={preset?.id ?? CUSTOM}
        disabled={disabled}
        columns={3}
        onOpen={draw}
        options={[
          ...GRADE_PRESETS.map(({ id, label }) => ({
            value: id,
            label,
            picture: <PresetPicture pixels={pictures?.get(id)} tall={tall} />,
          })),
          ...(preset ? [] : [{ value: CUSTOM, label: "Custom" }]),
        ]}
        onChange={(id) => {
          const chosen = GRADE_PRESETS.find((each) => each.id === id);
          if (chosen) onChoose(chosen);
        }}
      />
    </Row>
  );
}

function PresetPicture({
  pixels,
  tall,
}: {
  pixels?: ImageData;
  tall: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (pixels) canvas.current?.getContext("2d")?.putImageData(pixels, 0, 0);
  }, [pixels]);
  return (
    <canvas
      ref={canvas}
      className="select-picture"
      data-tall={tall || undefined}
      width={pixels?.width}
      height={pixels?.height}
      aria-hidden
    />
  );
}

export function ColorSection({
  projectId,
  composition,
  clip,
  fps,
  disabled,
  open,
  visible,
  onToggle,
}: Props) {
  // A video or image can be graded alone or with every clip of its file.
  const media =
    (clip.kind === "video" || clip.kind === "image") &&
    !clip.sourceRestrictions?.grade
      ? clip.src
      : null;
  const shared = useTimeline(
    (state) =>
      media !== null &&
      state.view?.timeline.clips.some(
        (other) =>
          other.id !== clip.id &&
          other.src === media &&
          (other.kind === "video" || other.kind === "image"),
      ),
  );
  const [choice, setChoice] = useState<{
    id: string;
    scope: "clip" | "source";
  }>();
  const scope =
    choice?.id === clip.id
      ? choice.scope
      : shared &&
          ((!clip.grade && !clip.gradeExtras) || clip.gradeFrom === "source")
        ? "source"
        : "clip";
  const source = scope === "source" && media !== null ? media : undefined;
  const sourceGrade = useTimeline((state) =>
    media === null
      ? null
      : (state.view?.timeline.sourceGrades?.[media] ?? null),
  );
  const grade = source === undefined ? clip.grade : sourceGrade;
  const extras = source === undefined ? clip.gradeExtras : undefined;
  const restriction = clip.sourceRestrictions?.grade;
  const locked = disabled || !!restriction;
  const bypass = useGradeBypass((state) => state.bypass);
  const luts = useLuts(projectId, open);
  const [channel, setChannel] = useState<CurveChannel>("master");
  const [wheel, setWheel] = useState<WheelRange>("midtones");
  const [hueCurve, setHueCurve] = useState<HueCurve>("hueVsHue");
  const hue = HUE_CURVES[hueCurve];
  const file = useRef<HTMLInputElement>(null);

  // The timeline's look is graded with the same controls, saved as the timeline's own.
  const look = clip.id === LOOK_ID;
  // A slider's draft shows in its number while it moves; the saved grade stays the slider's value.
  const drafted = usePreviewGrade((state) =>
    state.draft?.clipId === clip.id ? state.draft : null,
  );
  const live = drafted ? drafted.grade : grade;
  const save = (label: string, change: GradeEdit | null) =>
    editTimeline(projectId, label, () => [
      gradeCommand(clip.id, change, source),
    ]);
  // A source edit draws on this clip only when it follows the source grade; an override keeps its own.
  const previewsOnClip =
    source === undefined ||
    clip.gradeFrom === "source" ||
    (!sourceGrade && !clip.grade && !clip.gradeExtras);
  const draft = (change: GradeEdit) => {
    if (!previewsOnClip) return;
    const next = editGrade(grade, change);
    if ("grade" in next) previewGrade(clip, next.grade);
  };
  const commit = (label: string, change: GradeEdit) =>
    void commitGradePreview(() => save(label, change));
  const wheelChange = (base: Grade | null, change: WheelEdit): GradeEdit => ({
    wheels: { [wheel]: { ...base?.wheels?.[wheel], ...change } },
  });

  const hueChange = (points: CurvePoint[]): GradeEdit => ({
    hueCurves: {
      [hueCurve]: points.map(([input, output]) => [
        input * 360,
        (2 * output - 1) * hue.range,
      ]),
    },
  });

  const saveCurve = (
    label: string,
    change: GradeEdit,
    read: (value: Grade | null) => GradeCurve | undefined,
  ) =>
    void commitGradePreview(() =>
      editTimeline(projectId, label, (timeline) => {
        const current = savedGrade(timeline, clip.id, source);
        if (
          current === undefined ||
          JSON.stringify(read(current)) !== JSON.stringify(read(grade))
        )
          return [];
        return [gradeCommand(clip.id, change, source)];
      }),
    );
  const lutPath = (src: string) =>
    luts?.find((lut) => sourceUrl(composition, lut.path) === src)?.path ?? src;
  const current = grade?.lut ? lutPath(grade.lut.src) : NONE;
  const chooseLut = (path: string) => {
    if (path === IMPORT) {
      file.current?.click();
      return;
    }
    void save(
      path ? "Set LUT" : "Remove LUT",
      path
        ? {
            lut: {
              src: sourceUrl(composition, path),
              intensity: grade?.lut?.intensity ?? 1,
            },
          }
        : { lut: null },
    );
  };
  const importLut = async (chosen: File) => {
    const body = new FormData();
    body.append("file", chosen);
    const response = await fetch(
      `/api/cutroom/projects/${encodeURIComponent(projectId)}/luts`,
      { method: "POST", body },
    );
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok)
      throw new ApiError(
        response.status,
        z.object({ error: z.string() }).safeParse(value).data?.error ??
          `The LUT did not import (${response.status}).`,
      );
    const lut = LutInfoSchema.parse(value);
    if (!stillOpen(composition, `Imported ${chosen.name}, but didn't apply it`))
      return;
    await save("Set LUT", {
      lut: { src: sourceUrl(composition, lut.path), intensity: 1 },
    });
  };

  return (
    <details
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
      className="inspector-section inspector-color"
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        {look ? "Look" : "Colour"}
        {(bypass || grade || needsGradeCapture(extras)) && (
          <span className="inspector-color-state">
            {bypass ? "Bypassed" : "On"}
          </span>
        )}
      </summary>
      <button
        type="button"
        className="inspector-section-reset"
        aria-label="Reset grade"
        data-tip="Reset grade"
        disabled={
          !grade ||
          locked ||
          (source === undefined && !!clip.gradeFrom) ||
          (!!extras && Object.keys(grade).every((key) => key === "lut"))
        }
        onClick={() => void save("Reset grade", null)}
      >
        <ArrowCounterClockwise size={12} aria-hidden />
      </button>
      {media !== null && (
        <div className="inspector-color-scope">
          <div
            className="inspector-segments"
            role="radiogroup"
            aria-label="Grade"
            // The arrows move the choice, as native radios do, so the timeline never sees them.
            onKeyDown={(event) => {
              if (
                disabled ||
                !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
                  event.key,
                )
              )
                return;
              event.preventDefault();
              const next = scope === "clip" ? "source" : "clip";
              setChoice({ id: clip.id, scope: next });
              event.currentTarget
                .querySelectorAll<HTMLButtonElement>("[role=radio]")
                [next === "clip" ? 0 : 1]?.focus();
            }}
          >
            {(["clip", "source"] as const).map((each) => (
              <button
                key={each}
                type="button"
                role="radio"
                aria-checked={scope === each}
                data-tip={
                  each === "source"
                    ? (localMediaPath("index.html", media) ?? media)
                    : undefined
                }
                tabIndex={scope === each ? 0 : -1}
                disabled={disabled}
                onClick={() => setChoice({ id: clip.id, scope: each })}
              >
                {each === "clip"
                  ? "This clip"
                  : `Whole file: ${mediaName(media)}`}
              </button>
            ))}
          </div>
          {!previewsOnClip && (
            <span className="inspector-color-note" role="status">
              Clip grade kept
            </span>
          )}
        </div>
      )}
      {source === undefined && !extras && !clip.gradeFrom && sourceGrade && (
        <button
          type="button"
          className="text-button quiet"
          disabled={disabled}
          onClick={() => void save("Reset to source grade", null)}
        >
          Reset to source
        </button>
      )}
      {restriction && <p className="inspector-color-note">{restriction}</p>}
      {extras && !restriction && (
        <p className="inspector-color-note">
          {extras === "lut"
            ? "Edit this LUT in the source."
            : grade?.lut
              ? "Reset keeps the LUT and other settings."
              : extras === "effect"
                ? "Reset keeps this clip’s effects."
                : "Reset keeps other clip settings."}
        </p>
      )}
      {clip.adjustment && <UngradedHere clip={clip} />}
      {source !== undefined && open && (
        <MatchSource
          projectId={projectId}
          composition={composition}
          src={source}
          disabled={locked}
        />
      )}
      <PresetRow
        key={clip.id}
        projectId={projectId}
        clip={clip}
        grade={grade}
        disabled={locked}
        onChoose={(chosen) =>
          void save(`Apply ${chosen.label} preset`, { preset: chosen.id })
        }
      />
      <Row label="LUT">
        <SelectMenu
          label="LUT"
          value={extras === "lut" ? "source" : current}
          disabled={locked || extras === "lut"}
          options={[
            ...(extras === "lut"
              ? [{ value: "source", label: "Source LUT" }]
              : []),
            { value: NONE, label: "None" },
            ...(luts ?? []).map((lut) => ({
              value: lut.path,
              label: lut.title ?? lut.path.split("/").at(-1)!,
            })),
            ...(grade?.lut && !luts?.some((lut) => lut.path === current)
              ? [{ value: current, label: mediaName(current) }]
              : []),
            { value: IMPORT, label: "Import .cube…" },
          ]}
          onChange={chooseLut}
        />
        <input
          ref={file}
          type="file"
          accept=".cube"
          hidden
          onChange={(event) => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (chosen)
              importLut(chosen).catch((error: unknown) =>
                showToast(
                  error instanceof Error
                    ? error.message
                    : "The LUT did not import.",
                ),
              );
          }}
        />
      </Row>
      {grade?.lut && (
        <ValueField
          key={`${clip.id}:${scope}:look`}
          label="Amount"
          value={grade.lut.intensity ?? 1}
          initial={1}
          unit="percent"
          max={1}
          fps={fps}
          disabled={locked}
          tip="How much of the LUT shows. Double-click the label for all of it."
          onReset={() =>
            void save("Set LUT amount", {
              lut: { ...grade.lut!, intensity: 1 },
            })
          }
          onPreview={(intensity) =>
            draft({ lut: { ...grade.lut!, intensity } })
          }
          onCancel={() => cancelGradePreview(clip.id)}
          onCommit={(intensity) => {
            if (intensity !== null)
              commit("Set LUT amount", {
                lut: { ...grade.lut!, intensity },
              });
          }}
        />
      )}
      {controls.map(({ key, label, tip, section }) => {
        const { neutral, scale, limit, shown } = adjustmentScale(key);
        const step = scale === 1 ? 0.01 : 1;
        const initial = section === "details" ? vignetteDefaults[key] : 0;
        const min =
          section === "details" && key !== "vignetteRoundness" ? 0 : -limit;
        const valueOf = (grade: Grade | null) =>
          shown(
            (section === "details"
              ? grade?.details?.[key]
              : grade?.adjust?.[key]) ?? initial,
          );
        const stores = (value: number) =>
          Math.min(limit, Math.max(min, (value - neutral) / scale));
        const change = (value: number): GradeEdit => ({
          [section]: { [key]: stores(value) },
        });
        const reset = () =>
          void save(`Reset ${label.toLowerCase()}`, change(shown(initial)));
        return (
          <ValueField
            key={`${clip.id}:${scope}:${key}`}
            label={label}
            value={valueOf(grade)}
            live={valueOf(live)}
            initial={shown(initial)}
            unit="number"
            min={shown(min)}
            max={shown(limit)}
            step={step}
            fps={fps}
            disabled={locked}
            tip={`${tip} Drag the label, Shift for fine, or use Up/Down for ${step}, Shift for ${step * 10}. Double-click the label to reset.`}
            before={
              <GradeSlider
                key={`${clip.id}:${scope}:${key}`}
                label={label}
                value={valueOf(grade)}
                min={shown(min)}
                max={shown(limit)}
                neutral={shown(initial)}
                step={step}
                disabled={locked}
                onPreview={(value) => draft(change(value))}
                onCancel={() => cancelGradePreview(clip.id)}
                onCommit={(value) =>
                  commit(`Set ${label.toLowerCase()}`, change(value))
                }
                onReset={reset}
              />
            }
            onReset={reset}
            onPreview={(value) => draft(change(value))}
            onCancel={() => cancelGradePreview(clip.id)}
            onCommit={(value) => {
              if (value !== null)
                commit(`Set ${label.toLowerCase()}`, change(value));
            }}
          />
        );
      })}
      {open && visible && (
        <ColourWheel
          key={`${clip.id}:${scope}:${wheel}`}
          label={WHEELS[wheel]}
          value={grade?.wheels?.[wheel]}
          fps={fps}
          disabled={locked}
          selector={
            <SelectMenu
              label="Colour wheels"
              value={wheel}
              disabled={locked}
              options={Object.entries(WHEELS).map(([value, label]) => ({
                value,
                label,
              }))}
              onChange={(value) => {
                if (
                  value === "shadows" ||
                  value === "midtones" ||
                  value === "highlights"
                )
                  setWheel(value);
              }}
            />
          }
          onPreview={(value) => draft(wheelChange(grade, value))}
          onCommit={(value) =>
            void commitGradePreview(() =>
              editTimeline(projectId, `Set ${wheel} wheel`, (timeline) => {
                const current = savedGrade(timeline, clip.id, source);
                if (current === undefined) return [];
                const change = wheelChange(current, value);
                const edited = editGrade(current, change);
                if (
                  "grade" in edited &&
                  writeGrade(edited.grade) === writeGrade(current)
                )
                  return [];
                return [gradeCommand(clip.id, change, source)];
              }),
            )
          }
          onReset={() =>
            void save(`Reset ${wheel} wheel`, { wheels: { [wheel]: {} } })
          }
          onCancel={() => cancelGradePreview(clip.id)}
        />
      )}
      <div className="inspector-wheel-header">
        <span className="inspector-group-name">Curves</span>
        <button
          type="button"
          className="inspector-curve-reset"
          disabled={locked || !grade?.curves?.[channel]}
          onClick={() =>
            void save(`Reset ${channel} curve`, {
              curves: { [channel]: null },
            })
          }
        >
          Reset
        </button>
      </div>
      {open && visible && (
        <>
          <CurveEditor
            key={`${clip.id}:${scope}:${channel}:${locked}`}
            channel={channel}
            points={grade?.curves?.[channel] ?? IDENTITY}
            disabled={locked}
            onChannel={setChannel}
            onPreview={(points) => draft({ curves: { [channel]: points } })}
            onCancel={() => cancelGradePreview(clip.id)}
            onCommit={(points) =>
              saveCurve(
                `Set ${channel} curve`,
                { curves: { [channel]: points } },
                (value) => value?.curves?.[channel],
              )
            }
          />
          <div className="inspector-wheel-header">
            <SelectMenu
              label="Hue curves"
              value={hueCurve}
              disabled={locked}
              options={Object.entries(HUE_CURVES).map(([value, { label }]) => ({
                value,
                label,
              }))}
              onChange={(value) => {
                if (
                  value === "hueVsHue" ||
                  value === "hueVsSaturation" ||
                  value === "hueVsLuma"
                )
                  setHueCurve(value);
              }}
            />
            <button
              type="button"
              className="inspector-curve-reset"
              aria-label={`Reset ${hue.label} curve`}
              disabled={locked || !grade?.hueCurves?.[hueCurve]}
              onClick={() =>
                void save(`Reset ${hue.label} curve`, {
                  hueCurves: { [hueCurve]: null },
                })
              }
            >
              Reset
            </button>
          </div>
          <div className="inspector-curve">
            <GradeCurvePlot
              key={`${clip.id}:${scope}:${hueCurve}:${locked}`}
              label={hue.label}
              points={(grade?.hueCurves?.[hueCurve] ?? NEUTRAL_HUE)
                .map(
                  ([input, output]) =>
                    [input / 360, 0.5 + output / (2 * hue.range)] as const,
                )
                .sort(([a], [b]) => a - b)}
              hueRange={hue.range}
              disabled={locked}
              onPreview={(points) => draft(hueChange(points))}
              onCommit={(points) =>
                saveCurve(
                  `Set ${hue.label} curve`,
                  hueChange(points),
                  (value) => value?.hueCurves?.[hueCurve],
                )
              }
              onCancel={() => cancelGradePreview(clip.id)}
            />
            <div className="inspector-hue-spectrum" aria-hidden />
          </div>
          <HslSecondaries
            key={`${clip.id}:${locked}:${scope}`}
            projectId={projectId}
            clip={source === undefined ? clip : { ...clip, grade }}
            media={source}
            drafts={previewsOnClip}
            fps={fps}
            disabled={locked}
          />
        </>
      )}
    </details>
  );
}
