import { afterEach, beforeEach, expect, test } from "bun:test";
import { link, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseBeats } from "@hyperframes/core/beats";
import { z } from "zod";
import { beginDrag, dragPreview, snap } from "../src/client/timeline/gesture";
import { createBeatRoutes } from "../src/server/beats/routes";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import {
  BeatFilesSchema,
  ClipBeatsSchema,
  beatsIn,
} from "../src/shared/timeline/beats";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { ProjectSchema } from "../src/shared/project";
import { projectFixture } from "./project-fixture";

let fixture: Awaited<ReturnType<typeof projectFixture>>;
let project: z.infer<typeof ProjectSchema>;
const BEATS = "beats/assets/my song.wav.json";
const at = (path: string) => join(project.path, path);
const read = async <T>(
  schema: z.ZodType<T>,
  response: Response | Promise<Response>,
) => {
  const answer = await response;
  const body: unknown = await answer.json();
  expect(answer.ok, JSON.stringify(body)).toBe(true);
  return schema.parse(body);
};
const edit = (body: object) =>
  fixture.request(`/projects/${project.id}/beats`, "POST", {
    clipId: "music",
    edit: body,
  });
const labels = async () =>
  (
    await read(
      z.object({
        entries: z.array(z.object({ label: z.string(), undone: z.boolean() })),
      }),
      fixture.request(`/projects/${project.id}/history`),
    )
  ).entries.map(({ label }) => label);
const undo = () =>
  fixture.request(`/projects/${project.id}/history/undo`, "POST");
/** History adopts what is on disk before the first edit, as it does for an open project. */
const adopt = async () => (await fixture.store.history(project)).checkpoint();
const saveBeats = async (times: number[]) => {
  await mkdir(dirname(at(BEATS)), { recursive: true });
  await writeFile(
    at(BEATS),
    JSON.stringify({
      version: 1,
      audio: "assets/my song.wav",
      beats: times.map((time) => ({ time, strength: 0.5 })),
    }),
  );
  await adopt();
};

/** Music from 2 s to 8 s that starts one second into its file, over a picture. */
beforeEach(async () => {
  fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app.route("/api/cutroom", timeline);
  fixture.app.route(
    "/api/cutroom",
    createBeatRoutes(fixture.store, fixture.review, timeline.timelineSnapshot),
  );
  project = await fixture.store.create({ name: "Beats" });
  await writeFile(
    at("index.html"),
    `<main data-composition-id="main" data-width="1920" data-height="1080" data-duration="20" data-fps="30">
<video src="assets/take.mp4" muted id="picture" class="clip" data-start="10" data-duration="4" data-track-index="0"></video>
<audio src="assets/my%20song.wav" id="music" class="clip" data-start="2" data-duration="6" data-media-start="1" data-track-index="1"></audio>
</main>`,
  );
  await writeFile(at("assets/my song.wav"), "");
  await adopt();
});
afterEach(() => fixture.close());

test.skipIf(!Bun.which("ffmpeg"))(
  "Find beats saves the song's beats in the file HyperFrames reads, as one undo step",
  async () => {
    // A thump every half second, the first at 0 s.
    await Bun.$`ffmpeg -v error -y -f lavfi -i ${"aevalsrc=0.8*sin(2*PI*60*t)*exp(-18*mod(t\\,0.5)):d=20:s=44100"} ${at("assets/my song.wav")}`;
    await adopt();
    const found = await read(ClipBeatsSchema, edit({ action: "find" }));
    expect(found).toMatchObject({
      path: "assets/my song.wav",
      steady: true,
      bpm: expect.closeTo(120, 0),
    });
    // The clip plays its file from 1 s at frame 60, so a beat falls every 15 frames.
    expect(found.frames).toHaveLength(12);
    for (const [index, frame] of found.frames.entries())
      expect(Math.abs(frame - (60 + index * 15))).toBeLessThanOrEqual(1);
    const saved = parseBeats(await readFile(at(BEATS), "utf8"));
    expect(saved?.times).toHaveLength(found.count);
    expect((await labels()).at(-1)).toBe("Find beats in my song.wav");

    expect((await undo()).ok).toBe(true);
    expect(await stat(at(BEATS)).catch(() => null)).toBeNull();
  },
  20_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "sound without a steady beat is refused and saves nothing",
  async () => {
    await Bun.$`ffmpeg -v error -y -f lavfi -i anoisesrc=d=10:a=0.3 ${at("assets/my song.wav")}`;
    await adopt();
    const refused = await edit({ action: "find" });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      error: "No steady beat was found in my song.wav.",
    });
    expect(await labels()).not.toContain("Find beats in my song.wav");
  },
  20_000,
);

test("a beat added or removed at a frame is stored where the clip plays it in the song", async () => {
  // Without any beats yet, the first one can be placed by hand. Frame 75 plays 1.5 s.
  expect(
    await read(ClipBeatsSchema, edit({ action: "add", frames: [75, 90] })),
  ).toMatchObject({ frames: [75, 90], count: 2 });
  expect(parseBeats(await readFile(at(BEATS), "utf8"))?.times).toEqual([
    1.5, 2,
  ]);
  expect((await edit({ action: "add", frames: [90] })).status).toBe(422);
  expect((await edit({ action: "add", frames: [300] })).status).toBe(422);
  expect(
    await read(ClipBeatsSchema, edit({ action: "remove", frames: [75] })),
  ).toMatchObject({ frames: [90], count: 1 });
  expect((await edit({ action: "remove", frames: [75] })).status).toBe(422);
  expect((await undo()).ok).toBe(true);
  expect(
    await read(
      ClipBeatsSchema,
      fixture.request(`/projects/${project.id}/beats/music`),
    ),
  ).toMatchObject({ frames: [75, 90] });
  await read(ClipBeatsSchema, edit({ action: "clear" }));
  expect(
    await read(
      BeatFilesSchema,
      fixture.request(`/projects/${project.id}/beats`),
    ),
  ).toEqual({ files: [] });
});

test("renaming the song in Media keeps its beats, and Undo puts both back", async () => {
  await saveBeats([1.5, 2]);
  const renamed = await fixture.request(
    `/projects/${project.id}/media/rename`,
    "POST",
    { path: "assets/my song.wav", name: "theme.wav" },
  );
  expect(renamed.ok, await renamed.text()).toBe(true);
  const { files } = await read(
    BeatFilesSchema,
    fixture.request(`/projects/${project.id}/beats`),
  );
  expect(files.map(({ path }) => path)).toEqual(["assets/theme.wav"]);
  expect(
    JSON.parse(await readFile(at("beats/assets/theme.wav.json"), "utf8")),
  ).toMatchObject({ audio: "assets/theme.wav" });
  expect((await undo()).ok).toBe(true);
  expect(parseBeats(await readFile(at(BEATS), "utf8"))?.times).toEqual([
    1.5, 2,
  ]);
});

test("Rename cannot give a song the beats of an earlier recording", async () => {
  const destination = "beats/assets/theme.wav.json";
  await mkdir(dirname(at(destination)), { recursive: true });
  const other = JSON.stringify({
    version: 1,
    audio: "assets/theme.wav",
    beats: [{ time: 4, strength: 1 }],
  });
  await writeFile(at(destination), other);
  await adopt();
  const rename = () =>
    fixture.request(`/projects/${project.id}/media/rename`, "POST", {
      path: "assets/my song.wav",
      name: "theme.wav",
    });
  expect((await rename()).status).toBe(409);
  await saveBeats([1.5, 2]);
  const before = await readFile(at(BEATS), "utf8");
  const conflict = await rename();
  expect(conflict.status).toBe(409);
  expect(await conflict.text()).toContain("Beats");
  expect(await readFile(at(destination), "utf8")).toBe(other);
  expect(await readFile(at(BEATS), "utf8")).toBe(before);
  expect(await readFile(at("index.html"), "utf8")).toContain(
    "assets/my%20song.wav",
  );
  expect(await labels()).not.toContain("Rename my song.wav to theme.wav");
});

test("recordings can have full-length names until a beat file needs room for .json", async () => {
  await mkdir(dirname(at(BEATS)), { recursive: true });
  const rename = (from: string, name: string) =>
    fixture.request(`/projects/${project.id}/media/rename`, "POST", {
      path: `assets/${from}`,
      name,
    });
  const name = `${"カ".repeat(83)}ab.wav`;
  expect((await rename("my song.wav", name)).ok).toBe(true);
  const current = () =>
    read(
      ClipBeatsSchema,
      fixture.request(`/projects/${project.id}/beats/music`),
    );
  expect((await current()).frames).toEqual([]);
  const add = () => edit({ action: "add", frames: [75] });
  const refused = await add();
  expect(refused.status).toBe(422);
  expect(await refused.text()).toContain("250 bytes");
  expect((await rename(name, "short.wav")).ok).toBe(true);
  expect((await read(ClipBeatsSchema, add())).frames).toEqual([75]);
  const tooLong = await rename("short.wav", name);
  expect(tooLong.status).toBe(400);
  expect(await tooLong.text()).toContain("250 bytes");
  expect((await current()).frames).toEqual([75]);
  expect(await readFile(at("assets/short.wav"), "utf8")).toBe("");
});

test("a rename that changes only letter case takes the beats along on a disk that ignores it", async () => {
  await saveBeats([1.5, 2]);
  // Two links are two files to rewrite, so this one doesn't name its song.
  await writeFile(
    at(BEATS),
    JSON.stringify({ version: 1, beats: [{ time: 1.5, strength: 0.5 }] }),
  );
  await writeFile(
    at("beats.html"),
    '<a href="beats/assets/my%20song.wav.json">Beats</a>',
  );
  await adopt();
  // Such a disk answers for the new names with the files themselves, as second links do here.
  for (const [path, recased] of [
    ["assets/my song.wav", "assets/My Song.wav"],
    [BEATS, "beats/assets/My Song.wav.json"],
  ] as const)
    await link(at(path), at(recased)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  const renamed = await fixture.request(
    `/projects/${project.id}/media/rename`,
    "POST",
    { path: "assets/my song.wav", name: "My Song.wav" },
  );
  expect(renamed.ok, await renamed.text()).toBe(true);
  expect(await readFile(at("beats.html"), "utf8")).toContain(
    "beats/assets/My%20Song.wav.json",
  );
});

test("a dragged clip snaps to a beat, and a cut in reach wins over a nearer beat", async () => {
  await saveBeats([1.5, 2, 6.9, 9]);
  const [{ timeline }, { files }] = await Promise.all([
    read(
      TimelineViewSchema,
      fixture.request(`/projects/${project.id}/timeline`),
    ),
    read(BeatFilesSchema, fixture.request(`/projects/${project.id}/beats`)),
  ]);
  const beats = beatsIn(
    new Map(files.map(({ path, beats }) => [path, beats])),
    "index.html",
    timeline.fps,
  )!;
  const music = timeline.clips.find(({ id }) => id === "music")!;
  // The beat at 9 s is past the clip's end.
  expect(beats(music).map(({ frame }) => frame)).toEqual([75, 90, 237]);
  // Twice as fast, the clip plays twice as much of the song.
  expect(
    beats({ ...music, playbackRate: 2 }).map(({ frame }) => frame),
  ).toEqual([68, 75, 149, 180]);

  const drag = beginDrag(
    timeline,
    { kind: "move", clipId: "picture", alone: false },
    new Set(["picture"]),
    300,
    0,
    beats,
  );
  const moved = (frame: number) =>
    dragPreview(drag, { frame, track: 0, reach: 8 }).snap;
  expect(moved(94)).toEqual({ frame: 90, name: "Beat", beat: true });
  // The music ends at 240, 4 frames away; its last beat at 237 is 1 away.
  expect(moved(236)).toEqual({ frame: 240, name: "Cut" });
  // Its own beats move with the music, so it never snaps to them.
  expect(
    beginDrag(
      timeline,
      { kind: "move", clipId: "music", alone: false },
      new Set(["music"]),
      60,
      0,
      beats,
    ).targets.some(({ beat }) => beat),
  ).toBe(false);
  // Held on a beat, the edge stays there past a nearer beat until it pulls clear.
  const pulse = [90, 96].map((frame) => ({
    frame,
    name: "Beat",
    beat: true as const,
  }));
  expect(snap([94], pulse, 8, 90)?.at.frame).toBe(90);
  expect(snap([94], pulse, 8)?.at.frame).toBe(96);
});
