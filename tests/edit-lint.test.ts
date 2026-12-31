import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinter } from "../src/server/hyperframes/lint";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { LintReportSchema } from "../src/shared/lint";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";
import { projectFixture } from "./project-fixture";

test("an unexportable recording is named once, even with linked audio and repeated cuts", async () => {
  const linter = createLinter();
  const recording = "assets/50%25%20%5Btake%5D.mp4";
  try {
    const result = await linter.html(
      `<main data-composition-id="main" data-duration="4" data-no-timeline>
<video id="camera" src="./assets/50% [take].mp4" muted data-start="0" data-duration="1" data-track-index="0"></video>
<audio id="sound" src="${recording}" data-start="0" data-duration="1" data-track-index="1"></audio>
<video id="again" src="${recording}" muted data-start="1" data-duration="1" data-track-index="0"></video>
<video id="literal" src="assets/50%25%20done.mp4" muted data-start="2" data-duration="1" data-track-index="0"></video>
<img id="still" src="assets/50%25%20%5Btake%5D.png" data-start="3" data-duration="1" data-track-index="0">
</main>`,
      { compSrcPath: "index.html" },
    );
    expect(
      result.findings.filter(({ code }) => code === "media_path_pattern"),
    ).toMatchObject([
      {
        elementId: "camera",
        message: expect.stringContaining("assets/50% [take].mp4"),
        fixHint: expect.stringContaining("media_rename"),
      },
    ]);
  } finally {
    await linter.close();
  }
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "lint names a recording with unreadable linked audio once and follows an in-place repair",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cutroom-recording-lint-"));
    const linter = createLinter();
    try {
      const path = join(dir, "A cam.mkv");
      const made = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        ...["-f", "lavfi", "-i", "color=s=64x64:d=2"],
        ...["-f", "lavfi", "-i", "sine=d=2"],
        ...["-c:v", "libx264", "-c:a", "flac", "-write_crc32", "0", path],
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
      const original = await Bun.file(path).bytes();
      const broken = Buffer.from(original);
      broken.write("A_NONE", broken.indexOf("A_FLAC"));
      await writeFile(path, broken);
      await writeFile(
        join(dir, "index.html"),
        `<main data-composition-id="main" data-duration="2" data-no-timeline>
<video id="cam" src="A%20cam.mkv" muted data-start="0" data-duration="2" data-track-index="0"></video>
<audio id="mic" src="A%20cam.mkv" data-start="0" data-duration="1" data-track-index="1"></audio>
<audio id="later" src="./A cam.mkv" data-start="1" data-duration="1" data-track-index="1"></audio>
</main>`,
      );
      const warnings = async () =>
        (await linter.project(dir)).results[0]!.result.findings.filter(
          ({ code }) => code === "unreadable_audio",
        );
      expect(await warnings()).toMatchObject([
        {
          severity: "warning",
          elementId: "mic",
          message: expect.stringContaining("A cam.mkv"),
        },
      ]);
      await writeFile(path, original);
      expect(await warnings()).toEqual([]);
    } finally {
      await linter.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("an unopened timeline's crop warning follows head and track changes without HTML edits", async () => {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  try {
    const created = await project.store.create({ name: "Framing" });
    await writeFile(
      join(created.path, "Other.html"),
      `<main data-composition-id="other" data-duration="2" data-no-timeline>
<video id="cam" src="cam.mp4" muted data-start="0" data-duration="2" data-track-index="1" data-link="take" data-cutroom-scene="side"></video>
<video id="screen" src="screen.mp4" muted data-start="0" data-duration="2" data-track-index="0" data-link="take" data-cutroom-scene="side"></video>
</main>`,
    );
    const document = await project.store.document(created);
    const settings = emptyTimelineSettings();
    document.timelines["Other.html"] = settings;
    const camera = newTrack(1, "video");
    settings.tracks.push(camera);
    const size = { width: 1920, height: 1080 };
    settings.sources = {
      "cam.mp4": { role: "camera", size },
      "screen.mp4": { role: "screen", size },
    };
    const crops = async () => {
      await writeFile(
        join(created.path, "cutroom.json"),
        JSON.stringify(document),
      );
      const response = await project.app.request(
        `/api/projects/${created.id}/lint?composition=index.html`,
      );
      return LintReportSchema.parse(await response.json()).findings.filter(
        ({ code }) => code === "scene_head_cropped",
      );
    };
    expect(await crops()).toHaveLength(0);
    settings.sources["cam.mp4"]!.head = {
      x: 0.33,
      y: 0.1,
      width: 0.34,
      height: 0.65,
    };
    expect(await crops()).toHaveLength(1);
    camera.enabled = false;
    expect(await crops()).toHaveLength(0);
  } finally {
    await editor.dispose();
    await project.close();
  }
});

test("lint warns about a sliver between clips, a cropped head and a Camera half piece left empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-lint-"));
  const linter = createLinter();
  try {
    const video = (
      id: string,
      src: string,
      start: number,
      duration: number,
      track: number,
      link: string,
      scene: string,
      hidden = false,
    ) =>
      `<video id="${id}" class="clip" src="${src}" muted data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="${track}" data-link="${link}" data-cutroom-scene="${scene}"${hidden ? " data-hidden" : ""}></video>`;
    const sound = (id: string, start: number, duration: number, link: string) =>
      `<audio id="${id}" class="clip" src="camera.mp4" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="3" data-link="${link}"></audio>`;
    await writeFile(
      join(dir, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="25" data-width="1920" data-height="1080" data-duration="10" data-no-timeline>
${video("camera-a", "camera.mp4", 0, 2, 0, "a", "camera")}
${sound("sound-a", 0, 2, "a")}
${video("camera-b", "camera.mp4", 2.04, 1.96, 0, "b", "camera")}
${sound("sound-b", 2.04, 1.96, "b")}
${video("camera-c", "camera.mp4", 4, 4, 0, "c", "half")}
${video("screen-c", "screen.mp4", 4, 4, 1, "c", "half", true)}
<div id="graphic" class="clip" data-start="5" data-duration="2" data-track-index="2">Graphic</div>
${video("camera-d", "camera.mp4", 8, 2, 0, "d", "side")}
${video("screen-d", "screen.mp4", 8, 2, 1, "d", "side")}
</main></body></html>`,
    );
    const size = { width: 1920, height: 1080 };
    await writeFile(
      join(dir, "cutroom.json"),
      JSON.stringify({
        schemaVersion: 2,
        annotations: [],
        transcripts: [],
        timelines: {
          "index.html": {
            tracks: [],
            markers: [],
            range: { in: null, out: null },
            sources: {
              "camera.mp4": {
                role: "camera",
                size,
                head: { x: 0.33, y: 0.1, width: 0.34, height: 0.65 },
              },
              "screen.mp4": { role: "screen", size },
            },
          },
        },
      }),
    );

    const expected = [
      {
        code: "sliver_gap",
        elementId: "camera-b",
        message: "1 empty frame at 00:00:02:00 before this clip.",
      },
      {
        code: "scene_head_cropped",
        elementId: "camera-d",
        message:
          "Side by side crops the head in camera.mp4 on 1 piece, first at 00:00:08:00.",
      },
      {
        code: "scene_empty_lead_in",
        elementId: "camera-c",
        message: "Camera half at 00:00:04:00 waits 1.00 s for its graphic.",
      },
    ];
    const warnings = (
      findings: {
        code: string;
        severity: string;
        elementId?: string;
        message: string;
      }[],
    ) =>
      findings
        .filter(({ severity }) => severity === "warning")
        .map(({ code, elementId, message }) => ({ code, elementId, message }));

    const project = await linter.project(dir);
    expect(warnings(project.results[0]!.result.findings)).toEqual(expected);
    const html = await linter.html(
      await Bun.file(join(dir, "index.html")).text(),
      {
        filePath: join(dir, "index.html"),
        compSrcPath: "index.html",
      },
    );
    expect(warnings(html.findings)).toEqual(expected);
    expect(html.warningCount).toBe(expected.length);
    expect(project.totalWarnings).toBe(expected.length);
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("lint names the cut a scene change misses by a few frames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scene-flash-"));
  const linter = createLinter();
  try {
    const side =
      'data-cutroom-scene-steps="[{&quot;frame&quot;:0,&quot;value&quot;:&quot;camera&quot;},{&quot;frame&quot;:1,&quot;value&quot;:&quot;side&quot;}]" data-cutroom-keyframes="position 0 0 0 hold, 0.04 640 0 hold; scale 0 1 1 hold, 0.04 1 1 hold; crop 0 0 0 0 0 hold, 0.04 0 640 0 640 hold"';
    await writeFile(
      join(dir, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="25" data-width="1920" data-height="1080" data-duration="6" data-no-timeline>
<video id="screen-a" class="clip" src="screen.mp4" muted data-start="0" data-duration="2" data-track-index="0" data-link="a" data-cutroom-scene="camera" data-hidden></video>
<video id="screen-b" class="clip" src="screen.mp4" muted data-start="2" data-duration="4" data-media-start="3" data-track-index="0" data-link="b" data-cutroom-scene="side"></video>
<video id="camera-a" class="clip" src="camera.mp4" muted data-start="0" data-duration="2" data-track-index="1" data-link="a" data-cutroom-scene="camera"></video>
<video id="camera-b" class="clip" src="camera.mp4" muted data-start="2" data-duration="4" data-media-start="3" data-track-index="1" data-link="b" ${side}></video>
</main></body></html>`,
    );
    const size = { width: 1920, height: 1080 };
    const head = { x: 0.4, y: 0.1, width: 0.2, height: 0.5 };
    await writeFile(
      join(dir, "cutroom.json"),
      JSON.stringify({
        schemaVersion: 2,
        annotations: [],
        transcripts: [],
        timelines: {
          "index.html": {
            tracks: [],
            markers: [],
            range: { in: null, out: null },
            sources: {
              "camera.mp4": { role: "camera", size, head },
              "screen.mp4": { role: "screen", size },
            },
          },
        },
      }),
    );
    const { results } = await linter.project(dir);
    expect(
      results[0]!.result.findings.filter(
        ({ severity }) => severity === "warning",
      ),
    ).toMatchObject([
      {
        code: "scene_flash",
        elementId: "camera-b",
        message: "Camera shows for 1 frame beside the cut at 00:00:02:00.",
        fixHint: "Set the scene change on the cut, frame 50.",
      },
    ]);
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
});
