import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installDesktop,
  sandboxCommand,
  windowIsOpen,
} from "../scripts/install";
import { version } from "../src/shared/version";

test("desktop installation preserves arguments and package links and reuses a managed version", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom install-"));
  try {
    const source = join(root, "package");
    await mkdir(join(source, "resources/app"), { recursive: true });
    await writeFile(
      join(source, "resources/app/package.json"),
      JSON.stringify({ name: "cutroom", version }),
    );
    await mkdir(join(source, "resources/runtime/bin"), { recursive: true });
    await symlink(process.execPath, join(source, "resources/runtime/bin/bun"));
    await symlink(
      join(import.meta.dir, "../src"),
      join(source, "resources/app/src"),
    );
    const core = "resources/app/vendor/@hyperframes/core";
    const dependency = "resources/app/node_modules/@hyperframes/core";
    await mkdir(join(source, core), { recursive: true });
    await mkdir(join(source, "resources/app/node_modules/@hyperframes"), {
      recursive: true,
    });
    await writeFile(
      join(source, core, "package.json"),
      '{"name":"@hyperframes/core"}',
    );
    await symlink("../../vendor/@hyperframes/core", join(source, dependency));
    await writeFile(
      join(source, "cutroom"),
      '#!/bin/sh\nprintf "%s\\n" "${ELECTRON_RUN_AS_NODE-unset}" "$@"\n',
      { mode: 0o755 },
    );
    const options = {
      source,
      dataHome: join(root, "share's folder"),
      binHome: join(root, "bin's folder"),
    };
    const installed = await installDesktop(options);
    expect(await realpath(join(options.dataHome, "cutroom/app/current"))).toBe(
      installed.installed,
    );
    const child = Bun.spawn([installed.executable, "a file.html"], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        ELECTRON_RUN_AS_NODE: "1",
      },
    });
    expect(await new Response(child.stdout).text()).toBe(
      "unset\na file.html\n",
    );
    expect(await child.exited).toBe(0);
    const help = await Bun.$`${installed.executable} help`.text();
    expect(help).toContain("cutroom call");
    expect(await Bun.$`${installed.executable} --help`.text()).toBe(help);
    expect(await Bun.$`${installed.executable} --version`.text()).toBe(
      `${version}\n`,
    );
    expect(await installDesktop(options)).toEqual(installed);
    await rename(source, join(root, "moved-package"));
    expect(await realpath(join(installed.installed, dependency))).toBe(
      join(installed.installed, core),
    );
    const entry = await readFile(installed.desktop, "utf8");
    expect(entry).toContain("Name=Cutroom");
    expect(entry).toContain('Exec="');
    expect(entry).not.toContain("NoDisplay=true");
    if (Bun.which("desktop-file-validate")) {
      const validation = Bun.spawn(
        ["desktop-file-validate", installed.desktop],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await new Response(validation.stdout).text()).toBe("");
      expect(await validation.exited).toBe(0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installation refuses an existing unrelated launcher before creating an app install", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-collision-"));
  try {
    const source = join(root, "package");
    await mkdir(join(source, "resources/app"), { recursive: true });
    await writeFile(
      join(source, "resources/app/package.json"),
      JSON.stringify({ name: "cutroom", version: "0.1.0" }),
    );
    await writeFile(join(source, "cutroom"), "#!/bin/sh\n", { mode: 0o755 });
    const binHome = join(root, "bin");
    await mkdir(binHome);
    await writeFile(join(binHome, "cutroom"), "user-owned command");
    await expect(
      installDesktop({ source, dataHome: join(root, "share"), binHome }),
    ).rejects.toThrow("unmanaged file");
    expect(await readFile(join(binHome, "cutroom"), "utf8")).toBe(
      "user-owned command",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installation offers a sandbox profile only where the system blocks it and none is set", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "cutroom sandbox-")),
  );
  try {
    const system = {
      restriction: join(root, "restriction"),
      profile: join(root, "enabled-profile"),
    };
    expect(await sandboxCommand(root, system)).toBeUndefined();
    await writeFile(system.restriction, "0\n");
    expect(await sandboxCommand(root, system)).toBeUndefined();
    await writeFile(system.restriction, "1\n");
    const saved = join(root, "apparmor-profile");
    expect(await sandboxCommand(root, system)).toStartWith(
      `sudo install -m 644 '${saved}' ${system.profile} && `,
    );
    const profile = await readFile(saved, "utf8");
    expect(profile).toContain(`"${root}/*/cutroom"`);
    expect(profile).toContain("userns,");
    await rename(saved, system.profile);
    expect(await sandboxCommand(root, system)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installation tells an open window from the lock a crashed one left behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-window-"));
  const lock = join(root, "desktop/SingletonLock");
  const executable = join(root, "cutroom");
  await mkdir(join(root, "desktop"));
  await symlink(process.execPath, executable);
  const window = Bun.spawn(
    [executable, "-e", 'console.log("open"); setInterval(() => {}, 1000)'],
    { stdout: "pipe" },
  );
  try {
    // Like the app, it is running its own code by the time the lock names it.
    await window.stdout.getReader().read();
    expect(await windowIsOpen(root)).toBe(false);
    await symlink(`my-laptop-${window.pid}`, lock);
    expect(await windowIsOpen(root)).toBe(true);
    window.kill();
    await window.exited;
    expect(await windowIsOpen(root)).toBe(false);
  } finally {
    window.kill();
    await rm(root, { recursive: true, force: true });
  }
});
