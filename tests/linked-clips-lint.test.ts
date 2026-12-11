import { expect, test } from "bun:test";
import { lintHyperframeHtml } from "@hyperframes/core/lint";

const outOfSync = async (clips: string) =>
  (
    await lintHyperframeHtml(
      `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="20">${clips}</main></body></html>`,
    )
  ).findings.filter(({ code }) => code === "linked_clips_out_of_sync");

test("a split edit, a transition handle and a second angle stay in sync; a slipped partner does not", async () => {
  const camera = `<video id="camera" src="camera.mp4" muted data-start="4" data-duration="6" data-media-start="10" data-track-index="0" data-link="take"></video>`;
  const screen = `<video id="screen" src="screen.mp4" muted data-start="4" data-duration="6" data-media-start="6.6" data-track-index="1" data-link="take"></video>`;
  // The sound starts 0.5 s early and runs 1 s long: a J cut with a handle, same source position.
  const sound = (mediaStart: number) =>
    `<audio id="sound" src="camera.mp4" data-start="3.5" data-duration="7" data-media-start="${mediaStart}" data-track-index="2" data-link="take"></audio>`;
  const fast = `<video id="fast" src="camera.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-playback-rate="2" data-link="speed"></video><audio id="fast-sound" src="camera.mp4" data-start="0.5" data-duration="1.5" data-media-start="1" data-playback-rate="2" data-link="speed"></audio>`;

  expect(await outOfSync(camera + screen + sound(9.5) + fast)).toEqual([]);

  const slipped = await outOfSync(camera + screen + sound(9.6) + fast);
  expect(slipped.map(({ message }) => message)).toEqual([
    'Linked clips #camera, #screen, #sound (data-link="take") differ in source offset.',
  ]);

  // Playback treats a rate of 0 as 1, so a slip at that rate is still a slip.
  const zeroRate = await outOfSync(
    `<video id="still" src="camera.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-playback-rate="0" data-link="zero"></video><audio id="still-sound" src="camera.mp4" data-start="0" data-duration="2" data-media-start="2" data-playback-rate="0" data-link="zero"></audio>`,
  );
  expect(zeroRate.map(({ message }) => message)).toEqual([
    'Linked clips #still, #still-sound (data-link="zero") differ in source offset.',
  ]);
});
