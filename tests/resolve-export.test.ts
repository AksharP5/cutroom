import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  RendersSchema,
  ResolveExportJobSchema,
  ResolveExportSchema,
} from "../src/shared/export";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { exportResolve } from "../src/server/resolve/export";
import { parseComposition } from "../src/server/timeline/composition";
import { voiceoverWav } from "../src/shared/voiceover";
import { readCube } from "../src/server/grade/luts";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMcpServer } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

async function run(args: string[]) {
  const child = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  const [error, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
}

async function readSamples(path: string) {
  const child = Bun.spawn(
    ["ffmpeg", "-v", "error", "-i", path, "-f", "s32le", "-"],
    { stdout: "pipe" },
  );
  const raw = await new Response(child.stdout).arrayBuffer();
  expect(await child.exited).toBe(0);
  return new Int32Array(raw);
}

/** Two seconds of picture and AAC sound at 29.97, as cameras and screen recorders write it. */
const clip = (path: string, colour: string) =>
  run([
    "ffmpeg",
    ...["-v", "error", "-nostdin"],
    ...["-f", "lavfi", "-i", `color=c=${colour}:s=320x240:r=30000/1001:d=2`],
    ...["-f", "lavfi", "-i", "sine=f=440:d=2:r=48000"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
    ...["-c:a", "aac", "-shortest", path],
  ]);

test.each(["cancel", "publish"])(
  "Resolve keeps a file added to the package during export (%s)",
  async (action) => {
    const f = await projectFixture();
    try {
      const project = await f.store.create({ name: "Interview" });
      const folder = join(f.directory, "Interview Resolve");
      const filename = action === "cancel" ? "poster.jpg" : "Summary.txt";
      const other = join(folder, filename);
      const controller = new AbortController();
      const { timeline } = parseComposition(
        '<main data-composition-id="main" data-duration="2"></main>',
        emptyTimelineSettings(),
      );
      const task = exportResolve(
        {
          project,
          composition: "index.html",
          name: project.name,
          timeline,
          size: { width: 320, height: 240 },
          images: new Map(),
        },
        {
          directory: f.directory,
          copyMedia: false,
          signal: controller.signal,
          render: async () => {
            throw new Error("This timeline has no layers");
          },
          indexOutput: async () => {
            await writeFile(other, "A second editor", { flag: "wx" });
            if (action === "cancel") controller.abort();
          },
        },
      );
      await expect(task).rejects.toThrow(
        action === "cancel" ? /aborted/i : /appeared/i,
      );
      expect(await readdir(folder)).toEqual([filename]);
      expect(await readFile(other, "utf8")).toBe("A second editor");
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg")).each(["pcm_s24le", "flac"])(
  "Resolve gets full-level stereo from a mono %s microphone and keeps native stereo media",
  async (codec) => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({
        name: "Dialogue",
        width: 320,
        height: 240,
        duration: 2,
      });
      const mono = join(project.path, "mic.mkv");
      const stereo = join(project.path, "music.wav");
      await Promise.all([
        run([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000"],
          "-af",
          "asetnsamples=n=480,aselect='not(between(n,50,51))'",
          "-c:a",
          codec,
          ...(codec === "flac" ? ["-frame_size", "480"] : []),
          mono,
        ]),
        run([
          "ffmpeg",
          ...[
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.25|0.125:s=48000:d=1",
          ],
          ...["-c:a", "pcm_s24le", stereo],
        ]),
      ]);
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="2">
          <audio id="mic" src="mic.mkv" data-start="0" data-duration="1" data-track-index="0" data-volume="0.5" data-fade-in="0.25"></audio>
          <audio id="music" src="music.wav" data-start="1" data-duration="1" data-track-index="1"></audio>
        </main>`,
      );
      const response = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve" }),
        },
      );
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const exported = ResolveExportSchema.parse(body);
      const sound = join(exported.outputPath, "Sound");
      expect(await readdir(sound)).toEqual(["mic sound.wav"]);
      const xml = await readFile(exported.timeline, "utf8");
      expect(xml).toContain("Sound/mic%20sound.wav");
      expect(xml).toContain("music.wav");
      expect(xml).toContain('<adjust-volume amount="-6.0206dB"/>');
      expect(await readFile(exported.summary, "utf8")).toContain(
        "use the audio fade handles in Resolve to add a 6-frame fade-in",
      );

      const [source, copied] = await Promise.all([
        readSamples(mono),
        readSamples(join(sound, "mic sound.wav")),
      ]);
      // The two missing 10 ms packets leave silence on both channels.
      expect(copied.length).toBe(2 * 48000);
      const expected = new Int32Array(48000);
      expected.set(source.subarray(0, 24000));
      expected.set(source.subarray(24000), 24960);
      expect(copied.filter((_, index) => index % 2 === 0)).toEqual(expected);
      expect(copied.filter((_, index) => index % 2 === 1)).toEqual(expected);
      if (Bun.which("python3"))
        await run([
          "python3",
          fileURLToPath(
            new URL("./fixtures/resolve-stereo-placement.py", import.meta.url),
          ),
          exported.importScript!,
          stereo,
        ]);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "Resolve keeps the timing and both channels of a recording's first readable track",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({ name: "Second mic" });
      const take = join(project.path, "take.mkv");
      await run([
        "ffmpeg",
        "-v",
        "error",
        ...["-f", "lavfi", "-i", "color=s=320x240:r=24:d=2"],
        ...["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2"],
        ...[
          "-itsoffset",
          "0.25",
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.25|0.125:s=48000:d=1",
        ],
        ...["-map", "0", "-map", "1", "-map", "2"],
        ...["-c:v", "libx264", "-c:a:0", "flac", "-c:a:1", "pcm_s16le"],
        "-write_crc32",
        "0",
        take,
      ]);
      const bytes = await readFile(take);
      bytes.write("A_NONE", bytes.indexOf("A_FLAC"));
      await writeFile(take, bytes);
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="2">
          <video id="picture" src="take.mkv" data-start="0" data-duration="2" data-track-index="0" muted></video>
          <audio id="mic" src="take.mkv" data-start="0" data-duration="2" data-track-index="1"></audio>
        </main>`,
      );
      const response = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve" }),
        },
      );
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const exported = ResolveExportSchema.parse(body);
      const xml = await readFile(exported.timeline, "utf8");
      expect(xml).toContain("Sound/take%20sound.wav");
      const samples = await readSamples(
        join(exported.outputPath, "Sound", "take sound.wav"),
      );
      expect(samples.subarray(0, 2 * 12000).every((value) => value === 0)).toBe(
        true,
      );
      expect(samples[2 * 12000]).toBe(1 << 29);
      expect(samples[2 * 12000 + 1]).toBe(1 << 28);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe")).each([
  { file: "camera.mkv", delay: 0, length: 3 },
  { file: "camera.mov", delay: 0.5, length: 2 },
  { file: "late.mkv", delay: 0.5, length: 2 },
])(
  "Resolve keeps the first picture and sound through the last cut of $file when a camera outlasts its mic",
  async ({ file, delay, length }) => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({
        name: "Early mic stop",
        duration: 2,
      });
      await run([
        "ffmpeg",
        "-v",
        "error",
        ...["-itsoffset", String(delay)],
        ...["-f", "lavfi", "-i", `testsrc2=s=320x240:r=24:d=${length}`],
        ...["-itsoffset", String(delay)],
        ...["-f", "lavfi", "-i", "aevalsrc=0.25:s=48000:d=1.5"],
        ...["-fps_mode", "passthrough"],
        ...["-c:v", "libx264", "-c:a", "pcm_s16le"],
        join(project.path, file),
      ]);
      // The later source range comes first. The last second of the MKV is unused.
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="2">
          <audio id="end" src="${file}" data-media-start="${delay + 1}" data-start="0" data-duration="1" data-track-index="0"></audio>
          <audio id="start" src="${file}" data-media-start="${delay}" data-start="1" data-duration="1" data-track-index="0"></audio>
          <video id="picture" src="${file}" data-media-start="${delay}" data-start="0" data-duration="2" data-track-index="1" muted></video>
        </main>`,
      );
      const response = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve" }),
        },
      );
      const exported = ResolveExportSchema.parse(await response.json());
      const wav = join(
        exported.outputPath,
        "Sound",
        file.split(".")[0] + " sound.wav",
      );
      const samples = await readSamples(wav);
      const first = 2 * 48000 * delay;
      expect(samples.length).toBe(first + 2 * 96000);
      expect(samples.subarray(0, first).every((v) => v === 0)).toBe(true);
      expect(samples[first]).toBe(1 << 29);
      expect(samples[first + 2 * 72000 - 1]).toBe(1 << 29);
      expect(samples.subarray(first + 2 * 72000).every((v) => v === 0)).toBe(
        true,
      );
      const xml = await readFile(exported.timeline, "utf8");
      if (file.endsWith(".mkv")) {
        expect(xml).not.toContain("Media/");
        expect(xml).toContain(
          `name="${file}" offset="0s" start="${delay ? "1/2s" : "0s"}"`,
        );
        return;
      }
      const picture = join(exported.outputPath, "Media", file);
      expect(xml).toContain("Media/camera.mov");
      expect(xml).toContain('name="camera.mov" offset="0s" start="0s"');
      const packets = (source: string) =>
        Bun.$`ffprobe -v error -select_streams v:0 -show_packets -show_entries packet=data_hash -show_data_hash sha256 -of csv=p=0 ${source}`.text();
      expect(await packets(picture)).toEqual(
        await packets(join(project.path, file)),
      );
      const start =
        await Bun.$`ffprobe -v error -select_streams v:0 -show_entries stream=start_time -of csv=p=0 ${picture}`.text();
      expect(Number(start)).toBe(0);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "Resolve gives sound that shares a track number with a video its own audio track",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({
        name: "Shared track",
        width: 320,
        height: 240,
        duration: 2,
      });
      await Promise.all([
        clip(join(project.path, "shot.mp4"), "red"),
        run([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=2:r=48000"],
          ...["-ac", "2", "-c:a", "pcm_s16le"],
          join(project.path, "music.wav"),
        ]),
      ]);
      const tracks = async (video: string) => {
        await writeFile(
          join(project.path, "index.html"),
          `<main data-composition-id="main" data-width="320" data-height="240" data-duration="2"><video id="shot" src="shot.mp4" data-start="0" data-duration="2" data-track-index="0" ${video}></video><audio id="music" src="music.wav" data-start="0" data-duration="2" data-track-index="0"></audio></main>`,
        );
        const response = await f.app.request(
          `/api/projects/${project.id}/export`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format: "resolve" }),
          },
        );
        const body: unknown = await response.json();
        expect(response.ok, JSON.stringify(body)).toBe(true);
        const { timeline, importScript } = ResolveExportSchema.parse(body);
        const script = await readFile(importScript!, "utf8");
        const plan = z
          .object({
            placements: z.array(
              z.object({
                kind: z.string(),
                track: z.number().nullable(),
                label: z.string(),
              }),
            ),
          })
          .parse(
            JSON.parse(
              JSON.parse(/json\.loads\((".*")\), Path/.exec(script)![1]!),
            ),
          );
        const xml = await readFile(timeline, "utf8");
        return {
          placements: plan.placements.map(
            ({ kind, track, label }) => `${label} ${kind} ${track}`,
          ),
          lanes: [...xml.matchAll(/lane="([^"]*)"/g)].map(([, lane]) => lane),
        };
      };

      expect(await tracks("muted")).toEqual({
        placements: ["shot.mp4 video 1", "music.wav audio 1"],
        lanes: ["-1"],
      });
      // The video's own sound and the music play at once, so each needs its own track.
      expect(await tracks('data-has-audio="true"')).toEqual({
        placements: [
          "shot.mp4 video 1",
          "music.wav audio 1",
          "shot.mp4 audio 2",
        ],
        lanes: ["-1", "-2"],
      });
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffprobe"))(
  "Resolve carries a speed-ramped sound as its stretched samples and keeps constant speeds native",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({
        name: "Ramped interview",
        width: 320,
        height: 240,
        duration: 4,
      });
      const wav = voiceoverWav([], 0, 32_000, 8_000);
      await writeFile(join(project.path, "tone.wav"), Buffer.from(wav.bytes));
      const directory = join(f.directory, "deliveries");
      await mkdir(directory);
      const scene = "compositions/interview.html";
      await mkdir(join(project.path, "compositions"), { recursive: true });
      const rate = {
        target: "rate",
        points: [
          { t: 0, v: 0.5 },
          { t: 1, v: 2 },
        ],
      };
      const volume = { target: "volume", points: [{ t: 0, v: 0.5 }] };
      const effect = { target: "fx.n1.threshold", points: [{ t: 0, v: -12 }] };
      const html = (src: string, lanes: (typeof rate)[]) =>
        `<main data-composition-id="interview" data-width="320" data-height="240" data-duration="4"><hf-audio-group id="dialogue" data-volume="0.5"></hf-audio-group><div><audio id="tone" data-label="Interview sound" src="${src}" data-start="2" data-duration="1" data-track-index="0" data-playback-rate="2" data-audio-group="dialogue" data-automation='${JSON.stringify({ version: 1, lanes })}'></audio></div></main>`;
      const start = (options: Record<string, unknown>) =>
        f.app.request(`/api/projects/${project.id}/export`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve", ...options }),
        });

      await writeFile(
        join(project.path, "index.html"),
        html("tone.wav", [rate]),
      );
      const ramped = await start({});
      const rampBody: unknown = await ramped.json();
      expect(ramped.ok, JSON.stringify(rampBody)).toBe(true);
      const rampExport = ResolveExportSchema.parse(rampBody);
      // The ramp plays from its stretched sound at 100%, one second of it for the one-second cut.
      const stretched = join(rampExport.outputPath, "Sound", "tone ramp.wav");
      expect((await stat(stretched)).size).toBe(44 + 48_000 * 4);
      const rampXml = await readFile(rampExport.timeline, "utf8");
      expect(rampXml).toContain(encodeURI(stretched));
      expect(rampXml).not.toContain("<timeMap>");
      // The WAV holds the stretch alone, so the group's gain stays editable clip volume.
      expect(rampXml).toContain('<adjust-volume amount="-6.0206dB"/>');
      const rampSummary = await readFile(rampExport.summary, "utf8");
      expect(rampSummary).toContain(
        '- "Interview sound" at 00:00:02:00 plays its speed ramp from Sound/tone ramp.wav. To rebuild the ramp on the original, its speed points are 50% at 00:00:02:00, 200% at 00:00:03:00.',
      );
      expect(rampSummary).not.toContain("Change Clip Speed");
      expect(await readdir(join(rampExport.outputPath, "Sound"))).toEqual([
        "tone ramp.wav",
      ]);

      // Two ramps from different files each carry their own file's sound.
      await Promise.all(
        [
          ["loud.wav", 0.5],
          ["quiet.wav", 0.05],
        ].map(([name, level]) =>
          run([
            "ffmpeg",
            ...["-v", "error", "-f", "lavfi"],
            ...["-i", `aevalsrc=${level}*sin(2*PI*440*t):s=48000:d=4`],
            join(project.path, String(name)),
          ]),
        ),
      );
      // Two files a Mac or Windows disk would give one name, one of them spelled as a URL.
      for (const [folder, name] of [
        ["a", "My voice.wav"],
        ["b", "my VOICE.wav"],
      ] as const) {
        await mkdir(join(project.path, folder));
        await copyFile(
          join(project.path, "quiet.wav"),
          join(project.path, folder, name),
        );
      }
      const ramp = (id: string, track: number, src = `${id}.wav`) =>
        `<audio id="${id}" src="${src}" data-start="0" data-duration="1" data-track-index="${track}" data-automation='${JSON.stringify({ version: 1, lanes: [rate] })}'></audio>`;
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="pair" data-width="320" data-height="240" data-duration="4">${ramp("loud", 0)}${ramp("quiet", 1)}${ramp("one", 2, "a/My%20voice.wav")}${ramp("two", 3, "b/my%20VOICE.wav")}</main>`,
      );
      const pair = await start({});
      const pairBody: unknown = await pair.json();
      expect(pair.ok, JSON.stringify(pairBody)).toBe(true);
      const pairExport = ResolveExportSchema.parse(pairBody);
      const pairSound = join(pairExport.outputPath, "Sound");
      expect((await readdir(pairSound)).sort()).toEqual([
        "My voice ramp.wav",
        "loud ramp.wav",
        "my VOICE ramp 2.wav",
        "quiet ramp.wav",
      ]);
      expect(await readFile(pairExport.summary, "utf8")).toContain(
        '"My voice.wav" at 00:00:00:00',
      );
      const rms = async (name: string) => {
        const child = Bun.spawn(
          ["ffmpeg", "-v", "error", "-i", join(pairSound, name)].concat([
            "-ac",
            "1",
            "-f",
            "f32le",
            "-",
          ]),
          { stdout: "pipe" },
        );
        const samples = new Float32Array(
          await new Response(child.stdout).arrayBuffer(),
        );
        expect(await child.exited).toBe(0);
        return Math.sqrt(
          samples.reduce((sum, sample) => sum + sample * sample, 0) /
            samples.length,
        );
      };
      // Sharing one stretched file would give both the same level.
      const [loud, quiet] = await Promise.all(
        ["loud ramp.wav", "quiet ramp.wav"].map(rms),
      );
      expect(loud / quiet).toBeCloseTo(10, 1);

      await writeFile(
        join(project.path, scene),
        `<template>${html("../tone.wav", [rate])}</template>`,
      );
      const nested = await start({ composition: scene, directory });
      expect(nested.ok, await nested.clone().text()).toBe(true);
      expect(await readdir(directory)).toEqual([
        "Ramped interview interview Resolve",
      ]);
      const invalid = await start({
        composition: scene,
        directory: join(directory, "missing"),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({
        error: "The output folder does not exist.",
      });

      await writeFile(
        join(project.path, scene),
        `<template>${html("../tone.wav", [volume, effect])}</template>`,
      );
      const scalar = await start({ composition: scene });
      const body: unknown = await scalar.json();
      expect(scalar.ok, JSON.stringify(body)).toBe(true);
      const result = ResolveExportSchema.parse(body);
      expect(result.outputPath).toStartWith(join(project.path, "renders/"));
      const fcpxml = await readFile(result.timeline, "utf8");
      expect(fcpxml).toContain('name="Interview sound"');
      expect(fcpxml).not.toContain("<timeMap>");
      expect(fcpxml).toContain('<adjust-volume amount="-12.0412dB"/>');
      expect(result.importScript).toBeString();
      const summary = await readFile(result.summary, "utf8");
      expect(summary).toContain(
        '"Interview sound" on A1 at 00:00:02:00 plays at 100%',
      );
      expect(summary).toContain(
        "Change Clip Speed to 200% with Ripple Timeline off",
      );
      expect(summary).toContain("trim or extend the end to 00:00:03:00");
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "Resolve refuses variable-rate native media before writing a package and keeps NTSC media editable",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({
        name: "Source cadence",
        width: 320,
        height: 240,
        duration: 2,
      });
      const directory = join(f.directory, "deliveries");
      await mkdir(directory);
      await Promise.all([
        run([
          "ffmpeg",
          ...["-v", "error", "-nostdin"],
          ...["-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2"],
          ...["-f", "lavfi", "-i", "aevalsrc=0.25|0.125:s=48000:d=2"],
          ...[
            "-vf",
            "select='not(eq(mod(n,4),1))'",
            "-fps_mode",
            "passthrough",
          ],
          ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le"],
          join(project.path, "variable.mov"),
        ]),
        clip(join(project.path, "ntsc.mp4"), "blue"),
        run([
          "ffmpeg",
          ...["-v", "error", "-nostdin"],
          ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30000/1001:d=1"],
          ...["-c:v", "libx264", "-preset", "ultrafast"],
          ...["-video_track_timescale", "1000"],
          "-bsf:v",
          "setts=duration=if(eq(N\\,29)\\,20\\,DURATION)",
          join(project.path, "rounded-ntsc.mov"),
        ]),
      ]);
      const start = async (contents: string) => {
        await writeFile(
          join(project.path, "index.html"),
          `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30000/1001" data-duration="2">${contents}</main>`,
        );
        return f.app.request(`/api/projects/${project.id}/export`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            format: "resolve",
            copyMedia: true,
            directory,
          }),
        });
      };
      for (const kind of ["video", "audio"]) {
        const result = await start(
          `<${kind} id="source" data-label="Street interview" src="variable.mov" data-start="0" data-duration="1" data-media-start="0.27"></${kind}>`,
        );
        expect(result.status).toBe(422);
        expect(await result.json()).toEqual({
          error: expect.stringMatching(
            /"Street interview".*variable frame rate.*Export MP4 or MOV/,
          ),
        });
        expect(await readdir(directory)).toEqual([]);
      }
      const ntsc = await start(
        `<video id="source" muted src="ntsc.mp4" data-start="0" data-duration="1" data-media-start="0.367033"></video>`,
      );
      const body: unknown = await ntsc.json();
      expect(ntsc.ok, JSON.stringify(body)).toBe(true);
      const result = ResolveExportSchema.parse(body);
      const xml = await readFile(result.timeline, "utf8");
      expect(xml).toContain('frameDuration="1001/30000s"');
      expect(xml).toContain("Media/ntsc.mp4");
      expect(xml).toContain('start="11011/30000s"');

      // A long final packet changes the average rate, though the starts follow the rounded grid.
      // At 66.734 ms the 67 ms picture is still in the future.
      const rounded = await start(
        `<video id="source" muted src="rounded-ntsc.mov" data-start="0" data-duration="0.5" data-media-start="0.066734"></video>`,
      );
      const roundedBody: unknown = await rounded.json();
      expect(rounded.ok, JSON.stringify(roundedBody)).toBe(true);
      const roundedXml = await readFile(
        ResolveExportSchema.parse(roundedBody).timeline,
        "utf8",
      );
      expect(roundedXml).toContain('start="1001/30000s"');
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a layered package is listed as one render without standalone layers or job metadata",
  async () => {
    const f = await projectFixture();
    const editor = createHyperframesApi(f.store, f.review);
    f.app.route("/api", editor);
    const server = createMcpServer({
      fetch: (url, init) => f.app.request(url, init),
    });
    const client = new Client({ name: "renders-test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try {
      const project = await f.store.create({
        name: "Titles",
        width: 320,
        height: 240,
        duration: 1,
      });
      const directory = join(project.path, "renders");
      await mkdir(directory, { recursive: true });
      const legacy = join(project.path, ".cutroom", "renders");
      await mkdir(legacy, { recursive: true });
      const movie = join(legacy, "preview.mp4");
      await clip(movie, "blue");
      const personal = join(directory, "preview.mp4");
      await clip(personal, "red");
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head></head><body>
<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="1">
<div id="first" class="clip" data-start="0" data-duration="0.25" data-track-index="1">First title</div>
<div id="second" class="clip" data-start="0.25" data-duration="0.25" data-track-index="2">Second title</div>
</main></body></html>`,
      );
      const base = `/api/projects/${project.id}`;
      const response = await f.app.request(`${base}/export`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "resolve" }),
      });
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const { outputPath, timeline, summary, importScript } =
        ResolveExportSchema.parse(body);
      const layers = join(outputPath, "Layers");
      const names = (await readdir(layers)).sort();
      expect(names).toEqual(["V1.mov", "V2.mov"]);
      const list = RendersSchema.parse(
        await (await f.app.request(`${base}/exports`)).json(),
      );
      const mcp = await client.callTool({
        name: "export_list",
        arguments: { projectId: project.id },
      });
      expect(mcp.structuredContent).toEqual({ result: list });
      const latest = await client.callTool({
        name: "export_status",
        arguments: { projectId: project.id },
      });
      expect(
        z
          .object({ result: ResolveExportJobSchema })
          .parse(latest.structuredContent).result.result,
      ).toEqual(ResolveExportSchema.parse(body));
      expect({
        renders: list.renders.map(({ path, format }) => [path, format]),
        files: (await readdir(directory)).sort(),
      }).toEqual({
        renders: [
          [outputPath, "resolve"],
          [movie, "mp4"],
        ],
        files: ["Titles Resolve", "preview.mp4"],
      });
      const files = [
        timeline,
        summary,
        ...(importScript ? [importScript] : []),
        ...names.map((name) => join(layers, name)),
      ];
      const sizes = await Promise.all(
        files.map(async (path) => (await stat(path)).size),
      );
      expect(list.renders[0]?.sizeBytes).toBe(
        sizes.reduce((sum, size) => sum + size, 0),
      );
      const remove = (path: string) =>
        f.app.request(`${base}/exports`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path }),
        });
      expect((await remove(join(layers, names[0]!))).status).toBe(404);
      expect((await remove(personal)).status).toBe(404);
      expect((await remove(outputPath)).status).toBe(409);
      expect(
        (
          await f.app.request(
            `${base}/exports/file?${new URLSearchParams({ path: outputPath })}`,
          )
        ).status,
      ).toBe(404);
      expect((await readdir(layers)).sort()).toEqual(names);
      expect(await readFile(timeline, "utf8")).toContain("Layers/V1.mov");
    } finally {
      await client.close();
      await server.close();
      await editor.dispose();
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a Resolve export writes one new folder that links only the project's own media",
  async () => {
    const f = await projectFixture();
    const editor = createHyperframesApi(f.store, f.review);
    f.app.route("/api", editor);
    f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
    const server = createMcpServer({
      fetch: (url, init) => f.app.request(url, init),
    });
    const client = new Client({ name: "resolve-test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try {
      const project = await f.store.create({
        name: "Night/shoot",
        width: 320,
        height: 240,
        duration: 4,
      });
      await clip(join(project.path, "red.mp4"), "red");
      await clip(join(project.path, "blue.mp4"), "blue");
      // A file outside the project, linked into it, must never reach the timeline.
      await clip(join(f.directory, "outside.mp4"), "green");
      await symlink(
        join(f.directory, "outside.mp4"),
        join(project.path, "outside.mp4"),
      );
      const box = `style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"`;
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30000/1001" data-duration="4" style="position:relative;width:320px;height:240px">
<video id="a" muted src="red.mp4" ${box} data-start="0" data-duration="2" data-media-start="0" data-track-index="0"></video>
<video id="b" src="blue.mp4" ${box} data-start="2" data-duration="1" data-media-start="0.5" data-track-index="0"></video>
<video id="c" muted src="outside.mp4" ${box} data-start="0" data-duration="1" data-track-index="1"></video>
</main></body></html>`,
      );
      const call = async (args: Record<string, unknown>) =>
        z
          .object({
            isError: z.boolean().optional(),
            content: z.array(z.object({ text: z.string().optional() })),
            structuredContent: z.object({ result: z.unknown() }).optional(),
          })
          .parse(
            await client.callTool({
              name: "export_start",
              arguments: { projectId: project.id, ...args },
            }),
          );

      const completed = async (args: Record<string, unknown>) => {
        const started = await call({ format: "resolve", ...args });
        expect(started.isError, JSON.stringify(started.content)).not.toBe(true);
        const { jobId } = z
          .object({ jobId: z.string() })
          .parse(started.structuredContent?.result);
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const reply = await client.callTool({
            name: "export_status",
            arguments: { jobId },
          });
          const job = z
            .object({ result: ResolveExportJobSchema })
            .parse(reply.structuredContent).result;
          if (job.status === "rendering") {
            await Bun.sleep(25);
            continue;
          }
          expect(job.status, job.error ?? undefined).toBe("complete");
          return ResolveExportSchema.parse(job.result);
        }
        throw new Error("Resolve export did not complete.");
      };

      const directory = join(f.directory, "deliveries");
      await mkdir(directory);
      await writeFile(join(directory, "keep.txt"), "untouched");
      const result = await completed({ directory });
      // The project's name can't make a path: its slash becomes part of one folder name.
      expect(result.outputPath).toBe(join(directory, "Night-shoot Resolve"));
      expect((await readdir(directory)).sort()).toEqual([
        "Night-shoot Resolve",
        "keep.txt",
      ]);
      expect(await readFile(join(directory, "keep.txt"), "utf8")).toBe(
        "untouched",
      );
      const files = (await readdir(result.outputPath)).sort();
      expect(files).toEqual([
        "Import Cutroom Timeline.py",
        "Night-shoot.fcpxml",
        "Sound",
        "Summary.txt",
      ]);
      const fcpxml = await readFile(result.timeline, "utf8");
      expect(await readdir(join(result.outputPath, "Sound"))).toEqual([
        "blue sound.wav",
      ]);
      expect(fcpxml).toContain("Sound/blue%20sound.wav");
      const sources = [...fcpxml.matchAll(/src="file:\/\/([^"]+)"/g)].map(
        ([, path]) => decodeURIComponent(path!),
      );
      expect(sources.length).toBeGreaterThan(0);
      for (const source of sources)
        expect(
          source.startsWith(project.path) ||
            source.startsWith(result.outputPath),
        ).toBe(true);
      expect(fcpxml).not.toContain("outside");
      expect(result.notes.some((note) => note.includes("outside.mp4"))).toBe(
        true,
      );
      const summary = await readFile(result.summary, "utf8");
      expect(summary).toContain("File > Import > Timeline");
      expect(summary).toContain("outside.mp4");

      // A second export never touches the first; copied media sits in the new folder.
      const second = await completed({ directory, copyMedia: true });
      expect(second.outputPath).toBe(join(directory, "Night-shoot Resolve 2"));
      expect((await readdir(join(second.outputPath, "Media"))).sort()).toEqual([
        "blue.mp4",
        "red.mp4",
      ]);
      const copied = await readFile(second.timeline, "utf8");
      expect(copied).toContain(
        `src="file://${encodeURI(join(second.outputPath, "Media", "red.mp4"))}"`,
      );
      expect(copied).not.toContain(project.path);

      const named = await completed({ directory, filename: "review9-resolve" });
      expect(named.outputPath).toBe(join(directory, "review9-resolve"));
      expect(
        (await call({ format: "resolve", directory, filename: "../escape" }))
          .isError,
      ).toBe(true);
    } finally {
      await client.close();
      await server.close();
      await editor.dispose();
      await f.close();
    }
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "Resolve bakes identical grades once and writes an import script for the exported cuts",
  async () => {
    const f = await projectFixture();
    const api = createHyperframesApi(f.store, f.review);
    try {
      const project = await f.store.create({
        name: 'Chart "A" & cut',
        width: 320,
        height: 240,
        duration: 4,
      });
      await clip(join(project.path, "chart.mp4"), "red");
      const grade = (exposure: number) =>
        `data-color-grading='${JSON.stringify({ adjust: { exposure } })}'`;
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><main data-composition-id="main" data-width="320" data-height="240" data-fps="30000/1001" data-duration="4">
<video id="first" muted src="chart.mp4" data-start="0" data-duration="1.001" data-track-index="0" ${grade(1)}></video>
<video id="same" muted src="chart.mp4" data-start="1.001" data-duration="1.001" data-track-index="0" ${grade(1)}></video>
<video id="other" muted src="chart.mp4" data-start="2.002" data-duration="1.001" data-track-index="0" ${grade(-1)}></video>
<video id="offline" muted src="offline.mp4" data-start="3.003" data-duration="1.001" data-track-index="0" ${grade(2)}></video>
</main>`,
      );
      const response = await api.request(
        `http://localhost/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve", directory: f.directory }),
        },
      );
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const result = ResolveExportSchema.parse(body);
      expect(result.gradeScript).toBeString();

      const lutFolder = join(result.outputPath, "LUTs", "Cutroom Grades");
      const cubes = await readdir(lutFolder);
      expect(cubes).toHaveLength(2);
      for (const name of cubes) {
        expect(name).toMatch(/^[a-f0-9]{64}\.cube$/);
        const cube = readCube(await readFile(join(lutFolder, name)));
        expect(cube.size).toBe(65);
      }

      const summary = await readFile(result.summary, "utf8");
      const assignments = [
        ...summary.matchAll(
          /at (00:00:\d\d:00) on V1: LUTs\/Cutroom Grades\/([a-f\d]+\.cube)/g,
        ),
      ];
      expect(assignments.map(([, start]) => start)).toEqual([
        "00:00:00:00",
        "00:00:01:00",
        "00:00:02:00",
      ]);
      expect(assignments[0]?.[2]).toBe(assignments[1]?.[2]);
      expect(assignments[2]?.[2]).not.toBe(assignments[0]?.[2]);
      expect(cubes).toContain(assignments[0]?.[2]);
      expect(cubes).toContain(assignments[2]?.[2]);

      expect(summary).toContain("Use local version for new clips in timeline");
      expect(summary).toContain("Open LUT Folder");
      expect(summary).toContain("cutroom_lut_root");
      expect(summary).toContain("File LUT node in Fusion");
      expect(summary).toContain("Workspace > Console");
      expect(summary).toContain(
        `runpy.run_path(${JSON.stringify(result.gradeScript)}`,
      );
      expect(summary).toContain("offline.mp4 is offline");
    } finally {
      await api.dispose();
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "Resolve gets the colour of a clip that is turned off, without the vignette a LUT can't hold",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({ name: "Vignette", duration: 2 });
      await clip(join(project.path, "camera.mp4"), "red");
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="2">
          <video id="both" muted data-hidden src="camera.mp4" data-start="0" data-duration="1" data-track-index="0" data-color-grading='{"adjust":{"exposure":1},"details":{"vignette":0.4}}'></video>
          <video id="vignette" muted data-hidden src="camera.mp4" data-start="1" data-duration="1" data-track-index="0" data-color-grading='{"details":{"vignette":0.4}}'></video>
        </main>`,
      );
      const response = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve" }),
        },
      );
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const { notes, outputPath, summary } = ResolveExportSchema.parse(body);
      expect(
        await readdir(join(outputPath, "LUTs", "Cutroom Grades")),
      ).toHaveLength(1);
      expect(
        (await readFile(summary, "utf8")).match(/on V1: LUTs\//g),
      ).toHaveLength(1);
      expect(notes).toContain(
        "The vignette on clips that are turned off, or on a hidden track, is not carried. Add it in Resolve if you turn them on.",
      );
    } finally {
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a Resolve export says the timeline's look is left out",
  async () => {
    const f = await projectFixture();
    f.app.route("/api", createHyperframesApi(f.store, f.review));
    try {
      const project = await f.store.create({ name: "Graded", duration: 1 });
      await run([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000"],
        ...["-c:a", "pcm_s24le", join(project.path, "mic.wav")],
      ]);
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="240" data-fps="24" data-duration="1">
          <audio id="mic" src="mic.wav" data-start="0" data-duration="1" data-track-index="0"></audio>
          <div id="cutroom-look" data-cutroom-adjustment data-cutroom-look data-start="0" data-duration="1" data-track-index="1" data-color-grading='{"adjust":{"exposure":-1}}'></div>
        </main>`,
      );
      const response = await f.app.request(
        `/api/projects/${project.id}/export`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "resolve" }),
        },
      );
      const body: unknown = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const { notes, summary } = ResolveExportSchema.parse(body);
      const note =
        "The timeline's look is not in this export. Grade the whole timeline in Resolve.";
      expect(notes).toContain(note);
      expect(await readFile(summary, "utf8")).toContain(note);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "Resolve places the sound inside a nested timeline once, on its picture's frames, and names any it can't render",
  async () => {
    const f = await projectFixture();
    const editor = createHyperframesApi(f.store, f.review);
    f.app.route("/api", editor);
    try {
      const project = await f.store.create({
        name: "Nested",
        width: 320,
        height: 240,
        duration: 3,
      });
      const tone = join(project.path, "tone.wav");
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:duration=1:sample_rate=48000 -af volume=4 -ac 2 ${tone}`.quiet();
      const page = (id: string, duration: number, body: string, root = "") =>
        `<!doctype html><html><head></head><body><main data-composition-id="${id}" data-root="true" data-width="320" data-height="240" data-fps="30" data-duration="${duration}"${root}>${body}</main></body></html>`;
      const nested = (id: string, src: string, start: number, mix = "") =>
        `<div id="${id}" class="clip" data-composition-id="${id}" data-composition-src="${src}" data-start="${start}" data-duration="1" data-track-index="1" data-width="320" data-height="240"${mix}></div>`;
      await writeFile(
        join(project.path, "Intro.html"),
        page(
          "intro",
          1,
          `<audio id="tone" src="tone.wav" data-start="0" data-duration="1" data-track-index="0"></audio>`,
        ),
      );
      await writeFile(
        join(project.path, "Quiet.html"),
        page(
          "quiet",
          1,
          `<div class="clip" data-start="0" data-duration="1" data-track-index="0">Hi</div>`,
        ),
      );
      await writeFile(
        join(project.path, "index.html"),
        page(
          "main",
          3,
          `${nested("quiet", "Quiet.html", 0)}${nested("intro", "Intro.html", 1.5, ' data-volume="0.5"')}`,
          ` data-fx-chain='{"version":1,"nodes":[{"id":"main","type":"gain","params":{"gain":-6}}]}'`,
        ),
      );
      const deliver = async () => {
        const response = await f.app.request(
          `/api/projects/${project.id}/export`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format: "resolve" }),
          },
        );
        const body: unknown = await response.json();
        expect(response.ok, JSON.stringify(body)).toBe(true);
        const result = ResolveExportSchema.parse(body);
        return {
          folder: result.outputPath,
          fcpxml: await readFile(result.timeline, "utf8"),
          summary: await readFile(result.summary, "utf8"),
        };
      };
      const { folder, fcpxml, summary } = await deliver();
      const sounds = [
        ...fcpxml.matchAll(/<audio [^>]*>\s*(<adjust-volume[^>]*>)?/g),
      ];
      expect(sounds).toHaveLength(1);
      expect(sounds[0]![0]).toContain(
        'offset="3/2s" start="3/2s" duration="1s"',
      );
      expect(sounds[0]![1]).toBe('<adjust-volume amount="-6dB"/>');
      expect(summary).toContain('The sound inside "Intro.html" at 00:00:01:15');
      expect(summary).not.toContain('sound inside "Quiet.html"');
      const samples = async (path: string) =>
        new Float32Array(
          (
            await Bun.$`ffmpeg -v error -i ${path} -vn -ac 1 -ar 48000 -f f32le -`.quiet()
          ).arrayBuffer(),
        );
      const peak = (sound: Float32Array, from: number, to: number) =>
        Math.max(...sound.slice(from * 48000, to * 48000));
      const layer = await samples(join(folder, "Layers", "V1.mov"));
      expect(peak(layer, 0, 1.45)).toBeLessThan(0.001);
      expect(
        peak(layer, 1.7, 2.3) / peak(await samples(tone), 0.2, 0.8),
      ).toBeCloseTo(0.5, 1);

      await rm(tone);
      const missing = await deliver();
      expect(missing.summary).toContain(
        '"Intro.html" at 00:00:01:15 is missing',
      );
      expect(missing.fcpxml).not.toContain("<audio ");
      expect(missing.fcpxml).toContain('name="Intro.html"');
    } finally {
      await editor.dispose();
      await f.close();
    }
  },
  60_000,
);
