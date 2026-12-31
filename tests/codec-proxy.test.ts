import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { collectRenderMedia } from "@hyperframes/producer";
import {
  getProxyCachePath,
  resolveProxy,
} from "@hyperframes/studio-server/proxy-transcoder";
import { Hono } from "hono";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { allowsLocalRequest } from "../src/server/localAccess";
import { startMediaWorker } from "../src/server/media/process";
import { MediaProbeSchema, PiecesSchema } from "../src/server/media/protocol";
import { createMediaRoutes } from "../src/server/media/routes";
import { createMediaService } from "../src/server/media/service";
import { createReviewService } from "../src/server/projects/review";
import { createProjectRoutes } from "../src/server/projects/routes";
import { createProjectStore } from "../src/server/projects/store";
import { HttpError } from "../src/shared/errors";
import { MediaListSchema } from "../src/shared/project";
import { projectFixture } from "./project-fixture";

const tools = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

/**
 * Video whose frames carry their own number in sixteen blocks along the top, white for 1, with a
 * tone: by default two seconds of 1280x720. ProRes in MOV is a codec no browser decodes; H.264 in
 * MP4 is one every browser does. A Matroska file keeps millisecond times, and `start` moves its
 * clock, as a recording cut from a longer one starts later.
 */
async function numbered(
  path: string,
  codec: "prores" | "h264",
  { seconds = 2, size = "1280x720", start = 0, pixels = "yuv420p" } = {},
) {
  const encoder =
    codec === "prores"
      ? ["-c:v", "prores_ks", "-profile:v", "1"]
      : ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", pixels];
  const sound =
    path.endsWith(".mkv") || codec === "h264"
      ? ["-c:a", "aac"]
      : ["-c:a", "pcm_s16le"];
  const [width, height] = size.split("x");
  const child = Bun.spawn(
    [
      ...["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i"],
      `testsrc2=size=${size}:rate=30000/1001:duration=${seconds}`,
      ...["-f", "lavfi", "-i"],
      `nullsrc=size=16x1:rate=30000/1001:duration=${seconds}`,
      ...["-f", "lavfi", "-i", `sine=duration=${seconds}`],
      "-filter_complex",
      `[1:v]format=gray,geq=lum='255*mod(floor(N/pow(2\\,X))\\,2)',scale=${width}:${Number(height) / 20}:flags=neighbor[bar];[0:v][bar]overlay=0:0,format=yuv422p10le`,
      ...["-map", "2:a", ...encoder, ...sound, "-shortest"],
      ...(start ? ["-output_ts_offset", String(start)] : []),
      path,
    ],
    { stderr: "pipe" },
  );
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(errors);
}

/** Every frame's number, read back from its blocks, and its presentation time. */
async function frames(path: string) {
  const decode = Bun.spawn(
    [
      ...["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0"],
      ...["-fps_mode", "passthrough", "-vf"],
      "crop=iw:ih/80:0:ih/80,scale=16:1:flags=area,format=gray",
      ...["-f", "rawvideo", "-"],
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const bytes = new Uint8Array(await new Response(decode.stdout).arrayBuffer());
  const times = Bun.spawnSync([
    ...["ffprobe", "-v", "error", "-select_streams", "v:0"],
    ...["-show_entries", "frame=pts_time", "-of", "csv=p=0", path],
  ]);
  return {
    numbers: Array.from({ length: bytes.length / 16 }, (_, frame) =>
      Array.from(bytes.subarray(frame * 16, frame * 16 + 16)).reduce(
        (value, level, bit) => value | (level > 128 ? 1 << bit : 0),
        0,
      ),
    ),
    times: times.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => Number(line.split(",")[0])),
  };
}

async function ready(request: () => Promise<Response> | Response) {
  const deadline = performance.now() + 30_000;
  for (;;) {
    const response = await request();
    if (response.status !== 202) return response;
    if (performance.now() > deadline)
      throw new Error("The editing proxy was not made in time.");
    await Bun.sleep(50);
  }
}

test.skipIf(!tools)(
  "a see-through copy of an untagged HD clip keeps its colours, detail and soft edges",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "see-through-copy-"));
    const run = (...args: string[]) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync(args);
      if (exitCode !== 0) throw new Error(stderr.toString());
      return stdout;
    };
    // The picture as BT.709 numbers, which untagged HD footage means.
    const pixels = (path: string, decoder: string[]) =>
      run(
        ...["ffmpeg", "-v", "error", ...decoder, "-i", path],
        ...["-vf", "select=eq(n\\,20),format=yuva420p", "-frames:v", "1"],
        ...["-f", "rawvideo", "-"],
      );
    try {
      const source = join(directory, "overlay.mov");
      run(
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        "mandelbrot=s=1280x720:r=30,scale=out_color_matrix=bt709:out_range=tv,format=yuv444p10le",
        ...["-f", "lavfi", "-i"],
        "gradients=s=1280x720:r=30:speed=0.02:c0=black:c1=white,format=gray10le",
        ...["-filter_complex"],
        "[0][1]alphamerge,format=yuva444p10le,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown",
        ...["-t", "1", "-c:v", "prores_ks", "-profile:v", "4", source],
      );
      const copy = await resolveProxy(directory, source, "vp8");
      expect(
        run(
          ...["ffprobe", "-v", "error", "-of", "csv=p=0", "-show_entries"],
          ...["stream=color_space,color_transfer,color_primaries", copy],
        )
          .toString()
          .trim(),
      ).toBe("bt709,bt709,bt709");
      const before = pixels(source, []);
      const after = pixels(copy, ["-c:v", "libvpx"]);
      const luma = 1280 * 720;
      const planes = {
        brightness: [0, luma],
        colour: [luma, luma * 1.5],
        transparency: [luma * 1.5, luma * 2.5],
      };
      for (const [name, [from, to]] of Object.entries(planes)) {
        let off = 0;
        for (let at = from!; at < to!; at++)
          off += Math.abs(before[at]! - after[at]!);
        expect(off / (to! - from!), name).toBeLessThan(1);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "the Source Viewer can read a warm alpha proxy while the cache is over budget",
  async () => {
    const fixture = await projectFixture();
    const api = createHyperframesApi(fixture.store, fixture.review);
    fixture.app.route("/api", api);
    const limit = process.env.HYPERFRAMES_PROXY_CACHE_MAX_BYTES;
    const interval = process.env.HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS;
    process.env.HYPERFRAMES_PROXY_CACHE_MAX_BYTES = "100";
    process.env.HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS = "1";
    try {
      const project = await fixture.store.create({
        name: "Cached alpha proxy",
      });
      const source = join(project.path, "alpha.mov");
      const made = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=red@0.65:s=320x288:r=12:d=2,format=rgba",
        "-threads",
        "1",
        "-c:v",
        "prores_ks",
        "-profile:v",
        "4",
        "-pix_fmt",
        "yuva444p10le",
        source,
      ]);
      if (made.exitCode !== 0) throw new Error(made.stderr.toString());
      const redirect = await fixture.app.request(
        `/api/projects/${project.id}/isolated-preview?source=alpha.mov`,
      );
      expect(redirect.status).toBe(302);
      const asset = redirect.headers.get("location")!;
      const head = () => fixture.app.request(asset, { method: "HEAD" });
      expect((await head()).status).toBe(202);
      // A copy just made is kept for a minute or until it is read, so finish making it first.
      await resolveProxy(project.path, source, "vp8");
      const warm = await ready(head);
      expect(warm.status).toBe(200);
      expect(warm.body).toBeNull();
      const cachePath = await getProxyCachePath(project.path, source, "vp8");
      const bytes = await Bun.file(cachePath).bytes();
      expect(bytes.byteLength).toBeGreaterThan(100);
      expect(warm.headers.get("content-length")).toBe(String(bytes.byteLength));

      const range = await fixture.app.request(asset, {
        headers: { range: "bytes=0-31" },
      });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-type")).toBe("video/webm");
      expect(range.headers.get("content-range")).toBe(
        `bytes 0-31/${bytes.byteLength}`,
      );
      expect(await range.bytes()).toEqual(bytes.subarray(0, 32));
      const invalid = await fixture.app.request(asset, {
        headers: { range: `bytes=${bytes.byteLength}-` },
      });
      expect(invalid.status).toBe(416);

      // Keep the response open with more bytes than the stream buffers before a read.
      await truncate(cachePath, 8 * 1024 * 1024);
      const open = await fixture.app.request(asset);
      expect(open.status).toBe(200);
      const reader = open.body!.getReader();
      const other = () =>
        fixture.app.request(`${asset}&hf-proxy-box=256x256`, {
          method: "HEAD",
        });
      try {
        const start = await reader.read();
        expect(start.value?.subarray(0, 32)).toEqual(bytes.subarray(0, 32));
        expect((await ready(other)).status).toBe(200);
        expect(await Bun.file(cachePath).exists()).toBe(true);
      } finally {
        await reader.cancel();
      }
      // A later sweep can evict the entry once its response has closed.
      for (
        let attempt = 0;
        attempt < 50 && (await Bun.file(cachePath).exists());
        attempt++
      ) {
        await Bun.sleep(5);
        expect((await other()).status).toBe(200);
      }
      expect(await Bun.file(cachePath).exists()).toBe(false);
    } finally {
      if (limit === undefined)
        delete process.env.HYPERFRAMES_PROXY_CACHE_MAX_BYTES;
      else process.env.HYPERFRAMES_PROXY_CACHE_MAX_BYTES = limit;
      if (interval === undefined)
        delete process.env.HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS;
      else process.env.HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS = interval;
      await api.dispose();
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!tools)(
  "a video the browser cannot decode gets an H.264 editing proxy with every frame at its source time, tagged as Chrome draws the source; one it plays gets none",
  async () => {
    const fixture = await projectFixture();
    // CI has no GPU; the same recipe encodes with libx264.
    const routes = createMediaRoutes(
      fixture.store,
      createMediaService({ nvenc: async () => false }),
    );
    fixture.app.route("/api/cutroom", routes);
    try {
      const project = await fixture.store.create({ name: "Editing proxies" });
      const source = join(project.path, "camera.mov");
      await numbered(source, "prores");
      await numbered(join(project.path, "screen.mp4"), "h264");
      const proxyOf = (path: string) => () =>
        fixture.request(`/projects/${project.id}/media/proxy?path=${path}`);

      const response = await ready(proxyOf("camera.mov"));
      expect(response.headers.get("content-type")).toBe("video/mp4");
      const proxy = join(fixture.directory, "proxy.mp4");
      await writeFile(proxy, Buffer.from(await response.arrayBuffer()));
      const streams = z
        .object({
          streams: z.array(
            z.object({
              codec_name: z.string(),
              width: z.number().optional(),
              height: z.number().optional(),
              color_space: z.string().optional(),
              color_primaries: z.string().optional(),
              color_transfer: z.string().optional(),
            }),
          ),
        })
        .parse(
          JSON.parse(
            Bun.spawnSync([
              ...["ffprobe", "-v", "error", "-show_entries"],
              "stream=codec_name,width,height,color_space,color_primaries,color_transfer",
              ...["-of", "json", proxy],
            ]).stdout.toString(),
          ),
        ).streams;
      // Chrome guesses BT.709 for an untagged 720-line source and draws the proxy's tags.
      expect(streams).toEqual([
        {
          codec_name: "h264",
          width: 1280,
          height: 720,
          color_space: "bt709",
          color_primaries: "bt709",
          color_transfer: "bt709",
        },
        { codec_name: "aac" },
      ]);
      // The preview's frame N must be the source's frame N, which export reads, at its time.
      const original = await frames(source);
      expect(original.numbers).toHaveLength(59);
      expect(original.numbers).toEqual(original.numbers.map((_, at) => at));
      expect(await frames(proxy)).toEqual(original);

      // A browser plays H.264 only in the containers and pixel format it knows.
      await numbered(join(project.path, "avchd.m2ts"), "h264");
      await numbered(join(project.path, "sony.mp4"), "h264", {
        pixels: "yuv422p10le",
      });
      for (const path of ["avchd.m2ts", "sony.mp4"]) {
        const made = await ready(proxyOf(path));
        expect([made.status, made.ok || (await made.text())]).toEqual([
          200,
          true,
        ]);
        const copy = join(fixture.directory, `${path}.mp4`);
        await writeFile(copy, Buffer.from(await made.arrayBuffer()));
        expect((await frames(copy)).numbers).toEqual(original.numbers);
      }
      // The browser plays this one itself, so nothing is made for it.
      expect((await ready(proxyOf("screen.mp4"))).status).toBe(422);
    } finally {
      await routes.dispose();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "dragging across a recording shows each picture at its own time",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    try {
      const project = await fixture.store.create({ name: "Scrub times" });
      const recording = join(project.path, "recording.mkv");
      // Its AAC sound starts with priming before zero, where FFmpeg 7 and older start the file.
      await numbered(recording, "h264");
      const deadline = performance.now() + 30_000;
      let copy: string | undefined;
      while (!copy) {
        const { artifact, state } = await media.request(
          project,
          "recording.mkv",
          "scrub",
        );
        if (state.status === "failed") throw new Error(state.error);
        if (performance.now() > deadline)
          throw new Error("The scrub proxy was not made in time.");
        copy = artifact;
        if (!copy) await Bun.sleep(20);
      }
      const source = await frames(recording);
      const made = await frames(copy);
      expect(made.numbers).toEqual(source.numbers);
      expect(
        made.times.filter(
          (time, frame) => Math.abs(time - source.times[frame]!) > 0.001,
        ),
      ).toEqual([]);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "footage prepared on the GPU keeps every frame, its time and which way up it is, whatever the GPU cannot decode",
  async () => {
    const fixture = await projectFixture();
    // Where there is no NVIDIA GPU, as on CI, each of these falls back to the processor.
    const media = createMediaService({ nvenc: async () => true });
    try {
      const project = await fixture.store.create({ name: "GPU copies" });
      const make = async (path: string, args: string[]) => {
        const made = Bun.spawnSync([
          ...["ffmpeg", "-v", "error", "-y", ...args],
          join(project.path, path),
        ]);
        expect(made.stderr.toString()).toBe("");
      };
      await numbered(join(project.path, "camera.mov"), "prores");
      const camera = join(project.path, "camera.mov");
      const hevc = [
        ...["-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast"],
        ...["-x265-params", "log-level=error"],
      ];
      await make("recording.mkv", ["-i", camera, ...hevc, "-c:a", "aac"]);
      await make("upright.mp4", ["-i", camera, ...hevc, "-an"]);
      await make("phone.mp4", [
        ...["-display_rotation", "90"],
        ...["-i", join(project.path, "upright.mp4"), "-c", "copy"],
      ]);
      const finished = async (path: string, kind: "proxy" | "scrub") => {
        const deadline = performance.now() + 30_000;
        for (;;) {
          const { artifact, state } = await media.request(project, path, kind);
          if (artifact) return artifact;
          if (state.status === "failed") throw new Error(state.error);
          if (performance.now() > deadline)
            throw new Error(`${path} was not prepared in time.`);
          await Bun.sleep(50);
        }
      };
      for (const path of ["camera.mov", "recording.mkv"]) {
        const source = await frames(join(project.path, path));
        for (const kind of ["proxy", "scrub"] as const) {
          const made = await frames(await finished(path, kind));
          expect(made.numbers).toEqual(source.numbers);
          expect(
            made.times.filter(
              (time, frame) => Math.abs(time - source.times[frame]!) > 0.001,
            ),
          ).toEqual([]);
        }
      }
      const size = (path: string) =>
        Bun.spawnSync([
          ...["ffprobe", "-v", "error", "-select_streams", "v:0"],
          ...["-show_entries", "stream=width,height:stream_side_data=rotation"],
          ...["-of", "csv=p=0", path],
        ])
          .stdout.toString()
          .trim();
      expect(size(await finished("phone.mp4", "proxy"))).toBe("720,1280");
      expect(size(await finished("phone.mp4", "scrub"))).toBe("540,960");
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!tools)(
  "a video above 1080p that plays by itself gets a 1080p editing proxy after other work, unlisted, and only with disk space to spare",
  async () => {
    const fixture = await projectFixture();
    let free = 2 ** 40;
    const media = createMediaService({
      nvenc: async () => false,
      freeBytes: async () => free,
    });
    try {
      const project = await fixture.store.create({ name: "Large footage" });
      const source = join(project.path, "large.mp4");
      await numbered(source, "h264", { size: "3840x2160" });
      await numbered(join(project.path, "camera.mov"), "prores");
      const until = async (done: () => Promise<boolean>) => {
        const deadline = performance.now() + 60_000;
        while (!(await done())) {
          if (performance.now() > deadline) throw new Error("It never ended.");
          await Bun.sleep(20);
        }
      };
      const proxyOf = (path: string) => media.request(project, path, "proxy");

      await until(
        async () => (await media.proxyState(project, "large.mp4")) === null,
      );
      free = 5 * 2 ** 30;
      // Its pieces are planned first, which only reads the file.
      await until(() =>
        proxyOf("large.mp4").then(
          ({ artifact }) => {
            if (artifact) throw new Error("It filled the disk.");
            return false;
          },
          (error: unknown) =>
            error instanceof HttpError && error.status === 503,
        ),
      );

      free = 2 ** 40;
      await until(async () => !!(await proxyOf("camera.mov")).job?.work);
      let made: string | null | undefined;
      await until(async () => {
        made = (await proxyOf("large.mp4")).artifact;
        return !!made;
      });
      expect((await proxyOf("camera.mov")).artifact).toBeTruthy();
      const size = Bun.spawnSync([
        ...["ffprobe", "-v", "error", "-select_streams", "v:0"],
        ...["-show_entries", "stream=codec_name,width,height"],
        ...["-of", "csv=p=0", made!],
      ]);
      expect(size.stdout.toString().trim()).toBe("h264,1920,1080");
      expect(await frames(made!)).toEqual(await frames(source));
      expect(await media.proxyState(project, "large.mp4")).toBeNull();
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  120_000,
);

test.skipIf(!tools)(
  "a source with only its colour matrix written still gets an editing proxy, in BT.709",
  async () => {
    const fixture = await projectFixture();
    const routes = createMediaRoutes(
      fixture.store,
      createMediaService({ nvenc: async () => false }),
    );
    fixture.app.route("/api/cutroom", routes);
    try {
      const project = await fixture.store.create({ name: "Camera tags" });
      const plain = join(fixture.directory, "plain.mov");
      await numbered(plain, "prores", { seconds: 0.2, size: "640x360" });
      const source = join(project.path, "camera.mov");
      Bun.spawnSync([
        ...["ffmpeg", "-v", "error", "-i", plain, "-c", "copy"],
        ...["-color_primaries", "bt709", "-color_trc", "bt709"],
        ...["-colorspace", "bt709", source],
      ]);
      // The colour box holds the primaries, transfer and matrix; 0 is FFmpeg's "reserved".
      const bytes = await readFile(source);
      bytes.set([0, 0, 0, 0, 0, 1], bytes.indexOf("colrnclc") + 8);
      await writeFile(source, bytes);
      const response = await ready(() =>
        fixture.request(`/projects/${project.id}/media/proxy?path=camera.mov`),
      );
      const proxy = join(fixture.directory, "proxy.mp4");
      await writeFile(proxy, Buffer.from(await response.arrayBuffer()));
      const colours = (path: string) =>
        Bun.spawnSync([
          ...["ffprobe", "-v", "error", "-select_streams", "v:0"],
          ...["-show_entries", "stream=color_space,color_primaries"],
          ...["-of", "csv=p=0", path],
        ])
          .stdout.toString()
          .trim();
      expect(colours(source)).toBe("bt709,reserved");
      expect(colours(proxy)).toBe("bt709,bt709");
    } finally {
      await routes.dispose();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "the sandboxed preview gets the editing proxy HyperFrames' runtime asks for, through its preflight, with progress, and agents read its state",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-proxy-preview-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const review = createReviewService(projects);
    const media = createMediaService({ nvenc: async () => false });
    const app = new Hono();
    let baseUrl = "";
    app.use("*", async (c, next) => {
      if (!allowsLocalRequest(c.req.raw, baseUrl)) return c.body(null, 403);
      await next();
    });
    app.route(
      "/api/cutroom",
      createProjectRoutes(projects, review, undefined, media.proxyState),
    );
    app.route("/api", createHyperframesApi(projects, review, media));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    baseUrl = server.url.origin;
    try {
      const project = await projects.create({ name: "Proxy preview" });
      await numbered(join(project.path, "camera.mov"), "prores");
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-width="1280" data-height="720" data-duration="2"><video id="camera" src="camera.mov" muted data-start="0" data-duration="2" data-track-index="0"></video></main></body></html>`,
      );
      const redirect = await fetch(
        `${baseUrl}/api/projects/${project.id}/isolated-preview`,
        { redirect: "manual" },
      );
      const capability = /^(\/api\/isolated\/[^/]+\/)preview/.exec(
        new URL(redirect.headers.get("location")!).pathname,
      )![1];
      const asset = `${baseUrl}${capability}preview/camera.mov?hf-proxy=h264`;

      // The runtime marks its request with a priority header, so the opaque preview preflights.
      const preflight = await fetch(asset, {
        method: "OPTIONS",
        headers: {
          origin: "null",
          "access-control-request-method": "GET",
          "access-control-request-headers": "range,x-hf-proxy-priority",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
      expect(
        preflight.headers.get("access-control-allow-headers")?.split(", "),
      ).toEqual(["range", "x-hf-proxy-priority"]);

      const ask = () =>
        fetch(asset, {
          headers: {
            origin: "null",
            range: "bytes=0-0",
            "x-hf-proxy-priority": "1",
          },
        });
      const first = await ask();
      expect(first.status).toBe(202);
      expect(Number(first.headers.get("x-hf-proxy-progress"))).toBeWithin(0, 1);
      // A cross-origin reader sees only the headers the response exposes.
      expect(
        first.headers.get("access-control-expose-headers")?.split(", "),
      ).toEqual(["retry-after", "x-hf-proxy-progress"]);

      const listed = MediaListSchema.parse(
        await (
          await fetch(`${baseUrl}/api/cutroom/projects/${project.id}/media`)
        ).json(),
      ).media;
      expect(
        listed.map(({ mediaPath, proxy }) => [mediaPath, proxy?.status]),
      ).toEqual([
        ["camera.mov", expect.stringMatching(/^(queued|running|done)$/)],
      ]);

      const served = await ready(ask);
      expect(served.status).toBe(206);
      expect(served.headers.get("content-type")).toBe("video/mp4");
      expect(served.headers.get("access-control-allow-origin")).toBe("null");
      expect(
        MediaListSchema.parse(
          await (
            await fetch(`${baseUrl}/api/cutroom/projects/${project.id}/media`)
          ).json(),
        ).media[0]!.proxy,
      ).toEqual({ status: "done", progress: 1 });

      // Mutations stay closed to the opaque preview.
      expect(
        (await fetch(asset, { method: "POST", headers: { origin: "null" } }))
          .status,
      ).toBe(403);
    } finally {
      await server.stop(true);
      await media.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "retrying a partly written proxy piece keeps every later frame playable",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cutroom-retry-piece-"));
    try {
      const source = join(directory, "camera.mov");
      await numbered(source, "prores", { seconds: 5, size: "320x200" });
      const input = { source, directory, ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
      await startMediaWorker({ ...input, kind: "probe" }, undefined, 1000).done;
      const info = MediaProbeSchema.parse(
        await Bun.file(join(directory, "probe.json")).json(),
      );
      await startMediaWorker(
        { ...input, kind: "pieces", info },
        undefined,
        1000,
      ).done;
      const pieces = PiecesSchema.parse(
        await Bun.file(join(directory, "pieces.json")).json(),
      );
      const job = { ...input, kind: "proxy", info, encoder: "x264" } as const;
      // A seek interrupted an encode whose last fragment was larger than the retry.
      await mkdir(join(directory, "pieces"));
      await writeFile(
        join(directory, "pieces", "0.mp4"),
        Buffer.alloc(512 * 1024, 0x41),
      );
      await startMediaWorker(
        {
          ...job,
          proxy: {
            step: "encode",
            pieces,
            first: 0,
            end: pieces.cuts.length + 1,
          },
        },
        undefined,
        1000,
      ).done;
      await startMediaWorker(
        { ...job, proxy: { step: "join", pieces } },
        undefined,
        1000,
      ).done;
      const proxy = await frames(join(directory, "proxy.mp4"));
      expect(proxy.numbers).toEqual((await frames(source)).numbers);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!tools)(
  "a long recording plays piece by piece while its proxy is made, each piece the source's own frames at their times, asked-for pieces first, and still after the proxy is finished",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-proxy-pieces-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const review = createReviewService(projects);
    const media = createMediaService({ nvenc: async () => false });
    const app = new Hono();
    app.route(
      "/api/cutroom",
      createProjectRoutes(projects, review, undefined, media.proxyState),
    );
    app.route("/api", createHyperframesApi(projects, review, media));
    app.route("/api/cutroom", createMediaRoutes(projects, media));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    try {
      const project = await projects.create({ name: "Long recording" });
      // NTSC on Matroska's millisecond clock, starting 1.5 s in: no cut falls on a round time.
      const source = join(project.path, "recording.mkv");
      await numbered(source, "prores", {
        seconds: 13,
        size: "640x360",
        start: 1.5,
      });
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="13"><video id="recording" src="recording.mkv" muted data-start="0" data-duration="13" data-track-index="0"></video></main></body></html>`,
      );
      const redirect = await fetch(
        `${server.url.origin}/api/projects/${project.id}/isolated-preview`,
        { redirect: "manual" },
      );
      const capability = /^(\/api\/isolated\/[^/]+\/)preview/.exec(
        new URL(redirect.headers.get("location")!).pathname,
      )![1];
      const asset = `${server.url.origin}${capability}preview/recording.mkv`;
      // The preview draws without a video whose piece is not made yet, rather than wait for it.
      const samples = async (at: number) => {
        const response = await ready(async () => {
          const response = await fetch(
            `${server.url.origin}${capability}proxy-samples?path=recording.mkv&at=${at}`,
          );
          // 409 until the pieces are planned.
          return response.status === 409
            ? new Response(null, { status: 202 })
            : response;
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await samples(0)).toMatchObject({ made: false });

      // The playhead's piece, asked for as the proxy begins, is made next: from a seek into the
      // source, without its neighbours' frames.
      const asked = await ready(async () => {
        const response = await fetch(`${asset}?hf-proxy=h264&cutroom-piece=2`);
        // 409 until the pieces are planned.
        return response.status === 409
          ? new Response(null, { status: 202 })
          : response;
      });
      expect(asked.status).toBe(200);
      const playhead = new Uint8Array(await asked.arrayBuffer());

      // The runtime's request gets a playlist of every piece as soon as they are planned.
      const playlist = await ready(() =>
        fetch(`${asset}?hf-proxy=h264`, { headers: { range: "bytes=0-0" } }),
      );
      expect(playlist.headers.get("content-type")).toBe(
        "application/vnd.apple.mpegurl",
      );
      const lines = (await playlist.text()).split("\n");
      const lengths = lines
        .filter((line) => line.startsWith("#EXTINF:"))
        .map((line) => Number(line.slice(8, -1)));
      const uris = lines.filter((line) => line && !line.startsWith("#"));
      expect(lengths).toHaveLength(4);
      expect(uris).toEqual(
        lengths.map(
          (_, piece) => `recording.mkv?hf-proxy=h264&cutroom-piece=${piece}`,
        ),
      );
      expect(lines).toContain(
        '#EXT-X-MAP:URI="recording.mkv?hf-proxy=h264&cutroom-piece=init"',
      );
      const cuts = lengths.map((_, piece) =>
        lengths.slice(0, piece).reduce((sum, length) => sum + length, 0),
      );

      // Export reads the recording from its first timestamp, as FFmpeg reports it; so do the
      // pieces and the proxy. That is 1.5 s, or 23 ms earlier where FFmpeg 7 counts the AAC
      // encoder's lead-in.
      const start = Number(
        Bun.spawnSync([
          ...["ffprobe", "-v", "error", "-show_entries", "format=start_time"],
          ...["-of", "csv=p=0", source],
        ]).stdout.toString(),
      );
      expect(start).toBeWithin(1.45, 1.51);
      const original = await frames(source);
      const expected = {
        numbers: original.numbers,
        times: original.times.map((time) => Number((time - start).toFixed(6))),
      };
      const get = async (name: number | "init") => {
        const response = await fetch(
          `${asset}?hf-proxy=h264&cutroom-piece=${name}`,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe(
          "null",
        );
        return new Uint8Array(await response.arrayBuffer());
      };
      const packets = (file: string) => {
        const probe = Bun.spawnSync([
          ...["ffprobe", "-v", "error", "-select_streams", "a:0"],
          ...["-show_entries", "packet=pts_time,data_hash"],
          ...["-show_data_hash", "SHA256", "-of", "json", file],
        ]);
        expect(probe.exitCode).toBe(0);
        const packet = z.object({
          pts_time: z.coerce.number(),
          data_hash: z.string(),
        });
        const { packets } = z
          .object({ packets: z.array(packet).nonempty() })
          .parse(JSON.parse(probe.stdout.toString()));
        // FFmpeg can place the AAC encoder's lead-in before the playlist's zero.
        return packets
          .filter(({ pts_time }) => pts_time >= 0)
          .map(({ data_hash }) => data_hash);
      };
      const received: string[][] = [];
      const piece = async (index: number, body?: Uint8Array) => {
        body ??= await get(index);
        const init = await get("init");
        const file = join(root, `piece-${index}.mp4`);
        await writeFile(file, Buffer.concat([init, body]));
        received[index] = packets(file);
        const shown = await frames(file);
        const inside = expected.times.flatMap((time, at) =>
          time >= cuts[index]! && time < (cuts[index + 1] ?? Infinity)
            ? [at]
            : [],
        );
        expect(inside.length).toBeGreaterThan(0);
        expect(shown).toEqual({
          numbers: inside.map((at) => expected.numbers[at]),
          times: inside.map((at) => expected.times[at]),
        });
      };
      await piece(2, playhead);
      expect(await samples(cuts[2]!)).toMatchObject({ made: true });
      await piece(0);

      const finished = await ready(() =>
        fetch(
          `${server.url.origin}/api/cutroom/projects/${project.id}/media/proxy?path=recording.mkv`,
        ),
      );
      expect(finished.status).toBe(200);
      const proxy = join(root, "proxy.mp4");
      await writeFile(proxy, Buffer.from(await finished.arrayBuffer()));
      expect(await frames(proxy)).toEqual(expected);

      // A preview that started on the pieces still gets them from the finished file.
      await piece(3);
      await piece(1);
      // A seek and a switch to the finished proxy must neither repeat nor lose an AAC packet.
      expect(received.flat()).toEqual(packets(proxy));
    } finally {
      await server.stop(true);
      await media.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!tools)(
  "a clip the preview asks for gets its proxy while a long recording nobody watches is still being made",
  async () => {
    const fixture = await projectFixture();
    const media = createMediaService({ nvenc: async () => false });
    try {
      const project = await fixture.store.create({ name: "Two recordings" });
      // MPEG-4 Part 2 is a codec no browser decodes, and quick to make.
      const make = (name: string, size: string, seconds: number) => {
        const made = Bun.spawnSync([
          ...["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i"],
          `testsrc2=size=${size}:rate=30:duration=${seconds}`,
          ...["-c:v", "mpeg4", "-q:v", "5", join(project.path, name)],
        ]);
        if (made.exitCode !== 0) throw new Error(made.stderr.toString());
      };
      make("long.mkv", "1920x1080", 60);
      make("short.mkv", "640x360", 2);
      // The long recording's proxy starts first, as listing the media does, and nobody waits.
      const long = () => media.request(project, "long.mkv", "proxy");
      const deadline = performance.now() + 30_000;
      for (;;) {
        // Planned, and its pieces being made.
        const started = await long();
        if (started.pieces && started.state.status === "running") break;
        if (performance.now() > deadline) throw new Error("It never started.");
        await Bun.sleep(20);
      }
      for (;;) {
        const short = await media.proxyPoll(project, "short.mkv");
        if (short.artifact) break;
        expect(short.state.status).not.toBe("failed");
        if (performance.now() > deadline)
          throw new Error("The clip the preview asked for was not made.");
        await Bun.sleep(100);
      }
      expect((await long()).state.status).toBe("running");
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "a probed video's sound copy is made before a page places it, and stays while the open page names it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-sound-pin-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const media = createMediaService({ cacheBytes: 1 });
    const api = createHyperframesApi(
      projects,
      createReviewService(projects),
      media,
    );
    const app = new Hono();
    app.route("/api", api);
    app.route("/api/cutroom", createMediaRoutes(projects, media));
    try {
      const project = await projects.create({ name: "Sound pin" });
      await numbered(join(project.path, "take.mp4"), "h264", { seconds: 8 });
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-width="1280" data-height="720" data-duration="2"><audio id="voice" src="take.mp4" data-start="0" data-duration="2" data-track-index="1"></audio></main></body></html>`,
      );
      // The Media panel probes footage as it shows it; no preview page has named it yet.
      const probe = `/api/cutroom/projects/${project.id}/media/probe?path=take.mp4`;
      while ((await app.request(probe)).status !== 200) await Bun.sleep(20);
      const copies = () =>
        Array.fromAsync(
          new Bun.Glob(".cutroom/cache/*/sound").scan({
            cwd: project.path,
            dot: true,
          }),
        );
      const deadline = performance.now() + 10_000;
      while (!(await copies()).length) {
        if (performance.now() > deadline) throw new Error("No sound copy.");
        await Bun.sleep(20);
      }

      // So the first page that places it already names the copy.
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=open`,
      );
      const page = new URL(redirect.headers.get("location")!, "http://local");
      const html = await (
        await app.request(`${page.pathname}${page.search}`, {
          headers: {
            "sec-fetch-dest": "iframe",
            "sec-fetch-site": "same-origin",
          },
        })
      ).text();
      expect(html).toContain('src="take.mp4?cutroom-sound=1"');

      // Timeline tiles fill the cache with exact frames; the copy the open page names stays, so
      // its element never gets the video file's bytes.
      const old = new Date(0);
      for (const path of await copies())
        await utimes(dirname(join(project.path, path)), old, old);
      for (const time of [1, 2, 3, 4, 5, 6]) {
        while (
          !(await media.request(project, "take.mp4", "frame", time)).artifact
        )
          await Bun.sleep(20);
      }
      await Bun.sleep(300);
      const copy = await app.request(
        `${page.pathname}/take.mp4?cutroom-sound=1`,
        { headers: { origin: "null" } },
      );
      expect(copy.headers.get("content-type")).toBe("audio/mp4");
    } finally {
      await media.dispose();
      await api.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!tools)(
  "the preview's audio plays a video's sound copy, or the video file until it is made, and its picture keeps the video",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-sound-preview-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const review = createReviewService(projects);
    const media = createMediaService();
    const app = new Hono();
    app.route("/api", createHyperframesApi(projects, review, media));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    try {
      const project = await projects.create({ name: "Sound preview" });
      await numbered(join(project.path, "take.mp4"), "h264");
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-width="1280" data-height="720" data-duration="2"><video id="picture" src="take.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video><audio id="voice" src="take.mp4" data-start="0" data-duration="2" data-track-index="1"></audio></main></body></html>`,
      );
      const redirect = await fetch(
        `${server.url.origin}/api/projects/${project.id}/isolated-preview`,
        { redirect: "manual" },
      );
      const preview = new URL(redirect.headers.get("location")!);
      const sources = async (query = "") => {
        const html = await (await fetch(`${preview}${query}`)).text();
        return Object.fromEntries(
          [
            ...html.matchAll(
              /<(?:audio|video)\b[^>]* id="(\w+)" src="([^"]+)"/g,
            ),
          ].map(([, id, src]) => [id, src]),
        );
      };
      // The page names the copy once it is made; serving a page that names the video starts it.
      expect((await sources()).voice).toBe("take.mp4");
      const deadline = performance.now() + 10_000;
      while ((await sources()).voice === "take.mp4") {
        if (performance.now() > deadline) throw new Error("No sound copy.");
        await Bun.sleep(20);
      }
      expect(await sources()).toEqual({
        picture: "take.mp4",
        voice: "take.mp4?cutroom-sound=1",
      });
      const copyUrl = `${preview.origin}${preview.pathname}/take.mp4?cutroom-sound=1`;
      const ask = (headers: Record<string, string> = {}) =>
        fetch(copyUrl, { headers: { origin: "null", ...headers } });
      const video = async () =>
        Buffer.from(await Bun.file(join(project.path, "take.mp4")).bytes());

      // The copy is served with byte ranges.
      const sound = await ask({ range: "bytes=4-11" });
      expect(sound.status).toBe(206);
      expect(sound.headers.get("content-type")).toBe("audio/mp4");
      expect(sound.headers.get("access-control-allow-origin")).toBe("null");
      const copy = (await media.sound(project, "take.mp4"))!.artifact!;
      expect(Buffer.from(await sound.arrayBuffer())).toEqual(
        Buffer.from((await Bun.file(copy).bytes()).subarray(4, 12)),
      );

      // Frame captures and export read the video file.
      expect(await sources("?hf-capture=1")).toEqual({
        picture: "take.mp4",
        voice: "take.mp4",
      });
      expect(
        collectRenderMedia(await bundleToSingleHtml(project.path)).audios.map(
          ({ src }) => src,
        ),
      ).toEqual(["take.mp4"]);

      // A file replaced under the same name never plays the old one's copy.
      const old = Buffer.from(await Bun.file(copy).bytes());
      await numbered(join(root, "replacement.mp4"), "h264", { seconds: 3 });
      await rename(
        join(root, "replacement.mp4"),
        join(project.path, "take.mp4"),
      );
      while (!(await media.request(project, "take.mp4", "probe")).artifact)
        await Bun.sleep(20);
      const replaced = await ask();
      const body = Buffer.from(await replaced.arrayBuffer());
      expect(body.equals(old)).toBe(false);
      // It plays the video file, or the new copy if that finished first.
      const current = (await media.sound(project, "take.mp4"))?.artifact;
      expect(
        body.equals(await video()) ||
          (!!current && body.equals(await Bun.file(current).bytes())),
      ).toBe(true);

      // A copy the media service cannot give plays the video file.
      await media.dispose();
      const closed = await ask();
      expect(closed.status).toBe(200);
      expect(closed.headers.get("access-control-allow-origin")).toBe("null");
      expect(Buffer.from(await closed.arrayBuffer())).toEqual(await video());
    } finally {
      server.stop(true);
      await media.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "a superseded or concurrent proxy piece request never starves an earlier waiting piece",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-piece-order-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const orderPath = join(root, "piece-order.log");
    const wrapperPath = join(root, "recording-worker.ts");
    const realWorker = join(process.cwd(), "src/server/media/worker.ts");
    await writeFile(
      wrapperPath,
      [
        'import { appendFileSync } from "node:fs";',
        "const input = await new Response(Bun.stdin.stream()).text();",
        `const child = Bun.spawn([process.execPath, ${JSON.stringify(realWorker)}], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });`,
        'process.on("SIGTERM", () => child.kill("SIGTERM"));',
        "child.stdin.write(input);",
        "child.stdin.end();",
        "const decoder = new TextDecoder();",
        'let pending = "";',
        "for await (const chunk of child.stdout) {",
        "  pending += decoder.decode(chunk, { stream: true });",
        '  for (let nl = pending.indexOf("\\n"); nl !== -1; nl = pending.indexOf("\\n")) {',
        "    const line = pending.slice(0, nl);",
        "    pending = pending.slice(nl + 1);",
        "    try {",
        "      const event = JSON.parse(line);",
        `      if (event?.type === "piece") appendFileSync(${JSON.stringify(orderPath)}, event.index + "\\n");`,
        "    } catch {}",
        '    process.stdout.write(line + "\\n");',
        "  }",
        "}",
        "if (pending) process.stdout.write(pending);",
        "process.exitCode = await child.exited;",
      ].join("\n"),
    );
    const media = createMediaService({
      workerUrl: new URL(`file://${wrapperPath}`),
    });
    try {
      const project = await projects.create({ name: "Piece scheduling" });
      const encoded = Bun.spawnSync([
        ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i"],
        "testsrc2=size=320x180:rate=30:duration=48",
        ...["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1"],
        ...["-x265-params", "log-level=error:pools=1:frame-threads=1"],
        join(project.path, "long.mp4"),
      ]);
      if (encoded.exitCode !== 0)
        throw new Error(encoded.stderr.toString() || "ffmpeg failed");

      let poll = await media.proxyPoll(project, "long.mp4");
      while (!poll.pieces) {
        await Bun.sleep(20);
        poll = await media.proxyPoll(project, "long.mp4");
      }
      expect(poll.pieces.cuts.length + 1).toBeGreaterThanOrEqual(12);
      const completedOrder = async () =>
        (await Bun.file(orderPath).text())
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);

      // An aborted later request must not leave the encoder encoding from that cursor
      // while an earlier piece still has a live waiter.
      const keep = new AbortController();
      const superseded = new AbortController();
      const piece3 = media.proxyPiece(project, "long.mp4", 3, keep.signal);
      await Bun.sleep(10);
      const piece7 = media
        .proxyPiece(project, "long.mp4", 7, superseded.signal)
        .catch(() => null);
      await Bun.sleep(20);
      superseded.abort(new Error("superseded"));
      await piece7;
      expect(await piece3).toBeTruthy();
      const orderAfter3 = await completedOrder();
      const at3 = orderAfter3.indexOf(3);
      expect(at3).toBeGreaterThanOrEqual(0);
      expect(orderAfter3.slice(0, at3)).not.toContain(8);

      // Two live waiters: after the later piece finishes, the earlier waiting piece
      // runs next instead of waiting for every piece after the later one.
      const piece5 = media.proxyPiece(
        project,
        "long.mp4",
        5,
        new AbortController().signal,
      );
      await Bun.sleep(10);
      const piece9 = media.proxyPiece(
        project,
        "long.mp4",
        9,
        new AbortController().signal,
      );
      expect(await piece9).toBeTruthy();
      expect(await piece5).toBeTruthy();
      const orderAfter5 = await completedOrder();
      const at5 = orderAfter5.indexOf(5);
      expect(at5).toBeGreaterThanOrEqual(0);
      expect(orderAfter5.slice(0, at5)).not.toContain(11);
    } finally {
      await media.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!tools)(
  "a ten-hour video's editing proxy is made, past the cuts one FFmpeg command line holds, with every source frame at its time",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-long-proxy-"));
    const projects = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const media = createMediaService({ nvenc: async () => false });
    try {
      const project = await projects.create({ name: "Ten hours" });
      // A tiny picture about every four seconds for ten hours: a piece each, cut at long
      // fractional times, without encoding ten hours of frames.
      const source = join(project.path, "long.mov");
      const encoded = Bun.spawnSync([
        ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i"],
        "testsrc2=size=16x16:rate=30000/120121:duration=36000",
        ...["-c:v", "mpeg4", "-an", source],
      ]);
      if (encoded.exitCode !== 0)
        throw new Error(encoded.stderr.toString() || "ffmpeg failed");

      let poll = await media.proxyPoll(project, "long.mov");
      while (!poll.artifact && poll.state.status !== "failed") {
        await Bun.sleep(50);
        poll = await media.proxyPoll(project, "long.mov");
      }
      expect(poll.state).toMatchObject({ status: "done" });
      expect(poll.pieces?.cuts.length).toBeGreaterThan(8000);
      expect((await frames(poll.artifact!)).times).toEqual(
        (await frames(source)).times,
      );
    } finally {
      await media.dispose();
      await projects.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
