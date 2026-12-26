import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("an agent's level change on a playing linked clip, and its Undo, keep the playing preview", async ({
  page,
  request,
  baseURL,
}) => {
  const client = new Client({ name: "Level agent", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args });
      const text = z
        .array(z.object({ text: z.string() }))
        .parse(reply.content)
        .map((part) => part.text)
        .join("\n");
      expect(reply.isError, text).not.toBe(true);
      return text;
    };
    const project = ProjectSchema.parse(
      JSON.parse(
        await call("project_create", {
          name: "Agent level",
          width: 320,
          height: 240,
          fps: { num: 30, den: 1 },
        }),
      ),
    );
    await mkdir(join(project.path, "assets"), { recursive: true });
    for (const [role, colour, tone] of [
      ["camera", "red", 440],
      ["screen", "blue", 660],
    ] as const) {
      const made = spawnSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=${colour}:s=320x240:r=30:d=22`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${tone}:sample_rate=48000:duration=22`,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "pcm_s16le",
        join(project.path, "assets", `${role}.mkv`),
      ]);
      expect(made.status, made.stderr?.toString()).toBe(0);
    }
    const edit = async (commands: unknown[]) =>
      call("timeline_edit", {
        projectId: project.id,
        expectedRevision: TimelineViewSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${project.id}/timeline`)
          ).json(),
        ).revision,
        commands,
      });
    await edit([
      ...(["camera", "screen"] as const).map((role, index) => ({
        type: "insert",
        track: index * 2,
        at: 0,
        clip: {
          kind: "video",
          src: `assets/${role}.mkv`,
          duration: 600,
          mediaStart: 1,
          id: role,
        },
        linkedAudio: { id: `${role}-sound`, track: index * 2 + 1 },
      })),
      {
        type: "link",
        clipIds: ["camera", "camera-sound", "screen", "screen-sound"],
      },
    ]);
    await edit([
      { type: "split", at: 300 },
      ...(["camera", "screen"] as const).map((role) => ({
        type: "setSource",
        role,
        src: `assets/${role}.mkv`,
      })),
      { type: "setScene", from: 0, to: 150, scene: "camera" },
      { type: "setScene", from: 150, to: 300, scene: "screen" },
      { type: "setScene", from: 300, to: 600, scene: "camera" },
    ]);
    // A crossfade at the cut and a track gain, as an edited recording has, make the clip's own
    // level live.
    const sound = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.filter((clip) => clip.track === 1);
    await edit([
      {
        type: "setTransitions",
        cuts: [
          {
            from: sound[0]!.id,
            to: sound[1]!.id,
            transition: { kind: "dissolve", duration: 2, alignment: "center" },
          },
        ],
      },
      { type: "setTrack", index: 1, volume: 0.8 },
    ]);
    // Open the project once its footage is prepared, so the preview plays it from the start.
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
    await expect(page.locator(".tl-preparing")).toHaveCount(0);
    const voice = page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator("audio#camera-sound");
    const copy = "assets/camera.mkv?cutroom-sound=1";
    await expect
      .poll(() =>
        voice.evaluate(async (_, src) => {
          const response = await fetch(src, {
            headers: { Range: "bytes=0-0" },
          });
          return response.headers.get("content-type");
        }, copy),
      )
      .toBe("audio/wav");
    await page.reload();
    await waitForPreview(page, { timing: true });
    await expect(voice).toHaveAttribute("src", copy);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
    await page.getByRole("button", { name: "Play", exact: true }).click();
    const clock = page.locator(".edit-timecode button");
    await expect(clock).not.toHaveText("00:00:00:00");
    const opened = await voice.evaluate(() => performance.timeOrigin);

    await edit([{ type: "setClip", clipId: "camera-sound", volume: 0.5 }]);
    await expect(voice).toHaveAttribute("data-volume", "0.5");
    expect(await voice.evaluate(() => performance.timeOrigin)).toBe(opened);

    await call("history_undo", { projectId: project.id });
    await expect(voice).not.toHaveAttribute("data-volume");
    expect(await voice.evaluate(() => performance.timeOrigin)).toBe(opened);
    const playing = await clock.innerText();
    await expect(clock).not.toHaveText(playing);
  } finally {
    await client.close();
  }
});
