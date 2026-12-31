import { expect, setSystemTime, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ExportJobSchema, RendersSchema } from "../src/shared/export";
import { AGENT_HEADER } from "../src/shared/review";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";
import { renderCaptions } from "../src/server/captions/captions";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { audioFrameSample } from "../src/server/hyperframes/audioClock";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpServer } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";
import { addStarterClips } from "./starter-clips";

async function fixture() {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  const server = createMcpServer({
    fetch: (url, init) => project.app.request(url, init),
  });
  const client = new Client({ name: "export-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  return {
    ...project,
    editor,
    client,
    async close() {
      await client.close();
      await server.close();
      await editor.dispose();
      await project.close();
    },
  };
}
const result = <T>(schema: z.ZodType<T>, value: unknown) => {
  const response = z.object({ isError: z.boolean().optional() }).parse(value);
  expect(response.isError, JSON.stringify(value)).not.toBe(true);
  return z
    .object({ structuredContent: z.object({ result: schema }) })
    .parse(value).structuredContent.result;
};
const Started = z.object({ jobId: z.string(), outputPath: z.string() });

async function sceneProject(f: Awaited<ReturnType<typeof fixture>>) {
  const size = { width: 320, height: 240 };
  const p = await f.store.create({ name: "Demo", duration: 1, ...size });
  const start = (scene?: string, includeOverlays?: boolean) =>
    f.client.callTool({
      name: "export_start",
      arguments: { projectId: p.id, scene, includeOverlays },
    });
  expect((await start("screen")).isError).toBe(true);
  for (const color of ["red", "blue"]) {
    const frequency = color === "red" ? 440 : 880;
    await Bun.$`ffmpeg -v error -f lavfi -i color=${color}:size=320x240:rate=30:d=1 -f lavfi -i sine=f=${frequency}:r=48000:d=1 -c:v libx264 -c:a pcm_s16le ${join(p.path, `${color}.mkv`)}`;
  }
  const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="1" data-fps="30" data-no-timeline>
        <video id="screen" src="blue.mkv" data-has-audio="true" muted data-cutroom-muted data-track-index="0" data-start="0.2" data-duration="0.6" data-link="pair" data-cutroom-scene="camera" data-hidden style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
        <video id="camera" src="red.mkv" data-has-audio="true" data-track-index="1" data-start="0" data-duration="1" data-link="pair" data-cutroom-scene="camera" data-cutroom-keyframes="opacity 0 1, 0.5 1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
      </main></body></html>`;
  const page = join(p.path, "index.html");
  await writeFile(page, html);
  const document = await f.store.document(p);
  document.timelines["index.html"] = {
    ...emptyTimelineSettings(),
    tracks: [{ ...newTrack(1, "video"), locked: true }],
    sources: {
      "red.mkv": { role: "camera", size },
      "blue.mkv": { role: "screen", size },
    },
  };
  await f.store.writeDocument(p, document);
  return { p, html, page, start };
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "MCP exports the screen where it overlaps a locked camera, keeping the camera's sound and the saved cut",
  async () => {
    const f = await fixture();
    try {
      const { p, html, page, start } = await sceneProject(f);
      const saved = await readFile(join(p.path, "cutroom.json"), "utf8");
      const render = async (scene?: string, includeOverlays?: boolean) => {
        const started = await start(scene, includeOverlays);
        expect(started.structuredContent).not.toHaveProperty("result.angles");
        const { jobId, outputPath } = result(Started, started);
        let job;
        do {
          await Bun.sleep(200);
          job = result(
            ExportJobSchema,
            await f.client.callTool({
              name: "export_status",
              arguments: { jobId },
            }),
          );
        } while (job.status === "rendering");
        expect(job.status, job.error ?? "").toBe("complete");
        const audio =
          await Bun.$`ffmpeg -v error -i ${outputPath} -map 0:a -c:a pcm_f32le -f hash -hash sha256 -`.text();
        return { audio, outputPath };
      };
      const cut = await render();
      const screen = await render("screen");
      expect(screen.outputPath).toBe(
        join(p.path, "renders", "Demo screen.mp4"),
      );
      expect(screen.audio).toBe(cut.audio);
      const pixels = (
        await Bun.$`ffmpeg -v error -i ${screen.outputPath} -vf scale=1:1 -pix_fmt rgb24 -f rawvideo -`.quiet()
      ).stdout;
      expect(pixels.length).toBe(30 * 3);
      for (let frame = 0; frame < 30; frame++) {
        const blue = frame >= 6 && frame < 24;
        expect(pixels[frame * 3 + (blue ? 2 : 0)]).toBeGreaterThan(220);
      }
      expect(await readFile(page, "utf8")).toBe(html);
      expect(await readFile(join(p.path, "cutroom.json"), "utf8")).toBe(saved);
      await writeFile(
        page,
        html.replace(
          "</main>",
          `<div id="overlay" class="clip" data-track-index="2" data-start="0" data-duration="1" style="position:absolute;inset:0;background:white"></div></main>`,
        ),
      );
      const camera = await render("camera", false);
      expect(camera.outputPath).toBe(
        join(p.path, "renders", "Demo camera.mp4"),
      );
      expect(camera.audio).toBe(cut.audio);
      const frames = (output: string) =>
        Bun.$`ffmpeg -v error -i ${output} -map 0:v -f hash -hash sha256 -`.text();
      expect(await frames(camera.outputPath)).toBe(
        await frames(cut.outputPath),
      );
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "MCP renders each angle with the original mix and checks after a mid-export change",
  async () => {
    const f = await fixture();
    try {
      const { p, html, page, start } = await sceneProject(f);
      for (const invalid of [
        { angles: ["camera"] },
        { angles: ["cut", "cut"] },
        { angles: ["camera", "screen"], scene: "camera" },
        { angles: ["cut", "screen"], format: "wav" },
      ]) {
        const reply = await f.client.callTool({
          name: "export_start",
          arguments: { projectId: p.id, ...invalid },
        });
        expect(reply.isError).toBe(true);
      }
      await writeFile(
        page,
        html
          .replace("<body>", '<body style="margin:0;background:black">')
          .replace(
            "</main>",
            `<div id="overlay" class="clip" data-track-index="2" data-start="0" data-duration="1" style="position:absolute;inset:0;background:white"></div></main>`,
          ),
      );
      const many = await f.client.callTool({
        name: "export_start",
        arguments: {
          projectId: p.id,
          filename: "Angles.mp4",
          angles: ["cut", "camera", "screen"],
          includeOverlays: false,
        },
      });
      const { jobId } = result(Started, many);
      expect((await start()).isError).toBe(true);
      await writeFile(page, html.replaceAll("red.mkv", "blue.mkv"));
      let group;
      do {
        await Bun.sleep(150);
        group = result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { jobId },
          }),
        );
      } while (
        group.status === "rendering" ||
        group.angles?.some((angle) => angle.checks?.status === "checking")
      );
      expect(group.status, group.error ?? "").toBe("complete");
      expect(
        group.angles?.map((angle) => [
          angle.angle,
          angle.status,
          angle.checks?.status,
        ]),
      ).toEqual([
        ["cut", "complete", "complete"],
        ["camera", "complete", "complete"],
        ["screen", "complete", "complete"],
      ]);
      const files = [
        "Angles.mp4",
        "Angles camera.mp4",
        "Angles screen.mp4",
      ].map((filename) => join(p.path, "renders", filename));
      expect(group.files).toEqual(files);
      const pixels = async (path: string) =>
        (
          await Bun.$`ffmpeg -v error -i ${path} -vf scale=1:1 -pix_fmt rgb24 -f rawvideo -`.quiet()
        ).stdout;
      const [cut, camera, screen] = await Promise.all(files.map(pixels));
      expect(Math.min(...cut!)).toBeGreaterThan(220);
      for (let frame = 0; frame < 30; frame++) {
        expect(camera![frame * 3]).toBeGreaterThan(220);
        if (frame >= 6 && frame < 24)
          expect(screen![frame * 3 + 2]).toBeGreaterThan(220);
        else
          expect(
            Math.max(...screen!.subarray(frame * 3, frame * 3 + 3)),
          ).toBeLessThan(20);
      }
      const sound = await Promise.all(
        files.map((file) =>
          Bun.$`ffmpeg -v error -i ${file} -map 0:a -c:a pcm_f32le -f hash -hash sha256 -`.text(),
        ),
      );
      expect(new Set(sound).size).toBe(1);
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a whole export expects the frames of its authored length, not the timeline's rounded-up last frame",
  async () => {
    const f = await fixture();
    try {
      const p = await f.store.create({ name: "Drift", duration: 1 });
      await Bun.$`ffmpeg -v error -f lavfi -i color=red:size=320x240:rate=30000/1001:d=1 -c:v libx264 ${join(p.path, "red.mp4")}`;
      await writeFile(
        join(p.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30000/1001" data-duration="1" data-no-timeline>
          <video id="red" src="red.mp4" muted data-track-index="0" data-start="0" data-duration="1" style="position:absolute;inset:0;width:100%;height:100%"></video>
        </main>`,
      );
      const { jobId } = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: p.id, fps: 25 },
        }),
      );
      let job;
      do {
        await Bun.sleep(200);
        job = result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { jobId },
          }),
        );
      } while (job.status === "rendering" || job.checks?.status === "checking");
      expect(job.checks).toMatchObject({
        status: "complete",
        frames: 25,
        expectedFrames: 25,
      });
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "WAV exports keep all three stems on the marked sample grid, before Main",
  async () => {
    const f = await fixture();
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({ name: "Sound", duration: 3 });
      const directory = join(f.directory, "delivery");
      await mkdir(directory);
      await writeFile(join(directory, "Sound effects.wav"), "keep");
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:sample_rate=48000:duration=3 ${join(project.path, "voice.wav")}`;
      const html = `<main data-composition-id="main" data-fps="30000/1001" data-duration="3">
        <audio id="vo" src="voice.wav" data-track-index="0" data-start="0" data-duration="3"></audio>
      </main>`;
      await writeFile(join(project.path, "index.html"), html);
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
      const view = result(
        z.object({ revision: z.string() }),
        await call("timeline_read", {}),
      );
      result(
        z.unknown(),
        await call("timeline_edit", {
          expectedRevision: view.revision,
          commands: [
            { type: "setTrack", index: 0, role: "dialogue" },
            { type: "setMaster", volume: 0.5 },
            { type: "setRange", in: 1, out: 32 },
          ],
        }),
      );
      const options = { directory, format: "wav", stems: true };
      expect(
        (await call("export_start", { ...options, filename: "Sound.wav" }))
          .isError,
      ).toBe(true);
      const started = result(
        Started.extend({ files: z.array(z.string()) }),
        await call("export_start", options),
      );
      const stem = join(directory, "Sound 2");
      expect(started.files).toEqual([
        `${stem}.wav`,
        `${stem} dialogue.wav`,
        `${stem} music.wav`,
        `${stem} effects.wav`,
      ]);
      const status = async () =>
        result(
          ExportJobSchema,
          await call("export_status", { jobId: started.jobId }),
        );
      let job = await status();
      while (job.status === "rendering") {
        await Bun.sleep(100);
        job = await status();
      }
      expect(job.status, job.error ?? "").toBe("complete");
      expect(job.files).toEqual(started.files);
      expect(job.range).toEqual({ start: 1, end: 32 });
      for (const file of started.files) {
        const info =
          await Bun.$`ffprobe -v error -show_entries stream=codec_name,sample_rate,channels,duration_ts -of json ${file}`.json();
        expect(info.streams).toEqual([
          {
            codec_name: "pcm_s24le",
            sample_rate: "48000",
            channels: 2,
            duration_ts: 49649,
          },
        ]);
      }
      const samples = async (path: string) =>
        new Float32Array(
          (
            await Bun.$`ffmpeg -v error -i ${path} -f f32le -`.quiet()
          ).arrayBuffer(),
        );
      const mix = await samples(started.files[0]!);
      const voice = await samples(started.files[1]!);
      expect(voice.some((sample) => sample > 0.05)).toBe(true);
      expect(
        mix.every((sample, i) => Math.abs(sample - voice[i]! * 0.5) < 0.000001),
      ).toBe(true);
      for (const file of started.files.slice(2))
        expect((await samples(file)).every((sample) => sample === 0)).toBe(
          true,
        );
      expect(await readFile(join(directory, "Sound effects.wav"), "utf8")).toBe(
        "keep",
      );
    } finally {
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a saved export can still be measured after its job has expired",
  async () => {
    const f = await fixture();
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({ name: "Sound", duration: 2 });
      const voice = join(project.path, "voice.wav");
      await Bun.$`ffmpeg -v error -f lavfi -i sine=duration=2 ${voice}`;
      await writeFile(
        join(project.path, "index.html"),
        '<main data-composition-id="main" data-fps="30" data-duration="2"><audio id="vo" src="voice.wav" data-track-index="0" data-start="0" data-duration="2"></audio></main>',
      );
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
      const { jobId } = result(
        Started,
        await call("export_start", { format: "wav" }),
      );
      const status = async () =>
        result(ExportJobSchema, await call("export_status", { jobId }));
      let job = await status();
      while (job.status === "rendering") {
        await Bun.sleep(50);
        job = await status();
      }
      expect(job.status, job.error ?? "").toBe("complete");
      const Levels = z.object({ lufs: z.number(), truePeak: z.number() });
      const fresh = result(Levels, await call("audio_loudness", { jobId }));

      setSystemTime(Date.now() + 6 * 60_000);
      for (const tool of ["export_status", "audio_loudness"]) {
        const expired = await call(tool, { jobId });
        expect(expired.isError).toBe(true);
        expect(JSON.stringify(expired.content)).toContain("export_list");
      }
      const [saved] = result(
        RendersSchema,
        await call("export_list", {}),
      ).renders;
      expect(
        result(Levels, await call("audio_loudness", { path: saved!.path })),
      ).toEqual(fresh);

      for (const refused of [
        { path: voice },
        { path: saved!.path, clipIds: ["vo"] },
      ])
        expect((await call("audio_loudness", refused)).isError).toBe(true);
    } finally {
      setSystemTime();
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a full disk during a WAV export and a missing folder tell an agent what to do, without FFmpeg's log",
  async () => {
    const f = await fixture();
    const ffmpeg = process.env.HYPERFRAMES_FFMPEG_PATH;
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({ name: "Sound", duration: 1 });
      await Bun.$`ffmpeg -v error -f lavfi -i sine=duration=1 ${join(project.path, "voice.wav")}`;
      await writeFile(
        join(project.path, "index.html"),
        '<main data-composition-id="main" data-fps="30" data-duration="1"><audio id="vo" src="voice.wav" data-track-index="0" data-start="0" data-duration="1"></audio></main>',
      );
      const full = join(f.directory, "full-disk-ffmpeg");
      await writeFile(
        full,
        "#!/bin/sh\necho 'Press [q] to stop, [?] for help' >&2\necho 'Error writing trailer: No space left on device' >&2\nexit 228\n",
        { mode: 0o755 },
      );
      process.env.HYPERFRAMES_FFMPEG_PATH = full;
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({ name, arguments: args });
      const { jobId } = result(
        Started,
        await call("export_start", { projectId: project.id, format: "wav" }),
      );
      const status = async () =>
        result(ExportJobSchema, await call("export_status", { jobId }));
      let job = await status();
      while (job.status === "rendering") {
        await Bun.sleep(50);
        job = await status();
      }
      expect(job.error).toBe(
        "Mixing audio failed. Free space on the export and Cutroom data drives, then try again.",
      );

      const directory = join(f.directory, "missing");
      for (const format of ["wav", "mp4"]) {
        const refused = await call("export_start", {
          projectId: project.id,
          format,
          directory,
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          `This folder does not exist: ${directory}`,
        );
      }
    } finally {
      if (ffmpeg === undefined) delete process.env.HYPERFRAMES_FFMPEG_PATH;
      else process.env.HYPERFRAMES_FFMPEG_PATH = ffmpeg;
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a marked WAV mixes only around its range, and its mix and stems match the full export there",
  async () => {
    const f = await fixture();
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({ name: "Take", duration: 40 });
      const take =
        "aevalsrc=0.5*sin(2*PI*(200+20*t)*t)|0.3*sin(2*PI*523*t):s=48000:d=20";
      await Bun.$`ffmpeg -v error -f lavfi -i ${take} -c:a pcm_s24le ${join(project.path, "take.wav")}`;
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-fps="30000/1001" data-duration="40">
        <audio id="a" src="take.wav" data-track-index="0" data-start="0" data-duration="6"></audio>
        <audio id="b" src="take.wav" data-track-index="0" data-start="9.5" data-duration="6" data-media-start="2.25"></audio>
        <audio id="c" src="take.wav" data-track-index="0" data-start="22" data-duration="14" data-media-start="1.1"></audio>
        <audio id="d" src="take.wav" data-track-index="1" data-start="30.2" data-duration="8" data-media-start="7.3"></audio>
      </main>`,
      );
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
      const { revision } = result(
        z.object({ revision: z.string() }),
        await call("timeline_read", {}),
      );
      result(
        z.unknown(),
        await call("timeline_edit", {
          expectedRevision: revision,
          commands: [
            { type: "setTrack", index: 0, role: "dialogue" },
            { type: "setTrack", index: 1, role: "dialogue" },
            {
              type: "setMaster",
              volume: 0.8,
              fx: [
                { type: "compressor", params: { threshold: -20, ratio: 6 } },
              ],
            },
          ],
        }),
      );
      const units = join(
        project.path,
        ".cutroom",
        "cache",
        "loudness",
        "units",
      );
      const unitSizes = async () =>
        Promise.all(
          (await readdir(units)).map(
            async (name) => (await Bun.file(join(units, name)).stat()).size,
          ),
        );
      const exportWav = async (
        name: string,
        range: "timeline" | { start: number; end: number },
      ) => {
        const directory = join(f.directory, name);
        await mkdir(directory);
        const { jobId } = result(
          Started,
          await call("export_start", {
            directory,
            format: "wav",
            stems: true,
            range,
          }),
        );
        let job;
        do {
          await Bun.sleep(100);
          job = result(ExportJobSchema, await call("export_status", { jobId }));
        } while (job.status === "rendering");
        expect(job.status, job.error ?? "").toBe("complete");
        // The mix after Main, then the dialogue stem before it.
        return Promise.all(
          job
            .files!.slice(0, 2)
            .map(
              async (file) =>
                new Uint8Array(
                  await Bun.$`ffmpeg -v error -i ${file} -f s24le -`
                    .quiet()
                    .arrayBuffer(),
                ),
            ),
        );
      };

      // Late in the take, across the overlap of c and d.
      const range = { start: 853, end: 943 };
      const marked = await exportWav("marked", range);
      const [window] = await unitSizes();
      expect(await exportWav("again", range)).toEqual(marked);
      expect(await unitSizes()).toEqual([window!]);

      const full = await exportWav("full", "timeline");
      const sizes = await unitSizes();
      expect(sizes).toHaveLength(2);
      expect(window!).toBeLessThan(Math.max(...sizes) / 2);
      const fps = { num: 30000, den: 1001 };
      const byte = (frame: number) => audioFrameSample(frame, fps) * 6;
      for (const [n, pcm] of marked.entries()) {
        expect(pcm.some((value) => value !== 0)).toBe(true);
        expect(pcm).toEqual(full[n]!.slice(byte(range.start), byte(range.end)));
      }
    } finally {
      await f.close();
    }
  },
  120_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a bus mixing music and effects refuses stems by name but still exports the mix",
  async () => {
    const f = await fixture();
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({
        name: "Music and effects",
        duration: 2,
      });
      await Bun.$`ffmpeg -v error -f lavfi -i sine=duration=2 ${join(project.path, "sound.wav")}`;
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-duration="2">
        <audio id="bed" src="sound.wav" data-track-index="0" data-start="0" data-duration="2"></audio>
        <audio id="hit" src="sound.wav" data-track-index="1" data-start="0" data-duration="1"></audio>
      </main>`,
      );
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
      const { revision } = result(
        z.object({ revision: z.string() }),
        await call("timeline_read", {}),
      );
      result(
        z.unknown(),
        await call("timeline_edit", {
          expectedRevision: revision,
          commands: [
            { type: "setTrack", index: 0, role: "music" },
            { type: "setTrack", index: 1, role: "effects" },
            {
              type: "routeAudioGroup",
              clipIds: ["bed", "hit"],
              group: { label: "Shared" },
            },
          ],
        }),
      );
      const rejected = await call("export_start", {
        format: "wav",
        stems: true,
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toContainEqual({
        type: "text",
        text: expect.stringMatching(/Shared.*separate buses/i),
      });
      const { jobId } = result(
        Started,
        await call("export_start", { format: "wav" }),
      );
      let job;
      do {
        await Bun.sleep(100);
        job = result(ExportJobSchema, await call("export_status", { jobId }));
      } while (job.status === "rendering");
      expect(job.status, job.error ?? "").toBe("complete");
      expect(job.files).toEqual([job.outputPath]);
    } finally {
      await f.close();
    }
  },
  60_000,
);

test("MCP refuses unavailable chapter and caption files before starting a render", async () => {
  const f = await fixture();
  try {
    const project = await f.store.create({ name: "Short cut", duration: 2 });
    await addStarterClips(project);
    for (const [options, reason] of [
      [{ chapters: true }, "3 named markers"],
      [{ captions: "srt" }, "Add a captions track"],
    ] as const) {
      const response = await f.client.callTool({
        name: "export_start",
        arguments: { projectId: project.id, ...options },
      });
      expect(response.isError).toBe(true);
      expect(response.content).toContainEqual({
        type: "text",
        text: expect.stringContaining(reason),
      });
    }
  } finally {
    await f.close();
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "the video and SRT use the captions present at export_start even if the file changes",
  async () => {
    const f = await fixture();
    try {
      const project = await f.store.create({
        name: "First cut",
        duration: 1,
        width: 320,
        height: 240,
      });
      const html = `<!doctype html><html><head><style>html,body{margin:0;background:black}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1">
        <div id="lead" class="clip" data-start="0" data-duration="0.25" data-track-index="0"></div>
        <div id="sub" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-track-kind="captions" data-start="lead" data-duration="0.75" data-track-index="0"></div>
      </main></body></html>`;
      const file = join(project.path, "captions.html");
      const captions = (text: string) =>
        renderCaptions(
          {
            style: "plain",
            font: null,
            transcriptId: "talk",
            edits: {},
            wordTransforms: {},
            groups: [
              { start: 0, end: 1, words: [{ id: "word", start: 0, text }] },
            ],
          },
          { id: "captions", width: 320, height: 240 },
          1,
          html,
        );
      await writeFile(join(project.path, "index.html"), html);
      await writeFile(file, captions("Original"));
      const started = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: project.id, captions: "srt", fps: 24 },
        }),
      );
      await writeFile(file, captions(" "));
      const status = async () =>
        result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { jobId: started.jobId },
          }),
        );
      let job = await status();
      while (job.status === "rendering") {
        await Bun.sleep(100);
        job = await status();
      }
      expect(job.status, job.error ?? "").toBe("complete");
      expect(await readFile(job.files![1]!, "utf8")).toBe(
        "1\n00:00:00,250 --> 00:00:01,000\nOriginal\n",
      );
      const image =
        await Bun.$`ffmpeg -v error -ss 0.5 -i ${job.outputPath} -frames:v 1 -pix_fmt gray -f rawvideo -`.quiet();
      expect(image.stdout.some((value) => value > 180)).toBe(true);
    } finally {
      await f.close();
    }
  },
  90_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a caption line split in two is one cue in the SRT beside the video",
  async () => {
    const f = await fixture();
    try {
      const project = await f.store.create({
        name: "Split line",
        duration: 1,
        width: 320,
        height: 240,
      });
      const piece = (id: string, start: number, duration: number) =>
        `<div id="${id}" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-track-kind="captions" data-start="${start}" data-duration="${duration}" data-playback-start="${start}" data-track-index="0"></div>`;
      const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1">${piece("first", 0, 0.5)}${piece("second", 0.5, 0.5)}</main></body></html>`;
      await writeFile(join(project.path, "index.html"), html);
      await writeFile(
        join(project.path, "captions.html"),
        renderCaptions(
          {
            style: "plain",
            font: null,
            transcriptId: "talk",
            edits: {},
            wordTransforms: {},
            groups: [
              {
                start: 0,
                end: 0.8,
                words: [
                  { id: "one", start: 0, text: "Cut" },
                  { id: "two", start: 0.6, text: "here" },
                ],
              },
              {
                start: 0.8,
                end: 1,
                words: [{ id: "three", start: 0.8, text: "Next" }],
              },
            ],
          },
          { id: "captions", width: 320, height: 240 },
          1,
          html,
        ),
      );
      const { jobId } = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: project.id, captions: "srt" },
        }),
      );
      const status = async () =>
        result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { jobId },
          }),
        );
      let job = await status();
      while (job.status === "rendering") {
        await Bun.sleep(100);
        job = await status();
      }
      expect(job.status, job.error ?? "").toBe("complete");
      expect(await readFile(job.files![1]!, "utf8")).toBe(
        "1\n00:00:00,000 --> 00:00:00,800\nCut here\n\n2\n00:00:00,800 --> 00:00:01,000\nNext\n",
      );
    } finally {
      await f.close();
    }
  },
  90_000,
);

test("MCP refuses Resolve ranges before starting a package", async () => {
  const f = await fixture();
  try {
    const project = await f.store.create({
      name: "Resolve range",
      duration: 1,
      width: 320,
      height: 240,
    });
    const directory = join(project.path, "exports");
    await mkdir(directory);
    const start = (
      range?: "marks" | "timeline" | { start: number; end: number },
    ) =>
      f.client.callTool({
        name: "export_start",
        arguments: {
          projectId: project.id,
          format: "resolve",
          directory,
          range,
        },
      });
    const accept = async (response: Awaited<ReturnType<typeof start>>) => {
      const { jobId } = result(z.object({ jobId: z.string() }), response);
      result(
        z.object({ status: z.literal("cancelled") }),
        await f.client.callTool({
          name: "export_cancel",
          arguments: { jobId },
        }),
      );
    };
    const refuse = async (response: Awaited<ReturnType<typeof start>>) => {
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toBeUndefined();
      expect(response.content).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(
            /^Cutroom returned 400: .*Pass range: .*timeline/,
          ),
        }),
      ]);
    };

    await accept(await start());
    await refuse(await start("marks"));
    await refuse(await start({ start: 7, end: 17 }));
    await refuse(await start({ start: 0, end: 30 }));

    const setOut = async (out: number | null) => {
      const document = await f.store.document(project);
      document.timelines["index.html"] = {
        ...emptyTimelineSettings(),
        range: { in: 7 / 30, out },
      };
      await f.store.writeDocument(project, document);
    };
    await setOut(null);
    await accept(await start());
    await setOut(17 / 30);
    await refuse(await start());
    expect(await readdir(directory)).toEqual([]);
    await accept(await start("timeline"));
  } finally {
    await f.close();
  }
});

// Start the real job, inspect the admitted request, then cancel before expensive capture.
test("MCP exports share dialog defaults, frame ranges, naming and cancel cleanup", async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({
      name: "MCP cut",
      duration: 2,
      width: 320,
      height: 240,
    });
    await addStarterClips(p);
    const directory = join(p.path, "renders");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "MCP cut.mp4"), "existing export");
    const cases = [
      {
        marks: { in: 10, out: 31 },
        range: undefined,
        expected: { start: 10, end: 31 },
      },
      { marks: { in: 10, out: null }, range: undefined, expected: null },
      { marks: { in: null, out: 31 }, range: undefined, expected: null },
      { marks: { in: 10, out: 31 }, range: "timeline", expected: null },
      {
        marks: { in: 10, out: 31 },
        range: "marks",
        expected: { start: 10, end: 31 },
      },
      {
        marks: { in: null, out: null },
        range: { start: 3, end: 8 },
        expected: { start: 3, end: 8 },
      },
    ];
    for (const c of cases) {
      const document = await f.store.document(p);
      await f.store.writeDocument(
        p,
        Object.assign(document, {
          timelines: {
            "index.html": {
              tracks: [],
              markers: [],
              range: {
                in: c.marks.in === null ? null : c.marks.in / 30,
                out: c.marks.out === null ? null : c.marks.out / 30,
              },
            },
          },
        }),
      );
      const started = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: p.id, range: c.range },
        }),
      );
      expect(started.outputPath).toBe(join(directory, "MCP cut 2.mp4"));
      const status = result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: started.jobId },
        }),
      );
      expect(status.range).toEqual(c.expected);
      expect(status.quality).toBe("standard");
      expect(status.fps).toEqual({ num: 30, den: 1 });
      expect(status.estimate).toBeNull();
      const active: unknown = await (
        await f.app.request("/api/export-jobs")
      ).json();
      expect(
        z
          .object({ jobs: z.array(ExportJobSchema) })
          .parse(active)
          .jobs.map((j) => j.jobId),
      ).toContain(started.jobId);
      const cancelled = result(
        z.object({ status: z.literal("cancelled") }),
        await f.client.callTool({
          name: "export_cancel",
          arguments: { jobId: started.jobId },
        }),
      );
      expect(cancelled.status).toBe("cancelled");
      const final = result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: started.jobId },
        }),
      );
      expect(final.status).toBe("cancelled");
      expect(final.finishedAt).toBeNumber();
      expect(
        result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { projectId: p.id },
          }),
        ),
      ).toEqual(final);
      expect(await readdir(directory)).toEqual(["MCP cut.mp4"]);
    }
  } finally {
    await f.close();
  }
});

// An agent chooses the same format, size and rate the dialog offers; marks follow the export's rate.
test("MCP exports choose a format, a supersampled size and a frame rate", async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({
      name: "Overlay",
      duration: 2,
      width: 640,
      height: 360,
    });
    await addStarterClips(p);
    const document = await f.store.document(p);
    await f.store.writeDocument(
      p,
      Object.assign(document, {
        timelines: {
          "index.html": {
            tracks: [],
            markers: [],
            range: { in: 10 / 30, out: 31 / 30 },
          },
        },
      }),
    );
    const directory = join(p.path, "renders");
    for (const c of [
      {
        input: { format: "mov", size: "4k", fps: 24 },
        filename: "Overlay.mov",
        size: { width: 3840, height: 2160 },
        fps: { num: 24, den: 1 },
        // 10 to 31 at 30 fps covers 0.333 s to 1.033 s: frames 8 to 24 at 24 fps.
        range: { start: 8, end: 25 },
      },
      {
        input: { format: "gif", fps: 60 },
        filename: "Overlay.gif",
        size: { width: 640, height: 360 },
        fps: { num: 30, den: 1 },
        range: { start: 10, end: 31 },
      },
      {
        input: { format: "webm", size: "1080p" },
        filename: "Overlay.webm",
        size: { width: 1920, height: 1080 },
        fps: { num: 30, den: 1 },
        range: { start: 10, end: 31 },
      },
    ] as const) {
      const started = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: p.id, ...c.input },
        }),
      );
      expect(started.outputPath).toBe(join(directory, c.filename));
      const status = result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: started.jobId },
        }),
      );
      expect(status.format).toBe(c.input.format);
      expect(status.size).toEqual(c.size);
      expect(status.fps).toEqual(c.fps);
      expect(status.range).toEqual(c.range);
      await f.client.callTool({
        name: "export_cancel",
        arguments: { jobId: started.jobId },
      });
    }
    for (const [input, message] of [
      [
        { format: "mov", filename: "Overlay.mp4" },
        "Name a MOV export with .mov",
      ],
      [{ format: "mkv" }, "format"],
      [{ fps: 48 }, "fps"],
      // 0.467 s to 0.5 s holds no frame at 24 fps.
      [{ range: { start: 14, end: 15 }, fps: 24 }, "shorter than one frame"],
    ] as const) {
      const refused = await f.client.callTool({
        name: "export_start",
        arguments: { projectId: p.id, ...input },
      });
      expect(refused.isError, JSON.stringify(input)).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(message);
    }
    // 4K is not a whole multiple of 1280 x 960, nor its shape.
    const square = await f.store.create({
      name: "Four three",
      duration: 1,
      width: 1280,
      height: 960,
    });
    await addStarterClips(square);
    const refused = await f.client.callTool({
      name: "export_start",
      arguments: { projectId: square.id, size: "4k" },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "4K needs a 16:9, 9:16 or square composition",
    );
    expect(
      await (await f.app.request("/api/export-jobs")).json(),
    ).toMatchObject({ jobs: [] });
  } finally {
    await f.close();
  }
});

test("exports accept chosen presets and folders, refuse invalid destinations/ranges and expose errors", async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({
      name: "Chosen",
      duration: 1,
      width: 320,
      height: 240,
    });
    await addStarterClips(p);
    const directory = join(f.directory, "chosen");
    await mkdir(directory);
    for (const quality of ["draft", "high"] as const) {
      const started = result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: {
            projectId: p.id,
            directory,
            filename: "chosen.mp4",
            quality,
          },
        }),
      );
      const status = result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: started.jobId },
        }),
      );
      expect(status.outputPath).toBe(join(directory, "chosen.mp4"));
      expect(status.quality).toBe(quality);
      await f.client.callTool({
        name: "export_cancel",
        arguments: { jobId: started.jobId },
      });
    }
    const destination = join(directory, "taken.mp4");
    await writeFile(destination, "previous export");
    // An agent learns the name is taken before any job starts.
    const refused = await f.client.callTool({
      name: "export_start",
      arguments: { projectId: p.id, directory, filename: "taken.mp4" },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      `${destination} already exists`,
    );
    expect(JSON.stringify(refused.content)).toContain("taken 2.mp4");
    expect(
      await (await f.app.request("/api/export-jobs")).json(),
    ).toMatchObject({ jobs: [] });
    expect(await readFile(destination, "utf8")).toBe("previous export");
    for (const input of [
      { directory: "relative" },
      { filename: "../oops.mp4" },
      { quality: "unknown" },
      { range: "marks" },
      { range: { start: 20, end: 10 } },
      { range: { start: 0, end: 1000 } },
    ])
      expect(
        (
          await f.client.callTool({
            name: "export_start",
            arguments: { projectId: p.id, ...input },
          })
        ).isError,
      ).toBe(true);
    await mkdir(join(p.path, ".cutroom"), { recursive: true });
    const linked = await f.store.create({ name: "Linked" });
    await addStarterClips(linked);
    await mkdir(join(linked.path, ".cutroom"), { recursive: true });
    await symlink(directory, join(linked.path, "renders"));
    expect(
      (
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId: linked.id },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: "missing" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await f.client.callTool({
          name: "export_cancel",
          arguments: { jobId: "missing" },
        })
      ).isError,
    ).toBe(true);
  } finally {
    await f.close();
  }
});

test("native cancellation authorizes the job's project and owner-started jobs are visible over MCP", async () => {
  const f = await fixture();
  const own = await f.store.create({ name: "Own" });
  await addStarterClips(own);
  const other = await f.store.create({ name: "Other" });
  await addStarterClips(other);
  const turn = await f.review.beginTurn(own, {
    kind: "message",
    id: "turn",
    token: "native",
  });
  try {
    const response = await f.app.request(`/api/projects/${other.id}/render`, {
      method: "POST",
      body: JSON.stringify({ format: "mp4" }),
    });
    const { jobId } = z
      .object({ jobId: z.string() })
      .parse(await response.json());
    const status = result(
      ExportJobSchema,
      await f.client.callTool({ name: "export_status", arguments: { jobId } }),
    );
    expect(status.projectId).toBe(other.id);
    const refused = await f.app.request(`/api/render/${jobId}/cancel`, {
      method: "POST",
      headers: { [AGENT_HEADER]: "native" },
    });
    expect(refused.status).toBe(409);
    expect(
      result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId },
        }),
      ).status,
    ).toBe("rendering");
    const cancelled = await f.client.callTool({
      name: "export_cancel",
      arguments: { jobId },
    });
    expect(result(z.object({ status: z.string() }), cancelled).status).toBe(
      "cancelled",
    );
    const ownStart = await f.app.request(`/api/projects/${own.id}/export`, {
      method: "POST",
      headers: { [AGENT_HEADER]: "native" },
      body: "{}",
    });
    const ownJob = z.object({ jobId: z.string() }).parse(await ownStart.json());
    expect(
      (
        await f.app.request(`/api/render/${ownJob.jobId}/cancel`, {
          method: "POST",
          headers: { [AGENT_HEADER]: "native" },
        })
      ).status,
    ).toBe(200);
  } finally {
    await turn.end();
    await f.close();
  }
});

test("simultaneous exports reserve distinct names until cancelled and never overwrite a late arrival", async () => {
  const f = await fixture();
  try {
    const directory = join(f.directory, "shared");
    await mkdir(directory);
    const create = async () => {
      const project = await f.store.create({
        name: "Talk",
        duration: 600,
        width: 320,
        height: 240,
      });
      await addStarterClips(project);
      return project.id;
    };
    const [a, b, c] = await Promise.all([create(), create(), create()]);
    const start = (projectId: string, filename?: string) =>
      f.client.callTool({
        name: "export_start",
        arguments: { projectId, directory, filename },
      });
    const cancel = async (jobId: string) =>
      result(
        z.object({ status: z.literal("cancelled") }),
        await f.client.callTool({
          name: "export_cancel",
          arguments: { jobId },
        }),
      );
    const jobs = (await Promise.all([start(a), start(b)])).map((job) =>
      result(Started, job),
    );
    expect(jobs.map((job) => job.outputPath).sort()).toEqual([
      join(directory, "Talk 2.mp4"),
      join(directory, "Talk.mp4"),
    ]);
    const conflict = await start(c, "Talk.mp4");
    expect(conflict.isError).toBe(true);
    expect(JSON.stringify(conflict.content)).toContain("Talk 3.mp4");
    const first = jobs.find(
      (job) => job.outputPath === join(directory, "Talk.mp4"),
    )!;
    const queued = jobs.find((job) => job !== first)!;
    await cancel(queued.jobId);
    const replacement = result(Started, await start(c, "Talk 2.mp4"));
    expect(replacement.outputPath).toBe(queued.outputPath);
    await writeFile(replacement.outputPath, "other app");
    await cancel(first.jobId);
    const deadline = Date.now() + 3000;
    for (;;) {
      const receipt = result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId: replacement.jobId },
        }),
      );
      if (receipt.status !== "rendering") {
        expect(receipt.status).toBe("failed");
        expect(receipt.error).toContain("already there");
        expect(receipt.sizeBytes).toBeNull();
        break;
      }
      if (Date.now() > deadline)
        throw new Error("A taken output did not fail.");
      await Bun.sleep(10);
    }
    expect(await readFile(replacement.outputPath, "utf8")).toBe("other app");
  } finally {
    await f.close();
  }
});

test("agents queue other projects and cancel only the requested export", async () => {
  const f = await fixture();
  try {
    const create = async (name: string) => {
      const project = await f.store.create({
        name,
        duration: 600,
        width: 320,
        height: 240,
      });
      await addStarterClips(project);
      return project;
    };
    const [alpha, beta, gamma, delta] = await Promise.all([
      create("Alpha"),
      create("Beta"),
      create("Gamma"),
      create("Delta"),
    ]);
    const start = async (projectId: string) =>
      result(
        Started,
        await f.client.callTool({
          name: "export_start",
          arguments: { projectId, filename: "Demo.mp4" },
        }),
      );
    const status = async (jobId: string) =>
      result(
        ExportJobSchema,
        await f.client.callTool({
          name: "export_status",
          arguments: { jobId },
        }),
      );
    const cancel = async (jobId: string) =>
      result(
        z.object({ status: z.literal("cancelled") }),
        await f.client.callTool({
          name: "export_cancel",
          arguments: { jobId },
        }),
      );
    const first = await start(alpha.id);
    const second = await start(beta.id);
    expect(await status(second.jobId)).toMatchObject({
      projectId: beta.id,
      stage: "Queued",
      progress: 0,
    });
    expect(f.editor.runningExport(beta.id)).toBeDefined();
    const conflict = await f.app.request(`/api/projects/${beta.id}/render`, {
      method: "POST",
      body: JSON.stringify({ format: "mp4" }),
    });
    expect(conflict.status).toBe(409);
    const reason = await conflict.text();
    expect(reason).toContain(second.jobId);
    expect(reason).not.toContain(first.jobId);
    await cancel(second.jobId);
    expect(f.editor.runningExport(beta.id)).toBeUndefined();
    expect((await status(first.jobId)).status).toBe("rendering");
    const file = join(gamma.path, "index.html");
    const style = join(gamma.path, "look.css");
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(
        "</head>",
        '<link rel="stylesheet" href="look.css"></head>',
      ),
    );
    for (let i = 0; i < 12; i++)
      await writeFile(
        join(gamma.path, `animation-${i}.css`),
        "main { color: blue }",
      );
    await writeFile(style, "body { color: red }");
    const changed = await start(gamma.id);
    await writeFile(style, "body { color: tan }");
    // Prior renders can be inputs to a later edit, even though the project scan skips them.
    const cover = join(delta.path, "renders", "cover.svg");
    const art = (color: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="${color}"/></svg>`;
    await mkdir(join(delta.path, "renders"), { recursive: true });
    await writeFile(cover, art("red"));
    const page = join(delta.path, "index.html");
    await writeFile(
      page,
      (await readFile(page, "utf8")).replace(
        "</main>",
        '<img src="renders/cover.svg" id="cover" data-track-index="3" data-start="0" data-duration="2"></main>',
      ),
    );
    const changedMedia = await start(delta.id);
    await writeFile(cover, art("tan"));
    const next = await start(beta.id);
    // Files this timeline does not use can change while it waits.
    await mkdir(join(beta.path, "production"), { recursive: true });
    await writeFile(join(beta.path, "production", "notes.md"), "Recut it");
    await writeFile(join(beta.path, "production", "backup.html"), "<main>");
    await writeFile(join(beta.path, "b-roll.mp4"), "not used yet");
    await cancel(first.jobId);
    for (
      let i = 0;
      i < 150 && (await status(next.jobId)).stage === "Queued";
      i++
    )
      await Bun.sleep(10);
    for (const job of [changed, changedMedia]) {
      const stale = await status(job.jobId);
      expect(stale.status).toBe("failed");
      expect(stale.error).toContain("changed while its export was queued");
      expect(await Bun.file(job.outputPath).exists()).toBe(false);
    }
    expect((await status(next.jobId)).stage).not.toBe("Queued");
    expect((await status(next.jobId)).status).toBe("rendering");
    await cancel(next.jobId);
  } finally {
    await f.close();
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "export_start renders one sub-composition at its own length, marks and name",
  async () => {
    const f = await fixture();
    try {
      const p = await f.store.create({
        name: "Scenes",
        duration: 2,
        width: 640,
        height: 360,
      });
      await addStarterClips(p);
      await mkdir(join(p.path, "compositions"));
      await writeFile(
        join(p.path, "compositions", "red.html"),
        `<template>
  <div id="red-root" data-composition-id="red" data-width="3.2e2" data-height="240" data-duration="1" style="position:absolute;inset:0;background:#ff0000">
    <div id="red-card" class="clip" data-start="0" data-duration="1" data-track-index="0"></div>
  </div>
</template>
`,
      );
      const index = join(p.path, "index.html");
      await writeFile(
        index,
        (await readFile(index, "utf8")).replace(
          /(<main[^>]*>)[\s\S]*<\/main>/,
          `$1<div id="red" class="clip" data-composition-id="red" data-composition-src="compositions/red.html" data-start="1" data-duration="1" data-track-index="0" data-width="320" data-height="240"></div></main>`,
        ),
      );
      const document = await f.store.document(p);
      await f.store.writeDocument(
        p,
        Object.assign(document, {
          timelines: {
            "compositions/red.html": {
              tracks: [],
              markers: [],
              range: { in: 3 / 30, out: 12 / 30 },
            },
          },
        }),
      );
      const start = (args: Record<string, unknown>) =>
        f.client.callTool({
          name: "export_start",
          arguments: {
            projectId: p.id,
            composition: "compositions/red.html",
            ...args,
          },
        });
      const status = async (jobId: string) =>
        result(
          ExportJobSchema,
          await f.client.callTool({
            name: "export_status",
            arguments: { jobId },
          }),
        );

      // The scene's own marks set the range, not the root's.
      const marked = result(Started, await start({}));
      expect((await status(marked.jobId)).range).toEqual({
        start: 3,
        end: 12,
      });
      await f.client.callTool({
        name: "export_cancel",
        arguments: { jobId: marked.jobId },
      });

      const whole = result(Started, await start({ range: "timeline" }));
      expect(whole.outputPath).toBe(join(p.path, "renders", "Scenes red.mp4"));
      let job = await status(whole.jobId);
      expect(job.name).toBe("Scenes red");
      for (const deadline = Date.now() + 120_000; job.status === "rendering";) {
        if (Date.now() > deadline) throw new Error("The export timed out.");
        await Bun.sleep(250);
        job = await status(whole.jobId);
      }
      expect(job.status, job.error ?? "").toBe("complete");
      const probe = Bun.spawnSync([
        "ffprobe",
        "-v",
        "error",
        "-count_frames",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,nb_read_frames",
        "-of",
        "json",
        whole.outputPath,
      ]);
      expect(JSON.parse(probe.stdout.toString()).streams).toEqual([
        { width: 320, height: 240, nb_read_frames: "30" },
      ]);
      const pixel = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        whole.outputPath,
        "-vf",
        "crop=2:2:160:120",
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
      ]).stdout;
      // The scene's red fills its first frame, where the root shows nothing yet.
      expect(pixel[0]).toBeGreaterThan(200);
      expect(pixel[1]).toBeLessThan(60);
      expect(pixel[2]).toBeLessThan(60);
    } finally {
      await f.close();
    }
  },
  180_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a nested timeline's sound follows its clip and track in the preview and the export",
  async () => {
    const f = await fixture();
    try {
      f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
      const project = await f.store.create({
        name: "Nested",
        width: 320,
        height: 240,
        duration: 2,
      });
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:duration=2 ${join(project.path, "tone.wav")}`.quiet();
      const timeline = (id: string, body: string) =>
        `<!doctype html><html><head></head><body><main data-composition-id="${id}" data-root="true" data-width="320" data-height="240" data-duration="2">${body}</main></body></html>`;
      await writeFile(
        join(project.path, "Intro.html"),
        timeline(
          "intro",
          `<audio id="tone" src="tone.wav" data-start="0" data-duration="2" data-track-index="0"></audio>`,
        ),
      );
      const index = join(project.path, "index.html");
      await writeFile(
        index,
        timeline(
          "main",
          `<div id="nested" class="clip" data-composition-id="intro" data-composition-src="Intro.html" data-start="0" data-duration="2" data-track-index="1" data-width="320" data-height="240"></div>`,
        ),
      );
      const call = (name: string, args: Record<string, unknown>) =>
        f.client.callTool({
          name,
          arguments: { projectId: project.id, ...args },
        });
      const edit = async (...commands: Record<string, unknown>[]) => {
        const { revision } = result(
          z.object({ revision: z.string() }),
          await call("timeline_read", {}),
        );
        result(
          z.unknown(),
          await call("timeline_edit", { expectedRevision: revision, commands }),
        );
      };
      /** Peaks around a quarter, one, one and a half and one and three quarter seconds. */
      const peaks = async () => {
        const started = result(
          Started,
          await call("export_start", { format: "wav" }),
        );
        const status = async () =>
          result(
            ExportJobSchema,
            await call("export_status", { jobId: started.jobId }),
          );
        let job = await status();
        while (job.status === "rendering") {
          await Bun.sleep(100);
          job = await status();
        }
        expect(job.status, job.error ?? "").toBe("complete");
        const samples = new Float32Array(
          (
            await Bun.$`ffmpeg -v error -i ${started.outputPath} -ac 1 -f f32le -`.quiet()
          ).arrayBuffer(),
        );
        return [0.25, 1, 1.5, 1.75].map((at) =>
          Math.max(...samples.slice(at * 48000 - 240, at * 48000 + 240)),
        );
      };
      const previewTone = async () => {
        const page = await f.app.request(`/api/projects/${project.id}/preview`);
        return (await page.text()).match(/<audio[^>]*tone\.wav[^>]*>/)![0];
      };
      const [plain] = await peaks();
      expect(plain).toBeGreaterThan(0.05);

      await edit(
        { type: "setTrack", index: 1, volume: 0.5 },
        { type: "setClip", clipId: "nested", volume: 0.5, fadeOut: 30 },
      );
      await edit({ type: "split", at: 45, clipIds: ["nested"] });
      const shaped = await peaks();
      for (const [i, gain] of [0.25, 0.25, 0.125, 0.0625].entries())
        expect(shaped[i]! / plain!).toBeCloseTo(gain, 2);
      const tone = await previewTone();
      expect(tone).toContain('data-volume="0.25"');
      expect(tone).toContain("data-automation=");
      expect(tone).not.toContain("data-hidden");

      await edit({ type: "setTrack", index: 2, kind: "audio", solo: true });
      expect(await peaks()).toEqual([0, 0, 0, 0]);
      expect(await previewTone()).toContain("data-hidden");
      expect(await readFile(index, "utf8")).not.toContain("data-hidden");
    } finally {
      await f.close();
    }
  },
  60_000,
);
