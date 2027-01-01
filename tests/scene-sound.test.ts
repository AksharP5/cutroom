import { expect, test } from "bun:test";
import {
  parseAutomation,
  sampleAutomationLane,
  VOLUME_TARGET,
} from "@hyperframes/core/audio-automation";
import { fadeGain, readElementFades } from "@hyperframes/core/audio-fade";
import { parseHTML } from "linkedom";
import { mixSceneSound } from "../src/server/hyperframes/sceneSound";

const seconds = (frames: number) => (frames / 30).toFixed(6);

/** How loud a scene's sound plays at a frame of a scene clip that starts the timeline. */
function heard(clip: { frames: number; attrs?: string; sound?: string }) {
  const html = mixSceneSound(
    `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-duration="10"><div data-composition-id="scene" data-composition-src="scene.html" data-start="0" data-duration="${seconds(clip.frames)}" ${clip.attrs ?? ""}><audio id="music" src="music.wav" data-start="0" data-duration="6" ${clip.sound ?? ""}></audio></div></main></body></html>`,
  );
  const music = parseHTML(html).document.querySelector("audio")!;
  const lane = parseAutomation(
    music.getAttribute("data-automation") ?? '{"version":1,"lanes":[]}',
  ).lanes.find(({ target }) => target === VOLUME_TARGET);
  const length = Math.min(clip.frames / 30, 6);
  return (frame: number) =>
    fadeGain(frame / 30, length, readElementFades(music)) *
    (lane ? sampleAutomationLane(lane, frame / 30) : 1);
}

test("a scene's fade-out plays whether its length rounds up or down", () => {
  for (const frames of [50, 51, 52, 53]) {
    const level = heard({ frames, attrs: `data-fade-out="${seconds(20)}"` });
    expect(level(frames - 30)).toBeCloseTo(1, 4);
    expect(level(frames - 10)).toBeCloseTo(0.5, 4);
    expect(level(frames)).toBeCloseTo(0, 4);
  }
});

test("ending a scene early leaves the fades of the sound inside it where they are", () => {
  const sound = `data-fade-in="1" data-fade-out="2"`;
  const whole = heard({ frames: 180, sound });
  // Before the fade-out, part way down it, and inside the fade-in.
  for (const frames of [90, 150, 20]) {
    const cut = heard({ frames, sound });
    for (let frame = 0; frame < frames; frame++)
      expect(cut(frame)).toBeCloseTo(whole(frame), 4);
  }
});
