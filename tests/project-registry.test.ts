import { expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { fileContentVersion } from "@hyperframes/studio-server";
import { createApp } from "../src/server/app";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createProjectStore } from "../src/server/projects/store";
import { externalHistoryCredential } from "../src/server/projects/historyActor";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { projectFixture } from "./project-fixture";
import { addStarterClips } from "./starter-clips";

const HistorySchema = z.object({
  entries: z.array(z.object({ id: z.string(), label: z.string() })),
});

test("a failed registration stays off Home and two agents can retry the same folder", async () => {
  const fixture = await projectFixture();
  try {
    const { store, directory } = fixture;
    const path = join(directory, "Footage");
    await mkdir(path);
    await Bun.write(join(path, "index.html"), "<main>Episode</main>");
    const registry = join(store.dataDir, "projects.json");
    await mkdir(registry);
    const failures = await Promise.allSettled([
      store.importProject({ path }),
      store.importProject({ path }),
      store.create({ name: "Unsaved" }),
    ]);
    expect(failures.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(await store.list()).toEqual([]);

    await rm(registry, { recursive: true });
    const [first, second] = await Promise.all([
      store.importProject({ path }),
      store.importProject({ path }),
    ]);
    expect(second.id).toBe(first.id);
    await store.close();
    const reopened = await createProjectStore({ dataDir: store.dataDir });
    try {
      expect(await reopened.list()).toMatchObject([{ id: first.id, path }]);
    } finally {
      await reopened.close();
    }
  } finally {
    await fixture.close();
  }
});

test("opening a new folder as soon as its composition appears uses the creator's project ID", async () => {
  const { store, close } = await projectFixture();
  try {
    const creating = store.create({ name: "Interview" });
    const open = async () => {
      while (Bun.peek.status(creating) === "pending") {
        const [folder] = await readdir(store.projectsDir);
        if (!folder) continue;
        const path = join(store.projectsDir, folder);
        if (await Bun.file(join(path, "index.html")).exists())
          return store.importProject({ path });
      }
      return store.importProject({ path: (await creating).path });
    };
    const [created, opened] = await Promise.all([creating, open()]);
    expect(opened.id).toBe(created.id);
  } finally {
    await close();
  }
});

test("the linked Projects folder and the drive cannot register the same project twice", async () => {
  const { store, directory, close } = await projectFixture();
  try {
    const first = await store.create({ name: "Interview" });
    const drive = join(directory, "Video drive");
    await rename(store.projectsDir, drive);
    await symlink(drive, store.projectsDir, "junction");
    const second = await store.create({ name: "Interview" });

    for (const project of [first, second]) {
      const opened = await Promise.all(
        [store.projectsDir, drive].map((root) =>
          store.importProject({ path: join(root, basename(project.path)) }),
        ),
      );
      expect(opened.map(({ id }) => id)).toEqual([project.id, project.id]);
    }
    expect(store.registered()).toHaveLength(2);

    await rename(second.path, join(directory, "Original"));
    await expect(store.relocate(second.id, first.path)).rejects.toMatchObject({
      status: 409,
    });
    await expect(store.get(second.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    await close();
  }
});

test("a queued edit cannot write through a removed project", async () => {
  const { store, close } = await projectFixture();
  try {
    const project = await store.create({ name: "Previous cut" });
    const source = join(project.path, "index.html");
    const original = await readFile(source, "utf8");
    const removing = store.remove(project.id, () => undefined);
    const late = store.mutate(project, "Late edit", () =>
      Bun.write(source, "Another edit"),
    );
    await expect(late).rejects.toMatchObject({ status: 404 });
    await removing;
    expect(await readFile(source, "utf8")).toBe(original);
    expect(await store.list()).toEqual([]);
  } finally {
    await close();
  }
});

test("a renamed project keeps its new name after a restart, in the same folder", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Rough cut" });
    await addStarterClips(project);
    for (const name of ["", "Bell\u0007", "Cut\nv2", "abc‮gpj.mp4"])
      expect(
        (await fixture.request(`/projects/${project.id}`, "PATCH", { name }))
          .status,
      ).toBe(400);
    const renamed = await fixture.request(`/projects/${project.id}`, "PATCH", {
      name: "  Final cut  ",
    });
    expect(renamed.status).toBe(200);
    expect(ProjectSchema.parse(await renamed.json())).toMatchObject({
      id: project.id,
      name: "Final cut",
      path: project.path,
    });
    await fixture.store.close();
    const restarted = await createProjectStore({
      dataDir: join(fixture.directory, "data"),
      projectsDir: join(fixture.directory, "projects"),
    });
    try {
      expect(await restarted.list()).toMatchObject([
        { id: project.id, name: "Final cut", path: project.path },
      ]);
    } finally {
      await restarted.close();
    }
  } finally {
    await fixture.close();
  }
});

test("removing a project keeps its folder and history, and importing the folder again restores the history", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Keep me" });
    await addStarterClips(project);
    const original = SourceSchema.parse(
      await (await fixture.request(`/projects/${project.id}/source`)).json(),
    );
    const content = original.content.replace(
      "Drop media in, or ask your agent to start.",
      "An edit worth keeping.",
    );
    expect(
      (
        await fixture.request(`/projects/${project.id}/source`, "PUT", {
          content,
          expectedVersion: original.version,
        })
      ).status,
    ).toBe(200);
    const before = HistorySchema.parse(
      await (await fixture.request(`/projects/${project.id}/history`)).json(),
    );
    expect(before.entries.length).toBeGreaterThan(0);
    const files = (await readdir(project.path)).toSorted();
    // Closing a history releases its owner lock; everything it recorded stays.
    const historyFiles = async () =>
      (
        await readdir(join(fixture.directory, "data", "history"), {
          recursive: true,
        })
      )
        .filter((file) => !file.includes("owner.pid"))
        .toSorted();
    const recorded = await historyFiles();

    expect(
      (await fixture.request(`/projects/${project.id}`, "DELETE")).status,
    ).toBe(200);
    expect(await fixture.store.list()).toEqual([]);
    expect(
      (await fixture.request(`/projects/${project.id}/source`)).status,
    ).toBe(404);
    expect((await readdir(project.path)).toSorted()).toEqual(files);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      content,
    );
    expect(await historyFiles()).toEqual(recorded);

    const imported = ProjectSchema.parse(
      await (
        await fixture.request("/projects/import", "POST", {
          path: project.path,
        })
      ).json(),
    );
    expect(imported.id).not.toBe(project.id);
    expect(
      HistorySchema.parse(
        await (
          await fixture.request(`/projects/${imported.id}/history`)
        ).json(),
      ).entries,
    ).toEqual(before.entries);
    expect(
      (await fixture.request(`/projects/${imported.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      original.content,
    );
  } finally {
    await fixture.close();
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a committed source save succeeds when the registry directory is unwritable",
  async () => {
    const fixture = await projectFixture();
    try {
      const project = await fixture.store.create({
        name: "Save without registry",
      });
      await addStarterClips(project);
      const history = await fixture.store.history(project);
      const path = `/projects/${project.id}/source`;
      const original = SourceSchema.parse(
        await (await fixture.request(path)).json(),
      );
      const content = original.content.replace(
        "Drop media in, or ask your agent to start.",
        "The edit has landed.",
      );

      const mode = (await stat(fixture.store.dataDir)).mode & 0o777;
      await chmod(fixture.store.dataDir, 0o555);
      try {
        const response = await fixture.request(path, "PUT", {
          content,
          expectedVersion: original.version,
        });
        expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
          content,
        );
        const entry = history.list().at(-1);
        expect(entry?.label).toBe("Edit index.html");
        expect(response.status, await response.clone().text()).toBe(200);
        const saved = SourceSchema.parse(await response.json());
        expect(saved).toMatchObject({ content, version: expect.any(String) });
        expect(saved.version).not.toBe(original.version);
      } finally {
        await chmod(fixture.store.dataDir, mode);
      }
    } finally {
      await fixture.close();
    }
  },
);

for (const failure of [
  "owner review ledger",
  "agent review ledger",
  "history log",
]) {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    `a committed source save succeeds when the ${failure} is unwritable`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "cutroom-save-"));
      const runtime = await createApp({
        dataDir: join(root, "data"),
        projectsDir: join(root, "projects"),
      });
      try {
        const project = await runtime.projects.create({ name: "Save" });
        await addStarterClips(project);
        const history = await runtime.projects.history(project);
        const file = join(project.path, "index.html");
        const original = await readFile(file, "utf8");
        const content = original.replace(">Save</div>", ">Saved</div>");
        const historyFailed = failure === "history log";
        const blocked = historyFailed
          ? join(root, "data", "history", history.projectId, "log.jsonl")
          : join(project.path, ".cutroom");
        if (!historyFailed) await mkdir(blocked, { recursive: true });
        const mode = (await stat(blocked)).mode & 0o777;
        await chmod(blocked, mode & ~0o222);
        try {
          const origin = "http://127.0.0.1:4317";
          const response = await runtime.app.request(
            `${origin}/api/cutroom/projects/${project.id}/source`,
            {
              method: "PUT",
              headers: {
                origin,
                "content-type": "application/json",
                ...(failure === "agent review ledger" && {
                  "x-cutroom-agent": externalHistoryCredential(),
                }),
              },
              body: JSON.stringify({
                content,
                expectedVersion: fileContentVersion(original),
              }),
            },
          );
          expect(await readFile(file, "utf8")).toBe(content);
          const entry = history
            .list()
            .find(({ label }) => label === "Edit index.html");
          expect(!!entry).toBe(!historyFailed);
          expect(response.status, await response.clone().text()).toBe(200);
          expect(SourceSchema.parse(await response.json()).content).toBe(
            content,
          );
          expect(response.headers.get("x-cutroom-history-entry")).toBe(
            entry?.id ?? null,
          );
          expect(response.headers.get("x-cutroom-edit-warning")).toContain(
            historyFailed ? "Undo history" : "review changes",
          );
        } finally {
          await chmod(blocked, mode);
        }
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a project folder that cannot be opened says why and leaves the other projects listed",
  async () => {
    const fixture = await projectFixture();
    const locked = join(fixture.directory, "locked");
    try {
      const readable = await fixture.store.create({ name: "Readable" });
      const source = await fixture.store.create({ name: "Source" });
      await mkdir(locked);
      const path = join(locked, "footage");
      await rename(source.path, path);
      const project = await fixture.store.importProject({ path });
      const opened = async (id: string) => {
        const response = await fixture.request(`/projects/${id}`);
        return { status: response.status, body: await response.text() };
      };

      await chmod(locked, 0o000);
      expect((await fixture.store.list()).map(({ id }) => id).sort()).toEqual(
        [readable.id, source.id, project.id].sort(),
      );
      const refused = await opened(project.id);
      expect(refused.status).toBe(500);
      expect(refused.body).toContain("could not be opened");
      expect(refused.body).toContain("permission denied");
      const gone = await opened(source.id);
      expect(gone.status).toBe(404);
      expect(gone.body).toContain("was not found");

      await chmod(locked, 0o755);
      expect((await opened(project.id)).status).toBe(200);
    } finally {
      await chmod(locked, 0o755).catch(() => {});
      await fixture.close();
    }
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Cutroom starts with a project folder it cannot read, and still clears unfinished cutouts in the others",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-unreadable-"));
    const folders = {
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
    };
    const before = await createApp(folders);
    const locked = await before.projects.create({ name: "Locked" });
    const readable = await before.projects.create({ name: "Readable" });
    await before.dispose();
    for (const { path } of [locked, readable])
      await mkdir(join(path, "mattes", ".export"), { recursive: true });
    await chmod(locked.path, 0o000);
    try {
      const restarted = await createApp(folders);
      try {
        expect(
          (await restarted.projects.list()).map(({ name }) => name).sort(),
        ).toEqual(["Locked", "Readable"]);
        expect(await readdir(join(readable.path, "mattes"))).toEqual([]);
      } finally {
        await restarted.dispose();
      }
    } finally {
      await chmod(locked.path, 0o755);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("starting leaves the cutouts another running Cutroom is exporting", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-cutouts-"));
  const folders = {
    dataDir: join(root, "data"),
    projectsDir: join(root, "projects"),
  };
  const outside = join(root, "outside");
  const ended = Bun.spawn(["true"]);
  await ended.exited;
  try {
    const before = await createApp(folders);
    const project = await before.projects.create({ name: "Exporting" });
    const linked = await before.projects.create({ name: "Linked" });
    await before.dispose();
    const cutouts = join(project.path, "mattes/.export");
    for (const folder of [
      join(cutouts, `export-${process.pid}-running`),
      join(cutouts, `export-${ended.pid}-closed`),
      join(cutouts, "9796b8fa-3967-42a2-b295-23c525b1e04c"),
      join(outside, "kept"),
      join(linked.path, "mattes"),
    ])
      await mkdir(folder, { recursive: true });
    await symlink(outside, join(linked.path, "mattes/.export"));
    await (await createApp(folders)).dispose();
    expect(await readdir(cutouts)).toEqual([`export-${process.pid}-running`]);
    expect(await readdir(outside)).toEqual(["kept"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agents cannot remove a project", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Owner only" });
    await addStarterClips(project);
    const response = await fixture.app.request(
      `/api/cutroom/projects/${project.id}`,
      { method: "DELETE", headers: { "x-cutroom-agent": "external" } },
    );
    expect(response.status).toBe(403);
    expect(await fixture.store.list()).toMatchObject([{ id: project.id }]);
  } finally {
    await fixture.close();
  }
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a project cannot be removed while it exports",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-remove-export-"));
    const runtime = await createApp({
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
    });
    const origin = "http://127.0.0.1:4317";
    const request = (path: string, method = "GET", body?: unknown) =>
      runtime.app.request(`${origin}/api${path}`, {
        method,
        headers: { origin, "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    try {
      const project = await runtime.projects.create({ name: "Exporting" });
      await addStarterClips(project);
      const started = await request(`/projects/${project.id}/render`, "POST", {
        format: "mp4",
        quality: "draft",
        fps: "30",
        cutroom: { filename: "Exporting.mp4", directory: root, range: null },
      });
      expect(started.status).toBe(200);
      const { jobId } = z
        .object({ jobId: z.string() })
        .parse(await started.json());

      const refused = await request(
        `/cutroom/projects/${project.id}`,
        "DELETE",
      );
      expect(refused.status).toBe(409);
      expect(
        z.object({ error: z.string() }).parse(await refused.json()).error,
      ).toContain('"Exporting" is exporting');
      expect(await runtime.projects.list()).toMatchObject([{ id: project.id }]);

      expect((await request(`/render/${jobId}/cancel`, "POST")).status).toBe(
        200,
      );
      expect(
        (await request(`/cutroom/projects/${project.id}`, "DELETE")).status,
      ).toBe(200);
      expect(await runtime.projects.list()).toEqual([]);
      expect((await stat(join(project.path, "index.html"))).isFile()).toBe(
        true,
      );
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test("a change refused by a full disk says so, and leaves the project as it was", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-full-disk-"));
  const runtime = await createApp({
    dataDir: join(directory, "data"),
    projectsDir: join(directory, "projects"),
    port: 4938,
  });
  try {
    const project = await runtime.projects.create({ name: "Rough cut" });
    const page = join(project.path, "index.html");
    const before = await readFile(page, "utf8");
    runtime.projects.writeFiles = () => {
      throw new Error("backup failed: ENOSPC: no space left on device, write");
    };
    const url = `http://127.0.0.1:4938/api/cutroom/projects/${project.id}`;
    const headers = {
      Origin: "http://127.0.0.1:4938",
      "Content-Type": "application/json",
    };
    const { version } = SourceSchema.parse(
      await (await runtime.app.request(`${url}/source?path=index.html`)).json(),
    );
    const refused = await runtime.app.request(`${url}/source`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        path: "index.html",
        expectedVersion: version,
        content: before.replace("</body>", "<!-- note --></body>"),
      }),
    });
    expect(refused.status).toBe(507);
    expect(await refused.json()).toEqual({
      error: "Not saved: the disk is full. Free some space, then try again.",
    });
    expect(await readFile(page, "utf8")).toBe(before);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a project whose folder moved keeps its id, name and history, and a copy never takes them", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Holiday" });
    const { id, path: first } = project;
    await addStarterClips(project);
    const original = SourceSchema.parse(
      await (await fixture.request(`/projects/${id}/source`)).json(),
    );
    const edit = await fixture.request(`/projects/${id}/source`, "PUT", {
      content: original.content.replace("</body>", "<!-- cut --></body>"),
      expectedVersion: original.version,
    });
    expect(edit.status).toBe(200);
    const open = async (path: string) =>
      ProjectSchema.parse(
        await (
          await fixture.request("/projects/import", "POST", { path })
        ).json(),
      );
    const relocate = (path: string, project = id) =>
      fixture.request(`/projects/${project}/relocate`, "POST", { path });
    const entries = async () =>
      HistorySchema.parse(
        await (await fixture.request(`/projects/${id}/history`)).json(),
      ).entries.map(({ label }) => label);

    // While the original is there, a copy is a project of its own and cannot replace it.
    const copy = join(fixture.directory, "Holiday copy");
    await cp(first, copy, { recursive: true });
    const copied = await open(copy);
    expect(copied.id).not.toBe(id);
    expect((await relocate(copy)).status).toBe(409);

    const before = await entries();
    expect(before).toContain("Edit index.html");
    const second = join(fixture.directory, "Holiday 2026");
    await rename(first, second);
    await Bun.write(first, "A file now occupies the old address");
    expect((await fixture.request(`/projects/${id}`)).status).toBe(404);

    // A failed registration must leave the move discoverable on retry.
    const registry = join(fixture.store.dataDir, "projects.json");
    const saved = join(fixture.directory, "saved-projects.json");
    await rename(registry, saved);
    await mkdir(registry);
    await expect(
      fixture.store.importProject({ path: second }),
    ).rejects.toThrow();
    await rm(registry, { recursive: true });
    await rename(saved, registry);

    expect(await open(second)).toMatchObject({
      id,
      name: "Holiday",
      path: second,
    });
    expect(await entries()).toEqual(before);
    expect(await readFile(first, "utf8")).toBe(
      "A file now occupies the old address",
    );

    // A move to another disk is a new folder, so its owner names it; another project's is refused.
    const third = join(fixture.directory, "Holiday on the drive");
    await cp(second, third, { recursive: true });
    await rm(second, { recursive: true });
    const other = await fixture.store.create({ name: "Other" });
    await fixture.request(`/projects/${other.id}/history`);
    await fixture.store.remove(other.id, () => undefined);
    const wrong = await relocate(other.path);
    expect(wrong.status).toBe(409);
    expect(await wrong.text()).toContain("another project");
    expect((await fixture.request(`/projects/${id}`)).status).toBe(404);
    expect(ProjectSchema.parse(await (await relocate(third)).json())).toEqual(
      expect.objectContaining({ id, name: "Holiday", path: third }),
    );
    expect(await entries()).toEqual(before);
    expect(
      (await fixture.request(`/projects/${id}/history/undo`, "POST")).status,
    ).toBe(200);
    expect(await readFile(join(third, "index.html"), "utf8")).toBe(
      original.content,
    );
  } finally {
    await fixture.close();
  }
});
