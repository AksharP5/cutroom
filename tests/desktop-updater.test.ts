import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  activateInstallVersion,
  confirmInstallTrial,
  FAILED_MARKER,
  installDesktop,
  managedInstall,
  ROLLBACK_MARKER,
  stageInstallVersion,
  TRIAL_MARKER,
} from "../scripts/install";
import { connectLocalServer, PortConflictError } from "../src/local/server";
import {
  checkServerBusy,
  createDesktopUpdater,
  parseSha256Checksum,
  selectUpdateCandidate,
  sweepStaleInstallTemps,
  validateArchiveEntries,
} from "../src/desktop/updater";
import { waitFor } from "./history/waitFor";
import { reservePort } from "./reserve-port";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakePackage(
  parentDir: string,
  version: string,
  scriptBody: string,
) {
  const pkgDir = join(parentDir, `cutroom-${version}-linux-${process.arch}`);
  await mkdir(join(pkgDir, "resources/app/src/desktop"), { recursive: true });
  await writeFile(
    join(pkgDir, "resources/app/package.json"),
    JSON.stringify({ name: "cutroom", version }),
  );
  await writeFile(join(pkgDir, "resources/app/src/desktop/icon.png"), "png");
  await writeFile(join(pkgDir, "cutroom"), scriptBody, { mode: 0o755 });
  return pkgDir;
}

async function packTarball(parentDir: string, folderName: string) {
  const archivePath = join(parentDir, `${folderName}.tar.gz`);
  const tar = Bun.spawn(
    ["tar", "-czf", archivePath, "-C", parentDir, folderName],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if ((await tar.exited) !== 0)
    throw new Error(await new Response(tar.stderr).text());
  const bytes = await readFile(archivePath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  return {
    archivePath,
    archiveName: basename(archivePath),
    bytes,
    digest,
    checksumText: `${digest}  ${basename(archivePath)}\n`,
  };
}

test("version comparison never downgrades main builds back to the same base release", () => {
  expect(selectUpdateCandidate("0.1.2-main.dd619409", "v0.1.2")).toBeNull();
  expect(selectUpdateCandidate("0.1.2-main.3fbbcb36", "0.1.2")).toBeNull();
  expect(selectUpdateCandidate("0.1.2-main.dd619409", "v0.1.3")).toBe("0.1.3");
  expect(selectUpdateCandidate("0.1.2", "v0.1.2")).toBeNull();
  expect(selectUpdateCandidate("0.1.2", "v0.1.3")).toBe("0.1.3");
  expect(selectUpdateCandidate("0.1.2", "v0.2.0")).toBe("0.2.0");
  expect(selectUpdateCandidate("0.2.0", "v0.1.9")).toBeNull();
  expect(selectUpdateCandidate("0.1.2", "v0.1.3-rc.1")).toBeNull();
  expect(selectUpdateCandidate("0.1.2", "v0.1.3-main.abc12345")).toBeNull();
});

test("checksum parsing and archive path validation reject bad inputs", () => {
  const digest = "a".repeat(64);
  expect(
    parseSha256Checksum(
      `${digest}  cutroom-0.1.3-linux-x64.tar.gz\n`,
      "cutroom-0.1.3-linux-x64.tar.gz",
    ),
  ).toBe(digest);
  expect(() =>
    parseSha256Checksum(
      `${digest}  other-file.tar.gz\n`,
      "cutroom-0.1.3-linux-x64.tar.gz",
    ),
  ).toThrow("does not contain");

  expect(() =>
    validateArchiveEntries(
      ["cutroom-0.1.3-linux-x64/cutroom"],
      "cutroom-0.1.3-linux-x64",
    ),
  ).not.toThrow();
  expect(() =>
    validateArchiveEntries(
      ["cutroom-0.1.3-linux-x64/../escape"],
      "cutroom-0.1.3-linux-x64",
    ),
  ).toThrow("parent-traversal");
  expect(() =>
    validateArchiveEntries(["/etc/passwd"], "cutroom-0.1.3-linux-x64"),
  ).toThrow("absolute");
  expect(() =>
    validateArchiveEntries(["other-root/cutroom"], "cutroom-0.1.3-linux-x64"),
  ).toThrow("Unexpected top-level");
});

test("connectLocalServer raises PortConflictError instead of starting a second server on version or port conflict", async () => {
  const oldServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ app: "cutroom", ok: true, version: "0.1.2" }),
  });
  servers.push(oldServer);

  const matched = await connectLocalServer({
    root: "/unused",
    baseUrl: oldServer.url.origin,
    expectedVersion: "0.1.2",
  });
  expect(matched.owned).toBe(false);
  expect(matched.baseUrl).toBe(oldServer.url.origin);

  const versionMismatch = await connectLocalServer({
    root: "/unused",
    baseUrl: oldServer.url.origin,
    expectedVersion: "0.1.3",
  }).catch((error: unknown) => error);
  expect(versionMismatch).toBeInstanceOf(PortConflictError);
  expect((versionMismatch as Error).message).toContain(
    "Cutroom 0.1.2 is already running",
  );
  expect((versionMismatch as Error).message).toContain(
    "Quit it before opening Cutroom 0.1.3",
  );

  const otherApp = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ app: "other", ok: true }),
  });
  servers.push(otherApp);
  const foreignPort = await connectLocalServer({
    root: "/unused",
    baseUrl: otherApp.url.origin,
    expectedVersion: "0.1.3",
  }).catch((error: unknown) => error);
  expect(foreignPort).toBeInstanceOf(PortConflictError);
});

test("connectLocalServer treats an unresponsive occupied port as PortConflictError and does not spawn a second server", async () => {
  const sockets = new Set<Socket>();
  const silentListener = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // Deliberately accept the TCP connection and never reply.
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    silentListener.once("error", rejectListen);
    silentListener.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = silentListener.address();
  if (!address || typeof address === "string")
    throw new Error("Expected TCP address.");
  try {
    const error = await connectLocalServer({
      root: "/unused",
      baseUrl: `http://127.0.0.1:${address.port}`,
      expectedVersion: "0.1.3",
      env: { ...process.env, CUTROOM_BUN_PATH: "/should-never-be-spawned" },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PortConflictError);
    expect((error as Error).message).toContain("already in use");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => silentListener.close(() => done()));
  }
});

test("checkServerBusy fails closed on slow, failed, non-OK, or unreadable status replies", async () => {
  // Unreachable port
  const closedOrigin = `http://127.0.0.1:${await reservePort()}`;
  expect(await checkServerBusy(closedOrigin, { timeoutMs: 200 })).toContain(
    "Could not confirm Cutroom is idle",
  );

  let mode:
    | "slow"
    | "error"
    | "invalid-json"
    | "missing-field"
    | "exporting"
    | "agent"
    | "idle" = "slow";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      if (mode === "slow") {
        await new Promise((done) => setTimeout(done, 400));
        return Response.json({
          activeWork: { exporting: false, agentRunning: false },
        });
      }
      if (mode === "error") return new Response("boom", { status: 500 });
      if (mode === "invalid-json") return new Response("not-json");
      if (mode === "missing-field") return Response.json({ version: "0.1.2" });
      if (mode === "exporting")
        return Response.json({
          activeWork: { exporting: true, agentRunning: false },
        });
      if (mode === "agent")
        return Response.json({
          activeWork: { exporting: false, agentRunning: true },
        });
      return Response.json({
        activeWork: { exporting: false, agentRunning: false },
      });
    },
  });
  servers.push(server);

  expect(
    await checkServerBusy(server.url.origin, { timeoutMs: 100 }),
  ).toContain("Could not confirm Cutroom is idle");

  mode = "error";
  expect(await checkServerBusy(server.url.origin)).toContain(
    "Could not confirm Cutroom is idle",
  );

  mode = "invalid-json";
  expect(await checkServerBusy(server.url.origin)).toContain(
    "Could not confirm Cutroom is idle",
  );

  mode = "missing-field";
  expect(await checkServerBusy(server.url.origin)).toContain(
    "Could not confirm Cutroom is idle",
  );

  mode = "exporting";
  expect(await checkServerBusy(server.url.origin)).toContain("export");

  mode = "agent";
  expect(await checkServerBusy(server.url.origin)).toContain("agent");

  mode = "idle";
  expect(await checkServerBusy(server.url.origin)).toBeNull();
});

test("updater sweeps stale temp folders at startup without touching active ones", async () => {
  const root = await makeTempDir("cutroom-sweep-");
  const staleUpdate = join(root, ".update-stale");
  const staleInstall = join(root, ".install-stale");
  const freshUpdate = join(root, ".update-fresh");
  const activeUpdate = join(root, ".update-active");
  for (const dir of [staleUpdate, staleInstall, freshUpdate, activeUpdate])
    await mkdir(dir, { recursive: true });
  const oldTime = new Date(Date.now() - 60_000);
  await utimes(staleUpdate, oldTime, oldTime);
  await utimes(staleInstall, oldTime, oldTime);
  await utimes(activeUpdate, oldTime, oldTime);

  const removed = await sweepStaleInstallTemps(root, {
    maxAgeMs: 10_000,
    keepNames: new Set([basename(activeUpdate)]),
  });
  expect(removed.toSorted()).toEqual([".install-stale", ".update-stale"]);
  expect(
    await lstat(freshUpdate).then(
      () => true,
      () => false,
    ),
  ).toBe(true);
  expect(
    await lstat(activeUpdate).then(
      () => true,
      () => false,
    ),
  ).toBe(true);
});

test("managedInstall uses app/current for managed installs and leaves source checkouts alone", async () => {
  const root = await makeTempDir("cutroom-mcp-paths-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const pkg = await createFakePackage(
    join(root, "src-0.1.2"),
    "0.1.2",
    "#!/bin/sh\n",
  );
  const installed = await installDesktop({ source: pkg, dataHome, binHome });
  const appRoot = join(installed.installed, "resources/app");

  const current = join(dataHome, "cutroom/app/current");
  expect(managedInstall(appRoot)).toEqual({
    installRoot: join(dataHome, "cutroom/app"),
    current,
    root: join(current, "resources/app"),
    runtimeBin: join(current, "resources/runtime/bin"),
  });

  // Unmanaged source checkout stays untouched.
  expect(managedInstall(process.cwd())).toBeUndefined();
});

test("updater downloads, verifies SHA-256, stages without switching yet, activates with trial markers, keeps previous version, and survives failing update-desktop-database", async () => {
  const root = await makeTempDir("cutroom-updater-flow-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const userDataDir = join(dataHome, "cutroom/desktop");
  const installRoot = join(dataHome, "cutroom/app");

  // Put a failing update-desktop-database ahead on PATH to prove it does not break activation.
  const fakeTools = join(root, "tools");
  await mkdir(fakeTools, { recursive: true });
  await writeFile(
    join(fakeTools, "update-desktop-database"),
    "#!/bin/sh\necho broken >&2\nexit 1\n",
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${fakeTools}:${originalPath}`;
  try {
    const pkg010 = await createFakePackage(
      join(root, "src-0.1.0"),
      "0.1.0",
      "#!/bin/sh\necho 0.1.0\n",
    );
    await stageInstallVersion({ source: pkg010, installRoot });

    const pkg012 = await createFakePackage(
      join(root, "src-0.1.2"),
      "0.1.2",
      "#!/bin/sh\necho 0.1.2\n",
    );
    await installDesktop({ source: pkg012, dataHome, binHome });

    const pkg013Parent = join(root, "src-0.1.3");
    const pkg013 = await createFakePackage(
      pkg013Parent,
      "0.1.3",
      "#!/bin/sh\necho 0.1.3\n",
    );
    const valid = await packTarball(pkg013Parent, basename(pkg013));
    await writeFile(
      join(pkg013, "resources/app/package.json"),
      JSON.stringify({ name: "cutroom", version: "0.1.4" }),
    );
    let packed = await packTarball(pkg013Parent, basename(pkg013));

    let corruptArchive = true;
    let unavailable = false;
    const feedServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { origin, pathname } = new URL(request.url);
        if (pathname === "/releases/latest") {
          if (unavailable) return new Response(null, { status: 503 });
          return Response.json({
            tag_name: "v0.1.3",
            draft: false,
            prerelease: false,
            assets: [
              {
                name: packed.archiveName,
                browser_download_url: `${origin}/download/${packed.archiveName}`,
              },
              {
                name: `${packed.archiveName}.sha256`,
                browser_download_url: `${origin}/download/${packed.archiveName}.sha256`,
              },
            ],
          });
        }
        if (pathname === `/download/${packed.archiveName}.sha256`)
          return new Response(packed.checksumText);
        if (pathname === `/download/${packed.archiveName}`)
          return new Response(
            corruptArchive ? Buffer.from("corrupted tarball") : packed.bytes,
          );
        return new Response("Not found", { status: 404 });
      },
    });
    servers.push(feedServer);

    const updater = createDesktopUpdater({
      currentVersion: "0.1.2",
      userDataDir,
      dataHome,
      binHome,
      feedUrl: `${feedServer.url.origin}/releases/latest`,
      isPackaged: true,
    });
    const initial = await updater.init();
    expect(initial.supported).toBe(true);
    expect(initial.enabled).toBe(true);
    expect(initial.status).toBe("idle");
    expect(initial.checked).toBe(false);

    const failedState = await updater.checkNow();
    expect(failedState.status).toBe("error");
    expect(failedState.checked).toBe(false);
    expect(failedState.error).toContain("checksum mismatch");
    expect(await realpath(join(installRoot, "current"))).toBe(
      join(installRoot, "0.1.2"),
    );

    corruptArchive = false;
    const mismatch = await updater.checkNow();
    expect(mismatch.error).toContain("did not match release 0.1.3");
    await expect(lstat(join(installRoot, "0.1.4"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    packed = valid;
    const readyState = await updater.checkNow();
    expect(readyState.status).toBe("ready");
    expect(readyState.checked).toBe(true);
    expect(readyState.availableVersion).toBe("0.1.3");
    expect(await realpath(join(installRoot, "current"))).toBe(
      join(installRoot, "0.1.2"),
    );

    // Restart stays available even if a scheduled check goes offline.
    unavailable = true;
    const recheck = updater.checkNow();
    expect(updater.getState().status).toBe("ready");
    expect(await recheck).toMatchObject({
      status: "ready",
      availableVersion: "0.1.3",
      error: null,
    });

    // Persisted switch error survives restart until cleared.
    await updater.recordSwitchError("Disk full during switch.");
    expect(updater.getState().switchError).toBe("Disk full during switch.");

    const activated = await updater.activatePendingUpdate(true);
    expect(activated?.version).toBe("0.1.3");
    expect(updater.getState().switchError).toBeNull();
    expect(await realpath(join(installRoot, "current"))).toBe(
      join(installRoot, "0.1.3"),
    );
    expect(
      (await readFile(join(installRoot, TRIAL_MARKER), "utf8")).trim(),
    ).toBe("0.1.3");
    expect(
      (await readFile(join(installRoot, ROLLBACK_MARKER), "utf8")).trim(),
    ).toBe("0.1.2");

    const confirmed = await confirmInstallTrial({
      installRoot,
      currentVersion: "0.1.3",
    });
    expect(confirmed).toEqual({ confirmed: true, previousVersion: "0.1.2" });
    expect(
      await lstat(join(installRoot, "0.1.2")).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(
      await lstat(join(installRoot, "0.1.0")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    updater.dispose();
  } finally {
    process.env.PATH = originalPath;
  }
});

test("opening an update without a display keeps it, while the same exit with one rolls back", async () => {
  const root = await makeTempDir("cutroom-updater-display-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const installRoot = join(dataHome, "cutroom/app");
  await installDesktop({
    source: await createFakePackage(
      join(root, "src-0.1.2"),
      "0.1.2",
      "#!/bin/sh\nexit 0\n",
    ),
    dataHome,
    binHome,
  });
  await stageInstallVersion({
    source: await createFakePackage(
      join(root, "src-0.1.3"),
      "0.1.3",
      "#!/bin/sh\nexit 1\n",
    ),
    installRoot,
  });
  const { executable } = await activateInstallVersion({
    installRoot,
    version: "0.1.3",
    previousVersion: "0.1.2",
    dataHome,
    binHome,
  });
  const open = (env: Record<string, string>, ...args: string[]) =>
    Bun.spawn([executable, ...args], {
      env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "", ...env },
    }).exited;

  expect(await open({})).toBe(1);
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.3"),
  );
  expect((await readFile(join(installRoot, TRIAL_MARKER), "utf8")).trim()).toBe(
    "0.1.3",
  );

  expect(await open({ DISPLAY: ":0" })).toBe(0);
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );
});

test("managed launcher rolls back only on non-zero exit, leaving trial intact on exit 0", async () => {
  const root = await makeTempDir("cutroom-updater-rollback-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const userDataDir = join(dataHome, "cutroom/desktop");
  const installRoot = join(dataHome, "cutroom/app");

  const pkg012 = await createFakePackage(
    join(root, "src-0.1.2"),
    "0.1.2",
    '#!/bin/sh\nprintf "ok-0.1.2:%s\\n" "$*"\n',
  );
  await installDesktop({ source: pkg012, dataHome, binHome });

  // Script exits 0 when passed "--exit-zero" (simulating double-launch/early quit/port conflict),
  // and exits 139 otherwise (simulating crash before opening window).
  const pkg013 = await createFakePackage(
    join(root, "src-0.1.3"),
    "0.1.3",
    '#!/bin/sh\nif [ "${1-}" = "--exit-zero" ]; then exit 0; fi\nexit 139\n',
  );
  await stageInstallVersion({ source: pkg013, installRoot });
  const activated = await activateInstallVersion({
    installRoot,
    version: "0.1.3",
    previousVersion: "0.1.2",
    dataHome,
    binHome,
  });

  // Exit 0 during trial MUST leave current and trial markers untouched.
  const zeroRun = Bun.spawn([activated.executable, "--exit-zero"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await zeroRun.exited).toBe(0);
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.3"),
  );
  expect((await readFile(join(installRoot, TRIAL_MARKER), "utf8")).trim()).toBe(
    "0.1.3",
  );
  expect(
    await lstat(join(installRoot, FAILED_MARKER)).then(
      () => true,
      () => false,
    ),
  ).toBe(false);

  // Non-zero exit during trial rolls back to 0.1.2, records 0.1.3 as failed, and launches 0.1.2.
  const crashRun = Bun.spawn([activated.executable, "hello"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await crashRun.exited).toBe(0);
  expect(await new Response(crashRun.stdout).text()).toBe("ok-0.1.2:hello\n");
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );
  expect(
    (await readFile(join(installRoot, FAILED_MARKER), "utf8")).trim(),
  ).toBe("0.1.3");

  // After rollback, updater absorbs 0.1.3 into failedVersions + lastRolledBackVersion and skips it.
  let downloadHits = 0;
  const feedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      if (pathname === "/releases/latest") {
        return Response.json({
          tag_name: "v0.1.3",
          assets: [
            {
              name: `cutroom-0.1.3-linux-${process.arch}.tar.gz`,
              browser_download_url: `${origin}/download/archive`,
            },
            {
              name: `cutroom-0.1.3-linux-${process.arch}.tar.gz.sha256`,
              browser_download_url: `${origin}/download/sha`,
            },
          ],
        });
      }
      downloadHits++;
      return new Response("should not be fetched", { status: 500 });
    },
  });
  servers.push(feedServer);

  const updater = createDesktopUpdater({
    currentVersion: "0.1.2",
    userDataDir,
    dataHome,
    binHome,
    feedUrl: `${feedServer.url.origin}/releases/latest`,
    isPackaged: true,
  });
  const afterRollback = await updater.init();
  expect(afterRollback.lastRolledBackVersion).toBe("0.1.3");
  const state = await updater.checkNow();
  expect(state.status).toBe("idle");
  expect(state.availableVersion).toBeNull();
  expect(downloadHits).toBe(0);
  updater.dispose();
});

test("Check now works immediately after switching off an automatic check", async () => {
  const root = await makeTempDir("cutroom-updater-cancel-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  await installDesktop({
    source: await createFakePackage(root, "0.1.2", "#!/bin/sh\nexit 0\n"),
    dataHome,
    binHome,
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let checks = 0;
  const feed = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      if (++checks === 1) {
        started.resolve();
        await finish.promise;
      }
      return Response.json({ tag_name: "v0.1.2", assets: [] });
    },
  });
  servers.push(feed);
  const updater = createDesktopUpdater({
    currentVersion: "0.1.2",
    userDataDir: join(root, "desktop"),
    dataHome,
    binHome,
    feedUrl: feed.url.href,
    isPackaged: true,
  });
  await updater.init();
  const automatic = updater.checkNow();
  try {
    await started.promise;
    await updater.setEnabled(false);
    expect(await updater.checkNow({ manual: true })).toMatchObject({
      status: "idle",
      checked: true,
      enabled: false,
    });
    expect(checks).toBe(2);
  } finally {
    finish.resolve();
    await automatic;
    await updater.dispose();
  }
});

test("Check now offers a version that failed to open, while background checks skip it", async () => {
  const root = await makeTempDir("cutroom-updater-retry-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const installRoot = join(dataHome, "cutroom/app");
  const { executable } = await installDesktop({
    source: await createFakePackage(
      join(root, "src-0.1.2"),
      "0.1.2",
      "#!/bin/sh\nexit 0\n",
    ),
    dataHome,
    binHome,
  });
  const packageParent = join(root, "src-0.1.3");
  const broken = await createFakePackage(
    packageParent,
    "0.1.3",
    "#!/bin/sh\nexit 1\n",
  );
  const packed = await packTarball(packageParent, basename(broken));
  const feedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      if (pathname === "/archive") return new Response(packed.bytes);
      if (pathname === "/sha") return new Response(packed.checksumText);
      return Response.json({
        tag_name: "v0.1.3",
        assets: [
          {
            name: packed.archiveName,
            browser_download_url: `${origin}/archive`,
          },
          {
            name: `${packed.archiveName}.sha256`,
            browser_download_url: `${origin}/sha`,
          },
        ],
      });
    },
  });
  servers.push(feedServer);
  const reopen = async () => {
    const updater = createDesktopUpdater({
      currentVersion: "0.1.2",
      userDataDir: join(dataHome, "cutroom/desktop"),
      dataHome,
      binHome,
      feedUrl: `${feedServer.url.origin}/latest`,
      isPackaged: true,
    });
    await updater.init();
    return updater;
  };
  // A rollback leaves the failed version on disk. Only the verified
  // download exits 1 here, so reusing this old copy would skip the rollback.
  await stageInstallVersion({
    source: await createFakePackage(
      join(root, "previous-attempt"),
      "0.1.3",
      "#!/bin/sh\nexit 0\n",
    ),
    installRoot,
  });
  await writeFile(join(installRoot, FAILED_MARKER), "0.1.3\n");

  const afterFailure = await reopen();
  expect((await afterFailure.checkNow()).status).toBe("idle");
  expect(await afterFailure.checkNow({ manual: true })).toMatchObject({
    status: "ready",
    availableVersion: "0.1.3",
    lastRolledBackVersion: null,
  });

  const beforeRetry = await reopen();
  expect(beforeRetry.getState()).toMatchObject({
    status: "ready",
    availableVersion: "0.1.3",
  });
  await beforeRetry.activatePendingUpdate();
  const retry = Bun.spawn([executable], {
    env: { ...process.env, DISPLAY: ":0" },
  });
  expect(await retry.exited).toBe(0);
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );

  const afterRetry = await reopen();
  expect(afterRetry.getState().lastRolledBackVersion).toBe("0.1.3");
  expect((await afterRetry.checkNow()).status).toBe("idle");
});

test("a settings folder that cannot be written fails the check and leaves the next one free", async () => {
  const root = await makeTempDir("cutroom-updater-readonly-");
  const dataHome = join(root, "share");
  const userDataDir = join(root, "desktop");
  await installDesktop({
    source: await createFakePackage(
      join(root, "src-0.1.2"),
      "0.1.2",
      "#!/bin/sh\nexit 0\n",
    ),
    dataHome,
    binHome: join(root, "bin"),
  });
  const feedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ tag_name: "v0.1.2", assets: [] }),
  });
  servers.push(feedServer);
  const updater = createDesktopUpdater({
    currentVersion: "0.1.2",
    userDataDir,
    dataHome,
    binHome: join(root, "bin"),
    feedUrl: `${feedServer.url.origin}/latest`,
    isPackaged: true,
  });
  await updater.init();
  await updater.recordSwitchError("The switch failed.");
  await rm(userDataDir, { recursive: true });
  await writeFile(userDataDir, "");

  await updater.checkNow({ manual: true }).catch(() => {});
  expect(updater.getState().status).toBe("error");
  await rm(userDataDir);
  expect(await updater.checkNow({ manual: true })).toMatchObject({
    status: "idle",
    checked: true,
    error: null,
  });
});

test("a download that is cut off says so, and what to do next", async () => {
  const root = await makeTempDir("cutroom-updater-cut-off-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  await installDesktop({
    source: await createFakePackage(
      join(root, "src-0.1.2"),
      "0.1.2",
      "#!/bin/sh\nexit 0\n",
    ),
    dataHome,
    binHome,
  });
  const archiveName = `cutroom-0.1.3-linux-${process.arch}.tar.gz`;
  let online = true;
  let stalled = false;
  const cutOff = Promise.withResolvers<void>();
  const feedServer = createHttpServer((request, response) => {
    const origin = `http://${request.headers.host}`;
    if (!online) return void response.destroy();
    if (request.url === "/latest")
      return void response.end(
        JSON.stringify({
          tag_name: "v0.1.3",
          assets: [
            { name: archiveName, browser_download_url: `${origin}/archive` },
            {
              name: `${archiveName}.sha256`,
              browser_download_url: `${origin}/sha`,
            },
          ],
        }),
      );
    if (request.url === "/sha")
      return void response.end(`${"0".repeat(64)}  ${archiveName}\n`);
    response.writeHead(200, { "Content-Length": 1_000_000 });
    response.write(Buffer.alloc(100_000));
    if (!stalled) void cutOff.promise.then(() => response.destroy());
  });
  await new Promise<void>((done) => feedServer.listen(0, "127.0.0.1", done));
  try {
    const { port } = feedServer.address() as AddressInfo;
    const updater = createDesktopUpdater({
      currentVersion: "0.1.2",
      userDataDir: join(root, "desktop"),
      dataHome,
      binHome,
      feedUrl: `http://127.0.0.1:${port}/latest`,
      isPackaged: true,
      downloadIdleMs: 500,
    });
    await updater.init();
    const check = updater.checkNow();
    try {
      await waitFor(() =>
        expect(updater.getState().download).toEqual({
          received: 100_000,
          total: 1_000_000,
        }),
      );
    } finally {
      cutOff.resolve();
    }
    expect(await check).toMatchObject({
      status: "error",
      availableVersion: "0.1.3",
      error:
        "The download stopped before it finished. Check your connection, then choose Check now to try again.",
    });
    expect(updater.getState().download).toBeUndefined();
    // A socket that stays open without sending more bytes must also allow a retry.
    await updater.setEnabled(false);
    stalled = true;
    expect(await updater.checkNow({ manual: true })).toMatchObject({
      status: "error",
      availableVersion: "0.1.3",
      error:
        "The download stopped before it finished. Check your connection, then choose Check now to try again.",
    });
    online = false;
    expect(await updater.checkNow({ manual: true })).toMatchObject({
      status: "error",
      availableVersion: null,
      error:
        "Cutroom could not reach the update server. Check your connection, then choose Check now to try again.",
    });
  } finally {
    feedServer.close();
  }
});
