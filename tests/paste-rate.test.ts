import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { clipsAtRate } from "../src/shared/timeline/frameRate";
import { ClipSchema, TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const rate = (num: number) => ({ num, den: 1 });

test("clips pasted into a timeline at another frame rate keep their times and source", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Rates" });
    const page = (fps: number, clips: string) =>
      `<main data-composition-id="main" data-fps="${fps}" data-width="1280" data-height="720" data-duration="6">${clips}</main>`;
    await writeFile(join(project.path, "index.html"), page(24, ""));
    await writeFile(
      join(project.path, "Cut.html"),
      page(
        60,
        `<video id="shot" src="shot.mp4" muted data-start="1" data-duration="2" data-media-start="3" data-track-index="0"></video>
        <div class="clip" id="words" data-start="1.5" data-duration="1" data-track-index="1">Words</div>
        <div class="clip" id="blip" data-start="4" data-duration="0.016667" data-track-index="1">Blip</div>`,
      ),
    );
    await writeFile(join(project.path, "shot.mp4"), "");
    const path = `/projects/${project.id}`;
    const read = async (composition: string) =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(`${path}/timeline?composition=${composition}`)
        ).json(),
      );
    const paste = async (...clipIds: string[]) => {
      const copied = await fixture.request(`${path}/timeline/copy`, "POST", {
        composition: "Cut.html",
        expectedRevision: (await read("Cut.html")).revision,
        clipIds,
      });
      const { id } = await copied.json();
      return fixture.request(`${path}/commands`, "POST", {
        expectedRevision: (await read("index.html")).revision,
        commands: [{ type: "paste", clipboardId: id, at: 48 }],
      });
    };
    const reply = await paste("shot", "words");
    expect(reply.status, await reply.clone().text()).toBe(200);
    const { timeline } = await read("index.html");
    expect(timeline.fps).toEqual(rate(24));
    expect(
      timeline.clips.map(({ start, duration, mediaStart }) => ({
        start: start / 24,
        seconds: duration / 24,
        mediaStart,
      })),
    ).toEqual([
      { start: 2, seconds: 2, mediaStart: 3 },
      { start: 2.5, seconds: 1, mediaStart: null },
    ]);
    // Only a copied clip has to fit the new rate.
    const short = await paste("blip");
    expect(short.status).toBe(422);
    expect(await short.text()).toContain("shorter than one frame");
  } finally {
    await fixture.close();
  }
});

test("attributes copied at another frame rate keep their timing in seconds", () => {
  const clip = ClipSchema.parse({
    id: "shot",
    track: 0,
    kind: "video",
    start: 60,
    duration: 120,
    mediaStart: 0,
    playbackRate: 1,
    src: "shot.mp4",
    sourceDuration: null,
    enabled: true,
    startRef: null,
    hasAudio: true,
    link: null,
    label: null,
    volume: null,
    opacity: null,
    fadeIn: 30,
    fadeOut: 15,
    keyframes: {
      opacity: [
        { frame: 0, value: 0, ease: "linear" },
        { frame: 60, value: 1, ease: "linear" },
      ],
    },
  });
  const [copied] = clipsAtRate([clip], rate(60), rate(24));
  expect(copied).toMatchObject({
    start: 24,
    duration: 48,
    fadeIn: 12,
    fadeOut: 6,
  });
  expect(copied!.keyframes!.opacity!.map(({ frame }) => frame)).toEqual([
    0, 24,
  ]);
});
