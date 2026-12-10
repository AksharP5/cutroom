import { expect, test } from "bun:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createMediaService } from "../src/server/media/service";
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
  mode: "queue" | "crash" | "frames" | "no-stream" = "queue",
  failCleanup = false,
) {
  const fixture = await projectFixture();
  const workerPath = join(fixture.directory, "worker.ts");
  const log = join(fixture.directory, "events.jsonl");
  const marker = join(fixture.directory, "crashed");
  const release = join(fixture.directory, "release");
  await writeFile(
    workerPath,
    `
import {appendFile} from "node:fs/promises";
import {basename, join} from "node:path";
const task = await Bun.stdin.json();
const source = basename(task.source);
if(task.kind === "probe") {
 await Bun.write(join(task.directory,"probe.json"), JSON.stringify(${JSON.stringify(mode)} === "no-stream" ? {} : {channels:1,video:{width:160,height:90,pixelAspect:1,fps:30,duration:source.startsWith("short-") ? 20 : 600,codec:"h264",alpha:false,hdr:false}}));
} else {
 await appendFile(${JSON.stringify(log)}, JSON.stringify({kind:task.kind,source:task.source,time:task.time})+"\\n");
 if(${JSON.stringify(mode)} === "crash" && !await Bun.file(${JSON.stringify(marker)}).exists()) {
  const child=Bun.spawn(["ffmpeg","-v","error","-re","-f","lavfi","-i","color=black:size=32x32:rate=1","-f","null","-"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});
  await Bun.write(${JSON.stringify(marker)},String(child.pid));
  process.exit(42);
 }
 if(${JSON.stringify(mode)} === "frames" && task.kind !== "filmstrip") {
  let cancelled=false;
  process.on("SIGTERM",()=>cancelled=true);
  while(!cancelled && !await Bun.file(${JSON.stringify(release)}+"-"+task.time).exists()) await Bun.sleep(5);
  if(cancelled) {console.log(JSON.stringify({type:"error",error:"cancelled"}));process.exit(0);}
 }
 if(task.kind === "filmstrip" || task.kind === "scrub") {
  let cancelled=false;
  process.on("SIGTERM",()=>cancelled=true);
  await Bun.write(join(task.directory,"partial"),"partial");
  while(!cancelled && !await Bun.file(${JSON.stringify(release)}+"-"+source).exists()) await Bun.sleep(5);
  if(!cancelled && task.kind === "filmstrip") {
   const sheet = {index:0,start:0,count:1,columns:1,rows:1};
   await Bun.write(join(task.directory,"filmstrip.json"), JSON.stringify({
    version:2,interval:2,tileWidth:160,tileHeight:90,count:1,sheets:[sheet],
   }));
  }
  console.log(JSON.stringify(cancelled ? {type:"error",error:"cancelled"} : {type:"done"}));
  process.exit(0);
 }
 await Bun.write(join(task.directory,task.kind === "frame" ? "frame.jpg" : "peaks.bin"),"fixture");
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

test.skipIf(!Bun.which("ffmpeg"))(
  "long filmstrips and scrub proxies cannot occupy the peaks and visible-frame slot",
  async () => {
    const f = await controlledFixture();
    try {
      const strip = await f.media.request(f.project, "one.mp4", "filmstrip");
      expect(strip.state.status).toBe("queued");
      const queued = await f.media.request(f.project, "two.mp4", "filmstrip");
      expect(queued.state.status).toBe("queued");
      const proxy = await f.media.request(f.project, "one.mp4", "scrub");
      expect(proxy.state.status).toBe("running");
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
      // One long pass at a time: one.mp4's scrub proxy, which its filmstrip queued first.
      expect(
        events
          .filter(
            (event) => event.kind === "filmstrip" || event.kind === "scrub",
          )
          .map((event) => `${event.kind} ${event.source.split("/").at(-1)}`),
      ).toEqual(["scrub one.mp4"]);
      expect(events.some((event) => event.source.endsWith("two.mp4"))).toBe(
        false,
      );
    } finally {
      await f.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "one short filmstrip can run while both shared workers are occupied",
  async () => {
    const f = await controlledFixture("frames");
    const strip = (path: string) =>
      f.media.request(f.project, path, "filmstrip");
    try {
      for (const name of ["short-one.mp4", "short-two.mp4"]) {
        await writeFile(join(f.project.path, name), "source");
        await until(
          () => f.media.request(f.project, name, "probe"),
          (result) => !!result.artifact,
        );
      }

      // This fixture holds every pass but a strip until its time is released; scrub proxies
      // and peaks run at time 0.
      // Asking for one.mp4's strip starts its scrub proxy, the long background pass.
      expect((await strip("one.mp4")).state.status).toBe("queued");
      expect(
        (await f.media.request(f.project, "one.mp4", "scrub")).state.status,
      ).toBe("running");
      expect(
        (await f.media.request(f.project, "audio.wav", "peaks")).state.status,
      ).toBe("running");
      expect((await strip("two.mp4")).state.status).toBe("queued");
      expect((await strip("short-one.mp4")).state.status).toBe("running");
      expect((await strip("short-two.mp4")).state.status).toBe("queued");

      // The next long pass, two.mp4's scrub proxy, never takes the short strips' slot.
      await writeFile(`${f.release}-0`, "release scrub proxies and peaks");
      await writeFile(`${f.release}-one.mp4`, "release long pass");
      await until(
        () => f.media.request(f.project, "two.mp4", "scrub"),
        (result) => result.state.status === "running",
      );
      expect((await strip("short-two.mp4")).state.status).toBe("queued");

      await writeFile(`${f.release}-short-one.mp4`, "release short strip");
      await until(
        () => strip("short-two.mp4"),
        (result) => result.state.status === "running",
      );
      expect((await strip("short-one.mp4")).artifact).toBeDefined();
    } finally {
      await f.close();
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
        (log) => log.includes("scrub"),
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
  "a video's scrub proxy is made before its filmstrip and filmstrips queued earlier",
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
      // The timeline asks for filmstrips as it opens, before the viewer asks for scrub proxies.
      await f.media.request(f.project, "one.mp4", "filmstrip");
      await until(started, (jobs) => jobs.length === 1);
      await f.media.request(f.project, "two.mp4", "filmstrip");
      await writeFile(`${f.release}-one.mp4`, "release worker");
      expect(await until(started, (jobs) => jobs.length === 2)).toEqual([
        "scrub one.mp4",
        "scrub two.mp4",
      ]);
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
