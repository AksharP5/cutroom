import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import {
  keyframesAttribute,
  keyframeStyle,
} from "../src/server/timeline/keyframes";
import { defaultTitle } from "../src/shared/timeline/title";
import { transitionStyle } from "../src/server/timeline/transitions";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Keyframes } from "../src/shared/timeline/schema";
import {
  BT709,
  HEIGHT,
  UNTAGGED_RGB,
  WIDTH,
  command,
  decode,
  pngWith,
  source,
  withOrientation,
} from "./export-fixture";

const fps = { num: 30, den: 1 };
const seconds = (frames: number) =>
  String(Math.round((frames / 30) * 1e6) / 1e6);
const box =
  "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
const motions = new Set<string>();
/** A clip of `src` on a track, a video or an image by its name. */
function clip(
  id: string,
  src: string,
  track: number,
  [start, end]: [number, number],
  keyframes: Keyframes | null = null,
  style = "",
) {
  const motion = keyframesAttribute(keyframes, fps);
  if (motion) motions.add(motion);
  const attributes = `id="${id}" src="${src}" style="${box}${style}" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-track-index="${track}"${motion ? ` data-cutroom-keyframes="${motion}"` : ""}`;
  return /\.(png|jpg|webp|svg)$/.test(src)
    ? `<img class="clip" ${attributes}>`
    : `<video muted data-media-start="${seconds(start)}" ${attributes}></video>`;
}
const look = (track: number, start: number, end: number) =>
  `<div id="look" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-track-index="${track}" data-cutroom-adjustment data-color-grading='{"adjust":{"contrast":0.3}}'></div>`;

/** The page after these edits, as the editor saves it. */
function edited(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = applyAll(
    parsed.timeline,
    commands.map((command) => CommandSchema.parse(command)),
    { onCreate: (id, origin) => origins.set(id, origin) },
  );
  return patchComposition(parsed, timeline, origins);
}

/** Exports the clips from their sources and through the browser, and compares every frame. */
async function compare(
  end: number,
  clips: string[],
  {
    head = "",
    drawn = "direct" as "direct" | "layered",
    prepare = async (_root: string) => {},
    commands = [] as CommandInput[],
    limit = 3,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "export-move-"));
  const scratchDir = `${root}-scratch`;
  const direct = createRenderWorkers({ scratchDir });
  const capture = createRenderWorkers({ scratchDir, directExport: false });
  try {
    await Promise.all([
      source(join(root, "a.mp4"), "640x360", "30", BT709, true),
      source(join(root, "b.mp4"), "640x360", "30", BT709),
    ]);
    await Promise.all([
      command([
        ...["ffmpeg", "-v", "error", "-i", join(root, "b.mp4")],
        ...["-vf", `select=eq(n\\,30),format=rgb24,${UNTAGGED_RGB}`],
        ...["-frames:v", "1", join(root, "photo.png")],
      ]),
      // A yellow disc with a soft edge on clear black, as a logo is saved.
      command([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        "color=black:s=300x200,format=rgba,geq=r='255*lt(hypot(X-150,Y-100),80)':g='200*lt(hypot(X-150,Y-100),80)':b=0:a='clip(8*(80-hypot(X-150,Y-100)),0,255)'",
        ...["-vf", UNTAGGED_RGB, "-frames:v", "1", join(root, "logo.png")],
      ]),
    ]);
    await prepare(root);
    // The same shot as a phone saves it in HDR, larger than the frame.
    await command([
      ...["ffmpeg", "-v", "error", "-i", join(root, "b.mp4"), "-vf"],
      "scale=1280:720:flags=neighbor,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:npl=203,format=yuv420p10le",
      ...["-c:v", "libx265", "-preset", "ultrafast", "-crf", "12", "-an"],
      ...["-x265-params", "log-level=error", join(root, "hdr.mp4")],
    ]);
    const html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${keyframeStyle([...motions], fps) ?? ""}${head}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${clips.join("\n")}
<audio id="voice" src="a.mp4" data-start="0" data-duration="${seconds(end)}" data-track-index="9"></audio>
</main></body></html>`;
    motions.clear();
    await writeFile(
      join(root, "index.html"),
      commands.length ? edited(html, commands) : html,
    );
    const outputs = [];
    for (const [workers, renderer] of [
      [capture, "capture"],
      [direct, drawn],
    ] as const) {
      const filename = `${renderer}.mp4`;
      const state = workers.start(
        {
          project: { id: "move", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      // Direct or layered only when the browser drew no whole frame.
      expect(state.renderer).toBe(renderer);
      outputs.push(state.outputPath);
    }
    const [a, b] = await Promise.all(outputs.map(decode));
    const size = WIDTH * HEIGHT * 3;
    expect(b!.length).toBe(end * size);
    expect(a!.length).toBe(end * size);
    for (let frame = 0; frame < end; frame++) {
      let difference = 0;
      for (let at = frame * size; at < (frame + 1) * size; at++)
        difference += Math.abs(a![at]! - b![at]!);
      expect(difference / size, `frame ${frame}`).toBeLessThan(limit);
    }
  } finally {
    await Promise.all([direct.cancelAll(), capture.cancelAll()]);
    await rm(root, { recursive: true, force: true });
    await rm(scratchDir, { recursive: true, force: true });
  }
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "moving, turning and fading pictures export from the sources as frame capture draws them",
  () =>
    compare(130, [
      // A shrinking shot, faded throughout, slides away over the page colour, with an ease that overshoots.
      clip(
        "alone",
        "a.mp4",
        0,
        [0, 30],
        {
          position: [
            { frame: 0, value: { x: 0, y: 0 }, ease: [0.3, -0.4, 0.6, 1.4] },
            { frame: 26, value: { x: 180, y: -70 }, ease: "linear" },
          ],
          scale: [
            { frame: 4, value: { x: 1, y: 1 }, ease: "ease-in-out" },
            { frame: 26, value: { x: 0.4, y: 0.4 }, ease: "linear" },
          ],
        },
        ";opacity:0.7",
      ),
      clip("under", "a.mp4", 0, [30, 130]),
      // An inset pops in turning over another clip, rests, then fades out.
      clip("inset", "b.mp4", 1, [34, 74], {
        position: [{ frame: 0, value: { x: 150, y: 80 }, ease: "linear" }],
        scale: [
          { frame: 0, value: { x: 0.05, y: 0.05 }, ease: "ease-out" },
          { frame: 8, value: { x: 0.45, y: 0.45 }, ease: "hold" },
        ],
        rotation: [
          { frame: 0, value: -40, ease: "ease-out" },
          { frame: 8, value: 6, ease: "hold" },
        ],
        opacity: [
          { frame: 28, value: 1, ease: "ease-in" },
          { frame: 39, value: 0, ease: "linear" },
        ],
      }),
      // A photo drifts in and out of focus over the clip, cropped.
      clip(
        "photo",
        "photo.png",
        1,
        [76, 100],
        {
          position: [
            { frame: 0, value: { x: -400, y: 10 }, ease: "ease-out" },
            { frame: 20, value: { x: -90.5, y: 10 }, ease: "linear" },
          ],
          opacity: [
            { frame: 0, value: 0.2, ease: "linear" },
            { frame: 12, value: 0.8, ease: "linear" },
          ],
        },
        ";clip-path:inset(20px 60px 40px 0px);scale:0.6",
      ),
      // The same photo grows until it hides the clip.
      clip("push", "photo.png", 1, [100, 130], {
        scale: [
          { frame: 0, value: { x: 0.7, y: 0.7 }, ease: "linear" },
          { frame: 30, value: { x: 1.3, y: 1.3 }, ease: "linear" },
        ],
      }),
      look(2, 60, 130),
    ]),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a logo with clear parts exports from the source over footage, still, moving and under a look",
  () =>
    compare(60, [
      clip("under", "a.mp4", 0, [0, 60]),
      clip("still", "logo.png", 1, [2, 20], null, ";scale:0.4"),
      clip("moving", "logo.png", 1, [20, 60], {
        position: [
          { frame: 0, value: { x: 200, y: 100 }, ease: "ease-out" },
          { frame: 12, value: { x: -150.5, y: 40 }, ease: "linear" },
        ],
        scale: [
          { frame: 0, value: { x: 0.1, y: 0.1 }, ease: "ease-out" },
          { frame: 12, value: { x: 0.6, y: 0.6 }, ease: "linear" },
        ],
        opacity: [
          { frame: 30, value: 1, ease: "linear" },
          { frame: 39, value: 0, ease: "linear" },
        ],
      }),
      look(2, 10, 50),
    ]),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "photos with a wide colour gamut, stored sideways or saved as WebP export from the source as frame capture draws them",
  () =>
    compare(
      40,
      [
        clip("under", "a.mp4", 0, [0, 40]),
        clip("wide", "wide.png", 1, [2, 14]),
        clip("sideways", "sideways.jpg", 1, [14, 26], null, ";scale:0.8"),
        clip("webp", "logo.webp", 1, [26, 38], null, ";scale:0.6"),
        look(2, 8, 32),
      ],
      {
        async prepare(root) {
          const photo = join(root, "photo.png");
          // The Display P3 primaries, as x and y of white, red, green and blue, times 100,000.
          const primaries = Buffer.alloc(32);
          [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000].forEach(
            (value, index) => primaries.writeUInt32BE(value, index * 4),
          );
          await writeFile(
            join(root, "wide.png"),
            pngWith(
              pngWith(await readFile(photo), "cHRM", primaries),
              "gAMA",
              Buffer.from([0, 0, 0xb1, 0x8f]),
            ),
          );
          const plain = join(root, "plain.jpg");
          await command([
            ...["ffmpeg", "-v", "error", "-i", photo, "-q:v", "2", plain],
          ]);
          await writeFile(
            join(root, "sideways.jpg"),
            withOrientation(await readFile(plain), 6),
          );
          await command([
            ...["ffmpeg", "-v", "error", "-i", join(root, "logo.png")],
            ...["-c:v", "libwebp", "-lossless", "1", "-frames:v", "1"],
            join(root, "logo.webp"),
          ]);
        },
      },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an SVG logo exports from the source as sharp as frame capture draws it, still, growing and faded",
  () =>
    compare(
      50,
      [
        clip("under", "a.mp4", 0, [0, 50]),
        clip("whole", "logo.svg", 1, [2, 12]),
        clip("small", "logo.svg", 1, [12, 24], null, ";scale:0.3"),
        clip("growing", "logo.svg", 1, [24, 44], {
          scale: [
            { frame: 0, value: { x: 0.2, y: 0.2 }, ease: "ease-out" },
            { frame: 15, value: { x: 1.4, y: 1.4 }, ease: "linear" },
          ],
          opacity: [
            { frame: 15, value: 1, ease: "linear" },
            { frame: 19, value: 0, ease: "linear" },
          ],
        }),
      ],
      {
        prepare: (root) =>
          writeFile(
            join(root, "logo.svg"),
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32"><rect x="4" y="4" width="16" height="24" rx="4" fill="#e4572e"/><circle cx="34" cy="16" r="10" fill="none" stroke="#17bebb" stroke-width="3"/></svg>',
          ),
      },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a zoom over an inset, a photo and a moving picture exports from the sources as frame capture draws it",
  () =>
    compare(
      80,
      [
        clip("under", "a.mp4", 0, [0, 80]),
        clip("inset", "b.mp4", 1, [0, 40]),
        clip("photo", "photo.png", 1, [40, 60]),
        clip("moving", "b.mp4", 1, [60, 80], {
          position: [
            { frame: 0, value: { x: 200, y: 100 }, ease: "ease-out" },
            { frame: 12, value: { x: -150, y: 40 }, ease: "linear" },
          ],
        }),
      ],
      {
        // Magnified edges are softer or sharper by a shade, all along this pattern of hard edges.
        limit: 4.5,
        commands: [
          {
            type: "setClip",
            clipId: "inset",
            x: 170,
            y: 85,
            scaleX: 0.3,
            scaleY: 0.3,
            crop: { top: 0, right: 60, bottom: 0, left: 60 },
          },
          ...([5, 45, 62] as const).map((at) => ({
            type: "insert" as const,
            track: 3,
            at,
            clip: {
              kind: "adjustment" as const,
              id: `zoom-${at}`,
              duration: at === 5 ? 30 : 14,
              region: {
                effect: "zoom" as const,
                box: { x: 0.4, y: 0.35, width: 0.5, height: 0.5 },
                in: 5,
                out: 5,
              },
            },
          })),
        ],
      },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a cropped clip of another shape keeps its crop while a zoom over it rests",
  () =>
    compare(
      40,
      [
        // The cuts beneath leave a stretch in which the zoom only rests.
        clip("before", "a.mp4", 0, [0, 15]),
        clip("during", "b.mp4", 0, [15, 25]),
        clip("after", "a.mp4", 0, [25, 40]),
        clip("wide", "wide.mp4", 1, [0, 40]),
      ],
      {
        limit: 4.5,
        prepare: (root) =>
          source(join(root, "wide.mp4"), "854x360", "30", BT709),
        commands: [
          {
            type: "setClip",
            clipId: "wide",
            crop: { top: 0, right: 90, bottom: 0, left: 90 },
          },
          {
            type: "insert",
            track: 2,
            at: 5,
            clip: {
              kind: "adjustment",
              id: "zoom",
              duration: 30,
              region: {
                effect: "zoom",
                box: { x: 0.4, y: 0.35, width: 0.57, height: 0.57 },
                in: 5,
                out: 5,
              },
            },
          },
        ],
      },
    ),
  300_000,
);

const boxed = (
  id: string,
  track: number,
  [start, end]: [number, number],
  region: Extract<
    Extract<CommandInput, { type: "insert" }>["clip"],
    { kind: "adjustment" }
  >["region"],
): CommandInput => ({
  type: "insert",
  track,
  at: start,
  clip: { kind: "adjustment", id, duration: end - start, region },
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "blur and highlight boxes export from the sources as frame capture draws them",
  () =>
    compare(
      150,
      [
        clip("under", "a.mp4", 0, [0, 90]),
        clip("inset", "b.mp4", 1, [60, 90], null, ";scale:0.5"),
        clip("later", "b.mp4", 0, [90, 150]),
        look(4, 120, 150),
      ],
      {
        commands: [
          boxed("hide", 2, [0, 30], {
            effect: "blur",
            box: { x: 0.31, y: 0.22, width: 0.33, height: 0.41 },
            blur: 16,
            radius: 30,
          }),
          boxed("spot", 2, [30, 60], {
            effect: "highlight",
            box: { x: 0.1, y: 0.4, width: 0.5, height: 0.35 },
            blur: 5,
            dim: 0.6,
            feather: 24,
            in: 12,
            out: 10,
            ease: "ease-in-out",
          }),
          boxed("around", 2, [60, 120], {
            effect: "blur",
            area: "outside",
            box: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 },
            blur: 30,
            in: 8,
            ease: "expo-out",
          }),
          // A second box over the first, at the corner of the frame.
          boxed("corner", 3, [80, 150], {
            effect: "blur",
            box: { x: 0, y: 0, width: 0.4, height: 0.3 },
            blur: 9,
            feather: 40,
          }),
        ],
        limit: 4,
      },
    ),
  300_000,
);

const named = (track: number, [start, end]: [number, number]) =>
  `<div id="name" class="clip" data-start="${seconds(start)}" data-duration="${seconds(end - start)}" data-track-index="${track}"${titleAttributes(
    defaultTitle(fps),
    fps,
  )
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("")}>Name</div>`;

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a box under a title leaves the title sharp, and one over it blurs both",
  () => {
    const box = {
      effect: "blur",
      box: { x: 0.2, y: 0.3, width: 0.6, height: 0.4 },
      blur: 12,
      in: 5,
    } as const;
    return compare(
      80,
      [clip("under", "a.mp4", 0, [0, 80]), named(3, [0, 80]), look(5, 50, 80)],
      {
        head: titleStyle([]),
        drawn: "layered",
        commands: [
          boxed("below", 1, [10, 60], box),
          boxed("above", 4, [30, 55], { ...box, effect: "highlight" }),
        ],
      },
    );
  },
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title over a photo exports on a layer of its own over the source",
  () =>
    compare(
      40,
      [
        clip("under", "a.mp4", 0, [0, 40]),
        clip("photo", "photo.png", 1, [5, 25]),
        clip("small", "photo.png", 1, [25, 40], null, ";scale:0.5"),
        named(2, [10, 35]),
      ],
      { head: titleStyle([]), drawn: "layered" },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a logo or photo over a title exports from the source over the title's layer",
  () =>
    compare(
      100,
      [
        clip("under", "a.mp4", 0, [0, 100]),
        named(2, [0, 100]),
        clip("faint", "logo.png", 3, [2, 20], null, ";scale:0.8;opacity:0.6"),
        clip("fading", "logo.png", 3, [20, 50], null, ";scale:0.9").replace(
          "<img",
          '<img data-transition-in="dissolve" data-transition-in-duration="0.4" data-transition-out="dissolve" data-transition-out-duration="0.3"',
        ),
        clip("moving", "logo.png", 3, [50, 75], {
          position: [
            { frame: 0, value: { x: -300, y: 60 }, ease: "ease-out" },
            { frame: 12, value: { x: -150.5, y: 40 }, ease: "linear" },
          ],
          opacity: [
            { frame: 14, value: 1, ease: "linear" },
            { frame: 24, value: 0, ease: "linear" },
          ],
        }),
        clip("photo", "photo.png", 3, [75, 100], null, ";scale:0.7"),
        look(5, 10, 90),
      ],
      { head: titleStyle([]) + transitionStyle(), drawn: "layered" },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a logo over a graded stretch keeps its own colours and exports from the source",
  () =>
    compare(40, [
      clip("under", "a.mp4", 0, [0, 40]),
      clip("inset", "b.mp4", 1, [10, 30], null, ";scale:0.5"),
      look(2, 0, 35),
      clip("logo", "logo.png", 3, [0, 40], null, ";scale:0.8;opacity:0.7"),
    ]),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "rounded corners and shadows export from the sources as frame capture draws them",
  () =>
    compare(100, [
      // Alone over the page colour.
      clip("alone", "a.mp4", 0, [0, 10], null, ";border-radius:90px"),
      clip("under", "a.mp4", 0, [10, 100]),
      clip(
        "inset",
        "b.mp4",
        1,
        [12, 30],
        null,
        ";scale:0.5;border-radius:60px;filter:drop-shadow(20px 40px 24px #000000cc)",
      ),
      clip(
        "turned",
        "photo.png",
        1,
        [30, 45],
        null,
        ";scale:0.45;rotate:12deg;border-radius:40px;filter:drop-shadow(0px 0px 30px #ff2060)",
      ),
      clip(
        "logo",
        "logo.png",
        1,
        [45, 60],
        null,
        ";scale:0.7;opacity:0.8;filter:drop-shadow(-12px 16px 0px #ffffff80)",
      ),
      clip(
        "popping",
        "b.mp4",
        1,
        [60, 100],
        {
          position: [
            { frame: 0, value: { x: -300, y: 60 }, ease: "ease-out" },
            { frame: 15, value: { x: 90.5, y: 30 }, ease: "linear" },
          ],
          scale: [
            { frame: 0, value: { x: 0.1, y: 0.1 }, ease: "ease-out" },
            { frame: 15, value: { x: 0.6, y: 0.6 }, ease: "linear" },
          ],
        },
        ";border-radius:50px;filter:drop-shadow(0px 20px 30px #000000b3)",
      ),
      look(2, 20, 90),
    ]),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "corners of different sizes export from the sources as frame capture draws them",
  () =>
    compare(40, [
      clip(
        "alone",
        "a.mp4",
        0,
        [0, 10],
        null,
        ";border-radius:90px 0px 240px 30px",
      ),
      clip("under", "a.mp4", 0, [10, 40]),
      // Two corners longer than the edge between them shrink together.
      clip(
        "leaf",
        "b.mp4",
        1,
        [10, 25],
        null,
        ";scale:0.5;border-radius:900px 0px 900px 0px;filter:drop-shadow(20px 40px 24px #000000cc)",
      ),
      clip(
        "turned",
        "photo.png",
        1,
        [25, 40],
        null,
        ";scale:0.45;rotate:12deg;border-radius:0px 120px 0px 60px",
      ),
    ]),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a clip's own blur exports from the source as frame capture draws it",
  () =>
    compare(
      100,
      [
        // Alone, its edges fade into the page colour.
        clip("alone", "a.mp4", 0, [0, 15], null, ";filter:blur(14px)"),
        // Enlarged behind a sharp copy.
        clip(
          "behind",
          "a.mp4",
          0,
          [15, 60],
          null,
          ";scale:1.3;filter:blur(40px)",
        ),
        clip("front", "a.mp4", 1, [15, 40], null, ";scale:0.5"),
        clip(
          "card",
          "photo.png",
          1,
          [40, 60],
          null,
          ";scale:0.5;rotate:8deg;border-radius:60px;filter:drop-shadow(20px 30px 10px #000000cc) blur(5px)",
        ),
        clip("under", "b.mp4", 0, [60, 100]),
        clip("logo", "logo.png", 1, [60, 75], null, ";filter:blur(9px)"),
        clip(
          "moving",
          "b.mp4",
          1,
          [75, 100],
          {
            position: [
              { frame: 0, value: { x: -300, y: 60 }, ease: "ease-out" },
              { frame: 20, value: { x: 90.5, y: 30 }, ease: "linear" },
            ],
          },
          ";scale:0.6;opacity:0.8;filter:blur(12px)",
        ),
        look(2, 60, 90),
      ],
      { limit: 4 },
    ),
  300_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "HDR footage exports tone mapped from the source as frame capture draws it",
  () =>
    compare(60, [
      clip("hdr", "hdr.mp4", 0, [0, 30]),
      clip("under", "a.mp4", 0, [30, 60]),
      clip("inset", "hdr.mp4", 1, [30, 60], null, ";scale:0.5"),
      look(2, 15, 45),
    ]),
  300_000,
);
