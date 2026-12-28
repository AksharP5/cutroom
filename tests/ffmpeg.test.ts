import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function checkInstall(version: string, codec: string, script: string) {
  const folder = await mkdtemp(join(tmpdir(), "cutroom-ffmpeg-"));
  try {
    for (const name of ["ffmpeg", "ffprobe"]) {
      const path = join(folder, name);
      await Bun.write(
        path,
        `#!/bin/sh
echo ${name} >> calls
echo "${name} version ${version}"
echo "libavutil      57. 28.100 / 57. 28.100"
echo "libavcodec     ${codec} / ${codec}"
[ "${name}" = ffmpeg ] || [ ! -f broken ]
`,
      );
      await chmod(path, 0o755);
    }
    const module = join(import.meta.dir, "../src/server/ffmpeg");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { ffmpegReady } from ${JSON.stringify(module)};\n${script}`,
      ],
      { cwd: folder, env: { ...process.env, PATH: folder } },
    );
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const calls = await Bun.file(join(folder, "calls")).text();
    return { output: output.trim(), calls: calls.trim().split("\n").sort() };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test.each([
  ["Ubuntu 22.04's FFmpeg 4.4", "4.4.2-0ubuntu0.22.04.1", "58.134.100", false],
  ["FFmpeg 5.0", "5.0.1", "59. 18.100", false],
  ["FFmpeg 5.1", "5.1.1", "59. 37.100", true],
  ["a build from Git", "N-121159-g1b2c3d4", "62. 11.100", true],
  ["a broken install", "unknown", "unreadable", false],
])("%s: %s, libavcodec %s, supported %p", async (_, version, codec, ready) => {
  const { output } = await checkInstall(
    version,
    codec,
    "console.log(await ffmpegReady())",
  );
  expect(output).toBe(String(ready));
});

test("windows share a version check and can retry after repairing ffprobe", async () => {
  const { output, calls } = await checkInstall(
    "6.1",
    "60. 31.102",
    `
    await Bun.write("broken", "");
    const first = await Promise.all([ffmpegReady(), ffmpegReady()]);
    await Bun.file("broken").delete();
    console.log([...first, await ffmpegReady(), await ffmpegReady()].join(","));
  `,
  );
  expect(output).toBe("false,false,true,true");
  expect(calls).toEqual(["ffmpeg", "ffprobe", "ffprobe"]);
});
