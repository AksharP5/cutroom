import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gsap } from "gsap";
import { z } from "zod";
import { createMotionRoutes } from "../src/server/projects/motion";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createMcpServer } from "../src/server/mcp/server";
import {
  codexToolPermissions,
  claudeToolPermissions,
  isCutroomEdit,
} from "../src/server/agents/tool-permissions";
import { AGENT_HEADER } from "../src/shared/review";
import { MotionSnapshotSchema } from "../src/shared/motion";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { MotionChange, MotionSnapshot } from "../src/shared/motion";
import { projectFixture } from "./project-fixture";

const script = `// Source layout is intentional.
const tl = gsap.timeline({ paused: true, defaults: { ease: "power1.out" } });
tl.fromTo('#card', { x: -20, opacity: 0 }, { x: 200 /* keep */, opacity: 1, duration: 2, ease: 'none', onComplete: () => console.log("done"), repeat: 1 }, 0);
window.__timelines ??= {};
window.__timelines['main'] = tl;`;
const html = (code = script) => `<!doctype html><html><body>
<main id="root" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<div id="card" class="clip shape" data-start="0" data-duration="4" data-track-index="0"></div>
<div id="other" class="clip shape" data-start="0" data-duration="4" data-track-index="1"></div>
</main><script>${code}</script>
<template><div data-composition-id="nested"><div id="card"></div><script>const nested = gsap.timeline(); nested.to('#card', {x:999}, 0);</script></div></template>
<script type="application/json">{"unrelated":true}</script></body></html>`;

async function fixture(code = script) {
  const f = await projectFixture();
  f.app.route("/api/cutroom", createMotionRoutes(f.store, f.review));
  f.app.route("/api/cutroom", createTimelineRoutes(f.store, f.review));
  const project = await f.store.create({
    name: "Motion",
    duration: 4,
    width: 640,
    height: 360,
  });
  const file = join(project.path, "index.html");
  await writeFile(file, html(code));
  const base = `/projects/${project.id}`;
  const read = async (composition = "index.html", clipId = "card") =>
    MotionSnapshotSchema.parse(
      await (
        await f.request(
          `${base}/motion?${new URLSearchParams({ composition, clipId })}`,
        )
      ).json(),
    );
  const update = (snapshot: MotionSnapshot, change: MotionChange, index = 0) =>
    f.request(`${base}/motion`, "POST", {
      composition: snapshot.composition,
      clipId: snapshot.clipId,
      expectedVersion: snapshot.version,
      animationId: snapshot.animations[index]!.id,
      change,
    });
  return {
    ...f,
    project,
    base,
    file,
    read,
    update,
    source: () => readFile(file, "utf8"),
  };
}

test("literal fromTo edits change only the requested bytes and share Undo/Redo", async () => {
  const f = await fixture();
  try {
    const before = await f.source();
    const snapshot = await f.read();
    expect(snapshot.animations).toHaveLength(1);
    expect(snapshot.animations[0]).toMatchObject({
      from: { x: -20, opacity: 0 },
      to: { x: 200, opacity: 1 },
      position: 0,
      duration: 2,
      ease: "none",
      reason: null,
      targets: ["#card"],
    });
    expect(
      (
        await f.update(snapshot, {
          kind: "property",
          side: "to",
          name: "x",
          value: 320,
        })
      ).status,
    ).toBe(200);
    const after = before.replace("x: 200", "x: 320");
    expect(await f.source()).toBe(after);
    expect((await f.request(`${f.base}/history/undo`, "POST")).ok).toBe(true);
    expect(await f.source()).toBe(before);
    expect((await f.request(`${f.base}/history/redo`, "POST")).ok).toBe(true);
    expect(await f.source()).toBe(after);
    const history = z
      .object({ entries: z.array(z.object({ label: z.string() })) })
      .parse(await (await f.request(`${f.base}/history`)).json());
    expect(
      history.entries.filter((item) => item.label === "Edit card motion"),
    ).toHaveLength(1);
    const from = await f.read();
    expect(
      (
        await f.update(from, {
          kind: "property",
          side: "from",
          name: "x",
          value: -80,
        })
      ).ok,
    ).toBe(true);
    expect(await f.source()).toBe(after.replace("x: -20", "x: -80"));
  } finally {
    await f.close();
  }
});

test("dot timeline registration edits the requested literal without rewriting the source", async () => {
  for (const timelineVar of ["tl", "main"]) {
    const f = await fixture(
      script
        .replace("window.__timelines['main']", "window.__timelines.main")
        .replace(/\btl\b/g, timelineVar),
    );
    try {
      const before = await f.source();
      const snapshot = await f.read();
      expect(snapshot.reason).toBeNull();
      expect(snapshot.animations[0]!.reason).toBeNull();
      const response = await f.update(snapshot, {
        kind: "property",
        side: "to",
        name: "x",
        value: 320,
      });
      expect(response.status).toBe(200);
      expect(await f.source()).toBe(before.replace("x: 200", "x: 320"));
    } finally {
      await f.close();
    }
  }
});

test("stale IDs after an external insertion or concurrent edits never change a different tween", async () => {
  const f = await fixture();
  try {
    const stale = await f.read();
    const changed = (await f.source()).replace(
      "tl.fromTo",
      "tl.to('#card', {x:777, duration:1}, 0);\ntl.fromTo",
    );
    await writeFile(f.file, changed);
    expect(
      (
        await f.update(stale, {
          kind: "property",
          side: "to",
          name: "x",
          value: 999,
        })
      ).status,
    ).toBe(409);
    expect(await f.source()).toBe(changed);
    const snapshot = await f.read();
    const replies = await Promise.all([
      f.update(snapshot, {
        kind: "property",
        side: "to",
        name: "x",
        value: 101,
      }),
      f.update(snapshot, {
        kind: "property",
        side: "to",
        name: "x",
        value: 102,
      }),
    ]);
    expect(replies.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const winner = replies[0]!.status === 200 ? 101 : 102;
    expect(await f.source()).toBe(changed.replace("x:777", `x:${winner}`));
    const accepted = replies.find((response) => response.status === 200)!;
    const refused = replies.find((response) => response.status === 409)!;
    expect(await refused.text()).toContain("The source changed");
    const saved = MotionSnapshotSchema.parse(await accepted.json());
    expect(saved.animations[0]!.to.x).toBe(winner);
    expect((await f.read()).version).toBe(saved.version);
    const history = z
      .object({ entries: z.array(z.object({ label: z.string() })) })
      .parse(await (await f.request(`${f.base}/history`)).json());
    expect(
      history.entries.filter((entry) => entry.label === "Edit card motion"),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("to/from/set and literal timing/ease edit in place, including global sets", async () => {
  const f = await fixture(`const tl = gsap.timeline({paused:true});
tl.to('#card', { x: 100, y: 80, duration: 2, ease: 'none' }, 0);
tl.from('#card', { opacity: 0, duration: 1 }, 1);
tl.set('#card', { rotation: 20 }, 2);
gsap.set('#card', { scale: 1 });
window.__timelines ??= {}; window.__timelines['main'] = tl;`);
  try {
    for (const [index, change, needle] of [
      [0, { kind: "duration", value: 3 }, "duration: 3"],
      [0, { kind: "position", value: 0.5 }, "}, 0.5)"],
      [0, { kind: "ease", value: "power2.out" }, 'ease: "power2.out"'],
      [
        1,
        { kind: "property", side: "from", name: "opacity", value: 0.25 },
        "opacity: 0.25",
      ],
      [
        2,
        { kind: "property", side: "to", name: "rotation", value: 60 },
        "rotation: 60",
      ],
      [
        3,
        { kind: "property", side: "to", name: "scale", value: 2 },
        "scale: 2",
      ],
    ] as const) {
      const before = await f.source();
      const response = await f.update(await f.read(), change, index);
      expect(await response.text()).not.toContain('"error"');
      expect(response.ok).toBe(true);
      expect(await f.source()).toContain(needle);
      if (index === 3)
        expect((await f.source()).indexOf("gsap.set")).toBeGreaterThan(
          (await f.source()).indexOf("tl.set"),
        );
      expect((await f.request(`${f.base}/history/undo`, "POST")).ok).toBe(true);
      expect(await f.source()).toBe(before);
    }
  } finally {
    await f.close();
  }
});

test("computed, helper and loop forms preserve source with an honest reason", async () => {
  const cases = [
    `const tl=gsap.timeline(); for(let i=0;i<2;i++){tl.to('#card',{x:20},0)}`,
    `const tl=gsap.timeline(); function move(){tl.to('#card',{x:20},0)} move();`,
    `const tl=gsap.timeline(); tl.to('#card',{...vars,x:20},0);`,
    `const tl=gsap.timeline(); tl.to('#card',{x:20,x:30},0);`,
    `const tl=gsap.timeline(); tl.to('#card',{keyframes:{'0%':{x:0},'100%':{x:20}}},0);`,
    `gsap.to('#card',{x:20});`,
  ];
  for (const code of cases) {
    const f = await fixture(code);
    try {
      const before = await f.source();
      const snapshot = await f.read();
      expect(
        snapshot.reason ||
          snapshot.notices.length ||
          snapshot.animations.some((entry) => entry.reason),
      ).toBeTruthy();
      if (snapshot.animations.length)
        expect(
          (
            await f.update(snapshot, {
              kind: "property",
              side: "to",
              name: "x",
              value: 99,
            })
          ).status,
        ).toBe(422);
      expect(await f.source()).toBe(before);
    } finally {
      await f.close();
    }
  }
});

const setX = { kind: "property", side: "to", name: "x", value: 99 } as const;

test("an animation beside a loop, on a named element or on one of several timelines changes only its own value", async () => {
  const loop = `['#card','#other'].forEach((id) => tl.from(id, { x: 5, duration: 1 }, 3));`;
  const cases = [
    `const tl=gsap.timeline(); ${loop} tl.to('#card',{x:20},0); for(let i=0;i<2;i++){tl.to('#other',{x:7},i)}`,
    `const tl=gsap.timeline(); const target='#card'; tl.to(target,{x:20},0);`,
    `(function(){ const tl=gsap.timeline(); const card=document.getElementById('card'); tl.to(card,{x:20},0); })();`,
    `(() => { const tl=gsap.timeline(); const page=document.querySelector('#root'); let card=page.querySelector('.shape'); tl.to(card,{x:20},0); })();`,
    `const tl=gsap.timeline(); function grow(card, tl){ card = other; tl.to(card,{x:1},0); } const card=document.querySelector('#card'); tl.to([card],{x:20},0);`,
    `const tl=gsap.timeline(); const other=gsap.timeline(); other.to('#other',{x:7},0); tl.to('#card',{x:20},0);`,
    `const tl=gsap.timeline(); const card=document.getElementById('card'); gsap.set(card,{x:20});`,
  ];
  for (const code of cases) {
    const f = await fixture(code);
    try {
      const before = await f.source();
      const snapshot = await f.read();
      const index = snapshot.animations.findIndex(
        (entry) => entry.to.x === 20 && !entry.reason,
      );
      expect(snapshot.animations[index]?.targets, code).toEqual(["#card"]);
      expect((await f.update(snapshot, setX, index)).status, code).toBe(200);
      expect(await f.source()).toBe(before.replace("x:20", "x:99"));
      expect((await f.request(`${f.base}/history/undo`, "POST")).ok).toBe(true);
      expect(await f.source()).toBe(before);
    } finally {
      await f.close();
    }
  }
});

test("two scripts with their own timelines each edit their own animation", async () => {
  const owner = (name: string, to: string) =>
    `(function () { const tl = gsap.timeline({ paused: true }); const el = document.getElementById("${name}"); tl.to(el, { ${to}, duration: 1 }, 1); window.__timelines["${name}"] = tl; })();`;
  const f = await fixture(
    `${owner("card", "x: 20")}</script><script>${owner("other", "x: 30")}`,
  );
  try {
    const before = await f.source();
    const card = await f.read();
    const other = await f.read("index.html", "other");
    expect(card.animations).toHaveLength(1);
    expect(card.animations[0]).toMatchObject({ reason: null, to: { x: 20 } });
    expect(other.animations).toHaveLength(1);
    expect((await f.update(other, setX)).status).toBe(200);
    expect(await f.source()).toBe(before.replace("x: 30", "x: 99"));
    expect(
      (await f.update(await f.read(), { kind: "position", value: 2 })).status,
    ).toBe(200);
    expect(await f.source()).toBe(
      before.replace("x: 30", "x: 99").replace("}, 1);", "}, 2);"),
    );
  } finally {
    await f.close();
  }
});

test("reading a file without a clip reaches a scene's parts, names them and says when each begins", async () => {
  const f = await fixture();
  try {
    const composition = "compositions/scene.html";
    const file = join(f.project.path, composition);
    const source = `<template><div data-composition-id="scene" data-duration="4">
<div id="logo" class="clip" data-start="0" data-duration="4" data-track-index="0"></div>
<h1 class="headline">Edit <b>faster</b></h1>
<div class="stat"><i class="bar"></i><i class="bar"></i></div>
<script>(function () {
const tl = gsap.timeline({ paused: true });
const IN = 1.5;
tl.to("#logo", { x: 1 }, 0);
tl.to(".headline", { y: 10, duration: 1 }, IN);
tl.addLabel("bars", 2);
tl.to(".stat .bar", { width: 40, duration: 1 }, "bars+=0.5");
tl.to(".made-later", { x: 5 }, 3);
window.__timelines["scene"] = tl;
})();</script></div></template>`;
    await mkdir(join(f.project.path, "compositions"));
    await writeFile(file, source);
    const read = async (composition: string) =>
      MotionSnapshotSchema.parse(
        await (
          await f.request(
            `${f.base}/motion?${new URLSearchParams({ composition })}`,
          )
        ).json(),
      );
    const scene = await read(composition);
    expect(
      scene.animations.map(({ name, onClip, startsAt, targets, reason }) => [
        name,
        onClip,
        startsAt,
        targets.length,
        reason,
      ]),
    ).toEqual([
      ["logo", true, 0, 1, null],
      ["Edit faster", false, 1.5, 1, null],
      ["bar", false, 2.5, 2, null],
      [
        "made-later",
        false,
        3,
        0,
        "Nothing in this file matches this target. Use Source.",
      ],
    ]);
    const response = await f.request(`${f.base}/motion`, "POST", {
      composition,
      expectedVersion: scene.version,
      animationId: scene.animations[1]!.id,
      change: { kind: "property", side: "to", name: "y", value: 30 },
    });
    expect(response.status).toBe(200);
    expect(await readFile(file, "utf8")).toBe(source.replace("y: 10", "y: 30"));
    const history = z
      .object({ entries: z.array(z.object({ label: z.string() })) })
      .parse(await (await f.request(`${f.base}/history`)).json());
    expect(history.entries.map(({ label }) => label)).toContain(
      'Edit "Edit faster" motion',
    );
    await writeFile(
      f.file,
      html("const tl = gsap.timeline(); window.__timelines = { main: tl };"),
    );
    expect((await read("index.html")).animations).toEqual([]);
  } finally {
    await f.close();
  }
});

test("parts placed one after another begin when GSAP plays them, after staggers, repeats and delays", async () => {
  const f = await fixture();
  try {
    const composition = "compositions/scene.html";
    await mkdir(join(f.project.path, "compositions"));
    await writeFile(
      join(f.project.path, composition),
      `<template><div data-composition-id="scene" data-duration="12">
<p class="word">One</p><p class="word">Two</p><p class="word">Three</p>
<p id="a">A</p><p id="b">B</p><p id="c">C</p><p id="d">D</p><p id="e">E</p>
<script>(function () {
const tl = gsap.timeline({ paused: true });
tl.from(".word", { y: 20, duration: 0.5, stagger: 0.25 });
tl.to("#a", { x: 1, duration: 1, delay: 0.5 });
tl.to("#b", { x: 1, duration: 1, repeat: 1, repeatDelay: 0.5 });
tl.to("#c", { x: 1, duration: 1 });
tl.to("#d", { x: 1, duration: 0.5 }, 1);
tl.to("#e", { x: 1, duration: 1 }, ">");
window.__timelines["scene"] = tl;
})();</script></div></template>`,
    );
    const { animations } = MotionSnapshotSchema.parse(
      await (
        await f.request(
          `${f.base}/motion?${new URLSearchParams({ composition })}`,
        )
      ).json(),
    );
    const tl = gsap.timeline({ paused: true });
    tl.from([{ y: 0 }, { y: 0 }, { y: 0 }], {
      y: 20,
      duration: 0.5,
      stagger: 0.25,
    });
    const placed = [
      [{ duration: 1, delay: 0.5 }],
      [{ duration: 1, repeat: 1, repeatDelay: 0.5 }],
      [{ duration: 1 }],
      [{ duration: 0.5 }, 1],
      [{ duration: 1 }, ">"],
    ] as const;
    const begins = placed.map(([vars, position]) => {
      const tween = gsap.to({ x: 0 }, { x: 1, ...vars });
      tl.add(tween, position);
      return tween.startTime();
    });
    expect(begins).toEqual([1.5, 2.5, 5, 1, 1.5]);
    expect(animations.map(({ startsAt }) => startsAt)).toEqual([0, ...begins]);
  } finally {
    await f.close();
  }
});

test("an uncertain target or timeline stays locked and names the cause", async () => {
  const card = "let card=document.getElementById('card');";
  for (const [code, cause] of [
    [
      `const tl=gsap.timeline(); ${card} card=document.getElementById('other'); tl.to(card,{x:20},0);`,
      "set card again",
    ],
    [
      `const tl=gsap.timeline(); ${card} tl.to(card,{x:20},0);</script><script>card=null;`,
      "set card again",
    ],
    [
      `const tl=gsap.timeline(); const cards=['#card']; tl.to(cards,{x:20},0);`,
      "Computed targets",
    ],
    [`const tl=gsap.timeline(); tl.to(pick(),{x:20},0);`, "Computed targets"],
    [
      `let tl=gsap.timeline(); tl=gsap.timeline(); tl.to('#card',{x:20},0);`,
      "sets tl again",
    ],
    [
      `function build(tl){ tl.to('#card',{x:20},0); }`,
      "A function makes this animation",
    ],
    [
      `const gsap=fake(); const tl=gsap.timeline(); tl.to('#card',{x:20},0);`,
      "which timeline",
    ],
    [
      `const tl=gsap.timeline(); for(const id of ids){tl.to('#card',{x:20},0)}`,
      "A loop makes this animation",
    ],
    [
      `const tl=gsap.timeline(); if(wide) tl.to('#card',{x:20},0);`,
      "under a condition",
    ],
  ] as const) {
    const f = await fixture(code);
    try {
      const before = await f.source();
      const snapshot = await f.read();
      expect(snapshot.animations[0]?.reason, code).toContain(cause);
      const refused = await f.update(snapshot, setX);
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain(cause);
      expect(await f.source()).toBe(before);
    } finally {
      await f.close();
    }
  }
});

test("Start stays locked when the timeline's speed or start can change elsewhere, and the rest stays editable", async () => {
  const tween = "tl.to('#card',{x:20,duration:1},1);";
  const locked = [
    `const tl=gsap.timeline(); ${tween} tl.timeScale(2);`,
    `const tl=gsap.timeline(); ${tween} tl.seek(0).shiftChildren(1);`,
    `const tl=gsap.timeline({delay:1}); ${tween}`,
    `const tl=gsap.timeline().timeScale(2); ${tween}`,
    `const tl=gsap.timeline(); const alias=tl; ${tween}`,
    `const tl=gsap.timeline(); const main=gsap.timeline(); ${tween} main.add(tl,2);`,
    `const key='main'; const tl=gsap.timeline(); ${tween} window.__timelines[key]=tl;`,
    `const tl=gsap.timeline(); ${tween} window.__timelines.main=tl;</script><script>window.__timelines.main.timeScale(2);`,
    `const tl=gsap.timeline(); ${tween} gsap.globalTimeline.timeScale(2);`,
    `const tl=gsap.timeline(); ${tween} window.__timelines.late=tl;</script><b data-composition-id="late" data-start="1.5"></b><script>`,
  ];
  const free = [
    `const tl=gsap.timeline({paused:true,onUpdate(){}}); tl.addLabel('in',0); ${tween} tl.add(()=>{},2); const end=tl.duration(); window.__timelines=window.__timelines||{}; window.__timelines.main=tl; tl.seek(0);`,
  ];
  for (const code of [...locked, ...free]) {
    const f = await fixture(code);
    try {
      const before = await f.source();
      const snapshot = await f.read();
      const start = await f.update(snapshot, { kind: "position", value: 2 });
      if (free.includes(code)) {
        expect(snapshot.animations[0]).toMatchObject({
          position: 1,
          startReason: null,
        });
        expect(start.status).toBe(200);
        continue;
      }
      expect(snapshot.animations[0]?.position, code).toBeNull();
      expect(start.status).toBe(422);
      expect(await start.text()).toContain("Start stays in Source because");
      expect((await f.update(snapshot, setX)).status, code).toBe(200);
      expect(await f.source()).toBe(before.replace("x:20", "x:99"));
    } finally {
      await f.close();
    }
  }
});

test("computed fields remain source-only while literal siblings are editable; no new fields or code easing", async () => {
  const f = await fixture(
    `const tl=gsap.timeline(); const n=20; tl.to('#card',{x:n,y:50,duration:n,ease:()=>0.5},'>');`,
  );
  try {
    const snapshot = await f.read();
    expect(snapshot.animations[0]).toMatchObject({
      to: { y: 50 },
      duration: null,
      position: null,
      ease: null,
    });
    expect(snapshot.animations[0]!.sourceOnly).toContain("to.x");
    for (const change of [
      { kind: "property", side: "to", name: "x", value: 30 },
      { kind: "property", side: "to", name: "rotation", value: 30 },
      { kind: "duration", value: 2 },
      { kind: "position", value: 1 },
      { kind: "ease", value: "__raw:alert(1)" },
    ] as const)
      expect((await f.update(snapshot, change)).status).toBe(422);
    expect(
      (
        await f.update(snapshot, {
          kind: "property",
          side: "to",
          name: "y",
          value: 70,
        })
      ).ok,
    ).toBe(true);
    expect(await f.source()).toBe(
      html(
        `const tl=gsap.timeline(); const n=20; tl.to('#card',{x:n,y:70,duration:n,ease:()=>0.5},'>');`,
      ),
    );
  } finally {
    await f.close();
  }
});

test("shared selectors report actual targets; external templates use their own source scope", async () => {
  const f = await fixture(
    `const tl=gsap.timeline(); tl.to('.shape',{x:100},0);`,
  );
  try {
    expect((await f.read()).animations[0]!.targets).toEqual([
      "#card",
      "#other",
    ]);
    await mkdir(join(f.project.path, "compositions"));
    const external = `<template><main data-composition-id="main" data-duration="4"><div id="card" class="clip" data-start="0" data-duration="4" data-track-index="0"></div></main><script>${script}</script></template><script src="custom.js"></script>`;
    const path = join(f.project.path, "compositions/scene.html");
    await writeFile(path, external);
    const state = await f.read("compositions/scene.html");
    expect(state.animations).toHaveLength(1);
    expect(
      (
        await f.update(state, {
          kind: "property",
          side: "to",
          name: "x",
          value: 300,
        })
      ).ok,
    ).toBe(true);
    expect(await readFile(path, "utf8")).toBe(
      external.replace("x: 200", "x: 300"),
    );
    expect(await f.source()).toBe(
      html(`const tl=gsap.timeline(); tl.to('.shape',{x:100},0);`),
    );
    expect(
      (
        await f.request(
          `${f.base}/motion?composition=../outside.html&clipId=card`,
        )
      ).status,
    ).toBe(400);
  } finally {
    await f.close();
  }
});

test("typed MCP uses the same operation, attribution and native permissions; invalid tokens cannot write", async () => {
  const f = await fixture();
  const server = createMcpServer({
    fetch: (url, init) => f.app.request(url, init),
  });
  const client = new Client({ name: "motion-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const read = await client.callTool({
      name: "motion_read",
      arguments: { projectId: f.project.id, clipId: "card" },
    });
    const result = z
      .object({ structuredContent: z.object({ result: MotionSnapshotSchema }) })
      .parse(read).structuredContent.result;
    const args = {
      projectId: f.project.id,
      composition: "index.html",
      clipId: "card",
      expectedVersion: result.version,
      animationId: result.animations[0]!.id,
      change: { kind: "property", side: "to", name: "x", value: 450 },
    };
    expect(
      (await client.callTool({ name: "motion_update", arguments: args }))
        .isError,
    ).not.toBe(true);
    expect(await f.source()).toContain("x: 450");
    const history = z
      .object({
        entries: z.array(
          z.object({ label: z.string(), who: z.object({ kind: z.string() }) }),
        ),
      })
      .parse(await (await f.request(`${f.base}/history`)).json());
    expect(
      history.entries.findLast((entry) => entry.label === "Edit card motion")
        ?.who.kind,
    ).toBe("agent");
    expect(
      (await client.callTool({ name: "motion_update", arguments: args }))
        .isError,
    ).toBe(true);
    const before = await f.source();
    const denied = await f.app.request(`/api/cutroom${f.base}/motion`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AGENT_HEADER]: "unknown-token",
      },
      body: JSON.stringify(args),
    });
    expect(denied.status).toBe(409);
    expect(await denied.text()).toContain("No Cutroom run is active");
    expect(await f.source()).toBe(before);
    expect(isCutroomEdit("mcp__cutroom_studio__motion_update")).toBe(true);
    expect(
      codexToolPermissions()[
        "mcp_servers.cutroom_studio.tools.motion_update.approval_mode"
      ],
    ).toBe("prompt");
    expect(
      codexToolPermissions(true)[
        "mcp_servers.cutroom_studio.tools.motion_update.approval_mode"
      ],
    ).toBe("approve");
    expect(claudeToolPermissions().allowedTools).toContain(
      "mcp__cutroom_studio__motion_read",
    );
    expect(claudeToolPermissions().allowedTools).not.toContain(
      "mcp__cutroom_studio__motion_update",
    );
    expect(claudeToolPermissions(true).allowedTools).toContain(
      "mcp__cutroom_studio__motion_update",
    );
    const undo = await client.callTool({
      name: "history_undo",
      arguments: { projectId: f.project.id },
    });
    expect(undo.isError, JSON.stringify(undo.content)).not.toBe(true);
    expect(await f.source()).toBe(html());
  } finally {
    await client.close();
    await server.close();
    await f.close();
  }
});

test("a shared selector cannot change a locked target, even when the selected clip is unlocked", async () => {
  const f = await fixture(
    `const tl=gsap.timeline(); tl.to('.shape',{x:100},0);`,
  );
  try {
    const timeline = TimelineViewSchema.parse(
      await (await f.request(`${f.base}/timeline`)).json(),
    );
    expect(
      (
        await f.request(`${f.base}/commands`, "POST", {
          expectedRevision: timeline.revision,
          commands: [{ type: "setTrack", index: 1, locked: true }],
        })
      ).ok,
    ).toBe(true);
    const snapshot = await f.read();
    const source = await f.source();
    const response = await f.update(snapshot, {
      kind: "property",
      side: "to",
      name: "x",
      value: 200,
    });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("locked track");
    expect(await f.source()).toBe(source);
  } finally {
    await f.close();
  }
});

test("a scene's first fade uses the scene clock, exact source version and current track lock", async () => {
  const f = await fixture();
  const server = createMcpServer({
    fetch: (url, init) => f.app.request(url, init),
  });
  const client = new Client({ name: "scene-fade-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const composition = "compositions/intro.html";
    const file = join(f.project.path, composition);
    const declaration = "const tl = gsap.timeline({ paused: true });";
    const source = `<template><div data-composition-id="intro" data-duration="3" data-fps="30">
<div id="card" class="clip" data-start="1" data-duration="2" data-track-index="0"></div>
<script>
${declaration}
window.__timelines ??= {};
window.__timelines.intro = tl;
</script></div></template>`;
    await mkdir(join(f.project.path, "compositions"));
    await writeFile(file, source);
    const snapshot = await f.read(composition);
    expect(snapshot.fadeReason).toBeNull();
    expect(snapshot.animations).toEqual([]);
    const input = {
      composition,
      clipId: "card",
      expectedVersion: snapshot.version,
      frame: 84,
    };
    const add = (change: Partial<typeof input> = {}) =>
      f.request(`${f.base}/motion`, "POST", { ...input, ...change });
    expect((await add({ frame: 29 })).status).toBe(422);
    expect((await add({ frame: 90 })).status).toBe(422);
    const root = await f.read();
    expect(
      (await add({ composition: "index.html", expectedVersion: root.version }))
        .status,
    ).toBe(422);
    const setLocked = async (locked: boolean, opened = composition) => {
      const timeline = TimelineViewSchema.parse(
        await (
          await f.request(
            `${f.base}/timeline?${new URLSearchParams({ composition: opened })}`,
          )
        ).json(),
      );
      expect(
        (
          await f.request(`${f.base}/commands`, "POST", {
            composition: opened,
            expectedRevision: timeline.revision,
            commands: [{ type: "setTrack", index: 0, locked }],
          })
        ).ok,
      ).toBe(true);
    };
    await setLocked(true);
    const locked = await add();
    expect(locked.status).toBe(422);
    expect(await locked.text()).toContain("locked track");
    const alias = "compositions/alias.html";
    await symlink("intro.html", join(f.project.path, alias));
    expect((await f.read(alias)).fadeReason).toContain("file link");
    expect((await add({ composition: alias })).status).toBe(422);
    expect(await readFile(file, "utf8")).toBe(source);
    await setLocked(false);

    await setLocked(true, alias);
    expect((await f.read(composition)).fadeReason).toContain("locked track");
    expect((await add()).status).toBe(422);
    expect(await readFile(file, "utf8")).toBe(source);
    await setLocked(false, alias);

    const response = await client.callTool({
      name: "motion_add_fade",
      arguments: { projectId: f.project.id, ...input },
    });
    expect(response.isError).not.toBe(true);
    const result = z
      .object({ structuredContent: z.object({ result: MotionSnapshotSchema }) })
      .parse(response).structuredContent.result;
    expect(result.animations).toEqual([
      expect.objectContaining({
        method: "from",
        position: 2.8,
        duration: 0.2,
        from: { opacity: 0 },
        targets: ["#card"],
      }),
    ]);
    const after = source.replace(
      declaration,
      `${declaration}\ntl.from("#card", { opacity: 0, duration: 0.2, ease: "none", immediateRender: false }, 2.8);`,
    );
    expect(await readFile(file, "utf8")).toBe(after);
    expect((await add()).status).toBe(409);
    expect((await add({ expectedVersion: result.version })).status).toBe(422);
    const undo = await client.callTool({
      name: "history_undo",
      arguments: { projectId: f.project.id },
    });
    expect(undo.isError, JSON.stringify(undo.content)).not.toBe(true);
    expect(await readFile(file, "utf8")).toBe(source);
    const redo = await client.callTool({
      name: "history_redo",
      arguments: { projectId: f.project.id },
    });
    expect(redo.isError, JSON.stringify(redo.content)).not.toBe(true);
    expect(await readFile(file, "utf8")).toBe(after);
    await setLocked(true, alias);
    const lockedUpdate = await f.update(result, { kind: "position", value: 2 });
    expect(lockedUpdate.status).toBe(422);
    expect(await lockedUpdate.text()).toContain("locked track");
    expect(await readFile(file, "utf8")).toBe(after);
    await setLocked(false, alias);
  } finally {
    await client.close();
    await server.close();
    await f.close();
  }
});

test("adding a fade refuses unsafe insertion sites, timing and file links without changing source", async () => {
  const f = await fixture();
  try {
    const composition = "compositions/intro.html";
    const file = join(f.project.path, composition);
    const source = `<div data-composition-id="intro" data-duration="3">
<div id="card" class="clip" data-start="0" data-duration="3" data-track-index="0"></div>
<div id="other" class="clip" data-start="0" data-duration="3" data-track-index="1"></div>
</div><script>
const tl = gsap.timeline({ paused: true });
window.__timelines ??= {};
window.__timelines.intro = tl;
</script>`;
    const add = (snapshot: MotionSnapshot) =>
      f.request(`${f.base}/motion`, "POST", {
        composition: snapshot.composition,
        clipId: snapshot.clipId,
        expectedVersion: snapshot.version,
        frame: 30,
      });
    await mkdir(join(f.project.path, "compositions"));
    await writeFile(f.file, source);
    await symlink("index.html", join(f.project.path, "root-alias.html"));
    const aliasedRoot = await f.read("root-alias.html");
    expect(aliasedRoot.fadeReason).toContain("file link");
    expect((await add(aliasedRoot)).status).toBe(422);
    expect(await f.source()).toBe(source);

    const host =
      '<div data-composition-id="child" data-composition-src="child.html" data-start="0" data-duration="3" data-track-index="2"></div>';
    await writeFile(
      join(f.project.path, "compositions", "child.html"),
      '<template><div data-composition-id="child" data-duration="3"><div id="card" data-start="0" data-duration="3"></div></div></template>',
    );
    for (const [body, reason] of [
      [
        source.replace("</div><script>", `${host}\n</div><script>`),
        "nested compositions",
      ],
      [
        source.replace(
          "</script>",
          `function setup(){ gsap.set("#other", { x: 10 }); }\n</script>`,
        ),
        "Only direct literal calls",
      ],
      [
        source.replace(
          "</script>",
          `tl.to("#other", { x: 10, duration: 1 }, +1e309);\n</script>`,
        ),
        "nonnegative",
      ],
      [
        source.replace(
          "window.__timelines ??= {};",
          `tl.to("#other", { x: 10, duration: 1 }, -1);\nwindow.__timelines ??= {};`,
        ),
        "nonnegative",
      ],
      [
        source.replace(
          "window.__timelines ??= {};",
          `tl.to("#other", { x: +10, duration: 1, delay: -1 }, 0);\nwindow.__timelines ??= {};`,
        ),
        "nonnegative",
      ],
    ] as const) {
      await writeFile(file, body);
      const snapshot = await f.read(composition);
      expect(snapshot.fadeReason).toContain(reason);
      expect((await add(snapshot)).status).toBe(422);
      expect(await readFile(file, "utf8")).toBe(body);
    }
    const other = await f.read(composition, "other");
    expect(other.animations[0]?.to.x).toBe(10);
    expect(
      (
        await f.update(other, {
          kind: "property",
          side: "to",
          name: "x",
          value: 20,
        })
      ).ok,
    ).toBe(true);
    expect(await readFile(file, "utf8")).toContain("x: 20");
    await writeFile(
      file,
      (await readFile(file, "utf8"))
        .replace("delay: -1", "delay: 1")
        .replace("</script>", `gsap.set("#other", { y: 20 });\n</script>`),
    );
    const available = await f.read(composition);
    expect(available.fadeReason).toBeNull();
    expect((await add(available)).ok).toBe(true);
    expect(await readFile(file, "utf8")).toContain(
      'gsap.set("#other", { y: 20 });\ntl.from("#card",',
    );
  } finally {
    await f.close();
  }
});

test("duplicate live ids, cross-script timeline uses and script-closing ease input cannot overwrite source", async () => {
  const f = await fixture();
  try {
    const snapshot = await f.read();
    expect(
      (
        await f.update(snapshot, {
          kind: "ease",
          value: "</script><script>1</script>",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await f.update(snapshot, {
          kind: "ease",
          value: "__raw:console.log(1)",
        })
      ).status,
    ).toBe(422);
    expect(await f.source()).toBe(html());
    await writeFile(f.file, html().replace('id="other"', 'id="card"'));
    expect((await f.read()).reason).toContain("unique authored element id");
    const crossScript = html().replace(
      "</body>",
      "<script>tl.add(otherTimeline);</script></body>",
    );
    await writeFile(f.file, crossScript);
    const cross = await f.read();
    expect(cross.reason).toContain("multiple scripts");
    expect(
      (
        await f.update(cross, {
          kind: "property",
          side: "to",
          name: "x",
          value: 999,
        })
      ).status,
    ).toBe(422);
    expect(await f.source()).toBe(crossScript);
  } finally {
    await f.close();
  }
});

test("locked motion ownership includes descendant targets and anonymous clips in each composition scope", async () => {
  for (const lockedContent of [
    `<div id="other" class="clip" data-start="0" data-duration="4" data-track-index="1"><span id="child" class="shape">Locked clip content</span></div>`,
    `<div class="clip shape" data-start="0" data-duration="4" data-track-index="1"></div>`,
  ]) {
    for (const composition of ["index.html", "compositions/scene.html"]) {
      const f = await fixture();
      const server = createMcpServer({
        fetch: (url, init) => f.app.request(url, init),
      });
      const client = new Client({ name: "motion-lock-test", version: "1" });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(remote);
      await client.connect(local);
      try {
        const scene = `<main data-composition-id="main" data-duration="4"><div id="card" class="clip shape" data-start="0" data-duration="4" data-track-index="0"></div>${lockedContent}</main><script>const tl=gsap.timeline(); tl.to('.shape',{x:100 /* preserve */,duration:1,onComplete:()=>{}},0);</script>`;
        // Duplicate ids in an inactive template must not become targets or owners.
        const inactive = `<template><div id="card" class="shape"></div><span id="child" class="shape"></span></template>`;
        const source =
          composition === "index.html"
            ? `${scene}${inactive}`
            : `<template>${scene}</template>${inactive}`;
        const path = join(f.project.path, composition);
        await mkdir(join(f.project.path, "compositions"), { recursive: true });
        await writeFile(path, source);
        const timeline = async () =>
          TimelineViewSchema.parse(
            await (
              await f.request(
                `${f.base}/timeline?${new URLSearchParams({ composition })}`,
              )
            ).json(),
          );
        const setLock = async (locked: boolean) => {
          const view = await timeline();
          expect(
            (
              await f.request(`${f.base}/commands`, "POST", {
                composition,
                expectedRevision: view.revision,
                commands: [{ type: "setTrack", index: 1, locked }],
              })
            ).status,
          ).toBe(200);
        };
        const unlocked = await f.read(composition);
        expect(unlocked.animations[0]!.targets).toEqual([
          "#card",
          lockedContent.includes('id="other"') ? "#child" : "div (no id)",
        ]);
        expect(unlocked.animations[0]!.reason).toBeNull();
        const owner = (await timeline()).timeline.clips.find(
          (clip) => clip.track === 1,
        )!;
        expect(owner.id.length).toBeGreaterThan(0);
        if (!lockedContent.includes('id="other"'))
          expect(source).not.toContain(`id="${owner.id}"`);
        await setLock(true);
        const before = await readFile(path, "utf8");
        expect(before).toBe(source);
        // A previously unlocked snapshot must also respect the current lock.
        const refused = await f.update(unlocked, {
          kind: "property",
          side: "to",
          name: "x",
          value: 200,
        });
        expect(refused.status).toBe(422);
        expect(await refused.text()).toContain("locked track");
        expect(await readFile(path, "utf8")).toBe(before);
        const read = z
          .object({
            structuredContent: z.object({ result: MotionSnapshotSchema }),
          })
          .parse(
            await client.callTool({
              name: "motion_read",
              arguments: {
                projectId: f.project.id,
                clipId: "card",
                composition,
              },
            }),
          ).structuredContent.result;
        expect(read.animations[0]!.reason).toContain("locked track");
        const args = {
          projectId: f.project.id,
          composition,
          clipId: "card",
          expectedVersion: read.version,
          animationId: read.animations[0]!.id,
          change: { kind: "property", side: "to", name: "x", value: 200 },
        };
        expect(
          (await client.callTool({ name: "motion_update", arguments: args }))
            .isError,
        ).toBe(true);
        expect(await readFile(path, "utf8")).toBe(before);
        await setLock(false);
        const beforeAllowed = await readFile(path, "utf8");
        const state = await f.read(composition);
        expect(state.animations[0]!.reason).toBeNull();
        expect(
          (
            await client.callTool({
              name: "motion_update",
              arguments: {
                ...args,
                expectedVersion: state.version,
                animationId: state.animations[0]!.id,
              },
            })
          ).isError,
        ).not.toBe(true);
        expect(await readFile(path, "utf8")).toBe(
          beforeAllowed.replace("x:100", "x:200"),
        );
        const undo = await client.callTool({
          name: "history_undo",
          arguments: { projectId: f.project.id },
        });
        expect(undo.isError, JSON.stringify(undo.content)).not.toBe(true);
        expect(await readFile(path, "utf8")).toBe(beforeAllowed);
      } finally {
        await client.close();
        await server.close();
        await f.close();
      }
    }
  }
});
