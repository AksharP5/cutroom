import type { Project, Transcript } from "../../shared/project";
import { localMediaPath } from "../../shared/media";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip } from "../../shared/timeline/schema";
import { canonicalAssetPath } from "../projects/path";
import type { PlayedTranscript } from "./cuts";

/**
 * The transcript as its timeline plays it: its file, and each file the clips name, by the path it
 * owns. A link to a file is the same file; a path that can't be resolved is only itself.
 */
export async function playedTranscript(
  project: Project,
  transcript: Transcript,
  clips: readonly Clip[],
): Promise<PlayedTranscript> {
  const owned = async (path: string) =>
    [
      path,
      (await canonicalAssetPath(project, path).catch(() => null)) ?? path,
    ] as const;
  const named = new Set(
    clips.flatMap((clip) =>
      (clip.kind === "video" || isAudioKind(clip.kind)) && clip.src
        ? (localMediaPath(transcript.sourceFile, clip.src) ?? [])
        : [],
    ),
  );
  const [[, mediaPath], ...files] = await Promise.all(
    [transcript.mediaPath, ...named].map(owned),
  );
  return { ...transcript, mediaPath, files: new Map(files) };
}
