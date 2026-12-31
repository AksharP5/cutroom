import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  realpath,
  rename,
  rm,
  utimes,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { getFfmpegBinary, runFfmpeg, runFfprobe } from "@hyperframes/engine";
import { projectFolderPath } from "./renderPaths.ts";
import { readPictureRevision } from "../media/cacheKeys.ts";

async function linkOrCopy(from: string, to: string) {
  await link(from, to).catch(() => copyFile(from, to, constants.COPYFILE_EXCL));
}

/** Uses the render worker's existing lock, held across source encoding and final assembly. */
export async function sourcePartCache(
  dir: string,
  projectDir: string,
  signal: AbortSignal,
) {
  const binary = getFfmpegBinary();
  const { revision } = await readPictureRevision(binary);
  let diagnostics = "";
  const result = await runFfmpeg(
    [
      "-nostdin",
      "-loglevel",
      "info",
      "-f",
      "lavfi",
      "-i",
      "color=size=16x16",
      "-frames:v",
      "1",
      "-c:v",
      "libx264",
      // MP4 global headers make libx264 report its core and revision at info level.
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    {
      signal,
      timeout: 5_000,
      onStderr: (chunk) => {
        diagnostics += chunk;
      },
    },
  );
  signal.throwIfAborted();
  const x264 = /264 - core (.+?) - H\.264/.exec(diagnostics)?.[1];
  if (
    !result.success ||
    !x264 ||
    revision !== (await readPictureRevision(binary)).revision
  )
    return;
  const banner = diagnostics.match(
    /^(?:ffmpeg version|\s+(?:configuration:|libav\w+\s|libsw\w+\s)).*$/gm,
  );
  if (!banner?.length) return;
  const cpu = /using cpu capabilities: (.+)/.exec(diagnostics)?.[1];
  const project = await realpath(projectDir);
  const runtime = [
    revision,
    banner,
    x264,
    cpu,
    process.arch,
    availableParallelism(),
  ];
  return {
    path(pieces: unknown, args: string[]) {
      // A render can open the same project through a different temporary folder each time.
      const inputs = args.map((arg) =>
        projectFolderPath(arg, projectDir, project),
      );
      const key = createHash("sha256")
        .update(JSON.stringify([project, runtime, [pieces, inputs]]))
        .digest("hex");
      return join(dir, `cutroom-source-v1-${key}.mp4`);
    },
    async runtimeMatches() {
      return revision === (await readPictureRevision(binary)).revision;
    },
  };
}

export async function restoreSourcePart(
  cached: string,
  output: string,
  fresh: () => Promise<boolean>,
  valid: (path: string) => Promise<boolean>,
) {
  const info = await lstat(cached).catch(() => undefined);
  if (!info?.isFile() || info.size === 0 || !(await valid(cached)))
    return false;
  await linkOrCopy(cached, output);
  if (!(await fresh())) return false;
  const now = new Date();
  await utimes(cached, now, now).catch(() => {});
  return true;
}

export async function saveSourcePart(
  output: string,
  cached: string,
  fresh: () => Promise<boolean>,
  valid: (path: string) => Promise<boolean>,
) {
  if (!(await valid(output))) return;
  const temp = `${cached}.tmp-${randomUUID()}`;
  try {
    await linkOrCopy(output, temp);
    if (await fresh()) await rename(temp, cached);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function validSourcePart(
  path: string,
  frames: number,
  signal: AbortSignal,
) {
  const data = await runFfprobe(
    path,
    [
      "-count_packets",
      "-show_entries",
      "stream=codec_name,nb_read_packets",
      "-of",
      "csv=p=0",
    ],
    signal,
  );
  return data.trim() === `h264,${frames}`;
}
