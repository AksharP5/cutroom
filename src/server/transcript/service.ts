import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { hyperframesCacheDir } from "@hyperframes/core/cache-dir";
import { z } from "zod";
import type { CaptionHandEdit } from "../../shared/captions";
import { WordSchema } from "../../shared/project";
import type {
  CutWords,
  Project,
  ProjectDocument,
  Transcript,
  TranscriptFill,
  TranscriptImport,
  TranscriptJob,
  TranscriptList,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { createJobMachine } from "../../shared/jobs";
import type { HistoryWho } from "../history/historyLog";
import { randomClipId, toSeconds } from "../../shared/timeline/apply";
import { animationStayed } from "../../shared/timeline/labels";
import {
  emptyTimelineSettings,
  MAX_BATCH_COMMANDS,
  MAX_REMOVE_RANGES,
} from "../../shared/timeline/schema";
import type { CutMark, Timeline } from "../../shared/timeline/schema";
import { TimelineError } from "../../shared/timeline/errors";
import { readTimeline, revisionOf } from "../timeline/read";
import { taggedJson } from "../revalidate";
import { usedClipIds } from "../projects/ids";
import type { createTimelineRoutes } from "../timeline/routes";
import { projectPath, readSource } from "../projects/store";
import { projectWritePath } from "../projects/path";
import type { ProjectStore } from "../projects/store";
import { preparedScript, existingScript, transcriptMedia } from "./import";
import { nearbyCaptions } from "../captions/nearby";
import { followTranscript, placedCaptions } from "../captions/project";
import {
  cutCommands,
  cutEdges,
  keepAnimatedPieces,
  pausesLeft,
  restoreCommands,
  restoreTake,
  takeAudible,
  takePlays,
  takenPlaces,
  tightenCommands,
  uncuttableClips,
  transcriptView,
  wordsVersion,
} from "./cuts";
import { playedTranscript } from "./played";
import { audibleGaps } from "./gaps";
import { recognize, timedWords, type Recognizer } from "./recognize";
import {
  createOwnedDirectory,
  sweepOwnedDirectories,
} from "../hyperframes/ownedDirectories";
import { startMediaWorker } from "../media/process";
import {
  readCutNotes,
  readCutTakes,
  writeCutNotes,
  writeCutTakes,
} from "./cutNotes";
import { fileLevels } from "../media/levels";
import { mediaFingerprint } from "../media/cacheKeys";
import type { MediaService } from "../media/service";

const SCRATCH = "cutroom-transcribe";
/** Clears the work of transcriptions that ended with their Cutroom. */
export const sweepTranscriptions = () =>
  sweepOwnedDirectories(tmpdir(), SCRATCH);
const NormalizedWordsSchema = z.array(WordSchema);
export type TranscriptionJob = TranscriptJob;

const recordingVersion = async (path: string) =>
  Bun.hash(mediaFingerprint(path, await stat(path, { bigint: true }))).toString(
    36,
  );
const scriptVersion = (transcript: Transcript, recording: string) =>
  Bun.hash(recording + JSON.stringify(transcript)).toString(36);
type Fill = {
  media: MediaService;
  transcript: Transcript;
  gaps: ReturnType<typeof audibleGaps>;
  version: string;
  check: string;
};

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
  // These sizes match the models HyperFrames 0.10.69 pins; partial files must never trigger its downloader.
  const sizes: Readonly<Record<string, number>> = {
    tiny: 77_691_713,
    "tiny.en": 77_704_715,
    base: 147_951_465,
    "base.en": 147_964_211,
    small: 487_601_967,
    "small.en": 487_614_201,
    medium: 1_533_763_059,
    "medium.en": 1_533_774_781,
    "large-v1": 3_094_623_691,
    "large-v2": 3_094_623_691,
    "large-v3": 3_095_033_483,
    "large-v3-turbo": 1_624_555_275,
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
    transcribe?: Recognizer;
    workerUrl?: URL;
    /** Where peaks come from, so a Script cut's edges land in quiet; without it they keep word times. */
    media?: MediaService;
  } = {},
) {
  const jobs = new Map<string, TranscriptionJob>();
  const controllers = new Map<string, AbortController>();
  const running = new Set<Promise<void>>();
  const admitting = new Set<string>();
  const attempted = new Set<string>();
  const outcome = (check: string) =>
    Bun.file(join(store.dataDir, "script-checks", check));
  let disposed = false;
  const availability = dependencies.availability ?? transcriptionAvailability;
  /** Only a take that plays its own sound needs a waveform to show its pauses. */
  const viewOf = async (
    project: Project,
    transcript: Transcript,
    timeline: Timeline,
  ) => {
    const script = await playedTranscript(project, transcript, timeline.clips);
    const sound =
      dependencies.media && takeAudible(script, timeline)
        ? await fileLevels(dependencies.media, project, script.mediaPath)
        : undefined;
    return transcriptView(script, timeline, sound);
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
      ({ parsed }) => parsed,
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
    const [root, sourcePath] = await Promise.all([
      realpath(project.path),
      projectPath(project, input.sourceFile),
    ]);
    const sourceFile = relative(root, sourcePath).split(sep).join("/");
    const source = await readSource(project, sourceFile);
    const { timeline } = await played(
      project,
      sourceFile,
      source.content,
      document,
    );
    const mediaPath = await transcriptMedia(
      project,
      sourceFile,
      input.mediaPath,
      timeline,
    );
    return { sourceFile, mediaPath, source, timeline };
  };
  const importTranscript = async (
    project: Project,
    input: TranscriptImport,
    {
      signal,
      who,
      transcribedSource,
      replace = true,
    }: {
      signal?: AbortSignal;
      who?: HistoryWho;
      transcribedSource?: string;
      replace?: boolean;
    } = {},
  ) => {
    let cleared = 0;
    let handEdits: CaptionHandEdit[] = [];
    let replaced = false;
    const label = () =>
      !replaced
        ? "Import transcript"
        : [
            "Replace transcript",
            ...(cleared
              ? [
                  `clearing ${cleared} caption ${cleared === 1 ? "correction" : "corrections"}`,
                ]
              : []),
            ...(handEdits.length ? ["replacing edited captions"] : []),
          ].join(", ");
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
        const target = { ...input, mediaPath, sourceFile };
        const existing = await existingScript(
          project,
          target,
          document.transcripts,
          replace,
        );
        const transcript = preparedScript(target, existing);
        if (transcribedSource)
          await Bun.write(
            outcome(scriptVersion(transcript, transcribedSource)),
            "transcribed",
          );
        if (!existing) {
          document.transcripts.push(transcript);
          signal?.throwIfAborted();
          await store.writeDocument(project, document);
          return viewOf(project, transcript, timeline);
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
          { replaced: existing.words },
        );
        replaced = true;
        cleared = captions?.cleared ?? 0;
        handEdits = captions?.handEdits ?? [];
        // New words may reuse the old ones' ids, so the old words' cut notes go.
        const notes = await readCutNotes(project);
        if (notes[transcript.id]) {
          delete notes[transcript.id];
          await writeCutNotes(project, notes);
        }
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
        return viewOf(project, transcript, timeline);
      },
      who,
      { relabel: label },
    );
    return {
      ...value,
      replaced,
      captionCorrectionsCleared: cleared,
      captionHandEditsReplaced: handEdits,
    };
  };
  const cutWords = async (
    project: Project,
    transcriptId: string,
    input: CutWords,
    who?: HistoryWho,
    {
      captionTimes,
      summaryOnly,
    }: {
      captionTimes?: readonly number[];
      summaryOnly?: boolean;
    } = {},
  ) => {
    // What review marks: the pieces the cut changed and where footage left, not every piece it moved.
    let review: {
      shifted?: ReadonlyMap<string, number>;
      marks?: CutMark[];
      movement?: Awaited<ReturnType<typeof editInWindow>>["movement"];
    } = {};
    // Other tracks the edit also cut, or left empty time on, as a ripple delete names them.
    let ripples = "";
    let tightened = 0;
    let detectAnimation:
      Awaited<ReturnType<typeof editInWindow>>["detectAnimation"] | undefined;
    const label = () =>
      input.action === "tighten"
        ? `Tighten ${tightened} ${tightened === 1 ? "pause" : "pauses"} to ${input.leave} s${ripples}`
        : `${input.action === "cut" ? "Cut" : "Restore"} script words${ripples}`;
    const result = await store.mutateWithEntry(
      project,
      label(),
      async () => {
        const document = await store.document(project);
        const stored = document.transcripts.find(
          (item) => item.id === transcriptId,
        );
        if (!stored) throw new HttpError(404, "Transcript not found.");
        if (
          input.expectedWordsVersion !== undefined &&
          input.expectedWordsVersion !== wordsVersion(stored.words)
        )
          throw new HttpError(
            409,
            "The script changed. Select the words again.",
          );
        const validIds = new Set(stored.words.map((word) => word.id));
        if (input.wordIds?.some((id) => !validIds.has(id)))
          throw new HttpError(
            400,
            "A selected word is not in this transcript.",
          );
        const { sourceFile } = stored;
        const source = await readSource(project, sourceFile);
        const expectedRevision = revisionOf(
          project,
          sourceFile,
          source.version,
          document.timelines[sourceFile] ?? emptyTimelineSettings(),
        );
        if (
          (input.expectedVersion && input.expectedVersion !== source.version) ||
          (input.expectedRevision !== undefined &&
            input.expectedRevision !== expectedRevision)
        )
          throw new HttpError(
            409,
            "The composition changed. Check the timeline and select the words again.",
          );
        const parsed = await played(
          project,
          sourceFile,
          source.content,
          document,
        );
        const { timeline } = parsed;
        const transcript = await playedTranscript(
          project,
          stored,
          timeline.clips,
        );
        const wordIds = new Set(input.wordIds);
        const notes = await readCutNotes(project);
        // A copy takes an id no clip in the project has had, as timeline edits do.
        const used = new Set([
          ...(await usedClipIds(project)),
          ...timeline.clips.map((clip) => clip.id),
        ]);
        const sound = dependencies.media
          ? await fileLevels(dependencies.media, project, transcript.mediaPath)
          : undefined;
        if (
          input.action === "tighten" &&
          sound &&
          "missing" in sound &&
          sound.missing === "peaks building" &&
          takeAudible(transcript, timeline)
        )
          throw new HttpError(
            409,
            "Checking the waveform. Try Tighten again in a moment.",
          );
        const levels = sound && "levels" in sound ? sound.levels : undefined;
        const cut =
          input.action === "cut"
            ? cutCommands(transcript, timeline, wordIds, levels)
            : undefined;
        const newId = (base: string) => {
          const id = randomClipId(base, base, used);
          used.add(id);
          return id;
        };
        // With none of the take's file playing, Restore puts back the clips the last cut took.
        const take =
          input.action === "restore" && !takePlays(transcript, timeline)
            ? (await readCutTakes(project))[transcript.id]
            : undefined;
        const saved =
          take && (await played(project, sourceFile, take.html, document));
        const back =
          take &&
          saved &&
          Bun.deepEquals(saved.timeline.fps, timeline.fps) &&
          restoreTake(
            await playedTranscript(project, stored, saved.timeline.clips),
            timeline,
            wordIds,
            newId,
            { clips: saved.timeline.clips, places: take.places },
            levels,
            notes[transcript.id],
          );
        const plan =
          cut ??
          (back ? { commands: back.commands, removed: [] } : undefined) ??
          (input.action === "tighten"
            ? tightenCommands(
                transcript,
                timeline,
                input.leave,
                input.wordIds && wordIds,
                levels,
                input.edges,
                uncuttableClips(parsed, transcript),
              )
            : {
                commands: restoreCommands(
                  transcript,
                  timeline,
                  wordIds,
                  newId,
                  levels,
                  notes[transcript.id],
                ),
                removed: [],
              });
        const { commands, removed } = plan;
        const left = "left" in plan ? plan.left : [];
        const result = (
          after: Timeline,
          revision: string,
          notices?: string[],
        ) => {
          const view = transcriptView(transcript, after, sound);
          return {
            revision,
            ...((notices || left.length) && {
              notices: [
                ...(left.length ? [pausesLeft(left)] : []),
                ...(notices ?? []),
              ],
            }),
            ...(input.action === "tighten" && { left: left.length }),
            ...view,
            // With one script the edit already carries the whole list. The next
            // read still verifies it in case an Undo or a waveform changed it.
            ...(!summaryOnly &&
              document.transcripts.length === 1 && {
                transcriptsTag: taggedJson({
                  transcripts: [view],
                  unreadable: [],
                } satisfies TranscriptList).etag,
              }),
            removed: removed.map(({ from, to, also }) => ({
              start: toSeconds(from, timeline.fps),
              end: toSeconds(to, timeline.fps),
              also,
            })),
          };
        };
        tightened = removed.length;
        if (!commands.length) return result(timeline, expectedRevision);
        if (removed.length > MAX_REMOVE_RANGES)
          throw new HttpError(
            422,
            `Cutting these words takes ${removed.length} separate cuts, and one Script edit makes at most ${MAX_REMOVE_RANGES}. Select fewer words at once.`,
          );
        // A ripple trim and the attempt to rejoin the piece it reaches restore one edge.
        const count = commands.reduce((edits, command, index) => {
          const previous = commands[index - 1];
          return command.type === "join" &&
            command.skipUnsupportedSource &&
            previous?.type === "trim" &&
            previous.ripple &&
            previous.edge === "end" &&
            previous.clipId === command.from
            ? edits
            : edits + 1;
        }, 0);
        if (count > MAX_BATCH_COMMANDS)
          throw new HttpError(
            422,
            `Restoring these words takes ${count} timeline edits, and one Script edit makes at most ${MAX_BATCH_COMMANDS}. Select fewer words at once.`,
          );
        // Captions follow their words, so the cut may take a piece of them whole, though their
        // track leaves auto-select off; the edit places them again in the same undo step.
        const captionIds = new Set(
          (await placedCaptions(project, sourceFile, parsed))
            .filter((item) => item.captions.transcriptId === transcript.id)
            .map((item) => item.clipId),
        );
        const edited = await editInWindow(
          project,
          sourceFile,
          { commands, expectedRevision },
          true,
          captionIds,
          keepAnimatedPieces,
          back && saved
            ? new Map(
                [...back.clipboards].map(([id, clips]) => [
                  id,
                  {
                    composition: sourceFile,
                    clipIds: clips.map((clip) => clip.id),
                    parsed: saved,
                  },
                ]),
              )
            : undefined,
        ).catch((error: unknown) => {
          throw error instanceof TimelineError
            ? new HttpError(422, error.message)
            : error;
        });
        ripples = edited.ripples;
        review = {
          shifted: edited.shiftedClips,
          marks: edited.marks,
          movement: edited.movement,
        };
        // A cut notes the clip edges it trimmed for Restore, in place of any older notes for
        // these words. Restore leaves notes alone, so undoing it finds them again.
        const noting = cut
          ? { ...cut, before: timeline, wordIds }
          : back
            ? back.cut
            : undefined;
        if (noting) {
          const kept = (notes[transcript.id] ?? []).filter(
            ({ words }) => !words.some((id) => noting.wordIds.has(id)),
          );
          const added = [
            ...noting.silences,
            ...cutEdges(
              noting.before,
              edited.timeline,
              noting.removed,
              captionIds,
            ),
          ];
          if (
            added.length ||
            kept.length !== (notes[transcript.id]?.length ?? 0)
          )
            await writeCutNotes(project, {
              ...notes,
              [transcript.id]: [...kept, ...added],
            });
        }
        if (cut && !takePlays(transcript, edited.timeline)) {
          const places = takenPlaces(
            transcript,
            timeline,
            edited.timeline,
            cut.removed,
          );
          if (places.length)
            await writeCutTakes(project, {
              ...(await readCutTakes(project)),
              [transcript.id]: { html: source.content, places },
            });
        }
        detectAnimation = edited.detectAnimation;
        return {
          ...result(edited.timeline, edited.revision, edited.notices),
          ...(captionTimes && {
            nearbyCaptions: await nearbyCaptions(
              project,
              sourceFile,
              edited.timeline,
              captionTimes,
            ),
          }),
        };
      },
      who,
      { relabel: label },
    );
    // The edit is saved by now, so a failed check only loses the notice.
    const behind =
      (await detectAnimation?.().catch((error: unknown) => {
        console.error("Animation check failed", error);
      })) ?? [];
    const value = behind.length
      ? {
          ...result.value,
          notices: [...(result.value.notices ?? []), animationStayed(behind)],
        }
      : result.value;
    return { ...result, value, review, label: label() };
  };

  const addWords = async (
    project: Project,
    fill: Fill,
    words: Transcript["words"],
    signal: AbortSignal,
    who?: HistoryWho,
  ) => {
    signal.throwIfAborted();
    if (!words.length) return;
    await store.mutate(
      project,
      "Fill missing words",
      async () => {
        const document = await store.document(project);
        const current = document.transcripts.find(
          ({ id }) => id === fill.transcript.id,
        );
        const path = await projectPath(project, fill.transcript.mediaPath);
        if (
          !current ||
          scriptVersion(current, await recordingVersion(path)) !== fill.check
        )
          throw new Error(
            "The recording or transcript changed. No words were added.",
          );
        current.words = current.words
          .concat(words)
          .sort((a, b) => a.start - b.start);
        await Bun.write(
          outcome(scriptVersion(current, fill.version)),
          "filled",
        );
        signal.throwIfAborted();
        await store.writeDocument(project, document);
      },
      who,
    );
  };
  const start = async (
    project: Project,
    input: Omit<TranscriptImport, "words">,
    who?: HistoryWho,
    fill?: Fill,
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
          fill
            ? "Install whisper-cli and a local Whisper model, then reopen Script to find missing words."
            : "Local transcription needs whisper-cli and a complete local Whisper model. Set HYPERFRAMES_WHISPER_PATH and HYPERFRAMES_CACHE_DIR, or import a transcript.",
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
      const { mediaPath } =
        fill?.transcript ??
        (await readTarget(project, input, await store.document(project)));
      const inputPath = await projectPath(project, mediaPath);
      const transcribedSource =
        fill?.version ?? (await recordingVersion(inputPath));
      if (disposed)
        throw new HttpError(503, "The transcription service is shutting down.");
      const machine = createJobMachine();
      machine.transition({ status: "running", progress: 0 });
      const job: TranscriptJob = {
        id: randomUUID(),
        projectId: project.id,
        ...(fill && { filling: fill.transcript.id }),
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
        message: fill ? "Finding missing words" : "Preparing audio",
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
          const directory = (scratch = await createOwnedDirectory(
            tmpdir(),
            SCRATCH,
          ));
          controller.signal.throwIfAborted();
          const report = (progress: number) => {
            if (machine.state.status === "running")
              machine.transition({
                status: "running",
                progress: Math.min(0.95, progress),
              });
          };
          // A worker, so that a recognition of any length ends with this server.
          const inWorker = async (gaps?: Fill["gaps"]) => {
            const worker = startMediaWorker(
              {
                source: inputPath,
                directory,
                gaps,
                model,
                language: input.language,
              },
              dependencies.workerUrl ?? new URL("./worker.ts", import.meta.url),
              1000,
              (event) => {
                if (event.type === "progress") report(event.progress);
                if (event.type === "status") job.message = event.message;
              },
            );
            controller.signal.addEventListener("abort", worker.cancel);
            try {
              await (fill ? fill.media.yieldToViewer(worker) : worker.done);
            } finally {
              controller.signal.removeEventListener("abort", worker.cancel);
            }
            controller.signal.throwIfAborted();
            return Bun.file(join(directory, "words.json")).json();
          };
          if (fill) {
            const added = NormalizedWordsSchema.parse(
              await inWorker(fill.gaps),
            );
            await addWords(project, fill, added, controller.signal, who);
            await Bun.write(
              outcome(fill.check),
              added.length ? "added" : "none",
            );
            job.transcriptId = fill.transcript.id;
            job.message = added.length
              ? `Added ${added.length} words`
              : "No more words found";
            return;
          }
          const heard = dependencies.transcribe
            ? await recognize(
                {
                  input: inputPath,
                  dir: directory,
                  model,
                  language: input.language,
                },
                controller,
                (through) => report(through / Math.max(through + 5, 1)),
                (message) => {
                  job.message = message;
                },
                dependencies.transcribe,
              )
            : await inWorker();
          const { words, skipped, first } = timedWords(heard);
          if (!words.length)
            throw new Error(
              "Whisper found no words with usable times. Import a transcript or try another model.",
            );
          const transcript = await importTranscript(
            project,
            { ...input, words },
            { signal: controller.signal, who, transcribedSource },
          );
          job.transcriptId = transcript.id;
          job.message = `Transcribed ${words.length} words${transcript.captionHandEditsReplaced.length ? ". Its captions had been edited by hand and were laid out again" : ""}`;
          if (skipped)
            job.message += `. Skipped ${skipped} ${skipped === 1 ? "word" : "words"} with invalid times. Check the recording from ${first} s.`;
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
            if (
              fill &&
              machine.state.status === "cancelling" &&
              controller.signal.reason === "cancelled"
            )
              await Bun.write(outcome(fill.check), "cancelled");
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
    async fill(
      project: Project,
      id: string,
      who?: HistoryWho,
      dismiss?: string,
    ): Promise<TranscriptFill> {
      const running = [...jobs.values()].find(
        (job) => job.projectId === project.id && job.status === "running",
      );
      if (running?.filling === id) return { status: "started", job: running };
      if (running || admitting.has(project.id)) return { status: "checking" };
      const transcript = (await store.document(project)).transcripts.find(
        (item) => item.id === id,
      );
      if (!transcript || !dependencies.media) return { status: "done" };
      const path = await projectPath(project, transcript.mediaPath).catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        },
      );
      if (!path) return { status: "done" };
      const version = await recordingVersion(path);
      const check = scriptVersion(transcript, version);
      if (dismiss !== undefined) {
        if (dismiss !== check)
          throw new HttpError(409, "The recording or transcript changed.");
        await Bun.write(outcome(check), "dismissed");
        return { status: "done" };
      }
      if (attempted.has(check) || (await outcome(check).exists()))
        return { status: "done" };
      const sound = await fileLevels(
        dependencies.media,
        project,
        transcript.mediaPath,
      );
      if ("missing" in sound)
        return {
          status: sound.missing === "peaks building" ? "checking" : "done",
        };
      const gaps = audibleGaps(transcript.words, sound.levels);
      if (!gaps.length) {
        await Bun.write(outcome(check), "quiet");
        return { status: "done" };
      }
      try {
        const job = await start(project, transcript, who, {
          media: dependencies.media,
          transcript,
          gaps,
          version,
          check,
        });
        attempted.add(check);
        return { status: "started", job };
      } catch (error) {
        if (error instanceof HttpError && error.status === 409)
          return { status: "checking" };
        if (error instanceof HttpError && error.status === 503)
          return {
            status: "unavailable",
            check,
            gaps: gaps.map(({ start, end }) => ({ start, end })),
            reason: error.message,
          };
        throw error;
      }
    },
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
      controller.abort("cancelled");
      return this.getJob(id);
    },
    running: () => running.size + admitting.size > 0,
    runningJob: (projectId: string) =>
      [...jobs.values()].find(
        (job) => job.projectId === projectId && job.status === "running",
      ) ?? null,
    async dispose() {
      disposed = true;
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled([...running]);
    },
    list: async (project: Project, transcriptId?: string) => {
      const document = await store.document(project);
      const timelines = new Map<
        string,
        Promise<{ timeline: Timeline; revision: string } | string>
      >();
      const views = await Promise.all(
        document.transcripts.map(async (transcript) => {
          const { sourceFile } = transcript;
          let timeline = timelines.get(sourceFile);
          if (!timeline) {
            // A composition the editor can't read either leaves out only its own transcripts,
            // and says why.
            timeline = readSource(project, sourceFile)
              .then(({ content, version }) =>
                played(project, sourceFile, content, document).then(
                  ({ timeline }) => ({
                    timeline,
                    revision: revisionOf(
                      project,
                      sourceFile,
                      version,
                      document.timelines[sourceFile] ?? emptyTimelineSettings(),
                    ),
                  }),
                ),
              )
              .catch((error: unknown) => {
                if (error instanceof HttpError && error.status === 422)
                  return error.message;
                throw error;
              });
            timelines.set(sourceFile, timeline);
          }
          const read = await timeline;
          // Keep warnings for every composition, but only place the words we need.
          if (
            typeof read === "string" ||
            (transcriptId && transcript.id !== transcriptId)
          )
            return null;
          return viewOf(project, transcript, read.timeline);
        }),
      );
      const unreadable: TranscriptList["unreadable"] = [];
      const revisions: Record<string, string> = {};
      for (const [sourceFile, timeline] of timelines) {
        const read = await timeline;
        if (typeof read === "string")
          unreadable.push({ sourceFile, reason: read });
        else revisions[sourceFile] = read.revision;
      }
      return {
        transcripts: views.filter((view) => view !== null),
        revisions,
        unreadable,
      } satisfies TranscriptList;
    },
  };
}

export type TranscriptService = ReturnType<typeof createTranscriptService>;
