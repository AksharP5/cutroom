import { expect, test } from "bun:test";
import { trackGainPreview } from "../src/server/hyperframes/trackGainPreview";

const html = `<html><head><meta name="hyperframes-project-signature" content="before"></head><body><main><hf-audio-group id="track" data-cutroom-track="1" data-hf-id="generated" data-volume="0.5"></hf-audio-group><audio id="clip" data-hf-id="clip-identity" data-hf-group-render-id="track" data-audio-group="track" data-volume="0.4"></audio><hf-audio-group id="authored" data-volume="0.7"></hf-audio-group><hf-audio-group id="automated" data-volume="0.6" data-automation='{"version":1,"lanes":[]}'></hf-audio-group><script>const level = 1;</script></main></body></html>`;

test("only faders and compiler routing metadata may reuse a playing preview", () => {
  const before = trackGainPreview(html);
  const after = trackGainPreview(
    html
      .replace('content="before"', 'content="after"')
      .replace('data-hf-id="generated"', 'data-hf-id="regenerated"')
      .replace('data-volume="0.5"', 'data-volume="0.25"')
      .replace('data-volume="0.7"', 'data-volume="0.35"'),
  );
  expect(after.signature).toBe(before.signature);
  expect(
    trackGainPreview(
      html.replace(
        'id="clip" data-hf-id="clip-identity"',
        'data-hf-id="clip-identity" id="clip"',
      ),
    ).signature,
  ).toBe(before.signature);
  // A bus without automation is a fader too; an automation lane owns the other's gain.
  expect(after.gains).toEqual([
    { id: "track", volume: 0.25 },
    { id: "authored", volume: 0.35 },
  ]);
  for (const changed of [
    html.replace('data-volume="0.4"', 'data-volume="0.2"'),
    html.replace('data-volume="0.6"', 'data-volume="0.2"'),
    // Above one stage's +12 dB, an authored level reloads rather than set in place.
    html.replace('data-volume="0.7"', 'data-volume="7.9"'),
    html.replace("clip-identity", "authored-new-identity"),
    html.replace("const level = 1", "const level = 2"),
    html.replace('data-audio-group="track"', 'data-audio-group="authored"'),
  ])
    expect(trackGainPreview(changed).signature).not.toBe(before.signature);
});

test("a prepared take can be saved without reloading the preview", () => {
  const audition = (
    shown: number,
    active: string,
    standby: string,
    style = "",
  ) =>
    `<script data-hf-media-codec-map>window.__HF_MEDIA_SOURCE_FACTS__={"${active}":{}}</script>
     <video id="shot" data-hf-id="generated-${shown}" data-cutroom-version-owner="shot"
       data-cutroom-version="${shown}" data-cutroom-shown data-cutroom-version-index="${shown}"
       data-cutroom-versions='[{"name":"One","src":"one.mp4"},{"name":"Two","src":"two.mp4"}]'
       data-media-start="${shown}" src="${active}" style="${style}"></video><video
       id="cutroom-version-shot-${1 - shown}" data-cutroom-version-owner="shot"
       data-cutroom-version="${1 - shown}" src="${standby}"></video>`;
  const a = audition(0, "one.mp4", "two.mp4");
  const b = audition(1, "two.mp4", "one.mp4");
  const signature = (page: string) =>
    trackGainPreview(page, "index.html", true).signature;
  expect(signature(a)).toBe(signature(b));
  expect(trackGainPreview(a).signature).not.toBe(trackGainPreview(b).signature);
  expect(signature(a)).not.toBe(
    signature(audition(1, "two.mp4", "one.mp4", "opacity:0.4")),
  );
});

test("a fader under generated captions plays on; any other scene, or a fader in one, reloads", () => {
  const page = (shared: string, level: string, scene: string) =>
    `<html><head><meta name="hf-scene-parts" content='{"shared":"${shared}","scenes":{"s":"1"}}'></head><body><main data-composition-id="main"><hf-audio-group id="track" data-cutroom-track="1" data-volume="${level}"></hf-audio-group><audio id="voice" data-audio-group="track"></audio>${scene}</main></body></html>`;
  const captions = (words: string, kind = ' data-track-kind="captions"') =>
    `<div data-hf-scene="s" data-composition-file="compositions/captions.html" data-composition-id="captions"${kind}>${words}</div>`;
  const before = trackGainPreview(page("a", "0.5", captions("Hello")));
  const after = trackGainPreview(page("b", "0.25", captions("Hello")));
  expect(after.signature).toBe(before.signature);
  expect(after.compositions).toEqual(["index.html"]);
  expect(trackGainPreview(page("a", "0.5", captions("Hi"))).signature).not.toBe(
    before.signature,
  );
  for (const scene of [
    captions("Hello", ""),
    captions(
      '<hf-audio-group id="scene-track" data-cutroom-track="1"></hf-audio-group>',
    ),
  ])
    expect(trackGainPreview(page("a", "0.5", scene)).compositions).toEqual([
      "index.html",
      "compositions/captions.html",
    ]);
});
