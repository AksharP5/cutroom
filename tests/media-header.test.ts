import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createApp } from "../src/server/app";

const baseUrl = "http://127.0.0.1:4941";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "opening a project reads each recording once for its timeline, picture, problems and thumbnails",
  async () => {
    const root = await mkdtemp("/var/tmp/cutroom-media-header.test-");
    const calls = join(root, "calls");
    const bin = join(root, "bin");
    const counting = join(bin, "ffprobe");
    await mkdir(bin);
    await writeFile(calls, "");
    await writeFile(
      counting,
      `#!/bin/sh\necho "$*" >> "${calls}"\nexec "${Bun.which("ffprobe")}" "$@"\n`,
      { mode: 0o755 },
    );
    const { PATH, HYPERFRAMES_FFPROBE_PATH } = process.env;
    const runtime = await createApp({
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
      port: 4941,
    });
    try {
      const project = await runtime.projects.create({ name: "Recordings" });
      const recording = (name: string, ...options: string[]) =>
        expect(
          spawnSync("ffmpeg", [
            ...["-v", "error", "-f", "lavfi"],
            ...["-i", "testsrc2=s=64x36:r=30:d=1", "-f", "lavfi"],
            ...["-i", "sine=d=1", ...options, join(project.path, name)],
          ]).status,
        ).toBe(0);
      recording(
        "phone.mp4",
        ...["-c:v", "libx265", "-x265-params"],
        "log-level=none",
      );
      // Sound first: the picture is not the file's first stream.
      recording("camera.mov", ...["-map", "1", "-map", "0", "-c:v", "libx264"]);
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="8">
<video id="phone" class="clip" src="phone.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video>
<video id="camera" class="clip" src="camera.mov" muted data-start="1" data-duration="4" data-track-index="0"></video>
</main></body></html>`,
      );
      process.env.PATH = `${bin}${delimiter}${PATH}`;
      process.env.HYPERFRAMES_FFPROBE_PATH = counting;
      const get = async (path: string) => {
        const response = await runtime.app.request(`${baseUrl}/api/${path}`);
        expect(response.ok).toBe(true);
        return response;
      };
      const probe = async (file: string) => {
        const path = `cutroom/projects/${project.id}/media/probe?path=${file}`;
        let response = await get(path);
        for (; response.status === 202; response = await get(path))
          await Bun.sleep(20);
        return response.json();
      };
      const [, , lint, phone, camera] = await Promise.all([
        get(`cutroom/projects/${project.id}/timeline`),
        get(`projects/${project.id}/preview`),
        get(`projects/${project.id}/lint?composition=index.html`),
        probe("phone.mp4"),
        probe("camera.mov"),
      ]);
      const findings = JSON.stringify(await lint.json());
      expect(findings).toContain("HEVC/H.265 codec: phone.mp4.");
      expect(findings).toContain(
        'Video \\"camera.mov\\" runs out after 1s of its 4s slot',
      );
      expect(phone).toMatchObject({ video: { codec: "hevc", width: 64 } });
      expect(camera).toMatchObject({ video: { codec: "h264" }, channels: 1 });

      const reads = (await readFile(calls, "utf8")).split("\n");
      for (const file of ["phone.mp4", "camera.mov"])
        expect(reads.filter((call) => call.endsWith(file))).toHaveLength(1);
    } finally {
      process.env.PATH = PATH;
      if (HYPERFRAMES_FFPROBE_PATH === undefined)
        delete process.env.HYPERFRAMES_FFPROBE_PATH;
      else process.env.HYPERFRAMES_FFPROBE_PATH = HYPERFRAMES_FFPROBE_PATH;
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
