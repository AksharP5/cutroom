import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";
import { agentSessionSchema } from "../src/shared/agent";
import { projectFixture } from "./project-fixture";
import { reservePort } from "./reserve-port";

test("shutdown drains admitted timeline reads before releasing project history", async () => {
  const fixture = await projectFixture();
  const { store, review } = fixture;
  try {
    const project = await store.create({ name: "Interview" });
    await store.history(project);
    const read = () =>
      review.readComposition(project, "index.html", () =>
        store.document(project),
      );
    const first = read();
    const queued = read();
    const closing = store.close();
    const [current, next] = await Promise.all([first, queued, closing]);
    expect(next).toEqual(current);
    await expect(read()).rejects.toMatchObject({ status: 503 });
  } finally {
    await fixture.close();
  }
});

test("shutdown closes admission immediately and repeated callers share cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-shutdown-"));
  const runtime = await createApp({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  try {
    const closing = runtime.dispose();
    const response = await runtime.app.request(
      "http://127.0.0.1:4317/api/cutroom/projects",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Late project" }),
      },
    );
    expect(response.status).toBe(503);
    expect(runtime.dispose()).toBe(closing);
    await closing;
    expect(
      (await runtime.app.request("http://127.0.0.1:4317/health")).status,
    ).toBe(503);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("starting removes the model download of a Cutroom that was killed, and no other", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-download-"));
  const models = join(root, "background-removal/models");
  const ended = Bun.spawn(["true"]);
  await ended.exited;
  const partial = (pid: number) => `u2net_human_seg.onnx.${pid}.part`;
  await mkdir(models, { recursive: true });
  for (const name of [
    partial(ended.pid),
    partial(process.pid),
    `other.onnx.${ended.pid}.part`,
  ])
    await writeFile(join(models, name), "half a model");
  const before = process.env.HYPERFRAMES_CACHE_DIR;
  process.env.HYPERFRAMES_CACHE_DIR = root;
  try {
    const runtime = await createApp({
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
    });
    await runtime.dispose();
    expect((await readdir(models)).sort()).toEqual([
      `other.onnx.${ended.pid}.part`,
      partial(process.pid),
    ]);
  } finally {
    if (before === undefined) delete process.env.HYPERFRAMES_CACHE_DIR;
    else process.env.HYPERFRAMES_CACHE_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("the copied external MCP command connects to the selected local port", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { z } = await import("zod");
  const root = await mkdtemp(join(tmpdir(), "cutroom-custom-port-"));
  const port = await reservePort();
  const runtime = await createApp({
    dataDir: root,
    projectsDir: join(root, "projects"),
    port,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: runtime.app.fetch,
  });
  const client = new Client({ name: "cutroom-port-test", version: "1" });
  try {
    await runtime.projects.create({ name: "Custom port project" });
    const response = await fetch(`${server.url}api/cutroom/status`);
    const { mcpCommand } = z
      .object({ mcpCommand: z.string() })
      .parse(await response.json());
    await client.connect(
      new StdioClientTransport({
        command: "/bin/sh",
        args: ["-c", mcpCommand],
        stderr: "ignore",
      }),
    );
    const result = await client.callTool({ name: "projects_list" });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain("Custom port project");
  } finally {
    await client.close();
    await runtime.dispose();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test.each(["directory", "socket"])(
  "the public server still starts when the private import %s path is occupied",
  async (blocked) => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-import-socket-"));
    const port = String(await reservePort());
    const origin = `http://127.0.0.1:${port}`;
    const directory = join(root, ".media-import");
    const occupied =
      blocked === "socket" ? join(directory, `${port}.sock`) : directory;
    if (blocked === "socket") await mkdir(directory, { mode: 0o700 });
    await writeFile(occupied, "already here");
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/server/index.ts")],
      {
        env: {
          ...process.env,
          CUTROOM_PORT: port,
          CUTROOM_DATA_DIR: root,
          CUTROOM_PROJECTS_DIR: join(root, "projects"),
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const errors = new Response(child.stderr).text();
    try {
      let health: Response | undefined;
      const deadline = Date.now() + 8000;
      while (!health?.ok && Date.now() < deadline && child.exitCode === null) {
        health = await fetch(`${origin}/health`).catch(() => undefined);
        if (!health?.ok) await Bun.sleep(30);
      }
      expect(health?.ok).toBe(true);
      expect((await fetch(`${origin}/api/cutroom/projects`)).status).toBe(200);
      expect(await readFile(occupied, "utf8")).toBe("already here");
    } finally {
      child.kill();
      await child.exited;
      await rm(root, { recursive: true, force: true });
    }
    expect(await errors).toContain("Local media import is unavailable");
  },
  10_000,
);

const codexAwaitingApproval = String.raw`
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid));
process.stderr.write("ERROR codex_core: stream disconnected\n".repeat(200));
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") reply({ id, result: {} });
  if (method === "config/read") reply({ id, result: { config: {} } });
  if (method === "thread/start") reply({ id, result: { thread: { id: "native" } } });
  if (method === "turn/start") {
    reply({ id, result: { turn: { id: "turn" } } });
    reply({ id: 1, method: "item/commandExecution/requestApproval", params: { threadId: "native", command: "ls" } });
  }
}
`;

test.each(["Codex crashes", "Cutroom is stopped"])(
  "the chat is kept when %s with an approval open",
  async (ending) => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-codex-exit-"));
    const script = join(root, "codex.mjs");
    const processId = join(root, "codex.pid");
    await writeFile(script, codexAwaitingApproval);
    await writeFile(
      join(root, "codex"),
      `#!/bin/sh\nexec "${process.execPath}" "${script}" "${processId}"\n`,
    );
    await chmod(join(root, "codex"), 0o755);
    const port = String(await reservePort());
    const origin = `http://127.0.0.1:${port}`;
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/server/index.ts")],
      {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          CUTROOM_PORT: port,
          CUTROOM_DATA_DIR: root,
          CUTROOM_PROJECTS_DIR: join(root, "projects"),
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    const api = async (path: string, body?: object) => {
      const response = await fetch(`${origin}/api/cutroom${path}`, {
        method: body ? "POST" : "GET",
        headers: { origin, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      return response.json();
    };
    const chat = async (id: string, status: string) => {
      const deadline = Date.now() + 4000;
      let session = agentSessionSchema.parse(
        await api(`/agents/sessions/${id}`),
      );
      while (session.status !== status && Date.now() < deadline) {
        await Bun.sleep(30);
        session = agentSessionSchema.parse(await api(`/agents/sessions/${id}`));
      }
      return session;
    };
    try {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const ready = await fetch(`${origin}/health`).catch(() => undefined);
        if (ready?.ok) break;
        await Bun.sleep(30);
      }
      const project = await api("/projects", { name: "Codex exit" });
      const { id } = await api("/agents/sessions", {
        projectId: project.id,
        provider: "codex",
      });
      await api(`/agents/sessions/${id}/turns`, { text: "List the files" });
      expect((await chat(id, "waiting")).pendingRequest?.target).toBe("ls");
      if (ending === "Codex crashes") {
        process.kill(Number(await readFile(processId, "utf8")), "SIGKILL");
        const ended = await chat(id, "error");
        expect(ended.pendingRequest).toBeUndefined();
        expect(ended.messages.map(({ text }) => text)).toEqual([
          "List the files",
          "Codex stopped unexpectedly. Try again.",
        ]);
        const { detail } = ended.messages[1]!;
        expect(detail).toStartWith("Codex process exited (SIGKILL).");
        expect(detail).toContain("ERROR codex_core: stream disconnected");
      }
      child.kill();
      expect(await child.exited).toBe(0);
      expect(await readFile(join(root, "agents.json"), "utf8")).toContain(
        "List the files",
      );
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);
