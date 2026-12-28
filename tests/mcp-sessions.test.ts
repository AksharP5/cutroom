import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { projectFixture } from "./project-fixture";

const idle = 30 * 60 * 1000;
function manualClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  return {
    after(delay: number, run: () => void) {
      const id = next++;
      timers.set(id, { at: now + delay, run });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
    },
    pending: () => timers.size,
  };
}
const base = "http://127.0.0.1:4930/mcp";
function request(id: string, method = "POST") {
  return new Request(base, {
    method,
    headers: {
      "mcp-session-id": id,
      "mcp-protocol-version": "2025-03-26",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    ...(method === "POST" && {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    }),
  });
}
async function connect(handler: ReturnType<typeof createMcpHttpHandler>) {
  const client = new Client({ name: "Idle session regression", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(base), {
    fetch: async (url, init) => handler(new Request(url, init)),
  });
  await client.connect(transport);
  return { client, id: transport.sessionId! };
}

test("150 disconnected SDK clients expire and server.close ends their streams", async () => {
  const clock = manualClock();
  const handler = createMcpHttpHandler({}, clock);
  const ids: string[] = [];
  try {
    for (let i = 0; i < 150; i++) {
      const { client, id } = await connect(handler);
      ids.push(id);
      await client.close();
    }
    const initialized = await handler(
      new Request(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "Expiry stream", version: "1" },
          },
        }),
      }),
    );
    await initialized.text();
    const stream = await handler(
      request(initialized.headers.get("mcp-session-id")!, "GET"),
    );
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    clock.advance(idle);
    expect((await handler(request(ids[0]!))).status).toBe(404);
    expect((await handler(request(ids.at(-1)!))).status).toBe(404);
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(clock.pending()).toBe(0);
  } finally {
    await handler.dispose();
  }
});

test("activity refreshes only that session's idle deadline and disposal cancels expiry", async () => {
  const clock = manualClock();
  const handler = createMcpHttpHandler({}, clock);
  try {
    const a = await connect(handler);
    const b = await connect(handler);
    await a.client.close();
    await b.client.close();
    clock.advance(idle - 1);
    expect((await handler(request(a.id))).status).toBe(200);
    clock.advance(1);
    expect((await handler(request(b.id))).status).toBe(404);
    expect((await handler(request(a.id))).status).toBe(200);
    await handler.dispose();
    expect(clock.pending()).toBe(0);
    expect((await handler(request(a.id))).status).toBe(404);
  } finally {
    await handler.dispose();
  }
});

test("a running tool cannot expire, and its completion starts a fresh idle period", async () => {
  const clock = manualClock();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handler = createMcpHttpHandler(
    {
      fetch: async () => {
        entered.resolve();
        await release.promise;
        return Response.json({ projects: [] });
      },
    },
    clock,
  );
  const { client, id } = await connect(handler);
  try {
    const working = client.callTool({ name: "projects_list", arguments: {} });
    await entered.promise;
    clock.advance(idle * 2);
    expect(clock.pending()).toBe(0);
    release.resolve();
    expect((await working).isError).not.toBe(true);
    await client.close();
    clock.advance(idle);
    expect((await handler(request(id))).status).toBe(404);
  } finally {
    release.resolve();
    await client.close();
    await handler.dispose();
  }
});

test("a cancelled call, or one whose session ends, stops counting as running", async () => {
  const clock = manualClock();
  const entered = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  let calls = 0;
  const handler = createMcpHttpHandler(
    {
      fetch: () => {
        entered[calls++]!.resolve();
        return new Promise(() => {});
      },
    },
    clock,
  );
  let open = 0;
  const client = new Client({ name: "Cancelled call", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(base), {
    fetch: async (url, init) => {
      open++;
      return handler(new Request(url, init)).finally(() => open--);
    },
  });
  await client.connect(transport);
  try {
    const cancel = new AbortController();
    const create = (signal?: AbortSignal) =>
      client
        .callTool(
          { name: "project_create", arguments: { name: "Cut" } },
          undefined,
          { signal },
        )
        .catch(() => "ended");
    const cancelled = create(cancel.signal);
    await entered[0]!.promise;
    cancel.abort();
    expect(await cancelled).toBe("ended");
    await Bun.sleep(20);
    expect(open).toBe(0);
    expect(clock.pending()).toBe(1);

    const cutOff = create();
    await entered[1]!.promise;
    await transport.terminateSession();
    expect(await cutOff).toBe("ended");
    expect(open).toBe(0);
    expect(handler.sessions()).toBe(0);
  } finally {
    await client.close();
    await handler.dispose();
  }
});

test("a write cut off midway says it may have been made", async () => {
  const handler = createMcpHttpHandler({
    fetch: async (_url, init) => {
      throw new Error(`${init?.method} cut off.`);
    },
  });
  const { client } = await connect(handler);
  const text = async (name: string, args: Record<string, unknown>) =>
    JSON.stringify((await client.callTool({ name, arguments: args })).content);
  try {
    expect(await text("project_create", { name: "Cut" })).toContain(
      "POST cut off. The change may have been made. Read the project before trying again.",
    );
    expect(await text("projects_list", {})).not.toContain("may have been made");
  } finally {
    await client.close();
    await handler.dispose();
  }
});

test("a call that reuses a running call's id is refused, and cancelling ends the first", async () => {
  const clock = manualClock();
  const entered = Promise.withResolvers<void>();
  const handler = createMcpHttpHandler(
    {
      fetch: () => {
        entered.resolve();
        return new Promise(() => {});
      },
    },
    clock,
  );
  const { client, id } = await connect(handler);
  const post = (message: object) =>
    handler(
      new Request(request(id), {
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      }),
    );
  const create = {
    id: 7,
    method: "tools/call",
    params: { name: "project_create", arguments: { name: "Cut" } },
  };
  try {
    const first = post(create);
    await entered.promise;
    expect((await post(create)).status).toBe(400);
    await post({
      method: "notifications/cancelled",
      params: { requestId: create.id },
    });
    expect((await first).status).toBe(202);
    await client.close();
    clock.advance(idle);
    expect(handler.sessions()).toBe(0);
  } finally {
    await client.close();
    await handler.dispose();
  }
});

test("a duplicate id rejects the entire batch without writing or reserving the id", async () => {
  const f = await projectFixture();
  const handler = createMcpHttpHandler({
    fetch: (url, init) => f.app.request(url, init),
  });
  const { client, id } = await connect(handler);
  const create = (name: string) => ({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "project_create", arguments: { name } },
  });
  const post = (body: object) =>
    handler(new Request(request(id), { body: JSON.stringify(body) }));
  try {
    expect((await post([create("Alpha"), create("Beta")])).status).toBe(400);
    expect(await f.store.list()).toHaveLength(0);
    expect((await post(create("Gamma"))).status).toBe(200);
    expect((await f.store.list()).map((p) => p.name)).toEqual(["Gamma"]);
  } finally {
    await client.close();
    await handler.dispose();
    await f.close();
  }
});

test("cancelling one call of a batch still answers the others", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const handler = createMcpHttpHandler({
    fetch: async () => {
      if (++calls === 2) entered.resolve();
      await release.promise;
      return Response.json({ id: "made" });
    },
  });
  const { client, id } = await connect(handler);
  const post = (body: object) =>
    handler(new Request(request(id), { body: JSON.stringify(body) }));
  const create = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "project_create", arguments: { name: "Cut" } },
  });
  try {
    const batch = post([create(7), create(8)]);
    await entered.promise;
    await post({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7 },
    });
    release.resolve();
    const answer = await batch;
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject([
      { id: 7, error: { message: expect.stringContaining("Cancelled") } },
      { id: 8, result: { content: [{ text: '{"id":"made"}' }] } },
    ]);
  } finally {
    release.resolve();
    await client.close();
    await handler.dispose();
  }
});
