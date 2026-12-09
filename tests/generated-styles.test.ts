import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { planPreviewPipeline } from "../src/server/hyperframes/pipelinePlan";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { projectFixture } from "./project-fixture";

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
