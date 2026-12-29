import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { WorkStatusSchema, updateWaitReason } from "../shared/activeWork";
import { compareBaseVersion, parseBaseVersion } from "../shared/version";
import {
  activateInstallVersion,
  confirmInstallTrial,
  FAILED_MARKER,
  INSTALL_MARKER,
  rollbackInstallVersion,
  stageInstallVersion,
} from "../../scripts/install";

const execFileAsync = promisify(execFile);

const DEFAULT_FEED_URL =
  "https://api.github.com/repos/AksharP5/cutroom/releases/latest";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_CHECK_DELAY_MS = 15_000;
const DEFAULT_STALE_TEMP_MAX_AGE_MS = 10 * 60 * 1000;

const STABLE_RELEASE_VERSION = /^v?(\d+\.\d+\.\d+)$/;
const SHA256_LINE = /^([0-9a-fA-F]{64})\s+\*?([^\r\n]+)$/;

export type RestartResult =
  { ok: true } | { ok: false; reason: string; waiting?: boolean };

type Transfer = { received: number; total: number | null };

export interface DesktopUpdateState {
  supported: boolean;
  enabled: boolean;
  currentVersion: string;
  status: "idle" | "checking" | "downloading" | "preparing" | "ready" | "error";
  download?: Transfer;
  checked: boolean;
  /** With the status "error", the version whose download failed; null when the check itself did. */
  availableVersion: string | null;
  error: string | null;
  lastRolledBackVersion: string | null;
  switchError: string | null;
}

const PersistedUpdaterSchema = z.object({
  autoUpdate: z.boolean().default(true),
  pending: z
    .object({
      version: z.string(),
      previousVersion: z.string(),
    })
    .optional(),
  failedVersions: z.array(z.string()).default([]),
  lastRolledBackVersion: z.string().nullable().default(null),
  switchError: z.string().nullable().default(null),
});

type PersistedUpdater = z.infer<typeof PersistedUpdaterSchema>;

const ReleaseAssetSchema = z.object({
  name: z.string(),
  browser_download_url: z.string(),
  size: z.number().int().positive().nullable().catch(null),
});

const ReleaseResponseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  assets: z.array(ReleaseAssetSchema),
});

/**
 * Only stable X.Y.Z releases with a strictly higher base version than the current
 * build qualify as updates. A main build such as 0.1.2-main.dd619409 stays put
 * against 0.1.2 and only moves forward to 0.1.3 or higher.
 */
export function selectUpdateCandidate(
  currentVersion: string,
  releaseTagOrVersion: string,
): string | null {
  const stable = STABLE_RELEASE_VERSION.exec(releaseTagOrVersion.trim())?.[1];
  if (!stable) return null;
  if (!parseBaseVersion(currentVersion)) return null;
  return compareBaseVersion(stable, currentVersion) > 0 ? stable : null;
}

export function parseSha256Checksum(
  text: string,
  expectedFilename: string,
): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = SHA256_LINE.exec(line);
    if (!match) continue;
    const digest = match[1]!.toLowerCase();
    const filename = basename(match[2]!.trim());
    if (filename === expectedFilename) return digest;
  }
  throw new Error(`Checksum file does not contain ${expectedFilename}.`);
}

/** Why an update must wait, or null when the server is idle. */
export async function checkServerBusy(
  baseUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  const body: unknown = await fetch(
    `${baseUrl}/api/cutroom/status?detail=work`,
    {
      signal: AbortSignal.timeout(options.timeoutMs ?? 1_500),
    },
  )
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined);
  return updateWaitReason(WorkStatusSchema.safeParse(body).data?.activeWork);
}

function assertAllowedDownloadUrl(rawUrl: string, allowLoopbackHttp: boolean) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "https:") return parsed;
  if (
    allowLoopbackHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  )
    return parsed;
  throw new Error(`Refusing insecure update URL: ${rawUrl}`);
}

function isLoopbackUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

const connectionLost = (what: string) => (cause: unknown) => {
  throw new Error(
    `${what} Check your connection, then choose Check now to try again.`,
    { cause },
  );
};

const downloadStopped = connectionLost(
  "The download stopped before it finished.",
);

async function writeJsonAtomically(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function isManagedInstall(installRoot: string, currentVersion: string) {
  const manifestPath = join(installRoot, currentVersion, INSTALL_MARKER);
  return lstat(manifestPath).then(
    (info) => info.isFile(),
    () => false,
  );
}

async function listTarEntries(
  archivePath: string,
  signal: AbortSignal,
): Promise<string[]> {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    signal,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function validateArchiveEntries(
  entries: readonly string[],
  expectedRoot: string,
) {
  if (entries.length === 0) throw new Error("Update archive is empty.");
  const prefix = `${expectedRoot}/`;
  for (const raw of entries) {
    const entry = raw.startsWith("./") ? raw.slice(2) : raw;
    if (entry.startsWith("/"))
      throw new Error(`Refusing absolute archive entry: ${raw}`);
    const segments = entry.split("/");
    if (segments.includes(".."))
      throw new Error(`Refusing parent-traversal archive entry: ${raw}`);
    if (entry !== expectedRoot && !entry.startsWith(prefix))
      throw new Error(`Unexpected top-level archive entry: ${raw}`);
  }
}

export async function sweepStaleInstallTemps(
  installRoot: string,
  options: { maxAgeMs?: number; keepNames?: ReadonlySet<string> } = {},
): Promise<string[]> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_TEMP_MAX_AGE_MS;
  const now = Date.now();
  const entries = await readdir(installRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const removed: string[] = [];
  for (const entry of entries) {
    if (
      !entry.name.startsWith(".update-") &&
      !entry.name.startsWith(".install-")
    )
      continue;
    if (!entry.isDirectory()) continue;
    if (options.keepNames?.has(entry.name)) continue;
    const entryPath = join(installRoot, entry.name);
    const info = await lstat(entryPath).catch(() => undefined);
    if (!info || !info.isDirectory()) continue;
    if (now - info.mtimeMs < maxAgeMs) continue;
    await rm(entryPath, { recursive: true, force: true }).catch(() => {});
    removed.push(entry.name);
  }
  return removed;
}

async function downloadAndVerifyArchive(options: {
  archiveUrl: string;
  progress: Transfer;
  expectedDigest: string;
  destination: string;
  allowLoopbackHttp: boolean;
  userAgent: string;
  signal: AbortSignal;
  idleMs: number;
}) {
  assertAllowedDownloadUrl(options.archiveUrl, options.allowLoopbackHttp);
  const stalled = new AbortController();
  const signal = AbortSignal.any([options.signal, stalled.signal]);
  const timer = setTimeout(() => stalled.abort(), options.idleMs);
  try {
    const response = await fetch(options.archiveUrl, {
      headers: { "User-Agent": options.userAgent },
      redirect: "follow",
      signal,
    }).catch(downloadStopped);
    timer.refresh();
    if (!response.ok || !response.body)
      throw new Error(`Update download failed (${response.status}).`);
    assertAllowedDownloadUrl(response.url, options.allowLoopbackHttp);
    const length = Number(response.headers.get("content-length"));
    if (
      Number.isSafeInteger(length) &&
      length > 0 &&
      !response.headers.has("content-encoding")
    )
      options.progress.total = length;
    const hash = createHash("sha256");
    await pipeline(
      response.body,
      async function* (chunks) {
        try {
          for await (const chunk of chunks) {
            timer.refresh();
            hash.update(chunk);
            options.progress.received += chunk.byteLength;
            yield chunk;
          }
        } catch (error) {
          downloadStopped(error);
        }
      },
      createWriteStream(options.destination, { mode: 0o600 }),
      { signal },
    );
    const actualDigest = hash.digest("hex");
    if (actualDigest !== options.expectedDigest.toLowerCase())
      throw new Error(
        `Downloaded archive checksum mismatch (expected ${options.expectedDigest}, got ${actualDigest}).`,
      );
  } catch (error) {
    if (stalled.signal.aborted) downloadStopped(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface DesktopUpdaterOptions {
  currentVersion: string;
  userDataDir: string;
  dataHome: string;
  binHome: string;
  installRoot?: string;
  arch?: string;
  feedUrl?: string;
  checkDelayMs?: number;
  checkIntervalMs?: number;
  downloadIdleMs?: number;
  staleTempMaxAgeMs?: number;
  isPackaged?: boolean;
  onChange?: (state: DesktopUpdateState) => void;
}

export function createDesktopUpdater(options: DesktopUpdaterOptions) {
  const arch = options.arch ?? process.arch;
  const installRoot = resolve(
    options.installRoot ?? join(options.dataHome, "cutroom/app"),
  );
  const statePath = join(options.userDataDir, "updater.json");
  const feedUrl = options.feedUrl || DEFAULT_FEED_URL;
  const allowLoopbackHttp = Boolean(options.feedUrl && isLoopbackUrl(feedUrl));
  const checkDelayMs = options.checkDelayMs ?? INITIAL_CHECK_DELAY_MS;
  const checkIntervalMs = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
  const staleTempMaxAgeMs =
    options.staleTempMaxAgeMs ?? DEFAULT_STALE_TEMP_MAX_AGE_MS;
  const userAgent = `Cutroom/${options.currentVersion}`;

  let supported = false;
  let persisted: PersistedUpdater = {
    autoUpdate: true,
    failedVersions: [],
    lastRolledBackVersion: null,
    switchError: null,
  };
  let status: DesktopUpdateState["status"] = "idle";
  let download: Transfer = { received: 0, total: null };
  let checked = false;
  let availableVersion: string | null = null;
  let errorMessage: string | null = null;
  let activeRun: AbortController | null = null;
  let activeCheckPromise: Promise<unknown> | null = null;
  let activeStagingName: string | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const snapshot = (): DesktopUpdateState => ({
    supported,
    enabled: persisted.autoUpdate,
    currentVersion: options.currentVersion,
    status,
    download: status === "downloading" ? { ...download } : undefined,
    checked,
    availableVersion,
    error: errorMessage,
    lastRolledBackVersion: persisted.lastRolledBackVersion,
    switchError: persisted.switchError,
  });

  const emit = () => {
    options.onChange?.(snapshot());
  };

  async function loadPersisted(): Promise<PersistedUpdater> {
    const raw = await readFile(statePath, "utf8").catch(() => undefined);
    if (!raw)
      return {
        autoUpdate: true,
        failedVersions: [],
        lastRolledBackVersion: null,
        switchError: null,
      };
    try {
      return PersistedUpdaterSchema.parse(JSON.parse(raw));
    } catch {
      return {
        autoUpdate: true,
        failedVersions: [],
        lastRolledBackVersion: null,
        switchError: null,
      };
    }
  }

  async function savePersisted() {
    await writeJsonAtomically(statePath, persisted);
  }

  async function absorbFailedMarker() {
    const markerPath = join(installRoot, FAILED_MARKER);
    const failed = (
      await readFile(markerPath, "utf8").catch(() => undefined)
    )?.trim();
    if (!failed) return;
    const failedVersions = persisted.failedVersions.includes(failed)
      ? persisted.failedVersions
      : [...persisted.failedVersions, failed];
    persisted = {
      ...persisted,
      failedVersions,
      lastRolledBackVersion: failed,
      pending:
        persisted.pending?.version === failed ? undefined : persisted.pending,
    };
    await savePersisted();
    await rm(markerPath, { force: true });
    emit();
  }

  async function init() {
    persisted = await loadPersisted();
    supported =
      process.platform === "linux" &&
      Boolean(options.isPackaged || options.feedUrl) &&
      (await isManagedInstall(installRoot, options.currentVersion));
    await absorbFailedMarker();
    if (supported) {
      await sweepStaleInstallTemps(installRoot, {
        maxAgeMs: staleTempMaxAgeMs,
        keepNames: activeStagingName ? new Set([activeStagingName]) : undefined,
      });
    }
    if (persisted.switchError) errorMessage = persisted.switchError;
    if (persisted.pending) {
      const pendingVersion = persisted.pending.version;
      const stillValid =
        supported &&
        selectUpdateCandidate(options.currentVersion, pendingVersion) ===
          pendingVersion &&
        !persisted.failedVersions.includes(pendingVersion) &&
        (await isManagedInstall(installRoot, pendingVersion));
      if (stillValid) {
        status = "ready";
        availableVersion = pendingVersion;
      } else {
        persisted = { ...persisted, pending: undefined };
        await savePersisted();
      }
    }
    emit();
    return snapshot();
  }

  async function checkNow(
    checkOptions: { manual?: boolean } = {},
  ): Promise<DesktopUpdateState> {
    const manual = Boolean(checkOptions.manual);
    // A cancelled check can still be unwinding after Settings enables Check now.
    // Let it finish cleanup before admitting the retry.
    if (activeCheckPromise && (!activeRun || activeRun.signal.aborted))
      await activeCheckPromise;
    if (disposed || !supported) return snapshot();
    if (!manual && !persisted.autoUpdate) return snapshot();
    if (activeRun) return snapshot();
    const controller = new AbortController();
    activeRun = controller;
    let resolveRun!: () => void;
    activeCheckPromise = new Promise<void>((done) => {
      resolveRun = done;
    });
    // A scheduled check may find a newer release, but the staged one stays
    // available to restart until another verified package replaces it.
    const ready = manual ? undefined : persisted.pending;
    status = ready ? "ready" : "checking";
    availableVersion = persisted.pending?.version ?? null;
    errorMessage = null;
    let stagingDir: string | undefined;
    try {
      if (persisted.switchError) {
        persisted = { ...persisted, switchError: null };
        await savePersisted();
      }
      emit();
      assertAllowedDownloadUrl(feedUrl, allowLoopbackHttp);
      const releaseResponse = await fetch(feedUrl, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": userAgent,
        },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15_000),
        ]),
      }).catch(connectionLost("Cutroom could not reach the update server."));
      if (!releaseResponse.ok)
        throw new Error(
          `Release check failed with status ${releaseResponse.status}.`,
        );
      const release = ReleaseResponseSchema.parse(await releaseResponse.json());
      if (release.draft || release.prerelease) {
        checked = true;
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
        emit();
        return snapshot();
      }
      const nextVersion = selectUpdateCandidate(
        options.currentVersion,
        release.tag_name,
      );
      if (
        !nextVersion ||
        (!manual && persisted.failedVersions.includes(nextVersion)) ||
        persisted.pending?.version === nextVersion
      ) {
        checked = true;
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
        emit();
        return snapshot();
      }
      const archiveName = `cutroom-${nextVersion}-linux-${arch}.tar.gz`;
      const checksumName = `${archiveName}.sha256`;
      const archiveAsset = release.assets.find(
        (asset) => asset.name === archiveName,
      );
      const checksumAsset = release.assets.find(
        (asset) => asset.name === checksumName,
      );
      if (!archiveAsset || !checksumAsset) {
        checked = true;
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
        emit();
        return snapshot();
      }

      download = { received: 0, total: archiveAsset.size };
      if (!ready) {
        status = "downloading";
        availableVersion = nextVersion;
        emit();
      }

      assertAllowedDownloadUrl(
        checksumAsset.browser_download_url,
        allowLoopbackHttp,
      );
      const checksumResponse = await fetch(checksumAsset.browser_download_url, {
        headers: { "User-Agent": userAgent },
        redirect: "follow",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15_000),
        ]),
      }).catch(downloadStopped);
      if (!checksumResponse.ok)
        throw new Error(
          `Checksum download failed with status ${checksumResponse.status}.`,
        );
      assertAllowedDownloadUrl(checksumResponse.url, allowLoopbackHttp);
      const expectedDigest = parseSha256Checksum(
        await checksumResponse.text().catch(downloadStopped),
        archiveName,
      );

      await mkdir(installRoot, { recursive: true });
      stagingDir = await mkdtemp(join(installRoot, ".update-"));
      activeStagingName = basename(stagingDir);
      const archivePath = join(stagingDir, archiveName);
      await downloadAndVerifyArchive({
        archiveUrl: archiveAsset.browser_download_url,
        progress: download,
        expectedDigest,
        destination: archivePath,
        allowLoopbackHttp,
        userAgent,
        signal: controller.signal,
        idleMs: options.downloadIdleMs ?? 30_000,
      });

      controller.signal.throwIfAborted();
      if (!ready) {
        status = "preparing";
        emit();
      }
      const expectedRoot = `cutroom-${nextVersion}-linux-${arch}`;
      const entries = await listTarEntries(archivePath, controller.signal);
      validateArchiveEntries(entries, expectedRoot);

      const extractDir = join(stagingDir, "extract");
      await mkdir(extractDir, { recursive: true });
      await execFileAsync(
        "tar",
        ["-xzf", archivePath, "--no-same-owner", "-C", extractDir],
        { signal: controller.signal },
      );

      const staged = await stageInstallVersion({
        unpackedUpdate: join(extractDir, expectedRoot),
        expectedVersion: nextVersion,
        retryFailed: manual && persisted.failedVersions.includes(nextVersion),
        installRoot,
      });

      if (controller.signal.aborted || (!manual && !persisted.autoUpdate)) {
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
        emit();
        return snapshot();
      }
      persisted = {
        ...persisted,
        pending: {
          version: staged.version,
          previousVersion: options.currentVersion,
        },
        failedVersions: persisted.failedVersions.filter(
          (version) => version !== staged.version,
        ),
        lastRolledBackVersion: null,
        switchError: null,
      };
      await savePersisted();
      checked = true;
      status = "ready";
      availableVersion = staged.version;
      errorMessage = null;
      emit();
      return snapshot();
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
      } else if (ready && persisted.pending === ready) {
        console.warn("Cutroom could not check for a newer update:", error);
      } else {
        status = persisted.pending ? "ready" : "error";
        availableVersion = persisted.pending?.version ?? availableVersion;
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      emit();
      return snapshot();
    } finally {
      if (activeRun === controller) activeRun = null;
      activeStagingName = null;
      if (stagingDir)
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      resolveRun();
      activeCheckPromise = null;
    }
  }

  function startSchedule() {
    stopSchedule();
    if (disposed || !supported || !persisted.autoUpdate) return;
    delayTimer = setTimeout(() => {
      delayTimer = undefined;
      void checkNow();
      intervalTimer = setInterval(() => {
        void checkNow();
      }, checkIntervalMs);
    }, checkDelayMs);
  }

  function stopSchedule() {
    if (delayTimer) clearTimeout(delayTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    delayTimer = undefined;
    intervalTimer = undefined;
  }

  async function setEnabled(enabled: boolean): Promise<DesktopUpdateState> {
    persisted = { ...persisted, autoUpdate: enabled };
    await savePersisted();
    if (!enabled) {
      stopSchedule();
      activeRun?.abort();
      if (
        status === "checking" ||
        status === "downloading" ||
        status === "preparing"
      ) {
        status = persisted.pending ? "ready" : "idle";
        availableVersion = persisted.pending?.version ?? null;
      }
    } else if (supported) {
      startSchedule();
      void checkNow();
    }
    emit();
    return snapshot();
  }

  async function confirmLaunch() {
    if (!supported) return { confirmed: false, previousVersion: null };
    const result = await confirmInstallTrial({
      installRoot,
      currentVersion: options.currentVersion,
      binHome: options.binHome,
    });
    if (result.confirmed && persisted.lastRolledBackVersion) {
      persisted = { ...persisted, lastRolledBackVersion: null };
      await savePersisted();
      emit();
    }
    await absorbFailedMarker();
    return result;
  }

  async function rollbackFailedTrial() {
    if (process.platform !== "linux") return null;
    const rolled = await rollbackInstallVersion({
      installRoot,
      expectedVersion: options.currentVersion,
    });
    if (!rolled) return null;
    const current = await loadPersisted();
    const failedVersions = current.failedVersions.includes(
      rolled.rolledBackFrom,
    )
      ? current.failedVersions
      : [...current.failedVersions, rolled.rolledBackFrom];
    persisted = {
      ...current,
      pending:
        current.pending?.version === rolled.rolledBackFrom
          ? undefined
          : current.pending,
      failedVersions,
      lastRolledBackVersion: rolled.rolledBackFrom,
    };
    await savePersisted();
    return rolled;
  }

  async function recordSwitchError(message: string) {
    persisted = { ...persisted, switchError: message };
    errorMessage = message;
    await savePersisted();
    emit();
  }

  async function activatePendingUpdate(force = false) {
    if (!supported || !persisted.pending) return null;
    if (!force && !persisted.autoUpdate) return null;
    const target = persisted.pending;
    const activated = await activateInstallVersion({
      installRoot,
      version: target.version,
      previousVersion: options.currentVersion,
      dataHome: options.dataHome,
      binHome: options.binHome,
    });
    persisted = { ...persisted, pending: undefined, switchError: null };
    await savePersisted();
    status = "idle";
    availableVersion = null;
    errorMessage = null;
    emit();
    return activated;
  }

  async function dispose() {
    disposed = true;
    stopSchedule();
    activeRun?.abort();
    if (activeCheckPromise) {
      await Promise.race([
        activeCheckPromise,
        new Promise((done) => setTimeout(done, 2_000)),
      ]);
    }
  }

  return {
    init,
    getState: snapshot,
    isEnabled: () => persisted.autoUpdate,
    hasPendingUpdate: () => Boolean(supported && persisted.pending),
    setEnabled,
    checkNow,
    startSchedule,
    confirmLaunch,
    rollbackFailedTrial,
    recordSwitchError,
    activatePendingUpdate,
    dispose,
  };
}
