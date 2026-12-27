import type { Project, Transcript } from "../../shared/project";
import { localMediaPath } from "../../shared/media";
import { isAudioKind } from "../../shared/timeline/schema";
import { cutWordRanges, playedRanges } from "../../shared/timeline/cutWords";
import type {
  Clip,
  SourceRanges,
  Timeline,
} from "../../shared/timeline/schema";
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

/** Where each scripted file's cut words lie in it, under every name the timeline's clips use for it. */
export async function cutWordsOf(
  project: Project,
  composition: string,
  transcripts: readonly Transcript[],
  { clips, fps }: Timeline,
): Promise<SourceRanges | undefined> {
  const found: SourceRanges = {};
  for (const transcript of transcripts) {
    if (transcript.sourceFile !== composition) continue;
    const { mediaPath, files } = await playedTranscript(
      project,
      transcript,
      clips,
    );
    const names = new Set(
      clips.flatMap(({ src }) => {
        const path = src === null ? null : localMediaPath(composition, src);
        return path !== null && files.get(path) === mediaPath ? src! : [];
      }),
    );
    if (!names.size) continue;
    const cut = cutWordRanges(
      transcript.words,
      playedRanges(clips, (src) => names.has(src), fps),
    );
    for (const name of names) found[name] = cut;
  }
  return Object.keys(found).length ? found : undefined;
}
