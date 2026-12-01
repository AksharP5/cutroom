import { activeVersion, mediaVersions } from "../../shared/timeline/versions";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { HttpError } from "../../shared/errors";
import { localMediaPath, mediaKind } from "../../shared/media";
import type { ResolveExport } from "../../shared/export";
import type { Project } from "../../shared/project";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";
import { localMediaInputOptions } from "../media/input";
import {
  projectPath,
  projectStatePath,
  unavailableProjectFile,
} from "../projects/path";
import { layerTracks } from "./layers";
import type { LayerTrack } from "./layers";
import {
  isSound,
  label,
  planResolveTimeline,
  sourceClipWithSpeedAutomation,
} from "./plan";
import { writeResolveImporter } from "./importer";
import type { ClipMedia } from "./plan";
import { probeMedia } from "./probe";
import type { MediaFacts } from "./probe";
import { oneLine, wellFormed } from "./text";

/** A name Cutroom writes inside the export folder: one path segment, no hidden or control characters. */
export const safeName = (name: string, fallback: string) =>
  wellFormed(
    name
      .replace(/[/\\\x00-\x1f\x7f]/g, "-")
      .replace(/^[.\s]+/, "")
      .trim()
      .slice(0, 120),
  ) || fallback;

/** Claims a new folder in `directory`, adding a number when the name is taken. */
async function claimFolder(directory: string, name: string) {
  for (let number = 1; ; number++) {
    const path = join(directory, number === 1 ? name : `${name} ${number}`);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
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

/** Copies each file once into `folder`, keeping its name unless another file took it. */
async function copyMedia(folder: string, media: Map<string, ClipMedia>) {
  await mkdir(folder);
  const copies = new Map<string, Promise<string>>();
  const taken = new Set<string>();
  const copy = (path: string) => {
    let copied = copies.get(path);
    if (copied) return copied;
    const extension = extname(path);
    const stem = safeName(basename(path, extension), "Media");
    let name = `${stem}${extension}`;
    for (let number = 2; taken.has(name); number++)
      name = `${stem} ${number}${extension}`;
    taken.add(name);
    const target = join(folder, name);
    copied = copyFile(
      path,
      target,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    ).then(() => target);
    copies.set(path, copied);
    return copied;
  };
  await Promise.all(
    [...media].map(async ([id, entry]) => {
      if (entry.kind === "still")
        media.set(id, { kind: "still", path: await copy(entry.path) });
      else
        media.set(id, {
          ...entry,
          facts: { ...entry.facts, path: await copy(entry.facts.path) },
        });
    }),
  );
}

/** Sound Resolve on Linux can't decode: it plays these files silent. */
const SILENT_ON_LINUX = new Set(["aac"]);

function soundCopies(
  clips: readonly Clip[],
  media: ReadonlyMap<string, ClipMedia>,
) {
  const files = new Map<string, NonNullable<MediaFacts["audio"]>>();
  for (const clip of clips) {
    if (!clip.hasAudio || !clip.enabled) continue;
    const entry = media.get(clip.id);
    if (entry?.kind !== "file") continue;
    const { audio, path } = entry.facts;
    if (
      audio &&
      (audio.channels === 1 ||
        (process.platform === "linux" && SILENT_ON_LINUX.has(audio.codec)))
    )
      files.set(path, audio);
  }
  return files;
}

/**
 * Gives Resolve stereo WAVs for mono sound and decodes AAC on Linux, where Resolve plays it silent.
 * The WAV keeps the original's timing, and pictures still link the original files.
 */
async function prepareSound(
  folder: string,
  media: Map<string, ClipMedia>,
  files: ReadonlyMap<string, NonNullable<MediaFacts["audio"]>>,
) {
  if (!files.size) return [];
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to read media.");
  await mkdir(folder);
  const taken = new Set<string>();
  const decoded = new Map<string, MediaFacts>();
  for (const [path, audio] of files) {
    // Resolve swaps a WAV named like its video (a.wav, a.mp4) back to the video's silent sound.
    const stem = `${safeName(basename(path, extname(path)), "Media")} sound`;
    let name = `${stem}.wav`;
    for (let number = 2; taken.has(name); number++)
      name = `${stem} ${number}.wav`;
    taken.add(name);
    const target = join(folder, name);
    // Cutroom's MP4 plays mono at full level on both sides. Resolve's mono pan reduces each side by 3 dB.
    const filters = ["aresample=async=1:first_pts=0"];
    if (audio.channels === 1) filters.push("pan=stereo|FL=c0|FR=c0");
    const child = Bun.spawn(
      [
        ffmpeg,
        ...["-nostdin", "-v", "error", ...localMediaInputOptions, "-i", path],
        ...["-map", "0:a:0", "-af", filters.join(",")],
        ...["-c:a", "pcm_s24le", "-ar", String(audio.sampleRate)],
        ...["-f", "wav", "-n", target],
      ],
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
 * what could not be carried. Nothing is written outside the new folder.
 */
export async function exportResolve(
  source: ResolveSource,
  options: {
    directory?: string;
    copyMedia: boolean;
    signal?: AbortSignal;
    onAssemble?: () => void;
    /** Renders one layer as a ProRes 4444 MOV in `directory`, answering its path. */
    render?: (
      layer: LayerTrack,
      output: { directory: string; filename: string },
      index: number,
      total: number,
    ) => Promise<string>;
  },
): Promise<ResolveExport> {
  if (options.directory !== undefined && !isAbsolute(options.directory))
    throw new HttpError(400, "Enter an absolute output folder.");
  const renders = ".cutroom/renders";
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

  const ramped = sourceClipWithSpeedAutomation(source.timeline.clips);
  if (ramped)
    throw new HttpError(
      422,
      `Resolve timeline import cannot keep the editable speed ramp on "${oneLine(label(ramped))}". Choose MP4 or MOV to keep the ramp in the rendered video. To rebuild it in Resolve, import the clip at a constant speed and add the speed points with Retime Controls.`,
    );
  const found = await clipMedia(source);
  options.signal?.throwIfAborted();

  const { clips } = source.timeline;
  const layers = options.render
    ? layerTracks(
        source.timeline,
        // A clip whose background is removed renders as its cutout, which Resolve can't make.
        new Set(
          [...found.media.keys(), ...found.unreachable].filter(
            (id) => !clips.find((clip) => clip.id === id)?.background,
          ),
        ),
      )
    : [];
  const baked = new Set(
    layers.flatMap((layer) => layer.clips.map(({ id }) => id)),
  );
  const sound = soundCopies(clips, found.media);
  const variable = clips.find((clip) => {
    if (baked.has(clip.id)) return false;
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

  if (requested === own) {
    directory = await projectStatePath(source.project, renders, true);
    await mkdir(directory, { recursive: true });
  }
  const stem = safeName(source.name, "Cut");
  const folder = await claimFolder(directory, `${stem} Resolve`);
  try {
    const result = await writePackage(
      source,
      options,
      stem,
      folder,
      found,
      layers,
      sound,
    );
    options.signal?.throwIfAborted();
    return result;
  } catch (error) {
    // The folder is this export's own, so a failure leaves nothing half-written behind.
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

/** A clip drawn into a layer render: plain video of that file, every look already in it. */
const rendered = (clip: Clip, mediaStart: number): Clip => ({
  ...clip,
  kind: "video",
  mediaStart,
  playbackRate: 1,
  hasAudio: false,
  link: null,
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
  style: {},
  fadeIn: 0,
  fadeOut: 0,
  transitionIn: null,
  transitionOut: null,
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
  sound: ReadonlyMap<string, NonNullable<MediaFacts["audio"]>>,
): Promise<ResolveExport> {
  const decoded = await prepareSound(join(folder, "Sound"), media, sound);
  options.signal?.throwIfAborted();
  if (options.copyMedia) await copyMedia(join(folder, "Media"), media);
  options.signal?.throwIfAborted();

  // What Resolve can't open renders with transparency, a MOV per track, each clip its own cut of it.
  const { fps } = source.timeline;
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
  const replaced = new Map<string, Clip>();
  /** Each track's layer files by kind, so the summary names a track's kind of layer once. */
  const layerFiles = new Map<
    string,
    { track: number; flatten: boolean; files: string[] }
  >();
  if (layers.length) await mkdir(join(folder, "Layers"));
  const layerCounts = new Map<number, number>();
  for (const [index, layer] of layers.entries()) {
    options.signal?.throwIfAborted();
    const count = (layerCounts.get(layer.track) ?? 0) + 1;
    layerCounts.set(layer.track, count);
    const filename = `${trackName(layer.track)}${count > 1 ? `-${count}` : ""}.mov`;
    const path = await options.render!(
      layer,
      { directory: join(folder, "Layers"), filename },
      index,
      layers.length,
    );
    const facts = await probeMedia(path);
    if (!facts?.video)
      throw new Error(`The ${filename} layer could not be read back.`);
    for (const clip of layer.clips) {
      media.set(clip.id, { kind: "file", facts });
      replaced.set(
        clip.id,
        rendered(clip, ((clip.start - layer.start) * fps.den) / fps.num),
      );
    }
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
  const fileList = new Intl.ListFormat("en", { type: "conjunction" });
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
  options.onAssemble?.();
  const timelineIn = replaced.size
    ? {
        ...source.timeline,
        clips: source.timeline.clips.map(
          (clip) => replaced.get(clip.id) ?? clip,
        ),
      }
    : source.timeline;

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
          `Sound from ${decoded.join(", ")} uses WAV copies in the Sound folder. Keep it with the timeline. Video clips still link to their original picture.`,
        ]
      : []),
    ...plan.notes,
  ].map(oneLine);
  const timeline = join(folder, `${stem}.fcpxml`);
  await writeFile(timeline, plan.fcpxml, { flag: "wx" });
  const importer = await writeResolveImporter(source, timeline, plan);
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
        : "Media: linked where it is in the project.",
      ...(importer.notes.length
        ? ["", "Grades:", ...importer.notes.map((note) => `- ${note}`)]
        : []),
      "",
      ...(layerNotes.length
        ? ["Rendered as layers:", ...layerNotes.map((note) => `- ${note}`), ""]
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
    outputPath: folder,
    timeline,
    markers,
    summary,
    importScript: importer.script,
    gradeScript: plan.grades.length ? importer.script : null,
    notes: [...layerNotes, ...notes],
  };
}
