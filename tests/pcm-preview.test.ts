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
    const name = "Café mic 01.take.wav";
    const path = join(project.path, name);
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
      <audio id="left" data-track-index="6" data-start="0" data-duration="1" data-media-start="0.25" src="${name}"></audio>
      <audio id="right" class="clip" data-track-index="6" data-start="1" data-duration="1" data-media-start="2" src="${name}"></audio>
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
    const asset = `${page.split("?")[0]}/${encodeURIComponent(name)}?document=take`;
    const offer = async () => {
      const response = await app.request(`${page}&cutroom-timing=1`);
      const { timing } = z
        .object({ timing: PreviewTimingSchema })
        .parse(await response.json());
      return app.request(`${asset}&cutroom-pcm-plan=${timing.revision}`);
    };
    const plan = await offer();
    expect(plan.status).toBe(200);
    const { key } = z.object({ key: z.string() }).parse(await plan.json());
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
      html.replace('id="left"', 'id="left" data-playback-rate="0.75"'),
    );
    expect((await offer()).status).toBe(204);
    expect(Buffer.from(await (await read()).arrayBuffer())).toEqual(expected);

    await writeFile(
      entry,
      html
        .replaceAll(name, encodeURIComponent(name))
        .replace('id="left"', 'id="left" data-fade-in="1" data-fade-out="1"')
        .replace('data-media-start="2"', 'data-media-start="2.25"'),
    );
    const changed = z
      .object({ key: z.string() })
      .parse(await (await offer()).json());
    expect(changed.key).not.toBe(key);
    expect((await read()).status).toBe(404);
    // Two one-second fades on a one-second clip meet at its midpoint.
    const quarter = offset + 12000 * 8;
    const ramp = await app.request(`${asset}&cutroom-pcm=${changed.key}`, {
      headers: { range: `bytes=${quarter}-${quarter + 3}` },
    });
    expect(Buffer.from(await ramp.arrayBuffer()).readFloatLE()).toBe(
      source.readInt16LE(offset + 24000 * 4) / 65536,
    );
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

test("the preview joins cuts at whole-sample frame times and leaves partial samples to clip playback", async () => {
  const fixture = await projectFixture();
  const { store, review, app } = fixture;
  const editor = createHyperframesApi(store, review);
  app.route("/api", editor);
  try {
    const project = await store.create({
      name: "Frames",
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
      "aevalsrc=sin(400*t*t):d=4:s=48000",
      path,
    ]);
    const source = await readFile(path);
    const offset = source.indexOf("data") + 8;
    const html = (fps: string, start: string, end: string, from: string) =>
      `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-duration="2" data-fps="${fps}">
      <audio id="left" data-track-index="2" data-start="0" data-duration="${start}" data-media-start="0.5" src="take.wav"></audio>
      <audio id="right" data-track-index="2" data-start="${start}" data-duration="${end}" data-media-start="${from}" src="take.wav"></audio>
    </main></body></html>`;
    const entry = join(project.path, "index.html");
    // Frames 31 and 29 at 30 fps as the editor saves them, the second from source frame 70.
    await writeFile(entry, html("30", "1.033333", "0.966667", "2.333333"));
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=frames`,
    );
    const page = redirect.headers.get("location")!;
    await app.request(page, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    const asset = page.split("?")[0] + "/take.wav?document=frames";
    const offer = async () => {
      const response = await app.request(`${page}&cutroom-timing=1`);
      const { timing } = z
        .object({ timing: PreviewTimingSchema })
        .parse(await response.json());
      return app.request(`${asset}&cutroom-pcm-plan=${timing.revision}`);
    };
    const plan = z
      .object({
        key: z.string(),
        pieces: z.array(
          z.object({ start: z.number(), end: z.number(), from: z.number() }),
        ),
      })
      .parse(await (await offer()).json());
    expect(plan.pieces).toEqual([
      expect.objectContaining({ start: 0, end: 49600, from: 24000 }),
      expect.objectContaining({ start: 49600, end: 96000, from: 112000 }),
    ]);
    const boundary = offset + 49600 * 2;
    const slice = await app.request(`${asset}&cutroom-pcm=${plan.key}`, {
      headers: { range: `bytes=${boundary - 6}-${boundary + 5}` },
    });
    expect(Buffer.from(await slice.arrayBuffer())).toEqual(
      Buffer.concat([
        source.subarray(offset + 73600 * 2 - 6, offset + 73600 * 2),
        source.subarray(offset + 112000 * 2, offset + 112000 * 2 + 6),
      ]),
    );

    // Frame 31 at 29.97 fps is 49649.6 samples.
    await writeFile(
      entry,
      html("30000/1001", "1.034367", "0.965633", "2.333333"),
    );
    expect((await offer()).status).toBe(204);
    // A source time one microsecond from a whole sample is a partial sample too.
    await writeFile(entry, html("30", "1.033333", "0.966667", "2.333334"));
    expect((await offer()).status).toBe(204);
  } finally {
    await editor.dispose();
    await fixture.close();
  }
});

test("a hard cut in a camera recording plays the kept samples of its prepared WAV", async () => {
  const fixture = await projectFixture();
  const { store, review, app } = fixture;
  const media = createMediaService({});
  const editor = createHyperframesApi(store, review, media);
  app.route("/api", editor);
  try {
    const project = await store.create({
      name: "Interview",
      width: 320,
      height: 240,
      duration: 2,
    });
    const name = "Test camera.mkv";
    const path = join(project.path, name);
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=s=160x90:r=60:d=3",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=sin(400*t*t)|cos(950*t):d=3:s=48000",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "pcm_s24le",
      path,
    ]);
    const src = encodeURIComponent(name);
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-fps="60" data-duration="2">
        <audio id="left" data-track-index="1" data-start="0" data-duration="1" src="${src}"></audio>
        <audio id="right" data-track-index="1" data-start="1" data-duration="1" data-media-start="2" src="${src}"></audio>
      </main></body></html>`,
    );
    const deadline = performance.now() + 5000;
    let copy = await media.sound(project, name);
    while (!copy?.artifact && performance.now() < deadline) {
      await Bun.sleep(10);
      copy = await media.sound(project, name);
    }
    if (!copy?.artifact) throw new Error("The camera WAV was not prepared.");
    const wav = await readFile(copy.artifact);
    const start = wav.indexOf("data") + 8;
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=camera`,
    );
    const page = redirect.headers.get("location")!;
    const navigation = await app.request(page, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    const html = await navigation.text();
    expect(html).toContain(`src="${src}?cutroom-sound=1"`);
    const revision = /"revision":"([0-9a-f]{64})"/.exec(html)?.[1];
    const asset = `${page.split("?")[0]}/${src}?cutroom-sound=1&document=camera`;
    const plan = await app.request(`${asset}&cutroom-pcm-plan=${revision}`);
    expect(plan.status).toBe(200);
    const { key } = z.object({ key: z.string() }).parse(await plan.json());
    const at = start + 48000 * 6;
    const read = () =>
      app.request(`${asset}&cutroom-pcm=${key}`, {
        headers: { range: `bytes=${at - 24}-${at + 23}` },
      });
    const slice = await read();
    expect(slice.status).toBe(206);
    expect(Buffer.from(await slice.arrayBuffer())).toEqual(
      Buffer.concat([
        wav.subarray(at - 24, at),
        wav.subarray(start + 96000 * 6, start + 96000 * 6 + 24),
      ]),
    );
    await writeFile(path, "replacement");
    expect((await read()).status).toBe(409);
  } finally {
    await editor.dispose();
    await media.dispose();
    await fixture.close();
  }
}, 10000);

test("a 24-bit WAV preserves the split and applies clip fades and gain without clipping", async () => {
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
      "aevalsrc=0.75*cos(2*PI*400*t)|-0.625*cos(2*PI*400*t):d=3:s=48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s24le",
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
    const asset = `${page.split("?")[0]}/take.wav?document=open`;
    const plan = await app.request(`${asset}&cutroom-pcm-plan=${revision}`);
    expect(plan.status).toBe(200);
    const { key, pieces } = z
      .object({
        key: z.string(),
        pieces: z.array(z.object({ id: z.string() })),
      })
      .parse(await plan.json());
    expect(pieces.at(0)?.id).toBe("voice");
    const source = await readFile(join(project.path, "take.wav"));
    const split = source.indexOf("data") + 8 + 48000 * 6;
    const audio = await app.request(`${asset}&cutroom-pcm=${key}`, {
      headers: { range: `bytes=${split - 13}-${split + 22}` },
    });
    expect(audio.status).toBe(206);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(
      source.subarray(split - 13, split + 23),
    );
    await edit([
      { type: "setClip", clipId: "voice", volume: 0.5, fadeOut: 3 },
      { type: "setClip", clipId: pieces[1]!.id, fadeIn: 3, volume: 2 },
    ]);
    const { timing } = z
      .object({ timing: PreviewTimingSchema })
      .parse(await (await app.request(`${page}&cutroom-timing=1`)).json());
    const changed = await app.request(
      `${asset}&cutroom-pcm-plan=${timing.revision}`,
    );
    expect(changed.status).toBe(200);
    const faded = z.object({ key: z.string() }).parse(await changed.json());
    expect(faded.key).not.toBe(key);
    // Three frames at 30 fps span 4,800 samples. Seek inside the first channel
    // and stop partway through the last one, as a browser's byte range can.
    const joinAt = source.indexOf("data") + 8 + 48000 * 8;
    const first = joinAt - 4800 * 8 - 1;
    const last = joinAt + 4800 * 8 + 8;
    const part = await app.request(`${asset}&cutroom-pcm=${faded.key}`, {
      headers: { range: `bytes=${first}-${last}` },
    });
    expect(part.status).toBe(206);
    const bytes = Buffer.from(await part.arrayBuffer());
    expect(bytes.length).toBe(last - first + 1);
    // All five points land on the 400 Hz tone's positive peak. The right
    // channel has opposite polarity. The two clips play at half and double gain.
    for (const [frame, left, right] of [
      [-4800, 0.375, -0.3125],
      [-2400, 0.1875, -0.15625],
      [0, 0, 0],
      [1200, 0.375, -0.3125],
      [4800, 1.5, -1.25],
    ] as const) {
      const position = joinAt + frame * 8 - first;
      expect(bytes.readFloatLE(position)).toBeCloseTo(left, 6);
      expect(bytes.readFloatLE(position + 4)).toBeCloseTo(right, 6);
    }
  } finally {
    await editor.dispose();
    await media.dispose();
    await fixture.close();
  }
});
