import { expect, test } from "bun:test";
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

test.skipIf(!tools)(
  "a waiting frame request answers with the frame once it is made, and one that goes away stops waiting",
  async () => {
    const fixture = await projectFixture();
    fixture.app.route(
      "/api/cutroom",
      createMediaRoutes(fixture.store, createMediaService()),
    );
    try {
      const project = await fixture.store.create({ name: "Frames" });
      await clip(join(project.path, "camera.mp4"));
      const frame = (time: number, query = "", signal?: AbortSignal) =>
        fixture.app.request(
          `/api/cutroom/projects/${project.id}/media/frame?path=camera.mp4&time=${time}${query}`,
          { signal },
        );

      // Without waiting, a frame not made yet is still on its way.
      expect((await frame(1)).status).toBe(202);

      // Waiting, the same request answers with the picture, through the probe it needs first.
      const waited = await frame(2, "&wait");
      expect(waited.status).toBe(200);
      expect(waited.headers.get("content-type")).toBe("image/jpeg");
      expect((await waited.arrayBuffer()).byteLength).toBeGreaterThan(0);

      // A request that goes away answers at once that the frame is still on its way.
      const leaving = new AbortController();
      const started = performance.now();
      const pending = frame(3, "&wait", leaving.signal);
      leaving.abort();
      expect((await pending).status).toBe(202);
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      await fixture.close();
    }
  },
  30_000,
);
