import { expect, test } from "bun:test";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { timelinePage } from "../src/server/projects/store";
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

/** A synced camera and screen with the camera's sound, then `commands` on it. */
function take(...edits: CommandInput[][]) {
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
  return pages.map((page) => sceneLayouts(page)!);
}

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
    expect(first!.rules).toContain(`[data-cutroom-keyframes="${keyframes}"]`);
  // The second key is measured from the first one's layout, not from the page as loaded.
  expect(Object.keys(sceneLayoutUpdate(screen!, back!)!.clips).sort()).toEqual([
    "cam",
    "screen",
  ]);
  expect(sceneLayoutUpdate(screen!, screen!)).toBeNull();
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
