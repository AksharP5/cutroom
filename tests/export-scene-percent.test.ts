import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileForRender } from "@hyperframes/producer";

const scene = (id: string, body = "") =>
  `<main data-composition-id="inner" data-width="320" data-height="180" data-duration="2"><p id="${id}">${id}</p>${body}</main>`;
const mount = (src: string) =>
  `<main data-composition-id="main" data-width="320" data-height="180" data-duration="2"><div id="host" data-composition-id="inner" data-composition-src="${src}" data-start="0" data-duration="2" data-track-index="0"></div></main>`;

test("export plays the scene whose file name holds a literal %20, as the timeline writes it and preview plays it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-scene-percent-"));
  const project = join(dir, "project");
  const compile = async (src: string) => {
    const index = mount(src);
    await writeFile(join(project, "index.html"), index);
    const { html } = await compileForRender(
      project,
      join(project, "index.html"),
      join(dir, "downloads"),
      { entryFile: "index.html" },
    );
    expect(await readFile(join(project, "index.html"), "utf8")).toBe(index);
    return html;
  };
  try {
    await mkdir(join(project, "scenes"), { recursive: true });
    await writeFile(join(project, "scenes", "a%20b.html"), scene("literal"));
    await writeFile(join(project, "scenes", "a b.html"), scene("spaced"));
    await writeFile(join(project, "scenes", `q"x.html`), scene("quoted"));
    await writeFile(join(project, "scenes", "50%20#x.html"), scene("hashed"));
    await mkdir(join(project, "d%20x"));
    await writeFile(
      join(project, "d%20x", "s.html"),
      scene("folder", '<img id="pic" src="img.png">'),
    );
    await writeFile(join(project, "d%20x", "img.png"), "scene");
    await writeFile(join(project, "img.png"), "root");
    await mkdir(join(project, "%2e%2e"));
    await writeFile(join(project, "%2e%2e", "out.html"), scene("dotted"));

    const literal = await compile("scenes/a%2520b.html");
    expect(literal).toContain('id="literal"');
    expect(literal).not.toContain('id="spaced"');
    expect(await compile("/scenes/a%20b.html")).toContain('id="spaced"');
    expect(await compile("scenes/q%22x.html")).toContain('id="quoted"');
    expect(await compile("scenes/50%2520%23x.html")).toContain('id="hashed"');
    expect(await compile("d%2520x/s.html")).toMatch(
      /<img[^>]* id="pic" src="d%2520x\/img\.png">/,
    );
    await expect(compile("%2e%2e/out.html")).rejects.toThrow(
      "%2e%2e/out.html: it is outside the project folder",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
