import {
  defaultFormat,
  pictureSizeRule,
  ProjectFormatSchema,
  withinPictureArea,
} from "./projectFormat";
import { z } from "zod";
import { TimelineSettingsSchema } from "./timeline/schema";
import { JobStateSchema } from "./jobs";
import { CaptionHandEditSchema } from "./captions";
import { NearbyCaptionsSchema } from "./captionLines";

export const PROJECT_DOCUMENT_PATH = "cutroom.json";

export const PointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export const StrokeSchema = z.object({
  points: z.array(PointSchema).min(1).max(10_000),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .default("#df764c"),
});
const annotationFields = {
  kind: z.enum(["comment", "drawing"]),
  compositionPath: z.string(),
  framePath: z.string().optional(),
  body: z.string().max(20_000),
  time: z.number().finite().nonnegative(),
  endTime: z.number().finite().nonnegative().optional(),
  elementId: z.string().max(200).optional(),
  point: PointSchema.optional(),
  strokes: z.array(StrokeSchema).max(100),
};
export const AnnotationInputSchema = z.object({
  id: z.uuid().optional(),
  ...annotationFields,
  compositionPath: annotationFields.compositionPath.default("index.html"),
  body: annotationFields.body.default(""),
  strokes: annotationFields.strokes.default([]),
});
export const AnnotationSchema = AnnotationInputSchema.extend({
  id: z.string(),
  position: z
    .object({
      time: annotationFields.time,
      endTime: annotationFields.endTime,
      footageRemoved: z.literal(true).optional(),
      cutSource: z
        .object({
          src: z.string(),
          track: z.number().int(),
          time: z.number().finite(),
        })
        .optional(),
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Status saved before review state moved to `.cutroom/review.json`. Read only to migrate it. */
  status: z.enum(["open", "sent", "resolved"]).optional(),
});
export const AnnotationPatchSchema = z.object(annotationFields).partial();
export const WordSchema = z
  .object({
    id: z.string().min(1).max(200),
    text: z.string().min(1).max(2_000),
    start: z.number().finite().nonnegative(),
    end: z.number().finite().positive(),
  })
  .refine((word) => word.end > word.start, "Word end must follow its start");

/** A file's script in one timeline. `mediaPath` is the file as that timeline's clips name it. */
export const TranscriptSchema = z.object({
  id: z.string(),
  mediaPath: z.string(),
  sourceFile: z.string(),
  language: z.string(),
  words: z.array(WordSchema),
  createdAt: z.string(),
});
const WordPositionSchema = z.object({
  cut: z.boolean(),
  /** Edited timeline edge to seek to for a word omitted from the recording. */
  cutAt: z.number().optional(),
  timelineStart: z.number().nullable(),
  /** Where the word stops on the timeline; null with `timelineStart`. */
  timelineEnd: z.number().nullable(),
  /** Under a quarter of the word plays: what a cut beside it left, at any speed. */
  scrap: z.boolean().optional(),
  /** Another clip, such as a title, plays between the word before and this one, so they have no pause to tighten. */
  afterInsert: z.boolean().optional(),
  /** Sound in the middle of the gap rules it out as a pause. */
  soundBefore: z.boolean().optional(),
  /** On the last word before the timeline cuts away from the file and back: where another clip with sound then starts. */
  cutAwayAt: z.number().optional(),
});
export const TranscriptViewSchema = TranscriptSchema.extend({
  /** Source words and timings, independent of where the timeline plays them. */
  wordsVersion: z.string(),
  /** Where the file first plays on the timeline; null when it plays nowhere. */
  start: z.number().nullable(),
  end: z.number().nullable(),
  audible: z.boolean(),
  checkingPauses: z.boolean().optional(),
  firstPassOnly: z.literal(true).optional(),
  clips: z.array(
    z.object({
      id: z.string(),
      start: z.number(),
      timecode: z.string(),
      words: z.array(
        z.union([
          z.number().int(),
          z.object({
            index: z.number().int(),
            timelineStart: z.number(),
            timelineEnd: z.number(),
            scrap: z.boolean().optional(),
          }),
        ]),
      ),
    }),
  ),
  words: z.array(WordSchema.extend(WordPositionSchema.shape)),
  duration: z.number().nonnegative(),
});
/** An import's result: the script, whether it replaced the file's earlier words, and what its captions lost then. */
export const TranscriptImportedSchema = TranscriptViewSchema.extend({
  skippedWords: z.int().nonnegative().optional(),
  replaced: z.boolean(),
  captionCorrectionsCleared: z.number().int().nonnegative(),
  /** What the import replaced in captions someone had changed by hand. */
  captionHandEditsReplaced: z.array(CaptionHandEditSchema).default([]),
});
/** A Script cut's or restore's result: the script after it, and each stretch of the timeline a cut removed, in order. */
export const TranscriptEditSchema = TranscriptViewSchema.extend({
  transcriptsTag: z.string().optional(),
  revision: z.string().min(1),
  removed: z.array(
    z.object({
      /** Timeline seconds, as the timeline was before the cut. */
      start: z.number(),
      end: z.number(),
      /** A place the script shows none of the cut words, such as a cold open's copy of them. */
      also: z.boolean(),
    }),
  ),
  notices: z.array(z.string()).optional(),
  nearbyCaptions: NearbyCaptionsSchema.optional(),
  /** The pauses Tighten kept, because a clip over them can't be cut there. */
  left: z.number().optional(),
});

const EditedPositionSchema = z.union([
  z.tuple([z.number(), z.number()]),
  WordPositionSchema,
  z.object({ count: z.int().positive(), offset: z.number() }),
]);

export const roundTranscriptTime = (seconds: number) =>
  Math.round(seconds * 1_000_000) / 1_000_000;

/** A ripple normally moves a whole stretch by the same amount. Only share an offset
 * if it recreates both edges exactly, including at sub-frame cuts and speed changes. */
export function transcriptChanges(
  { words, clips }: Pick<TranscriptView, "words" | "clips">,
  compact: boolean,
) {
  const positions: z.input<typeof EditedPositionSchema>[] = [];
  for (const {
    id: _id,
    text: _text,
    start,
    end,
    cut,
    timelineStart,
    timelineEnd,
    ...flags
  } of words) {
    if (
      cut ||
      timelineStart === null ||
      timelineEnd === null ||
      Object.keys(flags).length
    ) {
      positions.push({ cut, timelineStart, timelineEnd, ...flags });
      continue;
    }
    const offset = roundTranscriptTime(timelineStart - start);
    if (
      !compact ||
      roundTranscriptTime(start + offset) !== timelineStart ||
      roundTranscriptTime(end + offset) !== timelineEnd
    ) {
      positions.push([timelineStart, timelineEnd]);
      continue;
    }
    const previous = positions.at(-1);
    if (previous && "offset" in previous && previous.offset === offset)
      previous.count++;
    else positions.push({ count: 1, offset });
  }
  if (!compact) return { positions, clips };
  return {
    positions,
    clips: clips.map((clip) => {
      const first = clip.words[0];
      return typeof first === "number" &&
        clip.words.every((word, i) => word === first + i)
        ? { ...clip, words: { first, count: clip.words.length } }
        : clip;
    }),
  };
}

/** The editor already has the original words. Only their positions change after a cut. */
export function transcriptChangesSchema(script: TranscriptView) {
  const clip = TranscriptViewSchema.shape.clips.element;
  const range = z
    .object({ first: z.int().nonnegative(), count: z.int().positive() })
    .refine(({ first, count }) => first + count <= script.words.length)
    .transform(({ first, count }) =>
      Array.from({ length: count }, (_, i) => first + i),
    );
  return TranscriptEditSchema.omit({ words: true })
    .extend({
      id: z.literal(script.id),
      wordsVersion: z.literal(script.wordsVersion),
      clips: z.array(
        clip.extend({ words: z.union([clip.shape.words, range]) }),
      ),
      positions: z
        .array(EditedPositionSchema)
        .refine(
          (positions) =>
            positions.reduce(
              (sum, part) => sum + ("count" in part ? part.count : 1),
              0,
            ) === script.words.length,
        ),
    })
    .transform(({ positions, ...edit }) => {
      const words: TranscriptView["words"] = [];
      for (const part of positions) {
        if ("offset" in part) {
          for (let i = 0; i < part.count; i++) {
            const { id, text, start, end } = script.words[words.length]!;
            words.push({
              id,
              text,
              start,
              end,
              cut: false,
              timelineStart: roundTranscriptTime(start + part.offset),
              timelineEnd: roundTranscriptTime(end + part.offset),
            });
          }
          continue;
        }
        const { id, text, start, end } = script.words[words.length]!;
        words.push(
          Array.isArray(part)
            ? {
                id,
                text,
                start,
                end,
                cut: false,
                timelineStart: part[0],
                timelineEnd: part[1],
              }
            : { id, text, start, end, ...part },
        );
      }
      return { ...edit, words };
    });
}
/** The timelines' revisions can change even on a 304 for unchanged words. */
export const SCRIPT_REVISION_HEADER = "X-Cutroom-Script-Revision";

/** A project's scripts as the timeline plays them, and the compositions whose timeline can't be read. */
export const TranscriptListSchema = z.object({
  transcripts: z.array(TranscriptViewSchema),
  revisions: z.record(z.string(), z.string()).optional(),
  unreadable: z.array(z.object({ sourceFile: z.string(), reason: z.string() })),
});
/** A HyperFrames library item the project took files from, kept for its license and source. */
export const LibraryRecordSchema = z.object({
  name: z.string(),
  /** The registry tag it was read at. */
  ref: z.string(),
  /** Its folder in the HyperFrames registry, such as registry/blocks/lt-clean-bar. */
  source: z.string(),
  license: z.string().optional(),
  /** The item names no license, so it carries the registry repository's. */
  licenseInherited: z.literal(true).optional(),
  author: z.string().optional(),
  /** Project files it added, for "In this project" and the export summary. */
  files: z.array(z.string()),
});
export type LibraryRecord = z.infer<typeof LibraryRecordSchema>;
const LegacyDocumentSchema = z.looseObject({ schemaVersion: z.literal(1) });
/** Version 2 adds per-composition timeline settings. Older documents migrate on read. */
export const ProjectDocumentSchema = z.preprocess(
  (value) => {
    const legacy = LegacyDocumentSchema.safeParse(value);
    return legacy.success
      ? { ...legacy.data, schemaVersion: 2, timelines: {} }
      : value;
  },
  z.object({
    schemaVersion: z.literal(2),
    annotations: z.array(AnnotationSchema),
    transcripts: z.array(TranscriptSchema),
    timelines: z.record(z.string(), TimelineSettingsSchema),
    library: z.array(LibraryRecordSchema).optional(),
  }),
);
export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
/** Only while another project has the same name. Never written to the registry. */
export const ListedProjectSchema = ProjectSchema.extend({
  folderHint: z.string().optional(),
});
export type ListedProject = z.infer<typeof ListedProjectSchema>;
/** Active exports by project. A running export reports its whole percent. */
export const HomeExportsSchema = z.record(
  z.string(),
  z.union([z.literal("queued"), z.number().int().min(0).max(100)]),
);
export type HomeExports = z.infer<typeof HomeExportsSchema>;
/** What Home and the Compositions list show without loading an editable timeline. */
export const ProjectSummarySchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  /** Seconds. */
  duration: z.number().nonnegative(),
  clips: z.number().int().nonnegative(),
});
/** Control characters and bidirectional overrides would hide or reorder what a name shows. */
const showsAsWritten = (name: string) =>
  !/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u.test(name);
/** A project's display name: one line of text, shown on Home, in the header and in export names. */
export const ProjectNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a project name.")
  .max(120, "Keep the project name to 120 characters.")
  .refine(showsAsWritten, "A project name cannot contain control characters.");
/** A timeline's file name, before a copy number and `.html`, stays within 255 bytes. */
export const TIMELINE_NAME_BYTES = 200;
export const TimelineNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a timeline name.")
  .refine(showsAsWritten, "A timeline name cannot contain control characters.")
  .refine(
    (name) => new TextEncoder().encode(name).length <= TIMELINE_NAME_BYTES,
    `Keep the timeline name to ${TIMELINE_NAME_BYTES} bytes, so its file name fits.`,
  );
/** How long a new timeline in a project lasts until it is changed, in seconds. */
export const NEW_TIMELINE_SECONDS = 12;
export const CreateProjectSchema = z
  .object({
    name: ProjectNameSchema,
    width: ProjectFormatSchema.shape.width.default(defaultFormat.width),
    height: ProjectFormatSchema.shape.height.default(defaultFormat.height),
    fps: ProjectFormatSchema.shape.fps.default(defaultFormat.fps),
    duration: z
      .number()
      .finite()
      .min(1)
      .max(86_400)
      .optional()
      .describe(
        "Seconds the empty timeline lasts. Omit it to let the first clips set the length.",
      ),
  })
  .refine(withinPictureArea, pictureSizeRule);
export const DuplicateTimelineSchema = z.object({
  composition: z
    .string()
    .min(1)
    .default("index.html")
    .describe("The timeline to copy, a root-level .html file"),
  name: TimelineNameSchema.optional().describe(
    'Name of the copy, without .html. Defaults to "<name> copy"; a taken name gets a number',
  ),
});
export const RenameTimelineSchema = z.object({
  composition: z
    .string()
    .min(1)
    .describe(
      "The timeline to rename, a root-level .html file other than index.html",
    ),
  name: TimelineNameSchema.describe("The timeline's new name, without .html"),
});
export const NewTimelineSchema = z.object({
  name: TimelineNameSchema.optional().describe(
    'Name of the new timeline, without .html. Defaults to "Timeline 2", "Timeline 3" and so on; a taken name gets a number',
  ),
});
export const ImportProjectSchema = z.object({
  path: z.string().min(1),
  name: ProjectNameSchema.optional(),
});
export const RelocateProjectSchema = ImportProjectSchema.pick({ path: true });
export const RenameProjectSchema = z.object({ name: ProjectNameSchema });
/** A project being copied beside its original. `projectId` names the copy once it is on the list. */
export const DuplicateJobSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  name: z.string(),
  state: JobStateSchema,
  projectId: z.string().optional(),
});
export type DuplicateJob = z.infer<typeof DuplicateJobSchema>;
export const MAX_TRANSCRIPT_WORDS = 200_000;
export const TranscriptImportSchema = z.object({
  mediaPath: z
    .string()
    .min(1)
    .describe(
      "The project file the script is of, as media_list names it. Importing again replaces its words",
    ),
  sourceFile: z.string().default("index.html"),
  language: z.string().default("en"),
  words: z.array(WordSchema).min(1).max(MAX_TRANSCRIPT_WORDS),
});
/** The script edits a word selection takes: cut, restore, or tighten the pauses between its words. */
/** The seconds a tighten may leave of each pause. */
export const TIGHTEN_LEAVE = { min: 0.05, max: 2, initial: 0.25 } as const;
/** Whole frames a tighten takes out of a pause so `leave` seconds of it stay. */
export const tightenFrames = (pause: number, leave: number, rate: number) =>
  Math.floor((pause - leave) * rate + 1e-6);

export const ScriptEditFieldsSchema = z.object({
  noteId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The claimed review note this edit addresses; required when several notes are claimed",
    ),
  wordIds: z
    .array(z.string())
    .min(1)
    .max(200_000)
    .optional()
    .describe(
      "The words to cut or restore. For tighten, the stretch whose pauses to tighten; omit for the whole script",
    ),
  action: z.enum(["cut", "restore", "tighten"]),
  edges: z
    .array(z.enum(["opening", "ending"]))
    .max(2)
    .optional()
    .describe(
      "For a whole-script tighten only, also shorten the opening before the first word or the ending after the last word. These can include pictures, so only include them when requested.",
    ),
  leave: z
    .number()
    .min(TIGHTEN_LEAVE.min)
    .max(TIGHTEN_LEAVE.max)
    .optional()
    .describe(
      `For tighten: the seconds of pause to keep, ${TIGHTEN_LEAVE.min} to ${TIGHTEN_LEAVE.max}`,
    ),
  expectedVersion: z.string().optional(),
  expectedRevision: z
    .string()
    .optional()
    .describe(
      "Pass the timeline revision from transcripts_list or the preceding transcript_edit to refuse edits after the timeline changed.",
    ),
  expectedWordsVersion: z
    .string()
    .optional()
    .describe(
      "Pass the transcript's wordsVersion from transcripts_list to refuse edits if another import replaced the words.",
    ),
});
export const CutWordsSchema = ScriptEditFieldsSchema.transform(
  ({ wordIds, leave, edges, ...input }, context) => {
    if (edges?.length && (wordIds || input.action !== "tighten")) {
      context.addIssue({
        code: "custom",
        message:
          "Only a whole-script tighten can include the opening or ending.",
      });
      return z.NEVER;
    }
    if (input.action === "tighten") {
      if (leave !== undefined)
        return {
          ...input,
          action: input.action,
          leave,
          wordIds,
          ...(edges && { edges }),
        };
      context.addIssue({
        code: "custom",
        path: ["leave"],
        message: "Tighten needs the seconds of pause to leave.",
      });
      return z.NEVER;
    }
    if (wordIds) return { ...input, action: input.action, wordIds };
    context.addIssue({
      code: "custom",
      path: ["wordIds"],
      message: `${input.action === "cut" ? "Cut" : "Restore"} needs the words.`,
    });
    return z.NEVER;
  },
);
export const TranscribeInputSchema = TranscriptImportSchema.omit({
  words: true,
});
export const SourceSchema = z.object({
  path: z.string(),
  content: z.string(),
  version: z.string(),
});
export const SourceWriteSchema = z.object({
  noteId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The claimed review note this edit addresses; required when several notes are claimed",
    ),
  path: z.string().default("index.html"),
  content: z.string().max(10 * 1024 * 1024),
  expectedVersion: z
    .string()
    .min(1)
    .nullable()
    .describe(
      "Exact version from source_read, or null to create a new file without overwriting",
    ),
});
export const TranscriptJobSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  status: z.enum(["running", "complete", "failed", "cancelled"]),
  message: z.string(),
  progress: z.number(),
  transcriptId: z.string().optional(),
  filling: z.string().optional(),
  error: z.string().optional(),
});
export const TranscriptFillSchema = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["checking", "done"]) }),
  z.object({ status: z.literal("started"), job: TranscriptJobSchema }),
  z.object({
    status: z.literal("unavailable"),
    check: z.string(),
    gaps: z.array(z.object({ start: z.number(), end: z.number() })).min(1),
    reason: z.string(),
  }),
]);
export type TranscriptFill = z.infer<typeof TranscriptFillSchema>;
/** What a window that just opened shows as still going. */
export const RunningWorkSchema = z.object({
  transcription: TranscriptJobSchema.nullable(),
  mediaImport: z
    .object({
      id: z.string(),
      copied: z.number().optional(),
      total: z.number().optional(),
    })
    .nullable(),
});
export type RunningWork = z.infer<typeof RunningWorkSchema>;
/** A file a timeline plays, however many clips play it. */
export const MediaClipSchema = z.object({
  mediaPath: z.string(),
  sourceFile: z.string(),
  label: z.string(),
  kind: z.enum(["video", "audio"]),
  /** Clips playing it. */
  uses: z.number().int().positive(),
  /**
   * The editing proxy the preview plays for a video the browser cannot decode, such as HEVC or
   * ProRes. Absent for a video that plays as it is, or that the open timeline does not play.
   */
  proxy: JobStateSchema.optional(),
  /** A video's timeline filmstrip, done once every tile is made. */
  filmstrip: JobStateSchema.optional(),
});
export const MediaListSchema = z.object({ media: z.array(MediaClipSchema) });

export const MediaSourcesPageSchema = z.object({
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().nonnegative().default(0),
  /** Asking for a video's proxy starts making it. */
  composition: z
    .string()
    .min(1)
    .optional()
    .describe("Only the media this composition file places"),
});

export const HistoryPageSchema = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  before: z.string().min(1).max(128).optional(),
});

export type Point = z.infer<typeof PointSchema>;
export type Annotation = z.infer<typeof AnnotationSchema>;
export type AnnotationInput = z.input<typeof AnnotationInputSchema>;
export type TranscriptWord = z.infer<typeof WordSchema>;
export type Transcript = z.infer<typeof TranscriptSchema>;
export type TranscriptView = z.infer<typeof TranscriptViewSchema>;
export type TranscriptList = z.infer<typeof TranscriptListSchema>;
export type ProjectDocument = z.infer<typeof ProjectDocumentSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type CreateProjectInput = z.input<typeof CreateProjectSchema>;
export type TranscriptImport = z.infer<typeof TranscriptImportSchema>;
export type CutWords = z.infer<typeof CutWordsSchema>;
export type TightenEdges = NonNullable<
  z.infer<typeof ScriptEditFieldsSchema>["edges"]
>;
export type TranscriptJob = z.infer<typeof TranscriptJobSchema>;
export type MediaClip = z.infer<typeof MediaClipSchema>;

export const emptyProjectDocument = (): ProjectDocument => ({
  schemaVersion: 2,
  annotations: [],
  transcripts: [],
  timelines: {},
});
