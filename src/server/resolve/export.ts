import { activeVersion, mediaVersions } from "../../shared/timeline/versions";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { runFfprobe } from "@hyperframes/engine";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { audioClockFilter } from "@hyperframes/parsers/media-streams";
import { hasCode } from "../../local/mediaImport";
import { HttpError } from "../../shared/errors";
import { localMediaPath, mediaKind, mediaName } from "../../shared/media";
import { EXPORT_NAME_LIMIT } from "../../shared/export";
import { filenameStem, MAX_FILENAME_BYTES } from "../../shared/filename";
import type { ResolveExport } from "../../shared/export";
import type { Project } from "../../shared/project";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import {
  clipPlacement,
  elementBounds,
  resolveClip,
} from "../../shared/timeline/clipTiming";
import {
  secondsOf,
  soundSource,
  sourceSeconds,
} from "../../shared/timeline/piece";
import { documentRampRuns, runId } from "../../shared/timeline/rampRuns";
import type { RampRun } from "../../shared/timeline/rampRuns";
import { speedPoints, withRateLane } from "../../shared/timeline/speed";
import { formatTimecode } from "../../shared/timeline/timecode";
import { readProjectLut } from "../grade/luts";
import { createStaging } from "../hyperframes/ownedDirectories";
import { sliceRun } from "../hyperframes/rampAudio";
import { prepareLocalRun } from "../hyperframes/rampSource";
import {
  isMatroska,
  localMediaInputOptions,
  recordingFilter,
} from "../media/input";
import { firstSoundTime } from "../media/pictureIndex";
import {
  projectPath,
  projectStatePath,
  unavailableProjectFile,
} from "../projects/path";
import { isScene, layerTracks } from "./layers";
import { needsGradeCapture } from "../../shared/timeline/grade";
import type { LayerTrack, TransitionEdge } from "./layers";
import { isSound, isSpeedRamped, label, planResolveTimeline } from "./plan";
import { writeResolveImporter } from "./importer";
import type { ClipMedia } from "./plan";
import { probeMedia } from "./probe";
import type { MediaFacts } from "./probe";
import { oneLine, wellFormed } from "./text";
import { storedTimeline } from "../timeline/composition";
import { tied } from "../tied";
import { pooled } from "../pooled";
import {
  RANDOM_NAME,
  ownerMark,
  sweepUnfinished,
  unfinishedName,
} from "../unfinished";

/** A name Cutroom writes inside the export folder: one path segment, no hidden or control characters. */
export const safeName = (name: string, fallback: string) =>
  filenameStem(
    wellFormed(
      name
        .replace(/[/\\\x00-\x1f\x7f]/g, "-")
        .replace(/^[.\s]+/, "")
        .trim(),
    ),
    EXPORT_NAME_LIMIT,
    120,
  ) || fallback;

const staging = unfinishedName("\\.cutroom-render-", RANDOM_NAME);

/** Removes a package an earlier export never finished, and answers whether there was one. */
export async function sweepPackage(folder: string) {
  if (!(await sweepUnfinished(folder, staging))) return false;
  return rmdir(folder).then(
    () => true,
    () => false,
  );
}

/** Claims a new folder in `directory`, adding a number when the name is taken. */
async function claimFolder(directory: string, name: string) {
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? "" : ` ${number}`;
    const path = join(
      directory,
      filenameStem(name, MAX_FILENAME_BYTES - suffix.length) + suffix,
    );
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (await sweepPackage(path).catch(() => false)) number--;
    }
  }
}

export interface ResolveSource {
  project: Project;
  /** The composition's path in the project, such as index.html. */
  composition: string;
  /** The name the timeline and its folder take. */
  name: string;
  timeline: Timeline;
  size: { width: number; height: number };
  /** Image variables' current files, by variable id. */
  images: ReadonlyMap<string, string>;
}

/** Each clip's local media: only files inside the project, which the timeline names. */
async function clipMedia(source: ResolveSource) {
  const { project, composition, timeline } = source;
  const probes = new Map<string, Promise<MediaFacts | null>>();
  const offline = new Set<string>();
  /** Clips whose media is missing or outside the project: never rendered, only named. */
  const unreachable = new Set<string>();
  const media = new Map<string, ClipMedia>();
  await Promise.all(
    timeline.clips.map(async (clip) => {
      const image = clip.variableBindings?.image;
      const src = (image && source.images.get(image)) || clip.src;
      if (!src || !["video", "audio", "voiceover", "image"].includes(clip.kind))
        return;
      const relative = localMediaPath(composition, src);
      if (!relative || relative.startsWith("../")) return;
      const path = await projectPath(project, relative).catch(
        (error: unknown) => {
          if (unavailableProjectFile(error)) return null;
          throw error;
        },
      );
      if (!path || !(await stat(path).catch(() => null))?.isFile()) {
        offline.add(relative);
        unreachable.add(clip.id);
        return;
      }
      if (clip.kind === "image") {
        if (
          mediaKind(path)?.kind === "image" &&
          extname(path).toLowerCase() !== ".svg"
        )
          media.set(clip.id, { kind: "still", path });
        return;
      }
      let probe = probes.get(path);
      if (!probe) {
        probe = probeMedia(path, project.path);
        probes.set(path, probe);
      }
      const facts = await probe;
      if (facts) media.set(clip.id, { kind: "file", facts });
    }),
  );
  return { media, offline: [...offline].sort(), unreachable };
}

/** Takes a name no other file in the folder has. Mac and Windows disks ignore capitals in names. */
function freeName(taken: Set<string>, stem: string, extension: string) {
  let name = `${stem}${extension}`;
  for (let number = 2; taken.has(name.toLowerCase()); number++)
    name = `${stem} ${number}${extension}`;
  taken.add(name.toLowerCase());
  return name;
}

/** Rewrap the original encoded pictures so Resolve can read frame zero of a delayed MOV or MP4. */
async function copyPicture(
  path: string,
  target: string,
  start: number,
  signal?: AbortSignal,
) {
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to copy the picture.");
  const child = Bun.spawn(
    tied([
      ffmpeg,
      ...["-v", "error", "-nostdin", ...localMediaInputOptions],
      ...["-copyts", "-itsoffset", String(-start), "-i", path],
      ...["-map", "0:V:0", "-c:v", "copy", "-avoid_negative_ts", "disabled"],
      "-n",
      target,
    ]),
    { signal, stdout: "ignore", stderr: "pipe" },
  );
  const [error, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal?.throwIfAborted();
  if (code !== 0)
    throw new Error(
      `The picture of ${basename(path)} could not be copied: ${error.trim()}`,
    );
}

/** Keep one copy per source, even when the same take supplies both sides of a split edit. */
async function copyMedia(
  folder: string,
  media: Map<string, ClipMedia>,
  clips: readonly Clip[],
  options: Parameters<typeof exportResolve>[1],
) {
  const files = new Map<string, { target: string; copyFrom?: number }>();
  const taken = new Set<string>();
  for (const { id, kind } of clips) {
    const entry = media.get(id);
    if (!entry) continue;
    const lead =
      kind === "video" && entry.kind === "file"
        ? entry.facts.video?.lead
        : undefined;
    const copyFrom = lead && "copyFrom" in lead ? lead.copyFrom : undefined;
    if (!options.copyMedia && !copyFrom) continue;
    const path = entry.kind === "file" ? entry.facts.path : entry.path;
    let copy = files.get(path);
    if (!copy) {
      const extension = extname(path);
      const stem = safeName(basename(path, extension), "Media");
      copy = {
        target: join(folder, freeName(taken, stem, extension)),
      };
      files.set(path, copy);
    }
    if (copyFrom) copy.copyFrom = copyFrom;
    if (entry.kind === "still") entry.path = copy.target;
    else
      entry.facts = {
        ...entry.facts,
        path: copy.target,
        audio: copyFrom ? null : entry.facts.audio,
      };
  }
  if (!files.size) return [];
  options.onStage?.("Copying media");
  await mkdir(folder);
  await pooled([...files], async ([path, { target, copyFrom }]) => {
    options.signal?.throwIfAborted();
    if (copyFrom) return copyPicture(path, target, copyFrom, options.signal);
    await copyFile(
      path,
      target,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    );
  });
  return [...files].flatMap(([path, copy]) =>
    copy.copyFrom ? [basename(path)] : [],
  );
}

/** Sound Resolve on Linux can't decode: it plays these files silent. */
const SILENT_ON_LINUX = new Set(["aac"]);

/** FCPXML links one audio source. Give it the track Cutroom plays, regardless of the file's default. */
const needsWav = ({
  channels,
  codec,
  stream,
}: NonNullable<MediaFacts["audio"]>) =>
  stream !== undefined ||
  channels === 1 ||
  (process.platform === "linux" && SILENT_ON_LINUX.has(codec));

type SoundCopy = NonNullable<MediaFacts["audio"]> & { minimumSamples?: number };

function soundCopies(
  clips: readonly Clip[],
  media: ReadonlyMap<string, ClipMedia>,
  fps: Timeline["fps"],
) {
  const files = new Map<string, SoundCopy>();
  for (const clip of clips) {
    if (!clip.hasAudio) continue;
    const entry = media.get(clip.id);
    if (entry?.kind !== "file") continue;
    const { audio, path, video, duration } = entry.facts;
    if (!audio) continue;
    // The recording clock keeps sound before a late picture, even on a split edit.
    if (!video?.lead && (!clip.enabled || clip.audioMuted || !needsWav(audio)))
      continue;
    const copy = files.get(path) ?? { ...audio };
    // The camera can outlast the mic. Cover every cut in the shared WAV
    // without adding silence for unused footage at the end of a long take.
    if (video) {
      const { end } = soundSource(resolveClip(clip, fps, true));
      const until = Math.min(
        duration + (audio.ffmpegOffset ?? 0),
        sourceSeconds(end),
      );
      copy.minimumSamples = Math.max(
        copy.minimumSamples ?? 0,
        Math.round(until * audio.sampleRate),
      );
    }
    files.set(path, copy);
  }
  return files;
}

/**
 * Gives Resolve stereo WAVs for mono sound and decodes AAC on Linux, where Resolve plays it silent.
 * The WAV keeps the recording's timing independently of its picture.
 */
async function prepareSound(
  folder: string,
  media: Map<string, ClipMedia>,
  files: ReadonlyMap<string, SoundCopy>,
  onStage?: (stage: string) => void,
) {
  if (!files.size) return [];
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to read media.");
  await mkdirWithinProjectAsync(dirname(folder), folder);
  const taken = new Set(
    (await readdir(folder)).map((name) => name.toLowerCase()),
  );
  const decoded = new Map<string, MediaFacts>();
  for (const [path, audio] of files) {
    onStage?.(
      files.size > 1
        ? `Converting sound ${decoded.size + 1} of ${files.size}`
        : "Converting sound",
    );
    // Resolve swaps a WAV named like its video (a.wav, a.mp4) back to the video's silent sound.
    const stem = `${safeName(basename(path, extname(path)), "Media")} sound`;
    const target = join(folder, freeName(taken, stem, ".wav"));
    const audioStream = audio.stream ?? 0;
    const mic = isMatroska(path)
      ? await firstSoundTime((args) => runFfprobe(path, args), { audioStream })
      : null;
    const filters = [
      mic
        ? recordingFilter(mic.discardSamples, secondsOf(mic.time), "media")
        : audioClockFilter(audio.codec),
    ];
    // Cutroom's MP4 plays mono at full level on both sides. Resolve's mono pan reduces each side by 3 dB.
    if (audio.channels === 1) filters.push("pan=stereo|FL=c0|FR=c0");
    if (audio.minimumSamples)
      filters.push(`apad=whole_len=${audio.minimumSamples}`);
    const child = Bun.spawn(
      tied([
        ffmpeg,
        ...["-nostdin", "-v", "error", ...localMediaInputOptions],
        ...(mic || audio.ffmpegOffset ? ["-copyts"] : []),
        "-i",
        path,
        ...["-map", `0:a:${audioStream}`, "-af", filters.join(",")],
        ...["-c:a", "pcm_s24le", "-ar", String(audio.sampleRate)],
        ...["-f", "wav", "-n", target],
      ]),
      { stdout: "ignore", stderr: "pipe" },
    );
    const [error, code] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0)
      throw new Error(
        `The sound of ${basename(path)} could not be decoded: ${error.trim()}`,
      );
    const probed = await probeMedia(target);
    if (!probed?.audio)
      throw new Error(`The WAV for ${basename(path)} could not be read back.`);
    decoded.set(path, probed);
  }
  for (const [id, entry] of media)
    if (entry.kind === "file" && decoded.has(entry.facts.path))
      media.set(id, { ...entry, sound: decoded.get(entry.facts.path) });
  return [...decoded.keys()].map((path) => basename(path)).sort();
}

const describeRate = ({ num, den }: { num: number; den: number }) =>
  String(Number((num / den).toFixed(3)));

/**
 * Writes a folder Resolve opens: the timeline as FCPXML, its markers as an EDL, and a summary of
 * what could not be carried. Publish the whole package into the reserved folder at once.
 */
export async function exportResolve(
  read: ResolveSource,
  options: {
    directory?: string;
    /** The new folder's name; `<name> Resolve` when omitted. */
    folder?: string;
    copyMedia: boolean;
    signal?: AbortSignal;
    /** Hears what the export is doing, in words for the person waiting. */
    onStage?: (stage: string) => void;
    indexOutput?: (path: string, staged: string) => Promise<void>;
    /**
     * Renders one layer as a ProRes 4444 MOV in `directory`, answering its path. Only the scenes in
     * `scenesHeard` sound in it.
     */
    render: (
      layer: LayerTrack,
      output: { directory: string; filename: string },
      index: number,
      layers: readonly LayerTrack[],
      scenesHeard: ReadonlySet<string>,
    ) => Promise<string>;
    /**
     * The file of a ramp's stretched sound as export mixes it, from the media service the
     * viewer shares, kept until the export ends. Without it, or when it answers null, the
     * export stretches the run itself.
     */
    rampRun?: (
      path: string,
      run: RampRun,
      frames: number,
    ) => Promise<string | null>;
  },
): Promise<ResolveExport> {
  // A layout that changes inside a clip goes to Resolve as the Hold keyframes saved files hold.
  const source = {
    ...read,
    timeline: storedTimeline(read.timeline, read.size),
  };
  if (options.directory !== undefined && !isAbsolute(options.directory))
    throw new HttpError(400, "Enter an absolute output folder.");
  const renders = "renders";
  const own = await projectStatePath(source.project, renders, true);
  const requested = options.directory ?? own;
  let directory = own;
  if (requested !== own) {
    directory = await realpath(requested).catch(() => {
      throw new HttpError(400, "The output folder does not exist.");
    });
    if (!(await stat(directory)).isDirectory())
      throw new HttpError(400, "The output folder is not a folder.");
  }

  const found = await clipMedia(source);
  options.signal?.throwIfAborted();

  const { clips } = source.timeline;
  // Resolve plays one speed per clip, so a ramped picture renders as Cutroom plays it.
  const ramped = new Set(
    clips.flatMap((clip) =>
      isSpeedRamped(clip) && found.media.has(clip.id) ? [clip.id] : [],
    ),
  );
  const layers = layerTracks(
    source.timeline,
    // A clip whose background is removed renders as its cutout, which Resolve can't make.
    new Set(
      [...found.media.keys(), ...found.unreachable].filter((id) => {
        const clip = clips.find((entry) => entry.id === id);
        return (
          !clip?.background &&
          !needsGradeCapture(clip?.gradeExtras) &&
          !clip?.grade?.details?.vignette &&
          !(clip?.kind === "video" && ramped.has(id))
        );
      }),
    ),
  );
  const baked = new Set(
    layers.flatMap((layer) => layer.clips.map(({ id }) => id)),
  );
  const sound = soundCopies(
    clips.filter((clip) => !ramped.has(clip.id)),
    found.media,
    source.timeline.fps,
  );
  const variable = clips.find((clip) => {
    if (baked.has(clip.id) || ramped.has(clip.id)) return false;
    const media = found.media.get(clip.id);
    if (media?.kind !== "file" || !media.facts.video?.variableFrameRate)
      return false;
    return (
      clip.kind === "video" ||
      (isSound(clip, media) && !sound.has(media.facts.path))
    );
  });
  if (variable)
    throw new HttpError(
      422,
      `Resolve timeline export cannot preserve the timing of "${oneLine(label(variable))}" because its source uses a variable frame rate. Export MP4 or MOV to keep Cutroom’s timing, or use a constant-frame-rate source for an editable Resolve timeline.`,
    );

  // A LUT that can't be read stops the export here, before hours of layers.
  const luts = new Set(
    clips.flatMap(({ id, kind, grade }) =>
      grade?.lut &&
      (baked.has(id) || (!isAudioKind(kind) && found.media.has(id)))
        ? [grade.lut.src]
        : [],
    ),
  );
  for (const src of luts)
    await readProjectLut(source.project, source.composition, src);
  options.signal?.throwIfAborted();

  if (requested === own) {
    directory = await projectStatePath(source.project, renders, true);
    await mkdirWithinProjectAsync(source.project.path, directory);
  }
  const stem = safeName(source.name, "Cut");
  const folder = await claimFolder(
    directory,
    options.folder ?? `${stem} Resolve`,
  );
  let staged: string | undefined;
  let handoff: string | undefined;
  try {
    staged = await mkdtemp(join(folder, `.cutroom-render-${ownerMark()}-`));
    const result = await writePackage(
      source,
      options,
      stem,
      staged,
      found,
      layers,
      sound,
      ramped,
    );
    options.signal?.throwIfAborted();
    await options
      .indexOutput?.(result.timeline, join(staged, basename(result.timeline)))
      .catch((error: unknown) =>
        console.warn(
          `Could not add ${basename(folder)} to the project's renders:`,
          error,
        ),
      );
    options.signal?.throwIfAborted();
    // Publish the package in one rename. A file someone added to the visible
    // folder stops the rename, even if its name matches one of our files.
    handoff = await createStaging(directory);
    const ready = join(handoff, "package");
    await rename(staged, ready);
    staged = undefined;
    options.signal?.throwIfAborted();
    if (process.platform === "win32") await rmdir(folder);
    else await chmod(ready, (await stat(folder)).mode & 0o777);
    await rename(ready, folder);
    return result;
  } catch (error) {
    if (staged) await rm(staged, { recursive: true, force: true });
    await rmdir(folder).catch((failure: unknown) => {
      if (!hasCode(failure, "ENOENT", "ENOTEMPTY", "EEXIST")) throw failure;
    });
    if (handoff && hasCode(error, "ENOTEMPTY", "EEXIST"))
      throw new HttpError(
        409,
        `Files appeared in "${basename(folder)}" during export. Export again to use a new folder.`,
      );
    throw error;
  } finally {
    if (handoff) await rm(handoff, { recursive: true, force: true });
  }
}

/** How the summary names a speed point's ease into the next one. */
const EASES = {
  linear: "",
  "ease-in": " (ease in)",
  "ease-out": " (ease out)",
  "ease-in-out": " (ease in and out)",
  hold: " (hold)",
  custom: " (custom curve)",
} as const;

/**
 * Ramped sound as Cutroom's mix plays it: each clip's samples of its ramp's stretched run, the
 * same samples the MP4 mixer copies, in a WAV of its own that Resolve plays at 100%. The WAV
 * covers the clip's element, so a dissolve has its handles. Answers each clip's WAV.
 */
async function rampSound(
  folder: string,
  source: ResolveSource,
  sounds: readonly { clip: Clip; path: string }[],
  media: Map<string, ClipMedia>,
  options: Pick<Parameters<typeof exportResolve>[1], "rampRun" | "signal">,
) {
  const { fps } = source.timeline;
  const slices = documentRampRuns({
    fps,
    placed: new Map(
      sounds.map(({ clip }) => [
        clip.id,
        {
          ...clipPlacement(clip, fps, true),
          kind: "media" as const,
          track: clip.track,
          audioGroup: clip.authoredAudioGroupId,
          zeroGain: clip.volume === 0,
          automation: clip.automation,
        },
      ]),
    ),
  });
  await mkdirWithinProjectAsync(dirname(folder), folder);
  const scratch = join(folder, ".ramp-runs");
  const runs = new Map<string, Promise<string>>();
  const taken = new Set<string>();
  const files = new Map<string, string>();
  for (const { clip } of sounds) {
    const name = mediaName(clip.src!);
    const stem = `${safeName(basename(name, extname(name)), "Media")} ramp`;
    files.set(clip.id, join(folder, freeName(taken, stem, ".wav")));
  }
  const runFile = (
    { clip, path }: (typeof sounds)[number],
    slice: NonNullable<ReturnType<typeof slices.get>>,
  ) => {
    const id = runId(slice);
    let file = runs.get(id);
    if (file) return file;
    const target = join(scratch, `${runs.size}.wav`);
    file = (async () => {
      const relative = localMediaPath(source.composition, slice.src);
      const shared =
        relative &&
        (await options.rampRun?.(relative, slice.run, slice.frames));
      if (shared) return shared;
      await mkdirWithinProjectAsync(folder, scratch);
      const made = await prepareLocalRun(
        path,
        target,
        slice.run,
        slice.frames,
        options.signal,
      );
      if (!made?.success)
        throw new Error(
          `The ramped sound of "${oneLine(label(clip))}" could not be stretched.`,
        );
      return target;
    })();
    runs.set(id, file);
    return file;
  };
  try {
    await Promise.all(
      sounds.map(async (sound) => {
        const { clip } = sound;
        const slice = slices.get(clip.id);
        if (!slice)
          throw new HttpError(
            422,
            `The speed ramp on "${oneLine(label(clip))}" stretches its sound longer than a WAV can hold. Export MP4 or MOV to keep it.`,
          );
        const target = files.get(clip.id)!;
        await sliceRun(
          await runFile(sound, slice),
          target,
          slice.from,
          slice.to,
        );
        const facts = await probeMedia(target);
        if (!facts?.audio)
          throw new Error(
            `The ramped sound of "${oneLine(label(clip))}" could not be read back.`,
          );
        media.set(clip.id, { kind: "file", facts });
      }),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return files;
}

/** Whether a stretch of a file is louder than the faint noise a codec leaves in silence. */
async function sounds(path: string, start: number, duration: number) {
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to read media.");
  const child = Bun.spawn(
    [
      ffmpeg,
      ...["-nostdin", "-hide_banner", ...localMediaInputOptions],
      ...["-ss", String(start), "-t", String(duration), "-i", path],
      ...["-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"],
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const [log, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(`The sound of ${basename(path)} could not be read.`);
  const peak = /max_volume: (\S+) dB/.exec(log)?.[1];
  return peak !== undefined && Number(peak) > -80;
}

/**
 * A clip drawn into a layer render: plain video of that file, every look already in it. It keeps
 * the transitions the render left to Resolve, and its link to its sound.
 */
const rendered = (
  clip: Clip,
  mediaStart: number,
  hasAudio: boolean,
  handles: readonly TransitionEdge[] = [],
): Clip => ({
  ...clip,
  kind: "video",
  mediaStart,
  playbackRate: 1,
  hasAudio,
  volume: null,
  opacity: null,
  x: null,
  y: null,
  scaleX: null,
  scaleY: null,
  rotation: null,
  crop: null,
  keyframes: null,
  region: null,
  adjustment: false,
  // Resolve still has to mix the finished layer with the tracks beneath it.
  style: clip.style.blend ? { blend: clip.style.blend } : {},
  fadeIn: 0,
  fadeOut: 0,
  pictureFadeIn: undefined,
  pictureFadeOut: undefined,
  transitionIn: handles.includes("in") ? clip.transitionIn : null,
  transitionOut: handles.includes("out") ? clip.transitionOut : null,
  automation: null,
  fx: [],
});

async function writePackage(
  source: ResolveSource,
  options: Parameters<typeof exportResolve>[1],
  stem: string,
  folder: string,
  { media, offline }: Awaited<ReturnType<typeof clipMedia>>,
  layers: readonly LayerTrack[],
  sound: ReadonlyMap<string, SoundCopy>,
  ramped: ReadonlySet<string>,
): Promise<ResolveExport> {
  const decoded = await prepareSound(
    join(folder, "Sound"),
    media,
    sound,
    options.onStage,
  );
  options.signal?.throwIfAborted();
  const renderedIds = new Set([
    ...ramped,
    ...layers.flatMap(({ clips }) => clips.map(({ id }) => id)),
  ]);
  const copiedPictures = await copyMedia(
    join(folder, "Media"),
    media,
    source.timeline.clips.filter((clip) => !renderedIds.has(clip.id)),
    options,
  );
  options.signal?.throwIfAborted();
  const { fps } = source.timeline;
  const replaced = new Map<string, Clip>();
  /** Where each ramped clip's rendered picture or sound is, inside the package. */
  const rampFiles = new Map<string, string>();
  const rampedSound = source.timeline.clips.flatMap((clip) => {
    const entry = media.get(clip.id);
    return ramped.has(clip.id) && isSound(clip, entry)
      ? [{ clip, path: entry.facts.path }]
      : [];
  });
  if (rampedSound.length) {
    const files = await rampSound(
      join(folder, "Sound"),
      source,
      rampedSound,
      media,
      options,
    );
    for (const { clip } of rampedSound) {
      rampFiles.set(clip.id, `Sound/${basename(files.get(clip.id)!)}`);
      // The WAV starts where the clip's element does, which a dissolve puts before its cut.
      replaced.set(clip.id, {
        ...clip,
        mediaStart:
          ((clip.start - elementBounds(clip).start) * fps.den) / fps.num,
        playbackRate: 1,
        automation: withRateLane(clip.automation),
      });
    }
  }
  options.signal?.throwIfAborted();

  // What Resolve can't open renders with transparency, a MOV per track, each clip its own cut of it.
  const videoTracks = [
    ...new Set([
      ...source.timeline.tracks
        .filter((track) => track.kind === "video")
        .map((track) => track.index),
      ...source.timeline.clips
        .filter((clip) => !isAudioKind(clip.kind))
        .map((clip) => clip.track),
    ]),
  ].sort((a, b) => a - b);
  const trackName = (index: number) => `V${videoTracks.indexOf(index) + 1}`;
  /** Each track's layer files by kind, so the summary names a track's kind of layer once. */
  const layerFiles = new Map<
    string,
    { track: number; flatten: boolean; files: string[] }
  >();
  if (layers.length) await mkdir(join(folder, "Layers"));
  const layerCounts = new Map<number, number>();
  const fileList = new Intl.ListFormat("en", { type: "conjunction" });
  const frameLength = fps.den / fps.num;
  const placed = (clip: Clip) =>
    `"${oneLine(label(clip))}" at ${formatTimecode(clip.start, fps)}`;
  const sceneNotes: string[] = [];
  const layerSound = new Map<string, SoundCopy>();
  for (const [index, layer] of layers.entries()) {
    options.signal?.throwIfAborted();
    const count = (layerCounts.get(layer.track) ?? 0) + 1;
    layerCounts.set(layer.track, count);
    const filename = `${trackName(layer.track)}${count > 1 ? `-${count}` : ""}.mov`;
    const scenes = layer.clips.filter(isScene);
    const render = (heard: readonly Clip[]) =>
      options.render(
        layer,
        { directory: join(folder, "Layers"), filename },
        index,
        layers,
        new Set(heard.map(({ id }) => id)),
      );
    // A scene whose sound can't be mixed still has a picture to deliver.
    const path = await render(scenes).catch(async (error: unknown) => {
      if (options.signal?.aborted || !scenes.length) throw error;
      const silent = await render([]).catch(() => {
        throw error;
      });
      sceneNotes.push(
        `The sound inside ${fileList.format(scenes.map(placed))} is missing, because it could not be rendered. ${(error instanceof Error ? error.message : String(error)).replace(/\.*$/, ".")}`,
      );
      return silent;
    });
    const facts = await probeMedia(path);
    if (!facts?.video)
      throw new Error(`The ${filename} layer could not be read back.`);
    const heard: Clip[] = [];
    if (facts.audio)
      for (const clip of scenes)
        if (
          await sounds(
            path,
            (clip.start - layer.start) * frameLength,
            clip.duration * frameLength,
          )
        )
          heard.push(clip);
    if (heard.length) {
      const wav = needsWav(facts.audio!);
      if (wav) layerSound.set(path, facts.audio!);
      sceneNotes.push(
        `The sound inside ${fileList.format(heard.map(placed))} plays from ${wav ? "a WAV copy of " : ""}Layers/${filename}, with the clip's own gain and fades already in it.`,
      );
    }
    for (const clip of layer.clips) {
      if (ramped.has(clip.id)) rampFiles.set(clip.id, `Layers/${filename}`);
      media.set(clip.id, { kind: "file", facts });
      replaced.set(
        clip.id,
        rendered(
          clip,
          ((clip.start - layer.start) * fps.den) / fps.num,
          heard.includes(clip),
          layer.handles.get(clip.id),
        ),
      );
    }
    // A layer of ramped clips alone is named with their speed points instead.
    if (layer.clips.every((clip) => ramped.has(clip.id))) continue;
    const kind = `${layer.track}:${layer.flatten}`;
    const group = layerFiles.get(kind);
    if (group) group.files.push(filename);
    else
      layerFiles.set(kind, {
        track: layer.track,
        flatten: layer.flatten,
        files: [filename],
      });
  }
  await prepareSound(join(folder, "Sound"), media, layerSound, options.onStage);
  const layerNotes = [...layerFiles.values()].map(
    ({ track, flatten, files }) => {
      const where =
        files.length === 1
          ? `Layers/${files[0]}`
          : `Layers: ${fileList.format(files)}`;
      if (!flatten)
        return `${trackName(track)}'s titles, scenes and other clips Resolve can't open are rendered with transparency in ${where}, one clip each.`;
      return files.length === 1
        ? `${trackName(track)}'s adjustment layer is rendered with the tracks beneath it in ${where}, as they were when exported.`
        : `${trackName(track)}'s adjustment layers are rendered with the tracks beneath them in ${where}, as they were when exported.`;
    },
  );
  options.signal?.throwIfAborted();
  options.onStage?.("Writing Resolve package");
  const timelineIn = replaced.size
    ? {
        ...source.timeline,
        clips: source.timeline.clips.map(
          (clip) => replaced.get(clip.id) ?? clip,
        ),
      }
    : source.timeline;

  const destination = dirname(folder);
  const published = (path: string) =>
    path.startsWith(folder + sep)
      ? destination + path.slice(folder.length)
      : path;
  for (const entry of media.values()) {
    if (entry.kind === "still") entry.path = published(entry.path);
    else {
      entry.facts.path = published(entry.facts.path);
      if (entry.sound) entry.sound.path = published(entry.sound.path);
    }
  }
  const plan = planResolveTimeline({
    name: stem,
    timeline: timelineIn,
    size: source.size,
    media,
    baked: new Set(replaced.keys()),
  });
  const notes = [
    ...offline.map((path) => `${path} is offline, so its clips are left out.`),
    ...(decoded.length
      ? [
          `Sound from ${decoded.join(", ")} uses WAV copies in the Sound folder. Keep it with the timeline.`,
        ]
      : []),
    ...(copiedPictures.length
      ? [
          `To keep the first frame of ${copiedPictures.join(", ")}, Cutroom copied the picture into the Media folder without re-encoding it. Keep this folder with the timeline.`,
        ]
      : []),
    ...(source.timeline.look
      ? [
          "The timeline's look is not in this export. Grade the whole timeline in Resolve.",
        ]
      : []),
    ...plan.notes,
  ].map(oneLine);
  const timeline = join(folder, `${stem}.fcpxml`);
  await writeFile(timeline, plan.fcpxml, { flag: "wx" });
  const importer = await writeResolveImporter(
    source,
    timeline,
    plan,
    destination,
  );
  const markers = plan.markers ? join(folder, `${stem} markers.edl`) : null;
  if (markers && plan.markers)
    await writeFile(markers, plan.markers, { flag: "wx" });
  const alternates = source.timeline.clips.flatMap((clip) => {
    if (!clip.versions || !mediaVersions(clip.kind)) return [];
    const active = activeVersion(clip);
    const shown = clip.versions[active];
    if (!shown) return [];
    const others = clip.versions
      .filter((_, index) => index !== active)
      .map(({ name }) => name);
    return [
      oneLine(
        `${label(clip)}: ${shown.name} exported. Other versions: ${others.join(", ")}.`,
      ),
    ];
  });
  // Linked picture and sound share one ramp on the timeline clock, so they share a line.
  const rampGroups = new Map<string, Clip[]>();
  for (const clip of source.timeline.clips) {
    if (!rampFiles.has(clip.id)) continue;
    const key = clip.link ?? clip.id;
    rampGroups.set(key, [...(rampGroups.get(key) ?? []), clip]);
  }
  const rampNotes = [...rampGroups.values()]
    .sort((a, b) => a[0]!.start - b[0]!.start)
    .map((group) => {
      const clip = group[0]!;
      const points = speedPoints(clip, fps)!.map(
        ({ frame, speed, ease }) =>
          `${Number((speed * 100).toFixed(1))}% at ${formatTimecode(clip.start + Math.round(frame), fps)}${EASES[ease]}`,
      );
      const files = group.map(({ id }) => rampFiles.get(id)).join(" and ");
      return oneLine(
        `"${label(clip)}" at ${formatTimecode(clip.start, fps)} plays its speed ramp from ${files}. To rebuild the ramp on the original, its speed points are ${points.join(", ")}.`,
      );
    });
  const summary = join(folder, "Summary.txt");
  await writeFile(
    summary,
    [
      `${oneLine(stem)} for DaVinci Resolve`,
      "",
      ...importer.instructions,
      ...(markers
        ? [
            `After importing the FCPXML by hand, right-click the imported timeline in Resolve's Media Pool. Choose Timelines > Import > Timeline Markers from EDL and open ${oneLine(basename(markers))}. Use the console command above to keep marker notes and punctuation.`,
          ]
        : []),
      "",
      `Timeline: ${source.size.width} x ${source.size.height} at ${describeRate(fps)} fps, ${formatTimecode(source.timeline.duration, fps)} long.`,
      options.copyMedia
        ? "Media: copied into the Media folder beside the timeline."
        : copiedPictures.length
          ? "Media: linked originals and timing-corrected pictures in the Media folder."
          : "Media: linked where it is in the project.",
      ...(importer.notes.length
        ? ["", "Grades:", ...importer.notes.map((note) => `- ${note}`)]
        : []),
      "",
      ...(layerNotes.length
        ? [
            "Rendered as layers:",
            ...[...layerNotes, ...sceneNotes].map((note) => `- ${note}`),
            "",
          ]
        : []),
      ...(rampNotes.length
        ? ["Speed ramps:", ...rampNotes.map((note) => `- ${note}`), ""]
        : []),
      ...(alternates.length
        ? ["Versions:", ...alternates.map((note) => `- ${note}`), ""]
        : []),
      ...(notes.length
        ? ["What to check or rebuild:", ...notes.map((note) => `- ${note}`)]
        : []),
      "",
    ].join("\n"),
    { flag: "wx" },
  );
  return {
    outputPath: destination,
    timeline: published(timeline),
    markers: markers && published(markers),
    summary: published(summary),
    importScript: published(importer.script),
    gradeScript: plan.grades.length ? published(importer.script) : null,
    notes: [...layerNotes, ...sceneNotes, ...rampNotes, ...notes],
  };
}
