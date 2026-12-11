import type { Project, Transcript } from "../../shared/project";
import { localMediaPath } from "../../shared/media";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip } from "../../shared/timeline/schema";
import { canonicalAssetPath } from "../projects/path";
import type { PlayedTranscript } from "./cuts";

/**
 * The transcript as its timeline plays it: its file by the path it owns, and every name the clips
 * give that file. A link to the file is the same take; a path that can't be resolved is only itself.
 */
export async function playedTranscript(
  project: Project,
  transcript: Transcript,
  clips: readonly Clip[],
): Promise<PlayedTranscript> {
  const owned = async (path: string) =>
    (await canonicalAssetPath(project, path).catch(() => null)) ?? path;
  const mediaPath = await owned(transcript.mediaPath);
  const named = new Set(
    clips.flatMap((clip) =>
      (clip.kind === "video" || isAudioKind(clip.kind)) && clip.src
        ? (localMediaPath(transcript.sourceFile, clip.src) ?? [])
        : [],
    ),
  );
  const names = new Set([transcript.mediaPath]);
  await Promise.all(
    [...named].map(async (path) => {
      if ((await owned(path)) === mediaPath) names.add(path);
    }),
  );
  return { ...transcript, mediaPath, names };
}
