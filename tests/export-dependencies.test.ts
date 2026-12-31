import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportDependencies } from "../src/server/hyperframes/previewTiming";

/** Which of these files, written again one at a time, count as a change to the export of `page`. */
async function changing(page: string, files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "export-dependencies-"));
  try {
    const write = async (path: string, content: string) => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    };
    for (const [path, content] of Object.entries(files))
      await write(path, content);
    const read = () => exportDependencies(dir, "index.html", page);
    const changed: string[] = [];
    for (const [path, content] of Object.entries(files)) {
      const before = await read();
      await write(path, `${content} `);
      if ((await read()) !== before) changed.push(path);
    }
    return changed;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an export depends on the files its timeline names, and the ones those name", async () => {
  const used = {
    "assets/my talk.mp4": "video",
    "assets/a&b.png": "image",
    "assets/wide.png": "image",
    "luts/warm.cube": "lut",
    "compositions/scene.html": `<link rel="stylesheet" href="../styles/scene.css">`,
    "styles/scene.css": `@font-face{src:url(../fonts/Title.woff2)}`,
    "fonts/Title.woff2": "font",
  };
  expect(
    await changing(
      `<video src="assets/my%20talk.mp4" data-color-grading="{&quot;lut&quot;:{&quot;src&quot;:&quot;luts/warm.cube&quot;}}"></video>
      <img src="assets/a&amp;b.png" srcset="assets/small.png 1x, assets/wide.png 2x">
      <div data-composition-src="compositions/scene.html"></div>`,
      {
        ...used,
        "assets/unused.mp4": "video",
        "production/notes.md": "notes",
        "production/backup.html": `<img src="old.png">`,
        "short.html": `<video src="assets/unused.mp4"></video>`,
      },
    ),
  ).toEqual(Object.keys(used));
});

test("an export depends on every file a script could mean by a name it puts together", async () => {
  const files = {
    "assets/frames/shot-1.png": "image",
    "assets/other.png": "image",
    "cover-1.png": "image",
    "notes.md": "notes",
  };
  expect(
    await changing(
      "<script>load(`assets/frames/shot-${n}.png`)</script>",
      files,
    ),
  ).toEqual(["assets/frames/shot-1.png"]);
  expect(
    await changing(`<script>load("cover-" + n + ".png")</script>`, files),
  ).toEqual(["cover-1.png"]);
  expect(
    await changing("<script>load(`${folder}/${name}`)</script>", files),
  ).toEqual(["assets/frames/shot-1.png", "assets/other.png", "cover-1.png"]);
});
