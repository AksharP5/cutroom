import { expect, test } from "bun:test";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import {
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

test("a delivery scene places angles a person placed by hand, keyframes and fit included", () => {
  const parsed = edited([
    ...(["camera", "screen"] as const).map((role) => ({
      type: "setSource" as const,
      src: `${role}.mp4`,
      role,
      take: { id: "demo", offset: 0 },
    })),
    { type: "setScene", from: 0, to: 90, scene: "camera" },
    { type: "setScene", from: 90, to: 180, scene: "side" },
    { type: "split", at: 120 },
    // None on a piece whose scene changed inside it holds each layout as keyframes.
    { type: "setScene", from: 0, to: 120, scene: null },
    { type: "setClip", clipId: "scr", style: { objectFit: "cover" } },
  ] as CommandInput[]);
  expect(clip(parsed.timeline, "cam").keyframes?.position).toBeDefined();
  expect(clip(parsed.timeline, "scr").style.objectFit).toBe("cover");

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
    style: { objectFit: "contain" },
  });
  expect(clip(delivery, "voice")).toEqual({
    ...clip(parsed.timeline, "voice"),
    link: null,
  });
  expect(delivery.html).not.toContain("data-cutroom-keyframes");
});
