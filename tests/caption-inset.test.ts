import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createMcpHttpHandler } from "../src/server/mcp/server";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { CaptionsViewSchema } from "../src/shared/captions";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const Notices = z.object({ notices: z.array(z.string()).optional() });

type Take = {
  edit(...commands: unknown[]): Promise<string[] | undefined>;
  captions(change: object): Promise<z.infer<typeof CaptionsViewSchema>>;
  generated: z.infer<typeof CaptionsViewSchema>;
};

/** A synced nine-second take with captions, as an agent reaches it. */
async function withTake(
  { phone, ...size }: { width?: number; height?: number; phone?: boolean },
  run: (take: Take) => Promise<void>,
) {
  const fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app
    .route("/api/cutroom", timeline)
    .route(
      "/api/cutroom",
      createCaptionRoutes(
        fixture.store,
        fixture.review,
        createTranscriptService(fixture.store, fixture.editInWindow),
        timeline.editInWindow,
      ),
    );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createMcpHttpHandler({
      fetch: (url, init) => fixture.app.request(url, init),
    }),
  });
  const client = new Client({ name: "inset-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/mcp`),
      ),
    );
    const project = await fixture.store.create({
      name: "Take",
      duration: 9,
      ...size,
    });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await client.callTool({
        name,
        arguments: { projectId: project.id, ...args },
      });
      expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true);
      return z
        .object({ structuredContent: z.object({ result: z.unknown() }) })
        .parse(answer).structuredContent.result;
    };
    const film = (name: string, shape: string) => {
      const made = Bun.spawnSync([
        "ffmpeg",
        ...[
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=gray:s=${shape}:r=30:d=9`,
        ],
        join(project.path, name),
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
    };
    film("cam.mp4", phone ? "36x64" : "64x36");
    if (phone) film("scr.mp4", "64x36");
    else
      await Bun.write(
        join(project.path, "scr.mp4"),
        Bun.file(join(project.path, "cam.mp4")),
      );
    const video = (id: string, track: number) =>
      `<video id="${id}" muted src="${id}.mp4" data-link="g" data-start="0" data-duration="9" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`;
    const page = Bun.file(join(project.path, "index.html"));
    await Bun.write(
      page,
      (await page.text()).replace(
        "</main>",
        `${video("scr", 0)}\n${video("cam", 1)}\n</main>`,
      ),
    );
    const edit = async (...commands: unknown[]) =>
      Notices.parse(
        await call("timeline_edit", {
          expectedRevision: TimelineViewSchema.pick({ revision: true }).parse(
            await call("timeline_read"),
          ).revision,
          commands,
        }),
      ).notices;
    await edit(
      { type: "setSource", src: "cam.mp4", role: "camera" },
      { type: "setSource", src: "scr.mp4", role: "screen" },
    );
    const { id: transcriptId } = z.object({ id: z.string() }).parse(
      await call("subtitles_import", {
        mediaPath: "cam.mp4",
        format: "srt",
        text: "1\n00:00:00,000 --> 00:00:03,000\nWhen a drive turns five I replace it\n\n2\n00:00:03,000 --> 00:00:06,000\nThat is all\n\n3\n00:00:06,000 --> 00:00:09,000\nand the old one goes in the drawer\n",
      }),
    );
    const captions = async (change: object) =>
      CaptionsViewSchema.parse(
        await call("captions_edit", { edit: { transcriptId, ...change } }),
      );
    const generated = await captions({ action: "generate" });
    expect(generated.notices).toBeUndefined();

    await run({ edit, captions, generated });
  } finally {
    await client.close();
    server.stop(true);
    await fixture.close();
  }
}

const ready = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

test.skipIf(!ready)(
  "an agent hears when captions run across the camera inset, whichever it adds first, and how to clear it",
  () =>
    withTake({}, async ({ edit, captions, generated }) => {
      const inset = (from: number, to: number) => ({
        type: "setScene",
        from,
        to,
        scene: "inset",
      });
      // Only the short line shows over this inset.
      expect(await edit(inset(95, 170))).toBeUndefined();
      const [notice] = (await edit(inset(170, 270)))!;
      expect(notice).toStartWith(
        '1 caption line runs across the camera inset, the first at 6 seconds: "and the old one goes in the drawer".',
      );
      const [both] = (await edit(inset(0, 95)))!;
      expect(both).toStartWith("2 caption lines run across the camera inset");
      expect((await captions({ action: "generate" })).notices).toEqual([both!]);

      const [first, second, third] = generated.layout.lines;
      const split = await captions({
        action: "layout",
        lines: [
          first!.slice(0, 4),
          first!.slice(4),
          second,
          third!.slice(0, 4),
          third!.slice(4),
        ],
      });
      expect(split.notices).toBeUndefined();
      expect(
        (await captions({ action: "layout", lines: null })).notices,
      ).toHaveLength(1);
      expect(
        (await captions({ action: "layout", bottom: 38 })).notices,
      ).toBeUndefined();
    }),
);

test.skipIf(!ready)(
  "an agent hears when captions run across the face under a portrait screen, and where they fit",
  () =>
    withTake({ width: 1080, height: 1920 }, async ({ edit, captions }) => {
      const scene = (name: string) => ({
        type: "setScene",
        from: 0,
        to: 270,
        scene: name,
      });
      expect(await edit(scene("camera"))).toBeUndefined();
      const [notice] = (await edit(scene("side")))!;
      expect(notice).toBe(
        '5 caption lines run across the speaker\'s face, the first at 0 seconds: "When a drive turns". With captions_edit, layout bottom 82 puts every line in the space above a 16:9 screen.',
      );
      expect(
        (await captions({ action: "layout", bottom: 82 })).notices,
      ).toBeUndefined();
    }),
);

test.skipIf(!ready)(
  "caption notices follow the face after a phone camera is cropped to the bottom half",
  () =>
    withTake(
      { width: 1080, height: 1920, phone: true },
      async ({ edit, captions }) => {
        await edit(
          {
            type: "setSource",
            src: "cam.mp4",
            head: { x: 0.35, y: 0.6, width: 0.25, height: 0.25 },
          },
          { type: "setScene", from: 0, to: 270, scene: "side" },
        );
        const overlap = await captions({ action: "layout", bottom: 32 });
        expect(overlap.notices?.[0]).toContain("speaker's face");
        expect(
          (await captions({ action: "layout", bottom: 50 })).notices,
        ).toBeUndefined();
      },
    ),
);
