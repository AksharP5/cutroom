import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpServer } from "../src/server/mcp/server";
import { CommandSchema } from "../src/shared/timeline/schema";

const cli = resolve(import.meta.dir, "../src/server/cli.ts");
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function shell() {
  const home = await mkdtemp(join(tmpdir(), "cutroom-shell-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    CUTROOM_BUN_PATH: process.execPath,
    CUTROOM_PORT: String(probe.port),
    CUTROOM_QUIET_MS: "60000",
  };
  await probe.stop(true);
  const run = async (
    args: string[],
    { input = "", as }: { input?: string; as?: string } = {},
  ) => {
    const child = Bun.spawn([process.execPath, cli, ...args], {
      env: { ...env, ...(as && { CUTROOM_AGENT_NAME: as }) },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, err, code };
  };
  cleanups.push(() => run(["stop"]));
  return {
    home,
    run,
    /** The parsed answer of a call that must work and print nothing else. */
    async call(tool: string, input: object = {}, as?: string) {
      const { out, err, code } = await run(
        ["call", tool, JSON.stringify(input)],
        { as },
      );
      expect({ err, code }).toEqual({ err: "", code: 0 });
      return JSON.parse(out);
    },
  };
}

test("the shell offers exactly the tools an MCP client gets, without starting the server", async () => {
  const { run } = await shell();
  const listed = await run(["tools"]);
  expect(
    listed.out
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0]),
  ).toEqual([...createMcpServer().toolRegistry.keys()]);
  const described = await run(["tools", "media_import"]);
  expect(described.out).toContain('"paths"');
  expect(JSON.parse((await run(["status"])).out)).toEqual({ running: false });
});

test("an agent's shell can show timeline_edit and each of its commands whole", async () => {
  const { run } = await shell();
  const { out } = await run(["tools", "timeline_edit"]);
  expect(out).toContain('"expectedRevision"');
  expect(out.length).toBeLessThan(30_000);
  const names = out
    .slice(out.indexOf("\nCommands"))
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.split(" ")[0]!);
  expect(names).toEqual(
    CommandSchema.options.map((option) => option.shape.type.value),
  );
  const insert = await run(["tools", "timeline_edit", "insert"]);
  const schema = JSON.parse(insert.out.slice(insert.out.indexOf("{")));
  expect(schema.required).toEqual(["type", "track", "at", "clip"]);
  expect(Object.keys(schema.properties)).toContain("clip");
  expect(await run(["tools", "timeline_edit", "nudge"])).toMatchObject({
    code: 2,
    err: expect.stringContaining("no command called nudge"),
  });
});

test.skipIf(process.platform === "win32")(
  "a shell call starts the server, imports a file by path, and can undo an earlier call's edit",
  async () => {
    const { home, run, call } = await shell();
    const created = await call("project_create", { name: "From a shell" });
    const projectId: string = created.result.id;
    const path = join(home, "tone.svg");
    await writeFile(path, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(
      (await call("media_import", { projectId, paths: [path] })).result,
    ).toEqual({ files: ["assets/tone.svg"] });

    const write = { projectId, path: "note.css", expectedVersion: null };
    const piped = await run(["call", "source_write"], {
      input: JSON.stringify({ ...write, content: ".note { color: red; }" }),
      as: "Colourist",
    });
    expect(piped.code).toBe(0);
    const { historyId } = JSON.parse(piped.out);
    const history = JSON.stringify(await call("history_list", { projectId }));
    expect(history).toContain(historyId);
    expect(history).toContain('"Colourist"');

    const other = await run([
      "call",
      "history_undo",
      JSON.stringify({ projectId, entryId: historyId }),
    ]);
    expect(other.code).toBe(1);
    expect(other.out).toBe("");
    await call("history_undo", { projectId }, "Colourist");
    const file = join(created.result.path, "note.css");
    expect(await readFile(file, "utf8").catch(() => "gone")).toBe("gone");

    expect(JSON.parse((await run(["status"])).out)).toMatchObject({
      running: true,
      work: [],
    });
    expect(JSON.parse((await run(["stop"])).out)).toEqual({ running: false });
    expect(JSON.parse((await run(["status"])).out)).toEqual({ running: false });
  },
  30_000,
);

test("mistakes print an error, nothing on stdout, and a failing exit code", async () => {
  const { run } = await shell();
  for (const [args, code, message] of [
    [["nonsense"], 2, "no command called nonsense"],
    [["call"], 2, "Name a tool"],
    [["call", "nonsense", "{}"], 2, "no tool called nonsense"],
    [["call", "timeline_read", "{"], 2, "must be a JSON object"],
    [["call", "timeline_read", "[]"], 2, "must be a JSON object"],
    [["call", "timeline_read", "{}"], 1, "projectId"],
    [["call", "timeline_read", '{"projectId":"none"}'], 1, "404"],
    [
      ["call", "timeline_read", '{"projectId":"none","form":0}'],
      1,
      "Unknown field at form. Did you mean from?",
    ],
  ] satisfies Array<[string[], number, string]>)
    expect({ args, ...(await run(args)) }).toEqual({
      args,
      out: "",
      err: expect.stringContaining(message),
      code,
    });
}, 30_000);
