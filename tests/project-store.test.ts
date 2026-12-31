import { expect, test } from "bun:test";
import { lintProject } from "@hyperframes/core/lint";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  AnnotationSchema,
  ProjectDocumentSchema,
  ProjectSchema,
  SourceSchema,
} from "../src/shared/project";
import { writeFileAtomically } from "../src/server/atomicWrite";
import { projectPath } from "../src/server/projects/path";
import { declaredFonts } from "../src/server/timeline/titles";
import { parseComposition } from "../src/server/timeline/composition";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test("a save that fails leaves the old file and nothing beside it", async () => {
  const fixture = await projectFixture();
  try {
    const folder = join(fixture.directory, "saves");
    const path = join(folder, "view.json");
    await mkdir(path, { recursive: true });
    await expect(writeFileAtomically(path, "new")).rejects.toThrow();
    expect(await readdir(folder)).toEqual(["view.json"]);
  } finally {
    await fixture.close();
  }
});

test("a folder removed after lookup refuses new files and history writes", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Removed folder" });
    await rm(project.path, { recursive: true });
    await expect(
      projectPath(project, "scenes/new.html", true),
    ).rejects.toMatchObject({ status: 404 });
    await expect(fixture.store.history(project)).rejects.toMatchObject({
      status: 404,
      message: "The project folder was not found.",
    });
    await expect(readdir(project.path)).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await fixture.close();
  }
});

test("new projects ship a valid, self-contained composition declaring four title fonts", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "A & B <cut>" });
    const source = await readFile(join(project.path, "index.html"), "utf8");
    expect(source).toContain("A &amp; B &lt;cut&gt;");
    // A new project starts with an empty timeline whose first clips set its length.
    expect(
      parseComposition(source, emptyTimelineSettings()).timeline,
    ).toMatchObject({ clips: [], duration: 0 });
    // The families titles may use are the ones the project declares, so Font offers these four.
    expect(declaredFonts(source).toSorted()).toEqual([
      "Fraunces",
      "Instrument Sans",
      "Martian Mono",
      "Oswald",
    ]);
    expect(
      await readFile(
        join(project.path, "assets/fonts/InstrumentSans-var.woff2"),
      ),
    ).toEqual(
      await readFile(
        new URL(
          "../src/client/fonts/InstrumentSans-var.woff2",
          import.meta.url,
        ),
      ),
    );
    // Every declared file is in the project, next to the licence that names its family.
    for (const [file, family] of [
      ["InstrumentSans", "Instrument Sans"],
      ["Oswald", "Oswald"],
      ["Fraunces", "Fraunces"],
      ["MartianMono", "Martian Mono"],
    ]) {
      expect(source).toContain(`src: url("assets/fonts/${file}-var.woff2")`);
      expect(
        (await readFile(join(project.path, `assets/fonts/${file}-var.woff2`)))
          .length,
      ).toBeGreaterThan(10_000);
      const license = await readFile(
        join(project.path, `assets/fonts/${file}-LICENSE.txt`),
        "utf8",
      );
      expect(license).toContain(`The ${family} Project Authors`);
      expect(license).toContain("SIL OPEN FONT LICENSE");
    }
    const lint = await lintProject(project.path);
    expect(lint.results.flatMap(({ result }) => result.findings)).toEqual([]);
    await fixture.store.importProject({ path: project.path });
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
  } finally {
    await fixture.close();
  }
});

test("projects list most recently edited first", async () => {
  const fixture = await projectFixture();
  try {
    const names = async () =>
      (await fixture.store.list()).map((project) => project.name);
    const older = await fixture.store.create({ name: "Older" });
    await Bun.sleep(5);
    await fixture.store.create({ name: "Newer" });
    expect(await names()).toEqual(["Newer", "Older"]);
    await Bun.sleep(5);
    const source = SourceSchema.parse(
      await (await fixture.request(`/projects/${older.id}/source`)).json(),
    );
    const edited = await fixture.request(
      `/projects/${older.id}/source`,
      "PUT",
      {
        path: "index.html",
        content: source.content.replace("Older", "Older, edited"),
        expectedVersion: source.version,
      },
    );
    expect(edited.status).toBe(200);
    expect(await names()).toEqual(["Older", "Newer"]);
  } finally {
    await fixture.close();
  }
});

test("source writes require the exact version and remain undoable", async () => {
  const fixture = await projectFixture();
  try {
    const project = ProjectSchema.parse(
      await (
        await fixture.request("/projects", "POST", { name: "A real project" })
      ).json(),
    );
    const original = SourceSchema.parse(
      await (await fixture.request(`/projects/${project.id}/source`)).json(),
    );
    const content = original.content.replace(
      "</main>",
      '<p id="note" class="clip" data-start="0" data-duration="1" data-track-index="0">A revised composition.</p></main>',
    );
    const saved = await fixture.request(
      `/projects/${project.id}/source`,
      "PUT",
      { content, expectedVersion: original.version },
    );
    expect(saved.status).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toContain(
      "A revised composition.",
    );
    const stale = await fixture.request(
      `/projects/${project.id}/source`,
      "PUT",
      { content: "stale", expectedVersion: original.version },
    );
    expect(stale.status).toBe(409);
    const undo = await fixture.request(
      `/projects/${project.id}/history/undo`,
      "POST",
    );
    expect(undo.status).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      original.content,
    );
    expect(
      (await fixture.request(`/projects/${project.id}/history/redo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      content,
    );
  } finally {
    await fixture.close();
  }
});

test("annotations persist with source history and metadata rejects stale replacement", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Review" });
    const response = await fixture.request(
      `/projects/${project.id}/annotations`,
      "POST",
      {
        kind: "drawing",
        compositionPath: "scenes/intro.html",
        body: "Move the title",
        time: 2,
        point: { x: 0.3, y: 0.4 },
        strokes: [
          {
            points: [
              { x: 0.2, y: 0.3 },
              { x: 0.4, y: 0.5 },
            ],
          },
        ],
      },
    );
    expect(response.status).toBe(201);
    const annotation = AnnotationSchema.parse(await response.json());
    const document = await fixture.store.document(project);
    expect(document.annotations[0]?.id).toBe(annotation.id);
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect((await fixture.store.document(project)).annotations).toHaveLength(0);
    expect(
      (await fixture.request(`/projects/${project.id}/history/redo`, "POST"))
        .status,
    ).toBe(200);
    expect((await fixture.store.document(project)).annotations).toHaveLength(1);
    const updated = AnnotationSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/annotations/${annotation.id}`,
          "PATCH",
          { body: "Move the title left" },
        )
      ).json(),
    );
    expect(updated.body).toBe("Move the title left");
    expect(updated.kind).toBe("drawing");
    expect(updated.compositionPath).toBe("scenes/intro.html");
    expect(updated.strokes[0]?.points).toHaveLength(2);
    const read = await fixture.store.document(project);
    const external = { ...read, annotations: [] };
    await writeFile(
      join(project.path, "cutroom.json"),
      JSON.stringify(external),
    );
    await expect(fixture.store.writeDocument(project, read)).rejects.toThrow(
      "changed outside",
    );
    expect(
      ProjectDocumentSchema.parse(
        JSON.parse(await readFile(join(project.path, "cutroom.json"), "utf8")),
      ).annotations,
    ).toHaveLength(0);
  } finally {
    await fixture.close();
  }
});

test("project APIs reject traversal and symlinks outside the registered folder", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Path boundary" });
    await writeFile(
      join(fixture.directory, "outside.txt"),
      "private test content",
    );
    await symlink(
      join(fixture.directory, "outside.txt"),
      join(project.path, "linked.txt"),
    );
    expect(
      (
        await fixture.request(
          `/projects/${project.id}/source?path=${encodeURIComponent("../outside.txt")}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (await fixture.request(`/projects/${project.id}/source?path=linked.txt`))
        .status,
    ).toBe(403);
    expect(
      (
        await fixture.request(
          `/projects/${project.id}/source?path=missing.html`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fixture.request("/projects/import", "POST", {
          path: project.path,
        })
      ).status,
    ).toBe(200);
    expect(await fixture.store.list()).toHaveLength(1);
    await unlink(join(project.path, "cutroom.json"));
    await symlink(
      join(fixture.directory, "outside.txt"),
      join(project.path, "cutroom.json"),
    );
    expect(
      (await fixture.request(`/projects/${project.id}/document`)).status,
    ).toBe(403);
  } finally {
    await fixture.close();
  }
});

test("project shutdown drains admitted edits and refuses new mutations", async () => {
  const fixture = await projectFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const project = await fixture.store.create({ name: "Shutdown ordering" });
    const saving = fixture.store.mutate(project, "Finish note", async () => {
      entered();
      await gate;
      const document = await fixture.store.document(project);
      document.annotations.push(
        AnnotationSchema.parse({
          id: "saved",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          kind: "comment",
          body: "Persist before shutdown",
          time: 0,
        }),
      );
      await fixture.store.writeDocument(project, document);
    });
    await started;
    const closing = fixture.store.close();
    await expect(
      fixture.store.mutate(project, "Too late", async () => {}),
    ).rejects.toThrow("shutting down");
    release();
    await saving;
    await closing;
    expect((await fixture.store.document(project)).annotations[0]?.body).toBe(
      "Persist before shutdown",
    );
  } finally {
    release();
    await fixture.close();
  }
});

test("alternating projects keeps unchanged script words and picks up external corrections", async () => {
  const { store, close } = await projectFixture();
  try {
    const interview = await store.create({ name: "Interview" });
    const trailer = await store.create({ name: "Trailer" });
    const save = (path: string, text: string) =>
      writeFile(
        join(path, "cutroom.json"),
        JSON.stringify({
          schemaVersion: 2,
          annotations: [],
          timelines: {},
          transcripts: [
            {
              id: "mic",
              mediaPath: "mic.wav",
              sourceFile: "index.html",
              language: "en",
              createdAt: "2026-01-01",
              words: [{ id: "first", text, start: 0, end: 1 }],
            },
          ],
        }),
      );
    await save(interview.path, "Blue");
    await save(trailer.path, "Gold");
    const original = (await store.document(interview)).transcripts[0]!;
    original.language = "fr";
    await store.document(trailer);
    const again = (await store.document(interview)).transcripts[0]!;
    expect(again.language).toBe("en");
    // Script versions and laid-out captions are keyed by the immutable word list.
    expect(again.words).toBe(original.words);
    await save(interview.path, "Teal");
    expect(
      (await store.document(interview)).transcripts[0]?.words[0]?.text,
    ).toBe("Teal");
    expect((await store.document(trailer)).transcripts[0]?.words[0]?.text).toBe(
      "Gold",
    );
  } finally {
    await close();
  }
});

test("last edited uses the newest composition or document mtime, not registry activity", async () => {
  const f = await projectFixture();
  try {
    const p = await f.store.create({ name: "File dates" });
    const html = join(p.path, "index.html");
    const document = join(p.path, "cutroom.json");
    await utimes(html, new Date("2024-01-01"), new Date("2024-01-01"));
    await utimes(
      join(p.path, "assets/vendor/gsap.min.js"),
      new Date("2024-01-01"),
      new Date("2024-01-01"),
    );
    await utimes(document, new Date("2024-02-01"), new Date("2024-02-01"));
    expect((await f.store.list())[0]?.updatedAt).toBe(
      "2024-02-01T00:00:00.000Z",
    );
    await utimes(html, new Date("2024-03-01"), new Date("2024-03-01"));
    expect((await f.store.list())[0]?.updatedAt).toBe(
      "2024-03-01T00:00:00.000Z",
    );
    await unlink(document);
    expect((await f.store.list())[0]?.updatedAt).toBe(
      "2024-03-01T00:00:00.000Z",
    );
  } finally {
    await f.close();
  }
});

test("a cutroom.json written with a wrong value says where it is", async () => {
  const f = await projectFixture();
  try {
    const p = await f.store.create({ name: "Hand written" });
    const path = join(p.path, "cutroom.json");
    const document = await f.store.document(p);
    await writeFile(
      path,
      JSON.stringify({
        ...document,
        timelines: {
          "index.html": { ...emptyTimelineSettings(), range: null },
        },
      }),
    );
    await expect(f.store.document(p)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('timelines["index.html"].range'),
    });
  } finally {
    await f.close();
  }
});
