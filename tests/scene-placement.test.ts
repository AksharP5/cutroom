import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMediaService } from "../src/server/media/service";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { PipelineResponseSchema } from "../src/shared/pipeline";
import { TrackGainPreviewSchema } from "../src/shared/preview";
import {
  TimelineViewSchema,
  type CommandInput,
} from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

async function switchScene(motion: boolean) {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  const media = createMediaService({});
  const editor = createHyperframesApi(store, review, media);
  app.route(
    "/api/cutroom",
    createTimelineRoutes(store, review, editor.checkPlacement),
  );
  app.route("/api", editor);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  try {
    const { id, path } = await store.create({
      name: "Take",
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      duration: 10,
    });
    const camera = join(path, "assets/camera.mp4");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=s=640x360:r=24:d=10",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      camera,
    ]);
    await copyFile(camera, join(path, "assets/screen.mp4"));
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=d=10",
      join(path, "assets/voice.wav"),
    ]);
    const api = `/projects/${id}`;
    const read = async () =>
      TimelineViewSchema.parse(await (await request(`${api}/timeline`)).json());
    const edit = async (commands: CommandInput[]) => {
      const result = await request(`${api}/commands`, "POST", {
        composition: "index.html",
        expectedRevision: (await read()).revision,
        label: "Switch scene",
        commands,
      });
      expect(result.status).toBe(200);
    };
    const roles = ["camera", "screen"] as const;
    await edit([
      ...roles.map((role, track): CommandInput => ({
        type: "insert",
        track,
        at: 0,
        clip: {
          kind: "video",
          id: role,
          src: `assets/${role}.mp4`,
          duration: 240,
          muted: true,
        },
      })),
      {
        type: "insert",
        track: 2,
        at: 0,
        clip: {
          kind: "audio",
          id: "voice",
          src: "assets/voice.wav",
          duration: 240,
        },
      },
      { type: "link", clipIds: [...roles, "voice"] },
      { type: "setTrack", index: 2, volume: 0.8 },
    ]);
    await edit([
      ...roles.map((role): CommandInput => ({
        type: "setSource",
        src: `assets/${role}.mp4`,
        role,
      })),
      { type: "setScene", from: 0, to: 192, scene: "screen" },
      { type: "setScene", from: 192, to: 240, scene: "side" },
    ]);
    if (motion) {
      await edit([
        {
          type: "insert",
          track: 3,
          at: 0,
          clip: {
            kind: "title",
            id: "headline",
            text: "Headline",
            duration: 240,
          },
        },
      ]);
      await mkdir(join(path, ".hyperframes"), { recursive: true });
      await writeFile(
        join(path, ".hyperframes/studio-motion.json"),
        JSON.stringify({
          motions: [
            {
              kind: "gsap-motion",
              target: {
                sourceFile: "index.html",
                selector:
                  'main:has(#camera[data-cutroom-scene-steps*="camera"]) #headline',
              },
              from: { x: 0 },
              to: { x: 500 },
              start: 0,
              duration: 5,
            },
          ],
        }),
      );
    }
    const open = async (page: string) => {
      const redirect = await fetch(
        `${server.url.origin}/api${api}/isolated-preview?document=${page}`,
        { redirect: "manual" },
      );
      const result = await fetch(
        new URL(redirect.headers.get("location")!, server.url),
        {
          headers: {
            "sec-fetch-dest": "iframe",
            "sec-fetch-site": "same-origin",
          },
        },
      );
      return /cutroom-mix-signature" content="([^"]+)"/.exec(
        await result.text(),
      )![1]!;
    };
    const shown = await open("first");
    const before = await read();
    const plan = async (signature = shown) =>
      PipelineResponseSchema.parse(
        await (
          await request(
            `${api}/pipeline?placement=first&shown=${encodeURIComponent(signature)}`,
          )
        ).json(),
      );
    await edit([{ type: "setScene", from: 48, to: 192, scene: "camera" }]);
    const target = await plan();
    const comparison = await fetch(
      `${server.url.origin}/api${api}/isolated-preview?cutroom-mix=1&cutroom-layout=first&cutroom-shown=${encodeURIComponent(shown)}`,
    );
    const { binding } = TrackGainPreviewSchema.parse(await comparison.json());
    if (motion) {
      expect(target.placement).toBeUndefined();
      expect(binding).toBeUndefined();
      return;
    }
    expect(binding).toEqual(target.placement);
    expect(target.placement).toMatchObject({
      page: "first",
      mix: { signature: shown },
      before: { timeline: before.revision },
      after: { source: target.revision, timeline: (await read()).revision },
    });
    expect((await plan("different")).placement).toBeUndefined();
    const source = join(path, "index.html");
    const saved = await readFile(source, "utf8");
    await writeFile(source, saved.replace("</head>", "\n</head>"));
    expect((await plan()).placement).toBeUndefined();
    await writeFile(source, saved);
    await open("next");
    expect((await plan()).placement).toBeUndefined();
  } finally {
    await server.stop(true);
    await media.dispose();
    await fixture.close();
  }
}

test("only a verified placement on the open page can use its loaded mix", () =>
  switchScene(false));
test("Studio motion can target a title through the changed camera attributes, so neither path retains the page", () =>
  switchScene(true));
