import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sceneCommands } from "../src/client/edit/keys";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import {
  cutCommands,
  cutEdges,
  restoreCommands,
} from "../src/server/transcript/cuts";
import { sceneAt } from "../src/shared/timeline/scene";
import { storedTimeline } from "../src/server/timeline/composition";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test("layout holds survive UI and MCP edits, saved HTML, Undo, razor and Script restore", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "scene-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const { path, id } = await fixture.store.create({
      name: "Take",
      duration: 6,
    });
    const file = join(path, "index.html");
    const html = () => Bun.file(file).text();
    const api = `/projects/${id}`;
    const read = async () =>
      TimelineViewSchema.parse(
        await (await fixture.request(`${api}/timeline`)).json(),
      );
    const edit = async (commands: CommandInput[]) => {
      const res = await fixture.request(`${api}/commands`, "POST", {
        commands,
        expectedRevision: (await read()).revision,
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return (await read()).timeline;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({
        name,
        arguments: { projectId: id, ...args },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    };
    const made = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=gray:s=64x36:r=30:d=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=6",
      join(path, "cam.mp4"),
    ]);
    expect(made.exitCode, made.stderr.toString()).toBe(0);
    await Bun.write(join(path, "scr.mp4"), Bun.file(join(path, "cam.mp4")));
    const video = (id: string, track: number) =>
      `<video id="${id}" muted src="${id}.mp4" data-link="g" data-start="0" data-duration="6" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`;
    await Bun.write(
      file,
      (await html()).replace(
        "</main>",
        `${video("scr", 0)}
${video("cam", 1)}
<audio id="voice" src="cam.mp4" data-link="g" data-start="0" data-duration="6" data-track-index="2"></audio>
</main>`,
      ),
    );
    const initial = await edit([
      { type: "setSource", src: "cam.mp4", role: "camera" },
      { type: "setSource", src: "scr.mp4", role: "screen" },
      { type: "setClip", clipId: "cam", opacity: 0.87 },
      { type: "setScene", from: 0, to: 180, scene: "side" },
    ]);
    const baseline = await html();
    expect(baseline).not.toContain("data-cutroom-scene-steps");
    await edit(
      sceneCommands(initial, { frame: 177, selection: new Set() }, "inset"),
    );
    const first = await html();
    await call("timeline_edit", {
      expectedRevision: (await read()).revision,
      commands: [{ type: "setScene", from: 90, to: 93, scene: "screen" }],
    });
    const mixed = await html();
    expect(mixed.match(/<audio[^>]*>/g)).toEqual(
      baseline.match(/<audio[^>]*>/g),
    );
    const current = (await read()).timeline;
    const camera = (t: Timeline) => t.clips.find((c) => c.id === "cam")!;
    expect(camera(current).opacity).toBe(0.87);
    expect(current.clips).toHaveLength(3);
    const samples = (t: Timeline) =>
      [89, 90, 92, 93, 176, 177].map((f) => sceneAt(camera(t), f));
    expect(samples(current)).toEqual([
      "side",
      "screen",
      "screen",
      "side",
      "side",
      "inset",
    ]);
    expect(mixed).toMatch(
      /data-cutroom-keyframes="[^"]*crop[^"]* 1080 0 0 0 hold/,
    );
    await call("history_undo");
    expect(await html()).toBe(first);
    expect((await fixture.request(`${api}/history/undo`, "POST")).status).toBe(
      200,
    );
    expect(await html()).toBe(baseline);
    expect((await fixture.request(`${api}/history/redo`, "POST")).status).toBe(
      200,
    );
    await call("history_redo");
    expect(await html()).toBe(mixed);
    const split = await edit([{ type: "split", clipIds: ["cam"], at: 90 }]);
    expect(split.clips).toHaveLength(6);
    const right = split.clips.find((c) => c.track === 1 && c.start === 90)!;
    expect(right.link).not.toBe(camera(split).link);
    expect(sceneAt(right, 90)).toBe("screen");
    const joined = await edit([{ type: "join", from: "cam", to: right.id }]);
    expect(samples(joined)).toEqual(samples(current));
    for (const [edge, to, back] of [
      ["start", 94, 0],
      ["end", 89, 180],
    ] as const) {
      const trimmed = await edit([
        { type: "trim", clipId: "cam", edge, to, linked: true },
      ]);
      expect(trimmed.clips.map((c) => c.duration)).toEqual(
        Array(3).fill(edge === "start" ? 86 : 89),
      );
      expect(
        samples(
          await edit([
            { type: "trim", clipId: "cam", edge, to: back, linked: true },
          ]),
        ),
      ).toEqual(samples(current));
    }
    const transcript = {
      id: "talk",
      mediaPath: "cam.mp4",
      sourceFile: "index.html",
      language: "en",
      createdAt: "2026-01-01T00:00:00.000Z",
      files: new Map([["cam.mp4", "cam.mp4"]]),
      words: [
        { id: "a", text: "one", start: 1, end: 2 },
        { id: "b", text: "two", start: 2.8, end: 3.3 },
        { id: "c", text: "three", start: 4, end: 5 },
      ],
    };
    const ids = new Set(["b"]);
    const before = (await read()).timeline;
    const cut = cutCommands(transcript, before, ids);
    const short = await edit(cut.commands);
    const notes = cutEdges(before, short, cut.removed, new Set());
    let seq = 0;
    const restored = await edit(
      restoreCommands(
        transcript,
        short,
        ids,
        (name) => `${name}-${++seq}`,
        undefined,
        notes,
      ),
    );
    expect(restored.clips).toHaveLength(3);
    expect(samples(restored)).toEqual(samples(current));
    const cleared = await edit([
      { type: "setScene", from: 91, to: 95, scene: null },
    ]);
    const released = await edit([
      { type: "setSource", src: "cam.mp4", role: null },
    ]);
    // The role's layout stays drawn as the same Hold keyframes, now the clip's own motion.
    const shown = (t: Timeline) => {
      const { position, scale, crop } = camera(t).keyframes ?? {};
      return Array.from({ length: camera(t).duration }, (_, f) =>
        [position, scale, crop].map(
          (keys) => keys?.findLast((k) => k.frame <= f)?.value,
        ),
      );
    };
    expect(camera(released).sceneSteps).toBeUndefined();
    expect(shown(released)).toEqual(
      shown(storedTimeline(cleared, { width: 1920, height: 1080 })),
    );
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
});
