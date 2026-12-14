import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createMediaRoutes } from "../src/server/media/routes";
import { createMediaService } from "../src/server/media/service";
import { projectFixture } from "./project-fixture";

const tools = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

async function clip(path: string) {
  const child = Bun.spawn(
    [
      "ffmpeg",
      ...["-v", "error", "-f", "lavfi", "-i"],
      "testsrc2=size=320x180:rate=30:duration=4",
      ...["-c:v", "libx264", "-preset", "ultrafast", path],
    ],
    { stderr: "pipe" },
  );
  if ((await child.exited) !== 0)
    throw new Error(await new Response(child.stderr).text());
}

async function setup() {
  const fixture = await projectFixture();
  const media = createMediaService();
  fixture.app.route("/api/cutroom", createMediaRoutes(fixture.store, media));
  const project = await fixture.store.create({ name: "Frames" });
  await clip(join(project.path, "camera.mp4"));
  const frame = (time: number, query = "", signal?: AbortSignal) =>
    fixture.app.request(
      `/api/cutroom/projects/${project.id}/media/frame?path=camera.mp4&time=${time}${query}`,
      { signal },
    );
  const frames = async () =>
    (
      await readdir(join(project.path, ".cutroom/cache"), { recursive: true })
    ).filter((name) => name.endsWith("frame.jpg")).length;
  return { fixture, media, project, frame, frames };
}

test.skipIf(!tools)(
  "a waiting frame request answers with the frame once it is made, and one that leaves mid-wait stops waiting without the frame being made twice",
  async () => {
    const { fixture, media, project, frame, frames } = await setup();
    try {
      // Without waiting, a frame not made yet is still on its way.
      expect((await frame(1)).status).toBe(202);

      // Waiting, the same kind of request answers with the picture, through the probe first.
      const waited = await frame(2, "&wait");
      expect(waited.status).toBe(200);
      expect(waited.headers.get("content-type")).toBe("image/jpeg");
      expect((await waited.arrayBuffer()).byteLength).toBeGreaterThan(0);

      // A request that leaves while its frame is being made answers at once that the frame is
      // still on its way. The frame is still made, once, and a later request reads it.
      const leaving = new AbortController();
      const started = performance.now();
      const pending = frame(3, "&wait", leaving.signal);
      await Bun.sleep(20);
      leaving.abort();
      expect((await pending).status).toBe(202);
      expect(performance.now() - started).toBeLessThan(150);
      // The job carries on with no one left holding on, and is not started a second time.
      const again = await media.request(project, "camera.mp4", "frame", 3);
      const job = again.job!;
      expect(job.waiting).toBe(0);
      expect((await media.request(project, "camera.mp4", "frame", 3)).job).toBe(
        job,
      );
      await job.finished.promise;
      expect(job.machine.state.status).toBe("done");
      expect((await frame(3, "&wait")).status).toBe(200);
      expect((await frame(1, "&wait")).status).toBe(200);
      expect(await frames()).toBe(3);
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!tools)(
  "frames a request holds on for are made before frames nobody waits for, in the order they were asked for",
  async () => {
    const { fixture, media, project } = await setup();
    try {
      const ask = (time: number) =>
        media.request(project, "camera.mp4", "frame", time);
      for (;;) {
        const probe = await media.request(project, "camera.mp4", "probe");
        if (probe.artifact) break;
        await Bun.sleep(20);
      }
      // Two frames take both frame workers; three more queue behind them.
      const running = [await ask(0), await ask(0.5)];
      const held = await ask(1);
      const left = await ask(1.5);
      const latest = await ask(2);
      const signal = new AbortController().signal;
      const holds = [held, latest].map(({ job }) =>
        media.hold(job!, signal, 10_000),
      );
      await Promise.all(running.map(({ job }) => job!.finished.promise));
      await Bun.sleep(0);
      // Without a hold the latest asked would go first; held, the oldest held frame does.
      expect(held.job!.machine.state.status).not.toBe("queued");
      expect(latest.job!.machine.state.status).not.toBe("queued");
      expect(left.job!.machine.state.status).toBe("queued");
      expect(await Promise.all(holds)).toEqual([true, true]);
      await left.job!.finished.promise;
      expect(left.job!.machine.state.status).toBe("done");
    } finally {
      await media.dispose();
      await fixture.close();
    }
  },
  30_000,
);
