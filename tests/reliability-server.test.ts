import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  mediaArtifacts,
  mediaCacheFolder,
  mediaCacheKey,
  mediaFingerprint,
} from "../src/server/media/cacheKeys";
import { createMediaService } from "../src/server/media/service";
import { parseComposition } from "../src/server/timeline/composition";
import { scanLoudness } from "../src/server/timeline/loudness";
import { createWorkspaceRoutes } from "../src/server/workspace";
import type { LoudnessReport } from "../src/shared/timeline/loudness";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 5_000;
  while (true) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error("Condition did not settle in time.");
    await Bun.sleep(10);
  }
}

function makeReport(lufs: number): LoudnessReport {
  return {
    lufs,
    range: 4.2,
    truePeak: -1.5,
    loudest: [{ start: 0, end: 90, lufs }],
    quietest: [{ start: 0, end: 90, lufs }],
    stems: {
      dialogue: { lufs, peak: -1.5, tracks: [0] },
      music: { lufs: null, peak: null, tracks: [] },
      effects: { lufs: null, peak: null, tracks: [] },
    },
  };
}

function fakeWorker(key: string) {
  const queue: Array<
    | { type: "key"; key: string; report?: LoudnessReport }
    | { type: "report"; report: LoudnessReport }
  > = [];
  let wakeup: (() => void) | undefined;
  let closed = false;
  let killed = false;
  const push = (
    event:
      | { type: "key"; key: string; report?: LoudnessReport }
      | { type: "report"; report: LoudnessReport },
  ) => {
    if (closed) return;
    queue.push(event);
    wakeup?.();
    wakeup = undefined;
  };
  const end = () => {
    closed = true;
    wakeup?.();
    wakeup = undefined;
  };
  async function* events() {
    while (true) {
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        wakeup = resolve;
      });
    }
  }
  return {
    handle: {
      worker: {
        kill() {
          killed = true;
          end();
        },
      },
      events: events(),
    },
    emitKey(report?: LoudnessReport) {
      push({ type: "key", key, report });
    },
    emitReport(report: LoudnessReport) {
      push({ type: "report", report });
      end();
    },
    get killed() {
      return killed;
    },
  };
}

test("workspace SSE closes cleanly on watcher error and unsubscribes all listeners", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Watcher error" });
    const watcher = Object.assign(new EventEmitter(), {
      closed: false,
      close() {
        this.closed = true;
      },
    });
    const counts = {
      preview: 0,
      animation: 0,
      mattes: 0,
      exports: 0,
      variables: 0,
    };
    const app = createWorkspaceRoutes({
      projects: fixture.store,
      review: fixture.review,
      dataDir: fixture.directory,
      projectsDir: fixture.store.projectsDir,
      mcpCommand: "cutroom-mcp",
      subscribePreview: async () => {
        counts.preview++;
        return () => {
          counts.preview--;
        };
      },
      subscribeAnimationFeedback: () => {
        counts.animation++;
        return () => {
          counts.animation--;
        };
      },
      subscribeMattes: () => {
        counts.mattes++;
        return () => {
          counts.mattes--;
        };
      },
      subscribeExports: () => {
        counts.exports++;
        return () => {
          counts.exports--;
        };
      },
      subscribeVariables: () => {
        counts.variables++;
        return () => {
          counts.variables--;
        };
      },
      watch: () => watcher,
    });

    const response = await app.request(`/projects/${project.id}/events`);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("event: ready");
    expect(counts).toEqual({
      preview: 1,
      animation: 1,
      mattes: 1,
      exports: 1,
      variables: 1,
    });

    watcher.emit(
      "error",
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    let done = false;
    while (!done) {
      const next = await reader.read();
      done = next.done;
    }
    expect(watcher.closed).toBe(true);
    expect(counts).toEqual({
      preview: 0,
      animation: 0,
      mattes: 0,
      exports: 0,
      variables: 0,
    });
  } finally {
    await fixture.close();
  }
});

test("workspace SSE cleans up all subscriptions when watch() throws synchronously", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Watch throw" });
    const subscribed = {
      preview: 0,
      animation: 0,
      mattes: 0,
      exports: 0,
      variables: 0,
    };
    const active = { ...subscribed };
    const app = createWorkspaceRoutes({
      projects: fixture.store,
      review: fixture.review,
      dataDir: fixture.directory,
      projectsDir: fixture.store.projectsDir,
      mcpCommand: "cutroom-mcp",
      subscribePreview: async () => {
        subscribed.preview++;
        active.preview++;
        return () => {
          active.preview--;
        };
      },
      subscribeAnimationFeedback: () => {
        subscribed.animation++;
        active.animation++;
        return () => {
          active.animation--;
        };
      },
      subscribeMattes: () => {
        subscribed.mattes++;
        active.mattes++;
        return () => {
          active.mattes--;
        };
      },
      subscribeExports: () => {
        subscribed.exports++;
        active.exports++;
        return () => {
          active.exports--;
        };
      },
      subscribeVariables: () => {
        subscribed.variables++;
        active.variables++;
        return () => {
          active.variables--;
        };
      },
      watch: () => {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
    });

    const response = await app.request(`/projects/${project.id}/events`);
    const reader = response.body!.getReader();
    while (!(await reader.read()).done) {
      // Drain until streamSSE closes on error.
    }
    expect(subscribed).toEqual({
      preview: 1,
      animation: 1,
      mattes: 1,
      exports: 1,
      variables: 1,
    });
    expect(active).toEqual({
      preview: 0,
      animation: 0,
      mattes: 0,
      exports: 0,
      variables: 0,
    });
  } finally {
    await fixture.close();
  }
});

test.skipIf(process.platform === "win32")(
  "aborting proxyPiece kills the spawned FFmpeg extraction and pre-aborted signals spawn nothing",
  async () => {
    const fixture = await projectFixture();
    const pidFile = join(fixture.directory, "ffmpeg.pid");
    const spawnLog = join(fixture.directory, "ffmpeg.spawns");
    const fakeFfmpeg = join(fixture.directory, "fake-ffmpeg.sh");
    await writeFile(
      fakeFfmpeg,
      [
        "#!/bin/sh",
        `echo $$ >> ${JSON.stringify(spawnLog)}`,
        `echo $$ > ${JSON.stringify(pidFile)}`,
        "exec sleep 30",
      ].join("\n"),
    );
    await chmod(fakeFfmpeg, 0o755);

    const media = createMediaService({ ffmpeg: fakeFfmpeg });
    try {
      const project = await fixture.store.create({
        name: "Proxy extract abort",
      });
      const sourcePath = join(project.path, "clip.mp4");
      await writeFile(sourcePath, "hevc-fixture");
      const info = await stat(sourcePath, { bigint: true });
      const identity = mediaFingerprint(sourcePath, info);

      const writeCache = async (
        kind: "probe" | "pieces" | "proxy",
        content: string,
      ) => {
        const key = mediaCacheKey(kind, identity);
        const dir = join(project.path, mediaCacheFolder(kind), key);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, mediaArtifacts[kind]), content);
      };

      await writeCache(
        "probe",
        JSON.stringify({
          channels: 2,
          video: {
            width: 1920,
            height: 1080,
            pixelAspect: 1,
            fps: 30,
            duration: 12,
            codec: "hevc",
            browserPlays: false,
            alpha: false,
            hdr: false,
          },
        }),
      );
      await writeCache(
        "pieces",
        JSON.stringify({
          timeBase: "1/30000",
          start: 0,
          audio: "aac",
          videoStart: 0,
          cuts: [4, 8],
          starts: [4, 8],
          end: 12,
        }),
      );
      await writeCache("proxy", "finished-proxy-placeholder");

      // Pre-aborted signal must reject immediately without spawning FFmpeg.
      const alreadyAborted = new AbortController();
      const preReason = new Error("already-aborted");
      alreadyAborted.abort(preReason);
      await expect(
        media.proxyPiece(project, "clip.mp4", 0, alreadyAborted.signal),
      ).rejects.toBe(preReason);
      expect(await Bun.file(spawnLog).exists()).toBe(false);

      // In-flight extraction must kill the spawned FFmpeg process on abort.
      const controller = new AbortController();
      const abortReason = new Error("scrubbed-away");
      const pending = media.proxyPiece(
        project,
        "clip.mp4",
        1,
        controller.signal,
      );

      const pid = await until(
        async () =>
          Number((await readFile(pidFile, "utf8").catch(() => "")).trim()),
        (value) => Number.isInteger(value) && value > 0,
      );

      controller.abort(abortReason);
      await expect(pending).rejects.toBe(abortReason);

      await until(async () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, Boolean);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
);

test("scanLoudness reuses an in-flight worker across concurrent calls and 202 retry polls", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({
      name: "Loudness retry reuse",
    });
    const html = `<main data-composition-id="main" data-duration="4" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="4"></audio></main>`;
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "voice.wav"), "pcm-placeholder");
    const { timeline } = parseComposition(html, emptyTimelineSettings());

    const workers: ReturnType<typeof fakeWorker>[] = [];
    const startWorker = () => {
      const created = fakeWorker("mix-key-1");
      workers.push(created);
      return created.handle;
    };

    const first = scanLoudness(
      { project, composition: "index.html", timeline, sources: {} },
      { startWorker, answerWithinMs: 40 },
    );
    const concurrent = scanLoudness(
      { project, composition: "index.html", timeline, sources: {} },
      { startWorker, answerWithinMs: 40 },
    );

    // Both initial and concurrent calls share the single spawned worker before 202 timeout.
    expect(await first).toBeNull();
    expect(await concurrent).toBeNull();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.killed).toBe(false);

    // Worker reports its semantic key while still measuring.
    workers[0]!.emitKey();

    // Subsequent 202 retry poll must reuse the running scan without spawning another worker.
    // The retry listens for aborts once it waits on a scan; report only after that, or the
    // finished scan is gone before the retry looks for it.
    const retrySignal = new AbortController().signal;
    const listen = retrySignal.addEventListener.bind(retrySignal);
    let retryWaiting = false;
    retrySignal.addEventListener = (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      listen(type, listener, options);
      if (type === "abort") retryWaiting = true;
    };
    const retry = scanLoudness(
      {
        project,
        composition: "index.html",
        timeline,
        sources: {},
        signal: retrySignal,
      },
      { startWorker, answerWithinMs: 500 },
    );
    await until(async () => retryWaiting, Boolean);
    expect(workers).toHaveLength(1);

    const expected = makeReport(-16.2);
    workers[0]!.emitReport(expected);
    expect(await retry).toEqual(expected);
    expect(workers).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("scanLoudness handles input edits during an in-flight scan and respects semantic key matches", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Loudness edit check" });
    const html = `<main data-composition-id="main" data-duration="4" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="4"></audio></main>`;
    const indexPath = join(project.path, "index.html");
    await writeFile(indexPath, html);
    await writeFile(join(project.path, "voice.wav"), "pcm-placeholder");
    const { timeline } = parseComposition(html, emptyTimelineSettings());

    const keys = ["same-audio-key", "same-audio-key", "new-audio-key"];
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const startWorker = () => {
      const created = fakeWorker(keys[workers.length]!);
      workers.push(created);
      return created.handle;
    };

    const initial = scanLoudness(
      { project, composition: "index.html", timeline, sources: {} },
      { startWorker, answerWithinMs: 2_000 },
    );
    await until(
      async () => workers.length,
      (n) => n === 1,
    );
    workers[0]!.emitKey();

    // A non-audio edit changes the HTML on disk, so a check worker computes the semantic key,
    // finds it unchanged, kills itself, and keeps the original scan running.
    const visualEdit = html.replace("</main>", "<div>title</div></main>");
    await writeFile(indexPath, visualEdit);
    const afterVisualEdit = scanLoudness(
      { project, composition: "index.html", timeline, sources: {} },
      { startWorker, answerWithinMs: 2_000 },
    );
    await until(
      async () => workers.length,
      (n) => n === 2,
    );
    workers[1]!.emitKey();
    await until(async () => workers[1]!.killed, Boolean);
    expect(workers[0]!.killed).toBe(false);

    // Another poll after that visual edit reuses the running scan without spawning a 3rd worker.
    const pollAfterVisualEdit = scanLoudness(
      { project, composition: "index.html", timeline, sources: {} },
      { startWorker, answerWithinMs: 2_000 },
    );
    await Bun.sleep(10);
    expect(workers).toHaveLength(2);

    // An audio edit produces a different semantic key and supersedes the old scan.
    const audioEditSources = {
      [indexPath]: html.replace(
        'data-duration="4"',
        'data-duration="4" data-volume="0.5"',
      ),
    };
    const afterAudioEdit = scanLoudness(
      {
        project,
        composition: "index.html",
        timeline,
        sources: audioEditSources,
      },
      { startWorker, answerWithinMs: 2_000 },
    );
    await until(
      async () => workers.length,
      (n) => n === 3,
    );
    const settledOld = Promise.allSettled([
      initial,
      afterVisualEdit,
      pollAfterVisualEdit,
    ]);
    workers[2]!.emitKey();
    await until(async () => workers[0]!.killed, Boolean);

    const results = await settledOld;
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected")
        expect(String(result.reason)).toContain("mix changed");
    }

    const updated = makeReport(-19.5);
    workers[2]!.emitReport(updated);
    expect(await afterAudioEdit).toEqual(updated);
  } finally {
    await fixture.close();
  }
});

test("scanLoudness unblocks promptly on abort, keeps shared scans alive, and stops unwaited scans", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Loudness abort" });
    const html = `<main data-composition-id="main" data-duration="4" data-fps="30"><audio id="voice" src="voice.wav" data-start="0" data-duration="4"></audio></main>`;
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "voice.wav"), "pcm-placeholder");
    const { timeline } = parseComposition(html, emptyTimelineSettings());

    const workers: ReturnType<typeof fakeWorker>[] = [];
    const startWorker = () => {
      const created = fakeWorker("abort-key");
      workers.push(created);
      return created.handle;
    };

    // Pre-aborted signal returns null immediately without spawning a worker.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await scanLoudness(
        {
          project,
          composition: "index.html",
          timeline,
          sources: {},
          signal: preAborted.signal,
        },
        { startWorker, answerWithinMs: 10_000 },
      ),
    ).toBeNull();
    expect(workers).toHaveLength(0);

    // Two waiters share one worker; aborting only the first unblocks it immediately while
    // keeping the worker alive for the second waiter.
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = scanLoudness(
      {
        project,
        composition: "index.html",
        timeline,
        sources: {},
        signal: firstController.signal,
      },
      { startWorker, answerWithinMs: 10_000 },
    );
    const second = scanLoudness(
      {
        project,
        composition: "index.html",
        timeline,
        sources: {},
        signal: secondController.signal,
      },
      { startWorker, answerWithinMs: 10_000 },
    );
    await until(
      async () => workers.length,
      (n) => n === 1,
    );
    workers[0]!.emitKey();

    const startedAt = performance.now();
    firstController.abort();
    expect(await first).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(workers[0]!.killed).toBe(false);

    // Aborting the final remaining waiter stops the worker immediately.
    const stopStartedAt = performance.now();
    secondController.abort();
    expect(await second).toBeNull();
    expect(performance.now() - stopStartedAt).toBeLessThan(500);
    expect(workers[0]!.killed).toBe(true);
  } finally {
    await fixture.close();
  }
});
