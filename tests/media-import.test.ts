import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  cancelMediaImport,
  importSocketPath,
  openImportSource,
  openImportSocket,
  requestMediaImport,
} from "../src/local/mediaImport";
import { createApp } from "../src/server/app";
import { previewDependencies } from "../src/server/hyperframes/previewTiming";
import { importMedia, onCopyQueue } from "../src/server/projects/mediaImport";
import { createReviewService } from "../src/server/projects/review";
import type { Project } from "../src/shared/project";
import { MediaImportResultSchema } from "../src/shared/media";

const baseUrl = "http://127.0.0.1:4936";
let root: string;
let data: string;
let socket: string;
let runtime: Awaited<ReturnType<typeof createApp>>;
let listener: ReturnType<typeof Bun.serve>;
let socketDir: Awaited<ReturnType<typeof openImportSocket>>;
let project: Project;
let tmpfs: string | undefined;

const assets = (name = "") => join(project.path, "assets", name);
const mediaNames = async () => (await readdir(assets())).sort();
const openIdentity = async (path: string) => {
  const { file, identity } = await openImportSource(path);
  await file.close();
  return { path, identity };
};
const send = (paths: string[], signal = new AbortController().signal) =>
  requestMediaImport(socket, project.id, paths, { signal });

beforeEach(async () => {
  root = await mkdtemp("/var/tmp/cutroom-import.test-");
  // The user can put CUTROOM_DATA_DIR deeper than the OS's socket-address limit.
  data = join(root, "data-" + "x".repeat(80));
  runtime = await createApp({
    dataDir: data,
    projectsDir: join(root, "projects"),
    port: 4936,
  });
  project = await runtime.projects.create({ name: "Path import" });
  socket = importSocketPath(baseUrl, data);
  socketDir = await openImportSocket(socket, true);
  listener = Bun.serve({
    unix: socketDir.address,
    fetch: runtime.mediaImport.fetch,
  });
});

afterEach(async () => {
  await listener.stop(true);
  await socketDir.handle.close();
  await runtime.dispose();
  if (tmpfs) {
    await rm(tmpfs, { recursive: true, force: true });
    tmpfs = undefined;
  }
  await rm(root, { recursive: true, force: true });
});

async function otherFilesystem() {
  // Linux CI gives the tests a tmpfs. Only the small cross-device fixtures go there.
  tmpfs = await mkdtemp("/dev/shm/cutroom-import.test-");
  expect((await stat(tmpfs)).dev).not.toBe((await stat(assets())).dev);
  return tmpfs;
}

test("same-device imports keep their inode, use free names, and stay outside Undo", async () => {
  const first = join(root, "recording.png");
  const second = join(root, "track.png");
  await writeFile(first, "new recording");
  await chmod(first, 0o600);
  await writeFile(second, "new track");
  await writeFile(assets("recording.png"), "existing recording");
  const history = await runtime.projects.history(project);
  await history.checkpoint();
  const projectUrl = `${baseUrl}/api/cutroom/projects/${project.id}`;
  const step = (direction: "undo" | "redo") =>
    runtime.app.request(`${projectUrl}/history/${direction}`, {
      method: "POST",
      headers: { Origin: baseUrl },
    });

  expect(await send([first, second])).toEqual({
    files: ["assets/recording 2.png", "assets/track.png"],
  });
  expect((await stat(assets("recording 2.png"))).ino).toBe(
    (await stat(first)).ino,
  );
  expect((await stat(assets("recording 2.png"))).mode & 0o777).toBe(0o600);
  expect((await stat(assets("track.png"))).ino).toBe((await stat(second)).ino);
  expect(await readFile(assets("recording.png"), "utf8")).toBe(
    "existing recording",
  );
  expect(
    history.list().filter((entry) => entry.label.startsWith("Import ")),
  ).toHaveLength(1);

  expect(await (await step("undo")).json()).toMatchObject({ entry: null });
  expect(await (await step("redo")).json()).toMatchObject({ entry: null });
  expect(await readFile(first, "utf8")).toBe("new recording");
  expect(await mediaNames()).toEqual([
    "fonts",
    "recording 2.png",
    "recording.png",
    "track.png",
    "vendor",
  ]);
  expect(await readFile(assets("recording 2.png"), "utf8")).toBe(
    "new recording",
  );
  expect(await readFile(assets("track.png"), "utf8")).toBe("new track");
});

test("another project can reuse a take without invalidating a queued export or its previews", async () => {
  const source = join(root, "take.png");
  await writeFile(source, "original");
  await send([source]);
  const first = assets("take.png");
  const standalone = assets("still.png");
  await writeFile(standalone, "standalone");
  const before = await previewDependencies(project.path, "index.html");
  expect(before).toBeTruthy();
  const other = await runtime.projects.create({ name: "Alternate cut" });

  const result = await requestMediaImport(
    socket,
    other.id,
    [source, standalone],
    {},
  );
  expect(result?.files).toEqual(["assets/take.png", "assets/still.png"]);
  expect(await previewDependencies(project.path, "index.html")).toBe(before);
  const reused = join(other.path, "assets", "take.png");
  expect(await readFile(reused, "utf8")).toBe("original");
  await writeFile(reused, "new take");
  expect(await readFile(first, "utf8")).toBe("original");
  expect(await readFile(join(other.path, "assets", "still.png"), "utf8")).toBe(
    "standalone",
  );
});

test("simultaneous imports of one take give each project an independent file", async () => {
  const source = join(root, "take.png");
  await writeFile(source, "first take");
  const cuts = [project];
  for (const name of ["Trailer", "Short", "Teaser"])
    cuts.push(await runtime.projects.create({ name }));

  await Promise.all(
    cuts.map((cut) => requestMediaImport(socket, cut.id, [source], {})),
  );
  const files = cuts.map((cut) => join(cut.path, "assets", "take.png"));
  await Promise.all(files.map((file, i) => writeFile(file, cuts[i]!.name)));
  expect(
    await Promise.all(files.map((file) => readFile(file, "utf8"))),
  ).toEqual(cuts.map(({ name }) => name));
});

test("broken recordings stay out of the project and say why, and the rest of the batch still lands", async () => {
  const good = join(root, "good.wav");
  const cutOff = join(root, "cut off.mp4");
  const soundOnly = join(root, "sound only.mp4");
  const timeless = join(root, "old camera.avi");
  const timed = join(root, "older camera.avi");
  const card = join(root, "card.mxf");
  const unfinished = join(root, "unfinished card.mxf");
  const reordered = join(root, "reordered card.mxf");
  const ffmpeg = (...args: string[]) =>
    expect(
      Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", ...args]).exitCode,
    ).toBe(0);
  ffmpeg("-i", "sine=d=0.2", good);
  ffmpeg("-i", "sine=d=0.2", soundOnly);
  ffmpeg("-i", "testsrc=s=64x36:r=30:d=0.5", "-c:v", "libx264", timeless);
  ffmpeg("-i", "testsrc=s=64x36:r=30:d=0.5", "-c:v", "mjpeg", timed);
  const picture = ["-i", "testsrc=s=640x360:r=30:d=2", "-c:v", "libx264"];
  ffmpeg(...picture, "-bf", "0", card);
  // FFmpeg writes an MXF's B-frames without the order they show in.
  ffmpeg(...picture, "-bf", "2", reordered);
  const recorded = await readFile(card);
  await writeFile(unfinished, recorded.subarray(0, recorded.length / 2));
  await writeFile(cutOff, "the recorder lost power");

  const invalid = [
    { name: "cut off.mp4", reason: expect.stringContaining("damaged") },
    { name: "sound only.mp4", reason: expect.stringContaining("no picture") },
    { name: "old camera.avi", reason: expect.stringContaining("Convert it") },
    {
      name: "unfinished card.mxf",
      reason: expect.stringContaining("Convert it"),
    },
    {
      name: "reordered card.mxf",
      reason: expect.stringContaining("Convert it"),
    },
  ];
  expect(
    await send([
      cutOff,
      good,
      soundOnly,
      timed,
      timeless,
      card,
      unfinished,
      reordered,
    ]),
  ).toEqual({
    files: ["assets/good.wav", "assets/older camera.avi", "assets/card.mxf"],
    invalid,
  });
  expect(await mediaNames()).toEqual([
    ...["card.mxf", "fonts", "good.wav", "older camera.avi", "vendor"],
  ]);
  expect(
    await send([cutOff, soundOnly, timeless, unfinished, reordered]),
  ).toEqual({
    files: [],
    invalid,
  });
  expect((await runtime.projects.history(project)).list()).toHaveLength(1);
});

test("AIFF sound becomes FLAC with the same samples and Opus keeps its data as Ogg, from a path or an upload", async () => {
  const aiff = join(root, "whoosh.AIFF");
  const opus = join(root, "voice.opus");
  const broken = join(root, "cut off.aif");
  for (const path of [aiff, opus])
    expect(
      Bun.spawnSync([
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
        ...["sine=duration=1:sample_rate=48000", "-ac", "2", path],
      ]).success,
    ).toBe(true);
  await writeFile(broken, (await readFile(aiff)).subarray(0, 10));
  const samples = (path: string) =>
    Bun.spawnSync([
      ...["ffmpeg", "-v", "error", "-i", path],
      ...["-f", "s16le", "pipe:1"],
    ]).stdout;
  const invalid = [{ name: "cut off.aif", reason: expect.any(String) }];
  expect(await send([aiff, opus, broken])).toEqual({
    files: ["assets/whoosh.flac", "assets/voice.ogg"],
    invalid,
  });

  const uploaded = await uploadFiles([aiff, opus, broken]);
  expect(await uploaded.json()).toMatchObject({
    files: ["assets/whoosh (2).flac", "assets/voice (2).ogg"],
    invalid,
  });

  const original = samples(aiff);
  expect(original.length).toBe(48_000 * 4);
  for (const name of ["whoosh.flac", "whoosh (2).flac"])
    expect(samples(assets(name)).equals(original)).toBe(true);
  for (const name of ["voice.ogg", "voice (2).ogg"])
    expect(await readFile(assets(name))).toEqual(await readFile(opus));
});

async function uploadFiles(paths: string[]) {
  const form = new FormData();
  for (const path of paths)
    form.append("file", new File([await readFile(path)], basename(path)));
  const body = await new Response(form).blob();
  return runtime.app.request(
    `${baseUrl}/api/projects/${project.id}/upload?dir=assets`,
    {
      method: "POST",
      headers: {
        Origin: baseUrl,
        "Content-Type": body.type,
        "Content-Length": String(body.size),
      },
      body,
    },
  );
}

test("a full-length AIFF name leaves room for FLAC and copy numbers without losing the batch", async () => {
  const sound = join(root, `${"音".repeat(83)}ab.aif`);
  expect(
    Bun.spawnSync([
      ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=d=0.2", sound],
    ]).success,
  ).toBe(true);
  const still = join(root, "card.png");
  await writeFile(still, "card");
  const fromDisk = [
    `assets/${"音".repeat(83)}a.flac`,
    `assets/${"音".repeat(82)} 2.flac`,
  ];
  expect(await send([still, sound, sound])).toEqual({
    files: ["assets/card.png", ...fromDisk],
  });
  const uploaded = await uploadFiles([sound, sound]);
  expect(uploaded.status).toBe(201);
  const { files } = MediaImportResultSchema.parse(await uploaded.json());
  expect(files).toEqual([
    expect.stringMatching(/^assets\/音+\.flac$/),
    expect.stringMatching(/^assets\/音+ \(2\)\.flac$/),
  ]);
  for (const file of [...fromDisk, ...files])
    expect(
      (await readFile(join(project.path, file))).toString("ascii", 0, 4),
    ).toBe("fLaC");
});

test("a name loses the characters an address or FFmpeg reads as something else, from a path or an upload", async () => {
  const paths = ["50% off #1 [x].png", "what?.jpg", "#.png", "#.intro.png"].map(
    (name) => join(root, name),
  );
  for (const path of paths) await writeFile(path, path);
  expect(await send(paths)).toEqual({
    files: [
      "assets/50 off 1 [x].png",
      "assets/what.jpg",
      "assets/media.png",
      "assets/intro.png",
    ],
  });

  const uploaded = await uploadFiles(paths);
  expect(await uploaded.json()).toMatchObject({
    files: [
      "assets/50 off 1 [x] (2).png",
      "assets/what (2).jpg",
      "assets/media (2).png",
      "assets/intro (2).png",
    ],
  });
  for (const name of ["what.jpg", "what (2).jpg"])
    expect(await readFile(assets(name), "utf8")).toBe(paths[1]!);
});

test("an iPhone photo becomes an upright JPEG with its own colour profile, from a path or an upload", async () => {
  const photo = await readFile(
    join(import.meta.dir, "fixtures/iphone-photo.heic"),
  );
  const whole = join(root, "IMG_0412.HEIC");
  const cutOff = join(root, "IMG_0413.heic");
  await writeFile(whole, photo);
  await writeFile(cutOff, photo.subarray(0, 1000));
  const invalid = [
    {
      name: "IMG_0413.heic",
      reason: expect.stringContaining("Export it as a JPEG"),
    },
  ];
  expect(await send([cutOff, whole])).toEqual({
    files: ["assets/IMG_0412.jpg"],
    invalid,
  });
  expect(await send([cutOff])).toEqual({ files: [], invalid });

  const form = new FormData();
  for (const path of [cutOff, whole])
    form.append("file", new File([await readFile(path)], basename(path)));
  const body = await new Response(form).blob();
  const uploaded = await runtime.app.request(
    `${baseUrl}/api/projects/${project.id}/upload?dir=assets`,
    {
      method: "POST",
      headers: {
        Origin: baseUrl,
        "Content-Type": body.type,
        "Content-Length": String(body.size),
      },
      body,
    },
  );
  expect(await uploaded.json()).toMatchObject({
    files: ["assets/IMG_0412 (2).jpg"],
    invalid,
  });

  const jpeg = await readFile(assets("IMG_0412.jpg"));
  expect(await readFile(assets("IMG_0412 (2).jpg"))).toEqual(jpeg);
  expect(jpeg.includes("ICC_PROFILE")).toBe(true);
  // The camera held this 200x300 picture on its side, in six tiles.
  const corners = Bun.spawnSync(
    [
      ...["ffmpeg", "-v", "error", "-i", "pipe:0"],
      ...[
        "-vf",
        "crop=200:300,format=rgb24,scale=2:2:flags=area",
        "-pix_fmt",
        "rgb24",
      ],
      ...["-f", "rawvideo", "pipe:1"],
    ],
    { stdin: jpeg },
  ).stdout;
  const expected = [
    ...[220, 30, 30, 30, 180, 60],
    ...[40, 60, 220, 240, 240, 240],
  ];
  expect(corners).toHaveLength(expected.length);
  for (const [index, value] of expected.entries())
    expect(Math.abs(corners[index]! - value)).toBeLessThan(8);
});

test("a different filesystem copies the complete file and reports progress", async () => {
  const source = join(await otherFilesystem(), "recording.png");
  const content = Buffer.alloc(3 * 1024 * 1024, 17);
  await writeFile(source, content);
  await chmod(source, 0o641);
  const progress: number[] = [];

  expect(
    await requestMediaImport(socket, project.id, [source], {
      signal: new AbortController().signal,
      progress: ({ copied }) => progress.push(copied),
    }),
  ).toEqual({ files: ["assets/recording.png"] });
  expect(progress[0]).toBe(0);
  expect(progress.at(-1)).toBe(content.length);
  expect(await readFile(assets("recording.png"))).toEqual(content);
  expect((await stat(assets("recording.png"))).mode & 0o777).toBe(0o641);
  expect(await mediaNames()).toEqual(["fonts", "recording.png", "vendor"]);
});

test("cancelling partway through a copy leaves neither the file nor staged links", async () => {
  const source = join(await otherFilesystem(), "cross-device.png");
  const local = join(root, "same-device.png");
  await writeFile(source, Buffer.alloc(4 * 1024 * 1024, 8));
  await writeFile(local, "same-device recording");
  const controller = new AbortController();
  let bytesAtCancel = 0;
  await expect(
    importMedia(
      runtime.projects,
      createReviewService(runtime.projects),
      project,
      {
        sources: await Promise.all([openIdentity(local), openIdentity(source)]),
      },
      {
        signal: controller.signal,
        progress: ({ copied, total }) => {
          if (copied > 0 && copied < total) {
            bytesAtCancel = copied;
            controller.abort();
          }
        },
      },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(bytesAtCancel).toBeGreaterThan(0);
  expect(await mediaNames()).toEqual(["fonts", "vendor"]);
  expect((await stat(local)).nlink).toBe(1);
  expect((await runtime.projects.history(project)).list()).toHaveLength(0);
});

test("free space is checked before a cross-device copy starts", async () => {
  const source = join(await otherFilesystem(), "no-room.png");
  await writeFile(source, "");
  // Free space can grow before the request reaches the import worker.
  const { blocks, bsize } = await statfs(assets(), { bigint: true });
  await truncate(source, Number((blocks + 1n) * bsize));
  let progressed = false;
  await expect(
    requestMediaImport(socket, project.id, [source], {
      signal: new AbortController().signal,
      progress: () => {
        progressed = true;
      },
    }),
  ).rejects.toThrow("not enough free space");
  expect(progressed).toBe(false);
  expect(await mediaNames()).toEqual(["fonts", "vendor"]);
});

test("desktop cancellation drops a waiting import and releases its staged links before the active copy finishes", async () => {
  const source = join(await otherFilesystem(), "queued.png");
  const local = join(root, "linked.png");
  await writeFile(source, "copy");
  await writeFile(local, "link");

  const gate = Promise.withResolvers<void>();
  const held = onCopyQueue(() => gate.promise);
  try {
    const id = crypto.randomUUID();
    const signal = AbortSignal.timeout(2_000);
    const result = requestMediaImport(socket, project.id, [source, local], {
      id,
      signal,
    });
    while ((await stat(local)).nlink === 1) {
      signal.throwIfAborted();
      await Bun.sleep(5);
    }
    await cancelMediaImport(socket, project.id, id);
    expect(await result).toBeNull();
    expect((await stat(local)).nlink).toBe(1);
    expect(await mediaNames()).toEqual(["fonts", "vendor"]);
  } finally {
    gate.resolve();
    await held;
  }
});

test("the desktop cancel request confirms cleanup before the import returns", async () => {
  const source = join(await otherFilesystem(), "cancel-from-desktop.png");
  // Keep enough reads outstanding for a separate socket request to arrive during the copy.
  await writeFile(source, "");
  await truncate(source, 128 * 1024 * 1024);
  const id = crypto.randomUUID();
  let cancelling: Promise<void> | undefined;
  const result = await requestMediaImport(socket, project.id, [source], {
    id,
    signal: new AbortController().signal,
    progress: () => {
      cancelling ??= cancelMediaImport(socket, project.id, id);
    },
  });
  await cancelling;
  expect(cancelling).toBeDefined();
  expect(result).toBeNull();
  expect(await mediaNames()).toEqual(["fonts", "vendor"]);
});

test("absolute regular media only, with no links escaping through the project's assets folder", async () => {
  const source = join(root, "original.png");
  const alias = join(root, "linked.png");
  const fifo = join(root, "pipe.png");
  await writeFile(source, "footage");
  await symlink(source, alias);
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(send([alias])).rejects.toThrow("regular file");
  await expect(send([fifo])).rejects.toThrow("regular file");
  await expect(send(["original.png"])).rejects.toThrow("full path");
  await expect(send([join(root, "code.ts")])).rejects.toThrow(
    'Cannot import "code.ts"',
  );
  for (const control of ["\u202e", "\u0085", "\u2028", "\u2029"]) {
    const name = join(root, `footage${control}.png`);
    await writeFile(name, "footage");
    await expect(send([name])).rejects.toThrow("full path");
  }
  const direct = await fetch(
    `${baseUrl}/projects/${project.id}/media/import/${crypto.randomUUID()}`,
    {
      unix: socketDir.address,
      method: "POST",
      body: JSON.stringify({ sources: [{ path: alias, identity: "forged" }] }),
    },
  );
  expect(await direct.text()).toContain("must be a regular file");
  if (process.getuid?.() !== 0) {
    await chmod(source, 0);
    await expect(send([source])).rejects.toThrow("Cannot read");
    await chmod(source, 0o600);
  }

  const external = join(root, "external");
  await mkdir(external);
  await rename(assets(), join(project.path, "previous-assets"));
  await symlink(external, assets());
  await expect(send([source])).rejects.toThrow("outside the project");
  expect(await readdir(external)).toEqual([]);
});

test("startup reclaims abandoned copy files and hard-link names", async () => {
  const source = join(root, "original.png");
  const cross = join(await otherFilesystem(), "recording.png");
  const legacy = `.import-${crypto.randomUUID()}.hf012345.tmp`;
  const live = `.import-${process.pid}-${crypto.randomUUID()}.hf012345.tmp`;
  const copySize = 4 * 1024 * 1024;
  await writeFile(source, "original bytes");
  await writeFile(cross, Buffer.alloc(copySize, 17));
  await writeFile(assets(live), "live import");
  await writeFile(assets(".import-notes.tmp"), "owner's note");

  // Start the real copy and hard-link staging, then kill its process after a chunk lands.
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { createApp } from "./src/server/app";
     import { importMedia } from "./src/server/projects/mediaImport";
     import { createReviewService } from "./src/server/projects/review";
     const { dataDir, projectsDir, id, sources } = JSON.parse(process.argv[1]);
     const { projects } = await createApp({ dataDir, projectsDir });
     let firstChunk = true;
     await importMedia(projects, createReviewService(projects), await projects.get(id), { sources }, {
       signal: new AbortController().signal,
       async progress({ copied }) {
         if (copied === 0) return;
         if (firstChunk) {
           firstChunk = false;
           await Bun.sleep(100);
           return;
         }
         process.kill(process.pid, "SIGKILL");
       },
     });`,
      JSON.stringify({
        dataDir: data,
        projectsDir: join(root, "projects"),
        id: project.id,
        sources: await Promise.all([openIdentity(source), openIdentity(cross)]),
      }),
    ],
    { cwd: join(import.meta.dir, ".."), timeout: 3000 },
  );
  expect(child.signalCode).toBe("SIGKILL");
  expect((await stat(source)).nlink).toBe(2);
  const staged = (await mediaNames()).filter(
    (name) => /^\.import-\d+-/.test(name) && name !== live,
  );
  expect(staged).toHaveLength(2);
  const sizes = await Promise.all(
    staged.map(async (name) => (await stat(assets(name))).size),
  );
  const partial = Math.max(...sizes);
  expect(partial).toBeGreaterThan("original bytes".length);
  expect(partial).toBeLessThan(copySize);

  await writeFile(assets(legacy), "old partial");

  await runtime.dispose();
  runtime = await createApp({
    dataDir: data,
    projectsDir: join(root, "projects"),
    port: 4936,
  });
  expect(await mediaNames()).toEqual([
    live,
    ".import-notes.tmp",
    "fonts",
    "vendor",
  ]);
  expect((await stat(source)).nlink).toBe(1);
  expect(await readFile(source, "utf8")).toBe("original bytes");
});

test("copy imports wait for the previous copy before checking disk and starting", async () => {
  const directory = await otherFilesystem();
  const first = join(directory, "first.png");
  const second = join(directory, "second.png");
  await writeFile(first, "first");
  await writeFile(second, "second");
  const source = async (path: string) => ({
    sources: [await openIdentity(path)],
  });
  const firstInput = await source(first);
  const secondInput = await source(second);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reviews = createReviewService(runtime.projects);
  const signal = new AbortController().signal;
  const copying = importMedia(runtime.projects, reviews, project, firstInput, {
    signal,
    progress: ({ copied }) => {
      if (copied === 0) {
        started.resolve();
        return resume.promise;
      }
    },
  });
  await started.promise;
  let began = false;
  const waiting = importMedia(runtime.projects, reviews, project, secondInput, {
    signal,
    progress: () => {
      began = true;
    },
  });
  try {
    // A concurrent hard link still publishes while both copies are pending.
    const local = join(root, "local.png");
    await writeFile(local, "local");
    expect(await send([local])).toEqual({ files: ["assets/local.png"] });
    expect(began).toBe(false);
    expect(await mediaNames()).toEqual(["fonts", "local.png", "vendor"]);
  } finally {
    resume.resolve();
    await Promise.all([copying, waiting]);
  }
  expect(began).toBe(true);
  expect(await mediaNames()).toEqual([
    "first.png",
    "fonts",
    "local.png",
    "second.png",
    "vendor",
  ]);
});

test("a duplicate job cannot replace an active import", async () => {
  const source = join(await otherFilesystem(), "recording.png");
  await writeFile(source, Buffer.alloc(4 * 1024 * 1024));
  const endpoint = `${baseUrl}/projects/${project.id}/media/import/${crypto.randomUUID()}`;
  const body = JSON.stringify({ sources: [await openIdentity(source)] });
  const start = () =>
    runtime.mediaImport.fetch(new Request(endpoint, { method: "POST", body }));
  const first = await start();
  const duplicate = await start();
  expect(duplicate.status).toBe(409);
  expect(await first.text()).toContain('"files":["assets/recording.png"]');
  expect(await mediaNames()).toEqual(["fonts", "recording.png", "vendor"]);
});

test("editing, removing, undoing and redoing imported media preserve the original bytes", async () => {
  const source = join(root, "logo.svg");
  const original =
    '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
  const edited = original.replace('r="5"', 'r="8"');
  await writeFile(source, original);
  await send([source]);
  expect((await stat(assets("logo.svg"))).ino).toBe((await stat(source)).ino);

  const endpoint = `${baseUrl}/api/cutroom/projects/${project.id}`;
  const request = (path: string, method: string, body?: unknown) =>
    runtime.app.request(endpoint + path, {
      method,
      headers: { Origin: baseUrl, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const { version } = await (
    await request("/source?path=assets/logo.svg", "GET")
  ).json();
  expect(
    (
      await request("/source", "PUT", {
        path: "assets/logo.svg",
        expectedVersion: version,
        content: edited,
      })
    ).status,
  ).toBe(200);
  expect(await readFile(assets("logo.svg"), "utf8")).toBe(edited);
  expect(await readFile(source, "utf8")).toBe(original);

  expect(
    (await request("/media/remove", "POST", { path: "assets/logo.svg" }))
      .status,
  ).toBe(200);
  expect(await readFile(join(project.path, "trash", "logo.svg"), "utf8")).toBe(
    edited,
  );
  expect(await readFile(source, "utf8")).toBe(original);
  const step = async (direction: "undo" | "redo") => {
    expect((await request(`/history/${direction}`, "POST")).status).toBe(200);
    expect(await readFile(source, "utf8")).toBe(original);
  };

  await step("undo");
  expect(await readFile(assets("logo.svg"), "utf8")).toBe(edited);
  await step("undo");
  expect(await readFile(assets("logo.svg"), "utf8")).toBe(original);
  expect(await (await request("/history/undo", "POST")).json()).toMatchObject({
    entry: null,
  });
  expect(await readFile(assets("logo.svg"), "utf8")).toBe(original);
  await step("redo");
  expect(await readFile(assets("logo.svg"), "utf8")).toBe(edited);
  await step("redo");
  expect(await readFile(join(project.path, "trash", "logo.svg"), "utf8")).toBe(
    edited,
  );
});

test("the stdio MCP bridge imports media while public HTTP callers cannot name source paths", async () => {
  const source = join(root, "from-agent.png");
  await writeFile(source, "agent recording");
  const client = new Client({ name: "Media import test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "../src/server/mcp/stdio.ts")],
    env: { CUTROOM_URL: baseUrl, CUTROOM_DATA_DIR: data },
  });
  const call = (mcp: Client) =>
    mcp.callTool({
      name: "media_import",
      arguments: { projectId: project.id, paths: [source] },
    });

  const publicHttp = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(baseUrl).port),
    fetch: runtime.app.fetch,
  });
  const http = new Client({ name: "HTTP-only import test", version: "1" });
  try {
    await http.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", publicHttp.url)),
    );
    const refused = await call(http);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("stdio MCP bridge");

    const fabricated = await runtime.app.request(
      `${baseUrl}/api/cutroom/projects/${project.id}/media/import/${crypto.randomUUID()}`,
      {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json" },
        body: JSON.stringify({ sources: [await openIdentity(source)] }),
      },
    );
    expect(fabricated.status).toBe(404);
    expect(await mediaNames()).toEqual(["fonts", "vendor"]);

    await client.connect(transport);
    expect((await call(client)).structuredContent).toEqual({
      result: { files: ["assets/from-agent.png"] },
    });
    expect(await readFile(assets("from-agent.png"), "utf8")).toBe(
      "agent recording",
    );
    const entry = (await runtime.projects.history(project)).list().at(-1);
    expect(entry?.who).toMatchObject({
      kind: "agent",
      name: "Media import test",
    });
    expect(entry?.who.key).toMatch(/^session:/);
    const listed = await client.callTool({
      name: "history_list",
      arguments: { projectId: project.id },
    });
    expect(listed.isError ?? false).toBe(false);
    expect(listed.structuredContent).toMatchObject({
      result: {
        entries: [{ id: entry?.id, mine: true, step: false }],
      },
    });
  } finally {
    await client.close();
    await http.close();
    await publicHttp.stop(true);
  }
});
