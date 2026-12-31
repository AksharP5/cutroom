import { readFile, readdir } from "node:fs/promises";
import { posix } from "node:path";
import { Worker } from "node:worker_threads";
import {
  beatFilePathForSrc,
  parseBeats,
  serializeBeats,
} from "@hyperframes/core/beats";
import type { MusicBeatAnalysis } from "@hyperframes/core/beats";
import { HttpError } from "../../shared/errors";
import { fitsOnDisk, MAX_FILENAME_BYTES } from "../../shared/filename";
import { mediaName, sourceUrl } from "../../shared/media";
import type { Project } from "../../shared/project";
import { BEATS_DIRECTORY } from "../../shared/timeline/beats";
import type { Beat, BeatFiles } from "../../shared/timeline/beats";
import { isNameTooLong, projectPath, projectWritePath } from "../projects/path";
import { isMissing } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { decodeSound, probeSound } from "../timeline/audio";

const ANALYSIS_RATE = 22_050;
/** Finding beats holds about 1.3 GB for an hour of sound. */
const MAX_SECONDS = 30 * 60;

type Found = Pick<
  MusicBeatAnalysis,
  "beatTimes" | "beatStrengths" | "bpm" | "bpmConfidence"
>;

/** The beats HyperFrames finds in a media file, worked out on its own thread. */
export async function findBeats(project: Project, path: string) {
  const absolute = await projectPath(project, path);
  const { durationSeconds: seconds } = await probeSound(absolute);
  if (seconds > MAX_SECONDS)
    throw new HttpError(
      422,
      `Beats can be found in files up to ${MAX_SECONDS / 60} minutes long.`,
    );
  const samples = await decodeSound(
    absolute,
    { from: 0, seconds },
    ANALYSIS_RATE,
  );
  const worker = new Worker(new URL("./beatsWorker.ts", import.meta.url));
  try {
    const { beatTimes, beatStrengths, bpm, bpmConfidence } =
      await new Promise<Found>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () =>
          reject(new Error("Finding beats stopped unexpectedly.")),
        );
        worker.postMessage({ samples, sampleRate: ANALYSIS_RATE }, [
          samples.buffer,
        ]);
      });
    if (!beatTimes.length)
      throw new HttpError(
        422,
        `No steady beat was found in ${mediaName(sourceUrl("index.html", path))}.`,
      );
    return {
      beats: beatTimes.map((time, index) => ({
        time,
        strength: beatStrengths[index]!,
      })),
      bpm: bpm ?? undefined,
      steady: bpmConfidence === "high",
    };
  } finally {
    await worker.terminate();
  }
}

/** Where HyperFrames keeps the beats of a media file, named by its path in the project. */
export function beatFilePath(path: string) {
  const file = beatFilePathForSrc(sourceUrl("index.html", path));
  if (!file) throw new Error(`${path} has no beat file.`);
  return file;
}

export const canSaveBeats = (path: string) =>
  fitsOnDisk(posix.basename(beatFilePath(path)));

export const BEAT_NAME_HINT = `To save beats, use a filename of ${MAX_FILENAME_BYTES - ".json".length} bytes or fewer including the extension.`;

const parsed = (content: string): Beat[] | null => {
  const file = parseBeats(content);
  return (
    file &&
    file.times
      .map((time, index) => ({ time, strength: file.strengths[index]! }))
      .sort((a, b) => a.time - b.time)
  );
};

/** A media file's beats with the text they were read from; both null when it has none. */
async function readBeatFile(project: Project, path: string) {
  const content = await projectPath(project, beatFilePath(path))
    .then((absolute) => readFile(absolute, "utf8"))
    .catch((error: unknown) => {
      if (
        isMissing(error) ||
        isNameTooLong(error) ||
        (error instanceof HttpError && error.status === 404)
      )
        return null;
      throw error;
    });
  return { content, beats: content === null ? null : parsed(content) };
}

export const readBeats = async (project: Project, path: string) =>
  (await readBeatFile(project, path)).beats ?? [];

/** Writes a media file's beats as part of the running mutation's history entry. */
export async function writeBeats(
  store: ProjectStore,
  project: Project,
  path: string,
  change: (beats: Beat[]) => Beat[],
) {
  const { content, beats } = await readBeatFile(project, path);
  const next = change(beats ?? []).sort((a, b) => a.time - b.time);
  const after = serializeBeats(
    next.map(({ time }) => time),
    next.map(({ strength }) => strength),
    path,
  );
  const file = beatFilePath(path);
  if (content === null) await store.createFile(project, [file], () => after);
  else
    store.writeFiles(project, [
      {
        sourceFile: file,
        absPath: await projectWritePath(project, file),
        before: content,
        after,
      },
    ]);
  return parsed(after) ?? [];
}

/** Every media file in the project that has beats. */
export async function listBeats(project: Project): Promise<BeatFiles> {
  const directory = await projectPath(project, BEATS_DIRECTORY).catch(
    () => null,
  );
  if (!directory) return { files: [] };
  const names = await readdir(directory, { recursive: true }).catch(() => []);
  const files = await Promise.all(
    names
      .map((name) => name.replaceAll("\\", "/"))
      .filter((name) => posix.extname(name) === ".json")
      .sort()
      .map(async (name) => {
        const path = name.slice(0, -".json".length);
        const beats = await readBeats(project, path).catch(() => []);
        return beats.length ? [{ path, beats }] : [];
      }),
  );
  return { files: files.flat() };
}
