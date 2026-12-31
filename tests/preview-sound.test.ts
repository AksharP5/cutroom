import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parseHTML } from "linkedom";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { soundResponse } from "../src/server/hyperframes/soundPreview";
import { createProjectStore } from "../src/server/projects/store";
import { createReviewService } from "../src/server/projects/review";
import { readTrackMix } from "../src/server/timeline/mix";
import { PreviewSoundsSchema } from "../src/shared/preview";
import { PROJECT_DOCUMENT_PATH } from "../src/shared/project";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";

let root: string;
let store: Awaited<ReturnType<typeof createProjectStore>>;
let editor: ReturnType<typeof createHyperframesApi>;
let app: Hono;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cutroom-preview-sound-"));
  store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  editor = createHyperframesApi(store, createReviewService(store));
  app = new Hono().route("/api", editor);
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=black:size=16x16:rate=30"],
    ...["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000"],
    ...["-t", "20", "-c:v", "libx264", "-c:a", "aac", join(root, "media.mp4")],
  ]);
});
afterAll(async () => {
  await editor.dispose();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

test("Source and timeline playback select the exported sound even across range requests", async () => {
  const project = await store.create({ name: "Two microphones" });
  const file = join(project.path, "two.mp4");
  execFileSync("ffmpeg", [
    ...["-v", "error", "-i", join(root, "media.mp4")],
    ...["-f", "lavfi", "-i", "sine=frequency=870:duration=2"],
    ...["-map", "0:v", "-map", "0:a", "-map", "1:a", "-t", "2"],
    ...["-c:v", "copy", "-c:a", "aac", "-disposition:a:0", "0"],
    ...["-disposition:a:1", "default", file],
  ]);
  const original = await readFile(file);
  const url = `/api/projects/${project.id}/preview/two.mp4`;
  const tracks = (input: Buffer) =>
    execFileSync(
      "ffprobe",
      [
        ...["-v", "error", "-select_streams", "a"],
        ...[
          "-show_entries",
          "stream_disposition=default",
          "-of",
          "csv=p=0",
          "-",
        ],
      ],
      { input, encoding: "utf8" },
    ).trim();
  expect(tracks(original)).toBe("0\n1");
  const first = Math.floor(original.length / 2);
  const range = async (destination: string, bytes: string) => {
    const response = await app.request(url, {
      headers: { "Sec-Fetch-Dest": destination, Range: `bytes=${bytes}` },
    });
    expect(response.status).toBe(206);
    return Buffer.from(await response.arrayBuffer());
  };
  for (const destination of ["audio", "video"]) {
    const start = await range(destination, `0-${first - 1}`);
    const end = await range(destination, `${first}-`);
    expect(tracks(Buffer.concat([start, end]))).toBe("1\n0");
  }
  expect(await range("empty", "0-")).toEqual(original);
  expect(await readFile(file)).toEqual(original);
});

type Clip = Record<string, string | number | null>;
const sound = (id: string, start: number, duration: number, more: Clip = {}) =>
  element("audio", { id, start, duration, "media-start": start, ...more });
const element = (tag: string, { id, ...data }: Clip) =>
  `<${tag} id="${id}"${tag === "div" ? "" : ' src="media.mp4"'}${tag === "video" && !data["cutroom-versions"] ? " muted" : ""} ${Object.entries(
    { "track-index": 1, ...data },
  )
    .flatMap(([name, value]) =>
      value === null ? [] : [`data-${name}='${value}'`],
    )
    .join(" ")}></${tag}>`;
const page = (clips: string[], { fps = "30", duration = 12, head = "" } = {}) =>
  `<!doctype html><html><head>${head}</head><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="${fps}" data-duration="${duration}">
${clips.join("\n")}
</main></body></html>`;

/** Loads `before`, saves `after`, then reads its sounds quickly and as a fresh document has them. */
const readings = async (
  before: string,
  after: string,
  files: Record<string, string> = {},
  saved: Record<string, string> = {},
) => {
  const project = await store.create({
    name: "Sounds",
    width: 320,
    height: 240,
    duration: 12,
  });
  execFileSync("cp", [
    join(root, "media.mp4"),
    join(project.path, "media.mp4"),
  ]);
  const write = async (all: Record<string, string>) => {
    for (const [name, text] of Object.entries(all)) {
      const path = join(project.path, name);
      const content =
        name === PROJECT_DOCUMENT_PATH
          ? JSON.stringify({
              ...JSON.parse(await readFile(path, "utf8")),
              timelines: { "index.html": JSON.parse(text) },
            })
          : text;
      await writeFile(path, content);
    }
  };
  await write({ ...files, "index.html": before });
  const load = async (document: string) => {
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=${project.id}-${document}`,
    );
    const url = redirect.headers.get("location")!;
    const response = await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(response.status).toBe(200);
    const page = parseHTML(await response.text()).document;
    return {
      url,
      signature: page
        .querySelector('meta[name="cutroom-mix-signature"]')!
        .getAttribute("content")!,
      sounds: [...page.querySelectorAll("#main > audio")].map(heard),
    };
  };
  const loaded = await load("loaded");
  const read = (shown = loaded.signature) =>
    app.request(
      `${loaded.url.replace("document=", "cutroom-layout=")}&cutroom-sound-timing=${encodeURIComponent(shown)}`,
    );
  await write({ ...saved, "index.html": after });
  const response = await read();
  return { project, loaded, load, read, write, response };
};
/** Everything a page plays a sound by. HyperFrames makes `data-hf-id` from the clip's own markup. */
const heard = (audio: Element) =>
  Object.fromEntries(
    [...audio.attributes]
      .filter(({ name }) => name !== "data-hf-id")
      .map(({ name, value }) => [name, value])
      .sort(),
  );
const played = async (response: Response) => {
  expect(response.status).toBe(200);
  const { sounds } = PreviewSoundsSchema.parse(await response.json());
  return sounds.map(({ html, values }) => {
    const audio = parseHTML(`<body>${html}</body>`).document.querySelector(
      "audio",
    )!;
    for (const [name, value] of Object.entries(values))
      if (value !== null) audio.setAttribute(name, value);
    return heard(audio);
  });
};

const lane = (...points: [number, number][]) =>
  JSON.stringify({
    version: 1,
    lanes: [{ target: "volume", points: points.map(([t, v]) => ({ t, v })) }],
  });
const settings = (muted: boolean) => ({
  ...emptyTimelineSettings(),
  tracks: [
    {
      index: 1,
      name: "Voice",
      kind: "audio" as const,
      muted,
      locked: false,
      autoSelect: true,
      syncLock: true,
      volume: 0.5,
    },
  ],
});
const scene = (body: string) =>
  `<template><div data-composition-id="scene" data-width="320" data-height="240" data-duration="4">${body}</div></template>`;
const host = (start: number, { id = "scene", duration = 4, more = "" } = {}) =>
  `<div id="${id}" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="${start}" data-duration="${duration}" data-track-index="6"${more}></div>`;

test("an invalid draft leaves the selected timeline and its scenes mixed in preview and export", async () => {
  const project = await store.create({ name: "Interview" });
  const inner = settings(false);
  inner.tracks[0]!.volume = 0.25;
  const document = await store.document(project);
  await Promise.all([
    copyFile(join(root, "media.mp4"), join(project.path, "media.mp4")),
    writeFile(
      join(project.path, "index.html"),
      page([sound("voice", 0, 4), host(0)]),
    ),
    writeFile(join(project.path, "scene.html"), scene(sound("inner", 0, 3))),
    writeFile(join(project.path, "draft.html"), page([], { fps: "29.97" })),
    writeFile(
      join(project.path, PROJECT_DOCUMENT_PATH),
      JSON.stringify({
        ...document,
        timelines: {
          "index.html": settings(false),
          "scene.html": inner,
          "draft.html": settings(true),
        },
      }),
    ),
  ]);
  const preview = await app.request(`/api/projects/${project.id}/preview`);
  const { document: view } = parseHTML(await preview.text());
  const gains = [
    ...view.querySelectorAll('hf-audio-group[data-cutroom-track="1"]'),
  ]
    .map((group) => group.getAttribute("data-volume"))
    .sort();
  expect(gains).toEqual(["0.25", "0.5"]);
  const output = await readTrackMix(store, project, "index.html");
  expect(output.map(({ composition }) => composition).sort()).toEqual([
    "index.html",
    "scene.html",
  ]);
});

/** Three clips that follow each other, and the same after the second is ripple deleted. */
const ripple = (more: Clip = {}) =>
  [
    [
      sound("a", 0, 4, more),
      sound("b", 4, 2, more),
      sound("c", 6, 4, more),
      sound("music", 0, 12, { "track-index": 2, ...more }),
    ],
    [
      sound("a", 0, 4, more),
      sound("c", 4, 4, { "media-start": 6, ...more }),
      sound("music", 0, 4, { "track-index": 2, ...more }),
      sound("music-2", 4, 6, {
        "track-index": 2,
        "media-start": 6,
        ...more,
      }),
    ],
  ] as const;
const linked = (rippled: boolean) =>
  ripple({})[rippled ? 1 : 0].flatMap((audio) => {
    const id = /id="([abc])"/.exec(audio)?.[1];
    if (!id) return [audio];
    return [
      audio.replace("<audio ", `<audio data-link="link-${id}" `),
      audio
        .replaceAll("audio", "video")
        .replace(
          `id="${id}"`,
          `id="${id}-picture" muted data-link="link-${id}"`,
        )
        .replace("data-track-index='1'", "data-track-index='0'"),
    ];
  });
const fades = { "fade-in": 0.4, "fade-out": 0.6 };
const takes = JSON.stringify([
  { name: "One", src: "media.mp4" },
  { name: "Two", src: "media.mp4" },
]);

test.each<
  [
    name: string,
    before: string,
    after: string,
    files?: Record<string, string>,
    saved?: Record<string, string>,
  ]
>([
  ["a ripple delete", page([...ripple()[0]]), page([...ripple()[1]])],
  ["linked clips", page(linked(false)), page(linked(true))],
  [
    "crossfades and volume keyframes",
    page([
      sound("a", 0, 4, fades),
      sound("b", 3.4, 4, { ...fades, automation: lane([0, 1], [2, 0.3]) }),
    ]),
    page([
      sound("a", 0, 3, { ...fades, "fade-out": 0.2 }),
      sound("b", 2.8, 4, { ...fades, automation: lane([0, 0.5], [1, 0.3]) }),
    ]),
  ],
  [
    "a cut through a clip with transitions",
    page([
      sound("a", 0, 6, {
        "transition-in": "dissolve",
        "transition-in-duration": 0.5,
        "transition-out": "dissolve",
        "transition-out-duration": 0.5,
        automation: lane([0, 0], [0.5, 1], [5.5, 1], [6, 0]),
      }),
    ]),
    page([
      sound("a", 0, 3, {
        "transition-in": "dissolve",
        "transition-in-duration": 0.5,
        automation: lane([0, 0], [0.5, 1]),
      }),
      sound("a-2", 3, 3, {
        "transition-out": "dissolve",
        "transition-out-duration": 0.5,
        automation: lane([2.5, 1], [3, 0]),
      }),
    ]),
  ],
  [
    "clips at another speed",
    page([...ripple({ "playback-rate": 1.5 })[0]]),
    page([...ripple({ "playback-rate": 1.5 })[1]]),
  ],
  [
    "clips turned off",
    page([...ripple({ hidden: "" })[0]]),
    page([...ripple({ hidden: "" })[1]]),
  ],
  [
    "a muted track",
    page([...ripple()[0]]),
    page([...ripple()[1]]),
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(true)) },
  ],
  [
    "a track with its own level",
    page([...ripple()[0]]),
    page([...ripple()[1]]),
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(false)) },
  ],
  [
    "a clip's new level",
    page([...ripple()[0]]),
    page([...ripple()[0]]).replace(
      'id="music"',
      'id="music" data-volume="0.5"',
    ),
  ],
  [
    "a track muted with a cut",
    page([...ripple()[0]]),
    page([...ripple()[1]]),
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(false)) },
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(true)) },
  ],
  [
    "a track unmuted",
    page([...ripple()[0]]),
    page([...ripple()[0]]),
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(true)) },
    { [PROJECT_DOCUMENT_PATH]: JSON.stringify(settings(false)) },
  ],
  [
    "an authored bus",
    page([
      '<hf-audio-group id="bus" data-volume="0.4"></hf-audio-group>',
      ...ripple({ "audio-group": "bus" })[0],
    ]),
    page([
      '<hf-audio-group id="bus" data-volume="0.4"></hf-audio-group>',
      ...ripple({ "audio-group": "bus" })[1],
    ]),
  ],
  [
    "a silent scene that moves",
    page([...ripple()[0], host(8)]),
    page([...ripple()[1], host(6)]),
    { "scene.html": scene("<p>Words</p>") },
  ],
  [
    "a scene with sound that stays",
    page([...ripple()[0], host(0)]),
    page([...ripple()[1], host(0)]),
    { "scene.html": scene(sound("inner", 0, 3)) },
  ],
  [
    "a fractional frame rate",
    page(
      [sound("a", 0, 4.0123), sound("b", 4.0123, 2.2), sound("c", 6.2123, 3)],
      { fps: "24000/1001" },
    ),
    page(
      [sound("a", 0, 4.0123), sound("c", 4.0123, 3, { "media-start": 6.2 })],
      {
        fps: "24000/1001",
      },
    ),
  ],
])("the saved sounds of %s are what a fresh page plays", async (...args) => {
  const [, before, after, files, saved] = args;
  const { response, load } = await readings(before, after, files, saved);
  const sounds = await played(response);
  expect(sounds).toEqual((await load("fresh")).sounds);
  expect(sounds.length).toBeGreaterThan(0);
});

const [before, after] = [page([...ripple()[0]]), page([...ripple()[1]])];
test.each<
  [
    name: string,
    before: string,
    after: string,
    files?: Record<string, string>,
    saved?: Record<string, string>,
  ]
>([
  ["a speed", before, after.replace('id="c"', 'id="c" data-playback-rate="2"')],
  ["another file", before, after.replace("media.mp4", "other.mp4")],
  [
    "effects on a new clip",
    before,
    after.replace('id="music-2"', `id="music-2" data-fx-chain='[]'`),
  ],
  [
    "a start read from another clip",
    page([sound("a", 0, 4), sound("b", 4, 2, { start: "a" })]),
    page([sound("a", 0, 3), sound("b", 3, 2, { start: "a" })]),
  ],
  [
    "a variable",
    page([...ripple({ "var-src": "clip" })[0]]),
    page([...ripple({ "var-src": "clip" })[1]]),
  ],
  [
    "a script that changed",
    page([...ripple()[0], "<script>window.level = 1</script>"]),
    page([...ripple()[1], "<script>window.level = 2</script>"]),
  ],
  [
    "a scene with sound that moves",
    page([...ripple()[0], host(8)]),
    page([...ripple()[1], host(6)]),
    { "scene.html": scene(sound("inner", 0, 3)) },
  ],
  [
    "a scene with sound that the cut splits",
    page([...ripple()[0], host(3)]),
    page([
      ...ripple()[1],
      host(3, { duration: 1 }),
      host(4, {
        id: "scene-2",
        duration: 1,
        more: ' data-playback-start="3"',
      }),
    ]),
    { "scene.html": scene(sound("inner", 0, 4)) },
  ],
  ...[
    ["level", ' data-volume="0.5"'],
    ["fade", ' data-fade-in="1"'],
    ["volume keyframes", ` data-automation='${lane([0, 1], [2, 0.3])}'`],
  ].map(([name, more]): [string, string, string, Record<string, string>] => [
    `a scene's ${name}`,
    page([...ripple()[0], host(0)]),
    page([...ripple()[1], host(0, { more })]),
    { "scene.html": scene(sound("inner", 0, 4)) },
  ]),
  [
    "a scene file that changed",
    page([...ripple()[0], host(8)]),
    page([...ripple()[1], host(6)]),
    { "scene.html": scene("<p>Words</p>") },
    { "scene.html": scene("<p>New words</p>") },
  ],
  ["a recording replaced on disk", before, after, {}, { "media.mp4": "new" }],
  [
    "a clip with versions",
    page([
      element("video", {
        id: "shot",
        start: 0,
        duration: 4,
        "cutroom-versions": takes,
      }),
      ...ripple()[0],
    ]),
    page([
      element("video", {
        id: "shot",
        start: 0,
        duration: 3,
        "cutroom-versions": takes,
      }),
      ...ripple()[1],
    ]),
  ],
])("%s leaves the sounds to a fresh page", async (...args) => {
  const [, before, after, files, saved] = args;
  const { response } = await readings(before, after, files, saved);
  expect(response.status).toBe(204);
});

test("two open projects keep separate sounds while rebuilding the same clip IDs", async () => {
  const voice = (volume: number) => page([sound("voice", 0, 8, { volume })]);
  const projects = await Promise.all([
    readings(voice(1), voice(0.25)),
    readings(voice(1), voice(0.75)),
  ]);
  const close = [];
  try {
    for (const { project } of projects)
      close.push(await editor.subscribe(project.id, () => {}));

    const mixes = await Promise.all(
      projects.map(async ({ load, response }) => {
        const fresh = await load("reopened");
        expect(fresh.sounds).toEqual(await played(response));
        return fresh.sounds[0]!["data-volume"];
      }),
    );
    expect(mixes).toEqual(["0.25", "0.75"]);
  } finally {
    for (const stop of close) stop();
  }
});

test("an Undo gives back the loaded page's own mix, and only the page that holds it", async () => {
  const { response, loaded, read, write } = await readings(before, after);
  const edited = PreviewSoundsSchema.parse(await response.json());
  expect(edited.signature).not.toBe(loaded.signature);
  await write({ "index.html": before });
  const undone = await read();
  const { signature } = PreviewSoundsSchema.parse(await undone.clone().json());
  expect(signature).toBe(loaded.signature);
  expect(await played(undone)).toEqual(loaded.sounds);
  expect((await read("another page's mix")).status).toBe(204);
});

test("only an edit to sounds alone needs no other page", async () => {
  const camera = (start: number, volume: number) =>
    page([
      sound("voice", 0, 8, { volume }),
      element("video", { id: "camera", start, duration: 4, "track-index": 0 }),
    ]);
  const { response, loaded, read, write } = await readings(
    camera(0, 1),
    camera(0, 0.5),
  );
  const { mix, signature } = PreviewSoundsSchema.parse(await response.json());
  expect(signature).not.toBe(loaded.signature);
  expect(mix?.signature).toBe(signature);
  await write({ "index.html": camera(2, 0.5) });
  const moved = PreviewSoundsSchema.parse(await (await read()).json());
  expect(moved.mix).toBeNull();
});

test("an edit that changes no sound keeps the loaded page's mix", async () => {
  const picture = (start: number) =>
    page([
      sound("voice", 0, 8),
      element("video", { id: "camera", start, duration: 4, "track-index": 0 }),
    ]);
  const { response, loaded } = await readings(picture(0), picture(2));
  const { signature } = PreviewSoundsSchema.parse(
    await response.clone().json(),
  );
  expect(signature).toBe(loaded.signature);
  expect(await played(response)).toEqual(loaded.sounds);
});

test("rebuilding one project leaves a second window's playing document available", async () => {
  const other = await readings(before, after);
  const editing = await readings(before, after);
  for (let i = 0; i < 70; i++) await editing.load("revision-" + i);
  const timing = await app.request(`${other.loaded.url}&cutroom-timing=1`);
  expect(timing.status).toBe(200);
}, 20_000);

test("a paused update the page may not have taken leaves its own sounds readable", async () => {
  const { loaded, read, load } = await readings(before, after);
  const timing = await app.request(`${loaded.url}&cutroom-timing=1`);
  expect(timing.status).toBe(200);
  expect(await played(await read())).toEqual((await load("fresh")).sounds);
});

test("a page moved in place by a paused cut can still take the next cut's sounds", async () => {
  const cut = (at: number) =>
    page([
      sound("voice", 0, at),
      sound("voice-2", at, 8 - at, { "media-start": at + 1 }),
      sound("music", 0, 8 + at),
    ]);
  const { loaded, read, load, write } = await readings(
    page([sound("voice", 0, 8), sound("music", 0, 8)]),
    cut(4),
  );
  const timing = await app.request(`${loaded.url}&cutroom-timing=1`);
  const { mix } = z
    .object({ mix: z.object({ signature: z.string() }) })
    .parse(await timing.json());
  expect(mix.signature).not.toBe(loaded.signature);
  await write({ "index.html": cut(3) });
  expect(await played(await read(mix.signature))).toEqual(
    (await load("fresh")).sounds,
  );
});

test("a clip's sound arrives in short replies that add up to the file, so none holds a connection open", async () => {
  const project = await store.create({ name: "Long sound" });
  const artifact = join(root, "long.wav");
  const bytes = Buffer.alloc(2_500_000, "cutroom sound");
  await writeFile(artifact, bytes);
  const state = { status: "done", progress: 1 } as const;
  const media = { sound: async () => ({ artifact, format: "wav", state }) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      (await soundResponse(
        media,
        project,
        "take.mp4",
        request.headers.get("range") ?? undefined,
      ))!,
  });
  try {
    const parts: Buffer[] = [];
    for (let read = 0; read < bytes.length;) {
      const reply = await fetch(server.url, {
        headers: { range: `bytes=${read}-` },
      });
      const part = Buffer.from(await reply.arrayBuffer());
      expect(reply.status).toBe(206);
      expect(reply.headers.get("content-range")).toBe(
        `bytes ${read}-${read + part.length - 1}/${bytes.length}`,
      );
      expect(part.length).toBeLessThanOrEqual(1024 * 1024);
      parts.push(part);
      read += part.length;
    }
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
    const past = await fetch(server.url, {
      headers: { range: `bytes=${bytes.length}-` },
    });
    expect(past.status).toBe(416);
  } finally {
    await server.stop(true);
  }
});
