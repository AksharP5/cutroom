import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMediaService } from "../src/server/media/service";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { PreviewTimingSchema } from "../src/shared/preview";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test("the preview joins kept stereo samples and a pending edit cannot invalidate the playing range", async () => {
  const fixture = await projectFixture();
  const { store, review, app } = fixture;
  const editor = createHyperframesApi(store, review);
  app.route("/api", editor);
  try {
    const project = await store.create({
      name: "Interview",
      width: 320,
      height: 240,
      duration: 2,
    });
    const path = join(project.path, "take.wav");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=sin(400*t*t)|cos(950*t):d=4:s=48000",
      path,
    ]);
    const source = await readFile(path);
    const offset = source.indexOf("data") + 8;
    const html = `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-duration="2">
      <audio id="left" data-track-index="6" data-start="0" data-duration="1" data-media-start="0.25" data-fade-in="0.2" src="take.wav"></audio>
      <audio id="right" data-track-index="6" data-start="1" data-duration="1" data-media-start="2" src="take.wav"></audio>
    </main></body></html>`;
    const entry = join(project.path, "index.html");
    await writeFile(entry, html);
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=take`,
    );
    const page = redirect.headers.get("location")!;
    const navigation = await app.request(page, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(navigation.status).toBe(200);
    const asset = page.split("?")[0] + "/take.wav?document=take";
    const offer = async () => {
      const response = await app.request(`${page}&cutroom-timing=1`);
      const { timing } = z
        .object({ timing: PreviewTimingSchema })
        .parse(await response.json());
      return app.request(`${asset}&cutroom-pcm-plan=${timing.revision}`);
    };
    const { key } = z
      .object({ key: z.string() })
      .parse(await (await offer()).json());
    const url = `${asset}&cutroom-pcm=${key}`;
    const boundary = offset + 48000 * 4;
    const read = () =>
      app.request(url, {
        headers: { range: `bytes=${boundary - 13}-${boundary + 22}` },
      });
    const expected = Buffer.concat([
      source.subarray(offset + 240000 - 13, offset + 240000),
      source.subarray(offset + 384000, offset + 384000 + 23),
    ]);
    const slice = await read();
    expect(slice.status).toBe(206);
    expect(slice.headers.get("content-range")).toBe(
      `bytes ${boundary - 13}-${boundary + 22}/${offset + 384000}`,
    );
    expect(Buffer.from(await slice.arrayBuffer())).toEqual(expected);

    await writeFile(
      entry,
      html.replace('id="right"', 'id="right" data-volume="0.4"'),
    );
    expect((await offer()).status).toBe(204);
    expect(Buffer.from(await (await read()).arrayBuffer())).toEqual(expected);

    await writeFile(
      entry,
      html.replace('data-media-start="2"', 'data-media-start="2.25"'),
    );
    const changed = z
      .object({ key: z.string() })
      .parse(await (await offer()).json());
    expect(changed.key).not.toBe(key);
    expect((await read()).status).toBe(404);
    await writeFile(path, source);
    expect(
      (
        await app.request(`${asset}&cutroom-pcm=${changed.key}`, {
          headers: { range: "bytes=0-99" },
        })
      ).status,
    ).toBe(409);
  } finally {
    await editor.dispose();
    await fixture.close();
  }
});

test("a WAV track whose routing Cutroom saved joins on the first open", async () => {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  const media = createMediaService({});
  const editor = createHyperframesApi(store, review, media);
  app.route("/api/cutroom", createTimelineRoutes(store, review));
  app.route("/api", editor);
  try {
    const project = await store.create({
      name: "Interview",
      width: 320,
      height: 240,
      duration: 2,
    });
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=d=3:r=48000",
      "-ac",
      "2",
      join(project.path, "take.wav"),
    ]);
    const timeline = `/projects/${project.id}`;
    const edit = async (commands: CommandInput[]) => {
      const { revision } = TimelineViewSchema.parse(
        await (await request(`${timeline}/timeline`)).json(),
      );
      const result = await request(`${timeline}/commands`, "POST", {
        expectedRevision: revision,
        commands,
      });
      expect(result.status).toBe(200);
    };
    await edit([
      {
        type: "insert",
        track: 0,
        at: 0,
        clip: { id: "voice", kind: "audio", src: "take.wav", duration: 60 },
      },
    ]);
    await edit([{ type: "split", at: 30, clipIds: ["voice"] }]);
    // Setting a fader saves the track's routing; returning it to 1 leaves that routing in place.
    await edit([{ type: "setTrack", index: 0, volume: 0.5 }]);
    await edit([{ type: "setTrack", index: 0, volume: 1 }]);
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=open`,
    );
    const page = redirect.headers.get("location")!;
    const navigation = await app.request(page, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    const revision = /"revision":"([0-9a-f]{64})"/.exec(
      await navigation.text(),
    )?.[1];
    const plan = await app.request(
      `${page.split("?")[0]}/take.wav?document=open&cutroom-pcm-plan=${revision}`,
    );
    expect(plan.status).toBe(200);
    expect(
      z
        .object({ pieces: z.array(z.object({ id: z.string() })) })
        .parse(await plan.json())
        .pieces.at(0)?.id,
    ).toBe("voice");
  } finally {
    await editor.dispose();
    await media.dispose();
    await fixture.close();
  }
});
