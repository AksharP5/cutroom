import { expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { createApp } from "../src/server/app";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { ExportJobSchema } from "../src/shared/export";

for (const format of ["mp4", "wav"] as const)
  test(`restarting after ${format} publication keeps the job, file and checks until expiry`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-receipts-"));
    const folders = {
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
      port: 4317,
    };
    let runtime = await createApp(folders);
    const origin = `http://127.0.0.1:${folders.port}`;
    const request = (path: string, init?: RequestInit) =>
      runtime.app.request(`${origin}/api${path}`, init);
    try {
      const project = await runtime.projects.create({
        name: "Interview",
        duration: 3,
      });
      await Bun.$`ffmpeg -v error -f lavfi -i sine=duration=3 ${join(project.path, "voice.wav")}`;
      if (format === "mp4")
        await Bun.$`ffmpeg -v error -f lavfi -i testsrc2=s=320x180:r=30:d=3 -c:v libx264 ${join(project.path, "camera.mp4")}`;
      const picture =
        format === "mp4"
          ? '<video id="camera" src="camera.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" data-track-index="1" data-start="0" data-duration="3" muted></video>'
          : "";
      await writeFile(
        join(project.path, "index.html"),
        `<main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3">${picture}<audio id="vo" src="voice.wav" data-track-index="0" data-start="0" data-duration="3"></audio></main>`,
      );
      const latest = `/projects/${project.id}/export`;
      const started = await request(latest, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ format, fps: 30, quality: "draft" }),
      });
      const body = await started.json();
      expect(started.ok, JSON.stringify(body)).toBe(true);
      const { jobId } = z.object({ jobId: z.string() }).parse(body);
      const status = `/render/${jobId}`;
      const read = async (path: string) => {
        const response = await request(path);
        if (!response.ok) throw new Error(await response.text());
        return ExportJobSchema.parse(await response.json());
      };
      let job = await read(status);
      while (job.status === "rendering") {
        await Bun.sleep(20);
        job = await read(status);
      }
      expect(job.status, job.error ?? "").toBe("complete");
      await runtime.dispose();
      if (format === "wav") setSystemTime(job.finishedAt! + 4 * 60_000);
      runtime = await createApp(folders);
      let saved = await read(status);
      while (saved.checks?.status === "checking") {
        await Bun.sleep(25);
        saved = await read(status);
      }
      if (format === "mp4")
        expect(saved).toEqual({
          ...job,
          checks: expect.objectContaining({
            status: "complete",
            frames: 90,
            expectedFrames: 90,
          }),
        });
      else expect(saved).toEqual(job);
      expect(await read(latest)).toEqual(saved);
      const part = await request(`${status}/view`, {
        headers: { Range: "bytes=4-11" },
      });
      expect(part.status).toBe(206);
      const file = await readFile(saved.outputPath);
      expect(Buffer.from(await part.arrayBuffer())).toEqual(
        file.subarray(4, 12),
      );
      expect(
        Buffer.from(await (await request(`${status}/download`)).arrayBuffer()),
      ).toEqual(file);
      expect((await request(`${status}/loudness`)).status).toBe(200);
      expect(await (await request("/export-jobs")).json()).toEqual({
        jobs: [],
      });
      if (format === "mp4") return;
      setSystemTime(job.finishedAt! + 5 * 60_000 + 1);
      expect((await request(status)).status).toBe(404);
      expect((await request(latest)).status).toBe(404);
      expect(await Bun.file(job.outputPath).exists()).toBe(true);
    } finally {
      setSystemTime();
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("The export did not settle.");
    await Bun.sleep(10);
  }
}

for (const ending of ["cancel", "conflict", "all fail"]) {
  test(`one angle job keeps saved files and reports each result: ${ending}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-angles-"));
    const workerPath = join(root, "worker.mjs");
    await writeFile(
      workerPath,
      `import {writeFile} from 'node:fs/promises';
      let raw='';for await (const chunk of process.stdin) raw+=chunk;
      const {outputPath}=JSON.parse(raw);
      await writeFile(outputPath,'video');
      if (${ending === "cancel"} && outputPath.includes('camera')) {
        console.log('CUTROOM_RENDER:'+JSON.stringify({type:'progress',progress:50,stage:'Capturing frames'}));
        setInterval(()=>{},1000);
      } else console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete',encoder:'libx264',gpuFailure:'No NVENC'}));`,
    );
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      workerPath,
    });
    try {
      const angles = ["cut", "camera", "screen"] as const;
      const fps = { num: 30, den: 1 };
      const passes = angles.map((angle) => ({
        angle,
        filename: `${angle}.mp4`,
        html: "<main></main>",
        heldLayouts: undefined,
        sidecars: undefined,
      }));
      for (const { angle, filename } of passes)
        if (
          ending === "all fail" ||
          (ending === "conflict" && angle === "camera")
        )
          await writeFile(join(root, filename), "mine");
      const job = workers.start(
        {
          project: { id: "test", dir: root },
          outputPath: join(root, "internal.mp4"),
          format: "mp4",
          fps,
          quality: "standard",
          jobId: "test",
        },
        {
          filename: "cut.mp4",
          directory: root,
          range: null,
          passes,
          frozen: { durationFrames: 30, fps },
        },
      );
      if (ending === "cancel") {
        await until(
          () =>
            job.angles?.[1]?.status === "rendering" &&
            job.stage === "Capturing frames",
        );
        expect(workers.active()).toBe(job);
        await job.cancel();
      }
      await until(() => job.status !== "rendering");
      expect(workers.active()).toBeUndefined();
      const results = job.angles?.map((angle) => angle.status);
      if (ending === "all fail") {
        expect(job.status).toBe("failed");
        expect(job.error).toContain("Camera:");
        expect(results).toEqual(["failed", "failed", "failed"]);
        expect(job.files).toEqual([]);
      } else {
        expect(await readFile(join(root, "cut.mp4"), "utf8")).toBe("video");
        expect(job.angles?.[0]).toMatchObject({
          encoder: "libx264",
          gpuFailure: "No NVENC",
        });
        if (ending === "cancel") {
          expect(job.status).toBe("cancelled");
          expect(results).toEqual(["complete", "cancelled", "cancelled"]);
          expect(existsSync(join(root, "camera.mp4"))).toBe(false);
          expect(existsSync(join(root, "screen.mp4"))).toBe(false);
        } else {
          expect(job.status).toBe("complete");
          expect(results).toEqual(["complete", "failed", "complete"]);
          expect(await readFile(join(root, "camera.mp4"), "utf8")).toBe("mine");
          expect(await readFile(join(root, "screen.mp4"), "utf8")).toBe(
            "video",
          );
        }
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const range of [null, { start: 30, end: 60 }])
  test(`cancelling a ${range ? "marked" : "whole"} export removes the producer's scratch beside its output`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-export-cancel-"));
    const workerPath = join(root, "worker.mjs");
    // Like the producer, the worker writes work and transaction folders beside its output.
    await writeFile(
      workerPath,
      `import {mkdir,writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);const beside=dirname(outputPath);await mkdir(join(beside,'work-test-1'));await mkdir(join(beside,'.My cut.hf-transaction-1'));await writeFile(outputPath,'partial');await writeFile(join(beside,'..','worker.pid'),String(process.pid));console.log('CUTROOM_RENDER:'+JSON.stringify({type:'progress',progress:50,stage:'Capturing frames',stageProgress:{code:'capture',done:15,total:30}}));setInterval(()=>{},1000);`,
    );
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      workerPath,
      stopTimeoutMs: 40,
    });
    try {
      const state = workers.start(
        {
          project: { id: "test", dir: root },
          outputPath: join(root, "internal.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "standard",
          jobId: "test",
        },
        { filename: "My cut.mp4", directory: root, range },
      );
      await until(() => state.stage === "Capturing frames");
      expect(state.stageProgress).toEqual({
        code: "capture",
        done: 15,
        total: 30,
      });
      const pid = Number(await readFile(join(root, "worker.pid"), "utf8"));
      await state.cancel?.();
      expect(state.status).toBe("cancelled");
      expect(() => process.kill(pid, 0)).toThrow();
      expect((await readdir(root)).sort()).toEqual([
        "scratch",
        "worker.mjs",
        "worker.pid",
      ]);
      expect(await readdir(join(root, "scratch"))).toEqual([]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  });

test("a finished export moves into place and leaves no scratch beside it, even under a name FFmpeg refuses", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-done-"));
  const directory = join(root, "100% [done]");
  await mkdir(directory);
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {assertLiteralMediaInput} from ${JSON.stringify(import.meta.resolve("@hyperframes/parsers/literal-media-input"))};import {mkdir,writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);assertLiteralMediaInput(outputPath);await mkdir(join(dirname(outputPath),'work-test-1'));await writeFile(outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
  });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "My cut, 100% [final].mp4", directory, range: null },
    );
    await until(() => state.status !== "rendering");
    expect(state.status).toBe("complete");
    expect(state.sizeBytes).toBe(5);
    expect(state.stage).toBe("Finished");
    expect(
      await readFile(join(directory, "My cut, 100% [final].mp4"), "utf8"),
    ).toBe("video");
    expect(await readdir(directory)).toEqual(["My cut, 100% [final].mp4"]);
    expect((await readdir(root)).sort()).toEqual([
      "100% [done]",
      "internal.meta.json",
      "scratch",
      "worker.mjs",
    ]);
    expect(await readdir(join(root, "scratch"))).toEqual([]);
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("an export saved elsewhere finishes when the project's own renders folder cannot be written", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-elsewhere-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';let raw='';for await(const chunk of process.stdin)raw+=chunk;await writeFile(JSON.parse(raw).outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
  });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "deleted", "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Cut.mp4", directory: root, range: null },
    );
    await until(() => state.status !== "rendering");
    expect(state.error).toBeUndefined();
    expect(state.status).toBe("complete");
    expect(await readFile(join(root, "Cut.mp4"), "utf8")).toBe("video");
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

for (const ending of ["finish", "cancel"] as const)
  test(`a file that appears at the destination during an export is kept when it ${ending}s`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-export-replaced-"));
    const workerPath = join(root, "worker.mjs");
    // The worker finishes once the test lets it, after the destination has been taken.
    await writeFile(
      workerPath,
      `import {existsSync} from 'node:fs';import {writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);await writeFile(outputPath,'new render');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'progress',progress:50,stage:'Encoding'}));const go=join(dirname(outputPath),'..','go');while(!existsSync(go))await new Promise(r=>setTimeout(r,10));console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
    );
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      workerPath,
      stopTimeoutMs: 40,
    });
    const destination = join(root, "Keep.mp4");
    try {
      const state = workers.start(
        {
          project: { id: "test", dir: root },
          outputPath: join(root, "internal.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "standard",
          jobId: "test",
        },
        { filename: "Keep.mp4", directory: root, range: null },
      );
      await until(() => state.stage === "Encoding");
      await writeFile(destination, "older export");
      if (ending === "cancel") await state.cancel?.();
      else {
        await writeFile(join(root, "go"), "");
        await until(() => state.status !== "rendering");
        expect(state.status).toBe("failed");
        expect(state.error).toContain("appeared there during the export");
      }
      expect(await readFile(destination, "utf8")).toBe("older export");
      expect(
        (await readdir(root)).filter((name) => name.startsWith(".cutroom-")),
      ).toEqual([]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  });

test("a captions file that appears during the export is kept without publishing a partial set", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-sidecars-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';
     import {dirname,join} from 'node:path';
     let raw=''; for await (const chunk of process.stdin) raw+=chunk;
     const {outputPath}=JSON.parse(raw);
     await writeFile(outputPath,'render');
     await writeFile(join(dirname(outputPath),'..','Cut.srt'),'keep');
     console.log('CUTROOM_RENDER:{"type":"complete"}');`,
  );
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
  });
  try {
    const job = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      {
        filename: "Cut.mp4",
        directory: root,
        range: null,
        sidecars: [
          { filename: "Cut.chapters.txt", text: "0:00 Intro" },
          { filename: "Cut.srt", text: "new" },
        ],
      },
    );
    await until(() => job.status !== "rendering");
    expect(job.status).toBe("failed");
    expect(job.error).toContain("Cut.srt");
    expect(await readFile(join(root, "Cut.srt"), "utf8")).toBe("keep");
    expect((await readdir(root)).sort()).toEqual([
      "Cut.srt",
      "scratch",
      "worker.mjs",
    ]);
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelling after the export folder moved reports that its partial render remains", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-moved-"));
  const destination = join(root, "out");
  await mkdir(destination);
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);await writeFile(outputPath,'partial');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'progress',progress:50,stage:'Encoding'}));setInterval(()=>{},1000);`,
  );
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
    stopTimeoutMs: 40,
  });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Cut.mp4", directory: destination, range: null },
    );
    await until(() => state.stage === "Encoding");
    await rename(destination, join(root, "moved"));
    await mkdir(destination);
    await Promise.resolve(state.cancel?.()).catch(() => {});
    expect(state.status).toBe("failed");
    expect(state.error).toContain("moved during the export");
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("a cancel that arrives once the file is published leaves the export complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-late-cancel-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);await writeFile(outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  // Slow cleanup holds the job open after the file is linked into place.
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
    removeScratch: async (path) => {
      await Bun.sleep(300);
      await rm(path, { recursive: true, force: true });
    },
  });
  const destination = join(root, "Cut.mp4");
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Cut.mp4", directory: root, range: null },
    );
    await until(() => existsSync(destination));
    await state.cancel?.();
    expect(state.status).toBe("complete");
    expect(await readFile(destination, "utf8")).toBe("video");
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("a colliding output file is kept and the real error reaches the job", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-existing-"));
  const outputPath = join(root, "Keep.mp4");
  await writeFile(outputPath, "previous export");
  const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Keep.mp4", directory: root, range: null },
    );
    await until(() => state.status === "failed");
    expect(state.error).toContain("is already there");
    expect(await readFile(outputPath, "utf8")).toBe("previous export");
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("an export's frames and range work go to the configured scratch folder, not the system's temporary folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-scratch-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {mkdir,writeFile} from 'node:fs/promises';import {basename,dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath,scratchDir}=JSON.parse(raw);await mkdir(process.env.HYPERFRAMES_EXTRACT_CACHE_DIR,{recursive:true});await writeFile(join(process.env.HYPERFRAMES_EXTRACT_CACHE_DIR,'frame_00001.jpg'),'frame');await writeFile(join(dirname(dirname(outputPath)),'given.json'),JSON.stringify({scratchDir,frames:process.env.HYPERFRAMES_EXTRACT_CACHE_DIR}));await writeFile(outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  const scratchDir = join(root, "scratch");
  const workers = createRenderWorkers({ scratchDir, workerPath });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Cut.mp4", directory: root, range: { start: 0, end: 30 } },
    );
    await until(() => state.status !== "rendering");
    expect(state.status).toBe("complete");
    const given = z
      .object({ scratchDir: z.string(), frames: z.string() })
      .parse(JSON.parse(await readFile(join(root, "given.json"), "utf8")));
    expect(given.scratchDir).toStartWith(join(scratchDir, "render-"));
    expect(given.frames).toStartWith(given.scratchDir);
    expect(await readdir(scratchDir)).toEqual([]);
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("startup removes only PID-marked Cutroom scratch left by an exited server", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-sweep-"));
  const owner = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
  await owner.exited;
  try {
    const scratchDir = join(root, "scratch");
    const oldScratch = join(scratchDir, `render-${owner.pid}-abcdef`);
    const oldTemp = join(root, `cutroom-render-${owner.pid}-abcdef`);
    const cache = join(root, "frame-cache");
    const oversized = join(cache, "hfcache-v8-0123456789abcdef");
    const kept = [
      join(root, `cutroom-render-${process.pid}-abcdef`),
      join(root, "cutroom-render-abcdef"),
      join(root, `another-app-${owner.pid}-abcdef`),
      join(root, `hyperframes-extract-cache-${process.getuid?.() ?? "u"}`),
    ];
    for (const path of [oldScratch, oldTemp, ...kept]) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "keep"), "scratch");
    }
    await mkdir(oversized, { recursive: true });
    await writeFile(join(oversized, ".hf-complete"), "");
    await writeFile(join(oversized, "frame_00001.jpg"), "oversized frame");
    if (process.platform !== "win32") {
      const link = join(root, `cutroom-render-${owner.pid}-ghijkl`);
      await symlink(kept[0], link, "dir");
      kept.push(link);
    }
    const module = new URL(
      "../src/server/hyperframes/jobs.ts",
      import.meta.url,
    );
    const startup = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { createRenderWorkers } from ${JSON.stringify(module.href)};
const [scratchDir, dir] = process.argv.slice(1);
await createRenderWorkers({ scratchDir, frameCache: { dir, maxBytes: 4 } }).cancelAll();`,
        scratchDir,
        cache,
      ],
      {
        env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
        stderr: "inherit",
      },
    );
    expect(await startup.exited).toBe(0);
    expect(existsSync(oldScratch)).toBe(false);
    expect(existsSync(oldTemp)).toBe(false);
    expect(existsSync(oversized)).toBe(false);
    for (const path of kept)
      expect(await readFile(join(path, "keep"), "utf8")).toBe("scratch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an export sized beyond free memory fails with the reason before starting a worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-memory-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);await writeFile(join(dirname(dirname(outputPath)),'limits.json'),JSON.stringify({max:process.env.PRODUCER_MAX_WORKERS,min:process.env.PRODUCER_MIN_PARALLEL_FRAMES,cache:process.env.PRODUCER_FRAME_DATA_URI_CACHE_BYTES_MB}));await writeFile(outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  try {
    for (const freeMemory of [2 * 1024 ** 3, 16 * 1024 ** 3]) {
      const workers = createRenderWorkers({
        scratchDir: join(root, "scratch"),
        workerPath,
        freeMemory,
        workload: async () => ({ durationFrames: 300 }),
      });
      try {
        const state = workers.start(
          {
            project: { id: "test", dir: root },
            outputPath: join(root, "internal.mp4"),
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "standard",
            jobId: "test",
          },
          {
            filename: `Cut ${freeMemory}.mp4`,
            directory: root,
            range: { start: 0, end: 30 },
          },
        );
        await until(() => state.status !== "rendering");
        if (freeMemory < 16 * 1024 ** 3) {
          expect(state.status).toBe("failed");
          expect(state.error).toContain("GB of free memory");
          expect(existsSync(join(root, "limits.json"))).toBe(false);
        } else {
          expect(state.status).toBe("complete");
          // One browser for 30 frames, and no HyperFrames minimum that could raise it.
          const limits = z
            .object({ max: z.string(), min: z.string(), cache: z.string() })
            .parse(
              JSON.parse(await readFile(join(root, "limits.json"), "utf8")),
            );
          expect(limits.max).toBe("1");
          expect(Number(limits.min)).toBeGreaterThan(30);
          // 4K footage once filled 1.5 GB of extracted frames, whatever size the export was.
          expect(Number(limits.cache)).toBeLessThanOrEqual(512);
        }
      } finally {
        await workers.cancelAll();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only a four-CPU machine with default capture lifts HyperFrames' one-browser limit for long captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-cpus-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const {outputPath}=JSON.parse(raw);await writeFile(join(dirname(dirname(outputPath)),'limits.json'),JSON.stringify({max:process.env.PRODUCER_MAX_WORKERS,large:process.env.PRODUCER_LARGE_RENDER_THRESHOLD??null}));await writeFile(outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  const names = [
    "PRODUCER_LARGE_RENDER_THRESHOLD",
    "PRODUCER_BROWSER_GPU_MODE",
  ] as const;
  const handSet = names.map((name) => [name, process.env[name]] as const);
  const limits = async (
    cpus: number,
    env: Partial<Record<(typeof names)[number], string>> = {},
  ) => {
    for (const name of names) {
      const value = env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      workerPath,
      freeMemory: 16 * 1024 ** 3,
      cpus,
      workload: async () => ({ durationFrames: 1200 }),
    });
    try {
      const state = workers.start(
        {
          project: { id: "test", dir: root },
          outputPath: join(root, "internal.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "standard",
          jobId: "test",
        },
        {
          filename: `Cut ${cpus} ${Object.values(env).join(" ")}.mp4`,
          directory: root,
          range: { start: 0, end: 1200 },
        },
      );
      await until(() => state.status !== "rendering");
      expect(state.status).toBe("complete");
      return z
        .object({ max: z.string(), large: z.string().nullable() })
        .parse(JSON.parse(await readFile(join(root, "limits.json"), "utf8")));
    } finally {
      await workers.cancelAll();
    }
  };
  try {
    const four = await limits(4);
    const eight = await limits(8);
    expect(Number(four.large)).toBeGreaterThan(1200);
    expect(eight.large).toBeNull();
    // The memory plan's browser limit is the same either way.
    expect(four.max).toBe(eight.max);
    const threshold = await limits(4, {
      PRODUCER_LARGE_RENDER_THRESHOLD: "1000",
    });
    expect(threshold.large).toBe("1000");
    // A hand-chosen GPU can take HyperFrames' three-browser route once sizing allows two.
    const gpu = await limits(4, { PRODUCER_BROWSER_GPU_MODE: "hardware" });
    expect(gpu.large).toBeNull();
  } finally {
    for (const [name, value] of handSet) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("a timeline too big to capture still exports from its sources, and a fallback keeps the refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-export-direct-memory-"));
  const workerPath = join(root, "worker.mjs");
  await writeFile(
    workerPath,
    `import {writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';let raw='';for await(const chunk of process.stdin)raw+=chunk;const input=JSON.parse(raw);await writeFile(join(dirname(dirname(input.outputPath)),'input.json'),JSON.stringify({refusal:input.direct?.captureRefusal,segments:input.direct?.plan.segments.length,min:process.env.PRODUCER_MIN_PARALLEL_FRAMES??null}));await writeFile(input.outputPath,'video');console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
  );
  await writeFile(
    join(root, "index.html"),
    `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="0"><video id="v" src="v.mp4" muted data-start="0" data-duration="10" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video></main></body></html>`,
  );
  const workers = createRenderWorkers({
    scratchDir: join(root, "scratch"),
    workerPath,
    freeMemory: 2 * 1024 ** 3,
    workload: async () => ({ durationFrames: 300 }),
  });
  try {
    const state = workers.start(
      {
        project: { id: "test", dir: root },
        outputPath: join(root, "internal.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "test",
      },
      { filename: "Cut.mp4", directory: root, range: { start: 0, end: 30 } },
    );
    await until(() => state.status !== "rendering");
    expect(state.status).toBe("complete");
    const input = z
      .object({ refusal: z.string(), segments: z.number(), min: z.null() })
      .parse(JSON.parse(await readFile(join(root, "input.json"), "utf8")));
    expect(input.segments).toBe(1);
    expect(input.refusal).toContain("GB of free memory");
  } finally {
    await workers.cancelAll();
    await rm(root, { recursive: true, force: true });
  }
});

/** Another Cutroom's process, with an export's folder made in `directory`. */
async function exporterIn(directory: string) {
  const module = new URL(
    "../src/server/hyperframes/ownedDirectories.ts",
    import.meta.url,
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { createStaging } from ${JSON.stringify(module.href)};
console.log(await createStaging(process.argv[1]));
setInterval(() => {}, 1000);`,
      directory,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  let path = "";
  for await (const chunk of child.stdout) {
    path += new TextDecoder().decode(chunk);
    if (path.endsWith("\n")) break;
  }
  path = path.trim();
  await writeFile(join(path, "part.mp4"), "video");
  return {
    path,
    async stop() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

test("starting or exporting clears the folder of an export that ended with its Cutroom, never a running one's", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-staging-"));
  const folders = {
    dataDir: join(root, "data"),
    projectsDir: join(root, "projects"),
  };
  const first = await createApp(folders);
  const project = await first.projects.create({ name: "Interrupted" });
  await first.dispose();
  const renders = join(project.path, "renders");
  const elsewhere = join(root, "exports");
  await mkdir(renders);
  await mkdir(elsewhere);
  const running = await exporterIn(renders);
  try {
    const [, host, boot, rest] =
      /^\.cutroom-render-([\da-f]{8})-([\da-f]{8})-(.+)$/.exec(
        basename(running.path),
      )!;
    const flipped = (part: string) =>
      (part.startsWith("0") ? "1" : "0") + part.slice(1);
    const beforeRestart = `.cutroom-render-${host}-${flipped(boot!)}-${rest}`;
    const otherComputer = `.cutroom-render-${flipped(host!)}-${flipped(boot!)}-${rest}`;
    for (const name of [beforeRestart, otherComputer, "keep"])
      await mkdir(join(renders, name));
    await writeFile(join(renders, "finished.mp4"), "video");
    const ended = await exporterIn(renders);
    await ended.stop();
    const kept = [
      basename(running.path),
      otherComputer,
      "finished.mp4",
      "keep",
    ].sort();

    const restarted = await createApp(folders);
    await restarted.dispose();
    expect((await readdir(renders)).sort()).toEqual(kept);
    expect(await readdir(running.path)).toEqual(["part.mp4"]);

    // A folder outside the project is cleared by the next export into it.
    const abandoned = await exporterIn(elsewhere);
    await abandoned.stop();
    const workerPath = join(root, "worker.mjs");
    await writeFile(
      workerPath,
      `import {writeFile} from 'node:fs/promises';
      let raw='';for await (const chunk of process.stdin) raw+=chunk;
      await writeFile(JSON.parse(raw).outputPath,'video');
      console.log('CUTROOM_RENDER:'+JSON.stringify({type:'complete'}));`,
    );
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      workerPath,
    });
    try {
      const job = workers.start({
        project: { id: project.id, dir: project.path },
        outputPath: join(elsewhere, "cut.mp4"),
        format: "mp4",
        fps: { num: 30, den: 1 },
        quality: "standard",
        jobId: "next",
      });
      await until(() => job.status !== "rendering");
      expect(job.status).toBe("complete");
    } finally {
      await workers.cancelAll();
    }
    expect((await readdir(elsewhere)).sort()).toEqual([
      "cut.meta.json",
      "cut.mp4",
    ]);
  } finally {
    await running.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
