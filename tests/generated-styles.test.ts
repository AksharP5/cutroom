import { expect, test } from "bun:test";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { SourceSchema } from "../src/shared/project";
import { trackStackingStyle } from "../src/server/timeline/composition";
import { keyframeStyle } from "../src/server/timeline/keyframes";
import { createLinter } from "../src/server/hyperframes/lint";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { projectFixture } from "./project-fixture";

test("source saves refresh only the scene's generated track rules, with the saved version and one Undo", async () => {
  const fixture = await projectFixture();
  const project = await fixture.store.create({ name: "Scene order" });
  const path = "compositions/scene.html";
  const route = `/projects/${project.id}`;
  const save = async (content: string, expectedVersion: string | null) =>
    SourceSchema.parse(
      await (
        await fixture.request(`${route}/source`, "PUT", {
          path,
          content,
          expectedVersion,
        })
      ).json(),
    );
  const scene = (sheet: string, track: number) =>
    `<template>${sheet}<style>#a{z-index:90}</style><div data-composition-id="scene">
<div id="a" data-start="0" data-track-index="3" style="z-index:40"></div>
<div data-start="0" data-track-index="${track}"><div data-start="0" data-track-index="8"></div></div>
<audio data-start="0" data-track-index="9"></audio></div></template>`;
  try {
    const created = await save(
      scene(trackStackingStyle("scene", [3]), 5),
      null,
    );
    expect(created.content).toBe(scene(trackStackingStyle("scene", [3, 5]), 5));
    const next = await save(
      scene(trackStackingStyle("scene", [3, 5]), 7),
      created.version,
    );
    expect(next.content).toBe(scene(trackStackingStyle("scene", [3, 7]), 7));
    expect((await fixture.request(`${route}/history/undo`, "POST")).ok).toBe(
      true,
    );
    expect(await readFile(join(project.path, path), "utf8")).toBe(
      created.content,
    );
    const custom = scene(
      trackStackingStyle("scene", [3]).replace("z-index:3", "z-index:77"),
      5,
    );
    expect((await save(custom, created.version)).content).toBe(custom);
  } finally {
    await fixture.close();
  }
});

test("a source edit changes the rendered keyframes before another timeline read", async () => {
  const fixture = await projectFixture();
  const project = await fixture.store.create({ name: "Opacity" });
  const route = `/projects/${project.id}/source`;
  const initial = await readFile(join(project.path, "index.html"), "utf8");
  const page = (opacity: number, rules: number) =>
    initial
      .replace(
        "<head>",
        `<head>${keyframeStyle([`opacity 0 ${rules}`], { num: 30, den: 1 })}`,
      )
      .replace(
        "</main>",
        `<div id="cover" data-start="0" data-duration="2" data-track-index="3" data-cutroom-keyframes="opacity 0 ${opacity}"></div></main>`,
      );
  try {
    await writeFile(join(project.path, "index.html"), page(1, 1));
    const source = SourceSchema.parse(
      await (await fixture.request(route)).json(),
    );
    const saved = await fixture.request(route, "PUT", {
      content: page(0, 1),
      expectedVersion: source.version,
    });
    expect(SourceSchema.parse(await saved.json()).content).toBe(page(0, 0));
  } finally {
    await fixture.close();
  }
});

test("a scene still saves exactly as submitted when index.html is missing", async () => {
  const fixture = await projectFixture();
  const project = await fixture.store.create({ name: "Missing entry" });
  const path = "compositions/scene.html";
  const route = `/projects/${project.id}/source`;
  const scene = `<template>${trackStackingStyle("scene", [0])}<style data-cutroom-titles="1"></style>
<div data-composition-id="scene"><div data-start="0" data-duration="1" data-track-index="0">Title</div></div></template>`;
  try {
    const created = SourceSchema.parse(
      await (
        await fixture.request(route, "PUT", {
          path,
          content: scene,
          expectedVersion: null,
        })
      ).json(),
    );
    await rename(
      join(project.path, "index.html"),
      join(project.path, "index.bak"),
    );
    const content = scene.replace(
      'data-track-index="0">Title',
      'data-track-index="5">New title',
    );
    const saved = await fixture.request(route, "PUT", {
      path,
      content,
      expectedVersion: created.version,
    });
    expect(SourceSchema.parse(await saved.json()).content).toBe(content);
    expect(await readFile(join(project.path, path), "utf8")).toBe(content);
  } finally {
    await fixture.close();
  }
});

test("lint names missing tracks until opening the timeline repairs the outside edit", async () => {
  const fixture = await projectFixture();
  const linter = createLinter();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "Outside edit" });
  const file = join(project.path, "index.html");
  const route = `/projects/${project.id}`;
  const stale = trackStackingStyle("main", [0, 4]);
  const content = (await readFile(file, "utf8"))
    .replace("<head>", `<head>${stale}`)
    .replace(
      "</main>",
      `<div id="cover" data-start="0" data-duration="2" data-track-index="5"></div>
<div id="title" data-start="0" data-duration="2" data-track-index="3"></div></main>`,
    );
  try {
    await writeFile(file, content);
    const lint = await linter.project(project.path);
    expect(
      lint.results
        .flatMap(({ result }) => result.findings)
        .filter(
          ({ code }) =>
            code.includes("stacking") || code.includes("stylesheet"),
        ),
    ).toMatchObject([
      {
        code: "stale_track_stacking",
        severity: "warning",
        message: expect.stringContaining("3, 5"),
        fixHint: expect.stringContaining("Open this timeline"),
      },
    ]);
    expect(await readFile(file, "utf8")).toBe(content);
    expect((await fixture.request(`${route}/timeline`)).ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      content.replace(stale, trackStackingStyle("main", [3, 5])),
    );
    expect((await linter.project(project.path)).totalWarnings).toBe(
      lint.totalWarnings - 1,
    );
    const custom = content.replace("z-index:4", "z-index:40");
    await writeFile(file, custom);
    expect((await fixture.request(`${route}/timeline`)).ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(custom);
  } finally {
    await linter.close();
    await fixture.close();
  }
});

const fps = { num: 30000, den: 1001 };
/** The zoom's keyframes and timing as main at 735e41bc wrote them for the timeline below. */
const MAIN_ZOOM =
  '@keyframes cutroom-zoom-1tyguq9{0%{translate:0px 0px 900px;animation-timing-function:linear}97.5%{translate:0px 0px 900px;animation-timing-function:steps(1,end)}100%{translate:0px 0px 0px;animation-timing-function:linear}}\n[id="a"]{--cutroom-zoom:cutroom-zoom-1tyguq9;--cutroom-zoom-duration:1.334667s;--cutroom-zoom-delay:4.004s;--cutroom-zoom-iterations:1}';

test("a project saved with an older zoom sheet is upgraded on its first read, outside Undo", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const project = await fixture.store.create({ name: "Older zoom" });
  const path = `/projects/${project.id}`;
  const file = join(project.path, "index.html");
  const read = async () =>
    TimelineViewSchema.parse(
      await (await fixture.request(`${path}/timeline`)).json(),
    );
  const history = async () =>
    (await (await fixture.request(`${path}/history`)).json()) as {
      entries: { label: string; who: { kind: string; name: string } }[];
      nextUndo: { label: string } | null;
    };
  try {
    await writeFile(
      file,
      `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="6.673333" data-fps="30000/1001">
<video id="a" src="a.mp4" muted style="position:absolute;inset:0;width:100%;height:100%" data-start="0" data-duration="6.673333" data-track-index="0"></video>
</main></body></html>
`,
    );
    const response = await fixture.request(`${path}/commands`, "POST", {
      expectedRevision: (await read()).revision,
      label: "Add zoom",
      commands: [
        {
          type: "insert",
          track: 1,
          at: 120,
          clip: {
            kind: "adjustment",
            duration: 40,
            region: {
              effect: "zoom",
              box: { x: 0.45, y: 0.45, width: 0.1, height: 0.1 },
              in: 0,
              out: 0,
            },
          },
        },
      ],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const current = await readFile(file, "utf8");
    const older = current.replace(
      /@keyframes cutroom-zoom-[^\n]*\n\[id="a"\]\{[^\n]*\}/,
      MAIN_ZOOM,
    );
    expect(older).not.toBe(current);
    await writeFile(file, older);
    // The planners trust only a sheet this build writes, so the older one keeps the whole
    // timeline off the footage pipeline and the direct export.
    expect(planPreviewPipeline(older, fps)).toHaveProperty("reason");
    expect(planDirectExport(older, fps, null)).toHaveProperty("reason");
    await (await fixture.store.history(project)).checkpoint();
    const before = await history();

    await read();
    const upgraded = await readFile(file, "utf8");
    expect(upgraded).toBe(current);
    expect(planPreviewPipeline(upgraded, fps)).not.toHaveProperty("reason");
    expect(planDirectExport(upgraded, fps, null)).not.toHaveProperty("reason");
    await (await fixture.store.history(project)).checkpoint();
    const after = await history();
    expect(after.entries.slice(0, before.entries.length)).toEqual(
      before.entries,
    );
    expect(
      after.entries.slice(before.entries.length).map(({ label, who }) => ({
        label,
        who: who.kind,
      })),
    ).toEqual([{ label: "Updated generated styles", who: "outside" }]);
    // Undo still takes back the person's edit, never the upgrade.
    expect(after.nextUndo?.label).toBe("Add zoom");

    await read();
    await (await fixture.store.history(project)).checkpoint();
    expect((await history()).entries).toHaveLength(after.entries.length);
  } finally {
    await fixture.close();
  }
});
