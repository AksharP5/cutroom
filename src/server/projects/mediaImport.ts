import { atomicTempPath } from "@hyperframes/core/atomic-file";
import type { HistoryWho } from "../history/historyLog";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  readdir,
  rename,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { z } from "zod";
import {
  hasCode,
  openImportSource,
  pinnedDirectory,
  sourceIdentity,
} from "../../local/mediaImport";
import type {
  ImportSourcesSchema,
  MediaImportProgress,
} from "../../local/mediaImport";
import { HttpError } from "../../shared/errors";
import { importedName } from "../../shared/media";
import type { MediaImportResult } from "../../shared/media";
import type { Project } from "../../shared/project";
import { conversion, soundToFlac } from "../media/convert";
import { heicToJpeg } from "../media/heic";
import { pooled } from "../pooled";
import { SerialQueue } from "../serialQueue";
import { mediaRefusal } from "../timeline/media";
import { projectStatePath, unavailableProjectFile } from "./path";
import type { ReviewService } from "./review";
import type { ProjectStore } from "./store";

const cannotLink = (error: unknown) =>
  hasCode(
    error,
    "EXDEV",
    "EPERM",
    "EACCES",
    "EMLINK",
    "EOPNOTSUPP",
    "ENOTSUP",
    "ENOSYS",
  );

export async function tryCloneFile(from: string, to: string) {
  try {
    await copyFile(
      from,
      to,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE,
    );
    return true;
  } catch (error) {
    if (
      hasCode(
        error,
        "EXDEV",
        "EOPNOTSUPP",
        "ENOTSUP",
        "ENOSYS",
        "EINVAL",
        "ENOTTY",
      )
    )
      return false;
    throw error;
  }
}

const discard = (path: string) =>
  unlink(path).catch((error: unknown) => {
    if (!hasCode(error, "ENOENT")) throw error;
  });

type StagedMedia = {
  source: z.infer<typeof ImportSourcesSchema>["sources"][number];
  name: string;
  temp: string;
  copyBytes: bigint;
  ready: boolean;
};

const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const stagedName =
  /^\.import-(?:([1-9]\d*)-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.hf[0-9a-f]{6}\.tmp$/;

export async function sweepMediaImports(project: Pick<Project, "path">) {
  try {
    const assets = await projectStatePath(project, "assets");
    const directory = await open(assets, directoryFlags);
    try {
      const pinned = pinnedDirectory(assets, directory.fd);
      if ((await realpath(pinned)) !== assets) return;
      for (const entry of await readdir(pinned, { withFileTypes: true })) {
        const match = stagedName.exec(entry.name);
        if (!entry.isFile() || !match) continue;
        if (match[1]) {
          const pid = Number(match[1]);
          if (pid > 2_147_483_647) continue;
          try {
            process.kill(pid, 0);
            continue;
          } catch (error) {
            if (!hasCode(error, "ESRCH")) continue;
          }
        }
        await discard(join(pinned, entry.name));
      }
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (!unavailableProjectFile(error))
      console.warn(
        `Could not clean up interrupted media imports in ${project.path}:`,
        error,
      );
  }
}

// Copies across all projects share a disk-space check. Hard links can still land immediately.
const copyQueue = new SerialQueue();

export async function onCopyQueue<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const turn = copyQueue.reserve();
  try {
    await turn.wait(signal);
    signal?.throwIfAborted();
    return await run();
  } finally {
    turn.release();
  }
}

export async function importMedia(
  store: ProjectStore,
  reviews: ReviewService,
  project: Project,
  { sources }: z.infer<typeof ImportSourcesSchema>,
  options: {
    signal: AbortSignal;
    progress?: (event: MediaImportProgress) => Promise<unknown> | void;
    agentToken?: string;
    who?: HistoryWho;
    accepts?: Parameters<typeof openImportSource>[2];
  },
): Promise<MediaImportResult> {
  const { signal } = options;
  signal.throwIfAborted();
  const checked = await pooled(sources, async (source) => {
    signal.throwIfAborted();
    const { file, name, canonical } = await openImportSource(
      source.path,
      source.identity,
      options.accepts,
    );
    await file.close();
    const reason =
      options.accepts || conversion(name) === "photo"
        ? undefined
        : await mediaRefusal(canonical);
    return { source, name, reason };
  });
  const refused: NonNullable<MediaImportResult["invalid"]> = checked.flatMap(
    ({ name, reason }) => (reason ? { name, reason } : []),
  );
  const invalid = () => (refused.length ? { invalid: refused } : {});
  const readable = checked.filter(({ reason }) => !reason);
  if (!readable.length) return { files: [], ...invalid() };
  signal.throwIfAborted();
  const assets = await projectStatePath(project, "assets", true);
  await mkdir(assets).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
  });
  const directory = await open(assets, directoryFlags);
  // Keep writes and cleanup on the directory we checked, even if it is replaced mid-copy.
  const pinned = pinnedDirectory(assets, directory.fd);
  const staged: StagedMedia[] = [];
  try {
    if ((await realpath(pinned)) !== assets)
      throw new HttpError(403, "The project's assets folder changed.");
    const { dev } = await directory.stat({ bigint: true });
    const roots = store.registered().map(({ path }) => path + sep);
    for (const { source } of readable) {
      signal.throwIfAborted();
      const original = await openImportSource(
        source.path,
        source.identity,
        options.accepts,
      );
      const temp = atomicTempPath(
        join(pinned, `.import-${process.pid}-${randomUUID()}`),
      );
      const name = importedName(original.name);
      const convert = conversion(original.name);
      try {
        if (convert === "sound") {
          staged.push({ source, name, temp, copyBytes: 0n, ready: true });
          // FFmpeg runs in another process, where "self" would be its own.
          const output = temp.replace(
            /^\/proc\/self\//,
            `/proc/${process.pid}/`,
          );
          const reason = await soundToFlac(original.canonical, output, signal);
          if (reason) {
            staged.pop();
            await discard(temp);
            refused.push({ name: original.name, reason });
            continue;
          }
          if (
            sourceIdentity(await original.file.stat({ bigint: true })) !==
            original.identity
          )
            throw new HttpError(
              409,
              `${original.name} changed before it could be imported.`,
            );
          await chmod(temp, Number(original.info.mode & 0o777n));
          continue;
        }
        if (convert === "photo") {
          const photo = await heicToJpeg(await original.file.readFile());
          if ("reason" in photo) {
            refused.push({ name: original.name, reason: photo.reason });
            continue;
          }
          staged.push({
            source,
            name,
            temp,
            copyBytes: 0n,
            ready: true,
          });
          await writeFile(temp, photo.jpeg, {
            flag: "wx",
            mode: Number(original.info.mode & 0o777n),
          });
          continue;
        }
        // An extra hard link changes ctime, invalidating another cut's previews and queued exports.
        const local = dev === original.info.dev;
        const linked =
          local &&
          original.info.nlink === 1n &&
          !roots.some((root) => original.canonical.startsWith(root)) &&
          (await link(original.canonical, temp).then(
            () => true,
            (error: unknown) => {
              if (cannotLink(error)) return false;
              throw error;
            },
          ));
        const entry = {
          source,
          name,
          temp,
          copyBytes: original.info.size,
          ready: linked,
        };
        staged.push(entry);
        if (!local) continue;
        if (linked) {
          const info = await lstat(temp, { bigint: true });
          if (!info.isFile() || sourceIdentity(info) !== original.identity)
            throw new HttpError(
              409,
              `${original.name} changed before it could be linked.`,
            );
          if (info.nlink === 2n) continue;
          // Another import linked the same take between open and link.
          await discard(temp);
        }
        entry.ready = await tryCloneFile(
          pinnedDirectory(original.canonical, original.file.fd),
          temp,
        );
        if (
          entry.ready &&
          sourceIdentity(await original.file.stat({ bigint: true })) !==
            original.identity
        )
          throw new HttpError(
            409,
            `${original.name} changed while it was being copied.`,
          );
      } finally {
        await original.file.close();
      }
    }

    if (!staged.length) return { files: [], ...invalid() };
    const copies = staged.filter((entry) => !entry.ready);
    if (copies.length) {
      await onCopyQueue(async () => {
        try {
          await copyMedia(pinned, copies, options);
        } catch (error) {
          await Promise.all(copies.map(({ temp }) => discard(temp)));
          throw error;
        }
      }, signal);
    }

    const label =
      staged.length === 1
        ? `Import ${staged[0]!.name}`
        : `Import ${staged.length} media files`;
    const paths = new Set<string>();
    return await reviews.editAssets(project, options.agentToken, () =>
      store
        .mutateWithEntry(
          project,
          label,
          async () => {
            signal.throwIfAborted();
            if (
              (await projectStatePath(project, "assets")) !==
              (await realpath(pinned))
            )
              throw new HttpError(403, "The project's assets folder changed.");
            const files: string[] = [];
            try {
              // From here all copies are complete. Publish the batch as one history operation.
              for (const { temp, name } of staged) {
                files.push(await publishMedia(pinned, temp, name));
                await discard(temp);
              }
            } catch (error) {
              await Promise.all(
                files.map((file) => discard(join(pinned, file))),
              );
              throw error;
            }
            for (const file of files) paths.add(`assets/${file}`);
            return { files: [...paths], ...invalid() };
          },
          options.who,
          { moves: paths, category: "import" },
        )
        .then(({ value }) => value),
    );
  } catch (error) {
    if (hasCode(error, "ENOSPC", "EDQUOT"))
      throw new HttpError(
        409,
        "There is not enough free space to import these files.",
      );
    throw error;
  } finally {
    try {
      await Promise.all(staged.map(({ temp }) => discard(temp)));
    } finally {
      await directory.close();
    }
  }
}

async function copyMedia(
  pinned: string,
  copies: StagedMedia[],
  { signal, progress, accepts }: Parameters<typeof importMedia>[4],
) {
  const totalBytes = copies.reduce((sum, entry) => sum + entry.copyBytes, 0n);
  if (totalBytes) {
    const { bavail, bsize } = await statfs(pinned, { bigint: true });
    if (totalBytes > bavail * bsize)
      throw new HttpError(
        409,
        "There is not enough free space to import these files.",
      );
  }
  const total = Number(totalBytes);
  let copied = 0;
  let lastProgress = -Infinity;
  if (total) await progress?.({ type: "progress", copied, total });
  for (const entry of copies) {
    signal.throwIfAborted();
    const { file, info } = await openImportSource(
      entry.source.path,
      entry.source.identity,
      accepts,
    );
    const start = copied;
    try {
      await pipeline(
        file.createReadStream({
          autoClose: false,
          highWaterMark: 1024 * 1024,
        }),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            copied += chunk.length;
            if (copied - start > Number(entry.copyBytes))
              throw new HttpError(
                409,
                `${entry.name} changed while it was being copied.`,
              );
            if (
              progress &&
              (performance.now() - lastProgress >= 75 || copied === total)
            ) {
              lastProgress = performance.now();
              await progress({ type: "progress", copied, total });
            }
            yield chunk;
          }
        },
        createWriteStream(entry.temp, { flags: "wx", mode: 0o600 }),
        { signal },
      );
      const after = await file.stat({ bigint: true });
      if (
        copied - start !== Number(entry.copyBytes) ||
        sourceIdentity(after) !== entry.source.identity
      )
        throw new HttpError(
          409,
          `${entry.name} changed while it was being copied.`,
        );
      const destination = await open(
        entry.temp,
        constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const staged = await destination.stat();
        if (!staged.isFile() || staged.nlink !== 1)
          throw new HttpError(
            409,
            `${entry.name} changed while it was being copied.`,
          );
        await destination.chmod(Number(info.mode & 0o777n));
      } finally {
        await destination.close();
      }
    } finally {
      await file.close();
    }
  }
}

async function publishMedia(directory: string, temp: string, original: string) {
  const extension = extname(original);
  const stem = original.slice(0, -extension.length);
  for (let n = 1; ; n++) {
    let name = original;
    if (n > 1) {
      const suffix = ` ${n}${extension}`;
      const shortened = Array.from(stem);
      while (Buffer.byteLength(shortened.join("") + suffix) > 255)
        shortened.pop();
      name = shortened.join("") + suffix;
    }
    const target = join(directory, name);
    try {
      // Publish without overwriting a file created after we picked its name.
      await link(temp, target);
      return name;
    } catch (error) {
      if (hasCode(error, "EEXIST")) continue;
      if (!cannotLink(error)) throw error;
    }
    // Volumes without hard links still get an atomic rename under the project write lock.
    const exists = await lstat(target).then(
      () => true,
      (error: unknown) => {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      },
    );
    if (exists) continue;
    await rename(temp, target);
    return name;
  }
}
