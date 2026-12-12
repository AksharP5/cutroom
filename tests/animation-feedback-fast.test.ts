import { expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as linkedom from "linkedom";
import {
  applyAll,
  canonicalSeconds,
  canonicalTimeline,
  toSeconds,
} from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { timelinePage } from "../src/server/projects/store";
import {
  parseComposition,
  patchComposition,
  settingsOf,
} from "../src/server/timeline/composition";
import type {
  CompositionScope,
  ParsedComposition,
} from "../src/server/timeline/composition";

let parseHtmlCalls = 0;
const realParseHTML = linkedom.parseHTML;
mock.module("linkedom", () => ({
  ...linkedom,
  parseHTML: (...args: Parameters<typeof realParseHTML>) => {
    parseHtmlCalls++;
    return realParseHTML(...args);
  },
}));

const { animationFeedback } =
  await import("../src/server/timeline/animationFeedback");

const bundledGsap = await readFile(
  Bun.resolveSync("gsap/dist/gsap.min.js", import.meta.dir),
  "utf8",
);

function editAndFeedback(
  html: string,
  commands: CommandInput[],
  {
    scope = "document",
    externals = {},
  }: {
    scope?: CompositionScope;
    externals?: Record<string, string | null>;
  } = {},
) {
  const before = parseComposition(html, emptyTimelineSettings(), { scope });
  const origins = new Map<string, ClipOrigin>();
  const shifts = new Map<string, number>();
  const edited = canonicalTimeline(
    applyAll(
      before.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        onApply: (prev, next) => {
          const byId = new Map(prev.clips.map((clip) => [clip.id, clip]));
          for (const clip of next.clips) {
            const old = byId.get(clip.id);
            if (!old || old === clip) continue;
            const delta = canonicalSeconds(
              toSeconds(clip.start, next.fps) - toSeconds(old.start, prev.fps),
            );
            if (delta)
              shifts.set(
                clip.id,
                canonicalSeconds((shifts.get(clip.id) ?? 0) + delta),
              );
          }
        },
      },
    ),
  );
  const patched = patchComposition(before, edited, origins);
  const after = parseComposition(patched, settingsOf(edited), {
    scope,
    fonts: before.fonts,
  });
  return animationFeedback(
    before,
    after,
    shifts,
    origins,
    new Map<string, ParsedComposition>(),
    async (src) => externals[src] ?? null,
  );
}

const pageWithDefaultGsap = (clips: string) =>
  timelinePage(
    {
      name: "Fast Path",
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      duration: 60,
    },
    clips,
  );

test("default bundled gsap.min.js stays on the fast path with zero parseHTML calls across split, move, and ripple delete", async () => {
  const clips = Array.from(
    { length: 20 },
    (_, i) =>
      `  <video id="shot-${i}" class="clip" src="talk.mp4" muted data-start="${i * 2}" data-duration="2" data-media-start="${i * 2}" data-track-index="0"></video>`,
  ).join("\n");
  const html = pageWithDefaultGsap(clips);
  const externals = { "assets/vendor/gsap.min.js": bundledGsap };

  parseHtmlCalls = 0;
  const splitWarnings = await editAndFeedback(
    html,
    [{ type: "split", clipIds: ["shot-5"], at: 330 }],
    { externals },
  );
  expect(splitWarnings).toEqual([]);
  expect(parseHtmlCalls).toBe(0);

  const rippleWarnings = await editAndFeedback(
    html,
    [
      {
        type: "remove",
        clipIds: ["shot-0", "shot-1", "shot-2"],
        ripple: true,
      },
    ],
    { externals },
  );
  expect(rippleWarnings).toEqual([]);
  expect(parseHtmlCalls).toBe(0);

  // Even a clip whose class token (".x") appears in minified gsap.min.js proves zero animations without parseHTML.
  const tokenCollisionHtml = pageWithDefaultGsap(
    '  <div id="clip-x" class="clip x" data-start="0" data-duration="2" data-track-index="0">X</div>',
  );
  const firstCollision = await editAndFeedback(
    tokenCollisionHtml,
    [{ type: "move", clipIds: ["clip-x"], by: 30, mode: "place" }],
    { externals },
  );
  const secondCollision = await editAndFeedback(
    tokenCollisionHtml,
    [{ type: "move", clipIds: ["clip-x"], by: 60, mode: "place" }],
    { externals },
  );
  expect(firstCollision).toEqual([]);
  expect(secondCollision).toEqual([]);
  expect(parseHtmlCalls).toBe(0);
});

test("modified or authored external scripts (including edited gsap.min.js) still emit exact warnings", async () => {
  const html = pageWithDefaultGsap(
    `  <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
  <div id="clip-2" class="clip" data-start="6" data-duration="4" data-track-index="1">Other</div>`,
  );

  // 1. User appends a real tween to assets/vendor/gsap.min.js: filename is never blindly skipped.
  parseHtmlCalls = 0;
  const editedVendor = await editAndFeedback(
    html,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    {
      externals: {
        "assets/vendor/gsap.min.js": `${bundledGsap}\ngsap.to("#clip-1", { opacity: 0, duration: 1 });`,
      },
    },
  );
  expect(editedVendor.map((w) => w.clipId)).toEqual(["clip-1"]);
  expect(parseHtmlCalls).toBeGreaterThan(0);

  // 2. Authored external script using gsap.timeline().from(...)
  const withAnimScript = html.replace(
    "</head>",
    '<script src="anim.js"></script></head>',
  );
  const timelineFrom = await editAndFeedback(
    withAnimScript,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    {
      externals: {
        "assets/vendor/gsap.min.js": bundledGsap,
        "anim.js":
          'const tl = gsap.timeline({ paused: true }); tl.from("#clip-1", { x: 100, duration: 1 }, 2); window.__timelines.main = tl;',
      },
    },
  );
  expect(timelineFrom.map((w) => w.clipId)).toEqual(["clip-1"]);

  // 3. External wrapper script with only tl.to("#clip-1", ...) (no gsap. call in the file)
  const wrapperOnly = await editAndFeedback(
    withAnimScript,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    {
      externals: {
        "assets/vendor/gsap.min.js": bundledGsap,
        "anim.js": 'tl.to("#clip-1", { opacity: 1, duration: 1 }, 2);',
      },
    },
  );
  expect(wrapperOnly.map((w) => w.clipId)).toEqual(["clip-1"]);

  // Moving the unrelated clip stays silent even when anim.js targets #clip-1.
  const unrelatedMove = await editAndFeedback(
    withAnimScript,
    [{ type: "move", clipIds: ["clip-2"], by: 30, mode: "place" }],
    {
      externals: {
        "assets/vendor/gsap.min.js": bundledGsap,
        "anim.js": 'tl.to("#clip-1", { opacity: 1, duration: 1 }, 2);',
      },
    },
  );
  expect(unrelatedMove).toEqual([]);
});

test("composition scoping, inert templates, and sub-compositions match exact baseline behavior", async () => {
  // Sibling composition <script> and empty data-composition-id host do not affect main and avoid parseHTML.
  const siblingScopedHtml = `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
      <div data-composition-id="other"><script>gsap.to("#clip-1", { opacity: 0 });</script></div>
      <div data-composition-id=""><script>gsap.to("#clip-1", { opacity: 0 });</script></div>
    </main>
    <template><script>gsap.to("#clip-1", { opacity: 0 });</script></template>
  </body></html>`;

  parseHtmlCalls = 0;
  const ignoredWarnings = await editAndFeedback(
    siblingScopedHtml,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    { externals: { "assets/vendor/gsap.min.js": bundledGsap } },
  );
  expect(ignoredWarnings).toEqual([]);
  expect(parseHtmlCalls).toBe(0);

  // Sub-composition with only default gsap.min.js stays on the fast path.
  const subQuiet = `<template><main id="scene" data-composition-id="scene" data-fps="30" data-duration="20">
    <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
  </main><script src="assets/vendor/gsap.min.js"></script></template>`;
  parseHtmlCalls = 0;
  const subQuietWarnings = await editAndFeedback(
    subQuiet,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    {
      scope: "sub-composition",
      externals: { "assets/vendor/gsap.min.js": bundledGsap },
    },
  );
  expect(subQuietWarnings).toEqual([]);
  expect(parseHtmlCalls).toBe(0);

  // Sub-composition with inline tween warns.
  const subAnimated = `<template><main id="scene" data-composition-id="scene" data-fps="30" data-duration="20">
    <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
  </main><script>const tl = gsap.timeline({ paused: true }); tl.to("#clip-1", { opacity: 1 }, 2);</script></template>`;
  parseHtmlCalls = 0;
  const subAnimatedWarnings = await editAndFeedback(
    subAnimated,
    [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
    { scope: "sub-composition" },
  );
  expect(subAnimatedWarnings.map((w) => w.clipId)).toEqual(["clip-1"]);
  expect(parseHtmlCalls).toBeGreaterThan(0);
});

test("anonymous clips, #hf-video-0 dynamic targets, loose identifiers, special-char IDs, and fallback tags warn accurately", async () => {
  // 1. Anonymous clip (no id) stays on fast path with default gsap.min.js and warns when external script targets its class.
  const anonHtml = `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div class="clip hero" data-start="2" data-duration="4" data-track-index="0">Anon</div>
    </main></body></html>`;
  const anonId = parseComposition(anonHtml, emptyTimelineSettings()).timeline
    .clips[0]!.id;

  parseHtmlCalls = 0;
  expect(
    await editAndFeedback(
      anonHtml,
      [{ type: "move", clipIds: [anonId], by: 30, mode: "place" }],
      { externals: { "assets/vendor/gsap.min.js": bundledGsap } },
    ),
  ).toEqual([]);
  expect(parseHtmlCalls).toBe(0);

  const anonExternal = anonHtml.replace(
    "</head>",
    '<script src="anim.js"></script></head>',
  );
  expect(
    (
      await editAndFeedback(
        anonExternal,
        [{ type: "move", clipIds: [anonId], by: 30, mode: "place" }],
        {
          externals: {
            "assets/vendor/gsap.min.js": bundledGsap,
            "anim.js": 'tl.to(".hero", { opacity: 1, duration: 1 }, 2);',
          },
        },
      )
    ).map((w) => w.clipId),
  ).toEqual([anonId]);

  // 2. Dynamic #hf-video-0 target
  const dynamicHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <video id="vid-1" src="talk.mp4" muted data-start="2" data-duration="4" data-track-index="0"></video>
    </main>
    <script>const tl = gsap.timeline({ paused: true }); tl.to("#hf-video-0", { opacity: 1 }, 2);</script>
  </body></html>`;
  expect(
    (
      await editAndFeedback(dynamicHtml, [
        { type: "move", clipIds: ["vid-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["vid-1"]);

  // 3. Loose identifier match split across inline timeline declaration and external script
  const looseHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
      <div id="clip-2" class="clip" data-start="6" data-duration="4" data-track-index="1">Other</div>
    </main>
    <script>const tl = gsap.timeline({ paused: true });</script>
    <script src="follow.js"></script>
  </body></html>`;
  const looseFollow =
    'const target = document.getElementById("clip-1"); tl.to(target, { x: 50 }, 2);';
  expect(
    (
      await editAndFeedback(
        looseHtml,
        [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
        { externals: { "follow.js": looseFollow } },
      )
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);
  expect(
    await editAndFeedback(
      looseHtml,
      [{ type: "move", clipIds: ["clip-2"], by: 30, mode: "place" }],
      { externals: { "follow.js": looseFollow } },
    ),
  ).toEqual([]);

  // 4. Special-character and non-ASCII IDs/classes match via both quoted and fallback token paths
  const specialHtml = `<!doctype html><html><head><script src="anim.js"></script></head><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip.dot" class="clip" data-start="2" data-duration="4" data-track-index="0">Dot</div>
      <div id="café" class="clip" data-start="2" data-duration="4" data-track-index="1">Cafe</div>
    </main></body></html>`;
  expect(
    (
      await editAndFeedback(
        specialHtml,
        [{ type: "move", clipIds: ["clip.dot"], by: 30, mode: "place" }],
        {
          externals: {
            "anim.js": `tl.to("[id='clip.dot']", { opacity: 1 }, 2);`,
          },
        },
      )
    ).map((w) => w.clipId),
  ).toEqual(["clip.dot"]);
  expect(
    (
      await editAndFeedback(
        specialHtml,
        [{ type: "move", clipIds: ["café"], by: 30, mode: "place" }],
        {
          externals: {
            "anim.js": 'tl.to("#café", { opacity: 1 }, 2);',
          },
        },
      )
    ).map((w) => w.clipId),
  ).toEqual(["café"]);

  // 5. Fallback tag (<noscript><script>) falls back to parseHTML and warns cleanly
  const noscriptHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
    </main>
    <noscript><script>gsap.to("#clip-1", { opacity: 1 }, 2);</script></noscript>
  </body></html>`;
  parseHtmlCalls = 0;
  expect(
    (
      await editAndFeedback(noscriptHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);
  expect(parseHtmlCalls).toBeGreaterThan(0);

  // 6. Foreign <template> inside <svg> in sub-composition falls back cleanly
  const foreignTplHtml = `<svg><template data-cutroom-anchor><script>const tl = gsap.timeline({ paused: true }); tl.to("#hf-video-0", { opacity: 1 }, 2);</script></template></svg>
    <main id="sub" data-composition-id="s1" data-fps="30" data-duration="20">
      <video id="vid-1" src="talk.mp4" data-start="2" data-duration="4" data-track-index="0"></video>
    </main>`;
  expect(
    (
      await editAndFeedback(
        foreignTplHtml,
        [{ type: "move", clipIds: ["vid-1"], by: 30, mode: "place" }],
        { scope: "sub-composition" },
      )
    ).map((w) => w.clipId),
  ).toEqual(["vid-1"]);

  // 7. <plaintext> and <select> fall back to parseHTML
  const plaintextHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
    </main><plaintext>notes</plaintext><script>gsap.to("#clip-1", { opacity: 1 }, 2);</script></body></html>`;
  expect(
    (
      await editAndFeedback(plaintextHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);

  const selectHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
    </main>
    <div data-composition-id="other"><select><div data-composition-id="main"><script>gsap.to("#clip-1", { opacity: 1 }, 2);</script></div></select></div>
  </body></html>`;
  expect(
    (
      await editAndFeedback(selectHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);

  // 8. Trailing <script> after </body> when <body> carries another data-composition-id
  const trailingScriptHtml = `<!doctype html><html><body data-composition-id="other">
    <div id="main" data-root="true" data-composition-id="s1" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
    </div></body><script>gsap.to("#clip-1", { opacity: 1 }, 2);</script></html>`;
  expect(
    (
      await editAndFeedback(trailingScriptHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);

  // 9. Double-escaped HTML5 script state (<!-- <script>...</script>) falls back
  const doubleEscapedHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
    </main>
    <script>
<!-- <script>
const tl = gsap.timeline({ paused: true });
tl.to("#clip-1", { opacity: 1 }, 2);
</script>
</script></body></html>`;
  expect(
    (
      await editAndFeedback(doubleEscapedHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);

  // 10. Auto-closed (<p>/<a>/<form>) and foreign (<svg>) candidate clips fall back for external scripts
  const externalInner = `tl.to(".inner", { opacity: 1 }, 2);`;
  for (const snippet of [
    `<p id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0"><span><div class="inner">Hi</div></span></p>`,
    `<a id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0"><a class="inner">Hi</a></a>`,
    `<form id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0"><form class="inner">Hi</form></form>`,
    `<svg id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0"><div class="inner">Hi</div></svg>`,
  ]) {
    const html = `<!doctype html><html><head><script src="anim.js"></script></head><body>
      <main id="main" data-composition-id="main" data-fps="30" data-duration="20">${snippet}</main></body></html>`;
    expect(
      (
        await editAndFeedback(
          html,
          [{ type: "move", clipIds: ["clip-1"], by: 30, mode: "place" }],
          { externals: { "anim.js": externalInner } },
        )
      ).map((w) => w.clipId),
      snippet,
    ).toEqual(["clip-1"]);
  }

  // 11. Uppercase DATA-COMPOSITION-ID scoping falls back cleanly
  const upperCompHtml = `<!doctype html><html><body>
    <main id="main" data-composition-id="main" data-fps="30" data-duration="20">
      <div id="clip-1" class="clip" data-start="2" data-duration="4" data-track-index="0">Hero</div>
      <div DATA-COMPOSITION-ID="other"><script>gsap.to("#clip-1", { opacity: 1 }, 2);</script></div>
    </main></body></html>`;
  expect(
    (
      await editAndFeedback(upperCompHtml, [
        { type: "move", clipIds: ["clip-1"], by: 30, mode: "place" },
      ])
    ).map((w) => w.clipId),
  ).toEqual(["clip-1"]);
});
