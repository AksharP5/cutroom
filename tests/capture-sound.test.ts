import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "@hyperframes/engine";
import { createFileServer } from "@hyperframes/producer";

const fps = { num: 30, den: 1 };

test("a capture page leaves the sounds an export mixes from their files unfetched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-capture-sound-"));
  // One sound clip a second, as a cut talking head links under each shot.
  const sounds = Array.from(
    { length: 120 },
    (_, i) =>
      `<audio id="sound-${i}" src="talk.m4a" data-start="${i}" data-duration="1" data-media-start="${i}" data-track-index="1"></audio>`,
  ).join("\n");
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="320" data-height="180" data-duration="120">
<div id="title" class="clip" data-start="0" data-duration="120" data-track-index="0">Title</div>
${sounds}
</main></body></html>`,
  );
  const server = await createFileServer({ projectDir: dir, port: 0, fps });
  const session = await createCaptureSession(server.url, join(dir, "frames"), {
    width: 320,
    height: 180,
    fps,
    format: "jpeg",
  });
  const fetched: string[] = [];
  session.page.on("request", (request) => {
    if (request.url().endsWith(".m4a")) fetched.push(request.url());
  });
  try {
    await initializeSession(session);
    expect(fetched).toEqual([]);
  } finally {
    await closeCaptureSession(session);
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
