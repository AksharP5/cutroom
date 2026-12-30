import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCaptions } from "../src/server/captions/captions";
import { captionExport } from "../src/server/hyperframes/captionExport";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { layerHtml, layerTracks } from "../src/server/resolve/layers";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { keyframeStyle } from "../src/server/timeline/keyframes";
import { applyAll } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";

const fps = { num: 30000, den: 1001 };
const dimensions = { id: "captions", width: 320, height: 180 };
const range = { start: 14, end: 150 };
const host = (id: string, start: number, duration: number, offset = "") =>
  `<div id="${id}" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-track-kind="captions" data-track-index="0" data-start="${start}" data-duration="${duration}"${offset}></div>`;
const page = `<!doctype html><html><head><style data-cutroom-track-layer>@layer cutroom-tracks;</style><style>html,body{margin:0;background:transparent}</style></head><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30000/1001" data-duration="5.005">${host("first", 0.5005, 1.668333)}${host("second", 2.168833, 2.836167, ' data-playback-start="1.5015"')}</main></body></html>`;
const captions = (style: "karaoke" | "highlight") =>
  renderCaptions(
    {
      style,
      font: null,
      transcriptId: "transcript",
      edits: {},
      wordTransforms: { second: { x: 8, y: -5, scale: 1.2 } },
      groups: [
        {
          start: 0,
          end: 1.5015,
          words: [
            { id: "first", start: 0, text: "First" },
            { id: "second", start: 0.50049, text: "second" },
            { id: "third", start: 1.001, text: "third" },
          ],
        },
        {
          start: 1.5015,
          end: 3.87,
          words: [
            { id: "next", start: 1.5015, text: "Next" },
            { id: "line", start: 2.002, text: "line" },
          ],
        },
      ],
    },
    dimensions,
    5.005,
    page,
  );

async function command(...args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [text, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return text;
}

test("a Resolve layer holds its captions when the timeline has a look", async () => {
  const root = await mkdtemp(join(tmpdir(), "caption-look-"));
  try {
    await writeFile(join(root, "captions.html"), captions("karaoke"));
    const placed = parseComposition(page, emptyTimelineSettings());
    const graded = parseComposition(
      patchComposition(
        placed,
        applyAll(
          placed.timeline,
          [
            CommandSchema.parse({
              type: "setLook",
              grade: { adjust: { contrast: 0.2 } },
            }),
          ],
          { mediaLengths: new Map() },
        ),
        new Map(),
      ),
      emptyTimelineSettings(),
    );
    expect(graded.html).toContain("data-cutroom-look");
    const [layer] = layerTracks(graded.timeline, new Set());
    const found = await captionExport(
      layerHtml(graded, layer!, new Set(["first", "second"])),
      root,
      undefined,
      new Set(),
      fps,
    );
    expect(found?.layer).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authored motion and other drawable content cannot be held as generated captions", async () => {
  const root = await mkdtemp(join(tmpdir(), "caption-eligibility-"));
  try {
    await writeFile(join(root, "captions.html"), captions("karaoke"));
    const eligible = (html: string) =>
      captionExport(html, root, undefined, new Set(), fps);
    expect((await eligible(page))?.layer).toHaveLength(2);
    const styled = page.replace(
      "<style>",
      "<style>#main .caption-word{letter-spacing:-.03em;color:#fff}",
    );
    expect((await eligible(styled))?.layer).toHaveLength(2);
    for (const rule of [
      ".stage{animation:fade 2s}",
      "*{--a:.75s!important}",
      "*{opacity:clamp(0,calc(var(--cutroom-caption-t)/1s),1)}",
    ])
      expect(
        await eligible(page.replace("<style>", `<style>${rule}`)),
      ).toBeUndefined();
    expect(
      await eligible(page.replace("</head>", "<script>void 0</script></head>")),
    ).toBeUndefined();
    // A scene's Hold keyframes on footage leave the captions' changes where they were.
    const keyframes = "position 0 0 0 hold, 1.668333 -106.67 0 hold";
    const sheet = keyframeStyle([keyframes], fps)!;
    const keyframed = (style: string) =>
      eligible(
        page
          .replace("</head>", `${style}</head>`)
          .replace(
            "</main>",
            `<video id="v" src="v.mp4" muted data-start="0" data-duration="5.005" data-track-index="1" data-cutroom-keyframes="${keyframes}"></video></main>`,
          ),
      );
    expect((await keyframed(sheet))?.hosts.size).toBe(2);
    expect(
      await keyframed(sheet.replace("--cutroom-keyframes-span:", "--x:")),
    ).toBeUndefined();
    // So does a title in a chosen font, while the sheet that sets the font is Cutroom's own.
    const lettered = parseComposition(
      page.replace(
        "</head>",
        '<style>@font-face{font-family:"Oswald";src:url("oswald.woff2")}</style></head>',
      ),
      emptyTimelineSettings(),
    );
    const origins = new Map<string, ClipOrigin>();
    const titled = patchComposition(
      lettered,
      applyAll(
        lettered.timeline,
        [
          CommandSchema.parse({
            type: "insert",
            track: 1,
            at: 0,
            clip: {
              kind: "title",
              text: "Name",
              duration: 30,
              title: { font: "Oswald" },
            },
          }),
        ],
        { onCreate: (id, origin) => origins.set(id, origin) },
      ),
      origins,
    );
    expect((await eligible(titled))?.hosts.size).toBe(2);
    expect(
      await eligible(
        titled.replace('font-family:"Oswald",sans-serif', "opacity:.5"),
      ),
    ).toBeUndefined();
    // So does a zoom on footage, while the sheet that draws it is Cutroom's own.
    const footage = parseComposition(
      page.replace(
        "</main>",
        '<video id="v" src="v.mp4" muted data-start="0" data-duration="5.005" data-track-index="1"></video></main>',
      ),
      emptyTimelineSettings(),
    );
    const zoomed = patchComposition(
      footage,
      applyAll(
        footage.timeline,
        [
          CommandSchema.parse({
            type: "setClip",
            clipId: "v",
            region: {
              effect: "zoom",
              box: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
            },
          }),
        ],
        { mediaLengths: new Map([["v.mp4", 10]]) },
      ),
      new Map(),
    );
    expect((await eligible(zoomed))?.hosts.size).toBe(2);
    expect(
      await eligible(zoomed.replace("perspective:1000px", "perspective:1px")),
    ).toBeUndefined();
    // The sheet would move a host that carried keyframes, so that host is not held.
    expect(
      (
        await eligible(
          page
            .replace("</head>", `${sheet}</head>`)
            .replace(
              'id="first"',
              `id="first" data-cutroom-keyframes="${keyframes}"`,
            ),
        )
      )?.hosts.has("first"),
    ).toBe(false);
    expect(
      (await eligible(page.replace("</main>", "<div>Art</div></main>")))?.layer,
    ).toHaveLength(0);
    expect(
      (
        await eligible(
          page.replace('id="first"', 'id="first" style="opacity:.8"'),
        )
      )?.layer,
    ).toHaveLength(0);
    expect(
      (
        await eligible(
          page.replace(
            "</main>",
            '<div data-hidden data-composition-src="custom.html"></div></main>',
          ),
        )
      )?.layer,
    ).toHaveLength(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "caption layers hold between clock edges without changing any decoded frame or packet time",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "caption-export-"));
    const project = join(root, "project");
    const entry = join(project, "index.html");
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      sourceOverrides: async () => ({ [entry]: page }),
    });
    try {
      await mkdir(project);
      await writeFile(entry, page);
      for (const style of ["karaoke", "highlight"] as const) {
        const source = captions(style);
        const renders = [];
        for (const fast of [true, false]) {
          await writeFile(
            join(project, "captions.html"),
            fast ? source : source.replace("<style>", "<style>/* edited */"),
          );
          const filename = `${style}-${fast}.mov`;
          const path = join(root, filename);
          const state = workers.start(
            {
              project: { id: "captions", dir: project },
              outputPath: path,
              format: "mov",
              fps,
              quality: "high",
              jobId: filename,
            },
            { filename, directory: root, range },
          );
          let captures = 0;
          const deadline = Date.now() + 45_000;
          while (state.status === "rendering" && Date.now() < deadline) {
            if (state.stageProgress?.code === "capture")
              captures = Math.max(captures, state.stageProgress.total ?? 0);
            await Bun.sleep(10);
          }
          expect(state.error).toBeUndefined();
          expect(state.status).toBe("complete");
          if (fast) {
            expect(captures).toBeGreaterThan(0);
            expect(captures).toBeLessThan(24);
            const packets = await command(
              "ffprobe",
              "-v",
              "error",
              "-select_streams",
              "v:0",
              "-show_entries",
              "packet=pts,duration",
              "-of",
              "csv=p=0",
              path,
            );
            expect(packets.trim().split("\n")).toEqual(
              Array.from(
                { length: range.end - range.start },
                (_, i) => `${i * 1001},1001`,
              ),
            );
          } else {
            expect(captures).toBe(range.end - range.start);
          }
          renders.push(
            await command(
              "ffmpeg",
              "-v",
              "error",
              "-i",
              path,
              "-map",
              "0:v:0",
              "-f",
              "framemd5",
              "pipe:1",
            ),
          );
        }
        expect(renders[0]).toBe(renders[1]);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  195_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "layered MP4 seeks to the right caption at the next source part",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "caption-composite-"));
    const project = join(root, "project");
    const workers = [true, false].map((directExport) =>
      createRenderWorkers({ directExport, scratchDir: join(root, "scratch") }),
    );
    try {
      await mkdir(project);
      const html = `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}.stage{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main class="stage" data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="11"><video id="take" src="take.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="11" data-track-index="0"></video>${host("captions-clip", 0, 11).replace('data-track-index="0"', 'data-track-index="1"')}</main></body></html>`;
      await writeFile(join(project, "index.html"), html);
      await writeFile(
        join(project, "captions.html"),
        renderCaptions(
          {
            style: "karaoke",
            font: null,
            transcriptId: "speech",
            edits: {},
            wordTransforms: {},
            groups: [
              {
                start: 9.5,
                end: 11,
                words: [
                  { id: "before", start: 9.5, text: "Before" },
                  { id: "next", start: 10, text: "Next" },
                  { id: "after", start: 10.4, text: "After" },
                ],
              },
            ],
          },
          dimensions,
          11,
          html,
        ),
      );
      await command(
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x263040:s=320x180:r=30:d=11",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        join(project, "take.mp4"),
      );
      const centers = [];
      for (const [index, worker] of workers.entries()) {
        const filename = `mp4-${index}.mp4`;
        const path = join(root, filename);
        const state = worker.start(
          {
            project: { id: "caption-mp4", dir: project },
            outputPath: path,
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "high",
            jobId: filename,
          },
          { filename, directory: root, range: { start: 0, end: 330 } },
        );
        const deadline = Date.now() + 90_000;
        let captures = 0;
        while (state.status === "rendering" && Date.now() < deadline) {
          if (state.stage === "Capturing overlays")
            captures = Math.max(captures, state.stageProgress?.total ?? 0);
          await Bun.sleep(10);
        }
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        expect(state.renderer).toBe(index === 0 ? "layered" : "capture");
        if (index === 0) expect(captures).toBe(8);

        const { width, height } = dimensions;
        const frames = [299, 300, 301, 312];
        const filter = frames.map((frame) => `eq(n\\,${frame})`).join("+");
        const child = Bun.spawn(
          [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            path,
            "-vf",
            `select=${filter}`,
            "-fps_mode",
            "passthrough",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const [data, error, code] = await Promise.all([
          new Response(child.stdout).bytes(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (code !== 0) throw new Error(error);
        expect(data.length).toBe(frames.length * width * height * 3);
        centers.push(
          frames.map((_, frame) => {
            let count = 0;
            let sum = 0;
            for (let pixel = 0; pixel < width * height; pixel++) {
              const start = (frame * width * height + pixel) * 3;
              const [r, g, b] = [
                data[start]!,
                data[start + 1]!,
                data[start + 2]!,
              ];
              if (r > 185 && g > 145 && r > g && b < 125) {
                count++;
                sum += pixel % width;
              }
            }
            expect(count).toBeGreaterThan(10);
            return sum / count;
          }),
        );
      }
      const [layered, captured] = centers;
      expect(captured![0]!).toBeLessThan(captured![1]! - 15);
      expect(captured![2]!).toBeLessThan(captured![3]! - 15);
      layered!.forEach((center, index) =>
        expect(Math.abs(center - captured![index]!)).toBeLessThan(4),
      );
    } finally {
      await Promise.all(workers.map((worker) => worker.cancelAll()));
      await rm(root, { recursive: true, force: true });
    }
  },
  195_000,
);
