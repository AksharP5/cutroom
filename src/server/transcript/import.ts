import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import type {
  Project,
  Transcript,
  TranscriptImport,
  TranscriptWord,
} from "../../shared/project";
import { TranscriptImportSchema } from "../../shared/project";
import {
  AttachmentSchema,
  transcriptPayload,
} from "../../shared/transcriptInput";
import type { Attachment } from "../../shared/transcriptInput";
import { formatValidationError } from "../../shared/validationError";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Timeline } from "../../shared/timeline/schema";
import { canonicalAssetPath, resolveProjectPath } from "../projects/path";
import { protectedPath } from "../../shared/sourcePaths";

async function readWords(project: Project, file: string) {
  const { absolute: path, path: owned } = await resolveProjectPath(
    project,
    file,
  );
  if (protectedPath(file) || protectedPath(owned) || !/\.json$/i.test(owned))
    throw new HttpError(400, "Choose a project JSON transcript.");
  const info = await stat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024)
    throw new HttpError(400, "Choose a JSON file up to 32 MB.");
  const data: unknown = await Bun.file(path)
    .json()
    .catch((error: unknown) => {
      if (error instanceof SyntaxError)
        throw new HttpError(400, "The transcript is not valid JSON.");
      throw error;
    });
  return transcriptPayload(data);
}

export async function importWords(
  project: Project,
  sourceFile: string,
  input: Attachment,
) {
  const { mediaPath, file } = input;
  if (
    [file, input.words, input.whisperX].filter((value) => value !== undefined)
      .length !== 1
  )
    throw new HttpError(400, "Supply exactly one of words, whisperX or file.");
  let payload = input;
  if (file) {
    const parsed = AttachmentSchema.safeParse({
      mediaPath,
      ...(await readWords(project, file)),
    });
    if (!parsed.success)
      throw new HttpError(400, formatValidationError(parsed.error));
    payload = parsed.data;
  }
  const { whisperX } = payload;
  let skippedWords = 0;
  const words: TranscriptWord[] = [];
  if (whisperX) {
    const tokens = whisperX.word_segments?.length
      ? whisperX.word_segments
      : (whisperX.segments?.flatMap((segment) => segment.words ?? []) ?? []);
    for (const [i, { word, start, end }] of tokens.entries()) {
      if (
        start == null ||
        end == null ||
        start < 0 ||
        end <= start ||
        !word.trim()
      ) {
        skippedWords++;
        continue;
      }
      words.push({ id: `word-${i + 1}`, text: word.trim(), start, end });
    }
    if (!words.length)
      throw new HttpError(
        400,
        "No timed words found. Supply WhisperX word_segments or segments with word timestamps.",
      );
  } else {
    for (const [i, word] of (payload.words ?? []).entries())
      words.push(
        "w" in word
          ? { id: `word-${i + 1}`, text: word.w, start: word.s, end: word.e }
          : word,
      );
  }
  const result = TranscriptImportSchema.safeParse({
    sourceFile,
    mediaPath,
    language: input.language ?? whisperX?.language,
    words,
  });
  if (!result.success)
    throw new HttpError(400, formatValidationError(result.error));
  return { input: result.data, skippedWords };
}

export async function transcriptMedia(
  project: Project,
  sourceFile: string,
  path: string,
  timeline: Timeline,
) {
  const wanted = await canonicalAssetPath(project, path);
  if (!wanted) throw new HttpError(404, `${path} is not a project file.`);
  const named = new Set(
    timeline.clips.flatMap((clip) =>
      (clip.kind === "video" || isAudioKind(clip.kind)) && clip.src
        ? (localMediaPath(sourceFile, clip.src) ?? [])
        : [],
    ),
  );
  if (named.has(path)) return path;
  const matches = await Promise.all(
    [...named].map(async (name) =>
      (await canonicalAssetPath(project, name).catch(() => null)) === wanted
        ? name
        : null,
    ),
  );
  const match = matches.find((name) => name !== null);
  if (match) return match;
  throw new HttpError(422, `No clip in ${sourceFile} plays ${path}.`);
}

export function preparedScript(
  input: TranscriptImport,
  existing?: Transcript,
): Transcript {
  const { words } = input;
  if (new Set(words.map((word) => word.id)).size !== words.length)
    throw new HttpError(400, "Transcript word IDs must be unique.");
  if (words.some((word, i) => i > 0 && word.start < words[i - 1]!.start))
    throw new HttpError(
      400,
      "Transcript words must be ordered by their source timestamps.",
    );
  return {
    sourceFile: input.sourceFile,
    mediaPath: input.mediaPath,
    language: input.language,
    words,
    id: existing?.id ?? randomUUID(),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
}

/** Match aliases again inside the save, since another editor can attach a script while the edit is prepared. */
export async function existingScript(
  project: Project,
  { sourceFile, mediaPath }: Pick<Transcript, "sourceFile" | "mediaPath">,
  transcripts: readonly Transcript[],
  replace = false,
) {
  const wanted = await canonicalAssetPath(project, mediaPath);
  if (!wanted) throw new HttpError(404, `${mediaPath} is not a project file.`);
  for (const transcript of transcripts) {
    if (transcript.sourceFile !== sourceFile) continue;
    if (
      transcript.mediaPath !== mediaPath &&
      (await canonicalAssetPath(project, transcript.mediaPath).catch(
        () => null,
      )) !== wanted
    )
      continue;
    if (!replace)
      throw new HttpError(
        409,
        "This recording already has a script. Omit the transcript to keep it. To replace the words and reset captions, use transcript_import with replace set to true.",
      );
    return transcript;
  }
}
