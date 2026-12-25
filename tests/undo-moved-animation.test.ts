import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const page = (script: string) => `<!doctype html>
<html>
  <body>
    <main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="30">
      <div id="one" class="clip" data-start="4" data-duration="2" data-track-index="0">One</div>
      <div id="two" class="clip" data-start="10" data-duration="2" data-track-index="0">Two</div>
    </main>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
${script}
      window.__timelines.main = tl;
    </script>
  </body>
</html>`;

async function fixture(script: string) {
  const base = await projectFixture();
  base.app.route("/api/cutroom", createTimelineRoutes(base.store, base.review));
  const project = await base.store.create({ name: "Undo moved animation" });
  const file = join(project.path, "index.html");
  await writeFile(file, page(script));
  const api = `/projects/${project.id}`;
  const step = async (direction: "undo" | "redo", entryId?: string) =>
    (
      await base.request(`${api}/history/${direction}`, "POST", {
        ...(entryId && { entryId }),
      })
    ).status;
  return {
    close: base.close,
    source: () => readFile(file, "utf8"),
    write: (html: string) => writeFile(file, html),
    step,
    edit: async (command: CommandInput) => {
      const { revision } = TimelineViewSchema.parse(
        await (await base.request(`${api}/timeline`)).json(),
      );
      const response = await base.request(`${api}/commands`, "POST", {
        expectedRevision: revision,
        commands: [command],
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.headers.get("x-cutroom-history-entry")!;
    },
  };
}

const move = (clipId: string, by: number): CommandInput => ({
  type: "move",
  clipIds: [clipId],
  by,
});
const script = `      tl.from("#one", { x: 80, duration: 0.5 }, 4);
      tl.to("#one", { y: 9, duration: 1 }, "<0.5");
      tl.from("#two", { x: 80, duration: 0.5 }, 10);`;

test.each<{ later: string; command: CommandInput }>([
  { later: "move", command: move("two", 60) },
  {
    later: "cut",
    command: {
      type: "split",
      at: 330,
      clipIds: ["two"],
      ids: { two: ["end"] },
    },
  },
])(
  "undoing an older move takes its animation back and keeps a later $later of another animated clip",
  async ({ command }) => {
    const f = await fixture(script);
    const alone = await fixture(script);
    try {
      const older = await f.edit(move("one", 30));
      await f.edit(command);
      const both = await f.source();
      expect(both).toContain(`tl.from("#one", { x: 80, duration: 0.5 }, 5);`);

      expect(await f.step("undo", older)).toBe(200);
      await alone.edit(command);
      expect(await f.source()).toBe(await alone.source());

      expect(await f.step("redo")).toBe(200);
      expect(await f.source()).toBe(both);
    } finally {
      await f.close();
      await alone.close();
    }
  },
);

test("undoing an older move is refused when its animation can no longer go back with the clip", async () => {
  const f = await fixture(script);
  try {
    const older = await f.edit(move("one", 30));
    await f.write(
      (await f.source()).replace(
        `tl.from("#one", { x: 80, duration: 0.5 }, 5);`,
        `tl.addLabel("in", 5); tl.from("#one", { x: 80, duration: 0.5 }, "in");`,
      ),
    );
    await f.edit(move("two", 60));
    const standing = await f.source();
    expect(await f.step("undo", older)).toBe(409);
    expect(await f.source()).toBe(standing);
  } finally {
    await f.close();
  }
});

test("undoing a move is refused when a piece cut since would take back animation the move left behind", async () => {
  const f = await fixture(`      tl.from("#one", { x: 80, duration: 0.5 }, 4);
      tl.to("#one", { y: 9, duration: 0.5 }, 5.25);
      tl.to("#two", { opacity: 1, duration: 0.5 }, "+=0.5");`);
  try {
    const older = await f.edit(move("one", 6));
    await f.edit({
      type: "split",
      at: 156,
      clipIds: ["one"],
      ids: { one: ["end"] },
    });
    const standing = await f.source();
    expect(standing).toContain(`tl.to("#end", { y: 9, duration: 0.5 }, 5.25);`);
    expect(await f.step("undo", older)).toBe(409);
    expect(await f.source()).toBe(standing);
  } finally {
    await f.close();
  }
});
