import { expect, test } from "bun:test";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import {
  elementAttributes,
  parseComposition,
  patchComposition,
  settingsOf,
} from "../src/server/timeline/composition";
import { sceneExport } from "../src/server/hyperframes/sceneExport";

const fitted =
  'style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"';
const html = `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-fps="30" data-duration="6" data-width="1920" data-height="1080">
<video id="scr" muted src="screen.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="0" ${fitted}></video>
<video id="cam" muted src="camera.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="1" ${fitted}></video>
<audio id="voice" src="camera.mp4" data-link="take" data-start="0" data-duration="6" data-track-index="2"></audio>
</main></body></html>`;
const frameSize = { width: 1920, height: 1080 };
const mediaSizes = new Map([
  ["camera.mp4", { width: 1920, height: 1080 }],
  ["screen.mp4", { width: 1280, height: 720 }],
]);
const mediaLengths = new Map([
  ["camera.mp4", 24],
  ["screen.mp4", 24],
]);

function edited(commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings(), {
    mediaLengths,
  });
  let ids = 0;
  const origins = new Map();
  const after = applyAll(
    parsed.timeline,
    commands.map((command) => CommandSchema.parse(command)),
    {
      mediaLengths,
      frameSize,
      mediaSizes,
      newId: (base) => `${base}-${++ids}`,
      onCreate: (id, origin) => origins.set(id, origin),
    },
  );
  return parseComposition(
    patchComposition(parsed, after, origins),
    settingsOf(after),
    { mediaLengths },
  );
}
const clip = (timeline: Pick<Timeline, "clips">, id: string) =>
  timeline.clips.find((c) => c.id === id)!;

// A take whose first piece changes scene partway through, then is set to None, which holds each
// layout as keyframes on both angles. The screen file is smaller than the frame.
const handPlaced = [
  ...(["camera", "screen"] as const).map((role) => ({
    type: "setSource" as const,
    src: `${role}.mp4`,
    role,
    take: { id: "demo", offset: 0 },
  })),
  { type: "setScene", from: 0, to: 90, scene: "camera" },
  { type: "setScene", from: 90, to: 180, scene: "side" },
  { type: "split", at: 120 },
  { type: "setScene", from: 0, to: 120, scene: null },
] as CommandInput[];

test("a delivery scene places angles a person placed by hand, keyframes and own box included", () => {
  const parsed = edited([
    ...handPlaced,
    {
      type: "setClip",
      clipId: "scr",
      style: { width: 480, height: 270, objectFit: "cover" },
    },
  ]);
  expect(clip(parsed.timeline, "cam").keyframes?.position).toBeDefined();
  expect(clip(parsed.timeline, "scr").style).toEqual({
    width: 480,
    height: 270,
    objectFit: "cover",
  });

  const delivery = sceneExport(parsed, "screen", frameSize, mediaSizes);
  expect(clip(delivery, "cam")).toMatchObject({
    scene: "screen",
    enabled: false,
    keyframes: null,
  });
  expect(clip(delivery, "scr")).toMatchObject({
    scene: "screen",
    enabled: true,
    keyframes: null,
  });
  expect(clip(delivery, "voice")).toEqual({
    ...clip(parsed.timeline, "voice"),
    link: null,
  });
  // Without a width and height the video would draw at its file's 1280 by 720, not the frame.
  const screen = parseComposition(delivery.html, settingsOf(parsed.timeline), {
    mediaLengths,
  });
  expect(clip(screen.timeline, "scr").style).toEqual({ objectFit: "contain" });
  expect(elementAttributes(delivery.html, "scr")?.style).toContain(
    "width: 100%; height: 100%",
  );
  expect(delivery.html).not.toContain("data-cutroom-keyframes");
});

test("a delivery scene refuses a picture that rotates with keyframes and points to As cut", () => {
  const parsed = edited([
    ...handPlaced,
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "rotation",
      frame: 0,
      value: 0,
    },
    {
      type: "setKeyframe",
      clipId: "cam",
      property: "rotation",
      frame: 48,
      value: 15,
    },
  ] as CommandInput[]);
  expect(() => sceneExport(parsed, "camera", frameSize, mediaSizes)).toThrow(
    "camera.mp4 rotates with keyframes, which a scene can't lay out. Choose As cut, or remove its rotation keyframes.",
  );
});
