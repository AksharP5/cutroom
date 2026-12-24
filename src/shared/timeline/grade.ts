import {
  COLOR_GRADING_ADJUST_KEYS,
  COLOR_GRADING_CURVE_KEYS,
  COLOR_GRADING_HUE_CURVE_KEYS,
  COLOR_GRADING_MAX_CURVE_POINTS,
  COLOR_GRADING_MAX_SECONDARIES,
  COLOR_GRADING_WHEEL_KEYS,
  validateColorGradingContract,
} from "@hyperframes/parsers/color-grading-contract";
import {
  HF_COLOR_GRADING_PRESETS,
  isHfColorGradingActive,
  isHfColorGradingVariableRef,
  normalizeHfColorGrading,
} from "@hyperframes/core/color-grading";
import { z } from "zod";
import type { Clip } from "./schema.ts";

/**
 * A clip's colour grade: the colour stages of HyperFrames' `data-color-grading`, which its runtime
 * draws in the preview and in frame capture, and which `bakeHfColorGradingCube` turns into a 3D LUT
 * for FFmpeg and other editors, except for the vignette which follows the LUT and intensity mix.
 * The runtime works on the picture as the browser decodes it, display-referred BT.709 RGB from 0 to
 * 1, in this order: basic, wheels, curves, hue curves, secondaries, then the look LUT, all mixed
 * with the source by `intensity`.
 */

export const GRADE_ATTRIBUTE = "data-color-grading";
export const LUT_DIRECTORY = "luts";

export function adjustmentScale(control: string) {
  const neutral = control === "saturation" ? 100 : 0;
  const scale = control === "exposure" ? 1 : 100;
  return {
    neutral,
    scale,
    limit: control === "exposure" ? 2 : 1,
    // Every decimal the schema keeps, so a typed value reads back exactly.
    shown: (value: number) =>
      Number((neutral + value * scale).toFixed(scale === 1 ? 4 : 2)),
  };
}

/** Two decimals more than a slider shows, so a value reads back exactly as it was written. */
const number = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .overwrite((value) => Number(value.toFixed(4)) + 0);
const unit = number(0, 1);
const signed = number(-1, 1);

const ADJUST_DESCRIPTIONS = {
  exposure: "Stops of exposure, -2 to 2: 1 doubles the light",
  contrast: "-1 flattens to grey, 1 doubles contrast about mid grey",
  highlights: "Lifts (positive) or recovers (negative) the bright tones",
  shadows: "Lifts (positive) or deepens (negative) the dark tones",
  whites: "Moves the white point: positive brightens it, negative dims it",
  blacks: "Moves the black point: positive crushes, negative lifts",
  temperature: "Positive is warmer (orange), negative cooler (blue)",
  tint: "Positive is magenta, negative green",
  vibrance: "Saturation that spares skin and already saturated colour",
  saturation: "-1 is black and white, 1 doubles saturation",
} satisfies Record<(typeof COLOR_GRADING_ADJUST_KEYS)[number], string>;

const AdjustSchema = z
  .object(
    Object.fromEntries(
      COLOR_GRADING_ADJUST_KEYS.map((key) => [
        key,
        (key === "exposure" ? number(-2, 2) : signed)
          .optional()
          .describe(ADJUST_DESCRIPTIONS[key]),
      ]),
    ) as Record<
      (typeof COLOR_GRADING_ADJUST_KEYS)[number],
      z.ZodOptional<ReturnType<typeof number>>
    >,
  )
  .strict()
  .describe("Basic correction; 0, or left out, changes nothing");

const curve = z
  .array(z.tuple([unit, unit]))
  .min(2)
  .max(COLOR_GRADING_MAX_CURVE_POINTS)
  .describe(
    "Points [input, output] from 0 to 1 through a smooth monotone curve; [[0,0],[1,1]] is no change, and missing 0 and 1 ends are inferred",
  );
const CurvesSchema = z
  .object(
    Object.fromEntries(
      COLOR_GRADING_CURVE_KEYS.map((key) => [key, curve.optional()]),
    ) as Record<
      (typeof COLOR_GRADING_CURVE_KEYS)[number],
      z.ZodOptional<typeof curve>
    >,
  )
  .strict()
  .describe(
    "Curves: master on every channel, then red, green and blue on their own",
  );

const hue = number(0, 359.9999);
const hueCurve = (range: number, meaning: string) =>
  z
    .array(z.tuple([hue, number(-range, range)]))
    .min(3)
    .max(COLOR_GRADING_MAX_CURVE_POINTS)
    .describe(
      `Points [hue degrees, change] around the colour wheel (0 red, 120 green, 240 blue), ${meaning}; at least three`,
    );
const HueCurvesSchema = z
  .object({
    hueVsHue: hueCurve(
      180,
      "rotating those hues by up to 180 degrees",
    ).optional(),
    hueVsSaturation: hueCurve(
      1,
      "-1 removes their saturation, 1 doubles it",
    ).optional(),
    hueVsLuma: hueCurve(1, "darkening or brightening them").optional(),
  })
  .strict()
  .describe("Hue curves, the HSL secondaries of one hue at a time");

const wheel = z
  .object({
    hue: hue.optional().describe("Direction of the colour push in degrees"),
    amount: unit.optional().describe("How far toward that hue, 0 to 1"),
    level: signed.optional().describe("Brightness of the range, -1 to 1"),
  })
  .strict();
const WheelsSchema = z
  .object(
    Object.fromEntries(
      COLOR_GRADING_WHEEL_KEYS.map((key) => [key, wheel.optional()]),
    ) as Record<
      (typeof COLOR_GRADING_WHEEL_KEYS)[number],
      z.ZodOptional<typeof wheel>
    >,
  )
  .strict()
  .describe(
    "Colour wheels for shadows, midtones and highlights, which blend into each other by brightness. Teal shadows (hue 190) and orange highlights (hue 30) give a teal and orange look",
  );

const softRange = z
  .object({
    min: unit.optional(),
    max: unit.optional(),
    softness: number(0, 0.5).optional(),
  })
  .strict();
const SecondarySchema = z
  .object({
    enabled: z.boolean().optional(),
    key: z
      .object({
        hue: z
          .object({
            center: hue.optional(),
            range: number(0, 180).optional(),
            softness: number(0, 180).optional(),
          })
          .strict()
          .optional(),
        saturation: softRange.optional(),
        luma: softRange.optional(),
      })
      .strict()
      .describe("Which pixels it changes: a hue range, saturation and luma"),
    correction: z
      .object({
        hueShift: number(-180, 180).optional(),
        saturation: signed.optional(),
        luma: signed.optional(),
        temperature: signed.optional(),
        tint: signed.optional(),
      })
      .strict(),
  })
  .strict();

/** A project file, relative to the composition, so the preview and export load the same one. */
export const LutPathSchema = z
  .string()
  .max(500)
  .regex(
    /^(?![a-z][a-z0-9+.-]*:|\/|\\)(?!.*(?:^|\/)\.)[^?#\\\0"'<>]+\.cube$/i,
    "A LUT is a .cube file in the project, named by its project path.",
  );

const LutSchema = z
  .object({
    src: LutPathSchema,
    intensity: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("How much of the LUT shows, 0 to 1; 1 when left out"),
  })
  .strict()
  .describe(
    "A look LUT, applied after other colour corrections and before vignette. Import a .cube with lut_import first",
  );

export const VignetteSchema = z
  .object({
    vignette: unit.optional().describe("Darken the edges, 0 (off) to 1"),
    vignetteMidpoint: unit
      .optional()
      .describe("Size of the clear centre, default 0.5"),
    vignetteRoundness: signed
      .optional()
      .describe("Shape from square (-1) to round (1), default 0"),
    vignetteFeather: unit
      .optional()
      .describe("Width of the soft edge, default 0.65"),
  })
  .strict();
export type Vignette = z.infer<typeof VignetteSchema>;

const gradeFields = {
  intensity: unit
    .optional()
    .describe(
      "Mix of the colour correction with the ungraded picture before vignette; 1 when left out",
    ),
  adjust: AdjustSchema.optional(),
  wheels: WheelsSchema.optional(),
  curves: CurvesSchema.optional(),
  hueCurves: HueCurvesSchema.optional(),
  secondaries: z
    .array(SecondarySchema)
    .max(COLOR_GRADING_MAX_SECONDARIES)
    .optional()
    .describe(
      "Qualified corrections: each changes only the pixels its key selects",
    ),
  lut: LutSchema.optional(),
  details: VignetteSchema.optional(),
};

/** HyperFrames' own contract checks what the shape cannot: duplicate points, min below max. */
const contract = (grade: object, context: z.RefinementCtx) => {
  for (const issue of validateColorGradingContract(grade))
    context.addIssue({
      code: "custom",
      message: `${issue.path ? `${issue.path} ` : ""}${issue.message}`,
    });
};

export const GradeSchema = z
  .object(gradeFields)
  .strict()
  .superRefine(contract)
  .describe(
    "The clip's colour grade, as HyperFrames' data-color-grading draws it in the preview and the export. Sections left out change nothing",
  );
export type Grade = z.infer<typeof GradeSchema>;

const neutral = HF_COLOR_GRADING_PRESETS.find(({ id }) => id === "neutral")!;
export const vignetteDefaults = {
  vignette: neutral.details.vignette,
  vignetteMidpoint: neutral.details.vignetteMidpoint,
  vignetteRoundness: neutral.details.vignetteRoundness,
  vignetteFeather: neutral.details.vignetteFeather,
};
const detailKeys = Object.keys(vignetteDefaults) as (keyof Vignette)[];

export function vignetteParameters(details: Vignette) {
  const { vignette, vignetteMidpoint, vignetteRoundness, vignetteFeather } = {
    ...vignetteDefaults,
    ...details,
  };
  return [
    vignette * 0.75,
    0.22 + 0.86 * vignetteMidpoint,
    4.9 - 3.1 * vignetteRoundness,
    0.08 + 0.64 * vignetteFeather,
  ] as const;
}

export function colourOnly(grade: Grade) {
  if (!grade.details) return grade;
  if (grade.intensity === 0) return null;
  const { details: _, ...colour } = grade;
  return Object.keys(colour).length ? colour : null;
}

const sameValues = (a: Record<string, number>, b: Record<string, number>) =>
  Object.entries(a).every(([key, value]) => b[key] === value);
/** HyperFrames' built-in looks that differ from Neutral only in basic correction, which a grade holds. */
export const GRADE_PRESETS = HF_COLOR_GRADING_PRESETS.filter(
  (preset) =>
    preset.intensity === neutral.intensity &&
    sameValues(preset.details, neutral.details) &&
    sameValues(preset.effects, neutral.effects),
);

export const GradeEditSchema = z
  .object({
    preset: z
      .enum(GRADE_PRESETS.map(({ id }) => id))
      .optional()
      .describe(
        "A built-in look: sets every basic correction to the preset's values, with adjust in the same edit applied on top. Other stages keep their values",
      ),
    intensity: gradeFields.intensity,
    details: gradeFields.details.describe(
      "Vignette controls. Omitted fields keep their values. Set vignette to 0 to turn it off.",
    ),
    adjust: AdjustSchema.optional().describe(
      "Basic correction to change; fields left out keep their values, 0 resets one",
    ),
    wheels: WheelsSchema.optional().describe(
      "Wheels to change; a wheel left out keeps its values, and one given replaces that wheel",
    ),
    curves: z
      .object(
        Object.fromEntries(
          COLOR_GRADING_CURVE_KEYS.map((key) => [
            key,
            curve.nullable().optional(),
          ]),
        ) as Record<
          (typeof COLOR_GRADING_CURVE_KEYS)[number],
          z.ZodOptional<z.ZodNullable<typeof curve>>
        >,
      )
      .strict()
      .optional()
      .describe(
        "Curves to replace, each a whole curve; null resets one and a curve left out keeps its points",
      ),
    hueCurves: z
      .object({
        hueVsHue: HueCurvesSchema.shape.hueVsHue.unwrap().nullable().optional(),
        hueVsSaturation: HueCurvesSchema.shape.hueVsSaturation
          .unwrap()
          .nullable()
          .optional(),
        hueVsLuma: HueCurvesSchema.shape.hueVsLuma
          .unwrap()
          .nullable()
          .optional(),
      })
      .strict()
      .optional()
      .describe("Hue curves to replace; null resets one"),
    secondaries: gradeFields.secondaries.describe(
      "Replace every qualified correction; [] removes them",
    ),
    lut: LutSchema.nullable()
      .optional()
      .describe(
        "The look LUT, applied after other colour corrections and before vignette; null removes it",
      ),
  })
  .strict()
  .describe(
    "Change the clip's colour grade: fields left out keep their values. Video and image clips only. Check the picture with timeline_view",
  );
export type GradeEdit = z.infer<typeof GradeEditSchema>;

const isZero = (value: number | undefined) => !value;
const isIdentityCurve = (points: readonly (readonly number[])[]) =>
  points.every(([input, output]) => input === output);

export function tidyGrade(grade: Grade): Grade | null {
  const adjust = Object.fromEntries(
    Object.entries(grade.adjust ?? {}).filter(([, value]) => !isZero(value)),
  );
  const wheels = Object.fromEntries(
    Object.entries(grade.wheels ?? {}).filter(
      ([, wheel]) => wheel && (!isZero(wheel.amount) || !isZero(wheel.level)),
    ),
  );
  const curves = Object.fromEntries(
    Object.entries(grade.curves ?? {}).filter(
      ([, points]) => points && !isIdentityCurve(points),
    ),
  );
  const hueCurves = Object.fromEntries(
    Object.entries(grade.hueCurves ?? {}).filter(
      ([, points]) => points && points.some(([, change]) => change !== 0),
    ),
  );
  const secondaries = (grade.secondaries ?? []).filter(
    (secondary) => secondary.enabled !== false,
  );
  const details: Vignette = {};
  if (grade.details)
    for (const key of detailKeys) {
      const value = grade.details[key];
      if (value !== undefined && value !== vignetteDefaults[key])
        details[key] = value;
    }
  const tidy: Grade = {
    ...(grade.intensity !== undefined &&
      grade.intensity !== 1 && { intensity: grade.intensity }),
    ...(Object.keys(adjust).length && { adjust }),
    ...(Object.keys(wheels).length && { wheels }),
    ...(Object.keys(curves).length && { curves }),
    ...(Object.keys(hueCurves).length && { hueCurves }),
    ...(secondaries.length && { secondaries }),
    ...(grade.lut && { lut: grade.lut }),
    ...(Object.keys(details).length && { details }),
  };
  return Object.keys(tidy).length ? tidy : null;
}

/**
 * Applies an edit on top of a grade. The result is checked again, since stages combine; the
 * engine turns a refusal into its own error.
 */
export function editGrade(
  grade: Grade | null,
  edit: GradeEdit,
): { grade: Grade | null } | { refusal: string } {
  const current = grade ?? {};
  const replaced = <T extends object>(
    before: T | undefined,
    changes: { [K in keyof T]?: T[K] | null } | undefined,
  ) =>
    changes === undefined
      ? before
      : (Object.fromEntries(
          Object.entries({ ...before, ...changes }).filter(
            ([, value]) => value !== null && value !== undefined,
          ),
        ) as T);
  const next = {
    ...current,
    ...(edit.intensity !== undefined && { intensity: edit.intensity }),
    adjust: {
      ...(edit.preset
        ? GRADE_PRESETS.find(({ id }) => id === edit.preset)!.adjust
        : current.adjust),
      ...edit.adjust,
    },
    wheels: edit.wheels
      ? { ...current.wheels, ...edit.wheels }
      : current.wheels,
    curves: replaced(current.curves, edit.curves),
    hueCurves: replaced(current.hueCurves, edit.hueCurves),
    secondaries: edit.secondaries ?? current.secondaries,
    lut: edit.lut === undefined ? current.lut : (edit.lut ?? undefined),
    details: edit.details
      ? { ...current.details, ...edit.details }
      : current.details,
  };
  const checked = GradeSchema.safeParse(next);
  if (!checked.success)
    return {
      refusal: `That grade is out of range: ${checked.error.issues.map((issue) => issue.message).join("; ")}.`,
    };
  return { grade: tidyGrade(checked.data) };
}

/** The attribute that draws a grade: compact JSON, or null for none. */
export function writeGrade(grade: Grade | null) {
  const tidy = grade && tidyGrade(grade);
  return tidy ? JSON.stringify(tidy) : null;
}

export const GradeExtrasSchema = z.enum(["settings", "effect", "lut"]);
type GradeExtras = z.infer<typeof GradeExtrasSchema>;

export const gradeDefaults = {
  keys: Object.keys(gradeFields),
  adjust: neutral.adjust,
  details: vignetteDefaults,
};

export function mergeGrade(
  original: string,
  edited: string | null,
  extras: GradeExtras,
  defaults: typeof gradeDefaults,
) {
  const saved: Record<string, unknown> = original.trim().startsWith("{")
    ? JSON.parse(original)
    : { preset: original.trim() };
  const grade: Grade = edited ? JSON.parse(edited) : {};
  const details =
    saved.details && typeof saved.details === "object"
      ? saved.details
      : undefined;
  for (const key of defaults.keys) {
    if (key === "lut" && (extras === "lut" || saved.lut === null)) continue;
    delete saved[key];
  }
  if (saved.preset) {
    grade.adjust = { ...defaults.adjust, ...grade.adjust };
    grade.intensity ??= 1;
  }
  if (details || saved.preset)
    grade.details = { ...details, ...defaults.details, ...grade.details };
  return JSON.stringify({ ...saved, ...grade });
}

export const needsGradeCapture = (extras: GradeExtras | undefined) =>
  extras === "effect" || extras === "lut";

export function gradeForPaste(target: Clip, grade: Grade | null) {
  if (target.gradeExtras && target.grade?.lut)
    return { ...grade, lut: target.grade.lut };
  if (!grade?.lut || target.gradeExtras !== "lut") return grade;
  const { lut: _, ...corrections } = grade;
  return tidyGrade(corrections);
}

const presets = new Map<string, (typeof HF_COLOR_GRADING_PRESETS)[number]>(
  HF_COLOR_GRADING_PRESETS.map((preset) => [preset.id, preset]),
);

export function readGrade(
  attribute: string | undefined,
  scope: "clip" | "layer" = "clip",
): { grade: Grade | null; extras?: GradeExtras } | { restriction: string } {
  const text = attribute?.trim();
  if (!text) return { grade: null };
  let raw: unknown;
  try {
    raw =
      scope === "clip" && !text.startsWith("{") && presets.has(text)
        ? { preset: text }
        : JSON.parse(text);
  } catch {
    return {
      restriction:
        "Its data-color-grading is not JSON. Repair it in the source first.",
    };
  }
  let extras: GradeExtras | undefined;
  let preset;
  if (
    scope === "clip" &&
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw)
  ) {
    const record = raw as Record<string, unknown>;
    if (record.enabled !== undefined && record.enabled !== true)
      return {
        restriction:
          "This grade is disabled or controlled by a variable in the source.",
      };
    if (
      record.preset != null &&
      (typeof record.preset !== "string" ||
        isHfColorGradingVariableRef(record.preset))
    )
      return {
        restriction:
          "A variable sets this clip's preset. Edit it in the source.",
      };
    if (record.lut === null) delete record.lut;
    if (record.lut !== undefined && !LutSchema.safeParse(record.lut).success) {
      extras = "lut";
      delete record.lut;
    }
    const details = record.details;
    const otherDetails =
      details &&
      typeof details === "object" &&
      !Array.isArray(details) &&
      Object.keys(details).some((key) => !Object.hasOwn(vignetteDefaults, key));
    if (
      otherDetails ||
      Object.keys(record).some((key) => !Object.hasOwn(gradeFields, key))
    ) {
      preset = presets.get(record.preset?.trim() ?? "");
      const independent = normalizeHfColorGrading({
        ...record,
        intensity: 0,
        details: { ...(typeof details === "object" && details), vignette: 0 },
      });
      const variable = [record.details, record.effects].some(
        (section) =>
          isHfColorGradingVariableRef(section) ||
          (section &&
            typeof section === "object" &&
            Object.values(section).some(isHfColorGradingVariableRef)),
      );
      extras ??=
        variable || isHfColorGradingActive(independent) ? "effect" : "settings";
      if (otherDetails)
        record.details = Object.fromEntries(
          Object.entries(details).filter(([key]) =>
            Object.hasOwn(vignetteDefaults, key),
          ),
        );
      raw = Object.fromEntries(
        Object.entries(record).filter(([key]) =>
          Object.hasOwn(gradeFields, key),
        ),
      );
    }
  }
  const parsed = GradeSchema.safeParse(raw);
  if (parsed.success) {
    const grade = parsed.data;
    if (preset) {
      grade.adjust = { ...preset.adjust, ...grade.adjust };
      grade.details = {
        ...Object.fromEntries(
          detailKeys.map((key) => [key, preset.details[key]]),
        ),
        ...grade.details,
      };
      grade.intensity ??= preset.intensity;
    }
    return { grade: tidyGrade(grade), ...(extras && { extras }) };
  }
  return {
    restriction: `Its data-color-grading uses ${parsed.error.issues
      .slice(0, 2)
      .map((issue) => issue.path.join(".") || issue.message)
      .join(" and ")}, which Cutroom does not edit. Edit it in the source.`,
  };
}

export const LutImportSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      "Full path of a .cube 3D LUT on this computer, up to 65 points per axis and 16 MB. It is checked and copied into the project's luts folder",
    ),
});

export const GradeMatchSchema = z.object({
  composition: z.string().default("index.html"),
  src: z.string().min(1).describe("Video or image source as clip.src has it"),
  reference: z
    .string()
    .min(1)
    .max(4096)
    .describe("Project-relative path of the reference still"),
});

export const GradeLutSaveSchema = z.object({
  composition: z.string().default("index.html"),
  clipId: z.string().min(1),
  size: z
    .union([z.literal(33), z.literal(65)])
    .default(33)
    .describe("Points per axis: 33 is the common size, 65 the most exact"),
  name: z
    .string()
    .max(60)
    .optional()
    .describe(
      "The LUT's title and file name; the clip's name and grade when left out",
    ),
});

/** A LUT in the project, as the server lists and imports it. */
export const LutInfoSchema = z.object({
  path: z.string(),
  title: z.string().nullable(),
  size: z.number().int(),
});
export type LutInfo = z.infer<typeof LutInfoSchema>;

/** Pictures own a grade. An adjustment grades the composited tracks beneath it. */
export function canHaveGrade(kind: Clip["kind"], adjustment: boolean) {
  return adjustment || kind === "video" || kind === "image";
}

export const takesGrade = (clip: Clip) =>
  canHaveGrade(clip.kind, clip.adjustment) && !clip.sourceRestrictions?.grade;
