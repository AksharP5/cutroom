import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export const INSTALL_MARKER = ".cutroom-install.json";
export const TRIAL_MARKER = ".cutroom-trial-version";
export const ROLLBACK_MARKER = ".cutroom-rollback-version";
export const FAILED_MARKER = ".cutroom-failed-version";

const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const appSchema = z.object({
  name: z.literal("cutroom"),
  version: z.string().regex(versionPattern),
});
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const managedScript = "#!/bin/sh\n# Managed by Cutroom.\n";

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function writeInstalledFile(path: string, content: string, mode = 0o644) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readTextIfPresent(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
}

async function requireManagedFile(path: string, marker: string) {
  const content = await readTextIfPresent(path);
  if (content !== undefined && !content.includes(marker))
    throw new Error(`Refusing to replace an unmanaged file: ${path}`);
}

async function readInstallManifest(directory: string) {
  const raw = await readFile(join(directory, INSTALL_MARKER), "utf8");
  return appSchema.parse(JSON.parse(raw));
}

async function ensureManagedCurrentLink(installRoot: string) {
  const current = join(installRoot, "current");
  const currentInfo = await lstat(current).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (
    currentInfo &&
    (!currentInfo.isSymbolicLink() ||
      dirname(resolve(installRoot, await readlink(current))) !== installRoot)
  )
    throw new Error(`Refusing to replace an unmanaged install: ${current}`);
}

async function swapCurrentLink(installRoot: string, version: string) {
  const current = join(installRoot, "current");
  const link = join(installRoot, `.current-${randomUUID()}`);
  try {
    await symlink(version, link);
    await rename(link, current);
  } catch (error) {
    await rm(link, { force: true });
    throw error;
  }
}

/**
 * The managed install that runs `root` (`<installRoot>/<version>/resources/app`), addressed through
 * `current` so what it starts keeps working after an update removes that version.
 */
export function managedInstall(root: string) {
  const versionDir = resolve(root, "../..");
  if (
    resolve(root) !== join(versionDir, "resources/app") ||
    !existsSync(join(versionDir, INSTALL_MARKER))
  )
    return undefined;
  const installRoot = dirname(versionDir);
  const current = join(installRoot, "current");
  if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
    return undefined;
  return {
    installRoot,
    current,
    root: join(current, "resources/app"),
    runtimeBin: join(current, "resources/runtime/bin"),
  };
}

const defaultBinHome = () =>
  process.env.CUTROOM_BIN_HOME || join(homedir(), ".local/bin");

/** This install's launcher, when it has the commands this version adds. */
export function installedLauncher(installRoot: string) {
  const wrapper = resolve(defaultBinHome(), "cutroom");
  try {
    return readFileSync(wrapper, "utf8") === launcherScript(installRoot)
      ? wrapper
      : undefined;
  } catch {
    return undefined;
  }
}

/** An update is switched on by the version before it, which writes the launcher it knows. */
async function refreshLauncher(installRoot: string, binHome: string) {
  const wrapper = join(resolve(binHome), "cutroom");
  const launcher = launcherScript(installRoot);
  const installed = await readTextIfPresent(wrapper);
  if (
    installed?.startsWith(managedScript) &&
    installed.includes(`app_dir=${shellQuote(installRoot)}\n`) &&
    installed !== launcher
  )
    await writeInstalledFile(wrapper, launcher, 0o755);
}

function launcherScript(installRoot: string) {
  const quotedRoot = shellQuote(installRoot);
  return [
    managedScript.trimEnd(),
    "unset ELECTRON_RUN_AS_NODE",
    `app_dir=${quotedRoot}`,
    'case "${1-}" in',
    "  mcp|server|tools|call|status|stop|help|-h|--help|-v|--version)",
    '    exec "$app_dir/current/resources/runtime/bin/bun" --no-env-file "$app_dir/current/resources/app/src/server/cli.ts" "$@" ;;',
    "esac",
    `if [ ! -f "$app_dir/${TRIAL_MARKER}" ]; then`,
    '  exec "$app_dir/current/cutroom" "$@"',
    "fi",
    'CUTROOM_MANAGED_LAUNCHER=1 "$app_dir/current/cutroom" "$@"',
    "status=$?",
    "display=${DISPLAY-}${WAYLAND_DISPLAY-}",
    'case "$*" in *--ozone-platform=headless*) display=headless ;; esac',
    "# Without a display no version can open, so this says nothing about the new one.",
    '[ "$status" -eq 1 ] && [ -z "$display" ] && exit 1',
    `if [ "$status" -ne 0 ] && [ -f "$app_dir/${TRIAL_MARKER}" ] && [ -f "$app_dir/${ROLLBACK_MARKER}" ]; then`,
    `  failed=$(cat "$app_dir/${TRIAL_MARKER}" 2>/dev/null || true)`,
    `  prev=$(cat "$app_dir/${ROLLBACK_MARKER}" 2>/dev/null || true)`,
    '  case "$prev" in',
    '    ""|*/*|.*|*..*) prev="" ;;',
    "  esac",
    '  if [ -n "$prev" ] && [ -x "$app_dir/$prev/cutroom" ]; then',
    '    tmp_link="$app_dir/.current-rollback-$$"',
    '    if ln -s "$prev" "$tmp_link" && mv -Tf "$tmp_link" "$app_dir/current"; then',
    `      [ -n "$failed" ] && printf '%s\\n' "$failed" > "$app_dir/${FAILED_MARKER}"`,
    `      rm -f "$app_dir/${TRIAL_MARKER}" "$app_dir/${ROLLBACK_MARKER}"`,
    '      exec "$app_dir/current/cutroom" "$@"',
    "    fi",
    '    rm -f "$tmp_link"',
    "  fi",
    "fi",
    'exit "$status"',
    "",
  ].join("\n");
}

async function refreshDesktopDatabase(applicationsDir: string) {
  try {
    await execFileAsync("update-desktop-database", [applicationsDir]);
  } catch (error: unknown) {
    if (isMissing(error)) return;
    const detail =
      error instanceof Error &&
      "stderr" in error &&
      typeof error.stderr === "string" &&
      error.stderr.trim()
        ? error.stderr.trim()
        : error instanceof Error
          ? error.message
          : String(error);
    console.warn(
      `Installed Cutroom, but the desktop cache could not refresh: ${detail}`,
    );
  }
}

export async function stageInstallVersion(
  options: { installRoot: string } & (
    | { source: string }
    | { unpackedUpdate: string; expectedVersion: string; retryFailed?: boolean }
  ),
) {
  if (process.platform !== "linux")
    throw new Error("Desktop launcher installation currently supports Linux.");
  const update = "unpackedUpdate" in options;
  const source = resolve(update ? options.unpackedUpdate : options.source);
  if (update && !(await lstat(source)).isDirectory())
    throw new Error("The update needs a package directory.");
  const installRoot = resolve(options.installRoot);
  const manifest = appSchema.parse(
    JSON.parse(
      await readFile(join(source, "resources/app/package.json"), "utf8"),
    ),
  );
  if (update && manifest.version !== options.expectedVersion)
    throw new Error(
      `Package manifest version ${manifest.version} did not match release ${options.expectedVersion}.`,
    );
  const executable = join(source, "cutroom");
  if (!(await lstat(executable)).isFile())
    throw new Error("The package needs a cutroom executable.");
  await mkdir(installRoot, { recursive: true });
  const destination = join(installRoot, manifest.version);
  const installed = await lstat(destination).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  let failed: string | undefined;
  if (installed) {
    if (!installed.isDirectory())
      throw new Error(`Refusing to reuse an unmanaged install: ${destination}`);
    const marker = await readInstallManifest(destination);
    if (marker.version !== manifest.version)
      throw new Error(`Installed version does not match ${manifest.version}.`);
    if (!update || !options.retryFailed)
      return { version: manifest.version, installed: destination };
    if (
      (await realpath(join(installRoot, "current"))) ===
      (await realpath(destination))
    )
      throw new Error("Cannot replace the running version of Cutroom.");
    // The verified retry can repair a bad copy. Keep the old one in the
    // updater's private staging folder until the fresh package is in place.
    failed = join(dirname(source), `.failed-${randomUUID()}`);
  }
  // The updater already unpacked into a private directory on the install drive.
  // A manual install must leave the user's portable copy in place.
  const stage = update ? source : await mkdtemp(join(installRoot, ".install-"));
  try {
    if (update) await chmod(stage, 0o700);
    else await cp(source, stage, { recursive: true, verbatimSymlinks: true });
    await writeFile(join(stage, INSTALL_MARKER), JSON.stringify(manifest), {
      flag: update ? "wx" : "w",
    });
    if (failed) await rename(destination, failed);
    try {
      await rename(stage, destination);
    } catch (error) {
      if (failed) await rename(failed, destination);
      throw error;
    }
  } catch (error) {
    if (!update) await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return { version: manifest.version, installed: destination };
}

export async function activateInstallVersion(options: {
  installRoot: string;
  version: string;
  previousVersion?: string;
  dataHome?: string;
  binHome?: string;
}) {
  if (process.platform !== "linux")
    throw new Error("Desktop launcher installation currently supports Linux.");
  const installRoot = resolve(options.installRoot);
  const version = z.string().regex(versionPattern).parse(options.version);
  const destination = join(installRoot, version);
  const marker = await readInstallManifest(destination);
  if (marker.version !== version)
    throw new Error(`Installed version does not match ${version}.`);
  const executable = join(destination, "cutroom");
  if (!(await lstat(executable)).isFile())
    throw new Error("The installed package needs a cutroom executable.");

  const dataHome = resolve(
    options.dataHome ??
      (process.env.XDG_DATA_HOME || join(homedir(), ".local/share")),
  );
  const binHome = resolve(options.binHome ?? defaultBinHome());
  const current = join(installRoot, "current");
  const wrapper = join(binHome, "cutroom");
  const desktop = join(
    dataHome,
    "applications/io.github.AksharP5.Cutroom.desktop",
  );
  await requireManagedFile(wrapper, managedScript);
  await requireManagedFile(desktop, "X-Cutroom-Managed=true");
  await ensureManagedCurrentLink(installRoot);

  const previous = options.previousVersion?.trim();
  if (previous && previous !== version && versionPattern.test(previous)) {
    const previousExecutable = join(installRoot, previous, "cutroom");
    const previousOk = await lstat(previousExecutable).then(
      (info) => info.isFile(),
      () => false,
    );
    if (previousOk) {
      await writeInstalledFile(join(installRoot, ROLLBACK_MARKER), previous);
      await writeInstalledFile(join(installRoot, TRIAL_MARKER), version);
    }
  }

  await swapCurrentLink(installRoot, basename(destination));
  await mkdir(binHome, { recursive: true });
  await mkdir(dirname(desktop), { recursive: true });
  await writeInstalledFile(wrapper, launcherScript(installRoot), 0o755);
  await chmod(wrapper, 0o755);
  const execPath = wrapper
    .replaceAll("%", "%%")
    .replace(/[\\"$`]/g, (character) => `\\${character}`)
    .replaceAll("\\", "\\\\");
  const icon = join(current, "resources/app/src/desktop/icon.png").replaceAll(
    "\\",
    "\\\\",
  );
  await writeInstalledFile(
    desktop,
    `[Desktop Entry]\nVersion=1.0\nType=Application\nName=Cutroom\nComment=Local video studio with native agents\nExec="${execPath}"\nIcon=${icon}\nTerminal=false\nCategories=AudioVideo;Video;AudioVideoEditing;\nKeywords=video;studio;editor;motion;agents;\nStartupWMClass=cutroom\nStartupNotify=true\nX-Cutroom-Managed=true\n`,
  );
  await refreshDesktopDatabase(dirname(desktop));
  return {
    version,
    executable: wrapper,
    desktop,
    installed: destination,
  };
}

export async function confirmInstallTrial(options: {
  installRoot: string;
  currentVersion: string;
  binHome?: string;
}) {
  const installRoot = resolve(options.installRoot);
  if (options.binHome) await refreshLauncher(installRoot, options.binHome);
  const trial = (
    await readTextIfPresent(join(installRoot, TRIAL_MARKER))
  )?.trim();
  const previous = (
    await readTextIfPresent(join(installRoot, ROLLBACK_MARKER))
  )?.trim();
  const confirmed = trial === options.currentVersion;
  if (confirmed) {
    await rm(join(installRoot, TRIAL_MARKER), { force: true });
    await rm(join(installRoot, ROLLBACK_MARKER), { force: true });
  }
  const keep = new Set<string>([options.currentVersion]);
  if (previous && versionPattern.test(previous)) keep.add(previous);
  if (trial && versionPattern.test(trial)) keep.add(trial);
  // Keep the current version and the previous fallback; prune older managed installs.
  if (confirmed && previous) {
    const entries = await readdir(installRoot, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name)) continue;
      if (!versionPattern.test(entry.name)) continue;
      const entryDir = join(installRoot, entry.name);
      const isManaged = await lstat(join(entryDir, INSTALL_MARKER)).then(
        (info) => info.isFile(),
        () => false,
      );
      if (isManaged) await rm(entryDir, { recursive: true, force: true });
    }
  }
  return { confirmed, previousVersion: previous ?? null };
}

export async function rollbackInstallVersion(options: {
  installRoot: string;
  expectedVersion?: string;
}) {
  const installRoot = resolve(options.installRoot);
  const trial = (
    await readTextIfPresent(join(installRoot, TRIAL_MARKER))
  )?.trim();
  const previous = (
    await readTextIfPresent(join(installRoot, ROLLBACK_MARKER))
  )?.trim();
  if (!trial || !previous) return null;
  if (options.expectedVersion && trial !== options.expectedVersion) return null;
  if (!versionPattern.test(previous)) return null;
  const previousDir = join(installRoot, previous);
  const hasExecutable = await lstat(join(previousDir, "cutroom")).then(
    (info) => info.isFile(),
    () => false,
  );
  if (!hasExecutable) return null;
  await ensureManagedCurrentLink(installRoot);
  await swapCurrentLink(installRoot, previous);
  await writeInstalledFile(join(installRoot, FAILED_MARKER), `${trial}\n`);
  await rm(join(installRoot, TRIAL_MARKER), { force: true });
  await rm(join(installRoot, ROLLBACK_MARKER), { force: true });
  return { rolledBackFrom: trial, rolledBackTo: previous };
}

export async function installDesktop(options: {
  source: string;
  dataHome?: string;
  binHome?: string;
}) {
  const dataHome = resolve(
    options.dataHome ??
      (process.env.XDG_DATA_HOME || join(homedir(), ".local/share")),
  );
  const binHome = resolve(options.binHome ?? defaultBinHome());
  const installRoot = join(dataHome, "cutroom/app");
  const wrapper = join(binHome, "cutroom");
  const desktop = join(
    dataHome,
    "applications/io.github.AksharP5.Cutroom.desktop",
  );
  await requireManagedFile(wrapper, managedScript);
  await requireManagedFile(desktop, "X-Cutroom-Managed=true");
  await ensureManagedCurrentLink(installRoot);
  const staged = await stageInstallVersion({
    source: options.source,
    installRoot,
  });
  return activateInstallVersion({
    installRoot,
    version: staged.version,
    dataHome,
    binHome,
  });
}

/**
 * Ubuntu closes an app at launch when it sandboxes its pages and has no AppArmor profile. Saves one
 * for every version installed here and returns the command that turns it on, when it is needed.
 */
export async function sandboxCommand(
  installRoot: string,
  system = {
    restriction: "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
    profile: "/etc/apparmor.d/cutroom",
  },
) {
  const restriction = await readTextIfPresent(system.restriction);
  if (restriction?.trim() !== "1") return undefined;
  const executables = join(await realpath(installRoot), "*/cutroom");
  const profile = `abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile cutroom "${executables}" flags=(unconfined) {\n  userns,\n}\n`;
  if ((await readTextIfPresent(system.profile)) === profile) return undefined;
  const saved = join(installRoot, "apparmor-profile");
  await writeInstalledFile(saved, profile);
  return `sudo install -m 644 ${shellQuote(saved)} ${system.profile} && sudo apparmor_parser -r ${system.profile}`;
}

/** An open window keeps its version, and opening Cutroom again only brings that window forward. */
export async function windowIsOpen(dataDir: string) {
  const owner = await readlink(join(dataDir, "desktop", "SingletonLock")).catch(
    () => undefined,
  );
  const pid = Number(owner?.split("-").at(-1));
  if (!pid) return false;
  const command = await readTextIfPresent(`/proc/${pid}/cmdline`);
  return Boolean(command?.split("\0")[0]?.endsWith("/cutroom"));
}

async function main() {
  const argument = process.argv.indexOf("--from");
  const source = argument >= 0 ? process.argv[argument + 1] : undefined;
  if (argument >= 0 && !source)
    throw new Error("--from requires a portable package folder.");
  const root = resolve(import.meta.dir, "..");
  const manifest = appSchema.parse(
    JSON.parse(await readFile(join(root, "package.json"), "utf8")),
  );
  const installed = await installDesktop({
    source:
      source ??
      join(root, `release/cutroom-${manifest.version}-linux-${process.arch}`),
  });
  const dataDir =
    process.env.CUTROOM_DATA_DIR || join(homedir(), ".local/share/cutroom");
  const next = (await windowIsOpen(dataDir))
    ? "Close the open Cutroom window, then open Cutroom again to use it."
    : "Find Cutroom in your application launcher.";
  console.log(
    `Installed Cutroom ${installed.version}. ${next}\n${installed.executable}`,
  );
  const command = await sandboxCommand(dirname(installed.installed));
  if (command)
    console.log(
      `\nThis system blocks Cutroom's sandbox, so Cutroom cannot open yet. Run this once to allow it:\n\n${command}\n`,
    );
}

if (import.meta.main) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
