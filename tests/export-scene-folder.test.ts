import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const compile = async (dir: string) => {
  const script = join(dir, "compile.mjs");
  await writeFile(
    script,
    `import { registerRenderIsolation } from ${JSON.stringify(join(import.meta.dir, "../src/server/hyperframes/renderIsolation.ts"))};
const [dir] = process.argv.slice(2);
registerRenderIsolation({ dir });
const { compileForRender } = await import(${JSON.stringify(import.meta.resolve("@hyperframes/producer"))});
try {
  const { html } = await compileForRender(dir, dir + "/index.html", dir + "/downloads", { entryFile: "index.html" });
  console.log(JSON.stringify({ html }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`,
  );
  const child = Bun.spawn(
    ["node", "--experimental-strip-types", script, join(dir, "project")],
    { cwd: import.meta.dir, stdout: "pipe", stderr: "ignore" },
  );
  const lines = (await new Response(child.stdout).text()).trim().split("\n");
  await child.exited;
  return JSON.parse(lines.at(-1)!) as { html?: string; error?: string };
};

test("export plays a scene named from its mounting scene's folder, as the timeline inserts it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-scene-folder-"));
  const project = join(dir, "project");
  try {
    await mkdir(join(project, "my scenes"), { recursive: true });
    await writeFile(
      join(project, "index.html"),
      `<main data-composition-id="main" data-width="320" data-height="180" data-duration="2"><div id="outer-host" data-composition-id="outer" data-composition-src="my%20scenes/outer.html" data-start="0" data-duration="2" data-track-index="0"></div></main>`,
    );
    const outer = `<main data-composition-id="outer" data-width="320" data-height="180" data-duration="2"><div id="inner-host" class="clip" data-composition-id="inner" data-composition-src="my inner.html" data-start="0" data-duration="2" data-track-index="0"></div></main>`;
    await writeFile(join(project, "my scenes", "outer.html"), outer);
    await writeFile(
      join(project, "my scenes", "my inner.html"),
      `<main data-composition-id="inner" data-width="320" data-height="180" data-duration="2"><p id="sibling-scene">sibling</p></main>`,
    );

    expect((await compile(dir)).html).toContain('id="sibling-scene"');
    expect(
      await readFile(join(project, "my scenes", "outer.html"), "utf8"),
    ).toBe(outer);

    await rm(join(project, "my scenes", "my inner.html"));
    expect((await compile(dir)).error).toContain(
      "my inner.html: the file does not exist",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("export plays the literal %20 file a sibling reference names, not the file with a space", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-scene-folder-"));
  const project = join(dir, "project");
  const scene = (mark: string) =>
    `<main data-composition-id="inner" data-width="320" data-height="180" data-duration="2"><p id="${mark}">${mark}</p></main>`;
  try {
    await mkdir(join(project, "scenes"), { recursive: true });
    await writeFile(
      join(project, "index.html"),
      `<main data-composition-id="main" data-width="320" data-height="180" data-duration="2"><div id="outer-host" data-composition-id="outer" data-composition-src="scenes/outer.html" data-start="0" data-duration="2" data-track-index="0"></div></main>`,
    );
    await writeFile(
      join(project, "scenes", "outer.html"),
      `<main data-composition-id="outer" data-width="320" data-height="180" data-duration="2"><div id="inner-host" class="clip" data-composition-id="inner" data-composition-src="a%2520b.html" data-start="0" data-duration="2" data-track-index="0"></div></main>`,
    );
    await writeFile(join(project, "scenes", "a%20b.html"), scene("percent"));
    await writeFile(join(project, "scenes", "a b.html"), scene("space"));

    const { html } = await compile(dir);
    expect(html).toContain('id="percent"');
    expect(html).not.toContain('id="space"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("export gives each piece of razored captions only the lines it shows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-razored-captions-"));
  const project = join(dir, "project");
  try {
    await mkdir(project);
    const line = (id: number, start: number) =>
      `<div id="captions-line-${id}" class="caption-group clip" data-start="${start}" data-duration="1" style="--l:1s"><span class="caption-word">Line ${id}</span></div>`;
    await writeFile(
      join(project, "captions.html"),
      `<template><div data-composition-id="captions" data-width="320" data-height="180" data-duration="4" data-cutroom-captions="1"><div class="caption-stage">${line(1, 0)}\n${line(2, 1.5)}\n${line(3, 3)}</div></div></template>`,
    );
    const piece = (id: string, start: number) =>
      `<div id="${id}" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-start="${start}" data-duration="2" data-playback-start="${start}" data-track-index="0"></div>`;
    await writeFile(
      join(project, "index.html"),
      `<main data-composition-id="main" data-width="320" data-height="180" data-duration="4">${piece("one", 0)}${piece("two", 2)}</main>`,
    );
    expect((await compile(dir)).html!.match(/Line \d/g)).toEqual([
      "Line 1",
      "Line 2",
      "Line 2",
      "Line 3",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
