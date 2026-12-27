import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each([
  ["Ubuntu 22.04's FFmpeg 4.4", "4.4.2-0ubuntu0.22.04.1", "58.134.100", false],
  ["FFmpeg 5.0", "5.0.1", "59. 18.100", false],
  ["FFmpeg 5.1", "5.1.1", "59. 37.100", true],
  ["a build from Git", "N-121159-g1b2c3d4", "62. 11.100", true],
])("%s: %s, libavcodec %s, supported %p", async (_, version, codec, ready) => {
  const folder = await mkdtemp(join(tmpdir(), "cutroom-ffmpeg-"));
  try {
    for (const name of ["ffmpeg", "ffprobe"]) {
      await Bun.write(
        join(folder, name),
        `#!/bin/sh\necho "${name} version ${version}"\necho "libavutil      57. 28.100 / 57. 28.100"\necho "libavcodec     ${codec} / ${codec}"\n`,
      );
      await chmod(join(folder, name), 0o755);
    }
    const { stdout } = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { ffmpegReady } from ${JSON.stringify(join(import.meta.dir, "../src/server/ffmpeg"))};
        process.stdout.write(String(await ffmpegReady()));`,
      ],
      { env: { ...process.env, PATH: `${folder}:${process.env.PATH}` } },
    );
    expect(await new Response(stdout).text()).toBe(String(ready));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
