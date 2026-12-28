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
import { existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  activateInstallVersion,
  confirmInstallTrial,
  installDesktop,
  stageInstallVersion,
} from "../scripts/install";
import { checkServerBusy } from "../src/desktop/updater";
import { importSocketPath } from "../src/local/mediaImport";
import { connectLocalServer, requestStop } from "../src/local/server";
import type { LocalServer } from "../src/local/server";
import { createLifetime } from "../src/server/lifetime";
import { ProjectSchema } from "../src/shared/project";
import { STREAM_GONE } from "../src/shared/eventStream";
import { reservePort } from "./reserve-port";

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

function openTab(
  baseUrl: string,
  path: string,
  origin: string | null = baseUrl,
) {
  const headers = origin === null ? {} : { origin };
  // Bun's own option, which the browser's type leaves out.
  const socket: WebSocket = Reflect.construct(WebSocket, [
    `${baseUrl.replace("http", "ws")}${path}`,
    { headers },
  ]);
  return {
    socket,
    heard: new Promise<unknown>((resolve) => {
      socket.onmessage = ({ data }) => resolve(data);
    }),
    ended: new Promise<number>((resolve) => {
      socket.onclose = ({ code }) => resolve(code);
    }),
  };
}

async function workspace() {
  const home = await mkdtemp(join(tmpdir(), "cutroom-shared-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const baseUrl = `http://127.0.0.1:${await reservePort()}`;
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

test("Restart to update waits for the edit arriving from another window", async () => {
  const { baseUrl, env } = await workspace();
  const window = await connectLocalServer({
    root: repository,
    client: "window",
    baseUrl,
    env,
  });
  const saved = Promise.withResolvers<number>();
  const body = JSON.stringify({ name: "Interview" });
  const edit = request(
    `${baseUrl}/api/cutroom/projects`,
    {
      method: "POST",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    },
    (response) => {
      response.resume();
      saved.resolve(response.statusCode ?? 0);
    },
  );
  edit.on("error", saved.reject);
  try {
    // Hold the final byte so the edit is admitted but cannot finish.
    await new Promise<void>((resolve, reject) =>
      edit.write(body.slice(0, -1), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    const reason = await checkServerBusy(baseUrl);
    edit.end(body.slice(-1));
    expect(await saved.promise).toBe(201);
    expect(reason).toContain("an edit");
    expect(await checkServerBusy(baseUrl)).toBeNull();
  } finally {
    edit.destroy();
    await window.stop();
  }
}, 15_000);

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
  expect(await started(`0${await reservePort()}`)).toEqual({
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
  const home = await fetch(`${baseUrl}/api/cutroom/events`);
  await window.stop();
  await Bun.sleep(1_500);
  expect(await answers(baseUrl)).toBe(true);
  const tab = openTab(baseUrl, "/api/cutroom/events");
  await tab.heard;
  await home.body?.cancel();
  await Bun.sleep(1_500);
  expect(await answers(baseUrl)).toBe(true);
  tab.socket.close();
  expect(await gone(baseUrl)).toBe(true);
}, 30_000);

test("HyperFrames finds the right Cutroom project when two agents ask at once", async () => {
  const { baseUrl, env } = await workspace();
  await connectLocalServer({ root: repository, baseUrl, env });
  const create = async () => {
    const response = await fetch(`${baseUrl}/api/cutroom/projects`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ name: "Interview" }),
    });
    return ProjectSchema.parse(await response.json());
  };
  const projects = await Promise.all([create(), create()]);
  expect(projects[0].path).not.toBe(projects[1].path);
  const cli = join(repository, "node_modules/.bin/hyperframes");
  await Promise.all(
    projects.map(async ({ path, id }) => {
      const result =
        await Bun.$`${cli} preview --context --json --context-fields server --port ${env.CUTROOM_PORT}`
          .env({ ...env, HYPERFRAMES_NO_TELEMETRY: "1" })
          .cwd(path)
          .json();
      expect(result).toMatchObject({
        ok: true,
        server: {
          projectName: id,
          projectDir: path,
          port: Number(env.CUTROOM_PORT),
        },
      });
    }),
  );
}, 30_000);

test("only Cutroom's own pages follow its events over a WebSocket", async () => {
  const { baseUrl, env } = await workspace();
  await connectLocalServer({ root: repository, baseUrl, env });
  const events = "/api/cutroom/events";
  expect(await openTab(baseUrl, events).heard).toBe(
    "event: ready\ndata: {}\n\n",
  );
  for (const origin of ["https://example.com", "null", null])
    expect(await openTab(baseUrl, events, origin).ended).toBe(1006);
  // A project that is gone ends the stream for good, so its tab does not keep asking.
  expect(
    await openTab(baseUrl, "/api/cutroom/projects/none/events").ended,
  ).toBe(STREAM_GONE);
}, 30_000);

test.skipIf(process.platform !== "linux").each(["is killed", "leaves"])(
  "nothing is left running when an agent %s while the server is frozen",
  async (ending) => {
    const { baseUrl, env } = await workspace();
    await connectLocalServer({ root: repository, baseUrl, env });
    const owner = Number(
      await readFile(join(env.CUTROOM_DATA_DIR, "server/owner.pid"), "utf8"),
    );
    const relay = Bun.spawn(
      [process.execPath, join(repository, "src/server/mcp/stdio.ts")],
      { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    );
    const output = relay.stdout.getReader();
    const send = async (message: object) => {
      relay.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      await relay.stdin.flush();
    };
    const call = (id: number) =>
      send({
        id,
        method: "tools/call",
        params: { name: "projects_list", arguments: {} },
      });
    await send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "leaving", version: "1" },
      },
    });
    await output.read();
    await send({ method: "notifications/initialized" });
    await call(2);
    await output.read();
    const bridge = Number(
      await readFile(`/proc/${relay.pid}/task/${relay.pid}/children`, "utf8"),
    );
    process.kill(owner, "SIGSTOP");
    try {
      await call(3);
      await Bun.sleep(300);
      if (ending === "leaves") relay.stdin.end();
      else relay.kill("SIGKILL");
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && existsSync(`/proc/${bridge}`))
        await Bun.sleep(100);
      expect(existsSync(`/proc/${bridge}`)).toBe(false);
      await relay.exited;
    } finally {
      process.kill(owner, "SIGCONT");
      relay.kill("SIGKILL");
    }
  },
  20_000,
);

test("slow answers far apart do not end the wait for another version's work", async () => {
  const { baseUrl, env, socket } = await workspace();
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  let checks = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: env.CUTROOM_PORT,
    async fetch() {
      if ([1, 4].includes(++checks)) await Bun.sleep(900);
      return Response.json({ app: "cutroom", ok: true, version: "0.1.2" });
    },
  });
  const stops = Bun.serve({
    unix: socket,
    fetch: () =>
      Response.json(
        { work: { ...idle, exporting: true }, windowOpen: false },
        { status: 409 },
      ),
  });
  const waited = new AbortController();
  const joining = connectLocalServer({
    root: repository,
    baseUrl,
    env,
    client: "window",
    expectedVersion: "0.1.3",
    signal: waited.signal,
    onBusy: () => {},
  }).catch((error: unknown) => error);
  while (checks < 6 && !(await Promise.race([joining, Bun.sleep(50)])));
  waited.abort("still waiting");
  expect(await joining).toBe("still waiting");
  await Promise.all([other.stop(true), stops.stop(true)]);
}, 30_000);

/** What Claude and Codex are run with once a window is open on a server that `starter` began. */
async function chatEnvironment(starter: "window" | "agent") {
  const { home, baseUrl, env } = await workspace();
  const commands = join(home, "owner-bin");
  await mkdir(commands);
  // Checking the sign-in outlasts starting Claude, so neither is stopped before it writes.
  for (const name of ["claude", "codex"])
    await writeFile(
      join(commands, name),
      `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(join(home, name))} + "-" + process.argv[2];
fs.writeFileSync(file + ".part", JSON.stringify(process.env));
fs.renameSync(file + ".part", file);
if (process.argv[2] === "auth") setTimeout(() => {}, 1_000);`,
      { mode: 0o755 },
    );
  const owner = {
    ...env,
    PATH: `${commands}:${env.PATH}`,
    CLAUDE_CONFIG_DIR: join(home, "owner-claude"),
    OPENAI_BASE_URL: "http://owner.test",
  };
  const agent = {
    ...env,
    CLAUDECODE: "1",
    CLAUDE_CONFIG_DIR: join(home, "agent-claude"),
    ANTHROPIC_API_KEY: "agent-key",
    OPENAI_BASE_URL: "http://agent.test",
    CODEX_SANDBOX: "agent-sandbox",
    HTTPS_PROXY: "http://agent-proxy.test",
  };
  const options = { root: repository, baseUrl };
  if (starter === "agent")
    await connectLocalServer({ ...options, env: agent, client: "agent" });
  await connectLocalServer({ ...options, env: owner, client: "window" });
  const { id } = await (
    await fetch(`${baseUrl}/api/cutroom/projects`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ name: "Chats" }),
    })
  ).json();
  for (const provider of ["claude", "codex"])
    await fetch(
      `${baseUrl}/api/cutroom/agents/capabilities?provider=${provider}&projectId=${id}`,
    );
  const environment = async (run: string) => {
    const path = join(home, run);
    while (!(await Bun.file(path).exists())) await Bun.sleep(20);
    const text = await readFile(path, "utf8");
    return JSON.parse(
      text.replaceAll(home, "/home").replaceAll(new URL(baseUrl).port, "PORT"),
    );
  };
  return {
    chat: await environment("claude---output-format"),
    signIn: await environment("claude-auth"),
    codex: await environment("codex-app-server"),
  };
}

test("chats run in the window's environment, whether it or an agent started the server", async () => {
  const chats = await chatEnvironment("agent");
  for (const env of Object.values(chats)) {
    expect(env).toMatchObject({
      CLAUDE_CONFIG_DIR: "/home/owner-claude",
      OPENAI_BASE_URL: "http://owner.test",
    });
    expect(env).not.toHaveProperty("CLAUDECODE");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("CODEX_SANDBOX");
    expect(env).not.toHaveProperty("HTTPS_PROXY");
  }
  expect(chats).toEqual(await chatEnvironment("window"));
}, 30_000);

/** Answers as Codex does, and keeps a turn that says "Wait" running until `finish` exists. */
const standInCodex = (home: string) => `#!${process.execPath}
const { appendFileSync, existsSync } = require("node:fs");
const home = ${JSON.stringify(home)};
const reply = (message) => console.log(JSON.stringify(message));
const session = crypto.randomUUID();
appendFileSync(home + "/codex-processes", process.pid + "\\n");
for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const threadId = params.threadId ?? session + id;
  const result = { config: {}, data: [], thread: { id: threadId }, turn: { id: "turn" } };
  reply({ id, result });
  if (method !== "turn/start") continue;
  const finish = () => {
    if (params.input[0].text.includes("Wait") && !existsSync(home + "/finish"))
      return setTimeout(finish, 20);
    reply({ method: "turn/completed", params: { threadId, turn: { id: "turn", status: "completed" } } });
  };
  finish();
}
`;

test("reopening the window replaces Codex once no turn uses it, so one process is left", async () => {
  const { home, baseUrl, env } = await workspace();
  const commands = join(home, "owner-bin");
  await mkdir(commands);
  await writeFile(join(commands, "codex"), standInCodex(home), { mode: 0o755 });
  const options = { root: repository, baseUrl };
  await connectLocalServer({ ...options, env, client: "agent" });
  const openWindow = (token: string) =>
    connectLocalServer({
      ...options,
      env: {
        ...env,
        PATH: `${commands}:${env.PATH}`,
        XDG_ACTIVATION_TOKEN: token,
      },
      client: "window",
    });
  const api = async (path: string, body?: object) => {
    const response = await fetch(`${baseUrl}/api/cutroom${path}`, {
      method: body ? "POST" : "GET",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  };
  const settled = async (id: string) => {
    for (;;) {
      const { status } = await api(`/agents/sessions/${id}`);
      if (status !== "running") return status;
      await Bun.sleep(20);
    }
  };
  const send = (id: string, text: string) =>
    api(`/agents/sessions/${id}/turns`, { text, skills: [], attachments: [] });
  const processes = async () => {
    await Bun.sleep(200);
    const started = (await readFile(join(home, "codex-processes"), "utf8"))
      .trim()
      .split("\n")
      .map(Number);
    const running = started.filter((pid) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    });
    return { started: started.length, running: running.length };
  };

  let window = await openWindow("first");
  const newChat = async (name: string) => {
    const { id: projectId } = await api("/projects", { name });
    const chat = { projectId, provider: "codex" };
    return (await api("/agents/sessions", chat)).id;
  };
  const id = await newChat("One");
  const other = await newChat("Two");
  await send(id, "Go on");
  expect(await settled(id)).toBe("idle");
  await window.stop();

  window = await openWindow("second");
  await send(id, "Go on");
  expect(await settled(id)).toBe("idle");
  expect(await processes()).toEqual({ started: 2, running: 1 });
  await send(other, "Wait");
  await window.stop();

  await openWindow("third");
  await send(id, "Go on");
  expect(await settled(id)).toBe("idle");
  expect(await processes()).toEqual({ started: 2, running: 1 });
  await writeFile(join(home, "finish"), "");
  expect(await settled(other)).toBe("idle");
  await send(id, "Go on");
  expect(await settled(id)).toBe("idle");
  expect(await processes()).toEqual({ started: 3, running: 1 });
}, 30_000);

test.each(["local agent", "HTTP client"])(
  "a new %s arriving during the idle check can use the shared server",
  async (client) => {
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let connected = false;
    const lifetime = createLifetime({
      work: async () => {
        checking.resolve();
        await resume.promise;
        return idle;
      },
      connected: () => connected,
      quietMs: () => 0,
      close: () => {},
    });
    const hold = () =>
      lifetime.control(new Request("http://local/connect", { method: "POST" }));
    try {
      const previous = await hold();
      await previous?.body?.cancel();
      await checking.promise;
      if (client === "local agent") expect((await hold())?.status).toBe(200);
      else connected = true;
      const incoming = lifetime.admit(
        new Request("http://local/edit", { method: "POST" }),
        () => new Response("saved"),
      );
      resume.resolve();
      expect(await (await incoming).text()).toBe("saved");
    } finally {
      resume.resolve();
      lifetime.close();
    }
  },
);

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

test("agents on two versions share the newer one's server", async () => {
  const { home, baseUrl, env, log } = await workspace();
  const versions = await Promise.all(
    ["0.1.2", "0.1.3"].map(async (version) => {
      const client = new Client({ name: version, version: "1" });
      cleanups.push(() => client.close());
      const app = join(await packaged(home, version), "resources/app");
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(app, "src/server/mcp/stdio.ts")],
          env,
          stderr: "ignore",
        }),
      );
      return client;
    }),
  );
  for (let turn = 0; turn < 3; turn++)
    for (const client of versions)
      expect(
        (await client.callTool({ name: "projects_list", arguments: {} }))
          .isError,
      ).toBeFalsy();
  expect(await (await fetch(`${baseUrl}/health`)).json()).toMatchObject({
    version: "0.1.3",
  });
  // The older agent's server, then the newer one's for both.
  expect((await log()).match(/Cutroom is ready/g)).toHaveLength(2);
}, 30_000);

test("an agent still replaces a newer server whose version is no longer installed", async () => {
  const { home, baseUrl, env } = await workspace();
  const dataHome = join(home, "share");
  const binHome = env.CUTROOM_BIN_HOME;
  const installRoot = join(dataHome, "cutroom/app");
  await installDesktop({
    source: await packaged(home, "0.1.3"),
    dataHome,
    binHome,
  });
  await stageInstallVersion({
    source: await packaged(home, "0.1.2"),
    installRoot,
  });
  const openServer = (version: string) =>
    connectLocalServer({
      root: join(installRoot, version, "resources/app"),
      runtimeBin: join(installRoot, version, "resources/runtime/bin"),
      expectedVersion: version,
      joinNewer: true,
      baseUrl,
      env,
    });
  expect((await openServer("0.1.3")).version).toBe("0.1.3");
  await activateInstallVersion({
    installRoot,
    version: "0.1.2",
    previousVersion: "0.1.3",
    dataHome,
    binHome,
  });
  expect((await openServer("0.1.2")).version).toBe("0.1.2");
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "cutroom mcp starts the server without a window and carries on through an update",
  async () => {
    const {
      home,
      baseUrl,
      env: { CUTROOM_PROJECTS_DIR: elsewhere, ...env },
      socket,
    } = await workspace();
    const agentFolder = join(home, "agent-folder");
    await mkdir(agentFolder);
    await writeFile(
      join(agentFolder, ".env"),
      `CUTROOM_PROJECTS_DIR=${elsewhere}\n`,
    );
    const dataHome = join(home, "share");
    const binHome = env.CUTROOM_BIN_HOME;
    const installRoot = join(dataHome, "cutroom/app");
    const first = await packaged(home, "0.1.2");
    const bridge = join(first, "resources/app/src/server/mcp/bridge.ts");
    const unreadable =
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}';
    await writeFile(
      bridge,
      `console.log("a stray line");
console.log('${unreadable}');
${await readFile(bridge, "utf8")}`,
    );
    const { executable } = await installDesktop({
      source: first,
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
    const transport = new StdioClientTransport({
      command: executable,
      args: ["mcp"],
      cwd: agentFolder,
      env,
      stderr: "pipe",
    });
    let messages = "";
    transport.stderr?.on("data", (chunk) => (messages += String(chunk)));
    await client.connect(transport);
    expect((await client.listTools()).tools.length).toBeGreaterThan(50);
    expect(await answers(baseUrl)).toBe(false);
    expect(messages).toBe("a stray line\n");

    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return JSON.stringify(result.structuredContent);
    };
    const version = async () =>
      JSON.stringify(await (await fetch(`${baseUrl}/health`)).json());
    const created = await call("project_create", { name: "Kept project" });
    const projectId = /"id":"([^"]+)"/.exec(created)?.[1];
    expect(created).toContain(home);
    expect(created).not.toContain(elsewhere);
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
      // The stopping server may have taken the write, so wait for the next one before stopping it.
      await call("projects_list");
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
