import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { AGENT_HEADER } from "../src/shared/review";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test("an agent hears that a grade makes the export slow only when it does", async () => {
  const fixture = await projectFixture();
  const { app, store, review } = fixture;
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  try {
    const project = await store.create({ name: "Slow grade" });
    const video = (id: string, start: number) =>
      `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="10" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`;
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="20">
${video("talk", 0)}
${video("street", 10)}
</main></body></html>`,
    );
    const path = `/api/cutroom/projects/${project.id}`;
    const edit = async (command: object, agent = true) => {
      const { revision } = TimelineViewSchema.parse(
        await (await app.request(`${path}/timeline`)).json(),
      );
      const response = await app.request(`${path}/commands`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(agent && { [AGENT_HEADER]: "external" }),
        },
        body: JSON.stringify({
          expectedRevision: revision,
          commands: [command],
        }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return TimelineViewSchema.parse(await response.json()).notices;
    };
    const vignette = (clipId: string) => ({
      type: "setClip",
      clipId,
      grade: { details: { vignette: 0.5 } },
    });
    // The zoom magnifies the clip's own vignette, which only the browser draws.
    await edit({
      type: "setClip",
      clipId: "talk",
      region: {
        effect: "zoom",
        box: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      },
    });

    expect(
      await edit({
        type: "setClip",
        clipId: "talk",
        grade: { adjust: { exposure: 0.2 } },
      }),
    ).toBeUndefined();
    expect(await edit(vignette("street"))).toBeUndefined();
    const [notice] = (await edit(vignette("talk")))!;
    expect(notice).toBe(
      "This makes an MP4 export much slower: the browser now has to draw 300 of its 600 frames, 300 more than before. Reason: The vignette needs the composited picture.",
    );
    // The frames are already slow, so changing the vignette adds nothing to say.
    expect(
      await edit({
        type: "setClip",
        clipId: "talk",
        grade: { details: { vignette: 0.7 } },
      }),
    ).toBeUndefined();

    await app.request(`${path}/history/undo`, { method: "POST" });
    await app.request(`${path}/history/undo`, { method: "POST" });
    expect(await edit(vignette("talk"), false)).toBeUndefined();
  } finally {
    await fixture.close();
  }
});
