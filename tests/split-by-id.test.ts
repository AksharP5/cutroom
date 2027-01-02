import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { MotionSnapshotSchema } from "../src/shared/motion";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createMotionRoutes } from "../src/server/projects/motion";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";
import { createTranscriptService } from "../src/server/transcript/service";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const clip = (inner = "Card", attributes = "") =>
  `<div id="card" class="clip" data-label="Card" data-start="0" data-duration="8" data-track-index="0"${attributes}>${inner}</div>`;
const page = ({ body = clip(), style = "", script = "", head = "" }) =>
  `<!doctype html>
<html>
  <head>${head}
    <style>
      body { margin: 0; }
${style}
    </style>
  </head>
  <body>
    <main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="8">
      ${body}
      <div id="other" class="clip" data-start="0" data-duration="8" data-track-index="1">Other</div>
    </main>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
${script}
      window.__timelines.main = tl;
    </script>
  </body>
</html>`;

async function fixture(
  html: string,
  files: Record<string, string> = {},
  composition = "index.html",
) {
  const base = await projectFixture();
  const routes = createTimelineRoutes(base.store, base.review);
  base.app.route("/api/cutroom", routes);
  base.app.route("/api/cutroom", createMotionRoutes(base.store, base.review));
  const project = await base.store.create({ name: "Split by id" });
  const file = join(project.path, composition);
  for (const [path, content] of Object.entries({
    ...files,
    [composition]: html,
  })) {
    await mkdir(join(project.path, path, ".."), { recursive: true });
    await writeFile(join(project.path, path), content);
  }
  const api = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await base.request(`${api}/timeline?composition=${composition}`)
      ).json(),
    );
  return {
    ...base,
    api,
    routes,
    project,
    read,
    source: () => readFile(file, "utf8"),
    edit: async (...commands: CommandInput[]) =>
      base.request(`${api}/commands`, "POST", {
        composition,
        expectedRevision: (await read()).revision,
        commands,
      }),
  };
}

const razor: CommandInput = {
  type: "split",
  clipIds: ["card"],
  at: 90,
  ids: { card: ["second"] },
};
/** Copies clips and gives the edit that pastes them. */
const copy = async (
  f: Awaited<ReturnType<typeof fixture>>,
  clipIds: string[],
) => {
  const response = await f.request(`${f.api}/timeline/copy`, "POST", {
    expectedRevision: (await f.read()).revision,
    clipIds,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { id } = await response.json();
  return (at: number, copied: string): CommandInput => ({
    type: "paste",
    clipboardId: id,
    at,
    mode: "overwrite",
    ids: { card: [copied] },
  });
};
/** The lines of `after` that `before` did not have, once every line of `before` is found in order. */
function addedLines(before: string, after: string) {
  const added: string[] = [];
  const old = before.split("\n");
  for (const line of after.split("\n"))
    if (line === old[0]) old.shift();
    else added.push(line.trim());
  expect(old).toEqual([]);
  return added;
}
const scriptOf = (html: string) =>
  html.slice(html.lastIndexOf("<script>"), html.lastIndexOf("</script>"));

test("a razor gives the second piece the clip's styles and animation, and undo restores the file", async () => {
  const html = page({
    body: clip('<b id="word">Hi</b><label for="word"></label>'),
    style: `      #card, .plain { color: red; }
      #card #word { color: blue; }`,
    script: `      gsap.set("#card", { y: 5 });
      tl.to("#card", { x: 100, duration: 4 }, 1); // slide in
      tl.from("#card #word, .plain", { opacity: 0, duration: 1 }, 2);`,
  });
  const f = await fixture(html);
  try {
    expect((await f.edit(razor)).status).toBe(200);
    const after = await f.source();
    expect(after).toMatch(/#card, \.plain,\s+#second \{ color: red; \}/);
    const word = /<b id="(word-[\w-]+)">Hi<\/b><label for="([\w-]+)">/.exec(
      after,
    )!;
    expect(word[2]).toBe(word[1]);
    expect(after).toMatch(
      new RegExp(`#card #word,\\s+#second #${word[1]} \\{ color: blue; \\}`),
    );
    expect(addedLines(scriptOf(html), scriptOf(after))).toEqual([
      'gsap.set("#second", { y: 5 });',
      'tl.to("#second", { x: 100, duration: 4 }, 1);',
      `tl.from("#second #${word[1]}", { opacity: 0, duration: 1 }, 2);`,
    ]);
    expect((await f.request(`${f.api}/history/undo`, "POST", {})).status).toBe(
      200,
    );
    expect(await f.source()).toBe(html);
  } finally {
    await f.close();
  }
});

test("a cut that moves the second piece moves its animation, from partway in when it had started", async () => {
  const video = `<video id="card" class="clip" src="talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`;
  const html = page({
    body: video,
    script: `      tl.to("#card", { x: 100, duration: 4 }, 3);
      tl.to("#card", { y: 50, duration: 1 }, 6);`,
  });
  const f = await fixture(html);
  try {
    const cut = async (from: number, to: number, id: string, piece: string) => {
      const before = scriptOf(await f.source());
      const response = await f.edit({
        type: "removeRange",
        from,
        to,
        ripple: true,
        ids: { [id]: [piece] },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return addedLines(before, scriptOf(await f.source()));
    };
    expect(await cut(30, 60, "card", "second")).toEqual([
      'tl.to("#second", { x: 100, duration: 4 }, 2);',
      'tl.to("#second", { y: 50, duration: 1 }, 5);',
    ]);
    expect((await cut(60, 150, "second", "third")).join("")).toBe(
      'tl.add(gsap.timeline({ paused: true }).to("#third", { x: 100, duration: 4 }, 2).to("#third", { y: 50, duration: 1 }, 5).addLabel("end").tweenFromTo(3, "end"),0,);',
    );
    expect((await cut(65, 70, "third", "fourth")).join("")).toContain(
      '.tweenFromTo(3.166667, "end")',
    );
  } finally {
    await f.close();
  }
});

test("a second piece's animation counted from a label gets the time the label has", async () => {
  const html = page({
    body: clip(""),
    script: `      tl.addLabel("in", 0.5);
      tl.to("#card", { x: 100, duration: 4 }, "in+=0.5");
      tl.addLabel("in", 2);`,
  });
  const f = await fixture(html);
  try {
    const response = await f.edit(razor);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(addedLines(scriptOf(html), scriptOf(await f.source()))).toEqual([
      'tl.to("#second", { x: 100, duration: 4 }, 1);',
    ]);
  } finally {
    await f.close();
  }
});

test("a second piece carries on its CSS animation", async () => {
  const f = await fixture(
    page({
      body: clip('<i class="dot"></i>'),
      style: `      @keyframes slide { to { left: 9px; } }
      #card { animation: slide 5s 0.5s both; }
      .dot { animation: slide 2s infinite; }`,
    }),
  );
  try {
    expect((await f.edit(razor)).status).toBe(200);
    const delays = [
      ...(await f.source()).matchAll(/animation-delay: (-[\d.]+)s/g),
    ].map(([, delay]) => Number(delay));
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeCloseTo(-2.5, 4);
    expect(delays[1]).toBeCloseTo(-3, 4);
  } finally {
    await f.close();
  }
});

test("a scene written in the page is split under a name of its own", async () => {
  const f = await fixture(
    page({
      body: `<div id="card" data-composition-id="scene" data-start="0" data-duration="8" data-track-index="0"><p id="line">Hi</p><script>
const inner = gsap.timeline({ paused: true });
inner.to("#line", { x: 9, duration: 4 }, 0);
window.__timelines["scene"] = inner;
</script></div>`,
    }),
  );
  try {
    expect((await f.edit(razor)).status).toBe(200);
    const after = await f.source();
    const scripts = [...after.matchAll(/<script>([^]*?)<\/script>/g)];
    expect(scripts).toHaveLength(3);
    expect(
      () => new Function(scripts.map(([, code]) => code).join(";")),
    ).not.toThrow();
    const second = after.split('id="second"')[1]!;
    const name = /data-composition-id="(scene-[\w-]+)"/.exec(second)![1]!;
    const line = /<p id="(line-[\w-]+)"/.exec(second)![1]!;
    expect(second).toContain(`window.__timelines["${name}"] = inner;`);
    expect(second).toContain(`inner.to("#${line}", { x: 9, duration: 4 }, 0);`);
  } finally {
    await f.close();
  }
});

test("a pasted copy keeps the clip's styles and animation, at its own time, after the clip moves or goes", async () => {
  const html = page({
    body: clip('<b id="word">Hi</b><label for="word"></label>'),
    style: `      #card, .plain { color: red; }
      #card #word { color: blue; }`,
    script: `      gsap.set("#card", { y: 5 });
      tl.to("#card", { x: 100, duration: 4 }, 1);`,
  });
  const f = await fixture(html);
  try {
    const paste = await copy(f, ["card"]);
    const edit = async (command: CommandInput) => {
      const response = await f.edit(command);
      expect(response.status, await response.clone().text()).toBe(200);
      return f.source();
    };
    const pasted = async (at: number, id: string) => {
      const before = scriptOf(await f.source());
      const after = await edit(paste(at, id));
      return { after, script: addedLines(before, scriptOf(after)) };
    };
    const first = await pasted(300, "second");
    expect(first.script).toEqual([
      'gsap.set("#second", { y: 5 });',
      'tl.to("#second", { x: 100, duration: 4 }, 11);',
    ]);
    expect(first.after).toMatch(/#card, \.plain,\s+#second \{ color: red; \}/);
    const word =
      /id="second"[^]*?<b id="(word-[\w-]+)">Hi<\/b><label for="\1">/.exec(
        first.after,
      )![1]!;
    expect(first.after).toMatch(
      new RegExp(`#card #word,\\s+#second #${word} \\{ color: blue; \\}`),
    );
    expect((await f.request(`${f.api}/history/undo`, "POST", {})).status).toBe(
      200,
    );
    expect(await f.source()).toBe(html);

    await edit({ type: "move", clipIds: ["card"], by: 30, mode: "overwrite" });
    expect((await pasted(300, "third")).script).toEqual([
      'gsap.set("#third", { y: 5 });',
      'tl.to("#third", { x: 100, duration: 4 }, 11);',
    ]);
    await edit({ type: "remove", clipIds: ["card"], ripple: false });
    const last = await pasted(600, "fourth");
    expect(last.script).toEqual([
      'gsap.set("#fourth", { y: 5 });',
      'tl.to("#fourth", { x: 100, duration: 4 }, 21);',
    ]);
    expect(last.after).toMatch(/#third,\s+#fourth \{ color: red; \}/);
  } finally {
    await f.close();
  }
});

test("a copy pastes into another timeline that has its styles, and is refused where they are missing", async () => {
  const styled = page({ style: "      #card { color: red; }" });
  const f = await fixture(styled, {
    "same.html": styled.replace(clip(), ""),
    "plain.html": page({ body: "", style: "      #card { color: blue; }" }),
  });
  try {
    const paste = await copy(f, ["card"]);
    const into = async (composition: string, id: string) => {
      const { revision } = TimelineViewSchema.parse(
        await (
          await f.request(`${f.api}/timeline?composition=${composition}`)
        ).json(),
      );
      return f.request(`${f.api}/commands`, "POST", {
        composition,
        expectedRevision: revision,
        commands: [paste(0, id)],
      });
    };
    expect((await into("same.html", "second")).status).toBe(200);
    expect(await readFile(join(f.project.path, "same.html"), "utf8")).toMatch(
      /#card,\s+#second \{ color: red; \}/,
    );
    const refused = await into("plain.html", "third");
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toContain(
      "This timeline doesn't have the code that styles or animates",
    );
  } finally {
    await f.close();
  }
});

test("a clip that can't be split can still be copied when only a cut partway through would show", async () => {
  const f = await fixture(
    page({
      body: clip(
        '<video id="inner" src="talk.mp4" muted data-start="2" data-duration="3" data-track-index="0"></video>',
      ),
      style: "      #card { color: red; }",
      script: `      tl.to("#card", { x: 100, duration: 4 }, 1);
      tl.to("#card", { x: 50, duration: 2 }, 2);`,
    }),
  );
  try {
    expect((await f.edit(razor)).status).toBe(422);
    const paste = await copy(f, ["card"]);
    expect((await f.edit(paste(300, "second"))).status).toBe(200);
    expect((await f.source()).split('id="second"')[1]).toMatch(
      /<video id="inner-[\w-]+"[^>]* data-start="12"/,
    );
  } finally {
    await f.close();
  }
});

const refusals: [
  string,
  Parameters<typeof page>[0],
  string,
  Record<string, string>?,
][] = [
  [
    "a script that finds it by id",
    { script: 'const card = document.getElementById("card");' },
    "A script finds it by its ID.",
  ],
  [
    "a loop",
    { script: 'for (const x of [1]) tl.to("#card", { x }, 1);' },
    "A script on this page uses code Cutroom can't follow, such as a loop or a function.",
  ],
  [
    "a value that can change",
    {
      script:
        'const far = { x: 100 }; tl.to("#card", { x: far.x, duration: 2 }, 1);',
    },
    "Its animation uses more than plain numbers and text.",
  ],
  [
    "a class that moves it too",
    {
      script:
        'tl.to("#card", { x: 100, duration: 4 }, 1); tl.to(".clip", { x: 20, duration: 4 }, 1);',
    },
    "A script also finds it by something other than its ID.",
  ],
  [
    "two animations of one property at once",
    {
      script:
        'tl.to("#card", { x: 100, duration: 4 }, 1); tl.to("#card", { x: 20, duration: 4 }, 2);',
    },
    "Two animations move the same part of it at once.",
  ],
  [
    "a rule for the clip after it",
    { style: "#card + .clip { color: red; }" },
    "A style rule or animation picks it, or a clip beside it, by its place or attributes.",
  ],
  [
    "a drawing filled by id",
    {
      body: clip('<svg><linearGradient id="dye"/><rect id="box"/></svg>'),
      style: "#box { fill: url(#dye); }",
    },
    "A style draws it with an element inside it, by url(#…).",
  ],
  [
    "a linked stylesheet that names it",
    { head: '<link rel="stylesheet" href="look.css">' },
    "look.css names its ID.",
    { "look.css": "#card { color: red; }" },
  ],
  [
    "a linked script that puts its id together",
    {
      head: '<script src="draw.js"></script>',
      style: "#card { color: red; }",
    },
    "Cutroom can't follow draw.js, which might change it.",
    { "draw.js": 'document.getElementById("ca" + "rd").remove();' },
  ],
  [
    "sound inside it",
    {
      body: clip(
        '<audio src="talk.mp4" data-start="0" data-duration="8"></audio>',
      ),
      style: "#card { border-radius: 8px; }",
    },
    "It holds video, sound or an element with a start time of its own.",
  ],
  [
    "an element inside it that appears later",
    { body: clip('<p id="late" data-start="4" data-duration="2"></p>') },
    "It holds video, sound or an element with a start time of its own.",
  ],
  [
    "a CSS animation and a script that move it together",
    {
      style: `@keyframes rise { from { transform: translateY(40px); } }
      #card { animation: rise 0.8s ease-out; }`,
      script: 'tl.to("#card", { scale: 1.5, duration: 8 }, 0);',
    },
    "A CSS animation and the script both move the same part of it.",
  ],
];
for (const [name, parts, reason, files] of refusals)
  test(`${name} stops a split of that clip only, and says so`, async () => {
    const html = page(parts);
    const f = await fixture(html, files);
    try {
      const refused = await f.edit(razor);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        error: `Command 1 (split): Card can't be split. ${reason}`,
      });
      expect(await f.source()).toBe(html);
      expect(
        (await f.edit({ type: "split", clipIds: ["other"], at: 90 })).status,
      ).toBe(200);
    } finally {
      await f.close();
    }
  });

for (const [name, host, link] of [
  ["the page that plays it", '<link rel="stylesheet" href="styles.css">', ""],
  ["the project folder", "", '<link rel="stylesheet" href="styles.css">'],
] as const)
  test(`a clip in a scene file is not split when a stylesheet linked from ${name} names it`, async () => {
    const scene = `<template><div data-composition-id="scene" data-width="320" data-height="180" data-fps="30" data-duration="8">${link}
<div id="headline" class="clip" data-start="0" data-duration="8" data-track-index="0"></div>
<script>window.__timelines = window.__timelines || {};
const st = gsap.timeline({ paused: true });
st.from("#headline", { y: 40, duration: 1 }, 0);
window.__timelines["scene"] = st;</script></div></template>`;
    const f = await fixture(
      scene,
      {
        "index.html": page({
          head: host,
          body: '<div id="host" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="8" data-track-index="0"></div>',
        }),
        "styles.css": "#headline { background: cyan; }",
      },
      "compositions/scene.html",
    );
    try {
      const refused = await f.edit({
        type: "split",
        clipIds: ["headline"],
        at: 90,
      });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        error:
          "Command 1 (split): headline can't be split. styles.css names its ID.",
      });
      expect(await f.source()).toBe(scene);
    } finally {
      await f.close();
    }
  });

test("a clip under a zoom is not split when a style rule could set its CSS animation", async () => {
  const f = await fixture(
    page({
      body: `<video id="card" class="clip v" data-label="Card" src="talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`,
      style: `      #card { width: 320px; }
      @media (prefers-reduced-motion: reduce) { .v { animation: none; } }`,
    }),
  );
  try {
    const zoom: CommandInput = {
      type: "insert",
      mode: "overwrite",
      track: 2,
      at: 60,
      clip: {
        kind: "adjustment",
        duration: 120,
        region: {
          effect: "zoom",
          box: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 },
          in: 30,
          out: 30,
        },
      },
    };
    expect((await f.edit(zoom)).status).toBe(200);
    const zoomed = await f.source();
    const refused = await f.edit(razor);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining(
        "Cutroom and a CSS rule both set its animation",
      ),
    });
    expect(await f.source()).toBe(zoomed);
  } finally {
    await f.close();
  }
});

test("a split and a speed change in one edit are refused when the page animates the clip", async () => {
  const html = page({
    body: `<video id="card" class="clip" src="talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`,
    script: 'tl.to("#card", { x: 100, duration: 6 }, 0);',
  });
  const f = await fixture(html);
  try {
    const response = await f.edit(razor, {
      type: "setTiming",
      clipId: "second",
      playbackRate: 2,
    });
    expect(response.status).toBe(422);
    expect(await f.source()).toBe(html);
  } finally {
    await f.close();
  }
});

test("Script won't restore a word into a gap between pieces of an animated clip", async () => {
  const f = await fixture(
    page({
      body: `<video id="talk" class="clip" src="mute.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`,
      script: 'tl.to("#talk", { x: 120, duration: 6, ease: "none" }, 0);',
    }),
    { "mute.mp4": "media" },
  );
  const service = createTranscriptService(f.store, f.editInWindow);
  try {
    const transcript = await service.importTranscript(f.project, {
      sourceFile: "index.html",
      mediaPath: "mute.mp4",
      language: "en",
      words: [{ id: "one", text: "One", start: 2, end: 2.9 }],
    });
    const lift = await f.edit({
      type: "removeRange",
      from: 60,
      to: 87,
      ripple: false,
    });
    expect(lift.status).toBe(200);
    const cut = await f.source();
    await expect(
      service.cutWords(f.project, transcript.id, {
        wordIds: ["one"],
        action: "restore",
      }),
    ).rejects.toThrow("fall out of step");
    expect(await f.source()).toBe(cut);
  } finally {
    await service.dispose();
    await f.close();
  }
});

test.each([
  { frames: 20, at: 190 },
  { frames: 22, at: 192 },
  { frames: 23, at: 190 },
  { frames: 25, at: 192 },
])(
  "Script cuts a $frames frame word before an animated clip that lost a stretch at frame $at",
  async ({ frames, at }) => {
    const f = await fixture(
      page({
        body: `<video id="talk" class="clip" src="talk.mp4" muted data-start="0" data-duration="5" data-track-index="0"></video>
      <video id="shot" class="clip" src="shot.mp4" muted data-start="5" data-duration="8" data-track-index="0"></video>`,
        script: 'tl.to("#shot", { x: 100, duration: 6 }, 5);',
      }).replace('data-duration="8">', 'data-duration="13">'),
      { "talk.mp4": "media", "shot.mp4": "media" },
    );
    const service = createTranscriptService(f.store, f.editInWindow);
    const shots = async () =>
      (await f.read()).timeline.clips
        .filter(({ src }) => src === "shot.mp4")
        .map(({ start }) => start);
    const animations = async () =>
      [...(await f.source()).matchAll(/tl\.to\("#shot.*, ([\d.]+)\);/g)].map(
        ([, start]) => Number(start),
      );
    try {
      const response = await f.edit({
        type: "removeRange",
        from: at,
        to: at * 2 - 179,
        ripple: true,
      });
      expect(response.status).toBe(200);
      const [first, second] = await shots();
      const animated = await animations();
      expect(animated).toHaveLength(2);
      const transcript = await service.importTranscript(f.project, {
        sourceFile: "index.html",
        mediaPath: "talk.mp4",
        language: "en",
        words: [
          { id: "one", text: "One", start: 1, end: 1.5 },
          { id: "two", text: "Two", start: 2, end: 2 + frames / 30 },
          { id: "three", text: "Three", start: 4, end: 4.5 },
        ],
      });
      await service.cutWords(f.project, transcript.id, {
        wordIds: ["two"],
        action: "cut",
      });
      expect(await shots()).toEqual([first! - frames, second! - frames]);
      const after = await animations();
      expect(after).toHaveLength(2);
      for (const [index, start] of after.entries())
        expect(start).toBeCloseTo(animated[index]! - frames / 30, 5);
    } finally {
      await service.dispose();
      await f.close();
    }
  },
);

test("Tighten keeps the pauses under a clip the page animates, shortens the rest and says how many it kept", async () => {
  const html = (card: string) =>
    page({
      body: `<video id="talk" class="clip" src="mute.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video><div id="card" class="clip" data-label="Card" data-start="3.4" data-duration="4.4" data-track-index="2">${card}</div>`,
      script: 'tl.to("#card", { x: 200, duration: 4, ease: "none" }, 3.4);',
    });
  const f = await fixture(html('<video src="mute.mp4" muted></video>'), {
    "mute.mp4": "media",
  });
  const service = createTranscriptService(f.store, f.editInWindow);
  try {
    const transcript = await service.importTranscript(f.project, {
      sourceFile: "index.html",
      mediaPath: "mute.mp4",
      language: "en",
      words: [
        { id: "one", text: "One", start: 0, end: 1 },
        { id: "two", text: "Two", start: 3, end: 5 },
        { id: "three", text: "Three", start: 6, end: 8 },
      ],
    });
    const clips = async () =>
      (await f.read()).timeline.clips.map(({ id, start, duration }) => ({
        id,
        start,
        duration,
      }));
    const tighten = () =>
      service.cutWords(f.project, transcript.id, {
        action: "tighten",
        leave: 0.1,
        wordIds: undefined,
      });
    const first = await tighten();
    expect(first.label).toStartWith("Tighten 1 pause to 0.1 s");
    expect(first.value).toMatchObject({
      left: 1,
      removed: [{ start: 1.066667, end: 2.966667 }],
    });
    expect(first.value.notices).toEqual([
      "Left 1 pause as it was, because Card can't be cut there.",
    ]);
    expect(await f.source()).toContain(
      'tl.to("#card", { x: 200, duration: 4, ease: "none" }, 1.5);',
    );
    expect(await clips()).toContainEqual({
      id: "card",
      start: 45,
      duration: 132,
    });

    const tightened = await f.source();
    const again = await tighten();
    expect(again.value).toMatchObject({ left: 1, removed: [] });
    expect(await f.source()).toBe(tightened);

    await writeFile(join(f.project.path, "index.html"), html("Title"));
    expect((await tighten()).value).toMatchObject({ left: 0 });
    const cards = (await f.read()).timeline.clips.filter(
      ({ track }) => track === 2,
    );
    expect(cards.map(({ id }) => id)).toEqual(["card"]);
  } finally {
    await service.dispose();
    await f.close();
  }
});

test("Script leaves a clip the page animates alone, and still cuts one that is only styled", async () => {
  const html = (look: { style?: string; script?: string }) =>
    page({
      body: `<video id="card" class="clip" src="talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`,
      ...look,
    });
  const animated = html({
    script: 'tl.to("#card", { x: 100, duration: 6 }, 0);',
  });
  const f = await fixture(animated, { "talk.mp4": "media" });
  const service = createTranscriptService(f.store, f.editInWindow);
  try {
    const transcript = await service.importTranscript(f.project, {
      sourceFile: "index.html",
      mediaPath: "talk.mp4",
      language: "en",
      words: [
        { id: "one", text: "One", start: 1, end: 2 },
        { id: "two", text: "Two", start: 3, end: 4 },
        { id: "three", text: "Three", start: 5, end: 6 },
      ],
    });
    const change = (action: "cut" | "restore") =>
      service.cutWords(f.project, transcript.id, { wordIds: ["two"], action });
    await expect(change("cut")).rejects.toThrow("The page animates it");
    expect(await f.source()).toBe(animated);
    const ripple: CommandInput = {
      type: "removeRange",
      from: 75,
      to: 135,
      ripple: true,
    };
    expect((await f.edit(ripple)).status).toBe(200);
    const cut = await f.source();
    await expect(change("restore")).rejects.toThrow("fall out of step");
    expect(await f.source()).toBe(cut);

    const cards = [0, 4].map(
      (start) =>
        `<div id="title-${start}" class="clip" data-start="${start}" data-duration="4" data-track-index="2">Title</div>`,
    );
    await writeFile(
      join(f.project.path, "index.html"),
      page({
        body: `<video id="talk" class="clip" src="talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>${cards.join("")}`,
        script: `tl.from("#title-0", { y: 40, duration: 1 }, 0);
      tl.from("#title-4", { y: 40, duration: 1 }, 4);`,
      }),
    );
    await change("cut");
    const title = async (id: string) =>
      (await f.read()).timeline.clips.find((item) => item.id === id);
    expect(await title("title-0")).toMatchObject({ start: 0, duration: 90 });
    expect(await title("title-4")).toMatchObject({ start: 90, duration: 120 });
    await change("restore");
    expect(await title("title-4")).toMatchObject({ start: 120, duration: 120 });

    await writeFile(
      join(f.project.path, "index.html"),
      html({ style: "#card { color: red; }" }),
    );
    await change("cut");
    expect((await f.read()).timeline.clips).toHaveLength(3);
    await change("restore");
    expect(await f.source()).toContain("color: red");
  } finally {
    await service.dispose();
    await f.close();
  }
});

test("Script cuts and restores words in a recording with a CSS entrance, which plays once, at its start", async () => {
  const f = await fixture(
    page({
      style: `      @keyframes enter { from { opacity: 0; } }
      .take { animation: enter 0.5s both; }`,
      body: `<video id="talk" class="clip take" src="mute.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>`,
    }),
    { "mute.mp4": "media" },
  );
  const service = createTranscriptService(f.store, f.editInWindow);
  try {
    const transcript = await service.importTranscript(f.project, {
      sourceFile: "index.html",
      mediaPath: "mute.mp4",
      language: "en",
      words: ["one", "two", "three", "four", "five", "six"].map((id, at) => ({
        id,
        text: id,
        start: at,
        end: at + 0.9,
      })),
    });
    /** Where each piece starts in the file, and how far into the animation it is there. */
    const pieces = async () =>
      [...(await f.source()).matchAll(/<video[^>]*>/g)]
        .map(([tag]) => {
          const number = (pattern: RegExp) =>
            Number(pattern.exec(tag)?.[1] ?? 0);
          return {
            start: number(/data-start="([^"]*)"/),
            from: Number(number(/data-media-start="([^"]*)"/).toFixed(3)),
            played: Number(number(/animation-delay: -([\d.]+)s/).toFixed(3)),
          };
        })
        .sort((a, b) => a.start - b.start)
        .map(({ from, played }) => ({ from, played }));
    const change = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(f.project, transcript.id, { wordIds, action });

    await change("cut", "four");
    expect(await pieces()).toEqual([
      { from: 0, played: 0 },
      { from: 3.9, played: 3.9 },
    ]);
    await change("cut", "five");
    expect(await pieces()).toEqual([
      { from: 0, played: 0 },
      { from: 4.9, played: 4.9 },
    ]);
    await change("cut", "one", "two");
    expect(await pieces()).toEqual([
      { from: 1.9, played: 0 },
      { from: 4.9, played: 4.9 },
    ]);
    await change("restore", "one");
    expect(await pieces()).toEqual([
      { from: 0, played: 0 },
      { from: 1.9, played: 1.9 },
      { from: 4.9, played: 4.9 },
    ]);
  } finally {
    await service.dispose();
    await f.close();
  }
});

test("a split says nothing about animation it copied, and a later move still does", async () => {
  const f = await fixture(
    page({ script: 'tl.to("#card", { x: 100, duration: 4 }, 1);' }),
  );
  try {
    const behind = async (command: CommandInput) => {
      const done = Promise.withResolvers<{ clips: { clipId: string }[] }>();
      const stop = f.routes.subscribeAnimationFeedback(
        f.project.id,
        done.resolve,
      );
      expect((await f.edit(command)).status).toBe(200);
      const { clips } = await done.promise;
      stop();
      return clips.map(({ clipId }) => clipId);
    };
    expect(await behind(razor)).toEqual([]);
    expect(
      await behind({ type: "remove", clipIds: ["card"], ripple: true }),
    ).toEqual(["second"]);
  } finally {
    await f.close();
  }
});

test("a script with animation carried on from a cut can still be edited in Motion", async () => {
  const scene = "compositions/scene.html";
  const html = `<template><div data-composition-id="scene" data-width="640" data-height="360" data-fps="30" data-duration="8">
<video id="card" class="clip" src="../talk.mp4" muted data-start="0" data-duration="8" data-track-index="0"></video>
<div id="other" class="clip" data-start="0" data-duration="2" data-track-index="1">Other</div>
<script>
const tl = gsap.timeline({ paused: true });
tl.to("#card", { x: 100, duration: 6 }, 0);
tl.to("#other", { x: 10, duration: 1 }, 0);
window.__timelines["scene"] = tl;
</script></div></template>`;
  const f = await fixture(html, {}, scene);
  try {
    expect(
      (
        await f.edit({
          type: "removeRange",
          from: 90,
          to: 120,
          ripple: true,
          ids: { card: ["second"] },
        })
      ).status,
    ).toBe(200);
    const nested = /tl\.add\([^]*?\n\);/.exec(await f.source())![0];
    const motion = async (clipId: string) =>
      MotionSnapshotSchema.parse(
        await (
          await f.request(
            `${f.api}/motion?composition=${scene}&clipId=${clipId}`,
          )
        ).json(),
      );
    const other = await motion("other");
    expect(other.animations[0]!.reason).toBeNull();
    expect((await motion("second")).animations[0]!.reason).toBe(
      "This animation is part of a longer expression. Use Source.",
    );
    const change = (body: Record<string, unknown>) =>
      f.request(`${f.api}/motion`, "POST", { composition: scene, ...body });
    const edited = await change({
      clipId: "other",
      expectedVersion: other.version,
      animationId: other.animations[0]!.id,
      change: { kind: "property", side: "to", name: "x", value: 25 },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    const after = await f.source();
    expect(after).toContain('tl.to("#other", { x: 25, duration: 1 }, 0);');
    expect(after).toContain(nested);
  } finally {
    await f.close();
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a clip styled and animated by its id shows the same frames after a razor and a ripple cut",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-split-"));
    const store = await createProjectStore({ dataDir: root });
    const review = createReviewService(store);
    const api = createHyperframesApi(store, review);
    const app = new Hono()
      .route("/api", api)
      .route("/api/cutroom", createTimelineRoutes(store, review));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: (request) => app.fetch(request),
    });
    const run = async (args: string[], input?: Uint8Array) => {
      const child = Bun.spawn(["ffmpeg", "-v", "error", ...args], {
        stdin: input ?? "ignore",
        stdout: "pipe",
      });
      const bytes = await new Response(child.stdout).bytes();
      expect(await child.exited).toBe(0);
      return bytes;
    };
    try {
      const project = await store.create({ name: "Split" });
      await run([
        ..."-f lavfi -i testsrc2=s=320x180:r=30:d=8 -g 15 -pix_fmt yuv420p".split(
          " ",
        ),
        join(project.path, "talk.mp4"),
      ]);
      await Bun.write(
        join(project.path, "gsap.js"),
        Bun.file("node_modules/gsap/dist/gsap.min.js"),
      );
      await writeFile(
        join(project.path, "index.html"),
        `<!doctype html><html><head><script src="gsap.js"></script><style>body{margin:0;background:#000}@keyframes fade{to{opacity:.2}}#talk{width:320px;height:180px;animation:fade 7s linear both}</style></head><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="8"><video id="talk" muted src="talk.mp4" data-start="0" data-duration="8" data-track-index="0"></video></main><script>
window.__timelines = {};
const tl = gsap.timeline({ paused: true });
tl.fromTo("#talk", { scale: 1.4 }, { scale: 0.5, duration: 5, ease: "power2.inOut" }, 0.5);
tl.to("#talk", { x: 80, duration: 2 }, 5.5);
window.__timelines.main = tl;
</script></body></html>`,
      );
      const base = `${server.url.origin}/api`;
      const frame = async (at: number) => {
        const response = await fetch(
          `${base}/projects/${project.id}/thumbnail/index.html?t=${at / 30}&format=png&output=source`,
        );
        expect(response.status).toBe(200);
        return run(
          ["-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
          await response.bytes(),
        );
      };
      const edit = async (command: CommandInput) => {
        const url = `${base}/cutroom/projects/${project.id}`;
        const { revision } = TimelineViewSchema.parse(
          await (await fetch(`${url}/timeline`)).json(),
        );
        const response = await fetch(`${url}/commands`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: revision,
            commands: [command],
          }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
      };
      const kept = [60, 89, 90, 91, 150, 151, 200];
      const before = new Map<number, Uint8Array>();
      for (const at of kept) before.set(at, await frame(at));
      const expectSame = async (shown: (at: number) => number) => {
        for (const at of kept) {
          const now = await frame(shown(at));
          const was = before.get(at)!;
          expect(now.length).toBe(was.length);
          const off = now.filter((value, i) => Math.abs(value - was[i]!) > 8);
          expect(off.length / now.length, `frame ${at}`).toBeLessThan(0.002);
        }
      };
      await edit({ type: "split", clipIds: ["talk"], at: 90 });
      await expectSame((at) => at);
      await edit({ type: "removeRange", from: 100, to: 150, ripple: true });
      await expectSame((at) => (at < 100 ? at : at - 50));
    } finally {
      await api.dispose();
      await store.close();
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test("a CSS animation set by a class carries on in the second piece, and a clip it doesn't reach is cut as before", async () => {
  const f = await fixture(
    page({
      style: `      @keyframes slide { to { left: 9px; } }
      .move { animation: slide 5s 0.5s both; }
      .dot { animation: slide 2s infinite; }
      .other .still { animation: slide 2s; }
      .staged { animation: slide 2s; }
      .late { animation-delay: 1s; }
      @media (prefers-reduced-motion: reduce) { .move, .dot { animation: none; } }`,
      body: `<div id="one" class="clip move" style="color: red" data-start="0" data-duration="8" data-track-index="0"><i class="dot"></i></div>
<div id="two" class="clip still" data-start="0" data-duration="8" data-track-index="2"></div>
<div id="three" class="clip staged late" data-label="Card" data-start="0" data-duration="8" data-track-index="3"></div>`,
    }),
  );
  try {
    const razor = (id: string) =>
      f.edit({
        type: "split",
        clipIds: [id],
        at: 90,
        ids: { [id]: [`${id}-b`] },
      });
    expect((await razor("one")).status).toBe(200);
    expect((await razor("two")).status).toBe(200);
    const cut = await f.source();
    expect(cut).toContain(
      '<div id="one-b" class="clip move" style="color: red; animation-delay: -2.500001s"',
    );
    expect(cut).toContain('<i class="dot" style="animation-delay: -3.000001s"');
    expect(/<div id="two-b"[^>]*>/.exec(cut)![0]).not.toContain("style");
    const refused = await razor("three");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining(
        "Card can't be split. Its CSS animation can't be carried on",
      ),
    });
    expect(await f.source()).toBe(cut);
  } finally {
    await f.close();
  }
});

test("a GIF and an animated SVG carry on in the second piece, and when its start is trimmed", async () => {
  const f = await fixture(
    page({
      body: `<img id="one" class="clip" src="party.gif" data-start="0" data-duration="8" data-track-index="0">
<div id="two" class="clip" data-start="0" data-duration="8" data-track-index="2"><img src="photo.jpg"><svg><rect><animate id="in" attributeName="x" to="9" begin="0s;out.end" dur="1s"/><animate id="out" attributeName="x" to="0" begin="in.end+0.5s" dur="1s"/></rect></svg></div>`,
    }),
  );
  try {
    for (const id of ["one", "two"])
      await f.edit({
        type: "split",
        clipIds: [id],
        at: 90,
        ids: { [id]: [`${id}-b`] },
      });
    const cut = await f.source();
    expect(/<img id="one-b"[^>]*>/.exec(cut)![0]).toContain(
      'data-media-start="3.000001"',
    );
    const second = cut.slice(cut.indexOf('<div id="two-b"'));
    expect(second).toContain(
      '<img src="photo.jpg"><svg data-media-start="3.000001">',
    );
    const [, first, last] =
      /<animate id="(in[^"]+)".*?<animate id="(out[^"]+)"/.exec(second)!;
    expect(second).toContain(`begin="0s;${last}.end"`);
    expect(second).toContain(`begin="${first}.end+0.5s"`);

    await f.edit({ type: "trim", clipId: "one-b", edge: "start", to: 120 });
    expect(/<img id="one-b"[^>]*>/.exec(await f.source())![0]).toContain(
      'data-media-start="4.000002"',
    );
  } finally {
    await f.close();
  }
});

const slide = "@keyframes slide { to { left: 9px; } }";
for (const [name, css, script, files] of [
  ["a stylesheet it imports", '@import "css/look.css" screen;', "", undefined],
  [
    "a nested rule",
    `${slide} .clip { &.move { animation: slide 5s; } }`,
    "",
    {},
  ],
  [
    "rules its script adds",
    "",
    `const sheet = document.createElement("style"); sheet.textContent = "${slide}" + ".move { animation: slide 5s; }"; document.head.append(sheet);`,
    {},
  ],
] satisfies [string, string, string, Record<string, string>?][])
  test(`a second piece carries on CSS animation a page gets from ${name}`, async () => {
    const f = await fixture(
      page({
        style: css,
        body: `<div id="one" class="clip move" data-start="0" data-duration="8" data-track-index="0"></div>`,
        script,
      }),
      files ?? {
        "css/look.css": '@import "more.css";',
        "css/more.css": `${slide} .move { animation: slide 5s; }`,
      },
    );
    try {
      const response = await f.edit({
        type: "split",
        clipIds: ["one"],
        at: 90,
        ids: { one: ["two"] },
      });
      expect(response.status).toBe(200);
      expect(/<div id="two"[^>]*>/.exec(await f.source())![0]).toContain(
        'style="animation-delay: -3.000001s"',
      );
    } finally {
      await f.close();
    }
  });

test("a clip is not split when its script works out the CSS animation, and others still are", async () => {
  const f = await fixture(
    page({
      body: `<div id="one" class="clip move" data-label="Card" data-start="0" data-duration="8" data-track-index="0"></div>`,
      script: `const sheet = document.createElement("style"); sheet.textContent = \`${slide} .move { animation: slide \${Math.PI}s; }\`; document.head.append(sheet);`,
    }),
  );
  try {
    const split = (id: string) =>
      f.edit({ type: "split", clipIds: [id], at: 90 });
    const refused = await split("one");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining("Card can't be split."),
    });
    expect((await split("other")).status).toBe(200);
  } finally {
    await f.close();
  }
});
