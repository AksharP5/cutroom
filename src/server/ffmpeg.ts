/** Install paths whose version is known to work, so only an install that doesn't is asked again. */
const supported = new Set<string>();

/**
 * Whether FFmpeg and ffprobe are installed, and FFmpeg is 5.1 or newer, the first with `-fps_mode`.
 * Its libavcodec tells the version, which a build from Git doesn't state as a number.
 */
export async function ffmpegReady() {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg || !Bun.which("ffprobe")) return false;
  if (supported.has(ffmpeg)) return true;
  const { stdout } = Bun.spawn([ffmpeg, "-version"], { stderr: "ignore" });
  const [, major, minor] =
    /^libavcodec\s+(\d+)\.\s*(\d+)/m.exec(await new Response(stdout).text()) ??
    [];
  if (Number(major) * 1000 + Number(minor) < 59_037) return false;
  supported.add(ffmpeg);
  return true;
}
