import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { createApp } from "../src/server/app";
import { browserExecutable } from "../src/server/hyperframes/render";
import { createRenderIndex } from "../src/server/hyperframes/renders";
import { matteSource } from "../src/server/matte/manifest";
import { createMediaService } from "../src/server/media/service";
import { copyName } from "../src/server/projects/duplicate";
import { onCopyQueue } from "../src/server/projects/mediaImport";
import { MatteStatusSchema } from "../src/shared/matte";
import {
  DuplicateJobSchema,
  ProjectSchema,
  SourceSchema,
} from "../src/shared/project";
import type { DuplicateJob, Project } from "../src/shared/project";
import { addStarterClips } from "./starter-clips";

const HistorySchema = z.object({
  entries: z.array(z.object({ id: z.string(), label: z.string() })),
});
const ErrorSchema = z.object({ error: z.string() });
const origin = "http://127.0.0.1:4317";

/** Whether a disk clones files; without clones a duplicate byte-copies large files. */
const clones = (base: string) => {
  const probe = mkdtempSync(join(base, "cutroom-clone-probe-"));
  try {
    writeFileSync(join(probe, "a"), "a");
    copyFileSync(
      join(probe, "a"),
      join(probe, "b"),
      constants.COPYFILE_FICLONE_FORCE,
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
};
// /var/tmp is a real disk (btrfs here, so clones); the temp folder is tmpfs here, with no clones.
const disks = [...new Set(["/var/tmp", tmpdir()])].map((base) => ({
  base,
  clones: clones(base),
}));

describe.each(disks)("on $base", ({ base, clones }) => {
  let root: string;
  let runtime: Awaited<ReturnType<typeof createApp>>;
  const start = () =>
    createApp({
      dataDir: join(root, "data"),
      projectsDir: join(root, "projects"),
    });
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    runtime.app.request(`${origin}/api/cutroom${path}`, {
      method,
      headers: { origin, "content-type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const history = async (project: Project) =>
    HistorySchema.parse(
      await (await request(`/projects/${project.id}/history`)).json(),
    ).entries;
  const editTitle = async (project: Project, text: string) => {
    const source = SourceSchema.parse(
      await (await request(`/projects/${project.id}/source`)).json(),
    );
    const content = source.content.replace(
      /(<div id="headline"[^>]*>)[^<]*/,
      `$1${text}`,
    );
    const saved = await request(`/projects/${project.id}/source`, "PUT", {
      content,
      expectedVersion: source.version,
    });
    expect(saved.status).toBe(200);
    return content;
  };
  const begin = async (project: Project) => {
    const started = await request(`/projects/${project.id}/duplicate`, "POST");
    expect(started.status).toBe(202);
    return DuplicateJobSchema.parse(await started.json());
  };
  const settle = async (job: DuplicateJob) => {
    while (["running", "cancelling"].includes(job.state.status)) {
      await Bun.sleep(5);
      job = DuplicateJobSchema.parse(
        await (await request(`/duplicates/${job.id}`)).json(),
      );
    }
    return job;
  };
  const duplicate = async (project: Project) => settle(await begin(project));
  const copyOf = async (job: DuplicateJob) => {
    expect(job.state).toEqual({ status: "done", progress: 1 });
    return ProjectSchema.parse(
      await (await request(`/projects/${job.projectId}`)).json(),
    );
  };
  const exists = (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );
  const staging = async () =>
    (await readdir(join(root, "projects"))).filter((name) =>
      name.startsWith(".cutroom-duplicate-"),
    );
  const listed = async () =>
    (await runtime.projects.list()).map(({ id }) => id);

  beforeEach(async () => {
    root = await mkdtemp(join(base, "cutroom-duplicate.test-"));
    runtime = await start();
  });

  afterEach(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  test("a copy starts its own history, and an edit and undo in it leave the original's alone", async () => {
    const original = await runtime.projects.create({ name: "Rough cut" });
    await addStarterClips(original);
    const edited = await editTitle(original, "First pass");
    const before = await history(original);
    expect(before.length).toBeGreaterThan(0);

    const copy = await copyOf(await duplicate(original));
    expect(copy.name).toBe("Rough cut copy");
    expect(dirname(copy.path)).toBe(dirname(original.path));
    expect(await readFile(join(copy.path, "index.html"), "utf8")).toBe(edited);
    expect(await history(copy)).toEqual([]);

    await editTitle(copy, "Experiment");
    expect(await history(copy)).toHaveLength(1);
    expect(
      (await request(`/projects/${copy.id}/history/undo`, "POST")).status,
    ).toBe(200);
    expect(await readFile(join(copy.path, "index.html"), "utf8")).toBe(edited);
    expect(await history(original)).toEqual(before);
    expect(await readFile(join(original.path, "index.html"), "utf8")).toBe(
      edited,
    );
  });

  test("the copy's files are its own: writing media in place in the copy leaves the original's bytes", async () => {
    const original = await runtime.projects.create({ name: "Footage" });
    await addStarterClips(original);
    const footage = crypto.getRandomValues(new Uint8Array(4 * 1024 * 1024));
    await writeFile(join(original.path, "assets/clip.mp4"), footage);
    const copy = await copyOf(await duplicate(original));
    const copied = join(copy.path, "assets/clip.mp4");
    expect(new Uint8Array(await readFile(copied))).toEqual(footage);
    const [source, target] = await Promise.all([
      stat(join(original.path, "assets/clip.mp4")),
      stat(copied),
    ]);
    expect(target.ino).not.toBe(source.ino);

    // What `ffmpeg -y` or an agent's write tool does to a file it rewrites.
    const file = await open(copied, "r+");
    await file.write(Buffer.from("rewritten in place"), 0, undefined, 0);
    await file.close();
    expect(
      new Uint8Array(await readFile(join(original.path, "assets/clip.mp4"))),
    ).toEqual(footage);
  });

  test("Media and a duplicate keep personal files in renders but not published outputs", async () => {
    const original = await runtime.projects.create({ name: "Output" });
    const folder = join(original.path, "renders");
    await mkdir(folder);
    const index = createRenderIndex();
    for (const file of [
      "recording.mp4",
      "finished.mp4",
      "replacement.mp4",
      "finished.srt",
    ]) {
      const path = join(folder, file);
      await writeFile(path, file);
      if (file !== "recording.mp4") await index.record(original, path);
    }
    await writeFile(join(folder, "replacement.mp4"), "new source");
    expect((await index.list(original)).map(({ path }) => path)).toEqual([
      join(folder, "finished.mp4"),
    ]);
    await expect(
      index.remove(original, join(folder, "recording.mp4")),
    ).rejects.toThrow();
    const listing = await runtime.app.request(
      `${origin}/api/projects/${original.id}`,
      { headers: { origin } },
    );
    const { files } = z
      .object({ files: z.array(z.string()) })
      .parse(await listing.json());
    expect(files.filter((file) => file.startsWith("renders/")).sort()).toEqual([
      "renders/recording.mp4",
      "renders/replacement.mp4",
    ]);
    const copy = await copyOf(await duplicate(original));
    expect((await readdir(join(copy.path, "renders"))).sort()).toEqual([
      "recording.mp4",
      "replacement.mp4",
    ]);
  });

  test("the copy keeps its notes and settings and leaves the original's history, outputs, cache and escaping links", async () => {
    const original = await runtime.projects.create({ name: "Sidecars" });
    await addStarterClips(original);
    const at = (path: string) => join(original.path, path);
    const write = async (path: string, content: string | Uint8Array) => {
      await mkdir(dirname(at(path)), { recursive: true });
      await writeFile(at(path), content);
    };
    const archive = crypto.getRandomValues(new Uint8Array(3 * 1024 * 1024));
    await write("assets/footage.zip", archive);
    await write(".cutroom/view.json", "{}\n");
    await write(".cutroom/ids.json", "{}\n");
    await write(".cutroom/attachments/note.png", "png");
    await write(
      ".cutroom/review.json",
      JSON.stringify({
        schemaVersion: 1,
        changes: [
          {
            composition: "index.html",
            clipId: "headline",
            signature: "x",
            noteIds: [],
          },
        ],
        items: [],
      }),
    );
    for (const left of [
      ".cutroom/review-ledger.json",
      ".cutroom/review.v1.json",
      ".cutroom/history-skips.json",
      ".cutroom/renders/Sidecars.mp4",
      ".cutroom/renders.json",
      ".cutroom/view.json.0b1c.tmp",
      ".cutroom/cache/proxy/proxy.mp4",
      "trash/old.mp4",
      ".thumbnails/index.jpg",
    ])
      await write(left, "the original's");
    await symlink("./footage.zip", at("assets/alias.zip"));
    // Resolves inside the original only through its folder's own name, so a
    // verbatim copy would point back at the original from the sibling copy.
    await symlink(
      `../../${basename(original.path)}/assets/footage.zip`,
      at("assets/through-parent.zip"),
    );
    await symlink("../.cutroom/renders/Sidecars.mp4", at("assets/render.mp4"));
    await symlink("/etc/hostname", at("assets/absolute.txt"));
    await symlink("../../outside.txt", at("assets/escape.txt"));
    // Each link alone stays inside; followed together they leave the project.
    await mkdir(at("p/q"), { recursive: true });
    await symlink("../..", at("p/q/s"));
    await symlink("p/q/s/..", at("t"));

    const copy = await copyOf(await duplicate(original));
    const copied = (path: string) => join(copy.path, path);
    for (const kept of [
      "cutroom.json",
      ".cutroom/view.json",
      ".cutroom/ids.json",
      ".cutroom/attachments/note.png",
      "assets/vendor/gsap.min.js",
    ])
      expect(await readFile(copied(kept), "utf8")).toBe(
        await readFile(at(kept), "utf8"),
      );
    expect(
      new Uint8Array(await readFile(copied("assets/footage.zip"))),
    ).toEqual(archive);
    expect(new Uint8Array(await readFile(copied("assets/alias.zip")))).toEqual(
      archive,
    );
    await expect(lstat(copied("assets/render.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readlink(copied("assets/alias.zip"))).toBe("footage.zip");
    expect(await readlink(copied("assets/through-parent.zip"))).toBe(
      "footage.zip",
    );
    await writeFile(copied("assets/through-parent.zip"), "the copy's");
    expect(new Uint8Array(await readFile(at("assets/footage.zip")))).toEqual(
      archive,
    );
    expect(await exists(copied("p/q/s"))).toBe(true);
    // Rows for the original's ledger stay behind with it.
    expect(
      JSON.parse(await readFile(copied(".cutroom/review.json"), "utf8")),
    ).toEqual({ schemaVersion: 1, items: [] });
    for (const left of [
      ".cutroom/review-ledger.json",
      ".cutroom/review.v1.json",
      ".cutroom/history-skips.json",
      ".cutroom/renders",
      ".cutroom/renders.json",
      ".cutroom/view.json.0b1c.tmp",
      ".cutroom/cache",
      "trash",
      ".thumbnails",
      "assets/absolute.txt",
      "assets/escape.txt",
      "t",
    ])
      expect(await exists(copied(left))).toBe(false);
    expect(await staging()).toEqual([]);
  });

  test.skipIf(!Bun.which("ffmpeg"))(
    "a duplicate can use the original's completed mattes without reviving stale ones",
    async () => {
      const original = await runtime.projects.create({ name: "Cutout" });
      const src = "assets/clip.mp4";
      const file = "mattes/clip.mp4";
      const path = join(original.path, src);
      await mkdir(join(original.path, "mattes"));
      expect(
        await Bun.spawn([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=white:s=64x64:r=30:d=1",
          "-pix_fmt",
          "yuv420p",
          path,
        ]).exited,
      ).toBe(0);
      const mask = await readFile(path);
      await writeFile(join(original.path, file), mask);
      const time = 1_700_000_000.123456;
      await utimes(path, time, time);
      const fingerprint = matteSource(src, await stat(path, { bigint: true }));
      const matte = {
        src,
        file,
        ...fingerprint,
        start: 0,
        rate: 30,
        count: 30,
        first: 0,
        frames: 15,
        model: "test",
        subject: true,
      };
      const manifest = "mattes/mattes.json";
      const text = JSON.stringify({
        version: 1,
        mattes: [
          matte,
          { ...matte, first: 15, revision: "earlier" },
          { ...matte, revision: undefined },
        ],
      });
      await writeFile(join(original.path, manifest), text);
      const ready = async (project: Project) =>
        MatteStatusSchema.parse(
          await (await request(`/projects/${project.id}/mattes`)).json(),
        ).mattes;
      expect(await ready(original)).toMatchObject([matte]);

      const copy = await copyOf(await duplicate(original));
      expect(await ready(copy)).toMatchObject([
        {
          ...matte,
          ...matteSource(
            src,
            await stat(join(copy.path, src), { bigint: true }),
          ),
        },
      ]);
      expect(await readFile(join(copy.path, file))).toEqual(mask);
      expect(await readFile(join(original.path, manifest), "utf8")).toBe(text);
    },
  );

  test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "a duplicate opens with the original waveform and pictures but rebuilds a strip missing a sheet",
    async () => {
      const original = await runtime.projects.create({ name: "Interview" });
      const file = "assets/take.mp4";
      expect(
        await Bun.spawn([
          ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
          "color=red:s=160x90:r=2:d=104",
          ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000:d=104"],
          ...["-c:v", "libx264", "-g", "4", join(original.path, file)],
        ]).exited,
      ).toBe(0);
      const media = createMediaService();
      try {
        const kinds = ["filmstrip", "thumbnail", "peaks"] as const;
        const [strip, thumbnail, peaks] = await Promise.all(
          kinds.map(async (kind) => {
            for (;;) {
              const result = await media.request(original, file, kind);
              if (result.state.status === "failed")
                throw new Error(result.state.error);
              if (result.artifact) return result;
              await Bun.sleep(20);
            }
          }),
        );
        const copy = await copyOf(await duplicate(original));
        const [copied, picture, wave] = await Promise.all(
          kinds.map((kind) => media.request(copy, file, kind)),
        );
        expect(copied.artifact).toBeDefined();
        expect(copied.metadata?.sheets).toHaveLength(2);
        expect(await readFile(picture.artifact!)).toEqual(
          await readFile(thumbnail.artifact!),
        );
        expect(await readFile(wave.artifact!)).toEqual(
          await readFile(peaks.artifact!),
        );
        const last = (await media.sprite(original, strip.key, 1))!;
        const saved = (await media.sprite(copy, copied.key, 1))!;
        expect(await readFile(saved)).toEqual(await readFile(last));
        await rm(last);
        const missing = await copyOf(await duplicate(original));
        expect(
          (await media.request(missing, file, "filmstrip")).artifact,
        ).toBeUndefined();
        expect(await exists(saved)).toBe(true);
      } finally {
        await media.dispose();
      }
    },
    30_000,
  );

  test.skipIf(!Bun.which("ffmpeg"))(
    "a duplicate plays from copies of the original's finished editing proxy and picture index, leaves stale ones behind, and makes its own for footage replaced in it",
    async () => {
      const original = await runtime.projects.create({ name: "Proxies" });
      // ProRes is a codec no browser decodes, so each video gets an editing proxy.
      const make = async (project: Project, path: string, colour: string) =>
        expect(
          await Bun.spawn([
            ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i"],
            `color=${colour}:s=128x72:r=30:d=1`,
            ...["-c:v", "prores_ks", join(project.path, path)],
          ]).exited,
        ).toBe(0);
      const proxy = (project: Project, path: string) =>
        request(`/projects/${project.id}/media/proxy?path=${path}`);
      const played = async (project: Project, path: string) => {
        for (;;) {
          const response = await proxy(project, path);
          if (response.status !== 202) {
            expect(response.status).toBe(200);
            return new Uint8Array(await response.arrayBuffer());
          }
          await Bun.sleep(50);
        }
      };
      /** The colour of a proxy's first picture. */
      const colour = async (bytes: Uint8Array) => {
        const file = join(root, `${crypto.randomUUID()}.mp4`);
        await writeFile(file, bytes);
        const decode = Bun.spawn(
          [
            ...["ffmpeg", "-v", "error", "-i", file, "-frames:v", "1"],
            ...["-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
          ],
          { stdout: "pipe" },
        );
        const [red = 0, green = 0] = new Uint8Array(
          await new Response(decode.stdout).arrayBuffer(),
        );
        return red > green ? "red" : "green";
      };
      const kept = "assets/kept.mov";
      const changed = "assets/changed.mov";
      await make(original, kept, "red");
      await make(original, changed, "red");
      await played(original, kept);
      await played(original, changed);
      // Its proxy and index are of the bytes it had, not the ones the copy gets.
      await make(original, changed, "green");
      const cached = async (project: Project) =>
        (
          await readdir(join(project.path, ".cutroom/cache"), {
            recursive: true,
          })
        ).map((name) => join(project.path, ".cutroom/cache", name));
      const indexes = async (project: Project) =>
        (await cached(project)).filter((path) =>
          path.endsWith("picture-index.json"),
        );

      const copy = await copyOf(await duplicate(original));
      expect(await indexes(copy)).toHaveLength(1);
      const carried = await proxy(copy, kept);
      expect(carried.status).toBe(200);
      const originalProxy = await played(original, kept);
      expect(new Uint8Array(await carried.arrayBuffer())).toEqual(
        originalProxy,
      );
      expect(
        (await request(`/projects/${copy.id}/media/frames?path=${kept}`))
          .status,
      ).toBe(200);
      expect(await indexes(copy)).toHaveLength(1);
      // Copied, never linked: rewriting the copy's cache cannot reach the original's.
      for (const path of await cached(copy)) {
        const info = await lstat(path);
        if (info.isFile()) expect(info.nlink).toBe(1);
      }
      expect((await proxy(copy, changed)).status).toBe(202);

      await make(copy, kept, "green");
      expect(await colour(await played(copy, kept))).toBe("green");
      expect(await played(original, kept)).toEqual(originalProxy);
      expect(await colour(originalProxy)).toBe("red");
    },
    60_000,
  );

  test("copies are named after the original and never take a name in use", async () => {
    const original = await runtime.projects.create({ name: "Promo" });
    await addStarterClips(original);
    const first = await copyOf(await duplicate(original));
    const second = await copyOf(await duplicate(original));
    const ofCopy = await copyOf(await duplicate(first));
    expect([first.name, second.name, ofCopy.name]).toEqual([
      "Promo copy",
      "Promo copy 2",
      "Promo copy copy",
    ]);
    expect(new Set([first.path, second.path, ofCopy.path]).size).toBe(3);
    expect(copyName("x".repeat(120), [])).toBe(`${"x".repeat(115)} copy`);
  });

  test("an agent duplicates only the project its turn runs in, sees only its own jobs, and cannot cancel", async () => {
    const own = await runtime.projects.create({ name: "Agent's" });
    await addStarterClips(own);
    const other = await runtime.projects.create({ name: "Someone else's" });
    await addStarterClips(other);
    const theirs = await duplicate(other);
    await runtime.review.beginTurn(own, {
      kind: "message",
      id: "turn",
      token: "agent-token",
    });
    const agent = { "x-cutroom-agent": "agent-token" };
    expect(
      (
        await request(
          `/projects/${other.id}/duplicate`,
          "POST",
          undefined,
          agent,
        )
      ).status,
    ).toBe(409);
    const started = await request(
      `/projects/${own.id}/duplicate`,
      "POST",
      undefined,
      agent,
    );
    expect(started.status).toBe(202);
    const mine = await settle(DuplicateJobSchema.parse(await started.json()));
    const seen = z
      .object({ jobs: z.array(DuplicateJobSchema) })
      .parse(
        await (await request("/duplicates", "GET", undefined, agent)).json(),
      );
    expect(seen.jobs.map(({ id }) => id)).toEqual([mine.id]);
    expect(
      (await request(`/duplicates/${theirs.id}`, "GET", undefined, agent))
        .status,
    ).toBe(404);
    expect(
      (await request(`/duplicates/${mine.id}/cancel`, "POST", undefined, agent))
        .status,
    ).toBe(403);
  });

  test("a duplicate cannot publish a replacement that arrived during the checkpoint", async () => {
    const original = await runtime.projects.create({ name: "Original" });
    const ledger = await runtime.projects.history(original);
    const checkpoint = ledger.checkpoint;
    ledger.checkpoint = async (...args) => {
      ledger.checkpoint = checkpoint;
      const result = await checkpoint(...args);
      await rename(original.path, join(root, "moved"));
      await mkdir(original.path);
      await writeFile(join(original.path, "index.html"), "different project");
      return result;
    };

    const response = await request(
      `/projects/${original.id}/duplicate`,
      "POST",
    );
    expect(response.status).toBe(409);
    expect(await listed()).toEqual([original.id]);
    expect(await staging()).toEqual([]);
  });

  test("a same-size, same-mtime rewrite before copying fails the duplicate and leaves nothing behind", async () => {
    const original = await runtime.projects.create({ name: "Changing" });
    await addStarterClips(original);
    const big = join(original.path, "assets/take.mov");
    const bytes = new Uint8Array(2 * 1024 * 1024);
    const time = new Date("2026-01-05T00:00:00Z");
    await writeFile(big, bytes);
    await utimes(big, time, time);
    // Hold the copy queue so the change lands between the snapshot and the copy.
    const gate = Promise.withResolvers<void>();
    const held = onCopyQueue(() => gate.promise);
    const job = await begin(original);
    bytes[0] = 1;
    await writeFile(big, bytes);
    await utimes(big, time, time);
    gate.resolve();
    await held;
    const failed = await settle(job);
    expect(failed.state.status).toBe("failed");
    expect(failed.state).toMatchObject({
      error:
        "assets/take.mov changed while the project was being copied. Try again.",
    });
    expect(await listed()).toEqual([original.id]);
    expect(await staging()).toEqual([]);
  });

  test("a file name that is not UTF-8 is refused by name, without a server path", async () => {
    const original = await runtime.projects.create({ name: "Bytes" });
    await addStarterClips(original);
    writeFileSync(
      Buffer.concat([
        Buffer.from(join(original.path, "assets/take")),
        Buffer.from([0xff, 0x2e, 0x6d, 0x70, 0x34]),
      ]),
      "x",
    );
    const refused = await request(`/projects/${original.id}/duplicate`, "POST");
    expect(refused.status).toBe(422);
    const { error } = ErrorSchema.parse(await refused.json());
    expect(error).toStartWith('"assets/take');
    expect(error).toContain("not valid UTF-8");
    expect(error).not.toContain("/proc/");
    expect(await staging()).toEqual([]);
  });

  test("a queued duplicate cleans up on cancel while another copy is still running", async () => {
    const original = await runtime.projects.create({ name: "Cancelled copy" });
    await addStarterClips(original);
    await Promise.all(
      Array.from({ length: 192 }, (_, index) =>
        writeFile(
          join(original.path, "assets", `asset-${index}.txt`),
          "original",
        ),
      ),
    );
    const gate = Promise.withResolvers<void>();
    const held = onCopyQueue(() => gate.promise);
    try {
      const job = await begin(original);
      const [folder] = await staging();
      if (!folder) throw new Error("The duplicate has no staging folder");
      const stagedPath = join(root, "projects", folder);
      const jobPath = `/duplicates/${job.id}`;
      const response = await request(`${jobPath}/cancel`, "POST");
      expect(response.status).toBe(200);
      let current = DuplicateJobSchema.parse(await response.json());
      expect(current.state.status).toBe("cancelling");
      expect(existsSync(stagedPath)).toBe(true);

      const deadline = AbortSignal.timeout(2_000);
      while (current.state.status === "cancelling") {
        deadline.throwIfAborted();
        await Bun.sleep(5);
        current = DuplicateJobSchema.parse(
          await (await request(jobPath)).json(),
        );
      }
      expect(current.state.status).toBe("cancelled");
      expect(existsSync(stagedPath)).toBe(false);
      expect(await listed()).toEqual([original.id]);
      expect((await begin(original)).name).toBe("Cancelled copy copy");
    } finally {
      gate.resolve();
      await held;
    }
  });

  test.skipIf(clones)(
    "without clones, large files are byte-copied with progress, and Cancel mid-copy removes the copy",
    async () => {
      const original = await runtime.projects.create({ name: "Big" });
      await addStarterClips(original);
      const footage = join(original.path, "assets/footage.mp4");
      await writeFile(footage, new Uint8Array(256 * 1024 * 1024).fill(7));
      let job = await begin(original);
      while (!(job.state.progress > 0 && job.state.progress < 1)) {
        expect(job.state.status).toBe("running");
        await Bun.sleep(1);
        job = DuplicateJobSchema.parse(
          await (await request(`/duplicates/${job.id}`)).json(),
        );
      }
      expect(
        (await request(`/duplicates/${job.id}/cancel`, "POST")).status,
      ).toBe(200);
      expect((await settle(job)).state.status).toBe("cancelled");
      expect(await staging()).toEqual([]);
      expect(await listed()).toEqual([original.id]);

      const copy = await copyOf(await duplicate(original));
      const [source, target] = await Promise.all([
        stat(footage),
        stat(join(copy.path, "assets/footage.mp4")),
      ]);
      expect(target.ino).not.toBe(source.ino);
      expect(target.size).toBe(source.size);
    },
    60_000,
  );

  test("a duplicate killed mid-copy leaves nothing on the list, and the next start removes only its abandoned staging folder", async () => {
    const original = await runtime.projects.create({ name: "Crash" });
    await addStarterClips(original);
    await runtime.dispose();

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { createApp } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/app.ts"))});
        const { onCopyQueue } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/projects/mediaImport.ts"))});
        const runtime = await createApp(${JSON.stringify({ dataDir: join(root, "data"), projectsDir: join(root, "projects") })});
        // Hold the copy queue so the duplicate cannot finish before it is killed.
        onCopyQueue(() => new Promise(() => {}));
        const response = await runtime.app.request(${JSON.stringify(`${origin}/api/cutroom/projects/${original.id}/duplicate`)}, { method: "POST", headers: { origin: ${JSON.stringify(origin)} } });
        console.log(response.status);
        await new Promise(() => {});`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const parent = join(root, "projects");
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("202");
    child.kill("SIGKILL");
    await child.exited;
    const [crashed] = await staging();
    expect(crashed).toMatch(new RegExp(`^\\.cutroom-duplicate-${child.pid}-`));

    const old = new Date(Date.now() - 11 * 60 * 1000);
    const marker = (pid: number, host = hostname()) =>
      JSON.stringify({ host, boot: null, pid });
    const kept: string[] = [];
    // Folders the sweep must leave: each fails one of its checks.
    const make = async (
      suffix: string,
      contents: (folder: string) => Promise<void>,
    ) => {
      const name = `.cutroom-duplicate-${child.pid}-00000000-0000-4000-8000-${suffix}`;
      await contents(join(parent, name));
      kept.push(name);
    };
    const marked = async (folder: string, text: string, age = old) => {
      await mkdir(folder);
      await writeFile(join(folder, ".cutroom-duplicate"), text);
      await utimes(join(folder, ".cutroom-duplicate"), age, age);
    };
    await make("000000000001", (folder) => mkdir(folder));
    await make("000000000002", (folder) =>
      marked(folder, marker(child.pid), new Date()),
    );
    await make("000000000003", (folder) =>
      marked(folder, marker(child.pid, "another-machine")),
    );
    await make("000000000004", async (folder) => {
      await mkdir(folder);
      await writeFile(join(root, "elsewhere"), marker(child.pid));
      await utimes(join(root, "elsewhere"), old, old);
      await symlink(
        join(root, "elsewhere"),
        join(folder, ".cutroom-duplicate"),
      );
    });
    await make("000000000005", async (folder) => {
      await marked(join(root, "real"), marker(child.pid));
      await symlink(join(root, "real"), folder);
    });
    const live = `.cutroom-duplicate-${process.pid}-00000000-0000-4000-8000-000000000006`;
    await marked(join(parent, live), marker(process.pid));
    kept.push(live);
    await utimes(join(parent, crashed!, ".cutroom-duplicate"), old, old);

    runtime = await start();
    expect(await listed()).toEqual([original.id]);
    expect((await staging()).toSorted()).toEqual(kept.toSorted());
    expect(await exists(join(root, "real", ".cutroom-duplicate"))).toBe(true);
  }, 60_000);

  test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
    "a project cannot be duplicated while it exports",
    async () => {
      expect((await runtime.activeWork()).exporting).toBe(false);
      const project = await runtime.projects.create({ name: "Exporting" });
      await addStarterClips(project);
      const started = await runtime.app.request(
        `${origin}/api/projects/${project.id}/render`,
        {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({
            format: "mp4",
            quality: "draft",
            fps: "30",
            cutroom: {
              filename: "Exporting.mp4",
              directory: root,
              range: null,
            },
          }),
        },
      );
      expect(started.status).toBe(200);
      expect((await runtime.activeWork()).exporting).toBe(true);
      const { jobId } = z
        .object({ jobId: z.string() })
        .parse(await started.json());
      const refused = await request(
        `/projects/${project.id}/duplicate`,
        "POST",
      );
      expect(refused.status).toBe(409);
      expect(ErrorSchema.parse(await refused.json()).error).toContain(
        "then duplicate it",
      );
      await runtime.app.request(`${origin}/api/render/${jobId}/cancel`, {
        method: "POST",
        headers: { origin },
      });
    },
    60_000,
  );
});
