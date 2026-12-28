import { join } from "node:path";
import { exactAudioRead, extractAudioMetadata } from "@hyperframes/engine";
import {
  PCM_CLOCK_FILTER,
  WAV_CODECS,
} from "@hyperframes/parsers/media-streams";
import { isMkvRecording } from "../../shared/media";
import { localMediaInputOptions } from "../media/input";

/** Whisper's own MKV extraction drops missing packets and shifts every later word earlier. */
export async function speechInput(
  path: string,
  scratch: string,
  signal: AbortSignal,
  window?: { start: number; end: number },
) {
  if (!window && !isMkvRecording(path)) return path;
  const metadata = await extractAudioMetadata(path, { signal });
  if (!window && !WAV_CODECS.some((codec) => codec === metadata.audioCodec))
    return path;
  const read = window
    ? exactAudioRead(window.start, window.end - window.start, metadata)
    : { input: [], filter: PCM_CLOCK_FILTER };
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
      `0:a:${metadata.audioStream}`,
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
  return file;
}
