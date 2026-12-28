import { matchProjectRate } from "../../shared/projectFormat";
import { availableParallelism, setPriority } from "node:os";
import { join } from "node:path";
import { rename, rm, writeFile } from "node:fs/promises";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { AAC_ENCODER } from "@hyperframes/parsers/ff-binaries";
import {
  PCM_CLOCK_FILTER,
  WAV_CODECS,
} from "@hyperframes/parsers/media-streams";
import { z } from "zod";
import { encodePeaks, peakSampleRate } from "./peaks";
import {
  filmstripLayout,
  MediaEventSchema,
  MediaTaskSchema,
  PiecesSchema,
} from "./protocol";
import {
  cutPieces,
  firstTrack,
  fragmentStart,
  pieceAt,
  pieceSpans,
  proxySamplesFile,
  streamBoxes,
} from "./pieces";
import {
  MediaInfoSchema,
  isMkvRecording,
  makesProxy,
  mediaSettings,
} from "../../shared/media";
import { proxyFilter, scaleFilter, scrubFilter, tileWidth } from "./settings";
import {
  filmstripScaleFilter,
  parseFramecrcKeyframes,
  planFilmstripSheet,
  readMp4Keyframes,
} from "./filmstrip";
import { chromeColourGuess } from "../hyperframes/videoColour";
import { localMediaInputOptions, needsSoundTime } from "./input";
import { mediaArtifacts } from "./cacheKeys";
import {
  firstSoundTime,
  mediaClock,
  mediaClockOrigin,
  mediaStreamsArgs,
  sourcePictures,
} from "./pictureIndex";
import {
  AUDIO_SAMPLE_RATE,
  fraction,
  sampleOf,
  secondsOf,
  subtract,
} from "../../shared/timeline/piece";

const task = MediaTaskSchema.parse(await Bun.stdin.json());
const abort = new AbortController();
let cancelled = false;
let child: ReturnType<typeof Bun.spawn> | undefined;
process.on("SIGTERM", () => {
  cancelled = true;
  abort.abort();
  child?.kill("SIGTERM");
});
let writing: Promise<unknown> = Promise.resolve();
/** One JSON event per line; the last is done or error. */
const emit = (event: z.infer<typeof MediaEventSchema>) =>
  (writing = writing.then(() =>
    Bun.stdout.write(`${JSON.stringify(event)}\n`),
  ));
await emit({ type: "started" });
/** Alpha in the pixels, or VP8/VP9's sidecar plane. */
const transparent = (stream: {
  pix_fmt?: string;
  tags?: { alpha_mode?: string };
}) =>
  /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(stream.pix_fmt ?? "") ||
  stream.tags?.alpha_mode === "1";

async function run(
  args: string[],
  {
    consume,
    onLine,
    feed,
    stop,
  }: {
    consume?: (stream: ReadableStream<Uint8Array>) => Promise<unknown>;
    onLine?: (line: string) => void;
    /** Writes the process's input, for a file made of pieces. */
    feed?: (stdin: Bun.FileSink) => Promise<void>;
    /** Stops the child early without treating the exit as an error. */
    stop?: AbortSignal;
  } = {},
) {
  if (cancelled) throw new Error("Media job cancelled.");
  const process = Bun.spawn(args, {
    cwd: task.directory,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child = process;
  const onStop = () => process.kill("SIGTERM");
  stop?.addEventListener("abort", onStop, { once: true });
  const fed = feed ? feed(process.stdin) : process.stdin.end();
  let tail = "";
  const errors = (async () => {
    const decoder = new TextDecoder();
    let remaining = "";
    for await (const chunk of process.stderr) {
      const text = decoder.decode(chunk, { stream: true });
      tail = (tail + text).slice(-8000);
      if (!onLine) continue;
      const lines = (remaining + text).split("\n");
      remaining = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    }
    if (onLine && remaining) onLine(remaining);
  })();
  try {
    const [result] = await Promise.all([
      consume ? consume(process.stdout) : new Response(process.stdout).text(),
      fed,
    ]);
    const code = await process.exited;
    await errors;
    if (cancelled) throw new Error("Media job cancelled.");
    if (stop?.aborted) return "";
    if (code !== 0)
      throw new Error(tail.trim() || `FFmpeg exited with code ${code}.`);
    return result;
  } finally {
    stop?.removeEventListener("abort", onStop);
    if (process.exitCode === null) process.kill("SIGKILL");
    await process.exited;
    await errors;
    child = undefined;
  }
}
const ffmpeg = [
  task.ffmpeg,
  "-nostdin",
  "-v",
  "error",
  "-threads",
  "1",
  "-filter_threads",
  "1",
];
const rational = (value: string | undefined, separator: string) => {
  if (!value) return 0;
  const [num, den] = value.split(separator).map(Number);
  return num && den ? num / den : 0;
};

async function probeFile(args: string[]) {
  const raw = await run([task.ffprobe, "-v", "error", ...args, task.source]);
  return z.string().parse(raw);
}

// Chromium plays packets continuously even across a mic dropout. Put the
// silence in the samples. Peaks and scrub audio add the lead separately.
function recordingFilter(discardSamples: number, lead = 0) {
  return [
    ...(discardSamples ? [`atrim=start_sample=${discardSamples}`] : []),
    `asetpts=PTS-STARTPTS+round(SR*${lead})`,
    PCM_CLOCK_FILTER,
  ].join(",");
}

/**
 * Tags every frame with the colours Chrome draws the source with: its own tags, and Chrome's
 * guess for those it lacks, since Chrome's guess for an untagged proxy of another size can differ
 * from its guess for the source. The frames carry them, because FFmpeg 8 and later write the
 * frames' tags over `-color_primaries` and `-color_trc`. Only FFmpeg's own names reach the graph.
 */
async function colourTags(video: { height: number; codec: string }) {
  const raw = await run([
    task.ffprobe,
    "-v",
    "error",
    ...localMediaInputOptions,
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=color_space,color_primaries,color_transfer,color_range",
    "-of",
    "json",
    task.source,
  ]);
  const stream = z
    .object({
      streams: z.tuple([
        z.object({
          color_space: z.string().optional(),
          color_primaries: z.string().optional(),
          color_transfer: z.string().optional(),
          color_range: z.string().optional(),
        }),
      ]),
    })
    .parse(JSON.parse(z.string().parse(raw))).streams[0];
  const guess = chromeColourGuess(video.height, video.codec);
  const tag = (value: string | undefined, fallback: string) =>
    value &&
    value !== "unknown" &&
    value !== "reserved" &&
    /^[a-z0-9-]+$/.test(value)
      ? value
      : fallback;
  const matrix = tag(stream.color_space, guess);
  const primaries = tag(
    stream.color_primaries,
    matrix === "bt709" ? "bt709" : guess,
  );
  return `setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${tag(stream.color_transfer, "bt709")}:range=${stream.color_range === "pc" ? "pc" : "tv"}`;
}
try {
  if (task.kind === "probe") {
    const raw =
      task.header ??
      (await run([
        task.ffprobe,
        "-v",
        "error",
        ...localMediaInputOptions,
        "-show_entries",
        "format=format_name,start_time,duration:stream=codec_type,codec_name,pix_fmt,color_transfer,channels,width,height,avg_frame_rate,r_frame_rate,sample_aspect_ratio,start_time,duration,bit_rate:stream_tags=alpha_mode,DURATION:stream_disposition=attached_pic:stream_side_data=rotation",
        "-of",
        "json",
        task.source,
      ]));
    const probe = z
      .object({
        streams: z.array(
          z.object({
            codec_type: z.string(),
            codec_name: z.string().optional(),
            pix_fmt: z.string().optional(),
            color_transfer: z.string().optional(),
            tags: z
              .object({
                alpha_mode: z.string().optional(),
                DURATION: z.string().optional(),
              })
              .optional(),
            channels: z.number().optional(),
            width: z.number().optional(),
            height: z.number().optional(),
            avg_frame_rate: z.string().optional(),
            r_frame_rate: z.string().optional(),
            sample_aspect_ratio: z.string().optional(),
            start_time: z.string().optional(),
            duration: z.string().optional(),
            bit_rate: z.string().optional(),
            disposition: z.object({ attached_pic: z.number() }).optional(),
            side_data_list: z
              .array(z.object({ rotation: z.number().optional() }))
              .optional(),
          }),
        ),
        format: z.object({
          format_name: z.string().optional(),
          start_time: z.string().optional(),
          duration: z.string().optional(),
        }),
      })
      .parse(JSON.parse(z.string().parse(raw)));
    const audio = probe.streams.find((stream) => stream.codec_type === "audio");
    const streams = probe.streams.filter(
      (stream) =>
        (stream.codec_type === "audio" || stream.codec_type === "video") &&
        !stream.disposition?.attached_pic,
    );
    const video = streams.find((stream) => stream.codec_type === "video");
    const rotated =
      Math.abs(
        video?.side_data_list?.find((data) => data.rotation !== undefined)
          ?.rotation ?? 0,
      ) %
        180 ===
      90;
    const aspect = rational(video?.sample_aspect_ratio, ":") || 1;
    const reportedFps =
      rational(video?.avg_frame_rate, "/") ||
      rational(video?.r_frame_rate, "/");
    const duration = Number(probe.format.duration);
    const { zero } = mediaClockOrigin(streams, probe.format.format_name);
    const formatStart = Number(probe.format.start_time) || 0;
    const reportedStart = Number(video?.start_time);
    const streamStart = Number.isFinite(reportedStart)
      ? reportedStart
      : formatStart;
    const mediaStart = Math.max(0, streamStart - secondsOf(zero));
    // Matroska can carry a track's end as a tag instead of a stream duration.
    const trackEnd = video?.tags?.DURATION?.split(":").reduce(
      (seconds, part) => seconds * 60 + Number(part),
      0,
    );
    const declaredDuration = Number(video?.duration);
    const streamDuration =
      declaredDuration > 0
        ? declaredDuration
        : (trackEnd ?? streamStart) - streamStart;
    const containers = probe.format.format_name?.split(",");
    const mp4 = containers?.includes("mp4");
    const copyable =
      !!video &&
      probe.streams.filter((stream) => stream.codec_type === "audio").length ===
        1;
    // WAV has no start time, and a RIFF header no size past 4 GiB. FFmpeg moves the copy by the
    // file's own start, so both must be zero.
    const wav =
      (mp4 || containers?.includes("matroska")) &&
      Number(audio?.start_time) === 0 &&
      formatStart === 0 &&
      ((Number(audio?.bit_rate) || Infinity) * (duration || Infinity)) / 8 <
        2 ** 32 - 2 ** 20;
    const info = MediaInfoSchema.parse({
      duration:
        Number.isFinite(duration) && duration > 0 ? duration : undefined,
      channels: audio?.channels,
      soundCopy: !copyable
        ? undefined
        : mp4 && ["aac", "mp3"].includes(audio?.codec_name ?? "")
          ? "m4a"
          : wav
            ? WAV_CODECS.find((codec) => codec === audio?.codec_name)
            : undefined,
      video: video && {
        width: rotated ? video.height : video.width,
        height: rotated ? video.width : video.height,
        pixelAspect: rotated ? 1 / aspect : aspect,
        fps: reportedFps || 30,
        duration:
          Number.isFinite(streamDuration) && streamDuration > 0
            ? streamDuration
            : Math.max(
                0,
                (duration || 0) - Math.max(0, streamStart - formatStart),
              ),
        start: mediaStart,
        ffmpegOffset: formatStart - secondsOf(zero),
        proxyOffset: Math.max(0, formatStart) - secondsOf(zero),
        matchFps: matchProjectRate(reportedFps),
        codec: video.codec_name ?? "unknown",
        alpha: transparent(video),
        hdr: ["smpte2084", "arib-std-b67"].includes(video.color_transfer ?? ""),
      },
    });
    await writeFile(join(task.directory, "probe.json"), JSON.stringify(info));
  } else if (task.kind === "ramp") {
    if (!task.ramp) throw new Error("A ramp job needs its run.");
    const { prepareLocalRun } = await import("../hyperframes/rampSource");
    const result = await prepareLocalRun(
      task.source,
      join(task.directory, "ramp.wav"),
      task.ramp.run,
      task.ramp.frames,
      abort.signal,
    );
    if (!result?.success)
      throw new Error(result?.stderr || "Could not prepare ramp audio.");
  } else if (task.kind === "sound") {
    const copy = task.info?.soundCopy;
    if (!copy) throw new Error("This media has no sound to copy.");
    // WAV discards packet times. Fill dropouts as the mixer does or later words play early.
    await run([
      ...ffmpeg,
      ...localMediaInputOptions,
      "-i",
      task.source,
      "-map",
      "0:a:0",
      ...(copy === "m4a"
        ? ["-c:a", "copy", "-movflags", "+faststart", "-f", "mp4"]
        : ["-af", PCM_CLOCK_FILTER, "-c:a", copy, "-f", "wav"]),
      join(task.directory, mediaArtifacts.sound),
    ]);
  } else if (task.kind === "copy") {
    // Keep the original picture packets and clock. Only a late mic needs
    // sound in this copy. Preserve PCM depth and store decoded speech as FLAC.
    const sound = task.copyAudio ? await firstSoundTime(probeFile) : null;
    const pcm = WAV_CODECS.find((name) => name === sound?.codec);
    await run([
      ...ffmpeg,
      ...localMediaInputOptions,
      "-copyts",
      "-i",
      task.source,
      "-map",
      "0:v:0",
      "-c:v",
      "copy",
      ...(sound
        ? [
            "-map",
            "0:a:0",
            "-af",
            recordingFilter(sound.discardSamples, secondsOf(sound.time)),
            "-c:a",
            pcm ?? "flac",
            ...(pcm ? [] : ["-compression_level", "1", "-sample_fmt", "s32"]),
          ]
        : []),
      // The start is written in this clock, whose default of milliseconds is off a frame's time.
      "-movie_timescale",
      "48000",
      // Both local readers can fetch the movie header by range. Moving it to
      // the front would rewrite the whole recording before the first frame.
      "-f",
      "mp4",
      join(task.directory, mediaArtifacts.copy),
    ]);
  } else if (task.kind === "peaks" || task.kind === "pcm") {
    const channels = task.info?.channels;
    if (!channels) throw new Error("The media has no audio stream.");
    const waveform = task.kind === "peaks";
    const rate = waveform ? peakSampleRate : AUDIO_SAMPLE_RATE;
    const sound = needsSoundTime(task.source, task.info)
      ? await firstSoundTime(probeFile)
      : undefined;
    const copyPcm = task.info?.soundCopy && task.info.soundCopy !== "m4a";
    const filter = copyPcm
      ? PCM_CLOCK_FILTER
      : sound && (isMkvRecording(task.source) || sound.discardSamples)
        ? recordingFilter(sound.discardSamples)
        : undefined;
    await run(
      [
        ...ffmpeg,
        ...localMediaInputOptions,
        "-i",
        task.source,
        "-map",
        "0:a:0",
        "-vn",
        ...(filter ? ["-af", filter] : []),
        "-ar",
        String(rate),
        ...(waveform ? [] : ["-ac", "1"]),
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
      ],
      {
        consume: async (stream) => {
          const path = join(task.directory, mediaArtifacts[task.kind]);
          if (waveform) {
            await writeFile(
              path,
              await encodePeaks(
                stream,
                channels,
                sound ? secondsOf(sound.time) : 0,
              ),
            );
            return;
          }
          const file = Bun.file(path).writer();
          try {
            const lead = sound ? Math.max(0, Number(sampleOf(sound.time))) : 0;
            const silence = new Uint8Array(Math.min(lead * 2, 1 << 20));
            for (let bytes = lead * 2; bytes > 0;) {
              const size = Math.min(bytes, silence.length);
              file.write(silence.subarray(0, size));
              await file.flush();
              bytes -= size;
            }
            for await (const chunk of stream) {
              file.write(chunk);
              await file.flush();
            }
          } finally {
            await file.end();
          }
        },
      },
    );
  } else {
    const video = task.info?.video;
    if (!video) throw new Error("The media has no video stream.");
    if (task.kind === "scrub") {
      // A scrub proxy takes minutes: it gives way to the preview's own work.
      setPriority(19);
      // An opaque proxy would draw black where the clip is transparent.
      if (video.alpha)
        throw new Error("Transparent video scrubs from the source.");
      // Every frame is a keyframe at the source's timestamps, so a seek decodes one small
      // picture and proxy frame N is source frame N.
      await run([
        ...ffmpeg,
        ...localMediaInputOptions,
        "-i",
        task.source,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        `${await colourTags(video)},${scrubFilter(video)}`,
        "-fps_mode",
        "passthrough",
        "-c:v",
        "libx264",
        "-preset",
        "superfast",
        "-crf",
        "28",
        "-g",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-threads",
        "1",
        "-movflags",
        "+faststart",
        "scrub.mp4",
      ]);
    } else if (task.kind === "pieces") {
      const pictures = await sourcePictures(task.source, {
        projectDir: task.projectDir,
        signal: abort.signal,
        probe: probeFile,
      });
      if (!pictures)
        throw new Error("The video has no presentation timestamps.");
      const { av, format } = mediaClock(await probeFile(mediaStreamsArgs));
      const ffmpegStart = Number(format?.start_time) || 0;
      const start = Math.max(0, ffmpegStart);
      const tick = secondsOf(pictures.tick);
      // Editing proxies count from FFmpeg's start, never below zero. Export keeps the native ticks.
      const startTicks = BigInt(
        Math.sign(start) * Math.round(Math.abs(start) / tick),
      );
      const times = [
        ...new Set(
          pictures.packets.map(({ pts }) => Number(pts - startTicks) * tick),
        ),
      ];
      const { sampleOffsets, ...plan } = cutPieces(times, 1 / video.fps);
      const samples = new Float64Array(sampleOffsets.length + times.length);
      samples.set(sampleOffsets);
      samples.set(times, sampleOffsets.length);
      await writeFile(join(task.directory, proxySamplesFile), samples);
      await writeFile(
        join(task.directory, "pieces.json"),
        JSON.stringify(
          PiecesSchema.parse({
            timeBase: av.find(({ codec_type }) => codec_type === "video")
              ?.time_base,
            start,
            ffmpegStart,
            audio:
              av.find(({ codec_type }) => codec_type === "audio")?.codec_name ??
              null,
            ...plan,
          }),
        ),
      );
    } else if (task.kind === "proxy") {
      const step = task.proxy;
      if (!step) throw new Error("The editing proxy step is missing.");
      // The video plays from its source meanwhile, so the editor goes first.
      if (!makesProxy(video)) setPriority(19);
      const { pieces } = step;
      const sound = pieces.audio === "aac";
      const directory = join(task.directory, "pieces");
      if (step.step === "encode") {
        const { first, end } = step;
        const from = first ? pieces.cuts[first - 1] : undefined;
        const to = pieces.cuts[end - 1];
        // Plans from before FFmpeg's start was stored started the proxy's clock there.
        const ffmpegStart = pieces.ffmpegStart ?? pieces.start;
        const filters = [
          ...(from === undefined ? [] : [`trim=start=${from}`]),
          await colourTags(video),
          proxyFilter(video),
          "format=yuv420p",
        ];
        if (
          first === 0 &&
          pieces.cuts.length &&
          !sound &&
          pieces.videoStart > 0
        ) {
          // Chromium rebases a video-only HLS stream to its first picture. Hold that
          // picture at zero. On the first original frame, save the delay tpad added
          // so every original keeps its presentation time, including on VFR input.
          const padTicks = `st(0,PTS-round(${pieces.videoStart}/TB))`;
          filters.push(
            "tpad=start=1:start_mode=clone",
            `setpts='if(eq(N,0),0,PTS-if(eq(N,1),${padTicks},ld(0)))'`,
          );
        }
        const encoders = {
          nvenc: [
            ...["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq"],
            ...["-rc", "vbr", "-cq", "25", "-b:v", "0"],
          ],
          // About libx264's CRF 20: a picture for editing, while export reads the source.
          x264: [
            ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"],
            ...["-threads", "4"],
          ],
        };
        await mkdirWithinProjectAsync(task.directory, directory);
        // Each fragment goes to the piece its first frame's time falls in. A piece is whole
        // once the next one begins, or, for the run's last, once FFmpeg finishes.
        let piece: { index: number; file: Bun.FileSink } | undefined;
        await run(
          [
            task.ffmpeg,
            "-nostdin",
            "-v",
            "error",
            // Decoding a 4K source is most of the work; a few cores make it about 5x real time.
            "-threads",
            String(Math.min(6, Math.max(2, availableParallelism() >> 1))),
            "-filter_threads",
            "2",
            ...localMediaInputOptions,
            // The source's own timestamps from its start, never below zero, as export reads them,
            // from whichever piece this run starts at. FFmpeg's -ss counts from its own start,
            // which FFmpeg 7 and older put on Matroska's priming before zero, and its accurate
            // seek trims on that clock too, so the trim filter keeps the frames after the cut.
            "-copyts",
            "-itsoffset",
            String(-pieces.start),
            ...(from === undefined
              ? []
              : [
                  "-noaccurate_seek",
                  "-ss",
                  String(from + pieces.start - ffmpegStart),
                ]),
            "-i",
            task.source,
            ...(to === undefined ? [] : ["-to", String(to)]),
            "-map",
            "0:v:0",
            ...(sound ? ["-map", "0:a:0"] : []),
            "-sn",
            "-dn",
            "-vf",
            filters.join(","),
            // Keep every source frame at its own timestamp so the preview and export agree.
            "-fps_mode",
            "passthrough",
            // The source's own clock, so a Matroska file's millisecond times stay as they are.
            "-enc_time_base:v",
            pieces.timeBase,
            ...encoders[task.encoder ?? "x264"],
            "-profile:v",
            "high",
            // A keyframe every half second bounds what a seek decodes; no B-frames, so a decoder
            // puts out each frame at once. Each piece starts on a keyframe of its own.
            "-g",
            String(Math.max(1, Math.round(video.fps / 2))),
            "-bf",
            "0",
            "-forced-idr",
            "1",
            ...(end - first > 1
              ? [
                  "-force_key_frames",
                  pieces.cuts
                    .slice(first, end - 1)
                    .map(String)
                    .join(","),
                ]
              : []),
            // AAC pieces carry the source's packets from the cut on, as the joined file does.
            ...(sound
              ? [
                  "-c:a",
                  "copy",
                  "-bsf:a",
                  `noise=drop=lt(pts*tb\\,${from ?? 0})`,
                ]
              : ["-an"]),
            "-avoid_negative_ts",
            "disabled",
            "-fflags",
            "+bitexact",
            // A fragment at every keyframe, each carrying its own time, so any piece plays after
            // the shared header and the pieces in order are one file.
            "-f",
            "mp4",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof+frag_discont+skip_trailer",
            "pipe:1",
          ],
          {
            consume: async (stream) => {
              const header: Uint8Array[] = [];
              let track: ReturnType<typeof firstTrack> | undefined;
              for await (const box of streamBoxes(stream)) {
                const type = String.fromCharCode(...box.subarray(4, 8));
                if (!track) {
                  header.push(box);
                  if (type !== "moov") continue;
                  track = firstTrack(box.subarray(8));
                  // Every run writes the same header; it is kept from the first.
                  const init = Bun.file(join(directory, "init.mp4"));
                  if (!(await init.exists())) {
                    await writeFile(
                      join(directory, "init.tmp"),
                      Buffer.concat(header),
                    );
                    await rename(join(directory, "init.tmp"), init.name!);
                  }
                  continue;
                }
                if (type === "moof") {
                  const index = pieceAt(
                    pieces,
                    fragmentStart(box.subarray(8), track.id) / track.timescale,
                  );
                  // Pieces outside this run may be made already; they are never written here.
                  if (index < first || index >= end)
                    throw new Error(
                      `The editing proxy run for pieces ${first} to ${end - 1} made a frame of piece ${index}.`,
                    );
                  if (piece?.index !== index) {
                    if (piece) {
                      await piece.file.end();
                      emit({ type: "piece", index: piece.index });
                    }
                    piece = {
                      index,
                      file: Bun.file(join(directory, `${index}.mp4`)).writer(),
                    };
                  }
                }
                piece?.file.write(box);
              }
            },
          },
        );
        if (piece) {
          await piece.file.end();
          emit({ type: "piece", index: piece.index });
        }
      } else {
        const files = [
          "init.mp4",
          ...pieceSpans(pieces).map((_, index) => `${index}.mp4`),
        ].map((name) => Bun.file(join(directory, name)));
        await run(
          [
            task.ffmpeg,
            "-nostdin",
            "-v",
            "error",
            "-copyts",
            ...localMediaInputOptions,
            "-f",
            "mp4",
            "-i",
            "pipe:0",
            ...localMediaInputOptions,
            // The sound from the source on the pieces' clock: the source's own, from its start.
            ...(pieces.start ? ["-itsoffset", String(-pieces.start)] : []),
            "-i",
            task.source,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0?",
            "-c:v",
            "copy",
            // AAC copies exactly; anything else becomes AAC, which MP4 and every browser hold.
            "-c:a",
            ...(sound ? ["copy"] : AAC_ENCODER),
            ...(sound ? [] : ["-b:a", "256k"]),
            "-movflags",
            "+faststart",
            "-y",
            "proxy.mp4",
          ],
          {
            // The header, then every piece's fragments in order: one fragmented file.
            feed: async (stdin) => {
              for (const file of files)
                for await (const chunk of file.stream()) {
                  stdin.write(chunk);
                  await stdin.flush();
                }
              await stdin.end();
            },
          },
        );
      }
    } else if (task.kind === "frame" || task.kind === "thumbnail") {
      await run([
        ...ffmpeg,
        ...localMediaInputOptions,
        "-ss",
        String(task.time),
        "-i",
        task.source,
        "-map",
        "0:v:0",
        "-an",
        "-vf",
        scaleFilter(video),
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-q:v",
        String(mediaSettings.jpegQuality),
        "-update",
        "1",
        "frame.jpg",
      ]);
      if (!(await Bun.file(join(task.directory, "frame.jpg")).exists()))
        throw new Error("No video frame exists at that time.");
    } else {
      // Strips are made while someone edits: they give way to the editor and the preview.
      setPriority(19);
      const sheet = filmstripLayout(video).sheets[task.sheet ?? 0];
      if (!sheet) throw new Error("The filmstrip has no such sheet.");
      const interval = mediaSettings.filmstripInterval;
      const from = sheet.start * interval;
      const span = Math.min(sheet.count * interval, video.duration - from);
      const sprite = `sprite-${sheet.index}.jpg`;
      const scale = filmstripScaleFilter(video);
      const tile = `tile=${sheet.columns}x${sheet.rows}:nb_frames=${sheet.count}`;
      const tileW = tileWidth(video);

      const isInputBsfUnsupported = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return (
          /option\s+bsf(?::v)?\b.*cannot be applied to input/i.test(message) ||
          /unrecognized option\s+['"]?bsf/i.test(message) ||
          /error splitting the argument list/i.test(message) ||
          /invalid bitstream filter|no such filter.*noise|error initializing.*noise/i.test(
            message,
          )
        );
      };
      let allowInputBsf = true;

      // Single-pass tiling straight to JPEG: keyframes alone when one falls within a tile of
      // every slot, else reference frames with unneeded GOP tails dropped before decoding.
      // Input `-bsf:v` requires FFmpeg 7+; FFmpeg 6.x rejects it before `-i`, so fall back cleanly.
      // A 2.002 s NTSC keyframe maps to its 2 s slot.
      const renderSinglePass = async (
        mode: "keyframes" | "noref",
        options: {
          dropExpr?: string;
          checkKeyGaps?: boolean;
        } = {},
      ): Promise<{
        count: number;
        aborted: boolean;
        keyCoverageOk: boolean;
        seenKeys: number[];
      }> => {
        await rm(join(task.directory, sprite), { force: true });
        let tiles = 0;
        let firstKey: number | undefined;
        let lastKey = 0;
        let maxGap = 0;
        const seenKeys: number[] = [];
        const gapStop = options.checkKeyGaps
          ? new AbortController()
          : undefined;
        const limit = interval + 1 / video.fps;
        const vf = [
          ...(options.checkKeyGaps ? ["showinfo=checksum=0"] : []),
          `fps=1/${interval}:start_time=0:round=${mode === "keyframes" ? "near" : "up"}:eof_action=pass`,
          scale,
          "showinfo=checksum=0",
          tile,
        ].join(",");
        const inputBsf =
          allowInputBsf && mode === "keyframes"
            ? "noise=drop=not(key)"
            : allowInputBsf && options.dropExpr
              ? `noise=drop=${options.dropExpr}`
              : undefined;
        try {
          await run(
            [
              ...ffmpeg,
              "-v",
              "info",
              ...localMediaInputOptions,
              "-skip_loop_filter",
              "all",
              "-skip_frame",
              mode === "keyframes" ? "nokey" : "noref",
              ...(inputBsf ? ["-bsf:v", inputBsf] : []),
              ...(from ? ["-ss", String(from)] : []),
              "-t",
              String(span),
              "-i",
              task.source,
              "-map",
              "0:v:0",
              "-an",
              "-vf",
              vf,
              "-frames:v",
              "1",
              "-threads",
              "1",
              "-q:v",
              String(mediaSettings.jpegQuality),
              "-update",
              "1",
              sprite,
            ],
            {
              stop: gapStop?.signal,
              onLine: (line) => {
                if (
                  !line.includes("Parsed_showinfo_") ||
                  !line.includes("pts_time:")
                )
                  return;
                if (
                  options.checkKeyGaps &&
                  line.includes("Parsed_showinfo_0")
                ) {
                  const match = /pts_time:([\d.eE+-]+)/.exec(line);
                  if (!match) return;
                  const time = Number(match[1]);
                  firstKey ??= time;
                  maxGap = Math.max(maxGap, time - lastKey);
                  lastKey = time;
                  seenKeys.push(time);
                  if (firstKey > interval / 2 + 1 / video.fps || maxGap > limit)
                    gapStop?.abort();
                  return;
                }
                tiles++;
              },
            },
          );
        } catch (error) {
          if (inputBsf && isInputBsfUnsupported(error)) {
            allowInputBsf = false;
            return renderSinglePass(mode, options);
          }
          throw error;
        }
        const keyCoverageOk =
          !gapStop?.signal.aborted &&
          seenKeys.length > 0 &&
          (firstKey ?? Infinity) <= interval / 2 + 1 / video.fps &&
          Math.max(maxGap, span - lastKey) <= limit;
        return {
          count: Math.min(tiles, sheet.count),
          aborted: gapStop?.signal.aborted ?? false,
          keyCoverageOk,
          seenKeys,
        };
      };

      const mp4Keys =
        !video.start && !video.ffmpegOffset
          ? await readMp4Keyframes(task.source).catch(() => null)
          : null;

      let count = 0;
      if (mp4Keys !== null) {
        const plan = planFilmstripSheet(mp4Keys, {
          from,
          span,
          interval,
          fps: video.fps,
          count: sheet.count,
          duration: video.duration,
        });
        count = (
          plan.mode === "keyframes"
            ? await renderSinglePass("keyframes")
            : await renderSinglePass("noref", { dropExpr: plan.dropExpr })
        ).count;
      } else {
        const first = await renderSinglePass("keyframes", {
          checkKeyGaps: true,
        });
        if (first.keyCoverageOk) {
          count = first.count;
        } else {
          let sheetKeys = first.seenKeys;
          if (first.aborted) {
            const raw = z
              .string()
              .parse(
                await run([
                  ...ffmpeg,
                  ...localMediaInputOptions,
                  ...(from ? ["-ss", String(from)] : []),
                  "-i",
                  task.source,
                  "-t",
                  String(span),
                  "-map",
                  "0:v:0",
                  "-an",
                  "-c:v",
                  "copy",
                  "-bsf:v",
                  "noise=drop=not(key)",
                  "-f",
                  "framecrc",
                  "pipe:1",
                ]),
              );
            sheetKeys = parseFramecrcKeyframes(raw);
          }
          const plan = planFilmstripSheet(sheetKeys, {
            from: 0,
            span,
            interval,
            fps: video.fps,
            count: sheet.count,
            duration: video.duration - from,
          });
          count = (
            await renderSinglePass("noref", {
              dropExpr: plan.mode === "noref" ? plan.dropExpr : undefined,
            })
          ).count;
        }
      }

      // Keyframes can stop short of a file's last slot: decode only the slots beyond them.
      for (
        let time = from + count * interval;
        count < sheet.count && time < video.duration;
        time += interval
      ) {
        const seekTime = Math.floor(time * video.fps + 1e-7) / video.fps;
        let decoded = false;
        if (count === 0) {
          await run(
            [
              ...ffmpeg,
              "-v",
              "info",
              ...localMediaInputOptions,
              "-ss",
              String(seekTime),
              "-i",
              task.source,
              "-map",
              "0:v:0",
              "-an",
              "-vf",
              `${scale},showinfo=checksum=0,${tile}`,
              "-frames:v",
              "1",
              "-threads",
              "1",
              "-q:v",
              String(mediaSettings.jpegQuality),
              "-update",
              "1",
              sprite,
            ],
            {
              onLine: (line) => {
                if (
                  line.includes("Parsed_showinfo_") &&
                  line.includes("pts_time:")
                )
                  decoded = true;
              },
            },
          );
          if (
            !decoded ||
            !(await Bun.file(join(task.directory, sprite)).exists())
          ) {
            await rm(join(task.directory, sprite), { force: true });
            break;
          }
          count++;
        } else {
          const col = count % sheet.columns;
          const row = Math.floor(count / sheet.columns);
          const tempSprite = `sprite-${sheet.index}.tmp.jpg`;
          await run(
            [
              ...ffmpeg,
              "-v",
              "info",
              "-i",
              sprite,
              ...localMediaInputOptions,
              "-ss",
              String(seekTime),
              "-i",
              task.source,
              "-filter_complex",
              `[0:v]setpts=0[base];[1:v]${scale},setpts=0,showinfo=checksum=0[tile];[base][tile]overlay=x=${col * tileW}:y=${row * mediaSettings.tileHeight}:eof_action=endall`,
              "-frames:v",
              "1",
              "-threads",
              "1",
              "-q:v",
              String(mediaSettings.jpegQuality),
              "-update",
              "1",
              tempSprite,
            ],
            {
              onLine: (line) => {
                if (
                  line.includes("Parsed_showinfo_") &&
                  line.includes("pts_time:")
                )
                  decoded = true;
              },
            },
          );
          if (
            !decoded ||
            !(await Bun.file(join(task.directory, tempSprite)).exists())
          ) {
            await rm(join(task.directory, tempSprite), { force: true });
            break;
          }
          await rename(
            join(task.directory, tempSprite),
            join(task.directory, sprite),
          );
          count++;
        }
      }
      await emit({ type: "tiles", count });
    }
  }
  await emit({ type: "done" });
} catch (error) {
  await emit({
    type: "error",
    error: error instanceof Error ? error.message : String(error),
  });
}
