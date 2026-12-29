import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileContentVersion } from "@hyperframes/studio-server";
import { onFileOverwritten } from "@hyperframes/studio-server/history-host";
import { takeHistoryOwnership } from "../src/server/history/ownerLock";
import { externalHistoryCredential } from "../src/server/projects/historyActor";
import { AGENT_HEADER } from "../src/shared/review";
import { projectFixture } from "./project-fixture";

test("a project created under a linked projects directory records edits and new files in Undo", async () => {
  const { store, directory, request, close } = await projectFixture();
  try {
    const disk = join(directory, "media");
    renameSync(store.projectsDir, disk);
    symlinkSync(disk, store.projectsDir, "junction");
    const project = await store.create({ name: "Linked" });
    const base = `/projects/${project.id}`;
    const drawing = await request(`${base}/annotations`, "POST", {
      kind: "drawing",
      compositionPath: "index.html",
      body: "Move this",
      time: 1,
      point: { x: 0, y: 0 },
      strokes: [
        {
          points: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
        },
      ],
    });
    expect(drawing.status).toBe(201);
    expect((await store.document(project)).annotations).toHaveLength(1);
    const created = await request(`${base}/timelines`, "POST", { name: "New" });
    expect(created.status).toBe(201);
    const timeline = join(project.path, "New.html");
    expect(existsSync(timeline)).toBe(true);
    const undo = await request(`${base}/history/undo`, "POST", {});
    expect(undo.status).toBe(200);
    expect(existsSync(timeline)).toBe(false);
    expect((await store.document(project)).annotations).toHaveLength(1);
  } finally {
    await close();
  }
});

async function projects() {
  const fixture = await projectFixture();
  const path = join(fixture.directory, "original");
  const moved = join(fixture.directory, "moved");
  const file = join(path, "index.html");
  mkdirSync(path);
  writeFileSync(file, "original");
  const project = await fixture.store.importProject({ path });
  const replace = (text = "replacement") => {
    renameSync(path, moved);
    mkdirSync(path);
    writeFileSync(file, text);
  };
  const sources = () =>
    [moved, path].map((dir) => readFileSync(join(dir, "index.html"), "utf8"));
  return { ...fixture, project, moved, replace, sources };
}

test("a sweep interrupted by replacement never files the new project's bytes as old history blobs", async () => {
  const { store, project, replace, moved, close } = await projects();
  try {
    const small = "replacement text";
    const large = "x".repeat(70_000);
    const write = (name: string, text: string) =>
      writeFileSync(join(project.path, name), text);
    const history = await store.history(project);
    const turn = await history.beginWindow(
      { kind: "person", name: "You" },
      "Edit",
      {
        accepts: () => {
          replace();
          write("small.css", small);
          write("large.css", large);
          return true;
        },
      },
    );
    write("index.html", "saved");
    write("small.css", "old");
    write("large.css", "old");
    await turn.close();
    expect(history.replacedAtPath()).toBe(true);
    await store.history(project);
    const original = await store.historyForDir(moved);
    expect(original?.projectId).toBe(history.projectId);
    for (const content of ["replacement", small, large]) {
      const hash = createHash("sha256").update(content).digest("hex");
      await expect(original!.readBlob(hash)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  } finally {
    await close();
  }
});

test("an Undo already requested cannot undo a new project at the same path", async () => {
  const { app, project, replace, sources, request, close } = await projects();
  try {
    const base = `/projects/${project.id}`;
    // Leave Undo reading its request while a fresh lookup edits the new folder.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          replace();
          const saved = await request(`${base}/source`, "PUT", {
            expectedVersion: fileContentVersion("replacement"),
            content: "replacement edited",
          });
          expect(saved.status).toBe(200);
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const stale = await app.request(`/api/cutroom${base}/history/undo`, {
      method: "POST",
      body,
    });
    expect(stale.status).toBe(409);
    expect(sources()).toEqual(["original", "replacement edited"]);
    expect((await request(`${base}/history/undo`, "POST", {})).status).toBe(
      200,
    );
    expect(sources()).toEqual(["original", "replacement"]);
  } finally {
    await close();
  }
});

test("a waiting review cannot list notes added to a replacement folder", async () => {
  const { store, request, review, project, replace, close } = await projects();
  try {
    const first = await store.get(project.id);
    replace();
    const note = await request(`/projects/${project.id}/review`, "POST", {
      body: "Note from the second project",
    });
    expect(note.ok).toBe(true);
    const current = await store.get(project.id);
    expect(await review.list(current)).toHaveLength(1);
    await expect(review.list(first)).rejects.toMatchObject({ status: 409 });
  } finally {
    await close();
  }
});

test("a queued save cannot edit an identical file in a replacement folder", async () => {
  const { store, request, project, replace, sources, close } = await projects();
  try {
    const mutate = store.mutateWithEntry;
    store.mutateWithEntry = (project, label, work, ...rest) =>
      mutate(
        project,
        label,
        (bound) => {
          replace("original");
          return work(bound);
        },
        ...rest,
      );
    const response = await request(`/projects/${project.id}/source`, "PUT", {
      expectedVersion: fileContentVersion("original"),
      content: "stale",
    });
    expect(response.status).toBe(409);
    expect(sources()).toEqual(["original", "original"]);
  } finally {
    await close();
  }
});

test("a duplicate interrupted while opening its edit cannot copy the replacement into either project", async () => {
  const { store, request, project, moved, replace, close } = await projects();
  try {
    const history = await store.history(project);
    const begin = history.beginWindow;
    history.beginWindow = async (...args) => {
      const window = await begin(...args);
      replace();
      return window;
    };
    const response = await request(
      `/projects/${project.id}/timelines/duplicate`,
      "POST",
      { name: "Copy" },
    );
    expect(response.status).toBe(409);
    for (const dir of [project.path, moved])
      expect(existsSync(join(dir, "Copy.html"))).toBe(false);
    expect((await store.history(project)).list()).toEqual([]);
    const original = await store.historyForDir(moved);
    expect(original?.list()).toEqual([]);
    const hash = createHash("sha256").update("replacement").digest("hex");
    await expect(original!.readBlob(hash)).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await close();
  }
});

test.skipIf(process.platform !== "linux")(
  "a failed batch rolls back only the original folder after a swap",
  async () => {
    const { store, project, replace, moved, sources, close } = await projects();
    const first = join(project.path, "index.html");
    const second = join(project.path, "second.css");
    writeFileSync(second, "before");
    const stop = onFileOverwritten((path) => {
      if (path !== first) return;
      stop();
      replace("published");
      writeFileSync(join(moved, "second.css"), "outside");
      writeFileSync(second, "foreign");
    });
    try {
      const batch = store.mutate(project, "Edit two files", async () => {
        store.writeFiles(project, [
          {
            sourceFile: "index.html",
            absPath: first,
            before: "original",
            after: "published",
          },
          {
            sourceFile: "second.css",
            absPath: second,
            before: "before",
            after: "edited",
          },
        ]);
      });
      await expect(batch).rejects.toMatchObject({ status: 409 });
      expect(sources()).toEqual(["original", "published"]);
      expect(readFileSync(second, "utf8")).toBe("foreign");
      expect(readFileSync(join(moved, "second.css"), "utf8")).toBe("outside");
    } finally {
      stop();
      await close();
    }
  },
);

test("a moved project keeps agent Undo when its folder is replaced during a source save", async () => {
  const { store, app, request, project, replace, moved, sources, close } =
    await projects();
  try {
    const original = await store.history(project);
    const write = store.writeFiles;
    store.writeFiles = (...args) => {
      write(...args);
      store.writeFiles = write;
      replace();
    };
    const token = externalHistoryCredential();
    const agent = (id: string, endpoint: string, body: unknown) =>
      app.request(`/api/cutroom/projects/${id}/${endpoint}`, {
        method: endpoint === "source" ? "PUT" : "POST",
        headers: { "content-type": "application/json", [AGENT_HEADER]: token },
        body: JSON.stringify(body),
      });
    const saved = await agent(project.id, "source", {
      expectedVersion: fileContentVersion("original"),
      content: "saved",
    });
    expect(saved.status).toBe(409);
    expect(sources()).toEqual(["saved", "replacement"]);
    const other = await store.history(project);
    expect(other.projectId).not.toBe(original.projectId);
    expect(other.list()).toEqual([]);
    const relocated = await store.importProject({ path: moved });
    const ledger = await store.history(relocated);
    expect(ledger.projectId).toBe(original.projectId);
    const entries = ledger.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.who.kind).toBe("agent");
    const base = `/projects/${project.id}`;
    const stale = await request(`${base}/history/undo`, "POST", {
      entryId: entries[0]!.id,
    });
    expect(stale.status).toBe(409);
    const edit = await request(`${base}/source`, "PUT", {
      expectedVersion: fileContentVersion("replacement"),
      content: "another edit",
    });
    expect(edit.status).toBe(200);
    expect((await agent(relocated.id, "history/undo", {})).status).toBe(200);
    expect(sources()).toEqual(["original", "another edit"]);
    expect((await request(`${base}/history/undo`, "POST", {})).status).toBe(
      200,
    );
    expect(sources()).toEqual(["original", "replacement"]);
  } finally {
    await close();
  }
});

test.each(["moved project", "replacement"])(
  "Undo works in a moved project and its replacement when the %s is opened first",
  async (first) => {
    const { store, directory, request, project, moved, replace, ...rest } =
      await projects();
    try {
      const path = join(directory, "unrelated");
      mkdirSync(path);
      writeFileSync(join(path, "index.html"), "unrelated");
      const unrelated = await store.history(
        await store.importProject({ path }),
      );
      const save = async (id: string, from: string, content: string) => {
        const saved = await request(`/projects/${id}/source`, "PUT", {
          expectedVersion: fileContentVersion(from),
          content,
        });
        expect(saved.status).toBe(200);
      };
      const undo = async (id: string) =>
        (await request(`/projects/${id}/history/undo`, "POST", {})).status;
      await save(project.id, "original", "saved");
      replace();
      if (first === "replacement")
        await save(project.id, "replacement", "edited");
      const relocated = await store.importProject({ path: moved });
      expect(await undo(relocated.id)).toBe(200);
      if (first === "moved project")
        await save(project.id, "replacement", "edited");
      expect(rest.sources()).toEqual(["original", "edited"]);
      expect(await undo(project.id)).toBe(200);
      expect(rest.sources()).toEqual(["original", "replacement"]);
      expect(await store.historyForDir(path)).toBe(unrelated);
      await unrelated.checkpoint();
    } finally {
      await rest.close();
    }
  },
);

test("a history update waiting for the video state lock leaves the replacement's state intact", async () => {
  const { store, project, directory, moved, close } = await projects();
  try {
    const other = join(directory, "other");
    mkdirSync(other);
    writeFileSync(join(other, "index.html"), "replacement");
    await (await store.historyForDir(other))!.close();
    const before = readFileSync(
      join(other, ".hyperframes/video-state.json"),
      "utf8",
    );
    const history = await store.history(project);
    const dir = join(project.path, ".hyperframes");
    const release = await takeHistoryOwnership(
      join(dir, "video-state-lock"),
      0,
    );
    try {
      const committed = Promise.withResolvers<void>();
      history.onEntry(() => committed.resolve());
      writeFileSync(join(project.path, "index.html"), "saved");
      const checkpoint = history.checkpoint();
      await committed.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      renameSync(project.path, moved);
      renameSync(other, project.path);
      await checkpoint;
      expect(readFileSync(join(dir, "video-state.json"), "utf8")).toBe(before);
    } finally {
      release();
    }
  } finally {
    await close();
  }
});
