import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMediaService } from "../src/server/media/service";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore, timelinePage } from "../src/server/projects/store";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { TrackGainPreviewSchema } from "../src/shared/preview";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import {
  sceneLayoutUpdate,
  sceneLayouts,
} from "../src/server/hyperframes/sceneLayouts";
import { countingIds } from "./clip-ids";

const size = { width: 1920, height: 1080 };
const settings = {
  ...emptyTimelineSettings(),
  sources: {
    "cam.mp4": {
      role: "camera" as const,
      take: { id: "take1", offset: 0 },
      size,
    },
    "screen.mp4": {
      role: "screen" as const,
      take: { id: "take1", offset: 0 },
      size,
    },
  },
};

/** A synced camera and screen with the camera's sound, then each edit on it, as pages. */
function pages(...edits: CommandInput[][]) {
  let html = timelinePage({
    name: "Take",
    width: 1920,
    height: 1080,
    fps: { num: 30, den: 1 },
    duration: 0,
  });
  const pages: string[] = [];
  for (const commands of [
    [
      {
        type: "insert",
        track: 0,
        at: 0,
        clip: {
          id: "screen",
          kind: "video",
          src: "screen.mp4",
          duration: 900,
          muted: true,
        },
      },
      {
        type: "insert",
        track: 1,
        at: 0,
        clip: { id: "cam", kind: "video", src: "cam.mp4", duration: 900 },
      },
      { type: "link", clipIds: ["screen", "cam"] },
      { type: "setScene", from: 0, to: 900, scene: "camera" },
    ] satisfies CommandInput[],
    ...edits,
  ]) {
    const parsed = parseComposition(html, settings, {});
    const origins = new Map();
    const timeline = canonicalTimeline(
      applyAll(
        parsed.timeline,
        commands.map((command) => CommandSchema.parse(command)),
        {
          onCreate: (id, origin) => origins.set(id, origin),
          newId: countingIds,
          clipboards: new Map(),
        },
      ),
    );
    html = patchComposition(parsed, timeline, origins, new Map());
    pages.push(html);
  }
  return pages;
}

const take = (...edits: CommandInput[][]) =>
  pages(...edits).map((page) => sceneLayouts(page)!);

test("a scene key during Play sends only the pictures it moves and the rules they need", () => {
  const [camera, screen, back] = take(
    [{ type: "setScene", from: 300, to: 900, scene: "screen" }],
    [{ type: "setScene", from: 450, to: 900, scene: "camera" }],
  );
  const first = sceneLayoutUpdate(camera!, screen!);
  expect(Object.keys(first!.clips).sort()).toEqual(["cam", "screen"]);
  expect(first!.clips.screen!["data-hidden"]).toBeNull();
  for (const keyframes of [
    first!.clips.cam!["data-cutroom-keyframes"],
    first!.clips.screen!["data-cutroom-keyframes"],
  ])
    expect(first!.rules[keyframes!]).toContain(
      `[data-cutroom-keyframes="${keyframes}"]`,
    );
  expect(first!.base).toStartWith(":where([data-cutroom-keyframes])");
  // The second key is measured from the first one's layout, not from the page as loaded.
  expect(Object.keys(sceneLayoutUpdate(screen!, back!)!.clips).sort()).toEqual([
    "cam",
    "screen",
  ]);
  expect(sceneLayoutUpdate(screen!, screen!)).toBeNull();
});

test("a scene over a whole clip sends its new placement, and nothing when the clip's look changed too", () => {
  const page = (scene: string, style: string, position = "") =>
    sceneLayouts(
      `<html><body><main data-composition-id="main" data-fps="30"><video id="screen" muted src="screen.mp4" style="inset:0;${style}" data-cutroom-scene="${scene}" ${position}></video></main></body></html>`,
    )!;
  const side = page(
    "side",
    " scale: 0.6667",
    'data-x="-320" data-hf-edit-base-x="0"',
  );
  const screen = page("screen", "");
  expect(sceneLayoutUpdate(screen, side)!.clips.screen).toMatchObject({
    style: "inset:0; scale: 0.6667",
    "data-x": "-320",
  });
  expect(sceneLayoutUpdate(side, screen)!.clips.screen).toMatchObject({
    style: "inset:0;",
    "data-x": null,
  });
  expect(
    sceneLayoutUpdate(screen, page("side", " scale: 0.6667; opacity: 0.5")),
  ).toBeNull();
});

test("an edit that changes what plays is not a scene layout", () => {
  const [camera, louder, titled] = take(
    [{ type: "setClip", clipId: "cam-audio", volume: 0.5 }],
    [
      {
        type: "insert",
        track: 3,
        at: 0,
        clip: { kind: "title", text: "Hello", duration: 300 },
      },
    ],
  );
  expect(sceneLayoutUpdate(camera!, louder!)).toBeNull();
  expect(sceneLayoutUpdate(louder!, titled!)).toBeNull();
});

test("a key after a reply the page never took is measured from the page it still shows", async () => {
  const [camera, screen, back] = pages(
    [{ type: "setScene", from: 300, to: 900, scene: "screen" }],
    [{ type: "setScene", from: 450, to: 900, scene: "camera" }],
  );
  const root = await mkdtemp(join(tmpdir(), "scene-layouts-"));
  const projects = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const media = createMediaService({});
  const app = new Hono();
  app.route(
    "/api",
    createHyperframesApi(projects, createReviewService(projects), media),
  );
  const listening = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const project = await projects.create({ name: "Take" });
  const preview = `${listening.url.origin}/api/projects/${project.id}/isolated-preview`;
  const write = (html: string) =>
    writeFile(join(project.path, "index.html"), html);
  const follow = async (query: string, headers = {}) => {
    const redirect = await fetch(`${preview}?${query}`, { redirect: "manual" });
    const location = redirect.headers.get("location");
    return location ? fetch(new URL(location, preview), { headers }) : redirect;
  };
  /** The mix reply for the page on disk, asked during Play from the page shown at `shown`. */
  const mix = async (shown: string) =>
    TrackGainPreviewSchema.parse(
      await (
        await follow(
          `cutroom-mix=1&v=1&cutroom-layout=page&cutroom-shown=${encodeURIComponent(shown)}`,
        )
      ).json(),
    );
  try {
    await write(camera!);
    const loaded = await follow("document=page", {
      "sec-fetch-dest": "iframe",
      "sec-fetch-site": "same-origin",
    });
    const shown = /cutroom-mix-signature" content="([^"]+)"/.exec(
      await loaded.text(),
    )![1]!;
    // The page's layouts are read off the response's path.
    await Bun.sleep(0);
    await write(screen!);
    const dropped = await mix(shown);
    expect(dropped.layout).toBeDefined();
    await write(back!);
    const newer = await mix(shown);
    expect(Object.keys(newer.layout!.clips).sort()).toEqual(["cam", "screen"]);
    // Taking it, the page asks from there next.
    await write(screen!);
    expect((await mix(newer.signature)).layout).toBeDefined();
    expect((await mix("sha256:unknown")).layout).toBeUndefined();
  } finally {
    await listening.stop(true);
    await media.dispose();
    await projects.close();
    await rm(root, { recursive: true, force: true });
  }
});
