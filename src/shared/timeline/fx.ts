import {
  HF_AUDIO_FX_CHAIN_VERSION,
  HF_AUDIO_FX_IDS,
  defaultAudioFxParams,
  getAudioFxDef,
  mintAudioFxNodeId,
  normalizeAudioFxParams,
  parseAudioFxChain,
  serializeAudioFxChain,
} from "@hyperframes/core/audio-fx";
import type {
  HfAudioFxChain,
  HfAudioFxNode,
  HfAudioFxParamValues,
} from "@hyperframes/core/audio-fx";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import {
  HF_AUDIO_FX_PRESET_IDS,
  getAudioFxPreset,
} from "@hyperframes/core/audio-fx-presets";
import { normalizeCarveSettings } from "@hyperframes/core/audio-carve";
import {
  HF_AUDIO_FX_JOBS,
  getAudioFxJob,
} from "@hyperframes/core/audio-fx-jobs";
import { z } from "zod";

/** A chain this long is far past any rack a person builds, and keeps a document's graph bounded. */
export const MAX_FX_NODES = 32;

const fxType = z
  .string()
  .refine((type) => getAudioFxDef(type) !== undefined, {
    message: `Unknown effect. Use one of: ${HF_AUDIO_FX_IDS.join(", ")}.`,
  })
  .describe(`Effect: ${HF_AUDIO_FX_IDS.join(", ")}`);

/** Node ids address automation lanes as `fx.<id>.<param>`, so they stay plain words. */
const fxId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,40}$/, "Effect ids are letters, digits, - and _.");

const fxParams = z
  .record(z.string(), z.union([z.number(), z.string()]))
  .describe(
    "Parameters in the effect's own units (dB, Hz, ms, ratio); numbers within the effect's range, choices from its options",
  );

/** Every parameter is one the effect has: a number within its range, or one of its options. */
function checkParams(
  type: string,
  params: Record<string, number | string>,
  context: z.RefinementCtx,
) {
  const def = getAudioFxDef(type);
  if (!def) return;
  for (const [key, value] of Object.entries(params)) {
    const param = def.params.find((each) => each.key === key);
    const problem = !param
      ? `${def.label} has no parameter "${key}". It has ${def.params.map((each) => each.key).join(", ")}.`
      : param.kind === "number"
        ? typeof value !== "number" || value < param.min || value > param.max
          ? `${def.label} ${param.label} goes from ${param.min} to ${param.max}${param.unit && ` ${param.unit}`}.`
          : null
        : !param.options.some((option) => option.value === value)
          ? `${def.label} ${param.label} is one of ${param.options.map((option) => option.value).join(", ")}.`
          : null;
    if (problem)
      context.addIssue({ code: "custom", message: problem, path: ["params"] });
  }
}

/** One effect in a clip's or a track's chain, as the timeline reads it. */
export const FxNodeSchema = z
  .object({
    id: z.string().min(1),
    type: fxType,
    enabled: z.boolean(),
    label: z.string().max(200).nullable(),
    /** The preset that added this node, which the rack groups it under. */
    preset: z.string().nullable(),
    /** One of the peaking filters a voice carve wrote, which the next carve replaces. */
    carve: z.literal(true).optional(),
    params: fxParams,
  })
  .superRefine(({ type, params }, context) =>
    checkParams(type, params, context),
  );
export type FxNode = z.infer<typeof FxNodeSchema>;

const jobIds = HF_AUDIO_FX_JOBS.map((job) => job.id).join(", ");

/** An effect, a preset or a job as a command lists it. */
export const FxInputSchema = z.union([
  z
    .object({
      preset: z
        .string()
        .refine((id) => getAudioFxPreset(id) !== undefined, {
          message: `Unknown preset. Use one of: ${HF_AUDIO_FX_PRESET_IDS.join(", ")}.`,
        })
        .describe(`Preset: ${HF_AUDIO_FX_PRESET_IDS.join(", ")}`),
    })
    .strict()
    .describe("Adds the preset's effects, in order, under its name"),
  z
    .object({
      job: z
        .string()
        .refine((id) => getAudioFxJob(id) !== undefined, {
          message: `Unknown job. Use one of: ${jobIds}.`,
        })
        .describe(`Job: ${jobIds}`),
    })
    .strict()
    .describe(
      "Adds one effect set for a common problem, such as tame-boominess, named for it",
    ),
  z
    .object({
      id: fxId
        .optional()
        .describe(
          "Keep an existing effect: omitted fields keep its values. New effects get the next free n1, n2, ...",
        ),
      type: fxType,
      enabled: z.boolean().optional().describe("False bypasses the effect"),
      label: z.string().max(200).nullable().optional(),
      params: fxParams.optional(),
    })
    .strict()
    .superRefine(({ type, params }, context) =>
      checkParams(type, params ?? {}, context),
    ),
]);
export type FxInput = z.infer<typeof FxInputSchema>;

export const FxChainInputSchema = z
  .array(FxInputSchema)
  .max(MAX_FX_NODES)
  .describe(
    "The whole effect chain in signal order; [] removes every effect. Each entry is an effect {type, params, enabled, id}, a preset {preset} or a job {job}",
  );

export const asHfChain = (nodes: readonly FxNode[]): HfAudioFxChain => ({
  version: HF_AUDIO_FX_CHAIN_VERSION,
  nodes: nodes.map((node) => ({ type: node.type, id: node.id })),
});

/** A node as a command would send it back: every value it has. */
export const fxInput = (node: FxNode): FxInput => ({
  id: node.id,
  type: node.type,
  enabled: node.enabled,
  label: node.label,
  params: node.params,
});

/**
 * A `data-fx-chain` attribute as timeline effects. Nodes written without an id get the next free
 * one, so every effect can be addressed; an unreadable chain throws.
 */
export function readFxChain(attribute: string | undefined): FxNode[] {
  if (!attribute) return [];
  const chain = parseAudioFxChain(attribute);
  const named: HfAudioFxNode[] = [];
  for (const node of chain.nodes)
    named.push({
      ...node,
      id:
        node.id ??
        mintAudioFxNodeId({ ...chain, nodes: [...chain.nodes, ...named] }),
    });
  return named.map((node) => ({
    id: node.id!,
    type: node.type,
    enabled: node.enabled !== false,
    label: node.label ?? null,
    preset: node.fromPreset ?? null,
    ...(node.fromCarve && { carve: true as const }),
    params: normalizeAudioFxParams(node.type, node.params),
  }));
}

/**
 * Timeline effects as a `data-fx-chain` attribute, or null for none. Nodes keep what Cutroom does
 * not edit from the chain they replace, by id: an EQ's and the leveller's marks, and a preset's amount.
 */
export function writeFxChain(
  nodes: readonly FxNode[],
  attribute?: string,
): string | null {
  if (!nodes.length) return null;
  let previous: HfAudioFxNode[] = [];
  try {
    previous = attribute ? parseAudioFxChain(attribute).nodes : [];
  } catch {
    // An unreadable chain has nothing worth keeping; the timeline's nodes replace it.
  }
  return serializeAudioFxChain({
    version: HF_AUDIO_FX_CHAIN_VERSION,
    nodes: nodes.map((node): HfAudioFxNode => {
      const old = previous.find(
        (each) => each.id === node.id && each.type === node.type,
      );
      return {
        ...(node.carve && { fromCarve: true }),
        ...(old?.fromEq && { fromEq: old.fromEq }),
        ...(old?.fromLeveller && { fromLeveller: true }),
        ...(old?.presetAmount !== undefined &&
          node.preset && { presetAmount: old.presetAmount }),
        type: node.type,
        id: node.id,
        ...(node.label && { label: node.label }),
        ...(node.preset && { fromPreset: node.preset }),
        ...(!node.enabled && { enabled: false }),
        params: node.params,
      };
    }),
  });
}

/** A node as agents read it: parameters left at their defaults, and the defaults of the rest, are omitted. */
export function compactFxNode(node: FxNode) {
  const defaults: HfAudioFxParamValues = defaultAudioFxParams(node.type);
  const params = Object.fromEntries(
    Object.entries(node.params).filter(
      ([key, value]) => defaults[key] !== value,
    ),
  );
  return {
    id: node.id,
    type: node.type,
    ...(!node.enabled && { enabled: false }),
    ...(node.label && { label: node.label }),
    ...(node.preset && { preset: node.preset }),
    ...(node.carve && { carve: true }),
    ...(Object.keys(params).length && { params }),
  };
}

/** HyperFrames' `data-fx-carve`: which voices a bed makes room for, and how hard. */
export const CarveSettingsSchema = z.object({
  sources: z
    .array(z.string().min(1))
    .describe(
      "The voice clips, or the bus holding them, the bed was carved against",
    ),
  strength: z.number().min(0).max(1).describe("How hard to carve, 0 to 1"),
  enabled: z.boolean(),
});
export type CarveSettings = z.infer<typeof CarveSettingsSchema>;

/** A `data-fx-carve` attribute as HyperFrames reads it, or null when there is none or it is not JSON. */
export function readCarve(attribute: string | undefined): CarveSettings | null {
  if (attribute === undefined) return null;
  try {
    return normalizeCarveSettings(JSON.parse(attribute));
  } catch {
    return null;
  }
}

/** The master bus effect that carries the mix's loudness normalization. */
export const LOUDNESS_FX_ID = "loudness";

/**
 * The master chain with its loudness gain set so a mix measured at `lufs` reaches `target`. The
 * measured mix already includes the current loudness gain, so the change adds to it; gain stays
 * within the gain effect's range.
 */
export function mixLoudnessFx(
  masterFx: readonly FxNode[],
  lufs: number,
  target: number,
): FxInput[] {
  const current = masterFx.find((node) => node.id === LOUDNESS_FX_ID);
  const before = current?.enabled ? Number(current.params.gain ?? 0) : 0;
  const gain =
    Math.round(Math.min(12, Math.max(-60, before + target - lufs)) * 10) / 10;
  return [
    ...masterFx.filter((node) => node.id !== LOUDNESS_FX_ID).map(fxInput),
    {
      id: LOUDNESS_FX_ID,
      type: "gain",
      label: "Loudness",
      enabled: true,
      params: { gain },
    },
  ];
}

const decibels = (volume: number) =>
  Math.round(20 * Math.log10(volume) * 1e6) / 1e6;

/** Keep six places for dB round trips without rounding +12 dB above its limit. */
export const canonicalMainVolume = (volume: number) =>
  Math.min(MAX_AUDIO_GAIN, Math.round(volume * 1e6) / 1e6);

/** The master chain HyperFrames plays: Main's effects, then its gain when it is not unity. */
export function mainChain(
  main: { volume: number; fx: readonly FxNode[] } | undefined,
): FxNode[] {
  if (!main) return [];
  if (main.volume === 1) return [...main.fx];
  const taken = new Set(main.fx.map(({ id }) => id));
  let id = "main";
  for (let suffix = 2; taken.has(id); suffix++) id = `main-${suffix}`;
  return [
    ...main.fx,
    {
      id,
      type: "gain",
      enabled: true,
      label: "Main",
      preset: null,
      params: { gain: decibels(main.volume) },
    },
  ];
}

/** The root's explicit gain marker distinguishes the fader from authored effects. */
export function readMain(
  attribute: string | undefined,
  gainId: string | undefined,
) {
  let chain: FxNode[];
  try {
    chain = readFxChain(attribute);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      volume: 1,
      fx: [],
      sourceRestriction: `Main's data-fx-chain cannot be read (${detail}). Repair it in the source before changing Main gain.`,
    };
  }
  const gain = chain.at(-1);
  const own =
    gain && gain.id === gainId && gain.type === "gain" && gain.enabled
      ? gain
      : undefined;
  const fx = own ? chain.slice(0, -1) : [...chain];
  const volume = own
    ? canonicalMainVolume(10 ** (Number(own.params.gain ?? 0) / 20))
    : 1;
  return volume === 1 && !fx.length ? undefined : { volume, fx };
}
