import { expect, test } from "bun:test";
import { Hono } from "hono";
import {
  TIMELINE_VERSION_HEADER,
  TimelineViewSchema,
  type CommandInput,
  type TimelineView,
} from "../src/shared/timeline/schema";
import { savedViewSchema } from "../src/client/edit/saveAnswer";
import { createProjectRoutes } from "../src/server/projects/routes";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const clips = 300;

async function open() {
  const fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  const app = new Hono()
    .route("/api/cutroom", timeline)
    .route(
      "/api/cutroom",
      createProjectRoutes(
        fixture.store,
        fixture.review,
        undefined,
        undefined,
        timeline.timelineSnapshot,
      ),
    );
  const project = await fixture.store.create({ name: "Long timeline" });
  const url = `http://localhost/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await app.request(`${url}/timeline`, {
          headers: { [TIMELINE_VERSION_HEADER]: "" },
        })
      ).json(),
    );
  const send = async (path: string, held: TimelineView, body: object) => {
    const response = await app.request(`${url}/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TIMELINE_VERSION_HEADER]: held.version ?? "",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return { bytes: text.length, answer: JSON.parse(text) };
  };
  const save = async (held: TimelineView, commands: CommandInput[]) => {
    const { bytes, answer } = await send("commands", held, {
      expectedRevision: held.revision,
      commands,
    });
    return { bytes, view: savedViewSchema(held).parse(answer) };
  };
  const step = async (held: TimelineView, direction: "undo" | "redo") => {
    const { bytes, answer } = await send(`history/${direction}`, held, {
      composition: held.composition,
    });
    return { bytes, view: savedViewSchema(held).parse(answer.view) };
  };
  const { view } = await save(
    await read(),
    Array.from({ length: clips }, (_, index) => ({
      type: "insert" as const,
      clip: {
        id: `title-${index}`,
        kind: "title" as const,
        text: `Title ${index}`,
        duration: 30,
      },
      track: 0,
      at: index * 30,
    })),
  );
  return { fixture, read, save, step, view };
}

test("a save, Undo and Redo answer with what they changed, and the editor holds the whole timeline", async () => {
  const { fixture, read, save, step, view } = await open();
  try {
    const whole = JSON.stringify(view).length;
    const [first, second, third] = view.timeline.clips;
    let held = view;
    for (const commands of [
      [{ type: "setClip", clipId: second!.id, opacity: 0.5 }],
      [{ type: "trim", clipId: third!.id, edge: "end", to: 80 }],
      [{ type: "remove", clipIds: [first!.id], ripple: true }],
      [{ type: "setMarker", frame: 12, name: "Here" }],
    ] satisfies CommandInput[][]) {
      const saved = await save(held, commands);
      expect(saved.bytes, commands[0]!.type).toBeLessThan(whole / 5);
      expect(saved.view.timeline).toEqual((await read()).timeline);
      held = saved.view;
    }
    expect(held.timeline.clips).toHaveLength(clips - 1);
    expect(held.timeline.clips[5]).toMatchObject({
      id: "title-6",
      start: 150,
    });
    for (const direction of ["undo", "undo", "redo"] as const) {
      const replayed = await step(held, direction);
      expect(replayed.bytes, direction).toBeLessThan(whole / 5);
      expect(replayed.view.timeline).toEqual((await read()).timeline);
      held = replayed.view;
    }
  } finally {
    await fixture.close();
  }
});

test("a save on a timeline the editor holds differently answers with all of it", async () => {
  const { fixture, read, save, view } = await open();
  try {
    const [first] = view.timeline.clips;
    const { view: saved } = await save(
      {
        ...view,
        version: "another",
        timeline: { ...view.timeline, clips: [] },
      },
      [{ type: "setClip", clipId: first!.id, opacity: 0.5 }],
    );
    expect(saved.timeline).toEqual((await read()).timeline);
  } finally {
    await fixture.close();
  }
});
