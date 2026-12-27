import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const page = (text: string) => `<!doctype html>
<html><head><meta charset="iso-8859-1"></head><body>
<div id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="10" data-start="0">
<h1 id="title" class="clip" data-start="0" data-duration="4" data-track-index="1">${text}</h1>
</div></body></html>
`;

async function openPage(bytes: Buffer) {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const path = join(fixture.directory, "projects", "letters");
  await mkdir(path, { recursive: true });
  const index = join(path, "index.html");
  await writeFile(index, bytes);
  const { id } = await (
    await fixture.request("/projects/import", "POST", { path })
  ).json();
  const view = await (await fixture.request(`/projects/${id}/timeline`)).json();
  const trim = () =>
    fixture.request(`/projects/${id}/commands`, "POST", {
      expectedRevision: view.revision,
      commands: [{ type: "trim", clipId: "title", edge: "end", to: 90 }],
    });
  return { fixture, id, index, trim };
}

test("a page that is not UTF-8 keeps its letters: edits and copies are refused with the way out", async () => {
  const bytes = Buffer.from(page("Café à la crème"), "latin1");
  const { fixture, id, index, trim } = await openPage(bytes);
  try {
    const refusal = {
      error:
        "index.html is not saved as UTF-8, so editing it here would damage its accented letters. Save it as UTF-8 in a text editor, then try again.",
    };
    const trimmed = await trim();
    expect(trimmed.status).toBe(422);
    expect(await trimmed.json()).toEqual(refusal);
    const copied = await fixture.request(
      `/projects/${id}/timelines/duplicate`,
      "POST",
      { composition: "index.html" },
    );
    expect(copied.status).toBe(422);
    expect(await copied.json()).toEqual(refusal);
    expect((await readFile(index)).equals(bytes)).toBe(true);
    expect(
      (await readdir(join(index, ".."))).filter((file) =>
        file.endsWith(".html"),
      ),
    ).toEqual(["index.html"]);
  } finally {
    await fixture.close();
  }
});

test("a UTF-8 page that already holds a replacement character can still be edited", async () => {
  const { fixture, index, trim } = await openPage(
    Buffer.from(page("Café \uFFFD")),
  );
  try {
    expect((await trim()).status).toBe(200);
    const saved = await readFile(index, "utf8");
    expect(saved).toContain("Café \uFFFD");
    expect(saved).toContain('data-duration="3"');
  } finally {
    await fixture.close();
  }
});
