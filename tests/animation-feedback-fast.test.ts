import { expect, test } from "bun:test";
import { timelinePage } from "../src/server/projects/store";
import { animationFeedback } from "../src/server/timeline/animationFeedback";
import { parseComposition } from "../src/server/timeline/composition";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";

const vendor = "assets/vendor/gsap.min.js";
const bundled = await Bun.file(
  Bun.resolveSync("gsap/dist/gsap.min.js", import.meta.dir),
).text();
const page = timelinePage(
  {
    name: "Prices",
    width: 1920,
    height: 1080,
    fps: { num: 30, den: 1 },
    duration: 20,
  },
  `<div id="hero" class="clip" data-start="2" data-duration="4" data-track-index="0"><span class="price\u00a0badge">Hero</span></div>`,
);

function move(html: string, scripts: Record<string, string>) {
  const settings = emptyTimelineSettings();
  return animationFeedback(
    parseComposition(html, settings),
    parseComposition(
      html.replace('data-start="2"', 'data-start="3"'),
      settings,
    ),
    new Map([["hero", 1]]),
    new Map(),
    new Map(),
    async (src) => scripts[src] ?? null,
  );
}

test("a move checks the current contents of the starter script on every edit", async () => {
  expect(await move(page, { [vendor]: bundled })).toEqual([]);
  const edited = `${bundled}\ngsap.to("#hero", { x: 10, duration: 1 }, 2);`;
  expect(await move(page, { [vendor]: edited })).toEqual([
    { clipId: "hero", label: "hero" },
  ]);
  expect(await move(page, { [vendor]: bundled })).toEqual([]);
});

test("a second script can animate a descendant of the moved clip", async () => {
  const html = page.replace(
    "</body>",
    '<script src="anim.js"></script></body>',
  );
  const tween = `const {timeline} = gsap;
    const tl = timeline({paused: true});
    tl.to("span, .badge", {x: 10, duration: 1}, 2);
    window.__timelines = {main: tl};`;
  expect(await move(html, { [vendor]: bundled, "anim.js": tween })).toEqual([
    { clipId: "hero", label: "hero" },
  ]);
});

test("a script inside noscript still reaches the existing warning check", async () => {
  const html = page.replace(
    "</body>",
    '<noscript><script>gsap.to("#hero", {x: 10}, 2)</script></noscript></body>',
  );
  expect(await move(html, { [vendor]: bundled })).toEqual([
    { clipId: "hero", label: "hero" },
  ]);
});
