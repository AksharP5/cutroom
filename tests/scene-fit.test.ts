import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test("a scene of another size fits the frame when placed and when the format changes", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Scenes" });
    await mkdir(join(project.path, "scenes"), { recursive: true });
    for (const [name, width, height] of [
      ["tall", 1080, 1920],
      ["wide", 1920, 1080],
      ["moved", 1920, 1080],
      ["odd", 1917, 811],
    ] as const)
      await writeFile(
        join(project.path, `scenes/${name}.html`),
        `<template><div data-composition-id="${name}" data-width="${width}" data-height="${height}" data-duration="2"></div></template>`,
      );
    const path = `/projects/${project.id}`;
    const read = async () =>
      TimelineViewSchema.parse(
        await (await fixture.request(`${path}/timeline`)).json(),
      );
    const edit = async (...commands: object[]) => {
      const reply = await fixture.request(`${path}/commands`, "POST", {
        expectedRevision: (await read()).revision,
        commands,
      });
      expect(reply.status, await reply.clone().text()).toBe(200);
      return Object.fromEntries(
        (await read()).timeline.clips.map(({ id, x, y, scaleX, scaleY }) => [
          id,
          [x, y, scaleX, scaleY],
        ]),
      );
    };
    const placed = await edit(
      ...["tall", "wide", "moved", "odd"].map((id, index) => ({
        type: "insert",
        track: 0,
        at: index * 30,
        clip: {
          kind: "composition",
          id,
          src: `scenes/${id}.html`,
          duration: 30,
        },
      })),
      { type: "setClip", clipId: "moved", x: 40 },
    );
    expect(placed).toEqual({
      tall: [420, -420, 0.5625, 0.5625],
      wide: [null, null, null, null],
      moved: [40, null, null, null],
      // 1920 / 1917, rounded up so no edge shows.
      odd: [1.5, 134.5, 1.0016, 1.0016],
    });
    const vertical = await edit({
      type: "setFormat",
      width: 1080,
      height: 1920,
      fps: { num: 30, den: 1 },
    });
    expect(vertical).toEqual({
      tall: [null, null, null, null],
      wide: [-420, 420, 0.5625, 0.5625],
      moved: [40, null, null, null],
      odd: [-418.5, 554.5, 0.5634, 0.5634],
    });
  } finally {
    await fixture.close();
  }
});

test("a timeline placed in another keeps filling it when its own format changes", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Placed timelines" });
    await writeFile(
      join(project.path, "intro.html"),
      `<!doctype html><main data-composition-id="intro" data-width="1920" data-height="1080" data-fps="30" data-duration="2"></main>`,
    );
    const path = `/projects/${project.id}`;
    const read = async (composition = "index.html") =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(`${path}/timeline?composition=${composition}`)
        ).json(),
      );
    const edit = async (composition: string, ...commands: object[]) => {
      const reply = await fixture.request(`${path}/commands`, "POST", {
        composition,
        expectedRevision: (await read(composition)).revision,
        commands,
      });
      expect(reply.status, await reply.clone().text()).toBe(200);
    };
    const insert = (id: string, at: number) => ({
      type: "insert",
      track: 0,
      at,
      clip: { kind: "composition", id, src: "intro.html", duration: 30 },
    });
    await edit("index.html", insert("filling", 0), insert("moved", 30), {
      type: "setClip",
      clipId: "moved",
      x: 40,
    });
    const index = () => readFile(join(project.path, "index.html"), "utf8");
    const before = await index();
    await edit("intro.html", {
      type: "setFormat",
      width: 1080,
      height: 1920,
      fps: { num: 30, den: 1 },
    });
    expect(
      (await read()).timeline.clips.map(({ id, x, y, scaleX }) => [
        id,
        x,
        y,
        scaleX,
      ]),
    ).toEqual([
      ["filling", 420, -420, 0.5625],
      ["moved", 40, null, null],
    ]);
    expect((await index()).match(/data-width="1080"/g)).toHaveLength(2);

    const undo = await fixture.request(`${path}/history/undo`, "POST", {});
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect(await index()).toBe(before);
  } finally {
    await fixture.close();
  }
});
