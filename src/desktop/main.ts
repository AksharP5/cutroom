import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import {
  cancelMediaImport,
  importSocketPath,
  requestMediaImport,
} from "../local/mediaImport";
import {
  connectLocalServer,
  localServerUrl,
  PortConflictError,
  requestStop,
} from "../local/server";
import type { LocalServer } from "../local/server";
import { workStatusUnavailable, updateWaitReason } from "../shared/activeWork";
import { MediaImportSchema } from "../shared/media";
import { desktopPermission } from "./permissions";
import { isApplicationUrl } from "./runtime";
import {
  checkServerBusy,
  createDesktopUpdater,
  type RestartResult,
  type DesktopUpdateState,
} from "./updater";

app.setName("Cutroom");
app.commandLine.appendSwitch("enable-blink-features", "CanvasDrawElement");
app.commandLine.appendSwitch(
  "enable-features",
  "IsolateSandboxedIframes:grouping/per-document",
);
if (process.platform === "linux") {
  app.setDesktopName("io.github.AksharP5.Cutroom.desktop");
  // By default Chromium copies software-decoded video into native GPU buffers. On NVIDIA
  // (driver 615, Wayland) those frames draw with the BT.601 matrix whatever the video is
  // tagged, so BT.709 footage was up to 22/255 off. Plain texture uploads keep the tagged
  // matrix and measured no playback cost; see scripts/desktop-colour.ts.
  app.commandLine.appendSwitch("disable-gpu-memory-buffer-video-frames");
}
// Match the server's data folder; XDG_DATA_HOME affects only the desktop install location.
const dataDir = resolve(
  process.env.CUTROOM_DATA_DIR || join(homedir(), ".local", "share", "cutroom"),
);
const installDataHome = resolve(
  process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
);
const binHome = resolve(
  process.env.CUTROOM_BIN_HOME || join(homedir(), ".local", "bin"),
);
const userData = join(dataDir, "desktop");
mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
if (process.env.CUTROOM_NO_SANDBOX === "1")
  app.commandLine.appendSwitch("no-sandbox");

let window: BrowserWindow | undefined;
let server: LocalServer | undefined;
let updater: ReturnType<typeof createDesktopUpdater> | undefined;
let quitting = false;
let windowShown = false;
// Only an explicit update restart carries the current project to the next window.
const updateHash = process.env.CUTROOM_UPDATE_HASH ?? "";
delete process.env.CUTROOM_UPDATE_HASH;
let restart: { hash: string } | undefined;
let waiting: AbortController | undefined;
const lifetime = new AbortController();
let startup: Promise<void> | undefined;

function openExternal(url: string) {
  try {
    if (["https:", "http:"].includes(new URL(url).protocol))
      void shell
        .openExternal(url)
        .catch((error: unknown) =>
          console.error("The link could not be opened:", error),
        );
  } catch {
    /* Invalid links do not leave the editor. */
  }
}

async function readAppVersion(root: string): Promise<string> {
  const raw = await readFile(join(root, "package.json"), "utf8");
  const parsed = z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(raw));
  return parsed.version;
}

/** Null once the server has refused new work and is stopping; otherwise why it must stay up. */
async function stopForUpdate({
  baseUrl,
  owned,
  stop,
}: LocalServer): Promise<string | null> {
  if (owned) {
    const reason = await checkServerBusy(baseUrl);
    if (!reason) await stop();
    return reason;
  }
  const answer = await requestStop(
    importSocketPath(baseUrl, dataDir),
    "window",
  );
  if (answer === "stopping") return null;
  return updateWaitReason(answer?.work) ?? workStatusUnavailable;
}

/** Leaves the port free for the version a failed update goes back to. */
async function leaveServer() {
  if (!server) return;
  const { baseUrl, closed, stop } = server;
  const stopping = await requestStop(
    importSocketPath(baseUrl, dataDir),
    "window",
  ).catch(() => undefined);
  await stop();
  if (stopping !== "stopping") return;
  await Promise.race([closed, new Promise((done) => setTimeout(done, 5_000))]);
}

function currentExecutablePath(): string {
  const installRoot = resolve(
    process.env.CUTROOM_UPDATE_INSTALL_ROOT ??
      join(installDataHome, "cutroom/app"),
  );
  return app.isPackaged
    ? join(installRoot, "current", "cutroom")
    : process.execPath;
}

function relaunchExecutable(executablePath: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CUTROOM_MANAGED_LAUNCHER;
  if (restart) env.CUTROOM_UPDATE_HASH = restart.hash;
  const passthroughArgs = app.isPackaged ? process.argv.slice(1) : [];
  app.releaseSingleInstanceLock();
  const child = spawn(executablePath, passthroughArgs, {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
}

const headless = () =>
  app.commandLine.getSwitchValue("ozone-platform") === "headless" ||
  (process.platform === "linux" &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY);

function showStartupError(message: string) {
  console.error(message);
  if (!headless()) dialog.showErrorBox("Cutroom could not open", message);
}

/** Stays up while another version finishes its work, and says what that is. */
function showWaiting(message: string, version: string) {
  waiting?.abort();
  const current = new AbortController();
  waiting = current;
  console.log(message);
  if (headless()) return;
  void dialog
    .showMessageBox({
      type: "info",
      message,
      detail: `Cutroom ${version} opens when it is done.`,
      buttons: ["Quit"],
      signal: current.signal,
    })
    .then(() => {
      if (!current.signal.aborted) app.quit();
    });
}

async function connect(root: string, version: string) {
  const joined = await connectLocalServer({
    root,
    baseUrl: localServerUrl(process.env.CUTROOM_PORT),
    expectedVersion: version,
    runtimeBin: app.isPackaged
      ? join(process.resourcesPath, "runtime", "bin")
      : undefined,
    client: "window",
    onBusy: (message) => showWaiting(message, version),
    signal: lifetime.signal,
  }).finally(() => waiting?.abort());
  server = joined;
  // Someone may stop the server by hand while the window still needs one.
  void joined.closed
    ?.then(async () => {
      if (window && server === joined) await connect(root, version);
    })
    .catch((error: unknown) => {
      if (!quitting)
        showStartupError(
          error instanceof Error ? error.message : String(error),
        );
    });
  return joined;
}

function broadcastUpdateState(state: DesktopUpdateState) {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
    window.webContents.send("cutroom:update-changed", state);
}

async function start() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const root = resolve(process.env.CUTROOM_ROOT || app.getAppPath());
  const currentVersion = await readAppVersion(root);
  const checkDelayMs = process.env.CUTROOM_UPDATE_CHECK_DELAY_MS
    ? Number(process.env.CUTROOM_UPDATE_CHECK_DELAY_MS)
    : undefined;
  updater = createDesktopUpdater({
    currentVersion,
    userDataDir: userData,
    dataHome: installDataHome,
    binHome,
    installRoot: process.env.CUTROOM_UPDATE_INSTALL_ROOT,
    feedUrl: process.env.CUTROOM_UPDATE_FEED_URL,
    checkDelayMs:
      checkDelayMs !== undefined && Number.isFinite(checkDelayMs)
        ? Math.max(0, checkDelayMs)
        : undefined,
    isPackaged: app.isPackaged,
    onChange: broadcastUpdateState,
  });
  await updater.init();

  const { baseUrl } = await connect(root, currentVersion);
  if (quitting) return;
  const compositing = app.getGPUFeatureStatus().gpu_compositing;
  window = new BrowserWindow({
    title: "Cutroom",
    width: 1640,
    height: 1040,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: "#0a0a0a",
    autoHideMenuBar: true,
    show: false,
    icon: join(root, "src", "desktop", "icon.png"),
    webPreferences: {
      additionalArguments: compositing
        ? [`--cutroom-gpu=${compositing.startsWith("enabled") ? 1 : 0}`]
        : [],
      preload: resolve(
        app.getAppPath(),
        app.isPackaged ? "desktop/preload.cjs" : "preload.cjs",
      ),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      autoplayPolicy: "document-user-activation-required",
    },
  });
  const fromCutroom = (event: IpcMainInvokeEvent) =>
    event.sender === window?.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    isApplicationUrl(event.senderFrame.url, baseUrl);
  const importSocket = importSocketPath(baseUrl, dataDir);
  ipcMain.handle("cutroom:import-media", async (event, value: unknown) => {
    if (!fromCutroom(event))
      throw new Error("Only Cutroom can import local media.");
    const { projectId, paths, id } = MediaImportSchema.extend({
      projectId: z.string().min(1),
      id: z.uuid(),
    }).parse(value);
    return requestMediaImport(importSocket, projectId, paths, {
      id,
      outlivesCaller: true,
      progress: (progress) => {
        if (!event.sender.isDestroyed())
          event.sender.send("cutroom:import-progress", id, progress);
      },
    });
  });
  ipcMain.handle("cutroom:cancel-import", async (event, value: unknown) => {
    if (!fromCutroom(event))
      throw new Error("Only Cutroom can cancel a media import.");
    const { projectId, id } = z
      .object({ projectId: z.string().min(1), id: z.uuid() })
      .parse(value);
    await cancelMediaImport(importSocket, projectId, id);
  });
  ipcMain.handle("cutroom:reveal", async (event, value: unknown) => {
    if (!fromCutroom(event)) throw new Error("Only Cutroom can reveal a file.");
    // Showing a file opens nothing; a missing one is refused here by name.
    shell.showItemInFolder(
      await realpath(z.string().refine(isAbsolute).parse(value)),
    );
  });
  ipcMain.handle("cutroom:export-file", async (event, value: unknown) => {
    if (!fromCutroom(event))
      throw new Error("Only Cutroom can open an export.");
    const input = z
      .object({
        path: z.string().refine(isAbsolute),
        action: z.enum(["open", "reveal"]),
      })
      .parse(value);
    const path = await realpath(input.path);
    if (
      !/\.(mp4|mov|webm|gif|wav)$/i.test(path) ||
      !(await stat(path)).isFile()
    )
      throw new Error("Choose an exported MP4, MOV, WebM, GIF or WAV file.");
    if (input.action === "reveal") {
      shell.showItemInFolder(path);
      return;
    }
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });
  ipcMain.handle("cutroom:close-held", async (event, value: unknown) => {
    if (!fromCutroom(event) || !window)
      throw new Error("Only Cutroom can say why it stays open.");
    await dialog.showMessageBox(window, {
      type: "info",
      message: z.string().parse(value),
      buttons: ["Return to Cutroom"],
    });
  });
  ipcMain.handle("cutroom:update-state", (event) => {
    if (!fromCutroom(event))
      throw new Error("Only Cutroom can read update status.");
    return updater?.getState();
  });
  ipcMain.handle(
    "cutroom:update-set-enabled",
    async (event, value: unknown) => {
      if (!fromCutroom(event))
        throw new Error("Only Cutroom can change update settings.");
      const enabled = z.boolean().parse(value);
      return updater?.setEnabled(enabled);
    },
  );
  ipcMain.handle("cutroom:update-check", async (event) => {
    if (!fromCutroom(event))
      throw new Error("Only Cutroom can check for updates.");
    return updater?.checkNow({ manual: true });
  });
  ipcMain.handle(
    "cutroom:update-restart",
    async (event): Promise<RestartResult> => {
      if (!fromCutroom(event))
        throw new Error("Only Cutroom can restart to apply an update.");
      if (!updater?.hasPendingUpdate())
        return { ok: false, reason: "No update is ready to install." };
      const { hash } = new URL(event.sender.getURL());
      const reason = await checkServerBusy(baseUrl);
      if (reason) return { ok: false, reason, waiting: true };
      restart = { hash };
      window?.close();
      return { ok: true };
    },
  );
  window.webContents.setAudioMuted(process.env.CUTROOM_MUTE_AUDIO === "1");
  window.webContents.session.setPermissionRequestHandler(
    (_contents, permission, callback, details) =>
      callback(
        desktopPermission(
          permission,
          details.requestingUrl,
          baseUrl,
          details.isMainFrame,
          "mediaTypes" in details ? details.mediaTypes : [],
        ),
      ),
  );
  window.webContents.session.setPermissionCheckHandler(
    (_contents, permission, origin, details) =>
      desktopPermission(
        permission,
        details.requestingUrl ?? origin,
        baseUrl,
        details.isMainFrame,
        details.mediaType ? [details.mediaType] : [],
      ),
  );
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isApplicationUrl(url, baseUrl)) return;
    event.preventDefault();
    openExternal(url);
  });
  window.once("ready-to-show", () => {
    windowShown = true;
    window?.show();
    void updater
      ?.confirmLaunch()
      .catch((error: unknown) =>
        console.error("Cutroom could not confirm the updated launch:", error),
      );
    updater?.startSchedule();
  });
  window.webContents.on("will-prevent-unload", () => {
    restart = undefined;
  });
  window.on("closed", () => {
    window = undefined;
  });
  // Closing the window while its page loads is not a failure to open.
  let closing = false;
  window.once("close", () => {
    closing = true;
  });
  const startUrl = /^#project\/[\w-]+$/.test(updateHash)
    ? `${baseUrl}/${updateHash}`
    : baseUrl;
  await window.loadURL(startUrl).catch((error: unknown) => {
    if (!closing) throw error;
  });
  if (process.env.CUTROOM_DESKTOP_DEBUG === "1")
    window?.webContents.openDevTools({ mode: "detach" });
}

if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    if (window) {
      window.close();
      return;
    }
    quitting = true;
    lifetime.abort();
    void (async () => {
      await startup;
      // Stop a background download before switching the version ready on disk.
      await updater?.dispose();
      let relaunchPath: string | undefined;
      const restartForUpdate = restart !== undefined;
      const shouldActivate =
        updater?.hasPendingUpdate() &&
        (restartForUpdate || updater.isEnabled());
      const busy =
        shouldActivate && server ? await stopForUpdate(server) : null;
      await server?.stop();
      if (shouldActivate && updater) {
        if (busy) {
          if (restartForUpdate) {
            await updater.recordSwitchError(busy);
            relaunchPath = currentExecutablePath();
          }
        } else {
          try {
            const activated =
              await updater.activatePendingUpdate(restartForUpdate);
            if (restartForUpdate && activated)
              relaunchPath = activated.executable;
          } catch (error: unknown) {
            const detail =
              error instanceof Error ? error.message : String(error);
            console.error("Cutroom could not switch to the update:", detail);
            await updater.recordSwitchError(
              `Cutroom could not apply the update: ${detail}`,
            );
            if (restartForUpdate) relaunchPath = currentExecutablePath();
          }
        }
      }
      if (relaunchPath) relaunchExecutable(relaunchPath);
    })()
      .catch((error: unknown) =>
        console.error("Cutroom could not close cleanly:", error),
      )
      .finally(() => app.quit());
  });
  startup = start().catch(async (error: unknown) => {
    if (quitting) return;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PortConflictError) {
      // A port conflict is not a broken release: keep current and trial markers intact and exit 0.
      await leaveServer();
      await updater?.dispose();
      showStartupError(message);
      app.exit(0);
      return;
    }
    console.error(message);
    if (!windowShown) {
      if (process.env.CUTROOM_MANAGED_LAUNCHER === "1") {
        // Leave trial markers intact and exit non-zero so the managed launcher rolls back and relaunches.
        await leaveServer();
        await updater?.dispose();
        app.exit(1);
        return;
      }
      const rolled = await updater?.rollbackFailedTrial().catch(() => null);
      if (rolled) {
        await leaveServer();
        await updater?.dispose();
        relaunchExecutable(currentExecutablePath());
        app.exit(0);
        return;
      }
    }
    showStartupError(message);
    app.exit(1);
  });
}
