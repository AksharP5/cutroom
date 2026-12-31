import { join } from "node:path";
import {
  exactAudioRead,
  extractAudioMetadata,
  ffmpegSeekSeconds,
  runFfprobe,
} from "@hyperframes/engine";
import { decodableAudioStream } from "@hyperframes/parsers/media-streams";
import { mediaKind } from "../../shared/media";
import { secondsOf } from "../../shared/timeline/piece";
import { localMediaInputOptions, recordingFilter } from "../media/input";
import {
  firstSoundTime,
  mediaClock,
  mediaStreamsArgs,
} from "../media/pictureIndex";

type SpeechWindow = { start: number; end: number };

// Keep the recording's gaps, but leave out the silence before its microphone
// starts. Whisper can assign the opening words to any silence we give it.
async function speechRead(
  path: string,
  signal: AbortSignal,
  window?: SpeechWindow,
) {
  if (window) {
    const file = await extractAudioMetadata(path, { signal });
    const first =
      file.roundedAudioStartSeconds ??
      (file.mediaTimeOffsetSeconds ?? 0) + (file.audioStreamLeadSeconds ?? 0);
    const start = Math.max(window.start, first);
    return {
      audioStream: file.audioStream,
      start,
      ...exactAudioRead(
        ffmpegSeekSeconds(file, start),
        window.end - start,
        file,
      ),
    };
  }

  const probe = (args: string[]) => runFfprobe(path, args, signal);
  const streams = await probe(mediaStreamsArgs);
  const audioStream = decodableAudioStream(mediaClock(streams).av);
  if (audioStream === null)
    throw new Error("The recording has no readable sound.");
  const mic = await firstSoundTime(probe, { streams, audioStream });
  const start = Math.max(0, secondsOf(mic.time));
  return {
    audioStream,
    start,
    input: ["-copyts"],
    filter: recordingFilter(mic.discardSamples, start, "mic"),
  };
}

/** The audio to transcribe and the time of its first sample in the recording. */
export async function speechInput(
  path: string,
  scratch: string,
  signal: AbortSignal,
  window?: SpeechWindow,
) {
  if (!window && mediaKind(path)?.kind !== "video" && !/\.m4a$/i.test(path))
    return { file: path, start: 0 };
  const read = await speechRead(path, signal, window);
  const file = join(scratch, "speech.wav");
  const child = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-nostdin",
      "-y",
      ...localMediaInputOptions,
      ...read.input,
      "-i",
      path,
      "-map",
      `0:a:${read.audioStream}`,
      "-vn",
      "-af",
      read.filter,
      "-ac",
      "1",
      "-ar",
      "16000",
      file,
    ],
    { signal, stdout: "ignore", stderr: "pipe" },
  );
  const [error, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal.throwIfAborted();
  if (code !== 0)
    throw new Error(`Could not read the recording: ${error.trim() || code}`);
  return { file, start: read.start };
}
