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

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "an agent hears when captions run across the camera inset, whichever it adds first, and how to clear it",
  async () => {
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
      const project = await fixture.store.create({ name: "Take", duration: 9 });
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
      const made = Bun.spawnSync([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i", "color=gray:s=64x36:r=30:d=9"],
        join(project.path, "cam.mp4"),
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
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
      const inset = (from: number, to: number) => ({
        type: "setScene",
        from,
        to,
        scene: "inset",
      });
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
    } finally {
      await client.close();
      server.stop(true);
      await fixture.close();
    }
  },
);
