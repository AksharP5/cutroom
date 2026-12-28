import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ExportDestinationSchema,
  ExportStartSchema,
  compositionExportName,
  exportFilename,
} from "../src/shared/export";
import {
  nextExportName,
  sidecarNames,
} from "../src/server/hyperframes/exportName";
import { projectFixture } from "./project-fixture";

test("export defaults read the chosen folder, fill numbering gaps and never reserve a file", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Cut" });
    const defaults = async (directory?: string) => {
      const query = new URLSearchParams({ filename: "Cut.mp4" });
      if (directory) query.set("directory", directory);
      const response = await fixture.request(
        `/projects/${project.id}/export-defaults?${query}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return ExportDestinationSchema.parse(await response.json());
    };
    const initial = await defaults();
    expect(initial).toEqual({
      directory: join(project.path, "renders"),
      filename: "Cut.mp4",
    });
    expect(existsSync(initial.directory)).toBe(false);
    await mkdir(initial.directory, { recursive: true });
    await writeFile(join(initial.directory, "Cut.mp4"), "first export");
    expect((await defaults()).filename).toBe("Cut 2.mp4");
    // A directory or a dangling link takes a name just as surely as a regular file.
    await mkdir(join(initial.directory, "Cut 2.mp4"));
    await symlink("missing", join(initial.directory, "Cut 4.mp4"));
    expect((await defaults()).filename).toBe("Cut 3.mp4");
    // On a Mac or Windows disk, a name in other capitals is the same file.
    expect(await nextExportName(initial.directory, "CUT.mp4")).toBe(
      "CUT 3.mp4",
    );
    expect(existsSync(join(initial.directory, "Cut 3.mp4"))).toBe(false);

    const chosen = join(fixture.directory, "chosen");
    await mkdir(chosen);
    expect((await defaults(chosen)).filename).toBe("Cut.mp4");
    await writeFile(join(chosen, "Cut.mp4"), "another export");
    expect((await defaults(chosen)).filename).toBe("Cut 2.mp4");
    const camera = exportFilename("収録".repeat(50), "mp4", "camera");
    await writeFile(join(chosen, camera), "first angle");
    const second = await nextExportName(chosen, camera);
    expect(second).toEndWith(" camera 2.mp4");
    await writeFile(join(chosen, second), "second angle", { flag: "wx" });

    const invalid = await fixture.request(
      `/projects/${project.id}/export-defaults?filename=Cut.mp4&directory=relative`,
    );
    expect(invalid.status).toBe(400);
  } finally {
    await fixture.close();
  }
});

test("keep accents intact and leave space for chapters and sound stems", () => {
  const title = "a".repeat(195);
  expect(exportFilename(title + "e\u0301")).toBe(title + ".mp4");
  const name = "音".repeat(83);
  const { chapters, stems } = sidecarNames(name + ".mp4", {
    chapters: true,
    stems: true,
  });
  expect(chapters).toEndWith(".chapters.txt");
  expect(stems[0]?.filename).toEndWith(" dialogue.wav");
  for (const file of [chapters!, ...stems.map((stem) => stem.filename)])
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
});

test("a timeline is exported under the project's name once, even when it is named after the project", () => {
  expect(compositionExportName("Interview", "index.html")).toBe("Interview");
  expect(compositionExportName("Interview", "Cut v2.html")).toBe(
    "Interview Cut v2",
  );
  expect(compositionExportName("Interview", "Interview copy.html")).toBe(
    "Interview copy",
  );
  expect(compositionExportName("GT", "GTA intro.html")).toBe("GT GTA intro");
  expect(
    compositionExportName("Interview", "compositions/lower-third.html"),
  ).toBe("Interview lower-third");
});

test("a Resolve export takes a plain folder name and a video export keeps its extension", () => {
  const accepts = (format: string, filename: string) =>
    ExportStartSchema.safeParse({ format, filename }).success;
  for (const name of ["review9-resolve", "Night shoot v2", "x.mp4"])
    expect(accepts("resolve", name)).toBe(true);
  for (const name of [
    ".",
    "..",
    "../out",
    "a/b",
    "a\\b",
    ".hidden",
    "trailing.",
    "tab\tname",
  ])
    expect(accepts("resolve", name)).toBe(false);
  expect(
    ExportStartSchema.parse({ format: "resolve", filename: " cut " }).filename,
  ).toBe("cut");

  expect(accepts("mp4", "音".repeat(83) + ".mp4")).toBe(true);
  expect(accepts("mp4", "音".repeat(84) + ".mp4")).toBe(false);
  expect(accepts("resolve", "音".repeat(86))).toBe(false);
  expect(accepts("mp4", "Cut.mp4")).toBe(true);
  expect(accepts("gif", "Cut.GIF")).toBe(true);
  for (const name of ["review9-resolve", "../Cut.mp4", "a/Cut.mov", "Cut.mkv"])
    expect(accepts("mp4", name)).toBe(false);
  expect(
    ExportStartSchema.safeParse({ filename: "review9-resolve" }).success,
  ).toBe(false);
});
