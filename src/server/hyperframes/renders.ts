import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import type { Stats } from "node:fs";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { writeFileAtomically } from "../atomicWrite";
import { isMissing, projectStatePath } from "../projects/path";
import { HttpError } from "../../shared/errors";
import type { Project } from "../../shared/project";
import { ExportFormatSchema, ExportJobSchema } from "../../shared/export";
import type { RenderFile } from "../../shared/export";

const INDEX = ".cutroom/renders.json";
const LEGACY_DIRECTORY = ".cutroom/renders";
const RENDER = /\.(mp4|mov|webm|gif|wav)$/i;
const LAYER = /^V\d+(?:-\d+)?\.mov$/;

const Receipt = z.object({
  expiry: z.number(),
  job: ExportJobSchema.extend({
    status: z.enum(["complete", "failed", "cancelled"]),
    finishedAt: z.number(),
  }),
});

/** A server update can land between the final export and its agent's next poll. */
export function createExportReceipts(dataDir: string) {
  const path = join(dataDir, "recent-exports.json");
  const receipts = new Map<string, z.infer<typeof Receipt>>();
  const write = async () => {
    for (const [id, { expiry }] of receipts)
      if (Date.now() > expiry) receipts.delete(id);
    if (receipts.size)
      await writeFileAtomically(
        path,
        JSON.stringify([...receipts.values()]),
        0o600,
      );
    else
      await unlink(path).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
  };
  let pending = readFile(path, "utf8")
    .then(async (contents) => {
      const saved = Receipt.array().parse(JSON.parse(contents));
      for (const receipt of saved) receipts.set(receipt.job.jobId, receipt);
      if (saved.some(({ expiry }) => Date.now() > expiry)) await write();
    })
    .catch((error: unknown) => {
      if (!isMissing(error))
        console.warn("Could not restore recent exports:", error);
    });
  return {
    save(job: z.infer<typeof ExportJobSchema>, expiry: number) {
      pending = pending
        .then(async () => {
          receipts.set(job.jobId, Receipt.parse({ job, expiry }));
          await write();
        })
        .catch((error: unknown) =>
          console.warn("Could not save the export receipt:", error),
        );
    },
    async find(match: (job: z.infer<typeof ExportJobSchema>) => boolean) {
      await pending;
      // A video's checks can finish after a newer export has already saved.
      let latest: z.infer<typeof Receipt>["job"] | undefined;
      for (const { job, expiry } of receipts.values())
        if (
          Date.now() <= expiry &&
          match(job) &&
          (!latest || job.startedAt >= latest.startedAt)
        )
          latest = job;
      return latest;
    },
    async close() {
      await pending;
      if ([...receipts.values()].some(({ expiry }) => Date.now() > expiry))
        await write().catch((error: unknown) =>
          console.warn("Could not clear expired export receipts:", error),
        );
    },
  };
}

/** What a published file looked like, so a file replaced or edited since is no longer Cutroom's. */
const IdentitySchema = z.object({
  path: z.string(),
  dev: z.number(),
  ino: z.number(),
  size: z.number(),
  mtimeMs: z.number(),
  companion: z.literal(true).optional(),
});
const IndexSchema = z.object({ renders: z.array(IdentitySchema) });
type Identity = z.infer<typeof IdentitySchema>;

const identity = (path: string, info: Stats): Identity => ({
  path,
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeMs: info.mtimeMs,
});
type RenderStats = Omit<Identity, "path">;
export const sameRender = (a: RenderStats, b: RenderStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs;
const fileAt = (path: string) =>
  lstat(path).then(
    (info) => (info.isFile() ? info : undefined),
    (error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    },
  );

function storedPath(root: string, path: string) {
  const name = relative(root, path);
  return isAbsolute(name) || name === ".." || name.startsWith(`..${sep}`)
    ? path
    : name.split(sep).join("/");
}

const readIndex = async (project: Pick<Project, "path">) => {
  const path = await projectStatePath(project, INDEX, true);
  const raw = await readFile(path, "utf8").catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  const renders = raw ? IndexSchema.parse(JSON.parse(raw)).renders : [];
  for (const render of renders) {
    if (isAbsolute(render.path)) continue;
    const absolute = join(project.path, render.path);
    if (storedPath(project.path, absolute) !== render.path)
      throw new Error("Invalid project export path.");
    render.path = absolute;
  }
  return { path, renders };
};

export async function projectOutputs(
  project: Pick<Project, "path">,
  only?: string,
) {
  const { renders } = await readIndex(project).catch((error: unknown) => {
    console.warn("Could not identify the project's exports:", error);
    return { renders: [] };
  });
  const outputs = new Set<string>();
  await Promise.all(
    renders.map(async (render) => {
      const path = storedPath(project.path, render.path);
      if (!path.startsWith("renders/") || (only && path !== only)) return;
      const info = await fileAt(render.path);
      if (info && sameRender(info, render)) outputs.add(path);
    }),
  );
  return outputs;
}

async function packageBytes(folder: string): Promise<number> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    },
  );
  let bytes = 0;
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) bytes += await packageBytes(path);
    if (entry.isFile()) bytes += (await fileAt(path))?.size ?? 0;
  }
  return bytes;
}

/**
 * The renders Cutroom made for each project: every export in the project's own `.cutroom/renders`,
 * and the ones published to other folders, which `.cutroom/renders.json` records.
 */
export function createRenderIndex() {
  /** Index writes per project, in order. */
  const queues = new Map<string, Promise<unknown>>();
  const queued = <T>(
    project: Pick<Project, "path">,
    task: () => Promise<T>,
  ) => {
    const next = (queues.get(project.path) ?? Promise.resolve()).then(
      task,
      task,
    );
    queues.set(
      project.path,
      next.catch(() => {}),
    );
    return next;
  };
  const writeIndex = async (
    root: string,
    path: string,
    entries: Identity[],
  ) => {
    const renders = entries.map((render) => ({
      ...render,
      path: storedPath(root, render.path),
    }));
    await mkdirWithinProjectAsync(root, dirname(path));
    await writeFileAtomically(
      path,
      `${JSON.stringify({ renders }, null, 2)}\n`,
      0o600,
    );
  };

  async function list(project: Pick<Project, "path">): Promise<RenderFile[]> {
    const directory = await projectStatePath(project, LEGACY_DIRECTORY, true);
    const names = await readdir(directory).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const inFolder = await Promise.all(
      names
        .filter((name) => RENDER.test(name))
        .map(async (name) => {
          const path = join(directory, name);
          const info = await fileAt(path);
          return info && { path, info };
        }),
    );
    const { renders } = await readIndex(project);
    const elsewhere = await Promise.all(
      renders
        .filter(
          (render) => !render.companion && dirname(render.path) !== directory,
        )
        .map(async (render) => {
          const info = await fileAt(render.path);
          return info && sameRender(info, render)
            ? { path: render.path, info }
            : undefined;
        }),
    );
    const listed = await Promise.all(
      [...inFolder, ...elsewhere]
        .filter((render) => render !== undefined)
        .map(async ({ path, info }): Promise<RenderFile | undefined> => {
          const folder = dirname(path);
          const modifiedAt = info.mtimeMs;
          if (extname(path) === ".fcpxml")
            return {
              path: folder,
              format: "resolve",
              sizeBytes: await packageBytes(folder),
              modifiedAt,
            };
          if (
            basename(folder) === "Layers" &&
            LAYER.test(basename(path)) &&
            (await fileAt(join(dirname(folder), "Summary.txt")))
          )
            return undefined;
          return {
            path,
            format: ExportFormatSchema.parse(
              extname(path).slice(1).toLowerCase(),
            ),
            sizeBytes: info.size,
            modifiedAt,
          };
        }),
    );
    return listed
      .filter((render) => render !== undefined)
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  return {
    list,
    record: (project: Pick<Project, "path">, path: string, staged = path) =>
      queued(project, async () => {
        const info = await fileAt(staged);
        if (!info) return;
        const index = await readIndex(project);
        const main = identity(path, info);
        const additions: Identity[] = [main];
        if (extname(path) === ".fcpxml") {
          const folder = dirname(staged);
          for (const file of await readdir(folder, {
            recursive: true,
            withFileTypes: true,
          })) {
            if (!file.isFile()) continue;
            const name = join(file.parentPath, file.name);
            if (name === staged) continue;
            const stats = await fileAt(name);
            if (stats)
              additions.push({
                ...identity(join(dirname(path), relative(folder, name)), stats),
                companion: true,
              });
          }
        } else if (!RENDER.test(path)) {
          main.companion = true;
        }
        const replaced = new Set(additions.map(({ path }) => path));
        await writeIndex(project.path, index.path, [
          ...index.renders.filter((render) => !replaced.has(render.path)),
          ...additions,
        ]);
      }),
    /** Deletes a listed render. Anything else, including a file changed since, is refused. */
    remove: (project: Pick<Project, "path">, path: string) =>
      queued(project, async () => {
        const render = (await list(project)).find((item) => item.path === path);
        if (!render)
          throw new HttpError(
            404,
            "That file is not one of this project's renders, or it changed since Cutroom wrote it.",
          );
        if (render.format === "resolve")
          throw new HttpError(409, "Remove the package in your file manager.");
        await unlink(path);
        const index = await readIndex(project);
        const kept = index.renders.filter((render) => render.path !== path);
        if (kept.length !== index.renders.length)
          await writeIndex(project.path, index.path, kept);
      }),
  };
}
