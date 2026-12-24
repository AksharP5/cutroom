import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  activateInstallVersion,
  confirmInstallTrial,
  FAILED_MARKER,
  installDesktop,
  ROLLBACK_MARKER,
  stageInstallVersion,
  TRIAL_MARKER,
} from "../scripts/install";
import { connectLocalServer } from "../src/desktop/runtime";
import {
  createDesktopUpdater,
  parseSha256Checksum,
  selectUpdateCandidate,
  validateArchiveEntries,
} from "../src/desktop/updater";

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

test("connectLocalServer refuses to attach to a mismatched Cutroom server version", async () => {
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

  await expect(
    connectLocalServer({
      root: "/unused",
      baseUrl: oldServer.url.origin,
      expectedVersion: "0.1.3",
      allowFallbackPort: false,
    }),
  ).rejects.toThrow("already running on port");
});

test("updater downloads, verifies SHA-256, stages without switching yet, activates with trial markers, and keeps previous version", async () => {
  const root = await makeTempDir("cutroom-updater-flow-");
  const dataHome = join(root, "share");
  const binHome = join(root, "bin");
  const userDataDir = join(dataHome, "cutroom/desktop");
  const installRoot = join(dataHome, "cutroom/app");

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
  const packed = await packTarball(pkg013Parent, basename(pkg013));

  let corruptArchive = true;
  const feedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      if (pathname === "/releases/latest") {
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

  // Bad checksum is rejected cleanly without staging or flipping current.
  const failedState = await updater.checkNow();
  expect(failedState.status).toBe("error");
  expect(failedState.error).toContain("checksum mismatch");
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );

  // Valid checksum downloads and stages 0.1.3 without flipping current yet.
  corruptArchive = false;
  const readyState = await updater.checkNow();
  expect(readyState.status).toBe("ready");
  expect(readyState.availableVersion).toBe("0.1.3");
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );
  expect(
    await lstat(join(installRoot, "0.1.3")).then((info) => info.isDirectory()),
  ).toBe(true);

  // Activating switches current to 0.1.3 and records trial + rollback markers.
  const activated = await updater.activatePendingUpdate(true);
  expect(activated?.version).toBe("0.1.3");
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.3"),
  );
  expect((await readFile(join(installRoot, TRIAL_MARKER), "utf8")).trim()).toBe(
    "0.1.3",
  );
  expect(
    (await readFile(join(installRoot, ROLLBACK_MARKER), "utf8")).trim(),
  ).toBe("0.1.2");

  // Confirming launch clears trial markers, keeps 0.1.3 + 0.1.2, and prunes 0.1.0.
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
});

test("managed launcher rolls back automatically if a newly activated version crashes before opening its window", async () => {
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

  const pkg013Parent = join(root, "src-0.1.3");
  const pkg013 = await createFakePackage(
    pkg013Parent,
    "0.1.3",
    "#!/bin/sh\nexit 139\n",
  );
  await stageInstallVersion({ source: pkg013, installRoot });
  const activated = await activateInstallVersion({
    installRoot,
    version: "0.1.3",
    previousVersion: "0.1.2",
    dataHome,
    binHome,
  });

  // Launching through the managed wrapper hits the broken 0.1.3, rolls back to 0.1.2, and launches 0.1.2.
  const run = Bun.spawn([activated.executable, "hello"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await run.exited).toBe(0);
  expect(await new Response(run.stdout).text()).toBe("ok-0.1.2:hello\n");
  expect(await realpath(join(installRoot, "current"))).toBe(
    join(installRoot, "0.1.2"),
  );
  expect(
    (await readFile(join(installRoot, FAILED_MARKER), "utf8")).trim(),
  ).toBe("0.1.3");

  // After rollback, the updater absorbs 0.1.3 into failedVersions and does not re-download it.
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
  await updater.init();
  const state = await updater.checkNow();
  expect(state.status).toBe("idle");
  expect(state.availableVersion).toBeNull();
  expect(downloadHits).toBe(0);
  updater.dispose();
});

test("connectLocalServer falls back to a free port when an older Cutroom version occupies the default port", async () => {
  const root = await makeTempDir("cutroom-fallback-port-");
  const oldServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ app: "cutroom", ok: true, version: "0.0.1" }),
  });
  servers.push(oldServer);

  const dataDir = join(root, "data");
  const projectsDir = join(root, "projects");
  const connection = await connectLocalServer({
    root: process.cwd(),
    baseUrl: oldServer.url.origin,
    expectedVersion: "0.1.2",
    allowFallbackPort: true,
    env: {
      ...process.env,
      CUTROOM_BUN_PATH: process.execPath,
      CUTROOM_DATA_DIR: dataDir,
      CUTROOM_PROJECTS_DIR: projectsDir,
    },
  });
  try {
    expect(connection.owned).toBe(true);
    expect(connection.baseUrl).not.toBe(oldServer.url.origin);
    expect(connection.version).toBe("0.1.2");
    const statusResponse = await fetch(
      `${connection.baseUrl}/api/cutroom/status`,
    );
    expect(statusResponse.ok).toBe(true);
    const statusBody = (await statusResponse.json()) as {
      activeWork?: { exporting: boolean; agentRunning: boolean };
    };
    expect(statusBody.activeWork).toEqual({
      exporting: false,
      agentRunning: false,
    });
    // No update route exists on the local server.
    expect(
      (await fetch(`${connection.baseUrl}/api/cutroom/updates`)).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${connection.baseUrl}/api/cutroom/update`, {
          method: "POST",
          headers: { origin: connection.baseUrl },
        })
      ).status,
    ).toBe(404);
  } finally {
    await connection.stop();
  }
}, 20_000);
