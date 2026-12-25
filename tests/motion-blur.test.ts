import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { editReply } from "../src/server/mcp/timelineReply";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { countingIds } from "./clip-ids";
import { BT709, decode, HEIGHT, source, WIDTH } from "./export-fixture";
import { projectFixture } from "./project-fixture";

const fps = { num: 30, den: 1 };
const fill = "position:absolute;inset:0;width:100%;height:100%";
const page = (root = "") =>
  `<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="6" data-fps="30"${root}>
<video id="a" src="talk.mp4" muted data-start="0" data-duration="6" data-media-start="0" data-track-index="0" style="${fill}"></video>
</main></body></html>`;
const read = (html: string) => parseComposition(html, emptyTimelineSettings());
const edit = (html: string, command: CommandInput) => {
  const parsed = read(html);
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(parsed.timeline, [CommandSchema.parse(command)], {
      onCreate: (id, origin) => origins.set(id, origin),
      newId: countingIds,
    }),
  );
  return patchComposition(parsed, timeline, origins);
};
const blurAttributes = (html: string) =>
  [...html.matchAll(/data-motion-blur[a-z-]*="[^"]*"/g)].map(([text]) => text);

test("motion blur is written as HyperFrames reads it, and Off leaves the source as it was", () => {
  const subtle = edit(page(), { type: "setMotionBlur", motionBlur: "subtle" });
  expect(blurAttributes(subtle).toSorted()).toEqual([
    'data-motion-blur-events="on"',
    'data-motion-blur="on"',
  ]);
  expect(read(subtle).timeline.motionBlur).toBe("subtle");

  const strong = edit(subtle, { type: "setMotionBlur", motionBlur: "strong" });
  expect(blurAttributes(strong).toSorted()).toEqual([
    'data-motion-blur-events="on"',
    'data-motion-blur-samples="64"',
    'data-motion-blur-shutter="720"',
    'data-motion-blur="on"',
  ]);
  expect(read(strong).timeline.motionBlur).toBe("strong");

  const off = edit(strong, { type: "setMotionBlur", motionBlur: "off" });
  expect(off).toBe(page());
  expect(read(off).timeline.motionBlur).toBeUndefined();

  // An agent's timeline_edit reply carries the change.
  const view = (html: string, revision: string) => ({
    composition: "index.html",
    revision,
    timeline: read(html).timeline,
  });
  const reply = (from: string, to: string) =>
    editReply(view(from, "a"), view(to, "b"), false).changes;
  expect(reply(page(), subtle).motionBlur).toBe("subtle");
  expect(reply(strong, off).motionBlur).toBeNull();
});

test("settings written by hand read as custom and stay until a preset replaces all of them", () => {
  const custom = page(
    ' data-motion-blur="on" data-motion-blur-shutter="480" data-motion-blur-phase="0" data-motion-blur-tier="capture"',
  );
  expect(read(custom).timeline.motionBlur).toBe("custom");
  const split = edit(custom, { type: "split", at: 60 });
  expect(blurAttributes(split)).toEqual(blurAttributes(custom));
  expect(
    blurAttributes(
      edit(custom, { type: "setMotionBlur", motionBlur: "subtle" }),
    ).toSorted(),
  ).toEqual(['data-motion-blur-events="on"', 'data-motion-blur="on"']);
  expect(edit(custom, { type: "setMotionBlur", motionBlur: "off" })).toBe(
    page(),
  );
});

test("a timeline with motion blur off again exports straight from its sources", () => {
  const subtle = edit(page(), { type: "setMotionBlur", motionBlur: "subtle" });
  expect(planDirectExport(subtle, fps, null)).toHaveProperty("reason");
  expect(
    planDirectExport(
      edit(subtle, { type: "setMotionBlur", motionBlur: "off" }),
      fps,
      null,
    ),
  ).not.toHaveProperty("reason");
});

test("motion blur is one undo step on a timeline and refused on a scene", async () => {
  const fixture = await projectFixture();
  try {
    fixture.app.route(
      "/api/cutroom",
      createTimelineRoutes(fixture.store, fixture.review),
    );
    const project = await fixture.store.create({ name: "Blur" });
    const endpoint = `/projects/${project.id}`;
    const index = join(project.path, "index.html");
    const view = async (composition: string) =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(
            `${endpoint}/timeline?composition=${encodeURIComponent(composition)}`,
          )
        ).json(),
      );
    const send = async (composition: string) =>
      fixture.request(`${endpoint}/commands`, "POST", {
        composition,
        expectedRevision: (await view(composition)).revision,
        commands: [{ type: "setMotionBlur", motionBlur: "strong" }],
      });
    await writeFile(index, page());
    await mkdir(join(project.path, "compositions"), { recursive: true });
    await writeFile(join(project.path, "compositions", "intro.html"), page());

    expect((await send("index.html")).status).toBe(200);
    expect((await view("index.html")).timeline.motionBlur).toBe("strong");
    const history = await (await fixture.request(`${endpoint}/history`)).json();
    expect(history).toMatchObject({
      nextUndo: { label: "Set motion blur to strong" },
    });
    await fixture.request(`${endpoint}/history/undo`, "POST");
    expect(await readFile(index, "utf8")).toBe(page());

    const refused = await send("compositions/intro.html");
    expect(refused.ok).toBe(false);
    expect(await refused.text()).toContain("Set motion blur on a timeline");
  } finally {
    await fixture.close();
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a graded clip that moves exports with the same motion blur as an ungraded one",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-blur-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const half = 12;
    // The same shot and move twice: first ungraded, then with a grade too faint to see.
    const clip = (id: string, start: number) =>
      `<video id="${id}" src="shot.mp4" muted data-start="${start}" data-duration="${half / 30}" data-media-start="0" data-track-index="0" style="${fill}"></video>`;
    const move = (clipId: string): CommandInput => ({
      type: "setClip",
      clipId,
      keyframes: {
        position: [
          { frame: 2, value: { x: -120, y: 0 }, ease: "linear" },
          { frame: 8, value: { x: 120, y: 0 }, ease: "linear" },
        ],
      },
    });
    const commands: CommandInput[] = [
      move("plain"),
      move("graded"),
      {
        type: "setClip",
        clipId: "graded",
        grade: { adjust: { exposure: 0.01 } },
      },
      { type: "setMotionBlur", motionBlur: "subtle" },
    ];
    const html = commands.reduce(
      edit,
      `<!doctype html><html><head><style>html,body{margin:0;background:#111}main{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="${(2 * half) / 30}" data-fps="30">
${clip("plain", 0)}
${clip("graded", half / 30)}
</main></body></html>`,
    );
    try {
      await source(join(root, "shot.mp4"), "640x360", "30", BT709);
      await writeFile(join(root, "index.html"), html);
      const state = workers.start(
        {
          project: { id: "blur", dir: root },
          outputPath: join(root, "blur.mp4"),
          format: "mp4",
          fps,
          quality: "high",
          jobId: "blur",
        },
        {
          filename: "blur.mp4",
          directory: root,
          range: { start: 0, end: 2 * half },
        },
      );
      const deadline = Date.now() + 50_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("capture");

      const pixels = await decode(state.outputPath);
      const size = WIDTH * HEIGHT * 3;
      expect(pixels.length).toBe(2 * half * size);
      for (let frame = 0; frame < half; frame++) {
        const plain = frame * size;
        const graded = plain + half * size;
        let total = 0;
        for (let i = 0; i < size; i++)
          total += Math.abs(pixels[plain + i]! - pixels[graded + i]!);
        expect(total / size, `frame ${frame}`).toBeLessThanOrEqual(3);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60_000,
);
