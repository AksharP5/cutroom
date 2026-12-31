import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createMediaRoutes } from "../src/server/media/routes";
import { createMediaService } from "../src/server/media/service";
import { readLevels } from "../src/server/media/levels";
import { decodeSoundPart } from "../src/server/media/soundPart";
import { soundOffset } from "../src/server/media/sync";
import { encodePeaks } from "../src/server/media/peaks";
import { FilmstripSchema } from "../src/server/media/protocol";
import { JobStateSchema } from "../src/shared/jobs";
import { readVideoTrack } from "../src/client/pipeline/mp4";
import { fileFingerprint } from "../src/shared/media";
import type { Project } from "../src/shared/project";
import { projectFixture } from "./project-fixture";

async function ffmpeg(args: string[]) {
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(errors);
}

async function ready(request: () => Promise<Response> | Response) {
  const deadline = performance.now() + 10000;
  while (true) {
    const response = await request();
    if (response.status !== 202) return response;
    if (performance.now() > deadline)
      throw new Error("The media job did not finish.");
    await Bun.sleep(10);
  }
}

const PendingSchema = z.object({ key: z.string(), job: JobStateSchema });

test("PCM extrema survive chunk boundaries, partial buckets, and every mip", async () => {
  const pcm = Buffer.alloc(97 * 2);
  pcm.writeInt16LE(-32768, 0);
  pcm.writeInt16LE(32767, 190);
  pcm.writeInt16LE(-123, 192);
  const bytes = await encodePeaks(
    new ReadableStream({
      start(controller) {
        controller.enqueue(pcm.subarray(0, 3));
        controller.enqueue(pcm.subarray(3, 159));
        controller.enqueue(pcm.subarray(159));
        controller.close();
      },
    }),
  );
  expect(bytes.toString("ascii", 0, 4)).toBe("CRPK");
  expect(bytes.readUInt32LE(4)).toBe(2);
  expect(bytes.readDoubleLE(16)).toBe(97);
  expect(bytes.readUInt32LE(36)).toBe(2);
  expect(bytes.readInt16LE(bytes.readUInt32LE(40))).toBe(-32768);
  expect(bytes.readInt16LE(bytes.readUInt32LE(40) + 2)).toBe(32767);
  expect(bytes.readInt16LE(bytes.readUInt32LE(40) + 4)).toBe(-123);
  expect(bytes.readInt16LE(bytes.readUInt32LE(40) + 6)).toBe(-123);
  for (let level = 1; level < bytes.readUInt32LE(8); level++) {
    const entry = 32 + 16 * level;
    expect(bytes.readUInt32LE(entry)).toBe(96 * 4 ** level);
    expect(bytes.readUInt32LE(entry + 4)).toBe(1);
    const offset = bytes.readUInt32LE(entry + 8);
    expect(bytes.readInt16LE(offset)).toBe(-32768);
    expect(bytes.readInt16LE(offset + 2)).toBe(32767);
  }
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "media routes generate real peaks and filmstrips, revalidate edits, and reuse disk cache after restart",
  async () => {
    const fixture = await projectFixture();
    const routes = createMediaRoutes(fixture.store);
    fixture.app.route("/api/cutroom", routes);
    let restarted: ReturnType<typeof createMediaService> | undefined;
    try {
      const project = await fixture.store.create({ name: "Media cache" });
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=10:duration=4.1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=8000:duration=4.1",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
        "-c:a",
        "pcm_s16le",
        join(project.path, "sample.mkv"),
      ]);
      const base = `/projects/${project.id}/media`;
      const peaksUrl = `${base}/peaks?path=sample.mkv`;
      const first = await fixture.request(peaksUrl);
      expect(first.status).toBe(202);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const pending = PendingSchema.parse(await first.json());
      const probe = await ready(() =>
        fixture.request(`${base}/probe?path=sample.mkv`),
      );
      expect(probe.status).toBe(200);
      expect(probe.headers.get("etag")).toBe(`"${pending.key}"`);
      const building = await fixture.request(peaksUrl);
      expect(building.status).toBe(202);
      const { key } = PendingSchema.parse(await building.json());
      const peaks = await ready(async () => {
        const duplicate = await fixture.request(peaksUrl);
        if (duplicate.status === 202)
          expect(PendingSchema.parse(await duplicate.json()).key).toBe(key);
        return duplicate;
      });
      expect(peaks.status).toBe(200);
      expect(peaks.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(peaks.headers.get("cache-control")).toBe(
        "private, max-age=0, must-revalidate",
      );
      const bytes = Buffer.from(await peaks.arrayBuffer());
      expect(bytes.toString("ascii", 0, 4)).toBe("CRPK");
      expect(bytes.readUInt32LE(36)).toBe(2050);
      expect(bytes.length).toBeLessThan(12000);
      const etag = peaks.headers.get("etag")!;
      expect(etag).toBe(`"${key}"`);
      expect(
        (
          await fixture.app.request(`/api/cutroom${peaksUrl}`, {
            headers: { "if-none-match": etag },
          })
        ).status,
      ).toBe(304);
      const filmstrip = await ready(() =>
        fixture.request(`${base}/filmstrip?path=sample.mkv`),
      );
      expect(filmstrip.status).toBe(200);
      const metadata = FilmstripSchema.extend({
        key: z.string(),
        sheets: z.array(
          FilmstripSchema.shape.sheets.element.extend({
            spriteUrl: z.string(),
          }),
        ),
      }).parse(await filmstrip.json());
      expect(metadata.count).toBe(3);
      expect(metadata.sheets[0]!.columns).toBe(3);
      expect(metadata.sheets[0]!.rows).toBe(1);
      const sprite = await ready(() =>
        fixture.app.request(metadata.sheets[0]!.spriteUrl),
      );
      expect(sprite.status).toBe(200);
      expect(sprite.headers.get("cache-control")).toContain("immutable");
      const image = Buffer.from(await sprite.arrayBuffer());
      expect([...image.subarray(0, 2)]).toEqual([255, 216]);
      while (
        !(await routes.media.request(project, "sample.mkv", "filmstrip"))
          .artifact
      )
        await Bun.sleep(10);
      await routes.dispose();
      restarted = createMediaService({
        workerUrl: new URL("file:///missing-worker.ts"),
      });
      const warm = await restarted.request(project, "sample.mkv", "peaks");
      expect(warm.state.status).toBe("done");
      expect(warm.artifact && (await readFile(warm.artifact))).toEqual(bytes);
      const warmStrip = await restarted.request(
        project,
        "sample.mkv",
        "filmstrip",
      );
      expect(warmStrip.metadata?.count).toBe(3);
      await utimes(
        join(project.path, "sample.mkv"),
        new Date(),
        new Date(Date.now() + 1000),
      );
      const changed = await restarted.request(project, "sample.mkv", "peaks");
      expect(changed.key).not.toBe(pending.key);
      expect(changed.state.status).toBe("running");
    } finally {
      await restarted?.dispose();
      await routes.dispose();
      await fixture.close();
    }
  },
  15000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "waveforms and scrub samples use the stereo track when the first track cannot be decoded",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    const routes = createMediaRoutes(fixture.store, media);
    try {
      const project = await fixture.store.create({ name: "Second track" });
      const path = join(project.path, "take.mkv");
      await ffmpeg([
        ...["-f", "lavfi", "-i", "color=size=64x64:r=30:d=2"],
        ...["-f", "lavfi", "-i", "anullsrc=cl=mono:r=48000:d=2"],
        ...[
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=480:sample_rate=48000:duration=2",
        ],
        ...["-map", "0", "-map", "1", "-map", "2"],
        ...["-c:v", "libx264", "-c:a", "aac", "-ac:a:1", "2"],
        "-write_crc32",
        "0",
        path,
      ]);
      // Give the silent first track an unrecognized Matroska codec ID.
      const file = await readFile(path);
      file.write("A_NEW", file.indexOf("A_AAC"));
      await writeFile(path, file);
      const base = `/projects/${project.id}/media`;
      const probe = await ready(() =>
        routes.request(`${base}/probe?path=take.mkv`),
      );
      expect(await probe.json()).toMatchObject({ channels: 2 });
      const peaks = await audioArtifact(media, project, "take.mkv", "peaks");
      const levels = await readLevels(peaks.file);
      expect(levels.peak(0.25, 0.75)).toBeGreaterThan(-30);
      const part = await ready(() =>
        routes.request(`${base}/pcm?path=take.mkv`, {
          headers: { range: "bytes=0-95999" },
        }),
      );
      expect(part.status).toBe(206);
      const samples = new Int16Array(await part.arrayBuffer());
      let cycles = 0;
      for (let i = 12000; i < 36000; i++)
        if (samples[i]! <= 0 && samples[i + 1]! > 0) cycles++;
      expect(Math.abs(cycles - 240)).toBeLessThanOrEqual(1);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  20_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a file's sound can be read in parts while the whole is still being made",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    const made = createMediaRoutes(fixture.store, media);
    // A service whose whole file never comes.
    const making = createMediaRoutes(fixture.store, {
      ...media,
      request: async (...args) => ({
        ...(await media.request(...args)),
        artifact: undefined,
        state: { status: "running", progress: 0 },
      }),
    });
    try {
      const project = await fixture.store.create({ name: "Long sound" });
      // The sound starts half a second into the file.
      await ffmpeg([
        ...["-f", "lavfi", "-i", "color=size=64x64:rate=10:duration=9"],
        ...["-itsoffset", "0.5", "-f", "lavfi", "-i"],
        "aevalsrc=0.4*sin(2*PI*(300*t+40*t*t)):s=44100:d=8",
        ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"],
        join(project.path, "talk.mp4"),
      ]);
      const url = `/projects/${project.id}/media/pcm?path=talk.mp4`;
      const whole = await (await ready(() => made.request(url))).bytes();
      const read = (from: number, to: number) =>
        making.request(url, { headers: { range: `bytes=${from}-${to}` } });
      for (const from of [0, 192_000, 576_000]) {
        const response = await read(from, from + 95_999);
        expect(response.status).toBe(206);
        expect(response.headers.get("retry-after")).toBe("1");
        const part = new Int16Array(await response.arrayBuffer());
        expect(part.length).toBe(48_000);
        const same = new Int16Array(whole.slice(from, from + 96_000).buffer);
        const furthest = part.reduce(
          (most, value, k) => Math.max(most, Math.abs(value - same[k]!)),
          0,
        );
        // A tenth of the tone's height: a part 1 ms out of place differs by all of it.
        expect(furthest).toBeLessThan(1300);
      }
      // Past the end there is nothing to hear.
      expect((await (await read(9_600_000, 9_695_999)).bytes()).length).toBe(0);
      expect((await making.request(url)).status).toBe(202);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  20_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe")).each([
  ["Matroska recording", "recording.mkv", ["-c:a", "pcm_s24le"], 404],
  [
    "fragmented MP4",
    "recording.mp4",
    ["-c:a", "aac", "-movflags", "frag_keyframe"],
    200,
  ],
] as const)(
  "an H.264 %s reaches the footage pipeline as an MP4 copy on its own clock, its file untouched",
  async (_kind, name, wrapping, direct) => {
    const fixture = await projectFixture();
    const routes = createMediaRoutes(fixture.store);
    fixture.app.route("/api/cutroom", routes);
    try {
      const project = await fixture.store.create({ name: "Recording" });
      const source = join(project.path, name);
      await ffmpeg([
        "-itsoffset",
        "0.5",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=60:duration=2",
        "-f",
        "lavfi",
        "-i",
        "sine=sample_rate=48000:duration=2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-bf",
        "2",
        ...wrapping,
        source,
      ]);
      const original = await readFile(source);
      const base = `/projects/${project.id}/media`;
      expect(
        (await fixture.request(`${base}/source?path=${name}`)).status,
      ).toBe(direct);
      const copy = await ready(() =>
        fixture.request(`${base}/proxy?path=${name}`),
      );
      expect(copy.status).toBe(200);
      expect(copy.headers.get("content-type")).toBe("video/mp4");
      const bytes = new Uint8Array(await copy.arrayBuffer());
      const track = await readVideoTrack(
        async (start, end) => bytes.slice(start, end),
        bytes.length,
        { allowInitialDelay: true },
      );
      const probed = Bun.spawnSync([
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time",
        "-of",
        "csv=p=0",
        source,
      ]);
      const times = probed.stdout
        .toString()
        .trim()
        .split("\n")
        .map(Number)
        .sort((a, b) => a - b);
      expect(track.codec).toStartWith("avc1.");
      expect(times[0]).toBeGreaterThan(0);
      expect(
        track.shown.map((index) => track.samples[index]!.time.toFixed(3)),
      ).toEqual(times.map((time) => time.toFixed(3)));
      expect(await readFile(source)).toEqual(original);
      await symlink(source, join(project.path, ".hidden.mkv"));
      const hidden = await ready(() =>
        fixture.request(`${base}/proxy?path=.hidden.mkv`),
      );
      expect(hidden.status).toBe(404);
    } finally {
      await routes.dispose();
      await fixture.close();
    }
  },
  15000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "outside paths, linked caches, and playlist indirection cannot escape the project",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Media boundaries" });
      await writeFile(join(fixture.directory, "outside.wav"), "private");
      await symlink(
        join(fixture.directory, "outside.wav"),
        join(project.path, "link.wav"),
      );
      await expect(
        media.request(project, "../../outside.wav", "peaks"),
      ).rejects.toThrow("outside the project");
      await expect(media.request(project, "link.wav", "peaks")).rejects.toThrow(
        "Links outside",
      );
      await expect(
        media.request(project, "/etc/passwd", "peaks"),
      ).rejects.toThrow("project-relative");
      await writeFile(
        join(project.path, "list.m3u8"),
        "#EXTM3U\n#EXTINF:1,\n" + join(fixture.directory, "outside.wav"),
      );
      await media.request(project, "list.m3u8", "peaks");
      let result = await media.request(project, "list.m3u8", "peaks");
      const deadline = performance.now() + 5000;
      while (result.state.status === "running") {
        if (performance.now() > deadline)
          throw new Error("The playlist job did not fail.");
        await Bun.sleep(10);
        result = await media.request(project, "list.m3u8", "peaks");
      }
      expect(result.state.status).toBe("failed");
      expect(
        (await readdir(join(project.path, ".cutroom/cache"))).filter((name) =>
          name.startsWith(".media-"),
        ),
      ).toEqual([]);
      const other = await fixture.store.create({ name: "Linked cache" });
      await writeFile(join(other.path, "sample.wav"), "invalid media");
      await symlink(fixture.directory, join(other.path, ".cutroom"));
      await expect(media.request(other, "sample.wav", "peaks")).rejects.toThrow(
        "Links outside",
      );
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "media work shares a key, runs two workers, and cancels queued and running jobs before shutdown returns",
  async () => {
    const fixture = await projectFixture();
    const workerPath = join(fixture.directory, "controlled-worker.ts");
    const eventsPath = join(fixture.directory, "events.jsonl");
    await writeFile(
      workerPath,
      `
import { appendFile } from "node:fs/promises";
import {join} from "node:path";
const data = await Bun.stdin.json();
if(data.kind === "probe") {
 await Bun.write(join(data.directory,"probe.json"),JSON.stringify({channels:1}));
 console.log(JSON.stringify({type:"done"}));
} else {
 let cancelled=false;
 process.on("SIGTERM",()=>{cancelled=true;});
 await appendFile(${JSON.stringify(eventsPath)}, JSON.stringify({type:"start",source:data.source})+"\\n");
 while (!cancelled) await Bun.sleep(5);
 await appendFile(${JSON.stringify(eventsPath)}, JSON.stringify({type:"stop",source:data.source})+"\\n");
 console.log(JSON.stringify({type:"error",error:"cancelled"}));
}`,
    );
    const media = createMediaService({
      workerUrl: new URL(`file://${workerPath}`),
    });
    try {
      const project = await fixture.store.create({ name: "Media queue" });
      for (const name of ["one.wav", "two.wav", "three.wav"])
        await writeFile(join(project.path, name), "fixture");
      for (const name of ["one.wav", "two.wav", "three.wav"]) {
        let probe = await media.request(project, name, "probe");
        while (!probe.artifact) {
          await Bun.sleep(5);
          probe = await media.request(project, name, "probe");
        }
      }
      const [one, duplicate] = await Promise.all([
        media.request(project, "one.wav", "peaks"),
        media.request(project, "one.wav", "peaks"),
      ]);
      expect(one.key).toBe(duplicate.key);
      expect(one.state.status).toBe("running");
      await media.request(project, "two.wav", "peaks");
      const queued = await media.request(project, "three.wav", "peaks");
      expect(queued.state.status).toBe("queued");
      const deadline = performance.now() + 3000;
      while (true) {
        const events = await readFile(eventsPath, "utf8").catch(() => "");
        if (events.trim().split("\n").length === 2) break;
        if (performance.now() > deadline)
          throw new Error("Workers never started.");
        await Bun.sleep(5);
      }
      await media.dispose();
      const events = z
        .array(z.object({ type: z.string(), source: z.string() }))
        .parse(
          (await readFile(eventsPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      expect(events.filter((event) => event.type === "start")).toHaveLength(2);
      expect(events.filter((event) => event.type === "stop")).toHaveLength(2);
      expect(events.some((event) => event.source.endsWith("three.wav"))).toBe(
        false,
      );
      expect(
        (await readdir(join(project.path, ".cutroom/cache"))).filter((name) =>
          name.startsWith(".media-"),
        ),
      ).toEqual([]);
      await expect(media.request(project, "one.wav", "peaks")).rejects.toThrow(
        "shutting down",
      );
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  5000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "filmstrip count follows decoded video when audio is longer, and audio-only filmstrips fail without leaving cache files",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Unequal streams" });
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=160x90:rate=10:duration=0.1",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=4.1",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-c:a",
        "pcm_s16le",
        join(project.path, "long-audio.mkv"),
      ]);
      let result = await media.request(project, "long-audio.mkv", "filmstrip");
      const deadline = performance.now() + 5000;
      while (!result.artifact && result.state.status !== "failed") {
        if (performance.now() > deadline)
          throw new Error("The filmstrip did not finish.");
        await Bun.sleep(10);
        result = await media.request(project, "long-audio.mkv", "filmstrip");
      }
      expect(result.state.status).toBe("done");
      expect(result.metadata?.count).toBe(1);
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=duration=0.2",
        join(project.path, "audio.wav"),
      ]);
      let probe = await media.request(project, "audio.wav", "probe");
      while (!probe.artifact) {
        if (performance.now() > deadline)
          throw new Error("The audio probe did not finish.");
        await Bun.sleep(10);
        probe = await media.request(project, "audio.wav", "probe");
      }
      await expect(
        media.request(project, "audio.wav", "filmstrip"),
      ).rejects.toThrow("no video stream");
      expect(
        (await readdir(join(project.path, ".cutroom/cache"))).filter((name) =>
          name.startsWith(".media-"),
        ),
      ).toEqual([]);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "waveform extrema retain audible high frequencies before bucket reduction",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({
        name: "High-frequency waveform",
      });
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=6000:sample_rate=48000:duration=0.1",
        join(project.path, "tone.wav"),
      ]);
      let result = await media.request(project, "tone.wav", "peaks");
      const deadline = performance.now() + 5000;
      while (!result.artifact && result.state.status !== "failed") {
        if (performance.now() > deadline)
          throw new Error("The peaks did not finish.");
        await Bun.sleep(10);
        result = await media.request(project, "tone.wav", "peaks");
      }
      expect(result.state.status).toBe("done");
      const bytes = await readFile(result.artifact!);
      // The input sine has a known 1/8 full-scale amplitude, including at 6 kHz.
      expect(bytes.readInt16LE(bytes.readUInt32LE(40))).toBeLessThan(-4000);
      expect(bytes.readInt16LE(bytes.readUInt32LE(40) + 2)).toBeGreaterThan(
        4000,
      );
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
);

/** Dates every cached preview before the last day, whose previews are never evicted. */
async function agePreviews(project: Project) {
  const old = new Date(0);
  for (const folder of ["", "/probes"]) {
    const cache = join(project.path, `.cutroom/cache${folder}`);
    for (const name of await readdir(cache).catch(() => []))
      if (/^[a-f0-9]{64}$/.test(name))
        await utimes(join(cache, name), old, old);
  }
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "repeated file versions change every derived key and bound persisted artifacts after restart",
  async () => {
    const fixture = await projectFixture();
    let media = createMediaService({ cacheBytes: 1 });
    try {
      const project = await fixture.store.create({ name: "Replacement cache" });
      const path = join(project.path, "card.mkv");
      const keys = new Map<string, string>();
      for (const color of ["red", "blue", "green"]) {
        await ffmpeg([
          "-f",
          "lavfi",
          "-i",
          `color=${color}:size=160x90:rate=10:duration=0.2`,
          "-f",
          "lavfi",
          "-i",
          "sine=duration=0.2",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-c:a",
          "pcm_s16le",
          "-y",
          path,
        ]);
        // A new process must also prune older versions already on disk.
        await media.dispose();
        await agePreviews(project);
        media = createMediaService({ cacheBytes: 1 });
        for (const kind of [
          "probe",
          "peaks",
          "filmstrip",
          "scrub",
          "frame",
        ] as const) {
          const deadline = Date.now() + 5000;
          let result = await media.request(project, "card.mkv", kind);
          while (!result.artifact) {
            if (result.state.status === "failed" || Date.now() > deadline)
              throw new Error(`Could not prepare ${kind}`);
            await Bun.sleep(10);
            result = await media.request(project, "card.mkv", kind);
          }
          expect(result.key).not.toBe(keys.get(kind));
          keys.set(kind, result.key);
          expect((await media.request(project, "card.mkv", kind)).key).toBe(
            result.key,
          );
        }
        const cache = (
          await readdir(join(project.path, ".cutroom/cache"))
        ).filter((name) => /^[a-f0-9]{64}$/.test(name));
        expect(cache.sort()).toEqual(
          [...keys]
            .filter(([kind]) => kind !== "probe")
            .map(([, key]) => key)
            .sort(),
        );
        const probes = await readdir(
          join(project.path, ".cutroom/cache/probes"),
        );
        expect(probes.length).toBeLessThanOrEqual(3);
        expect(probes).toContain(keys.get("probe")!);
      }
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  15000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "previews past the limit leave a nearly full disk room, the least recently used first",
  async () => {
    const fixture = await projectFixture();
    let free = Infinity;
    const media = createMediaService({
      cacheBytes: 1,
      freeBytes: async () => free,
    });
    try {
      const project = await fixture.store.create({ name: "Full disk" });
      const cache = join(project.path, ".cutroom/cache");
      const make = async (path: string) => {
        await ffmpeg([
          ...["-f", "lavfi", "-i", "sine=duration=1"],
          join(project.path, path),
        ]);
        const deadline = performance.now() + 5000;
        for (;;) {
          const { artifact, key } = await media.request(project, path, "peaks");
          if (artifact) return key;
          if (performance.now() > deadline)
            throw new Error(`Could not prepare ${path}`);
          await Bun.sleep(10);
        }
      };
      const usedMinutesAgo = (key: string, minutes: number) => {
        const used = new Date(Date.now() - minutes * 60_000);
        return utimes(join(cache, key), used, used);
      };
      const first = await make("first.wav");
      const second = await make("second.wav");
      expect(await readdir(cache)).toContain(first);
      await usedMinutesAgo(first, 20);
      await usedMinutesAgo(second, 10);

      free = 5 * 2 ** 30 - 1;
      const third = await make("third.wav");
      const kept = await readdir(cache);
      expect(kept).not.toContain(first);
      expect(kept).toContain(second);
      expect(kept).toContain(third);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  20_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a project with many recordings keeps the previews it uses, whatever they take",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService({ cacheBytes: 1 });
    try {
      const project = await fixture.store.create({ name: "Many recordings" });
      const sources = Array.from({ length: 6 }, (_, i) => `take-${i}.mp4`);
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x90:rate=10:duration=1",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=1",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        join(project.path, sources[0]!),
      ]);
      for (const path of sources.slice(1))
        await copyFile(
          join(project.path, sources[0]!),
          join(project.path, path),
        );
      const kinds = ["peaks", "filmstrip"] as const;
      const deadline = performance.now() + 20_000;
      for (const path of sources)
        for (const kind of kinds)
          while (!(await media.request(project, path, kind)).artifact) {
            if (performance.now() > deadline)
              throw new Error(`Could not prepare ${kind} of ${path}`);
            await Bun.sleep(10);
          }
      for (const path of sources)
        for (const kind of kinds)
          expect(
            (await media.request(project, path, kind)).artifact,
          ).toBeDefined();
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "browsing keeps an editing proxy and evicts the least recently used thumbnail",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService({
      cacheBytes: 1,
      nvenc: async () => false,
    });
    try {
      const project = await fixture.store.create({ name: "Thumbnail cache" });
      const source = join(project.path, "edited.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=160x90:rate=10:duration=1",
        "-c:v",
        "libx265",
        "-preset",
        "ultrafast",
        "-x265-params",
        "log-level=error:pools=1:frame-threads=1",
        source,
      ]);
      const asset = async (path: string, kind: "proxy" | "thumbnail") => {
        const deadline = performance.now() + 5000;
        for (;;) {
          const result = await media.request(project, path, kind);
          if (result.artifact) return result.artifact;
          if (result.state.status === "failed")
            throw new Error(result.state.error);
          if (performance.now() > deadline)
            throw new Error(`Could not prepare ${kind}`);
          await Bun.sleep(15);
        }
      };
      const proxy = await asset("edited.mp4", "proxy");
      for (const path of ["a.mp4", "b.mp4", "c.mp4", "d.mp4"])
        await copyFile(source, join(project.path, path));
      const a = await asset("a.mp4", "thumbnail");
      const b = await asset("b.mp4", "thumbnail");
      await asset("c.mp4", "thumbnail");
      const old = new Date(0);
      await utimes(dirname(a), old, old);
      await utimes(dirname(b), old, old);
      expect(await asset("a.mp4", "thumbnail")).toBe(a);
      await asset("d.mp4", "thumbnail");
      expect(await Bun.file(proxy).exists()).toBe(true);
      expect(await Bun.file(a).exists()).toBe(true);
      expect(await Bun.file(b).exists()).toBe(false);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  15000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "request does not expose a newly cached thumbnail before cache eviction finishes",
  async () => {
    const fixture = await projectFixture();
    const workerPath = join(fixture.directory, "thumb-worker.ts");
    await writeFile(
      workerPath,
      `
import { join } from "node:path";
const task = await Bun.stdin.json();
if (task.kind === "probe") {
  await Bun.write(
    join(task.directory, "probe.json"),
    JSON.stringify({
      video: {
        width: 160,
        height: 90,
        pixelAspect: 1,
        fps: 10,
        duration: 1,
        codec: "h264",
        browserPlays: true,
        alpha: false,
        hdr: false,
      },
    }),
  );
} else if (task.kind === "thumbnail") {
  await Bun.write(join(task.directory, "frame.jpg"), "thumb");
}
console.log(JSON.stringify({ type: "done" }));
`,
    );
    const evictionStarted = Promise.withResolvers<string>();
    const releaseEviction = Promise.withResolvers<void>();
    let pauseEviction = false;
    const media = createMediaService({
      workerUrl: new URL(`file://${workerPath}`),
      cacheBytes: 1,
      removeDirectory: async (directory) => {
        if (pauseEviction && !directory.includes(".media-")) {
          pauseEviction = false;
          evictionStarted.resolve(directory);
          await releaseEviction.promise;
        }
        await rm(directory, { recursive: true, force: true });
      },
    });
    try {
      const project = await fixture.store.create({ name: "Eviction ordering" });
      for (const name of ["a.mp4", "b.mp4", "c.mp4"])
        await writeFile(join(project.path, name), name);
      const readyThumbnail = async (path: string) => {
        const deadline = performance.now() + 5000;
        for (;;) {
          const result = await media.request(project, path, "thumbnail");
          if (result.artifact) return result.artifact;
          if (result.state.status === "failed")
            throw new Error(result.state.error);
          if (performance.now() > deadline)
            throw new Error(`Could not prepare thumbnail for ${path}`);
          await Bun.sleep(5);
        }
      };
      const a = await readyThumbnail("a.mp4");
      await readyThumbnail("b.mp4");
      const old = new Date(0);
      await utimes(dirname(a), old, old);

      // Probe c.mp4 first so the thumbnail job starts immediately on the next request.
      const probeDeadline = performance.now() + 5000;
      let probe = await media.request(project, "c.mp4", "probe");
      while (!probe.artifact) {
        if (probe.state.status === "failed") throw new Error(probe.state.error);
        if (performance.now() > probeDeadline)
          throw new Error("Timed out waiting for c.mp4 probe");
        await Bun.sleep(5);
        probe = await media.request(project, "c.mp4", "probe");
      }

      pauseEviction = true;
      const started = await media.request(project, "c.mp4", "thumbnail");
      expect(started.artifact).toBeUndefined();

      // Wait until c.mp4 has been renamed into the cache and eviction of a.mp4 is paused mid-flight.
      const evictedDir = await Promise.race([
        evictionStarted.promise,
        Bun.sleep(5000).then(async () => {
          const { state } = await media.request(project, "c.mp4", "thumbnail");
          throw new Error(
            `Cache eviction did not start. The thumbnail: ${JSON.stringify(state)}`,
          );
        }),
      ]);
      expect(evictedDir).toBe(dirname(a));

      const midEviction = await media.request(project, "c.mp4", "thumbnail");
      expect(midEviction.artifact).toBeUndefined();
      expect(midEviction.state.status).toBe("running");
      expect(await Bun.file(a).exists()).toBe(true);

      releaseEviction.resolve();
      const c = await readyThumbnail("c.mp4");
      expect(await Bun.file(c).exists()).toBe(true);
      expect(await Bun.file(a).exists()).toBe(false);
    } finally {
      releaseEviction.resolve();
      await media.dispose();
      await fixture.close();
    }
  },
  10000,
);

/** Eight-bit frame numbers, from `first`, as black and white blocks along the top. */
async function numberedVideo(path: string, first: number) {
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30:duration=2",
    "-f",
    "lavfi",
    "-i",
    "nullsrc=size=8x1:rate=30:duration=2",
    "-filter_complex",
    `[1:v]format=gray,geq=lum='255*mod(floor((N+${first})/pow(2\\,X))\\,2)',scale=1280:36:flags=neighbor[bar];[0:v][bar]overlay=0:0,format=yuv420p`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    "30",
    "-threads",
    "1",
    "-y",
    path,
  ]);
}

/** Reads every frame's number back from its blocks. */
async function frameNumbers(path: string) {
  const child = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      "crop=iw:ih/80:0:ih/80,scale=8:1:flags=area,format=gray",
      "-f",
      "rawvideo",
      "-",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  await child.exited;
  return Array.from({ length: bytes.length / 8 }, (_, frame) =>
    Array.from(bytes.subarray(frame * 8, frame * 8 + 8)).reduce(
      (value, level, bit) => value | (level > 128 ? 1 << bit : 0),
      0,
    ),
  );
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "scrub proxies are small all-intra copies whose frame N is source frame N, remade when the source changes",
  async () => {
    const fixture = await projectFixture();
    const routes = createMediaRoutes(fixture.store);
    fixture.app.route("/api/cutroom", routes);
    try {
      const project = await fixture.store.create({ name: "Scrub proxies" });
      const source = join(project.path, "talk.mp4");
      await numberedVideo(source, 0);
      const url = `/projects/${project.id}/media/scrub?path=talk.mp4`;
      const first = PendingSchema.parse(
        await (await fixture.request(url)).json(),
      );
      const proxy = join(fixture.directory, "proxy.mp4");
      const response = await ready(() => fixture.request(url));
      expect(response.headers.get("content-type")).toBe("video/mp4");
      await writeFile(proxy, Buffer.from(await response.arrayBuffer()));
      const probe = Bun.spawnSync([
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate:frame=pict_type",
        "-of",
        "json",
        proxy,
      ]);
      const facts = z
        .object({
          streams: z.tuple([
            z.object({
              width: z.number(),
              height: z.number(),
              r_frame_rate: z.string(),
            }),
          ]),
          frames: z.array(z.object({ pict_type: z.string() })),
        })
        .parse(JSON.parse(probe.stdout.toString()));
      expect(facts.streams[0]).toEqual({
        width: 960,
        height: 540,
        r_frame_rate: "30/1",
      });
      expect(facts.frames).toHaveLength(60);
      expect(facts.frames.every(({ pict_type }) => pict_type === "I")).toBe(
        true,
      );
      const numbers = Array.from({ length: 60 }, (_, frame) => frame);
      expect(await frameNumbers(source)).toEqual(numbers);
      expect(await frameNumbers(proxy)).toEqual(numbers);

      await numberedVideo(source, 100);
      const changed = PendingSchema.parse(
        await (await fixture.request(url)).json(),
      );
      expect(changed.key).not.toBe(first.key);
      await writeFile(
        proxy,
        Buffer.from(
          await (await ready(() => fixture.request(url))).arrayBuffer(),
        ),
      );
      expect(await frameNumbers(proxy)).toEqual(
        numbers.map((frame) => frame + 100),
      );
    } finally {
      await routes.dispose();
      await fixture.close();
    }
  },
  30000,
);

test("footage, editing proxy and thumbnail routes stay inside the project's visible video files", async () => {
  const fixture = await projectFixture();
  fixture.app.route("/api/cutroom", createMediaRoutes(fixture.store));
  const server = Bun.serve({ port: 0, fetch: fixture.app.fetch });
  try {
    const project = await fixture.store.create({ name: "Pipeline reads" });
    const bytes = crypto.getRandomValues(new Uint8Array(4096));
    await writeFile(join(project.path, "clip.mp4"), bytes);
    await mkdir(join(project.path, "folder.mov"));
    await writeFile(join(project.path, "notes.txt"), "private");
    await writeFile(join(project.path, ".hidden.mp4"), "private");
    await symlink(
      join(project.path, ".hidden.mp4"),
      join(project.path, "hidden-link.mp4"),
    );
    await writeFile(join(fixture.directory, "outside.mp4"), "private");
    await symlink(
      join(fixture.directory, "outside.mp4"),
      join(project.path, "link.mp4"),
    );
    const url = (kind: string, path: string) =>
      `http://127.0.0.1:${server.port}/api/cutroom/projects/${project.id}/media/${kind}?path=${encodeURIComponent(path)}`;
    const ranged = await fetch(url("source", "clip.mp4"), {
      headers: { range: "bytes=100-199" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 100-199/4096");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(
      bytes.subarray(100, 200),
    );
    for (const path of [
      "notes.txt",
      ".hidden.mp4",
      "hidden-link.mp4",
      "link.mp4",
      "../../outside.mp4",
      "folder.mov",
      "missing.mp4",
    ]) {
      for (const kind of ["source", "editing-proxy", "thumbnail"]) {
        const response = await fetch(url(kind, path));
        expect(response.ok, `${kind}: ${path}`).toBe(false);
        expect(await response.text()).not.toContain("private");
      }
    }
  } finally {
    await server.stop(true);
    await fixture.close();
  }
});

/** 48 kHz mono 16-bit samples whose values name their own index, wrapping at 32768. */
function countingSamples(count: number) {
  return Buffer.from(
    Int16Array.from({ length: count }, (_, index) => index % 32768).buffer,
  );
}

async function audioArtifact(
  media: ReturnType<typeof createMediaService>,
  project: Project,
  path: string,
  kind: "pcm" | "peaks",
) {
  const deadline = performance.now() + 10000;
  while (true) {
    const result = await media.request(project, path, kind);
    if (result.artifact) return { key: result.key, file: result.artifact };
    if (result.state.status === "failed")
      throw new Error(`${path}: ${result.state.error}`);
    if (performance.now() > deadline)
      throw new Error(`The ${kind} job did not finish.`);
    await Bun.sleep(10);
  }
}

async function pcmOf(
  media: ReturnType<typeof createMediaService>,
  project: Project,
  path: string,
) {
  const { key, file } = await audioArtifact(media, project, path, "pcm");
  return { key, bytes: await readFile(file) };
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "the start and join of a temporary audio read match the finished recording",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Cold audio" });
      const picture = [
        "-f",
        "lavfi",
        "-i",
        "color=size=32x18:rate=10:duration=16",
      ];
      const sound = [
        "-f",
        "lavfi",
        "-i",
        "anoisesrc=color=pink:amplitude=0.4:duration=16:sample_rate=48000:seed=42",
      ];
      const shifted = ["-itsoffset", "4.25"];
      const clicks = [
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.8*eq(mod(n\\,12000)\\,4800):sample_rate=48000:d=16",
        "-c:v",
        "libvpx",
        "-g",
        "10",
        "-c:a",
        "aac",
      ];
      const mic = join(project.path, "mic.wav");
      await ffmpeg([
        ...sound,
        "-af",
        "asetnsamples=480,volume='pow(random(1),3)':eval=frame",
        mic,
      ]);
      const lateMic = (offset: string) => [
        ...picture,
        "-itsoffset",
        offset,
        "-i",
        mic,
        "-c:v",
        "libvpx",
        "-c:a",
        "aac",
      ];
      for (const [name, args] of [
        [
          "speech.webm",
          [...picture, ...sound, "-c:v", "libvpx", "-c:a", "libopus"],
        ],
        ["click.mkv", [...picture, ...clicks]],
        [
          "dropout.mkv",
          [
            ...picture,
            "-itsoffset",
            "0.253",
            ...clicks,
            "-af",
            "asetnsamples=480,aselect='not(between(n,50,51)+between(n,150,199))'",
          ],
        ],
        ["late-start.mkv", lateMic("12.253")],
        ["late.mkv", lateMic("0.253")],
        [
          "shifted.mov",
          [
            ...shifted,
            ...picture,
            ...shifted,
            ...sound,
            "-c:v",
            "libx264",
            "-c:a",
            "pcm_s16le",
            "-avoid_negative_ts",
            "disabled",
          ],
        ],
        ["voice.mp3", [...sound, "-ar", "44100"]],
        ["voice.wav", [...sound, "-ar", "44100"]],
      ] as const) {
        const path = join(project.path, name);
        await ffmpeg([...args, path]);
        const { bytes } = await pcmOf(media, project, name);
        if (name === "click.mkv") {
          // Two matching reads can both still include the AAC encoder's 1,024 samples.
          expect(bytes.readInt16LE(4800 * 2)).toBeGreaterThan(10000);
          const peaks = await audioArtifact(media, project, name, "peaks");
          const levels = await readLevels(peaks.file);
          expect(levels.peak(0.1, 0.102)).toBeGreaterThan(-12);
        }
        if (name === "late.mkv") {
          const peaks = await audioArtifact(media, project, name, "peaks");
          const levels = await readLevels(peaks.file);
          expect(levels.peak(0, 0.25)).toBeLessThan(-90);
          expect(levels.peak(0.26, 1)).toBeGreaterThan(-30);
          // Sync keeps the exact lead even between two waveform buckets.
          const match = await soundOffset(media, project, name, "mic.wav");
          expect(match.offset).toBe(0.253);
        }
        const distant = 12 * 48000 * 2;
        for (const start of [0, 524288, distant]) {
          const part = await decodeSoundPart(
            path,
            { start, length: 48000 },
            new AbortController().signal,
            { wav: false },
          );
          const reference = bytes.subarray(start, start + 48000);
          if (name === "dropout.mkv" && start === distant) {
            // After a dropout, a seek has only millisecond packet times.
            // Snapping to the original AAC cadence moved the click almost 8 ms.
            const click = (audio: Uint8Array) =>
              new Int16Array(
                audio.buffer,
                audio.byteOffset,
                audio.length / 2,
              ).findIndex((v) => v > 10000);
            const at = click(reference);
            expect(at).toBeGreaterThan(48);
            expect(Math.abs(click(part) - at)).toBeLessThanOrEqual(48);
            continue;
          }
          expect(
            Buffer.from(part).equals(reference),
            name + " at " + start,
          ).toBe(true);
        }
      }
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "scrub audio puts source sample k at byte 2k, on the media clock with any late sound padded as silence",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Scrub audio" });
      const seconds = 2;
      const counting = countingSamples(48000 * seconds);
      await writeFile(join(fixture.directory, "counting.raw"), counting);
      const raw = [
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "1",
        "-i",
        join(fixture.directory, "counting.raw"),
      ];
      const picture = [
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=320x180:rate=25:duration=${seconds + 1}`,
      ];
      const video = [
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
      ];
      await ffmpeg([
        ...raw,
        "-c:a",
        "pcm_s16le",
        join(project.path, "counting.wav"),
      ]);
      const wav = ["-i", join(project.path, "counting.wav")];
      const late = ["-itsoffset", "0.25", ...wav];
      const shifted = ["-itsoffset", "0.25", ...picture, ...late];
      const pcm = [...video, "-c:a", "pcm_s16le"];
      // An MPEG program stream starts its clock at 0.54 s and keeps DVD PCM's samples unchanged.
      // (CI's static FFmpeg 7.0.2 crashes on any transport stream, so MPEG-TS cannot stand in.)
      const ps = ["-c:v", "mpeg2video", "-c:a", "pcm_dvd", "-f", "vob"];
      for (const [name, args] of [
        // The sound a quarter second after the picture.
        ["late.mkv", [...picture, ...late, ...pcm]],
        ["late.mpg", [...picture, ...late, ...ps]],
        // Both a quarter second after timestamp zero, which MP4 plays from.
        ["shifted.mov", [...shifted, ...pcm, "-avoid_negative_ts", "disabled"]],
        // Both at the program stream's start, which is media time zero.
        ["together.mpg", [...picture, ...wav, ...ps]],
      ] as const)
        await ffmpeg([...args, join(project.path, name)]);

      const whole = await pcmOf(media, project, "counting.wav");
      expect(whole.bytes.length).toBe(counting.length);
      for (const k of [0, 1, 255, 32767, 32768, 47999, 48000, 95999])
        expect(whole.bytes.readInt16LE(2 * k)).toBe(k % 32768);
      expect(whole.bytes.equals(counting)).toBe(true);

      for (const [path, lead] of [
        ["late.mkv", 12000],
        ["late.mpg", 12000],
        ["shifted.mov", 12000],
        ["together.mpg", 0],
      ] as const) {
        const { bytes } = await pcmOf(media, project, path);
        expect(bytes.length, path).toBe(2 * (lead + counting.length / 2));
        // Source sample 0 is silent too; sample 1 is the first that sounds.
        const first = Int16Array.from({ length: bytes.length / 2 }, (_, k) =>
          bytes.readInt16LE(2 * k),
        ).findIndex((sample) => sample !== 0);
        expect(first, path).toBe(lead + 1);
        expect(bytes.subarray(2 * lead).equals(counting), path).toBe(true);
      }

      await ffmpeg([...picture, ...video, join(project.path, "silent.mp4")]);
      await media.request(project, "silent.mp4", "probe");
      let refused: unknown;
      const deadline = performance.now() + 5000;
      while (!refused && performance.now() < deadline) {
        refused = await media.request(project, "silent.mp4", "pcm").then(
          () => undefined,
          (error: unknown) => error,
        );
        await Bun.sleep(10);
      }
      expect(String(refused)).toContain("no audio stream");
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "the scrub audio route serves byte ranges in either direction from the project's own media",
  async () => {
    const fixture = await projectFixture();
    const routes = createMediaRoutes(fixture.store);
    fixture.app.route("/api/cutroom", routes);
    const server = Bun.serve({ port: 0, fetch: fixture.app.fetch });
    try {
      const project = await fixture.store.create({ name: "Scrub ranges" });
      const counting = countingSamples(48000);
      await writeFile(join(fixture.directory, "counting.raw"), counting);
      await ffmpeg([
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "1",
        "-i",
        join(fixture.directory, "counting.raw"),
        "-c:a",
        "pcm_s16le",
        join(project.path, "voice.wav"),
      ]);
      await writeFile(join(fixture.directory, "outside.wav"), "private");
      await symlink(
        join(fixture.directory, "outside.wav"),
        join(project.path, "link.wav"),
      );
      // The listing's file version, as a scrub plan segment carries it.
      const version = fileFingerprint(
        "voice.wav",
        await stat(join(project.path, "voice.wav")),
      );
      const url = (path: string) =>
        `http://127.0.0.1:${server.port}/api/cutroom/projects/${project.id}/media/pcm?path=${encodeURIComponent(path)}&v=${encodeURIComponent(version)}`;
      const read = (range: string) =>
        fetch(url("voice.wav"), { headers: { range } });

      expect((await fetch(url("voice.wav"))).status).toBe(202);
      const whole = await ready(() => fetch(url("voice.wav")));
      expect(whole.status).toBe(200);
      expect(whole.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(Buffer.from(await whole.arrayBuffer()).equals(counting)).toBe(
        true,
      );

      const size = counting.length;
      const sample = (k: number) => `bytes=${2 * k}-${2 * k + 1}`;
      for (const [range, first, end] of [
        [sample(0), 0, 2],
        [sample(1000), 2000, 2002],
        [sample(47999), size - 2, size],
        ["bytes=-2", size - 2, size],
        [`bytes=${size - 4}-`, size - 4, size],
        // A read past the end stops at it.
        [`bytes=${size - 2}-${size + 1000}`, size - 2, size],
      ] as const) {
        const response = await read(range);
        expect(response.status, range).toBe(206);
        expect(response.headers.get("content-range"), range).toBe(
          `bytes ${first}-${end - 1}/${size}`,
        );
        expect(
          Buffer.from(await response.arrayBuffer()).equals(
            counting.subarray(first, end),
          ),
          range,
        ).toBe(true);
      }
      // Reverse playback reads chunks from the end towards the start.
      const chunk = 2 * 4096;
      const chunks: Buffer[] = [];
      for (let end = size; end > 0; end -= chunk) {
        const first = Math.max(0, end - chunk);
        const response = await read(`bytes=${first}-${end - 1}`);
        expect(response.status).toBe(206);
        chunks.unshift(Buffer.from(await response.arrayBuffer()));
      }
      expect(Buffer.concat(chunks).equals(counting)).toBe(true);

      for (const range of [
        `bytes=${size}-`,
        `bytes=${size + 100}-${size + 200}`,
      ])
        expect((await read(range)).status, range).toBe(416);

      for (const path of [
        "../../outside.wav",
        "link.wav",
        "/etc/passwd",
        "missing.wav",
      ]) {
        const response = await fetch(url(path));
        expect(response.ok, path).toBe(false);
        expect(await response.text()).not.toContain("private");
      }
    } finally {
      await server.stop(true);
      await routes.dispose();
      await fixture.close();
    }
  },
  30000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "scrub audio is cached by source fingerprint and evicted with the other media artifacts",
  async () => {
    const fixture = await projectFixture();
    let media = createMediaService({ cacheBytes: 1 });
    try {
      const project = await fixture.store.create({ name: "Scrub cache" });
      await writeFile(
        join(fixture.directory, "counting.raw"),
        countingSamples(4800),
      );
      for (const name of ["a.wav", "b.wav"])
        await ffmpeg([
          "-f",
          "s16le",
          "-ar",
          "48000",
          "-ac",
          "1",
          "-i",
          join(fixture.directory, "counting.raw"),
          "-c:a",
          "pcm_s16le",
          join(project.path, name),
        ]);
      const first = await pcmOf(media, project, "a.wav");
      const entry = join(project.path, ".cutroom/cache", first.key);

      // A hit is answered from disk, even by a service that cannot start a worker.
      await media.dispose();
      media = createMediaService({
        cacheBytes: 1,
        workerUrl: new URL("file:///missing-worker.ts"),
      });
      const hit = await media.request(project, "a.wav", "pcm");
      expect(hit.key).toBe(first.key);
      expect(hit.state.status).toBe("done");
      expect(await readFile(hit.artifact!)).toEqual(first.bytes);

      // Changing the source is a miss under a new key.
      await utimes(
        join(project.path, "a.wav"),
        new Date(),
        new Date(Date.now() + 1000),
      );
      const changed = await media.request(project, "a.wav", "pcm");
      expect(changed.artifact).toBeUndefined();
      expect(changed.key).not.toBe(first.key);
      await media.dispose();

      // Newer artifacts push the oldest entries out, the PCM file with them.
      await agePreviews(project);
      media = createMediaService({ cacheBytes: 1 });
      await pcmOf(media, project, "b.wav");
      await pcmOf(media, project, "a.wav");
      expect(await readdir(entry).catch(() => null)).toBeNull();
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a video's sound copy keeps every sample on the source's clock: AAC and MP3 in M4A, PCM in WAV",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Sound copy" });
      const picture = ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:d=3"];
      const sine = ["-f", "lavfi", "-i", "sine=f=440:d=3"];
      const late = ["-itsoffset", "0.25", ...sine];
      const h264 = ["-c:v", "libx264", "-preset", "ultrafast"];
      const aac = [...h264, "-c:a", "aac"];
      const mkv = [
        ...picture,
        ...["-f", "lavfi", "-i", "sine=f=440:r=48000:d=3"],
        ...h264,
        ...["-ac", "2", "-c:a", "pcm_s24le"],
      ];
      for (const [name, args] of [
        // The sound a quarter second after the picture, with AAC's priming trimmed by an edit list.
        ["late.mp4", [...picture, ...late, ...aac]],
        ["mp3.mp4", [...picture, ...sine, ...h264, "-c:a", "libmp3lame"]],
        ["camera.mov", [...picture, ...sine, ...h264, "-c:a", "pcm_s24le"]],
        ["camera.mkv", mkv],
        [
          "jitter.mkv",
          [
            ...mkv,
            "-af",
            "asetnsamples=n=480,asetpts='PTS+mod(N/480,5)*0.001*SR'",
          ],
        ],
        [
          "dropouts.mkv",
          [
            ...mkv,
            "-af",
            "asetnsamples=n=480,aselect='not(between(n,50,51)+between(n,150,199))'",
          ],
        ],
        ["late.mkv", [...picture, ...late, ...aac]],
        ["compressed.mkv", [...picture, ...sine, ...aac]],
        // Not copied: a second sound track, PCM that starts late (WAV has no start time) and
        // big-endian PCM (WAV is little-endian).
        ["offset.mkv", [...picture, ...late, ...h264, "-c:a", "pcm_s24le"]],
        [
          "two.mp4",
          [
            ...picture,
            ...sine,
            ...sine,
            ...["-map", "0", "-map", "1", "-map", "2"],
            ...aac,
          ],
        ],
        ["late.mov", [...picture, ...late, ...h264, "-c:a", "pcm_s16le"]],
        ["twos.mov", [...picture, ...sine, ...h264, "-c:a", "pcm_s16be"]],
      ] as const)
        await ffmpeg([...args, join(project.path, name)]);

      const read = async (args: string[]) => {
        const child = Bun.spawn(args, { stderr: "ignore" });
        return Buffer.from(await new Response(child.stdout).arrayBuffer());
      };
      const packets = (path: string) =>
        read([
          ...["ffprobe", "-v", "error", "-select_streams", "a:0"],
          ...["-show_entries", "stream=start_time:packet=pts,duration,size"],
          ...["-of", "json", path],
        ]).then((bytes) => JSON.parse(bytes.toString()));
      const samples = (path: string) =>
        read([
          ...["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0"],
          ...["-c:a", "copy", "-f", "data", "-"],
        ]);
      const copyOf = async (path: string) => {
        const deadline = performance.now() + 10000;
        while (performance.now() < deadline) {
          const copy = (await media.sound(project, path))?.artifact;
          if (copy) return copy;
          await Bun.sleep(10);
        }
        throw new Error(`${path}: no sound copy.`);
      };
      const source = await packets(join(project.path, "late.mp4"));
      expect(source.streams[0].start_time).not.toBe("0.000000");
      expect(await packets(await copyOf("late.mp4"))).toEqual(source);
      expect(await packets(await copyOf("mp3.mp4"))).toEqual(
        await packets(join(project.path, "mp3.mp4")),
      );
      // Matroska rounds packet times to the millisecond.
      const times = async (path: string) =>
        (
          await read([
            ...["ffprobe", "-v", "error", "-select_streams", "a:0"],
            ...[
              "-show_entries",
              "packet=pts_time,size",
              "-of",
              "csv=p=0",
              path,
            ],
          ])
        )
          .toString()
          .trim()
          .split("\n")
          .map((line) => line.split(",").map(Number));
      for (const name of ["late.mkv", "compressed.mkv"]) {
        const recorded = await times(join(project.path, name));
        const copied = await times(await copyOf(name));
        expect(copied.map(([, size]) => size)).toEqual(
          recorded.map(([, size]) => size),
        );
        expect(
          copied.filter(
            ([time], packet) => Math.abs(time! - recorded[packet]![0]!) > 0.001,
          ),
        ).toEqual([]);
      }

      const wav = await copyOf("camera.mov");
      expect(await Bun.file(wav).slice(0, 4).text()).toBe("RIFF");
      const pcm = await samples(join(project.path, "camera.mov"));
      expect(pcm.length).toBe(3 * 44100 * 3);
      expect((await samples(wav)).equals(pcm)).toBe(true);

      const recording = await samples(join(project.path, "camera.mkv"));
      expect(recording.length).toBe(3 * 48000 * 2 * 3);
      const sound = await copyOf("camera.mkv");
      expect(await Bun.file(sound).slice(0, 4).text()).toBe("RIFF");
      expect(await samples(sound)).toEqual(recording);

      // Two missing packets and a half-second dropout must leave silence, not move later speech.
      const at = (packet: number) => packet * 480 * 2 * 3;
      const expected = Buffer.from(recording);
      expected.fill(0, at(50), at(52));
      expected.fill(0, at(150), at(200));
      const preview = await samples(await copyOf("dropouts.mkv"));
      expect(preview.length).toBe(recording.length);
      expect(preview.equals(expected)).toBe(true);

      // Scrubbing and the waveform must show the same two gaps as Play.
      const scrub = await pcmOf(media, project, "dropouts.mkv");
      expect(scrub.bytes.length).toBe(3 * 48000 * 2);
      expect(
        await decodeSoundPart(
          join(project.path, "dropouts.mkv"),
          { start: 0, length: scrub.bytes.length },
          new AbortController().signal,
          { wav: (await media.soundFormat(project, "dropouts.mkv")) === "wav" },
        ),
      ).toEqual(new Uint8Array(scrub.bytes));
      const peaks = await audioArtifact(
        media,
        project,
        "dropouts.mkv",
        "peaks",
      );
      const levels = await readLevels(peaks.file);
      expect(levels.peak(0.5, 0.52)).toBeLessThan(-90);
      expect(levels.peak(1.5, 2)).toBeLessThan(-90);
      expect(levels.peak(2, 2.01)).toBeGreaterThan(-30);

      // Start the same mic half a second after the camera. Copying packets
      // alone plays straight through both dropouts in Chromium.
      const delayed = "late-dropouts.mkv";
      await ffmpeg([
        ...picture,
        ...["-itsoffset", "0.5", "-i", join(project.path, "dropouts.mkv")],
        ...["-map", "0:v", "-map", "1:a", ...h264, "-c:a", "copy"],
        join(project.path, delayed),
      ]);
      const movie = await media.playbackCopy(project, delayed);
      expect(
        (await samples(movie!)).equals(
          Buffer.concat([Buffer.alloc(at(50)), expected]),
        ),
      ).toBe(true);
      const lateScrub = await pcmOf(media, project, delayed);
      expect(
        lateScrub.bytes.equals(
          Buffer.concat([Buffer.alloc(48000), scrub.bytes]),
        ),
      ).toBe(true);
      const part = await decodeSoundPart(
        join(project.path, delayed),
        { start: 92_000, length: 12_000 },
        new AbortController().signal,
        { wav: false },
      );
      expect(lateScrub.bytes.subarray(92_000, 104_000).equals(part)).toBe(true);
      const lateLevels = await readLevels(
        (await audioArtifact(media, project, delayed, "peaks")).file,
      );
      expect(lateLevels.peak(1, 1.02)).toBeLessThan(-90);
      expect(lateLevels.peak(2, 2.5)).toBeLessThan(-90);
      expect(lateLevels.peak(2.5, 2.51)).toBeGreaterThan(-30);

      // Uneven packet times alone must not add silence or discard real samples.
      expect(
        (await samples(await copyOf("jitter.mkv"))).equals(recording),
      ).toBe(true);

      for (const path of ["offset.mkv", "two.mp4", "late.mov", "twos.mov"]) {
        while (!(await media.request(project, path, "probe")).artifact)
          await Bun.sleep(10);
        await expect(
          media.request(project, path, "sound"),
          path,
        ).rejects.toThrow("no sound to copy");
      }
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a project moved while its media is read does not come back at its old path",
  async () => {
    const fixture = await projectFixture();
    const reading = join(fixture.directory, "reading");
    const moved = join(fixture.directory, "moved");
    const ffprobe = join(fixture.directory, "ffprobe");
    await writeFile(
      ffprobe,
      `#!/bin/sh
facts=$("${Bun.which("ffprobe")}" "$@")
touch "${reading}"
while [ ! -e "${moved}" ]; do sleep 0.02; done
printf '%s' "$facts"
`,
      { mode: 0o755 },
    );
    const worker = join(fixture.directory, "worker.ts");
    await writeFile(
      worker,
      `const task = { ...(await Bun.stdin.json()), header: undefined, ffprobe: ${JSON.stringify(ffprobe)} };
const child = Bun.spawn(
  [process.execPath, ${JSON.stringify(join(import.meta.dir, "../src/server/media/worker.ts"))}],
  { stdin: new Blob([JSON.stringify(task)]), stdout: "inherit", stderr: "inherit" },
);
process.exit(await child.exited);
`,
    );
    const media = createMediaService({ workerUrl: Bun.pathToFileURL(worker) });
    try {
      const project = await fixture.store.create({ name: "Moved" });
      await ffmpeg([
        ...["-f", "lavfi", "-i", "sine=duration=1"],
        join(project.path, "voice.wav"),
      ]);
      await media.request(project, "voice.wav", "probe");
      while (!(await Bun.file(reading).exists())) await Bun.sleep(5);
      await rename(project.path, moved);
      const deadline = performance.now() + 1000;
      while (performance.now() < deadline) {
        await expect(stat(project.path)).rejects.toThrow("ENOENT");
        await Bun.sleep(5);
      }
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  10_000,
);
