import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  activateInstallVersion,
  confirmInstallTrial,
  installDesktop,
  stageInstallVersion,
} from "../scripts/install";
import { importSocketPath } from "../src/local/mediaImport";
import { connectLocalServer, requestStop } from "../src/local/server";
import type { LocalServer } from "../src/local/server";
import { createLifetime } from "../src/server/lifetime";

const repository = resolve(import.meta.dir, "..");
const idle = {
  exporting: false,
  agentRunning: false,
  transcribing: false,
  importing: false,
  removingBackground: false,
  duplicating: false,
};
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function workspace() {
  const home = await mkdtemp(join(tmpdir(), "cutroom-shared-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const baseUrl = probe.url.origin;
  await probe.stop(true);
  const dataDir = join(home, "data");
  const socket = importSocketPath(baseUrl, dataDir);
  cleanups.push(async () => {
    await requestStop(socket, "window");
    await gone(baseUrl);
  });
  return {
    home,
    baseUrl,
    socket,
    log: () => readFile(join(dataDir, "logs/server.log"), "utf8"),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      CUTROOM_BUN_PATH: process.execPath,
      CUTROOM_DATA_DIR: dataDir,
      CUTROOM_PROJECTS_DIR: join(home, "projects"),
      CUTROOM_BIN_HOME: join(home, "bin"),
      CUTROOM_PORT: new URL(baseUrl).port,
      CUTROOM_QUIET_MS: "60000",
    },
  };
}

const answers = (baseUrl: string) =>
  fetch(`${baseUrl}/health`).then(
    ({ ok }) => ok,
    () => false,
  );
async function gone(baseUrl: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (!(await answers(baseUrl))) return true;
    await Bun.sleep(50);
  }
  return false;
}

test("a window and an agent that start together share one server, which outlives each of them", async () => {
  const { baseUrl, env, log } = await workspace();
  const options = { root: repository, baseUrl, env };
  const [window, agent] = await Promise.all([
    connectLocalServer({ ...options, client: "window" }),
    connectLocalServer({ ...options, client: "agent" }),
  ]);
  await window.stop();
  expect(await answers(baseUrl)).toBe(true);
  await agent.stop();
  await Bun.sleep(700);
  expect(await answers(baseUrl)).toBe(true);
  expect((await log()).match(/Cutroom is ready/g)).toHaveLength(1);
}, 30_000);

test("a second server never opens the same projects, on this port or another", async () => {
  const { baseUrl, env } = await workspace();
  await connectLocalServer({ root: repository, baseUrl, env });
  const project = join(env.CUTROOM_PROJECTS_DIR, "footage");
  const started = async (port: string) => {
    const child = Bun.spawn(
      [process.execPath, join(repository, "src/server/index.ts")],
      { env: { ...env, CUTROOM_PORT: port }, stdout: "ignore", stderr: "pipe" },
    );
    return {
      code: await child.exited,
      message: await new Response(child.stderr).text(),
    };
  };
  await mkdir(join(project, ".cutroom/export"), { recursive: true });
  expect(await started(env.CUTROOM_PORT)).toEqual({
    code: 3,
    message: expect.stringContaining("already in use"),
  });
  expect(await started("0" + String(Number(env.CUTROOM_PORT) + 1))).toEqual({
    code: 1,
    message: expect.stringContaining(`already open at ${baseUrl}`),
  });
}, 30_000);

test("the server stops itself once nobody is connected, and only the local socket can stop it", async () => {
  const { baseUrl, env, socket } = await workspace();
  const options = {
    root: repository,
    baseUrl,
    env: { ...env, CUTROOM_QUIET_MS: "300" },
  };
  const window = await connectLocalServer({ ...options, client: "window" });
  for (const path of ["/stop", "/connect", "/api/cutroom/stop"])
    expect(
      (
        await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { origin: baseUrl },
        })
      ).status,
    ).toBe(404);
  expect(await requestStop(socket, "agent")).toMatchObject({
    windowOpen: true,
  });
  // Longer than a silent connection lasts by default.
  await Bun.sleep(14_000);
  expect(await answers(baseUrl)).toBe(true);
  await window.stop();
  expect(await gone(baseUrl)).toBe(true);
}, 30_000);

test("work keeps the server up and is named to whoever asks it to stop", async () => {
  let work = { ...idle, exporting: true, transcribing: true };
  let closed = 0;
  const lifetime = createLifetime({
    work: async () => work,
    connected: () => false,
    quietMs: () => 0,
    close: () => closed++,
  });
  const ask = (path: string) =>
    lifetime.control(new Request(`http://local${path}`, { method: "POST" }));
  const client = await ask("/connect");
  await client?.body?.cancel();
  await Bun.sleep(1_200);
  expect(closed).toBe(0);
  const refusal = await ask("/stop?window");
  expect(refusal?.status).toBe(409);
  expect(await refusal?.json()).toMatchObject({
    work: { exporting: true, transcribing: true, importing: false },
  });

  work = { ...idle };
  const edit = Promise.withResolvers<Response>();
  const saving = lifetime.admit(
    new Request("http://local/edit", { method: "POST" }),
    () => edit.promise,
  );
  const stopping = ask("/stop?window");
  await Bun.sleep(100);
  expect(closed).toBe(0);
  edit.resolve(new Response("saved"));
  expect(await (await saving).text()).toBe("saved");
  expect((await stopping)?.status).toBe(202);
  expect(closed).toBe(1);
  const late = await lifetime.admit(
    new Request("http://local/edit", { method: "POST" }),
    () => new Response("ran"),
  );
  expect(late.status).toBe(503);
});

/** A package with this checkout's server and a stand-in for the window. */
async function packaged(home: string, version: string) {
  const source = join(home, `package-${version}`);
  const app = join(source, "resources/app");
  await mkdir(join(source, "resources/runtime/bin"), { recursive: true });
  await symlink(process.execPath, join(source, "resources/runtime/bin/bun"));
  for (const directory of ["server", "shared", "local"])
    await cp(join(repository, "src", directory), join(app, "src", directory), {
      recursive: true,
    });
  for (const file of [
    "scripts/install.ts",
    "src/client/fonts/InstrumentSans-var.woff2",
  ])
    await cp(join(repository, file), join(app, file));
  for (const directory of ["node_modules", "licenses"])
    await symlink(join(repository, directory), join(app, directory));
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name: "cutroom", type: "module", version }),
  );
  await writeFile(join(source, "cutroom"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  return source;
}

test.skipIf(process.platform !== "linux")(
  "cutroom mcp starts the server without a window and carries on through an update",
  async () => {
    const { home, baseUrl, env, socket } = await workspace();
    const dataHome = join(home, "share");
    const binHome = env.CUTROOM_BIN_HOME;
    const installRoot = join(dataHome, "cutroom/app");
    const { executable } = await installDesktop({
      source: await packaged(home, "0.1.2"),
      dataHome,
      binHome,
    });
    await stageInstallVersion({
      source: await packaged(home, "0.1.3"),
      installRoot,
    });
    const client = new Client({ name: "shared-server-test", version: "1" });
    let toolChanges = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      toolChanges++;
    });
    cleanups.push(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: executable,
        args: ["mcp"],
        env,
        stderr: "ignore",
      }),
    );
    expect((await client.listTools()).tools.length).toBeGreaterThan(50);
    expect(await answers(baseUrl)).toBe(false);

    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return JSON.stringify(result.structuredContent);
    };
    const version = async () =>
      JSON.stringify(await (await fetch(`${baseUrl}/health`)).json());
    const created = await call("project_create", { name: "Kept project" });
    const projectId = /"id":"([^"]+)"/.exec(created)?.[1];
    expect(await version()).toContain('"0.1.2"');
    await call("source_write", {
      projectId,
      path: "note.css",
      content: ".note { color: red; }",
      expectedVersion: null,
    });

    for (const color of ["blue", "green", "black"]) {
      const stopping = requestStop(socket, "window");
      const writing = call("source_write", {
        projectId,
        path: `${color}.css`,
        content: `.note { color: ${color}; }`,
        expectedVersion: null,
      });
      expect(await stopping).toBe("stopping");
      await writing;
    }
    await call("history_undo", { projectId });
    await call("history_undo", { projectId });
    await call("history_undo", { projectId });

    let window: LocalServer | undefined;
    await activateInstallVersion({
      installRoot,
      version: "0.1.3",
      previousVersion: "0.1.2",
      dataHome,
      binHome,
    });
    window = await connectLocalServer({
      root: join(installRoot, "0.1.3/resources/app"),
      runtimeBin: join(installRoot, "0.1.3/resources/runtime/bin"),
      expectedVersion: "0.1.3",
      baseUrl,
      env,
      client: "window",
    });
    expect(await version()).toContain('"0.1.3"');
    await confirmInstallTrial({
      installRoot,
      currentVersion: "0.1.3",
      binHome,
    });
    await rm(join(installRoot, "0.1.2"), { recursive: true });
    expect(await call("projects_list")).toContain("Kept project");
    expect(toolChanges).toBe(1);
    expect(await call("history_undo", { projectId })).toContain("note.css");
    await window.stop();
  },
  60_000,
);
