import { expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as studio from "@hyperframes/studio-server";
import { createStudioApi } from "@hyperframes/studio-server";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createThumbnailRenderer } from "../src/server/hyperframes/thumbnails";
import { LIBRARY_RELEASE } from "../src/server/library/registry";
import { frameCaptureUrl } from "../src/client/review";
import { posterUrl } from "../src/client/home";
import { captureFixture, frameColor } from "./frame-capture-fixture";

/** The project's MP4, exported as the API does by default, or only some of its frames. */
async function exportedVideo(
  { baseUrl, project }: Awaited<ReturnType<typeof captureFixture>>,
  range?: { start: number; end: number },
) {
  const render = await fetch(
    `${baseUrl}/api/projects/${project.id}/${range ? "export" : "render"}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        range
          ? {
              range,
              quality: "draft",
              format: "mp4",
              filename: "part.mp4",
              directory: project.path,
            }
          : { fps: 12, quality: "draft", format: "mp4", telemetryOptOut: true },
      ),
    },
  );
  expect(render.status).toBe(200);
  const { jobId } = z.object({ jobId: z.string() }).parse(await render.json());
  const progress = await fetch(`${baseUrl}/api/render/${jobId}/progress`);
  expect(await progress.text()).toContain('"status":"complete"');
  const video = await fetch(`${baseUrl}/api/render/${jobId}/download`);
  expect(video.status).toBe(200);
  return new Uint8Array(await video.arrayBuffer());
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "MCP, editor frames, and MP4 exports seek after asynchronous scene setup",
  async () => {
    const fixture = await captureFixture();
    const client = new Client({ name: "frame-seek-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${fixture.baseUrl}/mcp`)),
      );
      for (const [frame, expected] of [
        [45, "green"],
        [75, "blue"],
        [15, "red"],
        [60, "blue"],
        [30, "green"],
        [0, "red"],
      ] as const) {
        const result = CallToolResultSchema.parse(
          await client.callTool({
            name: "timeline_view",
            arguments: { projectId: fixture.project.id, frame },
          }),
        );
        expect(result.isError).not.toBe(true);
        const image = result.content.find((item) => item.type === "image");
        if (!image || image.type !== "image")
          throw new Error("MCP returned no frame");
        expect(await frameColor(Buffer.from(image.data, "base64"))).toBe(
          expected,
        );
      }
      const frame = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
          time: 1.5,
          compositionPath: "index.html",
        })}`,
      );
      expect(frame.status).toBe(200);
      expect(await frameColor(new Uint8Array(await frame.arrayBuffer()))).toBe(
        "green",
      );

      // MP4 uses the producer's separate readiness gate, not thumbnails.capture.
      expect(await frameColor(await exportedVideo(fixture), 1.5)).toBe("green");
    } finally {
      await client.close();
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a canvas scene placed later in the film draws its own time",
  async () => {
    const fixture = await captureFixture();
    const scene = (name: string, type: string) =>
      writeFile(
        join(fixture.project.path, `${name}.html`),
        `<!doctype html><html><body><div data-composition-id="${name}" data-no-timeline data-width="320" data-height="240" data-duration="1">
          <canvas id="${name}-canvas" width="320" height="240"></canvas>
          <script${type}>
            const context = document.getElementById("${name}-canvas").getContext("2d");
            window.addEventListener("hf-seek", (event) => {
              context.fillStyle = event.detail.time < 0.5 ? "lime" : "blue";
              context.fillRect(0, 0, 320, 240);
            });
          </script>
        </div></body></html>`,
      );
    try {
      await Promise.all([
        scene("classic", ""),
        scene("module", ' type="module"'),
        writeFile(
          join(fixture.project.path, "index.html"),
          `<!doctype html><html><head><style>html,body{margin:0}.clip{position:absolute;inset:0}</style></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="3">
            <div id="first" class="clip" data-composition-id="classic" data-composition-src="classic.html" data-start="1" data-duration="1" data-track-index="0"></div>
            <div id="second" class="clip" data-composition-id="module" data-composition-src="module.html" data-start="2" data-duration="1" data-track-index="0"></div>
          </main></body></html>`,
        ),
      ]);
      const times = [
        [1.25, "green"],
        [1.75, "blue"],
        [2.25, "green"],
        [2.75, "blue"],
      ] as const;
      for (const [time, expected] of times) {
        const frame = await fetch(
          `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
            time,
            compositionPath: "index.html",
          })}`,
        );
        expect(frame.status).toBe(200);
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe(expected);
      }
      const video = await exportedVideo(fixture);
      for (const [time, expected] of times)
        expect(await frameColor(video, time)).toBe(expected);
    } finally {
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "stills and exports draw a WebGPU canvas",
  async () => {
    const fixture = await captureFixture();
    try {
      await writeFile(
        join(fixture.project.path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:white}</style></head>
        <body><main data-composition-id="main" data-requires-webgpu data-width="320" data-height="240" data-fps="30" data-duration="2">
          <canvas id="gpu" width="320" height="240"></canvas>
        </main><script>
          window.__timelines = {};
          window.__hf = {buildReady: {gpu: (async () => {
            const device = await (await navigator.gpu.requestAdapter()).requestDevice();
            const context = document.getElementById("gpu").getContext("webgpu");
            context.configure({device, format: navigator.gpu.getPreferredCanvasFormat()});
            const draw = (time) => {
              const commands = device.createCommandEncoder();
              commands.beginRenderPass({colorAttachments: [{
                view: context.getCurrentTexture().createView(),
                clearValue: time < 1 ? [0, 1, 0, 1] : [0, 0, 1, 1],
                loadOp: "clear", storeOp: "store",
              }]}).end();
              device.queue.submit([commands.finish()]);
            };
            window.addEventListener("hf-seek", ({detail}) => {
              draw(detail.time);
              detail.waitUntil(device.queue.onSubmittedWorkDone());
            });
            draw(0);
          })()}};
        </script></body></html>`,
      );
      for (const [time, expected] of [
        [0.5, "green"],
        [1.5, "blue"],
      ] as const) {
        const frame = await fetch(
          `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
            time,
            compositionPath: "index.html",
          })}`,
        );
        expect(frame.status).toBe(200);
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe(expected);
      }
      const video = await exportedVideo(fixture);
      expect(await frameColor(video, 0.5)).toBe("green");
      expect(await frameColor(video, 1.5)).toBe("blue");
    } finally {
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "stills and exports draw every scene that shares one script file",
  async () => {
    const fixture = await captureFixture();
    try {
      const { path } = fixture.project;
      await writeFile(
        join(path, "paint.js"),
        `// Draws <!-- one --> scene's canvas, never </script> two.
        (() => {
          "use strict";
          const canvas = document.getElementById("paint");
          const context = canvas.getContext("2d");
          window.addEventListener("hf-seek", () => {
            context.fillStyle = canvas.dataset.colour;
            context.fillRect(0, 0, 320, 240);
          });
        })();`,
      );
      for (const [name, colour] of [
        ["first", "#0f0"],
        ["second", "#00f"],
      ])
        await writeFile(
          join(path, `${name}.html`),
          `<!doctype html><html><body><div data-composition-id="${name}" data-width="320" data-height="240" data-duration="1" data-no-timeline>
            <canvas id="paint" width="320" height="240" data-colour="${colour}"></canvas>
            <script src="paint.js"></script>
          </div></body></html>`,
        );
      await writeFile(
        join(path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:red}</style></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
          <div id="a" class="clip" data-composition-id="first" data-composition-src="first.html" data-start="0" data-duration="1" data-track-index="0"></div>
          <div id="b" class="clip" data-composition-id="second" data-composition-src="second.html" data-start="1" data-duration="1" data-track-index="0"></div>
        </main></body></html>`,
      );
      const video = await exportedVideo(fixture);
      for (const [time, expected] of [
        [0.5, "green"],
        [1.5, "blue"],
      ] as const) {
        const frame = await fetch(
          `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
            time,
            compositionPath: "index.html",
          })}`,
        );
        expect(frame.status).toBe(200);
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe(expected);
        expect(await frameColor(video, time)).toBe(expected);
      }
    } finally {
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a scene nothing animates does not hold up stills and exports of an animated one",
  async () => {
    const fixture = await captureFixture();
    const warned = spyOn(console, "warn");
    try {
      const { path } = fixture.project;
      await writeFile(
        join(path, "plain.html"),
        `<!doctype html><html><body><div data-composition-id="plain" data-width="320" data-height="240" data-duration="1" style="position:relative;width:320px;height:240px;background:blue"></div></body></html>`,
      );
      await writeFile(
        join(path, "moving.html"),
        `<!doctype html><html><body><div data-composition-id="moving" data-width="320" data-height="240" data-duration="1" style="position:relative;width:320px;height:240px">
          <div id="colour" style="position:absolute;inset:0;background:red"></div>
          <script>
            const name = "moving";
            const timeline = gsap.timeline({ paused: true });
            timeline.set("#colour", { backgroundColor: "lime" }, 0.3);
            window.__timelines = window.__timelines || {};
            window.__timelines[name] = timeline;
          </script>
        </div></body></html>`,
      );
      await writeFile(
        join(path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0}</style><script src="gsap.min.js"></script></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
          <div id="a" class="clip" data-composition-id="moving" data-composition-src="moving.html" data-start="0" data-duration="1" data-track-index="0"></div>
          <div id="b" class="clip" data-composition-id="plain" data-composition-src="plain.html" data-start="1" data-duration="1" data-track-index="0"></div>
        </main></body></html>`,
      );
      const started = performance.now();
      const video = await exportedVideo(fixture);
      // The wait for a timeline that never comes is 45 seconds.
      expect(performance.now() - started).toBeLessThan(40_000);
      for (const [time, expected] of [
        [0.5, "green"],
        [1.5, "blue"],
      ] as const) {
        const frame = await fetch(
          `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
            time,
            compositionPath: "index.html",
          })}`,
        );
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe(expected);
        expect(await frameColor(video, time)).toBe(expected);
      }
      expect(
        warned.mock.calls.filter(([text]) =>
          String(text).includes("timelines not registered"),
        ),
      ).toEqual([]);
    } finally {
      warned.mockRestore();
      await fixture.close();
    }
  },
  120_000,
);

test.skipIf(!browserExecutable())(
  "a failed scene setup returns an error instead of caching a time-zero frame",
  async () => {
    const fixture = await captureFixture();
    fixture.rejectSetup();
    try {
      const frame = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
          time: 1.5,
          compositionPath: "index.html",
        })}`,
      );
      expect(frame.status).toBe(500);
      expect(await frame.text()).toContain("buildReady");
    } finally {
      await fixture.close();
    }
  },
  15_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "upgrading the renderer invalidates legacy cached MCP, poster, note and download frames",
  async () => {
    const fixture = await captureFixture();
    const client = new Client({ name: "cache-upgrade-test", version: "1" });
    try {
      const redFrames = new Map<string, Buffer>();
      for (const format of ["jpeg", "png"]) {
        const response = await fetch(
          `${fixture.baseUrl}/api/projects/${fixture.project.id}/thumbnail/index.html?t=0&format=${format}&output=source`,
        );
        expect(response.status).toBe(200);
        redFrames.set(format, Buffer.from(await response.arrayBuffer()));
      }
      // Seed the pre-upgrade cache through the upstream route, using the actual
      // time-zero image as the old renderer's result. No cache-key internals.
      const project = { id: fixture.project.id, dir: fixture.project.path };
      const legacy = createStudioApi({
        listProjects: () => [project],
        resolveProject: () => project,
        bundle: async () => null,
        lint: () => ({ findings: [] }),
        runtimeUrl: "/runtime.js",
        rendersDir: () => fixture.root,
        startRender: () => {
          throw new Error("This fixture only captures frames.");
        },
        generateThumbnail: async ({ format }) =>
          redFrames.get(format ?? "jpeg") ?? null,
      });
      const note = frameCaptureUrl(project.id, {
        time: 1.5,
        compositionPath: "index.html",
      });
      const paths = [
        `/api/projects/${project.id}/thumbnail/index.html?t=1.5&format=jpeg&output=source`,
        posterUrl(fixture.project, { duration: 3 }),
        note,
        `${note}&v=download-stamp`,
      ];
      for (const path of paths) {
        const seeded = await legacy.request(
          `${fixture.baseUrl}${path.replace(/^\/api/, "")}`,
        );
        expect(seeded.status).toBe(200);
        expect(
          await frameColor(new Uint8Array(await seeded.arrayBuffer())),
        ).toBe("red");
        const cached = await legacy.request(
          `${fixture.baseUrl}${path.replace(/^\/api/, "")}&cached=1`,
        );
        expect(cached.status).toBe(200);
      }
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${fixture.baseUrl}/mcp`)),
      );
      const result = CallToolResultSchema.parse(
        await client.callTool({
          name: "timeline_view",
          arguments: { projectId: project.id, frame: 45 },
        }),
      );
      const image = result.content.find((item) => item.type === "image");
      if (!image || image.type !== "image")
        throw new Error("MCP returned no frame");
      expect(await frameColor(Buffer.from(image.data, "base64"))).toBe("green");
      for (const path of paths.slice(1)) {
        const frame = await fetch(`${fixture.baseUrl}${path}`);
        expect(frame.status).toBe(200);
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe("green");
        const cached = await fetch(`${fixture.baseUrl}${path}&cached=1`);
        expect(cached.status).toBe(200);
      }
      // The renderer namespace must preserve the caller's own version as well.
      const differentVersion = await fetch(
        `${fixture.baseUrl}${note}&v=another-stamp&cached=1`,
      );
      expect(differentVersion.status).toBe(204);
    } finally {
      await client.close();
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!browserExecutable())(
  "a frame saved under one HyperFrames release is drawn again under the next",
  async () => {
    const fixture = await captureFixture();
    const { version } = LIBRARY_RELEASE;
    const frame = (saved = "") =>
      fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
          time: 1.5,
          compositionPath: "index.html",
        })}${saved}`,
      );
    try {
      expect((await frame()).status).toBe(200);
      expect((await frame("&cached=1")).status).toBe(200);
      Object.assign(LIBRARY_RELEASE, { version: `${version}-next` });
      expect((await frame("&cached=1")).status).toBe(204);
      expect((await frame()).status).toBe(200);
      expect((await frame("&cached=1")).status).toBe(200);
    } finally {
      Object.assign(LIBRARY_RELEASE, { version });
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!browserExecutable())(
  "cancelling timeline_view aborts both fetches and releases the capture queue",
  async () => {
    const fixture = await captureFixture({ neverReady: true });
    const client = new Client({ name: "cancel-capture-test", version: "1" });
    try {
      const healthy = await fixture.store.create({
        name: "Healthy",
        width: 320,
        height: 240,
        duration: 3,
      });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${fixture.baseUrl}/mcp`)),
      );
      const controller = new AbortController();
      const pending = client
        .callTool(
          {
            name: "timeline_view",
            arguments: { projectId: fixture.project.id, frame: 45 },
          },
          undefined,
          { signal: controller.signal },
        )
        .catch((error: unknown) => error);
      await fixture.sceneRequested;
      controller.abort();
      expect(await pending).toBeInstanceOf(Error);
      // Generous queue-release bound, not a capture speed budget. The old handler
      // holds this healthy request behind the cancelled scene for about 20 s.
      const next = CallToolResultSchema.parse(
        await client.callTool(
          {
            name: "timeline_view",
            arguments: { projectId: healthy.id, frame: 45 },
          },
          undefined,
          { signal: AbortSignal.timeout(3000) },
        ),
      );
      expect(next.isError).not.toBe(true);
      expect(next.content.some((item) => item.type === "image")).toBe(true);
      expect(fixture.mcpSignals).toHaveLength(5);
      expect(
        fixture.mcpSignals.slice(0, 2).every((signal) => signal?.aborted),
      ).toBe(true);
    } finally {
      await client.close();
      await fixture.close();
    }
  },
  15_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a reused capture page matches fresh pages and never returns a previous frame or revision",
  async () => {
    const fixture = await captureFixture();
    const renderer = createThumbnailRenderer();
    try {
      const isolated = await fetch(
        `${fixture.baseUrl}/api/projects/${fixture.project.id}/isolated-preview?hf-capture=1`,
        { redirect: "manual" },
      );
      const previewUrl = new URL(
        z.string().parse(isolated.headers.get("location")),
        fixture.baseUrl,
      ).href;
      const capture = (seekTime: number, url = previewUrl) =>
        renderer.capture({
          project: { id: fixture.project.id, dir: fixture.project.path },
          compPath: "index.html",
          seekTime,
          width: 320,
          height: 240,
          outputWidth: 320,
          outputHeight: 240,
          previewUrl: url,
          format: "jpeg",
          signal: new AbortController().signal,
        });
      const times = [1.5, 0.5, 2.5, 1.5, 0.5];
      const reused: Buffer[] = [];
      for (const time of times)
        reused.push(z.instanceof(Buffer).parse(await capture(time)));
      expect(fixture.documentLoads()).toBe(1);
      expect(
        await Promise.all(reused.map((image) => frameColor(image))),
      ).toEqual(["green", "red", "blue", "green", "red"]);
      // A distinct URL forces a fresh page for every reference frame.
      for (const [index, time] of times.entries())
        expect(await capture(time, `${previewUrl}&fresh=${index}`)).toEqual(
          reused[index],
        );
      expect(fixture.documentLoads()).toBe(1 + times.length);

      // Concurrent captures each own a page and their own seek time.
      const concurrent = await Promise.all(
        [2.5, 0.5, 1.5, 2.5].map((time) => capture(time)),
      );
      expect(
        await Promise.all(
          concurrent.map((image) =>
            frameColor(z.instanceof(Buffer).parse(image)),
          ),
        ),
      ).toEqual(["blue", "red", "green", "blue"]);

      const source = join(fixture.project.path, "index.html");
      await writeFile(
        source,
        (await Bun.file(source).text()).replace(
          'backgroundColor:"lime"',
          'backgroundColor:"blue"',
        ),
      );
      const loadsBeforeEdit = fixture.documentLoads();
      expect(
        await frameColor(z.instanceof(Buffer).parse(await capture(1.5))),
      ).toBe("blue");
      expect(fixture.documentLoads()).toBe(loadsBeforeEdit + 1);
    } finally {
      await renderer.close();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a page compiled while its source changed is not kept for the version it was stamped with",
  async () => {
    const fixture = await captureFixture();
    const renderer = createThumbnailRenderer();
    const signature = studio.createProjectSignatureAsync;
    let afterSignature: (() => Promise<void>) | null = null;
    const spy = spyOn(studio, "createProjectSignatureAsync").mockImplementation(
      async (...args) => {
        const result = await signature(...args);
        const hook = afterSignature;
        afterSignature = null;
        await hook?.();
        return result;
      },
    );
    try {
      const isolated = await fetch(
        `${fixture.baseUrl}/api/projects/${fixture.project.id}/isolated-preview?hf-capture=1`,
        { redirect: "manual" },
      );
      const previewUrl = new URL(
        z.string().parse(isolated.headers.get("location")),
        fixture.baseUrl,
      ).href;
      const capture = async () =>
        frameColor(
          z.instanceof(Buffer).parse(
            await renderer.capture({
              project: { id: fixture.project.id, dir: fixture.project.path },
              compPath: "index.html",
              seekTime: 1.5,
              width: 320,
              height: 240,
              outputWidth: 320,
              outputHeight: 240,
              previewUrl,
              format: "jpeg",
              signal: new AbortController().signal,
            }),
          ),
        );
      const source = join(fixture.project.path, "index.html");
      const original = await Bun.file(source).text();
      // The route signs the original, then an edit lands before the compiler reads it.
      afterSignature = () =>
        writeFile(
          source,
          original.replace('backgroundColor:"lime"', 'backgroundColor:"blue"'),
        );
      expect(await capture()).toBe("blue");
      // Undo restores the signed version. A kept page would match it by stamp and show the edit,
      // so the next frame must load a new document, and that reload must not revalidate to the edit.
      await writeFile(source, original);
      expect(await capture()).toBe("green");
      expect(fixture.documentLoads()).toBe(2);
    } finally {
      spy.mockRestore();
      await renderer.close();
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable())(
  "words set in the system's font are drawn in Inter, as an export draws them",
  async () => {
    const fixture = await captureFixture();
    const words = async (fonts: string) => {
      await writeFile(
        join(fixture.project.path, "scene.html"),
        `<template><div data-composition-id="scene" data-width="320" data-height="240" data-duration="3"><style>.line { color: #fff; font-family: ${fonts}; font-size: 40px; }</style><p class="line">Scene words</p></div></template>`,
      );
      await writeFile(
        join(fixture.project.path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="3"><h1 id="title" class="clip" style="color: #fff; font-family: ${fonts}" data-start="0" data-duration="3" data-track-index="0">Film words</h1><div id="scene" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="0" data-duration="3" data-track-index="1"></div></main></body></html>`,
      );
      const frame = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, { time: 1, compositionPath: "index.html" })}`,
      );
      expect(frame.status).toBe(200);
      return Buffer.from(await frame.arrayBuffer());
    };
    try {
      const inter = await words("Inter, serif");
      const system = await words("-apple-system, system-ui, serif");
      const other = await words("Oswald, serif");
      expect(system.equals(inter)).toBe(true);
      expect(other.equals(inter)).toBe(false);
    } finally {
      await fixture.close();
    }
  },
  60_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an export that starts part-way through a scene keeps its finished animations",
  async () => {
    const fixture = await captureFixture();
    try {
      const { path } = fixture.project;
      await writeFile(
        join(path, "scene.html"),
        `<!doctype html><html><body><div data-composition-id="scene" data-width="320" data-height="240" data-duration="2" style="position:relative;width:320px;height:240px">
          <div id="colour" style="position:absolute;inset:0"></div>
          <script>
            gsap.defaults({ immediateRender: false });
            gsap.set("#colour", { backgroundColor: "red" });
            const timeline = gsap.timeline({ paused: true });
            timeline.to("#colour", { backgroundColor: "lime", duration: 0.2 }, 0);
            window.__timelines.scene = timeline;
          </script>
        </div></body></html>`,
      );
      await writeFile(
        join(path, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0}</style><script src="gsap.min.js"></script></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
          <div id="a" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="0" data-duration="2" data-track-index="0"></div>
        </main></body></html>`,
      );
      const video = await exportedVideo(fixture, { start: 30, end: 60 });
      for (const time of [0, 0.5])
        expect(await frameColor(video, time)).toBe("green");
    } finally {
      await fixture.close();
    }
  },
  90_000,
);
