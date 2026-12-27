import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileContentVersion } from "@hyperframes/studio-server";
import {
  onFileOverwritten,
  recordFileWriteReceipt,
} from "@hyperframes/studio-server/history-host";
import * as blobStoreModule from "../src/server/history/blobStore";
import { START, type HistoryWho } from "../src/server/history/historyLog";
import {
  openProjectHistory,
  type ProjectHistory,
  type ProjectHistoryOptions,
} from "../src/server/history/projectHistory";
import * as videoStateModule from "../src/server/history/videoState";
import { waitFor } from "./history/waitFor";
import { projectFixture } from "./project-fixture";

const you: HistoryWho = { kind: "person", name: "You" };
const MiB = 1024 ** 2;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readStatCache(
  historyRoot: string,
  history: ProjectHistory,
): Record<string, { hash: string; stat: string }> {
  return JSON.parse(
    readFileSync(join(historyRoot, history.projectId, "stat.json"), "utf8"),
  );
}

async function open(
  projectDir: string,
  historyRoot: string,
  options: Partial<ProjectHistoryOptions> = {},
): Promise<ProjectHistory> {
  const history = await openProjectHistory({
    projectDir,
    historyRoot,
    quietMs: 30,
    ...options,
  });
  cleanups.push(() => history.close());
  return history;
}

describe("projectHistory sweep and budget fixes", () => {
  it("caches future-dated media stats after ctime settles and still detects rewrites", async () => {
    const projectDir = tempDir("cutroom-future-mtime-project-");
    const historyRoot = tempDir("cutroom-future-mtime-root-");
    const indexPath = join(projectDir, "index.html");
    const mediaPath = join(projectDir, "camera.mp4");
    writeFileSync(indexPath, "v1");
    writeFileSync(mediaPath, Buffer.alloc(4 * MiB, 1));
    const future = new Date(Date.now() + 2 * 60 * 60 * 1000);
    utimesSync(mediaPath, future, future);

    // Let OS ctime age past RACY_MS (2 s) while mtime stays 2 hours in the future.
    await Bun.sleep(2100);

    const hashedPaths: string[] = [];
    const realOpen = blobStoreModule.openBlobStore;
    const openSpy = spyOn(blobStoreModule, "openBlobStore").mockImplementation(
      async (dir) => {
        const store = await realOpen(dir);
        const realRef = store.reference;
        return {
          ...store,
          reference: async (absPath) => {
            hashedPaths.push(realpathSync.native(absPath));
            return realRef(absPath);
          },
        };
      },
    );
    cleanups.push(() => openSpy.mockRestore());

    const history = await open(projectDir, historyRoot);
    await waitFor(
      () => expect(history.peek(START)).toHaveProperty(["camera.mp4"]),
      { timeout: 10_000 },
    );

    const cached = readStatCache(historyRoot, history);
    expect(cached["camera.mp4"]?.stat).not.toBe("");
    expect(hashedPaths.filter((p) => p === mediaPath)).toHaveLength(1);

    // Subsequent edits to index.html must not re-hash the untouched future-dated media file.
    for (let i = 2; i <= 5; i += 1) {
      const window = await history.beginWindow(you, `Edit ${i}`);
      writeFileSync(indexPath, `v${i}`);
      await window.close();
      await history.checkpoint();
    }
    expect(hashedPaths.filter((p) => p === mediaPath)).toHaveLength(1);

    // A same-size rewrite of the future-dated media file is detected immediately.
    const sameSizeWindow = await history.beginWindow(you, "Replace same size");
    writeFileSync(mediaPath, Buffer.alloc(4 * MiB, 2));
    const sameSizeEntry = await sameSizeWindow.close();
    expect(sameSizeEntry?.files.map((file) => file.path)).toContain(
      "camera.mp4",
    );

    // Rewriting with the same size and restoring the future mtime is still caught via ctime.
    const futureAgainWindow = await history.beginWindow(
      you,
      "Replace keeping future mtime",
    );
    writeFileSync(mediaPath, Buffer.alloc(4 * MiB, 3));
    utimesSync(mediaPath, future, future);
    const futureAgainEntry = await futureAgainWindow.close();
    expect(futureAgainEntry?.files.map((file) => file.path)).toContain(
      "camera.mp4",
    );

    // A different-size rewrite is detected immediately as well.
    const diffSizeWindow = await history.beginWindow(you, "Replace diff size");
    writeFileSync(mediaPath, Buffer.alloc(4 * MiB + 16, 4));
    const diffSizeEntry = await diffSizeWindow.close();
    expect(diffSizeEntry?.files.map((file) => file.path)).toContain(
      "camera.mp4",
    );
  }, 15_000);

  it.each([
    ["new media", 0],
    ["media dated a year ahead", 365 * 24 * 60 * 60 * 1000],
  ])(
    "reads %s once more as soon as its stat settles, so the next edit does not",
    async (_, aheadMs) => {
      const projectDir = tempDir("cutroom-settle-media-project-");
      const historyRoot = tempDir("cutroom-settle-media-root-");
      const indexPath = join(projectDir, "index.html");
      const mediaPath = join(projectDir, "talk.mp4");
      writeFileSync(indexPath, "v1");

      const hashedPaths: string[] = [];
      const realOpen = blobStoreModule.openBlobStore;
      const openSpy = spyOn(
        blobStoreModule,
        "openBlobStore",
      ).mockImplementation(async (dir) => {
        const store = await realOpen(dir);
        const realRef = store.reference;
        return {
          ...store,
          reference: async (absPath) => {
            hashedPaths.push(realpathSync.native(absPath));
            return realRef(absPath);
          },
        };
      });
      cleanups.push(() => openSpy.mockRestore());
      const reads = () => hashedPaths.filter((p) => p === mediaPath).length;

      const history = await open(projectDir, historyRoot);
      const importWindow = await history.beginWindow(you, "Import talk.mp4");
      writeFileSync(mediaPath, Buffer.alloc(4 * MiB, 1));
      if (aheadMs) {
        const cameraClock = new Date(Date.now() + aheadMs);
        utimesSync(mediaPath, cameraClock, cameraClock);
      }
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => warnings.push(warning);
      process.on("warning", onWarning);
      cleanups.push(() => process.off("warning", onWarning));
      const imported = await importWindow.close();
      expect(imported?.files.map((file) => file.path)).toEqual(["talk.mp4"]);
      const readsWhileRacy = reads();
      expect(readStatCache(historyRoot, history)["talk.mp4"]?.stat).toBe("");

      await waitFor(
        () =>
          expect(
            readStatCache(historyRoot, history)["talk.mp4"]?.stat,
          ).not.toBe(""),
        { timeout: 5_000 },
      );
      expect(reads()).toBe(readsWhileRacy + 1);

      const edit = await history.beginWindow(you, "Edit");
      writeFileSync(indexPath, "v2");
      await edit.close();
      expect(reads()).toBe(readsWhileRacy + 1);
      expect(warnings).toEqual([]);
    },
    10_000,
  );

  it("still detects same-size writes within RACY_MS, even with a mocked past clock", async () => {
    const projectDir = tempDir("cutroom-racy-same-size-project-");
    const historyRoot = tempDir("cutroom-racy-same-size-root-");
    const indexPath = join(projectDir, "index.html");
    writeFileSync(indexPath, "aaaa");
    const initialStat = statSync(indexPath);

    let clock = 1_000;
    const history = await open(projectDir, historyRoot, { now: () => clock });
    clock = 2_000;

    const window = await history.beginWindow(you, "Same size edit");
    writeFileSync(indexPath, "bbbb");
    utimesSync(indexPath, initialStat.atime, initialStat.mtime);
    const entry = await window.close();

    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
    expect((await history.undo(entry!.id, { who: you })).ok).toBe(true);
    expect(readFileSync(indexPath, "utf8")).toBe("aaaa");
  });

  it("Undo does not read an unchanged recording again after a slow first scan", async () => {
    const projectDir = tempDir("cutroom-undo-fresh-");
    const historyRoot = tempDir("cutroom-undo-history-");
    const index = join(projectDir, "index.html");
    const camera = join(projectDir, "camera.mkv");
    writeFileSync(index, "v1");
    writeFileSync(camera, Buffer.alloc(2 * MiB, 1));

    const realOpen = blobStoreModule.openBlobStore;
    let reads = 0;
    const openSpy = spyOn(blobStoreModule, "openBlobStore").mockImplementation(
      async (dir) => {
        const store = await realOpen(dir);
        const reference = store.reference;
        store.reference = async (path) => {
          const hash = await reference(path);
          // The first read of a large recording outlasts the filesystem timestamp tick.
          if (++reads === 1) await Bun.sleep(2100);
          return hash;
        };
        return store;
      },
    );
    cleanups.push(() => openSpy.mockRestore());
    const history = await open(projectDir, historyRoot);
    const edit = await history.beginWindow(you, "Edit");
    writeFileSync(index, "v2");
    const entry = await edit.close();
    await waitFor(
      () => expect(history.peek(START)).toHaveProperty(["camera.mkv"]),
      { timeout: 5_000 },
    );

    const beforeUndo = reads;
    expect((await history.undo(entry!.id, { who: you })).ok).toBe(true);
    expect(readFileSync(index, "utf8")).toBe("v1");
    expect(reads).toBe(beforeUndo);

    writeFileSync(camera, Buffer.alloc(2 * MiB, 2));
    await history.checkpoint();
    expect(
      history
        .list()
        .at(-1)
        ?.files.map((file) => file.path),
    ).toEqual(["camera.mkv"]);
  }, 10_000);

  it("uses fresh stat time when adopting queued media and catches writes during adoption", async () => {
    const projectDir = tempDir("cutroom-adopt-fresh-project-");
    const historyRoot = tempDir("cutroom-adopt-fresh-root-");
    writeFileSync(join(projectDir, "index.html"), "v1");
    const firstPath = join(projectDir, "a-first.mp4");
    const secondPath = join(projectDir, "b-second.mp4");
    writeFileSync(firstPath, Buffer.alloc(2 * MiB, 1));
    writeFileSync(secondPath, Buffer.alloc(2 * MiB, 2));

    const hashedPaths: string[] = [];
    const realOpen = blobStoreModule.openBlobStore;
    let delayedFirst = false;
    const openSpy = spyOn(blobStoreModule, "openBlobStore").mockImplementation(
      async (dir) => {
        const store = await realOpen(dir);
        const realRef = store.reference;
        return {
          ...store,
          reference: async (absPath) => {
            const path = realpathSync.native(absPath);
            hashedPaths.push(path);
            const hash = await realRef(absPath);
            if (!delayedFirst && path === firstPath) {
              delayedFirst = true;
              // Simulate hashing a large first clip taking > RACY_MS, plus a concurrent edit before recordAdopted.
              await Bun.sleep(2100);
              writeFileSync(firstPath, Buffer.alloc(2 * MiB, 9));
            }
            return hash;
          },
        };
      },
    );
    cleanups.push(() => openSpy.mockRestore());

    const history = await open(projectDir, historyRoot);
    await waitFor(
      () => {
        const start = history.peek(START);
        expect(start).toHaveProperty(["a-first.mp4"]);
        expect(start).toHaveProperty(["b-second.mp4"]);
      },
      { timeout: 10_000 },
    );

    const cached = readStatCache(historyRoot, history);
    // b-second.mp4 started adopting after RACY_MS elapsed, so it must already have a real statKey.
    expect(cached["b-second.mp4"]?.stat).not.toBe("");
    // a-first.mp4 was modified mid-adoption, so its stat must stay "" so the next sweep catches it.
    expect(cached["a-first.mp4"]?.stat).toBe("");
    expect(hashedPaths.filter((p) => p === secondPath)).toHaveLength(1);

    const window = await history.beginWindow(you, "Edit after adoption");
    writeFileSync(join(projectDir, "index.html"), "v2");
    await window.close();

    // b-second.mp4 is untouched and was cached with a fresh timestamp: zero re-hashes.
    expect(hashedPaths.filter((p) => p === secondPath)).toHaveLength(1);
    // The mid-adoption write to a-first.mp4 was caught by the sweep before the window opened.
    expect(
      history
        .list()
        .some((entry) =>
          entry.files.some((file) => file.path === "a-first.mp4"),
        ),
    ).toBe(true);
  }, 15_000);

  it.each(["unchanged", "edited outside", "reverted to original", "late read"])(
    "keeps the first save during a copy: %s",
    async (scenario) => {
      const fixture = await projectFixture();
      const path = tempDir("cutroom-first-save-");
      cleanups.push(fixture.close);
      const css = join(path, "style.css");
      const original = "/* original */".padEnd(MiB + 1);
      writeFileSync(join(path, "index.html"), "<main></main>");
      writeFileSync(css, original);
      const copying = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const late = scenario === "late read";
      const realOpen = blobStoreModule.openBlobStore;
      const spy = spyOn(blobStoreModule, "openBlobStore").mockImplementation(
        async (dir) => {
          const blobs = await realOpen(dir);
          const put = blobs.put;
          blobs.put = async (file, check) => {
            if (basename(file) !== "style.css") return put(file, check);
            blobs.put = put;
            const hash = late ? null : await put(file, check);
            copying.resolve();
            await resume.promise;
            return hash ?? put(file, check);
          };
          return blobs;
        },
      );
      const stop = onFileOverwritten((file) => {
        if (file === css && !late) resume.resolve();
      });
      try {
        const project = await fixture.store.importProject({ path });
        const history = await fixture.store.history(project);
        await copying.promise;
        const outside =
          scenario === "edited outside" || scenario === "reverted to original";
        const before = outside ? "/* outside */" : original;
        if (outside) writeFileSync(css, before);
        const base = `/projects/${project.id}`;
        const saved = await fixture.request(`${base}/source`, "PUT", {
          path: "style.css",
          content:
            scenario === "reverted to original"
              ? original
              : "main { color: red }",
          expectedVersion: fileContentVersion(before),
        });
        expect(saved.status).toBe(200);
        const authors = history.list().map((entry) => entry.who.kind);
        expect(authors).toEqual(outside ? ["outside", "person"] : ["person"]);
        expect(history.list().at(-1)?.files).toMatchObject([
          { path: "style.css" },
        ]);
        if (late) {
          writeFileSync(css, "/* later */");
          resume.resolve();
        }
        const undo = await fixture.request(`${base}/history/undo`, "POST");
        expect(undo.status).toBe(late ? 409 : 200);
        expect(readFileSync(css, "utf8")).toBe(late ? "/* later */" : before);
        const entries = history.list();
        if (late)
          expect(entries.map((entry) => entry.who.kind)).toEqual([
            "person",
            "outside",
          ]);
        await fixture.store.close();
        const reopened = await open(
          path,
          join(fixture.directory, "data", "history"),
        );
        expect(reopened.list()).toEqual(entries);
        const start = reopened.peek(START)!["style.css"]!;
        expect((await reopened.readBlob(start)).toString()).toBe(original);
        if (outside)
          expect(entries[0]?.files).toEqual([
            {
              path: "style.css",
              before: start,
              after: entries[1]?.files[0]?.before,
            },
          ]);
      } finally {
        resume.resolve();
        stop();
        spy.mockRestore();
      }
    },
  );

  it("skips no-op video-state writes and still persists every real state change across reload", async () => {
    const projectDir = tempDir("cutroom-state-dirty-project-");
    const historyRoot = tempDir("cutroom-state-dirty-root-");
    const indexPath = join(projectDir, "index.html");
    writeFileSync(indexPath, "v1");

    const writeStateSpy = spyOn(videoStateModule, "writeHistoryState");
    cleanups.push(() => writeStateSpy.mockRestore());

    const history = await open(projectDir, historyRoot);
    expect(writeStateSpy).toHaveBeenCalledTimes(1);
    writeStateSpy.mockClear();

    const window = await history.beginWindow(you, "Edit title");
    expect(writeStateSpy).toHaveBeenCalledTimes(0);

    writeFileSync(indexPath, "v2");
    recordFileWriteReceipt(indexPath, {
      path: "index.html",
      version: fileContentVersion("v2"),
      writeToken: "studio",
      overwrote: "v1",
    });
    const entry = await window.close();
    expect(entry).not.toBeNull();
    expect(writeStateSpy).toHaveBeenCalledTimes(1);
    writeStateSpy.mockClear();

    // Watcher notification and unchanged checkpoint must not re-sync video-state.json.
    history.noteChange("index.html");
    await Bun.sleep(60);
    await history.checkpoint();
    expect(writeStateSpy).toHaveBeenCalledTimes(0);

    // Explicit flush still forces a sync so malformed video-state.json is repaired.
    writeFileSync(join(projectDir, ".hyperframes", "video-state.json"), "{bad");
    await history.flush();
    expect(writeStateSpy).toHaveBeenCalledTimes(1);

    await history.close();
    const reopened = await open(projectDir, historyRoot);
    expect(reopened.list().map((item) => item.id)).toEqual([entry!.id]);
    const state = JSON.parse(
      readFileSync(
        join(projectDir, ".hyperframes", "video-state.json"),
        "utf8",
      ),
    );
    expect(state.currentRevision).toBe(entry!.id);
    expect((await reopened.undo(entry!.id, { who: you })).ok).toBe(true);
    expect(readFileSync(indexPath, "utf8")).toBe("v1");
  });

  it("folds many entries over budget with a single blob prune call", async () => {
    const projectDir = tempDir("cutroom-budget-prune-project-");
    const historyRoot = tempDir("cutroom-budget-prune-root-");
    const indexPath = join(projectDir, "index.html");
    writeFileSync(indexPath, "0".repeat(200));

    let pruneCalls = 0;
    const realOpen = blobStoreModule.openBlobStore;
    const openSpy = spyOn(blobStoreModule, "openBlobStore").mockImplementation(
      async (dir) => {
        const store = await realOpen(dir);
        const realPrune = store.prune;
        return {
          ...store,
          prune: async (keep) => {
            pruneCalls += 1;
            return realPrune(keep);
          },
        };
      },
    );
    cleanups.push(() => openSpy.mockRestore());

    const history = await open(projectDir, historyRoot, { budgetBytes: 500 });
    const edit = async (label: string, fill: string) => {
      const window = await history.beginWindow(you, label);
      writeFileSync(indexPath, fill.repeat(200));
      return (await window.close())!;
    };

    const first = await edit("Entry 1", "a");
    history.pin(first.id, true);
    for (let i = 2; i <= 25; i += 1) {
      await edit(`Entry ${i}`, String.fromCharCode(97 + (i % 26)));
    }
    expect(history.list()).toHaveLength(25);

    // Unpin the oldest entry and commit one more edit so 20+ entries fold at once.
    history.pin(first.id, false);
    pruneCalls = 0;
    const latest = await edit("Entry 26", "Z");

    expect(pruneCalls).toBe(1);
    const remaining = history.list();
    // Each kept historical blob is 200 bytes; 500 byte budget keeps exactly 2 historical blobs (2 entries).
    expect(remaining).toHaveLength(2);
    expect(remaining.at(-1)?.id).toBe(latest.id);
    expect(history.peek(first.id)).toBeNull();

    // Undo still works cleanly on the surviving entry and matches after reopen.
    await history.close();
    const reopened = await open(projectDir, historyRoot, { budgetBytes: 500 });
    expect(reopened.list().map((entry) => entry.id)).toEqual(
      remaining.map((entry) => entry.id),
    );
    expect((await reopened.undo(latest.id, { who: you })).ok).toBe(true);
    expect(readFileSync(indexPath, "utf8")).toBe(
      String.fromCharCode(97 + (25 % 26)).repeat(200),
    );
  });
});
