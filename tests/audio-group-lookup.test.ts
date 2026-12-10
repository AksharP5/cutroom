import { expect, test } from "bun:test";
import {
  isMemberGroupHidden,
  resolveGroupElement,
} from "@hyperframes/core/audio-groups";
import { parseHTML } from "linkedom";

test("a member finds its own bus instance, by stamp before author id", () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <div id="bed" data-hidden></div>
    <hf-audio-group id="music" data-hf-render-id="scene-1:music"></hf-audio-group>
    <hf-audio-group id="music" data-hf-render-id="scene-2:music" data-hidden></hf-audio-group>
    <hf-audio-group id='say "hi"'></hf-audio-group>
    <audio id="one" data-audio-group="music" data-hf-group-render-id="scene-1:music"></audio>
    <audio id="two" data-audio-group="music" data-hf-group-render-id="scene-2:music"></audio>
    <audio id="bed-member" data-audio-group="bed"></audio>
  </body></html>`);
  const [first, second, quoted] = document.querySelectorAll("hf-audio-group");
  expect(resolveGroupElement(document, "scene-2:music")).toBe(second!);
  expect(resolveGroupElement(document, "music")).toBe(first!);
  expect(resolveGroupElement(document, 'say "hi"')).toBe(quoted!);
  // An element that only shares the id is not a bus.
  expect(resolveGroupElement(document, "bed")).toBeNull();
  const member = (id: string) => document.getElementById(id)!;
  expect(isMemberGroupHidden(document, member("one"))).toBe(false);
  expect(isMemberGroupHidden(document, member("two"))).toBe(true);
  expect(isMemberGroupHidden(document, member("bed-member"))).toBe(false);
});
