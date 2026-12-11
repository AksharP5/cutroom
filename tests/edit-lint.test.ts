import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinter } from "../src/server/hyperframes/lint";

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
