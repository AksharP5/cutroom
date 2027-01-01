import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser } from "puppeteer-core";
import { z } from "zod";
import {
  chromiumSocketPathFits,
  createOwnedDirectory,
} from "./ownedDirectories";
import { MISSING_BROWSER } from "./renderFailure";
import { captureBrowserArgs } from "./captureBrowserArgs";

async function webSocketEndpoint(profile: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const content = await readFile(
      join(profile, "DevToolsActivePort"),
      "utf8",
    ).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return "";
      throw error;
    });
    const result = z
      .tuple([
        z.coerce.number().int().min(1).max(65535),
        z.string().regex(/^\/devtools\/browser\/[\w-]+$/),
      ])
      .safeParse(content.trim().split("\n"));
    if (result.success) {
      const [port, path] = result.data;
      return `ws://127.0.0.1:${port}${path}`;
    }
    await Bun.sleep(25);
  }
  throw new Error("Chromium did not publish its capture WebSocket endpoint.");
}

const stopped = Promise.withResolvers<void>();
for (const event of [
  "disconnect",
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "beforeExit",
] as const)
  process.once(event, () => stopped.resolve());

let browser: Browser | undefined;
let profile: string | undefined;
async function capture() {
  const temporaryRoot = resolve(tmpdir());
  profile = await createOwnedDirectory(temporaryRoot, "cutroom-capture");
  if (!process.connected) return;

  const [{ default: puppeteer }, { browserExecutable }] = await Promise.all([
    import("puppeteer-core"),
    import("./render"),
  ]);
  if (!process.connected) return;
  const executablePath = browserExecutable();
  if (!executablePath) throw new Error(MISSING_BROWSER);
  const browserPath = resolve(executablePath);
  // Chromium inherits this dedicated worker's cwd, giving its Linux socket a short path.
  const shortTempPath = !chromiumSocketPathFits(temporaryRoot);
  if (shortTempPath) process.chdir(temporaryRoot);
  browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    executablePath: browserPath,
    userDataDir: profile,
    env: {
      ...process.env,
      TMPDIR: shortTempPath ? "/proc/self/cwd" : temporaryRoot,
    },
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: captureBrowserArgs([
      // The pipe ties Chromium to this owner; the server connects over loopback WS.
      "--remote-debugging-pipe",
      "--remote-debugging-port=0",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--mute-audio",
      "--enable-blink-features=CanvasDrawElement",
      "--autoplay-policy=no-user-gesture-required",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ]),
  });
  browser.once("disconnected", () => stopped.resolve());
  if (!process.connected) return;
  const endpoint = await webSocketEndpoint(profile);
  if (!process.connected) return;
  process.send?.(endpoint);
  await stopped.promise;
}

try {
  await capture();
} catch (error) {
  console.error("The capture browser failed:", error);
  if (process.connected)
    process.send?.({
      error: error instanceof Error ? error.message : String(error),
    });
  process.exitCode = 1;
} finally {
  const child = browser?.process();
  // A stopped Chromium cannot process pipe closure or Browser.close.
  const timeout = setTimeout(() => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
      return;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ESRCH"
      ))
        throw error;
    }
  }, 5000);
  try {
    await browser?.close();
  } finally {
    clearTimeout(timeout);
    if (profile) await rm(profile, { recursive: true, force: true });
    if (process.connected) process.disconnect();
  }
}
