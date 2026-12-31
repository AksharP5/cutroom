import { expect, spyOn, test } from "bun:test";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createMediaRoutes } from "../src/server/media/routes";
import { createMediaService } from "../src/server/media/service";
import * as projectFiles from "../src/server/projects/path";
import { projectFixture } from "./project-fixture";

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 5000;
  while (true) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error("Media lifecycle did not reach the expected result.");
    await Bun.sleep(5);
  }
}
async function controlledFixture(
  mode: "queue" | "crash" | "encode" | "frames" | "no-stream" | "pcm" = "queue",
  failCleanup = false,
) {
  const fixture = await projectFixture();
  const workerPath = join(fixture.directory, "worker.ts");
  const log = join(fixture.directory, "events.jsonl");
  const marker = join(fixture.directory, "encoder.pid");
  const release = join(fixture.directory, "release");
  await writeFile(
    workerPath,
    `
import {appendFile} from "node:fs/promises";
import {basename, join} from "node:path";
const task = await Bun.stdin.json();
console.log(JSON.stringify({type:"started"}));
const source = basename(task.source);
if(task.kind === "probe") {
 await Bun.write(join(task.directory,"probe.json"), JSON.stringify(${JSON.stringify(mode)} === "no-stream" ? {} : {channels:1,video:{width:160,height:90,pixelAspect:1,fps:30,duration:source.startsWith("short-") ? 20 : 600,codec:"h264",browserPlays:true,alpha:false,hdr:false}}));
} else {
 await appendFile(${JSON.stringify(log)}, JSON.stringify({kind:task.kind,source:task.source,time:task.time})+"\\n");
 const mode = ${JSON.stringify(mode)};
 let child;
 if((mode === "crash" || mode === "encode") && !await Bun.file(${JSON.stringify(marker)}).exists()) {
  child=Bun.spawn(["ffmpeg","-v","error","-re","-f","lavfi","-i","color=black:size=32x32:rate=1","-f","null","-"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});
  await Bun.write(${JSON.stringify(marker)},String(child.pid));
  if(mode === "crash") process.exit(42);
 }
 if(mode === "frames" && task.kind !== "filmstrip") {
  let cancelled=false;
  process.on("SIGTERM",()=>cancelled=true);
  while(!cancelled && !await Bun.file(${JSON.stringify(release)}+"-"+task.time).exists()) await Bun.sleep(5);
  if(cancelled) {console.log(JSON.stringify({type:"error",error:"cancelled"}));process.exit(0);}
 }
 if(task.kind === "filmstrip" || task.kind === "scrub" || (mode === "pcm" && task.kind === "pcm")) {
  let cancelled=false;
  process.on("SIGTERM",()=>cancelled=true);
  if(task.kind === "pcm") {
   await Bun.write(join(task.directory,"audio.pcm"),"01234567");
   await Bun.write(${JSON.stringify(marker)},"ready");
  } else await Bun.write(join(task.directory,"partial"),"partial");
  while(!cancelled && !await Bun.file(${JSON.stringify(release)}+"-"+source).exists()) await Bun.sleep(5);
  if(child) {
   child.kill("SIGTERM");
   await child.exited;
  }
  if(!cancelled && task.kind === "filmstrip") {
   await Bun.write(join(task.directory,"sprite-"+task.sheet+".jpg"),"fixture");
   console.log(JSON.stringify({type:"tiles",count:1}));
  }
  console.log(JSON.stringify(cancelled ? {type:"error",error:"cancelled"} : {type:"done"}));
  process.exit(0);
 }
 await Bun.write(join(task.directory,task.kind === "frame" ? "frame.jpg" : task.kind === "pcm" ? "audio.pcm" : "peaks.bin"),"fixture");
}
console.log(JSON.stringify({type:"done"}));
`,
  );
  const media = createMediaService({
    workerUrl: new URL(`file://${workerPath}`),
    failureTtlMs: 100,
    removeDirectory: failCleanup
      ? async () => {
          throw new Error("Disk refused cleanup");
        }
      : undefined,
  });
  const project = await fixture.store.create({ name: "Media lifecycle" });
  for (const name of ["one.mp4", "two.mp4", "audio.wav", "frame.mp4"]) {
    await writeFile(join(project.path, name), "source");
    await until(
      () => media.request(project, name, "probe"),
      (result) => !!result.artifact,
    );
  }
  return {
    ...fixture,
    media,
    project,
    marker,
    release,
    workerPath,
    log,
    async close() {
      await media.dispose().catch((error: unknown) => {
        if (!failCleanup) throw error;
      });
      await fixture.close();
    },
  };
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "scrub reads can use a finished range without treating a partial write as the end of the recording",
  async () => {
    const f = await controlledFixture("pcm");
    try {
      const routes = createMediaRoutes(f.store, f.media);
      const url = `/projects/${f.project.id}/media/pcm?path=one.mp4`;
      const read = (range: string) =>
        routes.request(url, { headers: { range } });
      expect((await routes.request(url)).status).toBe(202);
      await until(() => Bun.file(f.marker).exists(), Boolean);
      const part = await read("bytes=2-5");
      expect(part.status).toBe(206);
      expect(await part.text()).toBe("2345");
      expect((await read("bytes=4-9")).status).toBe(202);
      expect((await routes.request(url)).status).toBe(202);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "making a filmstrip in a nested edit leaves the parent project's sheets ready",
  async () => {
    const f = await controlledFixture();
    try {
      const path = join(f.project.path, "Edit");
      await mkdir(path);
      await copyFile(
        join(f.project.path, "index.html"),
        join(path, "index.html"),
      );
      const edit = await f.store.importProject({ path });
      const file = "short-take.mp4";
      await writeFile(join(path, file), "source");
      const release = `${f.release}-${file}`;
      await writeFile(release, "");
      const prepared = await until(
        () => f.media.request(f.project, `Edit/${file}`, "filmstrip"),
        (result) => !!result.artifact && !!result.metadata,
      );
      await rm(release);
      const pending = await until(
        () => f.media.request(edit, file, "filmstrip"),
        (result) => !!result.metadata,
      );
      expect(await f.media.sprite(edit, pending.key)).toBeUndefined();
      const cached = await f.media.sprite(f.project, prepared.key);
      expect(cached).toBeDefined();
      expect(await readFile(cached!, "utf8")).toBe("fixture");
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a late cache miss cannot start a second filmstrip after the first finishes",
  async () => {
    const f = await controlledFixture();
    const file = "short-take.mp4";
    const strip = () => f.media.request(f.project, file, "filmstrip");
    const resolve = projectFiles.projectPath;
    const lookup = spyOn(projectFiles, "projectPath");
    try {
      await writeFile(join(f.project.path, file), "source");
      await until(
        () => f.media.request(f.project, file, "probe"),
        (result) => !!result.artifact,
      );
      const first = await strip();
      const finish = async () => {
        await writeFile(`${f.release}-${file}`, "");
        await until(
          async () => first.job!.machine.state.status,
          (status) => status === "done",
        );
      };
      lookup.mockImplementation(async (...args) =>
        resolve(...args).catch(async (error: unknown) => {
          // Deliver the failed read only once the worker has published its result.
          if (args[1].endsWith("/filmstrip.json")) await finish();
          throw error;
        }),
      );
      await strip();
      await finish();
      await until(strip, (result) => !!result.artifact);
      expect((await readFile(f.log, "utf8")).trim().split("\n")).toHaveLength(
        1,
      );
    } finally {
      lookup.mockRestore();
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "long filmstrips and scrub proxies cannot occupy the peaks and visible-frame slot",
  async () => {
    const f = await controlledFixture();
    try {
      const strip = await f.media.request(f.project, "one.mp4", "filmstrip");
      expect(strip.state.status).toBe("running");
      const other = await f.media.request(f.project, "two.mp4", "filmstrip");
      expect(other.state.status).toBe("running");
      const proxy = await f.media.request(f.project, "one.mp4", "scrub");
      expect(proxy.state.status).toBe("queued");
      const peaks = await until(
        () => f.media.request(f.project, "audio.wav", "peaks"),
        (result) => !!result.artifact,
      );
      const frame = await until(
        () => f.media.request(f.project, "frame.mp4", "frame", 1),
        (result) => !!result.artifact,
      );
      expect(peaks.state.status).toBe("done");
      expect(frame.state.status).toBe("done");
      const events = z
        .array(z.object({ kind: z.string(), source: z.string() }))
        .parse(
          (await readFile(f.log, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      // The scrub proxy waits for the strips.
      expect(events.some((event) => event.kind === "scrub")).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "the proxy encoder gives way to waiting work and live readers without stalling the server",
  async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/proxy-yield-runner.ts"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    // A scheduler that never yields starves the runner's own event loop.
    const timeout = setTimeout(() => child.kill(), 15_000);
    try {
      const [output, error, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, `${output}\n${error}`).toBe(0);
      expect(output.trim()).toBe("passed");
    } finally {
      clearTimeout(timeout);
      child.kill();
    }
  },
  20_000,
);

test.skipIf(!Bun.which("ffmpeg") || process.platform === "win32")(
  "playback holds a running filmstrip until the viewer goes quiet",
  async () => {
    const f = await controlledFixture("encode");
    try {
      const strip = () => f.media.request(f.project, "one.mp4", "filmstrip");
      await strip();
      const pid = await until(
        async () => Number(await readFile(f.marker, "utf8").catch(() => "")),
        Boolean,
      );
      if (process.platform === "linux")
        await until(
          () => {
            f.media.viewerActive();
            return readFile(`/proc/${pid}/stat`, "utf8");
          },
          (stat) => stat.includes(") T "),
        );
      f.media.viewerActive();
      await writeFile(`${f.release}-one.mp4`, "");
      await Bun.sleep(250);
      expect((await strip()).state.status).toBe("running");
      await until(strip, (result) => !!result.artifact);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || process.platform === "win32")(
  "shuttle audio loads past paused filmstrips and scrub proxies",
  async () => {
    for (const kind of ["filmstrip", "scrub"] as const) {
      const f = await controlledFixture();
      try {
        const preview = () => f.media.request(f.project, "one.mp4", kind);
        const audio = () => f.media.request(f.project, "one.mp4", "pcm");
        await preview();
        await until(() => Bun.file(f.log).exists(), Boolean);
        if (kind === "filmstrip")
          expect((await audio()).state.status).toBe("queued");
        f.media.viewerActive();
        expect((await audio()).state.status).not.toBe("queued");
        await until(audio, (result) => !!result.artifact);
        expect((await preview()).state.status).toBe("running");
      } finally {
        await f.close();
      }
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || process.platform !== "linux")(
  "a crashed media worker loses its FFmpeg child, and a failed request can retry",
  async () => {
    const f = await controlledFixture("crash");
    try {
      const failed = await until(
        () => f.media.request(f.project, "audio.wav", "peaks"),
        (result) => result.state.status === "failed",
      );
      expect(failed.state.status).toBe("failed");
      const pid = Number(await readFile(f.marker, "utf8"));
      await until(
        async () => readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""),
        (state) => !state || state.split(") ")[1]?.startsWith("Z ") === true,
      );
      await Bun.sleep(110);
      const recovered = await until(
        () => f.media.request(f.project, "audio.wav", "peaks"),
        (result) => !!result.artifact,
      );
      expect(recovered.state.status).toBe("done");
      expect((await readFile(f.log, "utf8")).trim().split("\n")).toHaveLength(
        2,
      );
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "media shutdown rejects when cancelled partial files cannot be cleaned",
  async () => {
    const f = await controlledFixture("queue", true);
    try {
      await f.media.request(f.project, "one.mp4", "filmstrip");
      await until(
        async () => readFile(f.log, "utf8").catch(() => ""),
        (log) => log.includes("filmstrip"),
      );
      await expect(f.media.dispose()).rejects.toThrow("cleanup failed");
      const cache = join(f.project.path, ".cutroom/cache");
      expect(
        (await readdir(cache)).some((name) => name.startsWith(".media-")),
      ).toBe(true);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "the newest visible frame bypasses 60 stale queued frames",
  async () => {
    const f = await controlledFixture("frames");
    try {
      const readEvents = async () =>
        z.array(z.object({ time: z.number() })).parse(
          (await readFile(f.log, "utf8").catch(() => ""))
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
        );
      await f.media.request(f.project, "frame.mp4", "frame", 1);
      await f.media.request(f.project, "frame.mp4", "frame", 2);
      await until(readEvents, (events) => events.length === 2);
      for (let index = 90; index < 150; index++)
        expect(
          (await f.media.request(f.project, "frame.mp4", "frame", index / 30))
            .state.status,
        ).toBe("queued");
      expect(
        (await f.media.request(f.project, "frame.mp4", "frame", 10)).state
          .status,
      ).toBe("queued");
      const revisited = await f.media.request(
        f.project,
        "frame.mp4",
        "frame",
        3,
      );
      expect(revisited.state.status).toBe("queued");
      // Free one slot at a time; every newly started frame stays gated.
      await writeFile(`${f.release}-1`, "release worker");
      const first = await until(readEvents, (events) => events.length === 3);
      expect(first.slice(2).map((event) => event.time)).toEqual([3]);
      await writeFile(`${f.release}-2`, "release worker");
      const events = await until(readEvents, (events) => events.length === 4);
      expect(events.slice(2).map((event) => event.time)).toEqual([3, 10]);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "frames and the probes they wait on never queue behind the shared workers",
  async () => {
    const f = await controlledFixture("frames");
    const frame = (path: string, time: number) =>
      f.media.request(f.project, path, "frame", time);
    try {
      // A long background pass and a peaks job hold both shared workers until time 0 is released.
      expect(
        (await f.media.request(f.project, "one.mp4", "scrub")).state.status,
      ).toBe("running");
      expect(
        (await f.media.request(f.project, "audio.wav", "peaks")).state.status,
      ).toBe("running");
      expect(
        (await f.media.request(f.project, "two.mp4", "peaks")).state.status,
      ).toBe("queued");

      // A file nobody has probed yet still gets its probe, then its frame.
      await writeFile(join(f.project.path, "new.mp4"), "source");
      await until(
        () => f.media.request(f.project, "new.mp4", "probe"),
        (result) => !!result.artifact,
      );
      expect((await frame("new.mp4", 1)).state.status).toBe("running");
      expect((await frame("frame.mp4", 2)).state.status).toBe("running");
      expect((await frame("frame.mp4", 3)).state.status).toBe("queued");

      await writeFile(`${f.release}-1`, "release frame");
      expect(
        (
          await until(
            () => frame("new.mp4", 1),
            (result) => !!result.artifact,
          )
        ).state.status,
      ).toBe("done");
      await until(
        () => frame("frame.mp4", 3),
        (result) => result.state.status === "running",
      );
      expect(
        (await f.media.request(f.project, "two.mp4", "peaks")).state.status,
      ).toBe("queued");
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a Media thumbnail starts beside a filmstrip once no frame decodes, and leaves both frame workers free",
  async () => {
    const f = await controlledFixture("frames");
    const frame = (time: number) =>
      f.media.request(f.project, "frame.mp4", "frame", time);
    const thumbnail = (path: string) =>
      f.media.request(f.project, path, "thumbnail");
    try {
      expect(
        (await f.media.request(f.project, "one.mp4", "filmstrip")).state.status,
      ).toBe("running");
      expect((await frame(1)).state.status).toBe("running");
      expect((await thumbnail("one.mp4")).state.status).toBe("queued");

      await writeFile(`${f.release}-1`, "release frame");
      await until(
        () => thumbnail("one.mp4"),
        (result) => result.state.status === "running",
      );
      expect((await frame(2)).state.status).toBe("running");
      expect((await frame(3)).state.status).toBe("running");
      expect((await thumbnail("two.mp4")).state.status).toBe("queued");
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "filmstrips go before scrub proxies, which start once the strips are made",
  async () => {
    const f = await controlledFixture("queue");
    try {
      const started = async () =>
        (await readFile(f.log, "utf8").catch(() => ""))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const { kind, source } = z
              .object({ kind: z.string(), source: z.string() })
              .parse(JSON.parse(line));
            return `${kind} ${source.split("/").at(-1)}`;
          });
      await f.media.request(f.project, "one.mp4", "filmstrip");
      await f.media.request(f.project, "two.mp4", "filmstrip");
      expect(
        (await f.media.request(f.project, "one.mp4", "scrub")).state.status,
      ).toBe("queued");
      await writeFile(`${f.release}-one.mp4`, "release worker");
      await writeFile(`${f.release}-two.mp4`, "release worker");
      const jobs = await until(started, (jobs) =>
        jobs.includes("scrub one.mp4"),
      );
      expect(jobs.at(-1)).toBe("scrub one.mp4");
      expect(
        jobs.slice(0, -1).every((job) => job.startsWith("filmstrip")),
      ).toBe(true);
      for (const path of ["one.mp4", "two.mp4"])
        expect(
          (await f.media.request(f.project, path, "filmstrip")).artifact,
        ).toBeDefined();
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "missing streams are rejected from cached probe info without asset workers",
  async () => {
    const f = await controlledFixture("no-stream");
    try {
      await expect(
        f.media.request(f.project, "audio.wav", "peaks"),
      ).rejects.toThrow("no audio stream");
      await expect(
        f.media.request(f.project, "one.mp4", "filmstrip"),
      ).rejects.toThrow("no video stream");
      await expect(
        f.media.request(f.project, "one.mp4", "frame", 0),
      ).rejects.toThrow("no video stream");
      expect(await Bun.file(f.log).exists()).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "default failures outlive a second but edited sources retry immediately",
  async () => {
    const f = await controlledFixture("crash");
    const media = createMediaService({
      workerUrl: new URL(`file://${f.workerPath}`),
    });
    try {
      const failed = await until(
        () => media.request(f.project, "audio.wav", "peaks"),
        (result) => result.state.status === "failed",
      );
      await Bun.sleep(1100);
      expect(
        (await media.request(f.project, "audio.wav", "peaks")).state.status,
      ).toBe("failed");
      await writeFile(join(f.project.path, "audio.wav"), "edited source");
      const recovered = await until(
        () => media.request(f.project, "audio.wav", "peaks"),
        (result) => !!result.artifact,
      );
      expect(recovered.key).not.toBe(failed.key);
      expect((await readFile(f.log, "utf8")).trim().split("\n")).toHaveLength(
        2,
      );
    } finally {
      await media.dispose();
      await f.close();
    }
  },
);
