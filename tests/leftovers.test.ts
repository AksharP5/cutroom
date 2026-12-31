import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sweepLeftovers } from "../src/server/projects/leftovers";
import { ownerMark } from "../src/server/unfinished";
import { browserExecutable } from "../src/server/hyperframes/render";

async function until(what: string, done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(50);
  }
}

test("opening a project clears only unfinished files whose Cutroom is gone", async () => {
  const path = await mkdtemp(join(tmpdir(), "cutroom-leftovers-"));
  const ended = Bun.spawn(["true"]);
  await ended.exited;
  const alive = ownerMark();
  const dead = alive.replace(/\d+$/, String(ended.pid));
  const elsewhere = `${alive.startsWith("0") ? "1" : "0"}${dead.slice(1)}`;
  const key = "a".repeat(64);
  const part = `${crypto.randomUUID()}.part.mp4`;
  const cache = ".cutroom/cache";
  const write = async (file: string, daysOld = 0) => {
    const at = join(path, file);
    await mkdir(dirname(at), { recursive: true });
    await writeFile(at, "footage");
    const then = new Date(Date.now() - daysOld * 24 * 3600_000);
    await utimes(at, then, then);
    if (dirname(file) !== "mattes") await utimes(dirname(at), then, then);
  };
  const kept: [string, number?][] = [
    // Finished, and as old as the leftovers.
    [`${cache}/${key}/proxy.mp4`, 9],
    [`mattes/shot 0-00 to 0-09.mp4`, 9],
    ["renders/Cut Resolve/Cut.fcpxml", 9],
    // Another running Cutroom's.
    [`${cache}/.media-${alive}-abc123/scrub.mp4`, 9],
    [`${cache}/.pieces-${alive}-${key}/0.m4s`],
    [`${cache}/.media-${elsewhere}-abc123/scrub.mp4`],
    [`mattes/.${alive}-${part}`],
    [`renders/Now Resolve/.cutroom-render-${alive}-abc123/Sound/a.wav`],
    // An older Cutroom's, which could still be writing.
    [`${cache}/.media-abc123/scrub.mp4`],
    // The person's own.
    ["mattes/.notes.part.mp4", 9],
    ["renders/.media-abc123/a.mp4", 9],
    [".media-abc123/a.mp4", 9],
  ];
  const cleared: [string, number?][] = [
    [`${cache}/.media-${dead}-abc123/scrub.mp4`],
    [`${cache}/probes/.media-${dead}-abc123/probe.json`],
    [`${cache}/thumbnails/.media-${dead}-abc123/thumbnail.jpg`],
    [`${cache}/.pieces-${dead}-${key}/0.m4s`],
    [`${cache}/loudness/.work-${dead}-abc123/main.wav`],
    [`mattes/.${dead}-${part}`],
    [`renders/Lost Resolve/.cutroom-render-${dead}-abc123/Sound/a.wav`],
    [`${cache}/.media-${elsewhere}-def456/scrub.mp4`, 2],
    [`${cache}/.media-def456/scrub.mp4`, 2],
    [`${cache}/.pieces-${key}/0.m4s`, 2],
    [`mattes/.${part}`, 2],
  ];
  try {
    for (const [file, days] of [...kept, ...cleared]) await write(file, days);
    // The folder's own time stays old while a file in it is written.
    const busy = join(path, cache, ".pieces-" + "b".repeat(64));
    await mkdir(busy);
    await writeFile(join(busy, "0.m4s"), "footage");
    await utimes(busy, new Date(0), new Date(0));

    await sweepLeftovers({ path });

    const left = (files: [string, number?][]) =>
      files
        .map(([file]) => file)
        .filter((file) => existsSync(join(path, file)));
    expect(left(kept)).toEqual(kept.map(([file]) => file));
    expect(left(cleared)).toEqual([]);
    expect(existsSync(busy)).toBe(true);
    expect((await readdir(join(path, "renders"))).sort()).toEqual([
      ".media-abc123",
      "Cut Resolve",
      "Now Resolve",
    ]);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("ffmpeg") || process.platform === "win32")(
  "a killed Cutroom's jobs stop, and the next one clears what they left",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-killed-"));
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${probe.port}/api`;
    await probe.stop(true);
    const start = async () => {
      const server = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../src/server/index.ts")],
        {
          stdout: "ignore",
          stderr: "ignore",
          env: {
            ...process.env,
            CUTROOM_PORT: new URL(url).port,
            CUTROOM_DATA_DIR: join(root, "data"),
            CUTROOM_PROJECTS_DIR: join(root, "projects"),
          },
        },
      );
      await until("the server answers", () =>
        fetch(`${url}/cutroom/projects`).then(
          ({ ok }) => ok,
          () => false,
        ),
      );
      return server;
    };
    const post = (path: string, body?: object) =>
      fetch(url + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(url).origin,
        },
        body: body && JSON.stringify(body),
      });
    const processes = async () =>
      (await Bun.$`ps -A -o pid=,ppid=,stat=`.text())
        .trim()
        .split("\n")
        .map((line) => {
          const [pid, parent, state] = line.trim().split(/\s+/);
          return { pid: Number(pid), parent: Number(parent), state: state! };
        })
        .filter(({ state }) => !state.startsWith("Z"));
    let server = await start();
    let jobs: number[] = [];
    try {
      const project: { id: string; path: string } = await (
        await post("/cutroom/projects", { name: "Killed", duration: 600 })
      ).json();
      const second = join(root, "second.mp4");
      await Bun.$`ffmpeg -v error -f lavfi -i testsrc2=s=1280x720:r=30:d=1 -f lavfi -i sine=r=48000:d=1 -c:v libx264 -preset ultrafast -c:a aac ${second}`;
      await Bun.$`ffmpeg -v error -stream_loop 599 -i ${second} -c copy ${join(project.path, "long.mp4")}`;
      await writeFile(
        join(project.path, "index.html"),
        '<main data-composition-id="main" data-width="1280" data-height="720" data-fps="30" data-duration="600"><video id="v" class="clip" src="long.mp4" data-start="0" data-duration="600" data-has-audio="true" data-track-index="0"></video></main>',
      );
      const cache = join(project.path, ".cutroom/cache");
      const unfinished = async () =>
        (await readdir(cache, { recursive: true }).catch(() => []))
          .map((file) => basename(file))
          .filter((name) => /^\.(?:media|work)-/.test(name));
      const scrub = () =>
        fetch(
          `${url}/cutroom/projects/${project.id}/media/scrub?path=long.mp4`,
        );
      void fetch(`${url}/projects/${project.id}/loudness`).catch(() => {});
      await until("both jobs have scratch directories", async () => {
        // Start the scrub job during playback so it has to pause as soon as it launches.
        await post("/cutroom/media/viewer-active");
        await scrub();
        const names = await unfinished();
        return (
          names.some((name) => name.startsWith(".work-")) &&
          existsSync(join(cache, "probes")) &&
          (await readdir(cache)).some((name) => name.startsWith(".media-"))
        );
      });
      const probes = (await readdir(join(cache, "probes"))).filter(
        (name) => !name.startsWith("."),
      );
      expect(probes).toHaveLength(1);
      await until("playback pauses the scrub job", async () => {
        await post("/cutroom/media/viewer-active");
        const all = await processes();
        const below = (parent: number): typeof all =>
          all
            .filter((process) => process.parent === parent)
            .flatMap((process) => [process, ...below(process.pid)]);
        const started = below(server.pid);
        jobs = started.map(({ pid }) => pid);
        return started.some(({ state }) => state.startsWith("T"));
      });

      server.kill("SIGKILL");
      await server.exited;
      await until("every job stops", async () => {
        const running = await processes();
        return !running.some(({ pid }) => jobs.includes(pid));
      });
      // The loudness check cancels itself; a stopped media worker cannot.
      const left = await unfinished();
      expect(left.length).toBeGreaterThan(0);
      expect(left.filter((name) => name.startsWith(".work-"))).toEqual([]);

      server = await start();
      await until(
        "the leftovers are cleared",
        async () => !(await unfinished()).length,
      );
      expect(await readdir(join(cache, "probes"))).toEqual(probes);
    } finally {
      for (const pid of [server.pid, ...jobs])
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It has ended.
        }
      await server.exited;
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(
  !browserExecutable() || !Bun.which("ffmpeg") || process.platform === "win32",
)(
  "a loudness check left by a killed Cutroom closes its browser, and the next clears its profile",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cut-"));
    const temporary = join(root, "t");
    const project = join(root, "project");
    await mkdir(temporary);
    await mkdir(project);
    // A server that has only started this check, so that nothing else opens a browser.
    const script = join(root, "server.ts");
    await writeFile(
      script,
      `import { startMixWorker } from ${JSON.stringify(join(import.meta.dir, "../src/server/timeline/loudness.ts"))};
const { worker } = startMixWorker(JSON.parse(process.argv[2]));
console.log(worker.pid);
await worker.exited;`,
    );
    const scan = async (seconds: number) => {
      await Bun.$`ffmpeg -v error -y -f lavfi -i sine=r=48000:d=${seconds} ${join(project, "a.wav")}`;
      const chain = '{"version":1,"nodes":[{"type":"reverb","id":"r"}]}';
      await writeFile(
        join(project, "index.html"),
        `<!doctype html><html><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="${seconds}"><audio id="a" class="clip" src="a.wav" data-start="0" data-duration="${seconds}" data-track-index="0" data-fx-chain='${chain}'></audio></main></body></html>`,
      );
      const server = Bun.spawn(
        [
          process.execPath,
          script,
          JSON.stringify({
            projectDir: project,
            entryFile: "index.html",
            sources: {},
            cacheDir: join(project, ".cutroom/cache/loudness"),
            fps: { num: 30, den: 1 },
            durationFrames: seconds * 30,
            clips: { a: { stem: "dialogue", track: 0 } },
          }),
        ],
        { stdout: "pipe", env: { ...process.env, TMPDIR: temporary } },
      );
      const { value } = await server.stdout.getReader().read();
      return { server, worker: Number(new TextDecoder().decode(value)) };
    };
    const browsers = async () =>
      (await Bun.$`ps -A -ww -o pid=,args=`.text())
        .split("\n")
        .filter((line) => line.includes(temporary));
    const left = async () =>
      (await readdir(temporary)).filter((name) =>
        /puppeteer|cutroom-/.test(name),
      );
    let { server, worker } = await scan(600);
    const drawn = () =>
      until("the browser draws a page", async () =>
        (await browsers()).some((line) => line.includes("--type=renderer")),
      );
    const closed = () =>
      until("the browser closes", async () => !(await browsers()).length);
    try {
      await drawn();
      server.kill("SIGKILL");
      await server.exited;
      const killed = Date.now();
      await closed();
      // Left to itself, the check runs 10 more seconds. Chrome's own exit has taken over 4 on CI.
      expect(Date.now() - killed).toBeLessThan(9000);

      // Killed itself, the worker cannot remove what its browser wrote.
      ({ server, worker } = await scan(600));
      await drawn();
      process.kill(worker, "SIGKILL");
      await server.exited;
      await closed();
      expect(await left()).not.toEqual([]);

      const next = await scan(1);
      expect(await next.server.exited).toBe(0);
      expect(await left()).toEqual([]);
    } finally {
      server.kill("SIGKILL");
      try {
        process.kill(worker, "SIGKILL");
      } catch {
        // It has ended.
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
