type Tool = "ffmpeg" | "ffprobe";

const checks = new Map<
  Tool,
  { path: string; modified: number; ready: Promise<boolean> }
>();

async function checkVersion(tool: Tool, path: string) {
  const process = Bun.spawn([path, "-version"], {
    stderr: "ignore",
    timeout: 1_000,
    killSignal: "SIGKILL",
  });
  const output = await new Response(process.stdout).text();
  if ((await process.exited) !== 0) return false;
  if (tool === "ffprobe") return /^ffprobe version \S/m.test(output);

  // FFmpeg 5.1 added -fps_mode. Git builds only report a number for libavcodec.
  const version = /^libavcodec\s+(\d+)\.\s*(\d+)/m.exec(output);
  return !!version && Number(version[1]) * 1000 + Number(version[2]) >= 59_037;
}

async function available(tool: Tool) {
  const path = Bun.which(tool);
  if (!path) return false;
  const modified = Bun.file(path).lastModified;
  const previous = checks.get(tool);
  if (previous?.path === path && previous.modified === modified)
    return previous.ready;

  const ready = checkVersion(tool, path).catch((error: unknown) => {
    console.warn(`Could not check ${tool}:`, error);
    return false;
  });
  checks.set(tool, { path, modified, ready });
  const ok = await ready;
  // Check again must see a repaired installation, even at the same path.
  if (!ok && checks.get(tool)?.ready === ready) checks.delete(tool);
  return ok;
}

export async function ffmpegReady() {
  const [ffmpeg, ffprobe] = await Promise.all([
    available("ffmpeg"),
    available("ffprobe"),
  ]);
  return ffmpeg && ffprobe;
}
