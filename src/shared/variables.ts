import { z } from "zod";
import { isCompositionVariable } from "@hyperframes/core/variables";
import type {
  CompositionVariable,
  FontValue,
  ImageValue,
} from "@hyperframes/core/variables";
import { fontFamily } from "./timeline/elementStyle.ts";
import { inMediaTrash, localMediaPath, mediaKind } from "./media.ts";
import { CommandBatchSchema } from "./timeline/schema.ts";

/**
 * HyperFrames composition variables, as `data-composition-variables` declares them and
 * `hyperframes render --variables` overrides them. Cutroom edits scalars, local image paths and
 * font families.
 */
export type { CompositionVariable };

/** Longest text value accepted from a person or agent, unless the declaration sets a shorter one. */
export const MAX_VARIABLE_TEXT = 2000;
export const MAX_LABEL = 120;
const MAX_OPTIONS = 100;

/** Becomes the CSS custom property `--{id}`, so it must be a plain identifier. */
export const VariableIdSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/,
    "Variable ids start with a letter or underscore and use letters, digits, - and _ (64 at most).",
  )
  // Values are kept in plain objects keyed by id, where these names are the object's own.
  .refine(
    (id) => !Object.hasOwn(Object.prototype, id),
    "That id is reserved. Choose another.",
  );

/** Six or eight hex digits, as a colour picker writes them. No other CSS reaches the document. */
export const HexColourSchema = z
  .string()
  .regex(
    /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/,
    "Colours are hex, such as #ff6600.",
  );

const ImagePathSchema = z
  .string()
  .max(MAX_VARIABLE_TEXT)
  .refine(
    (value) =>
      value === value.trim() &&
      !/^\/|[\\?#:\u0000-\u001f]/.test(value) &&
      !/%(?:2f|5c)/i.test(value) &&
      localMediaPath("index.html", value) !== null,
    "Use a relative project image path, with # and ? percent-encoded.",
  );

/** Image URLs are relative to the file declaring the variable. */
export function imageVariablePath(composition: string, value: string) {
  const path = localMediaPath(composition, value);
  if (
    path === null ||
    path.split("/").some((part) => part.startsWith(".")) ||
    inMediaTrash(path) ||
    mediaKind(path)?.kind !== "image"
  )
    throw new VariableError("Choose an image inside the project.");
  return path;
}

const imageUrl = (value: string | ImageValue) =>
  typeof value === "string" ? value : value.url;
const fontName = (value: string | FontValue) =>
  typeof value === "string" ? value : value.name;

export function variableDefaultValue(variable: CompositionVariable) {
  if (variable.type === "image") return imageUrl(variable.default);
  if (variable.type === "font") return fontName(variable.default);
  return variable.default;
}

/** The family a font variable's value names, without the quotes CSS may need. */
export const fontVariableFamily = (value: string) =>
  value.replace(/^(["'])(.*)\1$/, "$2");

/** `font-family: var(--id)` reads the value as CSS, where a word like the 3 in Source Sans 3 needs quotes. */
const FontValueSchema = z
  .string()
  .refine(
    (value) => fontFamily.safeParse(fontVariableFamily(value)).success,
    "Use one font family, such as Inter.",
  )
  .overwrite((value) => {
    const family = fontVariableFamily(value);
    return /(?:^| )[\d-]/.test(family) ? `"${family}"` : family;
  });

/** The declarations HyperFrames' runtime reads from one composition's attribute value. */
export function parseDeclarations(
  raw: string | undefined,
): CompositionVariable[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter(isCompositionVariable) : [];
}

export function imageDeclarationUrls(raw: string | undefined) {
  return parseDeclarations(raw).flatMap((variable) =>
    variable.type === "image" ? [imageUrl(variable.default)] : [],
  );
}

/** Rewrite only image URLs, preserving unrecognized declarations. */
export function rewriteImageDeclarationUrls(
  raw: string,
  replace: (url: string) => string,
) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!Array.isArray(parsed)) return raw;
  let changed = false;
  const result = parsed.map((variable: unknown) => {
    if (!isCompositionVariable(variable) || variable.type !== "image")
      return variable;
    const previous = imageUrl(variable.default);
    const url = replace(previous);
    if (url === previous) return variable;
    changed = true;
    return {
      ...variable,
      default:
        typeof variable.default === "string"
          ? url
          : { ...variable.default, url },
    };
  });
  return changed ? JSON.stringify(result) : raw;
}

/** What a value for this declaration must be. */
export function variableValueSchema(variable: CompositionVariable) {
  switch (variable.type) {
    case "string":
      return z
        .string()
        .max(
          Math.min(variable.maxLength ?? MAX_VARIABLE_TEXT, MAX_VARIABLE_TEXT),
        );
    case "number": {
      let schema = z.number().finite();
      if (typeof variable.min === "number") schema = schema.min(variable.min);
      if (typeof variable.max === "number") schema = schema.max(variable.max);
      return schema;
    }
    case "color":
      return HexColourSchema;
    case "boolean":
      return z.boolean();
    case "enum": {
      const values = variable.options.map((option) => option.value);
      return z.string().refine((value) => values.includes(value), {
        message: `Choose one of ${values.join(", ")}.`,
      });
    }
    case "image":
      return ImagePathSchema;
    case "font":
      return FontValueSchema;
  }
}

export const VariableValueSchema = z.union([
  z.string().max(MAX_VARIABLE_TEXT),
  z.number().finite(),
  z.boolean(),
]);
export type VariableValue = z.infer<typeof VariableValueSchema>;
export const VariableValuesSchema = z.record(
  VariableIdSchema,
  VariableValueSchema,
);
export type VariableValues = z.infer<typeof VariableValuesSchema>;

/**
 * Checks every value against its declaration and drops those equal to the default, so an
 * override set always changes what renders. Throws with every problem named.
 */
export function checkVariableValues(
  values: VariableValues,
  declarations: readonly CompositionVariable[],
): VariableValues {
  const problems: string[] = [];
  const checked: VariableValues = {};
  for (const [id, value] of Object.entries(values)) {
    const variable = declarations.find((item) => item.id === id);
    if (!variable) {
      problems.push(`${id}: this composition declares no such variable.`);
      continue;
    }
    const parsed = variableValueSchema(variable).safeParse(value);
    if (!parsed.success) {
      problems.push(
        `${id}: ${parsed.error.issues.map((issue) => issue.message).join(" ")}`,
      );
      continue;
    }
    if (parsed.data !== variableDefaultValue(variable))
      checked[id] = parsed.data;
  }
  if (problems.length) throw new VariableError(problems.join(" "));
  return checked;
}

export class VariableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VariableError";
  }
}

const label = z.string().trim().min(1).max(MAX_LABEL);
const base = { id: VariableIdSchema, label };

/** A new declaration, as a person or agent adds it. */
export const VariableDeclarationSchema = z
  .discriminatedUnion("type", [
    z.object({
      ...base,
      type: z.literal("string"),
      default: z
        .string()
        .max(MAX_VARIABLE_TEXT, "A variable holds 2,000 characters at most."),
      maxLength: z.number().int().positive().max(MAX_VARIABLE_TEXT).optional(),
    }),
    z.object({
      ...base,
      type: z.literal("number"),
      default: z.number().finite(),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
      step: z.number().finite().positive().optional(),
      unit: z.string().max(20).optional(),
    }),
    z.object({ ...base, type: z.literal("color"), default: HexColourSchema }),
    z.object({ ...base, type: z.literal("boolean"), default: z.boolean() }),
    z.object({ ...base, type: z.literal("image"), default: ImagePathSchema }),
    z.object({ ...base, type: z.literal("font"), default: FontValueSchema }),
    z.object({
      ...base,
      type: z.literal("enum"),
      default: z.string().max(MAX_VARIABLE_TEXT),
      options: z
        .array(z.object({ value: z.string().max(MAX_VARIABLE_TEXT), label }))
        .min(1)
        .max(MAX_OPTIONS),
    }),
  ])
  .superRefine((variable, context) => {
    const problem = (() => {
      if (variable.type === "string" && variable.maxLength !== undefined)
        return variable.default.length > variable.maxLength
          ? "The default is longer than maxLength."
          : null;
      if (variable.type === "number")
        return (variable.min !== undefined &&
          variable.default < variable.min) ||
          (variable.max !== undefined && variable.default > variable.max)
          ? "The default is outside min and max."
          : null;
      if (variable.type === "enum")
        return variable.options.some(
          (option) => option.value === variable.default,
        )
          ? null
          : "The default must be one of the options.";
      return null;
    })();
    if (problem) context.addIssue({ code: "custom", message: problem });
  });
export type VariableDeclaration = z.infer<typeof VariableDeclarationSchema>;

export const VariableBindingSchema = z.object({
  clipId: z.string().min(1).describe("The clip whose element takes the value"),
  to: z
    .enum(["text", "color", "font", "image"])
    .describe(
      "text replaces the element's words, color sets its inline text colour, font sets its inline font, and image binds an image clip's source",
    ),
});
export type VariableBinding = z.infer<typeof VariableBindingSchema>;

const composition = z
  .string()
  .min(1)
  .default("index.html")
  .describe(
    "The composition file, such as compositions/intro.html; index.html when omitted",
  );

export const VariablesPreviewSchema = z.object({
  composition,
  values: VariableValuesSchema.describe(
    "The whole override set, by variable id. Values equal to a default are dropped; {} returns to the defaults",
  ),
});
export const VariableDefaultSchema = z.object({
  composition,
  id: VariableIdSchema,
  value: VariableValueSchema,
  noteId: CommandBatchSchema.shape.noteId,
});
export const VariableDeclareSchema = z.object({
  composition,
  variable: VariableDeclarationSchema,
  bind: VariableBindingSchema.optional(),
  noteId: CommandBatchSchema.shape.noteId,
});

export const VariableBindSchema = z.object({
  composition,
  id: VariableIdSchema,
  bind: VariableBindingSchema,
  noteId: CommandBatchSchema.shape.noteId,
});

export const VariableRemoveSchema = z.object({
  composition,
  id: VariableIdSchema,
  noteId: CommandBatchSchema.shape.noteId,
});

/** One composition's declarations and the overrides the preview shows. */
export const VariablesStateSchema = z.object({
  composition: z.string(),
  declarations: z.array(z.custom<CompositionVariable>(isCompositionVariable)),
  preview: VariableValuesSchema,
});
export type VariablesState = z.infer<typeof VariablesStateSchema>;

/** The HyperFrames command that renders what the viewer shows, for a macOS or Linux shell. */
export function renderCommand(
  projectPath: string,
  { composition, declarations, preview }: VariablesState,
) {
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const values = Object.fromEntries(
    declarations.map(({ id, default: value }) => [id, preview[id] ?? value]),
  );
  return [
    "npx hyperframes render",
    quote(projectPath),
    ...(composition === "index.html"
      ? []
      : [`--composition ${quote(composition)}`]),
    `--variables ${quote(JSON.stringify(values))}`,
  ].join(" ");
}

export function parseSceneVariableValues(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value))
      : null;
  } catch {
    return null;
  }
}

/** The key holding the path or family of an image or font value written as an object. */
const valueKey = (type: CompositionVariable["type"]) =>
  type === "image" ? "url" : type === "font" ? "name" : null;

/** A saved value as Cutroom edits it: an image object's path or a font object's family. */
export function plainVariableValue(
  type: CompositionVariable["type"],
  value: unknown,
) {
  const key = valueKey(type);
  return key && value && typeof value === "object"
    ? (Object.entries(value).find(([name]) => name === key)?.[1] as unknown)
    : value;
}

/** `value` in the shape of the one it replaces, which may carry more, such as an image's alt. */
export function shapedVariableValue(
  type: CompositionVariable["type"],
  previous: unknown,
  value: VariableValue,
) {
  const key = valueKey(type);
  return key && previous && typeof previous === "object"
    ? { ...previous, [key]: value }
    : value;
}

export function sceneImageUrl(value: unknown) {
  const url = plainVariableValue("image", value);
  return typeof url === "string" ? url : undefined;
}

export const SceneVariablesQuerySchema = z.object({
  composition,
  clipId: z
    .string()
    .min(1)
    .describe("The mounted scene clip ID from timeline_read"),
});

export const SceneVariableUpdateSchema = SceneVariablesQuerySchema.extend({
  id: VariableIdSchema,
  value: VariableValueSchema.nullable().describe(
    "The new instance value, or null to inherit the scene default. Image paths are relative to the project root.",
  ),
  expectedVersion: z.string().min(1).optional(),
  noteId: CommandBatchSchema.shape.noteId,
});

export const SceneVariablesSchema = VariablesStateSchema.pick({
  composition: true,
  declarations: true,
}).extend({
  clipId: z.string(),
  scene: z.string(),
  version: z.string(),
  locked: z.boolean(),
  values: VariableValuesSchema,
});

export type SceneVariables = z.infer<typeof SceneVariablesSchema>;
