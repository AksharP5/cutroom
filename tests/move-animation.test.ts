import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { toSeconds } from "../src/shared/timeline/apply";
import { projectFixture } from "./project-fixture";

const page = (script: string) => `<!doctype html>
<html>
  <body>
    <main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="20">
      <p id="note">Note</p>
      <div id="one" class="clip card" data-start="1" data-duration="2" data-track-index="0">One</div>
      <div id="two" class="clip card" data-start="4" data-duration="4" data-track-index="0"><b class="word">Two</b></div>
      <div id="three" class="clip" data-start="10" data-duration="2" data-track-index="0">Three</div>
    </main>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
${script}
      window.__timelines.main = tl;
    </script>
  </body>
</html>`;

async function fixture(script: string, html = page(script)) {
  const base = await projectFixture();
  const routes = createTimelineRoutes(base.store, base.review);
  base.app.route("/api/cutroom", routes);
  const project = await base.store.create({ name: "Moved animation" });
  const file = join(project.path, "index.html");
  await writeFile(file, html);
  const api = `/projects/${project.id}`;
  const source = () => readFile(file, "utf8");
  return {
    ...base,
    html,
    source,
    path: project.path,
    reset: () => writeFile(file, html),
    /** The script's own lines after an edit, and the clips whose animation stayed behind. */
    edit: async (...commands: CommandInput[]) => {
      const { revision } = TimelineViewSchema.parse(
        await (await base.request(`${api}/timeline`)).json(),
      );
      const feedback = Promise.withResolvers<string[]>();
      const stop = routes.subscribeAnimationFeedback(project.id, ({ clips }) =>
        feedback.resolve(clips.map(({ clipId }) => clipId)),
      );
      try {
        const response = await base.request(`${api}/commands`, "POST", {
          expectedRevision: revision,
          commands,
        });
        expect(response.status, await response.clone().text()).toBe(200);
        const written = await source();
        return {
          script: written.slice(
            written.indexOf("paused: true });\n") + 17,
            written.indexOf("\n      window.__timelines.main"),
          ),
          behind: await feedback.promise,
        };
      } finally {
        stop();
      }
    },
    undo: () => base.request(`${api}/history/undo`, "POST", {}),
  };
}

const move = (by: number, ...clipIds: string[]): CommandInput => ({
  type: "move",
  clipIds,
  by,
  linked: false,
  mode: "overwrite",
});

test("a moved clip's animation moves with it, in one undo step that restores the file", async () => {
  const f = await fixture(`      tl.set("#two", { opacity: 0 }, 0);
      tl.from("#two", { x: 80, duration: 0.5 },   4.25 ); // enter
      tl.to("#two .word", { y: 9, duration: 1 }, "<0.5")
        .to(["#two", "#two .word"], { opacity: 0, duration: 1 }, 7);
      tl.to("#three", { x: 80, duration: 1 }, 10);`);
  try {
    const moved = await f.edit(move(-30, "two"));
    expect(moved).toEqual({
      script: `      tl.set("#two", { opacity: 0 }, 0);
      tl.from("#two", { x: 80, duration: 0.5 },   3.25 ); // enter
      tl.to("#two .word", { y: 9, duration: 1 }, "<0.5")
        .to(["#two", "#two .word"], { opacity: 0, duration: 1 }, 6);
      tl.to("#three", { x: 80, duration: 1 }, 10);`,
      behind: [],
    });
    expect((await f.undo()).status).toBe(200);
    expect(await f.source()).toBe(f.html);
  } finally {
    await f.close();
  }
});

test("a tween on several clips moves only when they all moved alike", async () => {
  const script = '      tl.to(".card", { y: 9, duration: 1 }, 5);';
  const f = await fixture(script);
  try {
    expect(await f.edit(move(30, "one"))).toEqual({ script, behind: ["one"] });
    await f.undo();
    expect(await f.edit(move(15, "one", "two"))).toEqual({
      script: script.replace("5)", "5.5)"),
      behind: [],
    });
  } finally {
    await f.close();
  }
});

test("animation made by functions and loops moves where its times are written", async () => {
  const lines = (enter: number, list: number, words: number) =>
    `      const enter = (clip, { at, x = 80 }) => {
        tl.from(clip, { x, duration: 0.5 }, at);
        tl.to(clip, { opacity: 0, duration: 0.5 }, at + 3);
      };
      enter("#one", { at: 1 });
      enter("#two", { at: ${enter} });
      const scales = [["#one", 1.5], ["#two", ${list}], ["#three", 10]];
      for (const [clip, at] of scales) tl.to(clip, { scale: 1.2, duration: 0.5 }, at);
      document.querySelectorAll("#two .word").forEach((word, i) => {
        tl.to(word, { y: (n) => n * 9, duration: 0.5 }, ${words} + i * 0.1);
      });`;
  const f = await fixture(lines(4, 4.5, 5));
  try {
    expect(await f.edit(move(-30, "two"))).toEqual({
      script: lines(3, 3.5, 4),
      behind: [],
    });
    expect((await f.undo()).status).toBe(200);
    expect(await f.source()).toBe(f.html);
  } finally {
    await f.close();
  }
});

test("a time that a loop shares with a deleted clip never goes before 0", async () => {
  const lines = (start: number) =>
    `      for (const [clip, k] of [["one", 0], ["three", 2]]) tl.to("#" + clip, { x: 9, duration: 1 }, ${start} + k * 4.5);`;
  const script = lines(1);
  const f = await fixture(script);
  try {
    expect(
      await f.edit({ type: "remove", clipIds: ["one"], ripple: true }),
    ).toEqual({ script, behind: ["three"] });
  } finally {
    await f.close();
  }
});

test("a start counted from a label moves, and the label stays for the rest", async () => {
  const f = await fixture(`      tl.addLabel("in", 4).add('end', "in+=6");
      tl.from("#two", { x: 80, duration: 0.5 }, "in"); // enter
      tl.to("#two .word", { y: 9, duration: 1 }, 'in+=1');
      tl.to("#three", { x: 80, duration: 1 }, "in+=6");
      tl.addLabel("last");
      tl.to("#two .word", { opacity: 0, duration: 0.5 }, "last-=4");
      tl.to("#three", { y: 9, duration: 1 }, "end");`);
  try {
    expect(await f.edit(move(-30, "two"))).toEqual({
      script: `      tl.addLabel("in", 4).add('end', "in+=6");
      tl.from("#two", { x: 80, duration: 0.5 }, "in-=1"); // enter
      tl.to("#two .word", { y: 9, duration: 1 }, 'in');
      tl.to("#three", { x: 80, duration: 1 }, "in+=6");
      tl.addLabel("last");
      tl.to("#two .word", { opacity: 0, duration: 0.5 }, "last-=5");
      tl.to("#three", { y: 9, duration: 1 }, "end");`,
      behind: [],
    });
  } finally {
    await f.close();
  }
});

test("a start counted from a label at the end isn't moved twice", async () => {
  const f = await fixture(`      tl.to("#one", { x: 9, duration: 2 }, 1);
      tl.to("#two", { x: 9, duration: 1 }, "next+=1");
      tl.to("#three", { x: 9, duration: 1 }, 10);`);
  try {
    expect(await f.edit(move(15, "one", "two"))).toEqual({
      script: `      tl.to("#one", { x: 9, duration: 2 }, 1.5);
      tl.to("#two", { x: 9, duration: 1 }, "next+=1");
      tl.to("#three", { x: 9, duration: 1 }, 10);`,
      behind: [],
    });
  } finally {
    await f.close();
  }
});

test("a tween that is over before a piece shows stays in order with the rest", async () => {
  const f = await fixture(`      tl.from("#two", { width: 90, duration: 3 }, 4);
      tl.set("#two", { width: 90 }, 4);`);
  try {
    await f.edit({
      type: "split",
      clipIds: ["two"],
      at: 150,
      ids: { two: ["end"] },
    });
    expect((await f.edit(move(150, "end"))).behind).toEqual([]);
    const script = await f.source();
    expect(script).toContain('tl.from("#end", { width: 90, duration: 3 }, 9)');
    expect(script).toContain('tl.set("#end", { width: 90 }, 9)');
  } finally {
    await f.close();
  }
});

test("a tween stays where moving it would drag another clip's animation along", async () => {
  const script = `      tl.to("#one", { x: 9, duration: 1 }, 1);
      tl.to("#three", { x: 9, duration: 1 }, "<9");
      tl.to("#two", { x: 9, duration: 1 }, 4);`;
  const f = await fixture(script);
  try {
    expect(await f.edit(move(-15, "one", "two"))).toEqual({
      script: script.replace("4);", "3.5);"),
      behind: ["one"],
    });
  } finally {
    await f.close();
  }
});

for (const [name, script] of Object.entries({
  "a condition": `if (tl) tl.to("#two", { x: 9, duration: 1 }, 4); tl.to("#two", { y: 9, duration: 1 }, 5);`,
  "a callback": `tl.to("#two", { x: 9, duration: 1, onUpdate: () => count() }, 4); tl.to("#two", { y: 9, duration: 1 }, 5);`,
  "a time that depends on the clip's place in a list": `["#one", "#two"].forEach((clip, i) => tl.to(clip, { x: 9, duration: 1 }, 1 + i * 3));`,
  "a time its values use too": `const at = 4; tl.to("#two", { x: at, duration: 1 }, at);`,
  "a time a function in its values returns": `const at = 4; tl.to("#two", { x: (i) => { return at * 10; }, duration: 1 }, at);`,
  "a time another start is chosen by": `const at = 4; tl.to("#two", { y: 9, duration: 1 }, at > 3 ? 5 : 6); tl.to("#two", { x: 9, duration: 1 }, at);`,
  "something outside the clips": `tl.to("#two, #note", { x: 9, duration: 1 }, 4);`,
  "a start before 0": `tl.to("#two", { x: 9, duration: 5 }, 0.5);`,
}))
  test(`a script with ${name} stays as written and the clip is named`, async () => {
    const f = await fixture(script);
    try {
      expect(await f.edit(move(-30, "two"))).toEqual({
        script,
        behind: ["two"],
      });
    } finally {
      await f.close();
    }
  });

test("a piece cut earlier carries its animation when it moves, however far in it begins", async () => {
  const f = await fixture(
    '      tl.to("#two", { x: 90, duration: 4, ease: "none" }, 4);',
  );
  try {
    await f.edit(
      { type: "split", clipIds: ["two"], at: 180, ids: { two: ["end"] } },
      { type: "remove", clipIds: ["one"], ripple: false },
      move(-150, "end"),
    );
    const cut = await f.source();
    expect(cut).toContain('.tweenFromTo(5, "end"),');
    expect((await f.edit(move(-15, "end"))).behind).toEqual([]);
    expect(await f.source()).toBe(
      cut
        .replace('.tweenFromTo(5, "end")', '.tweenFromTo(5.5, "end")')
        .replace(/(id="end"[^>]*data-start=")1"/, '$10.5"'),
    );
  } finally {
    await f.close();
  }
});

/** Nine clips a frame further into a second each time, with a tween a quarter second into each. */
const grid = (fps: { num: number; den: number }) => {
  const ids = Array.from({ length: 9 }, (_, index) => `clip${index}`);
  const starts = ids.map((_, index) => toSeconds(300 + index * 301, fps));
  return {
    ids,
    html: page(
      ids
        .map(
          (id, index) =>
            `      tl.to("#${id}", { x: 9, duration: 0.5 }, ${toSeconds(300 + index * 301, fps) + 0.25});`,
        )
        .join("\n"),
    )
      .replace('data-fps="30"', `data-fps="${fps.num}/${fps.den}"`)
      .replace('data-duration="20"', 'data-duration="200"')
      .replace(
        /<p id="note">[^]*(?=\n    <\/main>)/,
        ids
          .map(
            (id, index) =>
              `<div id="${id}" class="clip" data-start="${starts[index]}" data-duration="2" data-track-index="0">${id}</div>`,
          )
          .join("\n"),
      ),
  };
};

/** Where each clip starts, and how far into it its tween does. */
const placesIn = (html: string, ids: readonly string[]) =>
  ids.map((id) => {
    const start = Number(
      new RegExp(`id="${id}"[^>]*data-start="([^"]+)"`).exec(html)![1],
    );
    const tween = Number(
      new RegExp(`"#${id}".*, ([\\d.]+)\\);`).exec(html)![1],
    );
    return { start, into: tween - start };
  });

test.each([
  { rate: "24", fps: { num: 24, den: 1 } },
  { rate: "30", fps: { num: 30, den: 1 } },
  { rate: "60", fps: { num: 60, den: 1 } },
  { rate: "23.976", fps: { num: 24000, den: 1001 } },
])(
  "animation keeps its place in its clip over every short move and ripple at $rate fps",
  async ({ fps }) => {
    const { ids, html } = grid(fps);
    const f = await fixture("", html);
    try {
      for (let by = 1; by <= 9; by++)
        for (const { command, frames } of [
          { command: move(by, ...ids), frames: by },
          { command: move(-by, ...ids), frames: -by },
          {
            command: {
              type: "removeRange",
              from: 0,
              to: by,
              ripple: true,
            } as const,
            frames: -by,
          },
        ]) {
          await f.reset();
          const { behind } = await f.edit(command);
          expect(behind).toEqual([]);
          for (const [index, { start, into }] of placesIn(
            await f.source(),
            ids,
          ).entries()) {
            expect(start).toBe(toSeconds(300 + index * 301 + frames, fps));
            expect(into).toBeCloseTo(0.25, 4);
          }
        }
    } finally {
      await f.close();
    }
  },
);

test.each<{ change: string; command: CommandInput; ripples: boolean }>([
  {
    change: "slips",
    command: { type: "slip", clipId: "two", by: 1 },
    ripples: false,
  },
  {
    change: "changes speed",
    command: { type: "setTiming", clipId: "two", playbackRate: 2 },
    ripples: true,
  },
  {
    change: "is on a timeline that changes frame rate",
    command: {
      type: "setFormat",
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
    },
    ripples: false,
  },
])(
  "animation stays as written on a clip that $change",
  async ({ command, ripples }) => {
    const script = `      tl.to("#two", { x: 9, duration: 1 }, 4.25);
      tl.to("#three", { x: 9, duration: 1 }, 10.25);`;
    const f = await fixture(
      script,
      page(script).replace(
        /<div id="two"[^]*?<\/div>/,
        '<video id="two" src="two.mp4" muted data-start="4" data-duration="4" data-media-start="2" data-track-index="0"></video>',
      ),
    );
    try {
      await writeFile(join(f.path, "two.mp4"), "video");
      expect((await f.edit(command)).script).toBe(
        ripples ? script.replace("10.25", "8.25") : script,
      );
    } finally {
      await f.close();
    }
  },
);
