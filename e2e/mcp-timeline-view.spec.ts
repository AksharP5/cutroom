import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

/** Whether a picture's centre is red or blue, from any image FFmpeg reads. */
const centre = (image: Buffer, width: number, height: number) => {
  const pixel = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-vf",
      `crop=2:2:${width / 2}:${height / 2}`,
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { input: image },
  );
  expect(pixel.status, pixel.stderr?.toString() ?? pixel.error?.message).toBe(
    0,
  );
  const [red, , blue] = pixel.stdout;
  if (red! - blue! > 150) return "red";
  if (blue! - red! > 150) return "blue";
  return `red=${red}, blue=${blue}`;
};

test("timeline_view and Save Frame draw HEVC and H.264 clips placed through the app", async ({
  request,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const client = new Client({ name: "Placed take proof", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    // Made by the app with nothing hand-written, so the page is the one Cutroom writes.
    const created = await client.callTool({
      name: "project_create",
      arguments: {
        name: "Placed take",
        width: 320,
        height: 240,
        fps: { num: 60, den: 1 },
      },
    });
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    const project = ProjectSchema.parse(
      JSON.parse(
        z.tuple([z.object({ text: z.string() })]).parse(created.content)[0]
          .text,
      ),
    );
    const projectApi = `/api/cutroom/projects/${project.id}`;
    await mkdir(join(project.path, "assets"), { recursive: true });
    // The owner's recording format: HEVC in Matroska with AAC, which Chromium cannot draw.
    const video = spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=320x240:r=60:d=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=48000:duration=4",
      "-vf",
      "drawbox=color=blue:t=fill:enable=gte(t\\,2)",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-x265-params",
      "pools=2:log-level=error",
      "-c:a",
      "aac",
      join(project.path, "assets", "take.mkv"),
    ]);
    expect(video.status, video.stderr?.toString() ?? video.error?.message).toBe(
      0,
    );
    // A long H.264 take with sparse keyframes, so a far seek outlasts the capture's own waits.
    const long = spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=1280x720:r=60:d=120",
      "-vf",
      "drawbox=color=blue:t=fill:enable=gte(t\\,60)",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "1200",
      "-pix_fmt",
      "yuv420p",
      join(project.path, "assets", "long.mp4"),
    ]);
    expect(long.status, long.stderr?.toString() ?? long.error?.message).toBe(0);
    const placed = await request.post(projectApi + "/commands", {
      data: {
        expectedRevision: TimelineViewSchema.parse(
          await (await request.get(projectApi + "/timeline")).json(),
        ).revision,
        commands: [
          {
            type: "insert",
            track: 0,
            at: 0,
            clip: { kind: "video", src: "assets/take.mkv", duration: 240 },
          },
          {
            type: "insert",
            track: 0,
            at: 240,
            clip: { kind: "video", src: "assets/long.mp4", duration: 7200 },
          },
        ],
      },
    });
    expect(placed.ok(), await placed.text()).toBe(true);
    const reply = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frames: [30, 150] },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const [red, , blue] = z
      .tuple([
        z.object({ type: z.literal("image"), data: z.string() }),
        z.unknown(),
        z.object({ type: z.literal("image"), data: z.string() }),
        z.unknown(),
      ])
      .parse(reply.content);
    expect(centre(Buffer.from(red.data, "base64"), 320, 240)).toBe("red");
    expect(centre(Buffer.from(blue.data, "base64"), 320, 240)).toBe("blue");
    const still = await request.post(`/api/projects/${project.id}/still`, {
      data: { frame: 150 },
    });
    expect(still.ok(), await still.text()).toBe(true);
    const { path } = z.object({ path: z.string() }).parse(await still.json());
    expect(centre(await readFile(path), 320, 240)).toBe("blue");
    // Separate calls, so each far seek starts from the previous call's picture.
    for (const [frame, colour] of [
      [240 + 7100, "blue"],
      [240 + 1100, "red"],
      [240 + 4700, "blue"],
      [240 + 3500, "red"],
    ] as const) {
      const view = await client.callTool({
        name: "timeline_view",
        arguments: { projectId: project.id, frame },
      });
      expect(view.isError, JSON.stringify(view.content)).not.toBe(true);
      const [image] = z
        .tuple([
          z.object({ type: z.literal("image"), data: z.string() }),
          z.unknown(),
        ])
        .parse(view.content);
      expect(
        centre(Buffer.from(image.data, "base64"), 320, 240),
        `frame ${frame}`,
      ).toBe(colour);
    }
  } finally {
    await client.close();
  }
});

test("timeline_view draws alternating far seeks in one long source", async ({
  request,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const response = await request.post("/api/cutroom/projects", {
    data: { name: "Long take", duration: 1, width: 320, height: 240 },
  });
  const body: unknown = await response.json();
  expect(response.ok(), JSON.stringify(body)).toBe(true);
  const project = ProjectSchema.parse(body);
  const video = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=96x54:r=60:d=1800",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:sample_rate=8000:duration=1800",
    "-vf",
    "drawbox=color=blue:t=fill:enable=gte(t\\,900),select=not(eq(mod(n\\,5)\\,2))",
    "-fps_mode",
    "vfr",
    // AAC priming would start the file before zero, and move the boundary off 900 s.
    "-c:a",
    "pcm_s16le",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-g",
    "120",
    "-x265-params",
    "pools=2:log-level=error",
    join(project.path, "take.mkv"),
  ]);
  expect(video.status, video.stderr?.toString() ?? video.error?.message).toBe(
    0,
  );
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><style>body{margin:0}video{position:absolute;inset:0;width:100%;height:100%}</style><main data-composition-id="main" data-width="96" data-height="54" data-fps="60" data-duration="1400"><video class="clip" id="take" src="take.mkv" muted data-start="0" data-duration="1400" data-media-start="351.4" data-track-index="0"></video></main>',
  );
  const client = new Client({ name: "Long take proof", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const picture = z.object({ type: z.literal("image"), data: z.string() });
    const errors: string[] = [];
    const check = async (frames: number[]) => {
      const started = performance.now();
      const reply = await client.callTool({
        name: "timeline_view",
        arguments: {
          projectId: project.id,
          ...(frames.length === 1 ? { frame: frames[0] } : { frames }),
        },
      });
      if (reply.isError) {
        errors.push(JSON.stringify(reply.content));
        return;
      }
      console.log(
        `${frames.join(", ")} in ${Math.round(performance.now() - started)} ms`,
      );
      for (const [index, frame] of frames.entries()) {
        const image = picture.parse(
          z.array(z.unknown()).parse(reply.content)[2 * index],
        );
        const pixel = spawnSync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-f",
            "mjpeg",
            "-i",
            "pipe:0",
            "-vf",
            "crop=2:2:48:26",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { input: Buffer.from(image.data, "base64") },
        );
        expect(
          pixel.status,
          pixel.stderr?.toString() ?? pixel.error?.message,
        ).toBe(0);
        const [red, , blue] = pixel.stdout;
        if ((frame < 32_916 ? red! - blue! : blue! - red!) <= 200)
          errors.push(`Frame ${frame} drew red=${red}, blue=${blue}`);
      }
    };
    for (const frame of [15_001, 45_002, 12_003, 48_004]) await check([frame]);
    await check([13_003, 46_005, 32_915, 32_916]);
    expect(errors).toEqual([]);
  } finally {
    await client.close();
  }
});
