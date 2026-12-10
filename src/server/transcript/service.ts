import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { hyperframesCacheDir } from "@hyperframes/core/cache-dir";
import { z } from "zod";
import type { TranscribeOptions, TranscribeResult } from "hyperframes/api";
import { WordSchema } from "../../shared/project";
import type {
  CutWords,
  Project,
  ProjectDocument,
  TranscriptImport,
  TranscriptJob,
  TranscriptList,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { createJobMachine } from "../../shared/jobs";
import type { HistoryWho } from "../history/historyLog";
import { randomClipId, toSeconds } from "../../shared/timeline/apply";
import {
  emptyTimelineSettings,
  isAudioKind,
  MAX_BATCH_COMMANDS,
  MAX_REMOVE_RANGES,
} from "../../shared/timeline/schema";
import type { CutMark, Timeline } from "../../shared/timeline/schema";
import { TimelineError } from "../../shared/timeline/errors";
import { readTimeline } from "../timeline/read";
import { usedClipIds } from "../projects/ids";
import type { createTimelineRoutes } from "../timeline/routes";
import { projectPath, readSource } from "../projects/store";
import { canonicalAssetPath, projectWritePath } from "../projects/path";
import type { ProjectStore } from "../projects/store";
import { localMediaPath } from "../../shared/media";
import { followTranscript, placedCaptions } from "../captions/project";
import { cutCommands, cutEdges, restoreCommands, transcriptView } from "./cuts";
import { fileLevels } from "../media/levels";
import type { MediaService } from "../media/service";

const NormalizedWordsSchema = z.array(WordSchema);
export type TranscriptionJob = TranscriptJob;

export async function transcriptionAvailability() {
  const home = homedir();
  const binaryCandidates = [
    process.env.HYPERFRAMES_WHISPER_PATH,
    Bun.which("whisper-cli"),
    join(home, ".cache/hyperframes/whisper/whisper.cpp/build/bin/whisper-cli"),
  ].filter((item): item is string => !!item);
  const binary = binaryCandidates.find((path) => existsSync(path));
  const modelsDir = hyperframesCacheDir("whisper", "models");
  const installed: string[] = await readdir(modelsDir).catch(() => []);
  const preferred = [
    "ggml-small.en.bin",
    "ggml-base.en.bin",
    "ggml-small.bin",
    "ggml-base.bin",
    "ggml-tiny.en.bin",
    "ggml-tiny.bin",
    ...installed,
  ];
  const models = [...new Set(preferred)].filter(
    (name) => /^ggml-[a-z0-9.-]+\.bin$/.test(name) && installed.includes(name),
  );
  // These sizes match the pinned HyperFrames 0.9.26 models; partial files must never trigger its downloader.
  const sizes: Readonly<Record<string, number>> = {
    tiny: 77_691_713,
    "tiny.en": 77_704_715,
    base: 147_951_465,
    "base.en": 147_964_211,
    small: 487_601_967,
    "small.en": 487_614_201,
    medium: 1_533_763_059,
    "medium.en": 1_533_774_781,
  };
  const complete: string[] = [];
  for (const name of models) {
    const info = await stat(join(modelsDir, name)).catch(() => null);
    const model = name.replace(/^ggml-/, "").replace(/\.bin$/, "");
    if (info?.isFile() && sizes[model] === info.size) complete.push(name);
  }
  return {
    available: !!binary && complete.length > 0,
    binary: binary ?? null,
    modelsDir,
    models: complete,
    model: complete[0]?.replace(/^ggml-/, "").replace(/\.bin$/, "") ?? null,
  };
}

export function createTranscriptService(
  store: ProjectStore,
  /** Script cuts and restores are timeline edits, made through the engine. */
  editInWindow: ReturnType<typeof createTimelineRoutes>["editInWindow"],
  dependencies: {
    availability?: typeof transcriptionAvailability;
    transcribe?: (options: TranscribeOptions) => Promise<TranscribeResult>;
    /** Where peaks come from, so a Script cut's edges land in quiet; without it they keep word times. */
    media?: MediaService;
  } = {},
) {
  const jobs = new Map<string, TranscriptionJob>();
  const controllers = new Map<string, AbortController>();
  const running = new Set<Promise<void>>();
  const admitting = new Set<string>();
  let disposed = false;
  const availability = dependencies.availability ?? transcriptionAvailability;
  /** The file's levels if its peaks are made; a cut never waits for them. */
  const quietLevels = async (project: Project, path: string) => {
    if (!dependencies.media) return undefined;
    const sound = await fileLevels(dependencies.media, project, path);
    return "levels" in sound ? sound.levels : undefined;
  };
  /** The composition's timeline as the editor reads `html`; refused as the editor refuses it. */
  const played = (
    project: Project,
    sourceFile: string,
    html: string,
    document: ProjectDocument,
  ) =>
    readTimeline(
      project,
      sourceFile,
      html,
      document.timelines[sourceFile] ?? emptyTimelineSettings(),
    ).then(
      ({ parsed }) => parsed.timeline,
      (error: unknown) => {
        throw error instanceof TimelineError
          ? new HttpError(422, error.message)
          : error;
      },
    );
  /**
   * The composition, by its canonical path, and the file as its clips name it. Refused when no
   * clip in it plays the file, by any name.
   */
  const readTarget = async (
    project: Project,
    input: Pick<TranscriptImport, "sourceFile" | "mediaPath">,
    document: ProjectDocument,
  ) => {
    const [root, sourcePath, wanted] = await Promise.all([
      realpath(project.path),
      projectPath(project, input.sourceFile),
      canonicalAssetPath(project, input.mediaPath),
    ]);
    if (!wanted)
      throw new HttpError(404, `${input.mediaPath} is not a project file.`);
    const sourceFile = relative(root, sourcePath).split(sep).join("/");
    const source = await readSource(project, sourceFile);
    const timeline = await played(
      project,
      sourceFile,
      source.content,
      document,
    );
    const named = [
      ...new Set(
        timeline.clips.flatMap((clip) =>
          (clip.kind === "video" || isAudioKind(clip.kind)) && clip.src
            ? (localMediaPath(sourceFile, clip.src) ?? [])
            : [],
        ),
      ),
    ];
    // By the file itself, so a link to it, or a name a URL would decode, finds the right one.
    // Only the requested path is checked strictly. Another clip's path that can't be resolved,
    // for whatever reason, is not this file.
    const mediaPath = (
      await Promise.all(
        named.map(async (path) =>
          (await canonicalAssetPath(project, path).catch(() => null)) === wanted
            ? path
            : null,
        ),
      )
    ).find((path) => path !== null);
    if (!mediaPath)
      throw new HttpError(
        422,
        `No clip in ${sourceFile} plays ${input.mediaPath}.`,
      );
    return { sourceFile, mediaPath, source, timeline };
  };
  const importTranscript = async (
    project: Project,
    input: TranscriptImport,
    { signal, who }: { signal?: AbortSignal; who?: HistoryWho } = {},
  ) => {
    if (new Set(input.words.map((word) => word.id)).size !== input.words.length)
      throw new HttpError(400, "Transcript word IDs must be unique.");
    if (
      input.words.some(
        (word, index) =>
          index > 0 && word.start < input.words[index - 1]!.start,
      )
    )
      throw new HttpError(
        400,
        "Transcript words must be ordered by their source timestamps.",
      );
    let cleared = 0;
    let replaced = false;
    const label = () =>
      !replaced
        ? "Import transcript"
        : cleared
          ? `Replace transcript, clearing ${cleared} caption ${cleared === 1 ? "correction" : "corrections"}`
          : "Replace transcript";
    const { value } = await store.mutateWithEntry(
      project,
      label(),
      async () => {
        signal?.throwIfAborted();
        const document = await store.document(project);
        const { sourceFile, mediaPath, source, timeline } = await readTarget(
          project,
          input,
          document,
        );
        // One script per file per timeline: importing again replaces its words and keeps its id.
        const existing = document.transcripts.find(
          (transcript) =>
            transcript.sourceFile === sourceFile &&
            transcript.mediaPath === mediaPath,
        );
        const transcript = {
          id: existing?.id ?? randomUUID(),
          sourceFile,
          mediaPath,
          language: input.language,
          words: input.words,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        if (!existing) {
          document.transcripts.push(transcript);
          signal?.throwIfAborted();
          await store.writeDocument(project, document);
          return transcriptView(transcript, timeline);
        }
        document.transcripts[document.transcripts.indexOf(existing)] =
          transcript;
        // Its captions follow the new words in the same step. Captions that can't be read back
        // refuse the import: left as they are, they would name the old words by ids that now
        // name others.
        const captions = await followTranscript(
          project,
          transcript,
          sourceFile,
          source.content,
          document.timelines[sourceFile] ?? emptyTimelineSettings(),
          undefined,
          undefined,
          existing.words,
        );
        replaced = true;
        cleared = captions?.cleared ?? 0;
        signal?.throwIfAborted();
        await store.writeDocument(
          project,
          document,
          captions
            ? [
                ...captions.files,
                {
                  sourceFile,
                  absPath: await projectWritePath(project, sourceFile),
                  before: source.content,
                  after: captions.html,
                  expectedVersion: source.version,
                },
              ]
            : [],
        );
        return transcriptView(transcript, timeline);
      },
      who,
      { relabel: label },
    );
    return { ...value, replaced, captionCorrectionsCleared: cleared };
  };
  const cutWords = async (
    project: Project,
    transcriptId: string,
    input: CutWords,
    who?: HistoryWho,
  ) => {
    // What review marks: the pieces the cut changed and where footage left, not every piece it moved.
    let review: { shifted?: ReadonlySet<string>; marks?: CutMark[] } = {};
    // Other tracks the edit also cut, or left empty time on, as a ripple delete names them.
    let ripples = "";
    const label = () =>
      `${input.action === "cut" ? "Cut" : "Restore"} script words${ripples}`;
    const result = await store.mutateWithEntry(
      project,
      label(),
      async () => {
        const document = await store.document(project);
        const transcript = document.transcripts.find(
          (item) => item.id === transcriptId,
        );
        if (!transcript) throw new HttpError(404, "Transcript not found.");
        const validIds = new Set(transcript.words.map((word) => word.id));
        if (input.wordIds.some((id) => !validIds.has(id)))
          throw new HttpError(
            400,
            "A selected word is not in this transcript.",
          );
        const { sourceFile } = transcript;
        const source = await readSource(project, sourceFile);
        if (input.expectedVersion && input.expectedVersion !== source.version)
          throw new HttpError(
            409,
            "The composition changed. Refresh the script before cutting.",
          );
        const timeline = await played(
          project,
          sourceFile,
          source.content,
          document,
        );
        const wordIds = new Set(input.wordIds);
        // A copy takes an id no clip in the project has had, as timeline edits do.
        const used = new Set([
          ...(await usedClipIds(project)),
          ...timeline.clips.map((clip) => clip.id),
        ]);
        const { commands, removed } =
          input.action === "cut"
            ? cutCommands(
                transcript,
                timeline,
                wordIds,
                await quietLevels(project, transcript.mediaPath),
              )
            : {
                commands: restoreCommands(
                  transcript,
                  timeline,
                  wordIds,
                  (base) => {
                    const id = randomClipId(base, base, used);
                    used.add(id);
                    return id;
                  },
                  await quietLevels(project, transcript.mediaPath),
                ),
                removed: [],
              };
        const result = (after: Timeline) => ({
          ...transcriptView(transcript, after),
          removed: removed.map(({ from, to, also }) => ({
            start: toSeconds(from, timeline.fps),
            end: toSeconds(to, timeline.fps),
            also,
          })),
        });
        if (!commands.length) return result(timeline);
        if (removed.length > MAX_REMOVE_RANGES)
          throw new HttpError(
            422,
            `Cutting these words takes ${removed.length} separate cuts, and one Script edit makes at most ${MAX_REMOVE_RANGES}. Select fewer words at once.`,
          );
        if (commands.length > MAX_BATCH_COMMANDS)
          throw new HttpError(
            422,
            `Restoring these words takes ${commands.length} timeline edits, and one Script edit makes at most ${MAX_BATCH_COMMANDS}. Select fewer words at once.`,
          );
        // Captions follow their words, so the cut may take a piece of them whole, though their
        // track leaves auto-select off; the captions are placed again below.
        const captionIds = new Set(
          (await placedCaptions(project, sourceFile, source.content))
            .filter((item) => item.captions.transcriptId === transcript.id)
            .map((item) => item.clipId),
        );
        const edited = await editInWindow(
          project,
          sourceFile,
          () => commands,
          true,
          captionIds,
        ).catch((error: unknown) => {
          throw error instanceof TimelineError
            ? new HttpError(422, error.message)
            : error;
        });
        ripples = edited.ripples;
        review = { shifted: edited.shiftedClipIds, marks: edited.marks };
        // Captions of these words follow the edit in the same undo step.
        const cut = await readSource(project, sourceFile);
        const captions = await followTranscript(
          project,
          transcript,
          sourceFile,
          cut.content,
          document.timelines[sourceFile] ?? emptyTimelineSettings(),
          undefined,
          new Set(timeline.clips.map((clip) => clip.id)),
        ).catch((error: unknown) => {
          // Captions that cannot be read back stay as they are; the edit still applies.
          if (error instanceof HttpError) return null;
          throw error;
        });
        if (captions)
          store.writeFiles(project, [
            ...captions.files,
            {
              sourceFile,
              absPath: await projectWritePath(project, sourceFile),
              before: cut.content,
              after: captions.html,
              expectedVersion: cut.version,
            },
          ]);
        // A cut notes the clip edges it trimmed for Restore; any cut or restore of these words
        // drops the notes it had for them.
        const saved = await store.document(project);
        const script = saved.transcripts.find(({ id }) => id === transcript.id);
        if (script) {
          const kept = (script.cutEdges ?? []).filter(
            ({ words }) => !words.some((id) => wordIds.has(id)),
          );
          const added =
            input.action === "cut"
              ? cutEdges(timeline, edited.timeline, removed, captionIds).map(
                  (note) => ({ id: randomUUID(), ...note }),
                )
              : [];
          if (added.length || kept.length !== (script.cutEdges ?? []).length) {
            const notes = [...kept, ...added];
            if (notes.length) script.cutEdges = notes;
            else delete script.cutEdges;
            await store.writeDocument(project, saved);
          }
        }
        return result(edited.timeline);
      },
      who,
      { relabel: label },
    );
    return { ...result, review, label: label() };
  };

  const start = async (
    project: Project,
    input: Omit<TranscriptImport, "words">,
    who?: HistoryWho,
  ) => {
    if (disposed)
      throw new HttpError(503, "The transcription service is shutting down.");
    if (
      admitting.has(project.id) ||
      [...jobs.values()].some(
        (job) => job.projectId === project.id && job.status === "running",
      )
    )
      throw new HttpError(409, "This project is already being transcribed.");
    admitting.add(project.id);
    try {
      const installed = await availability();
      if (!installed.available || !installed.model)
        throw new HttpError(
          503,
          "Local transcription needs whisper-cli and a complete local Whisper model. Set HYPERFRAMES_WHISPER_PATH and HYPERFRAMES_CACHE_DIR, or import a transcript.",
        );
      const nonEnglish =
        input.language !== "en" && input.language !== "english";
      const modelName = installed.models.find(
        (name) => !nonEnglish || !name.endsWith(".en.bin"),
      );
      if (!modelName)
        throw new HttpError(
          503,
          "This language needs an installed multilingual Whisper model.",
        );
      const model = modelName.replace(/^ggml-/, "").replace(/\.bin$/, "");
      const { mediaPath } = await readTarget(
        project,
        input,
        await store.document(project),
      );
      const inputPath = await projectPath(project, mediaPath);
      if (disposed)
        throw new HttpError(503, "The transcription service is shutting down.");
      const machine = createJobMachine();
      machine.transition({ status: "running", progress: 0 });
      const job: TranscriptJob = {
        id: randomUUID(),
        projectId: project.id,
        get status() {
          switch (machine.state.status) {
            case "done":
              return "complete";
            case "failed":
              return "failed";
            case "cancelled":
              return "cancelled";
            default:
              return "running";
          }
        },
        message: "Preparing audio",
        get progress() {
          return machine.state.progress;
        },
      };
      const controller = new AbortController();
      jobs.set(job.id, job);
      controllers.set(job.id, controller);
      const run = (async () => {
        let scratch: string | undefined;
        let failure: string | undefined;
        let cleanupFailure: string | undefined;
        try {
          scratch = await mkdtemp(join(tmpdir(), "cutroom-transcribe-"));
          controller.signal.throwIfAborted();
          const transcribe =
            dependencies.transcribe ??
            (await import("hyperframes/api")).transcribe;
          controller.signal.throwIfAborted();
          const result = await transcribe({
            input: inputPath,
            dir: scratch,
            engine: "whisper",
            model,
            language: input.language,
            installRuntime: false,
            signal: controller.signal,
            onStatus: (message) => {
              job.message = message;
            },
            onProgress: (event) => {
              if (event.type === "progress" && event.phase === "download")
                controller.abort(
                  new Error(
                    "The installed model changed while transcription was starting.",
                  ),
                );
              if (event.type === "words" && machine.state.status === "running")
                machine.transition({
                  status: "running",
                  progress: Math.min(
                    0.95,
                    event.through / Math.max(event.through + 5, 1),
                  ),
                });
            },
          });
          controller.signal.throwIfAborted();
          if (result.kind !== "transcribed")
            throw new Error("The transcription engine returned no transcript.");
          const raw: unknown = JSON.parse(
            await readFile(result.transcriptPath, "utf8"),
          );
          const words = NormalizedWordsSchema.parse(raw);
          const transcript = await importTranscript(
            project,
            { ...input, words },
            { signal: controller.signal, who },
          );
          job.transcriptId = transcript.id;
          job.message = `Transcribed ${words.length} words`;
        } catch (error) {
          // A completed history write wins a late abort; only an interrupted operation cancels.
          if (controller.signal.aborted)
            machine.transition({
              status: "cancelling",
              progress: machine.state.progress,
            });
          failure = error instanceof Error ? error.message : String(error);
          job.error = failure;
          job.message = controller.signal.aborted
            ? "Transcription cancelled"
            : "Transcription failed";
        } finally {
          try {
            if (scratch) await rm(scratch, { recursive: true, force: true });
          } catch (error) {
            cleanupFailure =
              error instanceof Error ? error.message : String(error);
            job.error = cleanupFailure;
            job.message = "Transcription cleanup failed";
          }
          controllers.delete(job.id);
          if (cleanupFailure)
            machine.transition({
              status: "failed",
              progress: machine.state.progress,
              error: cleanupFailure,
            });
          else if (machine.state.status === "cancelling")
            machine.transition({
              status: "cancelled",
              progress: machine.state.progress,
            });
          else if (failure)
            machine.transition({
              status: "failed",
              progress: machine.state.progress,
              error: failure,
            });
          else machine.transition({ status: "done", progress: 1 });
        }
      })();
      running.add(run);
      void run.finally(() => running.delete(run));
      return job;
    } finally {
      admitting.delete(project.id);
    }
  };
  return {
    importTranscript,
    cutWords,
    start,
    availability,
    getJob(id: string) {
      const job = jobs.get(id);
      if (!job) throw new HttpError(404, "Transcription job not found.");
      return job;
    },
    cancel(id: string) {
      const controller = controllers.get(id);
      if (!controller)
        throw new HttpError(404, "Running transcription not found.");
      controller.abort();
      return this.getJob(id);
    },
    async dispose() {
      disposed = true;
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled([...running]);
    },
    list: async (project: Project) => {
      const document = await store.document(project);
      const timelines = new Map<string, Promise<Timeline | string>>();
      const views = await Promise.all(
        document.transcripts.map(async (transcript) => {
          const { sourceFile } = transcript;
          let timeline = timelines.get(sourceFile);
          if (!timeline) {
            // A composition the editor can't read either leaves out only its own transcripts,
            // and says why.
            timeline = readSource(project, sourceFile)
              .then(({ content }) =>
                played(project, sourceFile, content, document),
              )
              .catch((error: unknown) => {
                if (error instanceof HttpError && error.status === 422)
                  return error.message;
                throw error;
              });
            timelines.set(sourceFile, timeline);
          }
          const read = await timeline;
          return typeof read === "string"
            ? null
            : transcriptView(transcript, read);
        }),
      );
      const unreadable: TranscriptList["unreadable"] = [];
      for (const [sourceFile, timeline] of timelines) {
        const read = await timeline;
        if (typeof read === "string")
          unreadable.push({ sourceFile, reason: read });
      }
      return {
        transcripts: views.filter((view) => view !== null),
        unreadable,
      } satisfies TranscriptList;
    },
  };
}

export type TranscriptService = ReturnType<typeof createTranscriptService>;
