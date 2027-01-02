import { expect, test } from "bun:test";
import { browserExecutable } from "../src/server/hyperframes/render";
import { exportedWhiteBands } from "./export-film";

const canExport = browserExecutable() && Bun.which("ffmpeg");
const film = (body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><script src="gsap.min.js"></script></head><body style="margin:0"><main data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="0.5" style="position:relative;width:160px;height:120px">${body}</body></html>`;

test.skipIf(!canExport)(
  "an export plays GSAP effects registered after the timeline, and leaves out a removed timeline",
  async () => {
    const band = (id: string) =>
      `<div id="${id}" style="height:40px;background:#000"></div>`;
    const shown = await exportedWhiteBands({
      "index.html":
        film(`${band("tween")}${band("nested")}${band("removed")}</main><script>
const tl = gsap.timeline({ paused: true });
const white = { backgroundColor: "#fff", duration: 0.1 };
gsap.registerEffect({ name: "light", extendTimeline: true, effect: (target) => gsap.to(target, white) });
gsap.registerEffect({ name: "lightLater", extendTimeline: true, effect: (target) => gsap.timeline().to(target, white) });
const removed = gsap.timeline().to("#removed", white);
tl.light("#tween", {}, 0).lightLater("#nested", {}, 0).add(removed, 0);
tl.remove(removed);
window.__timelines = { main: tl };
</script>`),
    });
    expect(shown).toEqual([true, true, false]);
  },
  60000,
);

test.skipIf(!canExport)(
  "scenes that set up in window.onload or a frame callback play in an export without holding it up",
  async () => {
    const scene = (id: string, setUpLater: (setUp: string) => string) =>
      `<template id="${id}-template"><div data-composition-id="${id}" data-width="160" data-height="40" data-duration="0.5"><div id="${id}-band" style="height:40px;background:#000"></div><script>${setUpLater(
        `const tl = gsap.timeline({ paused: true }).to("#${id}-band", { backgroundColor: "#fff", duration: 0.1 }); window.__timelines = window.__timelines || {}; window.__timelines["${id}"] = tl;`,
      )}</script></div></template>`;
    const placed = (id: string, row: number) =>
      `<div id="${id}-clip" class="clip" data-composition-id="${id}" data-composition-src="${id}.html" data-start="0" data-duration="0.5" data-track-index="${row}" style="position:absolute;left:0;top:${row * 40}px;width:160px;height:40px"></div>`;
    const started = Date.now();
    const shown = await exportedWhiteBands({
      "first.html": scene(
        "first",
        (setUp) => `window.onload = () => { ${setUp} };`,
      ),
      "second.html": scene(
        "second",
        (setUp) => `window.onload = () => { ${setUp} };`,
      ),
      "third.html": scene(
        "third",
        (setUp) =>
          `requestAnimationFrame(() => requestAnimationFrame(() => { ${setUp} }));`,
      ),
      "index.html": film(
        `${placed("first", 0)}${placed("second", 1)}${placed("third", 2)}</main>`,
      ),
    });
    expect(shown).toEqual([true, true, true]);
    // A scene whose animation never arrives is given 45 seconds.
    expect(Date.now() - started).toBeLessThan(40000);
  },
  60000,
);
