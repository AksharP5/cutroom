import { projectMutationGuard } from "./projects/authorization";
import type { ReviewService } from "./projects/review";
import { createHash, randomUUID } from "node:crypto";
import { constants, watch } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { editorFile } from "./media/cacheKeys";
import { version } from "../shared/version";
import { HttpError } from "../shared/errors";
import type { ActiveWork } from "../shared/activeWork";
import type { ProjectStore } from "./projects/store";
import { isMissing, projectPath } from "./projects/store";
import { REVIEW_LEDGER_PATH, REVIEW_STATE_PATH } from "../shared/review";
import type { createTimelineRoutes } from "./timeline/routes";
import { TabOriginSchema } from "../shared/timeline/schema";
import { VIEW_PATH } from "./projects/view";
import type { FileChange } from "./hyperframes/api";
import type { MatteService } from "./matte/service";
import type { createHyperframesApi } from "./hyperframes/api";
import type { createVariableRoutes } from "./projects/variables";
import { timelineWriteStatus } from "./timeline/watch";
import type { Project } from "../shared/project";
import { ClipSchema } from "../shared/timeline/schema";
import { writeFileAtomically } from "./atomicWrite";
import { projectOutputs } from "./hyperframes/renders";
import { ffmpegReady } from "./ffmpeg";

async function attachmentPath(project: Project, name: string) {
  for (const folder of [".cutroom", ".cutroom/attachments"])
    await mkdirWithinProjectAsync(
      project.path,
      await projectPath(project, folder, true),
    );
  return projectPath(project, `.cutroom/attachments/${name}`, true);
}

export function createWorkspaceRoutes(options: {
  projects: ProjectStore;
  review: ReviewService;
  dataDir: string;
  projectsDir: string;
  mcpCommand: string;
  subscribePreview?: (
    projectId: string,
    listener: (change: FileChange) => void,
  ) => Promise<() => void>;
  subscribeAnimationFeedback?: ReturnType<
    typeof createTimelineRoutes
  >["subscribeAnimationFeedback"];
  subscribeHomeExports?: ReturnType<
    typeof createHyperframesApi
  >["subscribeHomeExports"];
  subscribeExports?: ReturnType<
    typeof createHyperframesApi
  >["subscribeExports"];
  subscribeVariables?: ReturnType<typeof createVariableRoutes>["subscribe"];
  subscribeMattes?: MatteService["subscribe"];
  activeWork?: () => Promise<ActiveWork>;
  watch?: (
    path: string,
    options: { recursive: true },
    listener: (event: string, filename: string | null) => void,
  ) => {
    close(): void;
    on(event: "error", listener: (error: Error) => void): unknown;
  };
}) {
  const app = new Hono();
  app.use("/projects/:id/*", projectMutationGuard(options.review));
  app.get("/status", async (c) => {
    // Restart checks must not wait for FFmpeg or for its installation to be repaired.
    if (c.req.query("detail") === "work")
      return c.json({ version, activeWork: await options.activeWork?.() });
    return c.json({
      version,
      dataDir: options.dataDir,
      projectsDir: options.projectsDir,
      mcpCommand: options.mcpCommand,
      ffmpeg: await ffmpegReady(),
      activeWork: await options.activeWork?.(),
    });
  });
  app.get("/browse", async (c) => {
    const input = c.req.query("path") || options.projectsDir;
    if (!input.startsWith("/"))
      throw new HttpError(400, "Enter an absolute folder path.");
    const path = await realpath(resolve(input)).catch(() => {
      throw new HttpError(404, "That folder is unavailable.");
    });
    const info = await stat(path);
    if (!info.isDirectory())
      throw new HttpError(400, "Choose a folder to browse.");
    const foldersOnly = c.req.query("kind") === "directory";
    const items = await readdir(path, { withFileTypes: true });
    const entries = await Promise.all(
      items
        .filter(
          (item) =>
            !item.name.startsWith(".") &&
            (item.isDirectory() ||
              item.isSymbolicLink() ||
              (!foldersOnly && item.isFile())),
        )
        .map(async (item) => {
          const target = join(path, item.name);
          const info = await stat(target).catch(() => null);
          if (!info || (foldersOnly && !info.isDirectory())) return null;
          return {
            name: item.name,
            path: target,
            directory: info.isDirectory(),
            size: info.size,
          };
        }),
    );
    return c.json({
      path,
      parent: dirname(path),
      entries: entries
        .filter((item) => item !== null)
        .sort(
          (a, b) =>
            Number(b.directory) - Number(a.directory) ||
            a.name.localeCompare(b.name, undefined, { numeric: true }),
        ),
    });
  });
  app.post("/projects/:id/attachments", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > 20_000_000)
      throw new HttpError(400, "The image is too large.");
    const body = z
      .object({
        image: z
          .string()
          .max(20_000_000)
          .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
      })
      .parse(await c.req.json());
    const project = await options.projects.get(c.req.param("id"));
    const bytes = Buffer.from(
      body.image.slice(body.image.indexOf(",") + 1),
      "base64",
    );
    if (
      !bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw new HttpError(400, "The attachment must be a PNG image.");
    const path = await attachmentPath(project, `${randomUUID()}.png`);
    await writeFile(path, bytes, { flag: "wx" });
    return c.json({ path }, 201);
  });
  app.post("/projects/:id/attachments/selection", async (c) => {
    const { selectedElementIds } = z
      .object({
        selectedElementIds: z.array(ClipSchema.shape.id).min(1),
      })
      .parse(await c.req.json());
    const project = await options.projects.get(c.req.param("id"));
    const body = JSON.stringify(selectedElementIds);
    // Repeated sends can share a list. A later selection must never change a queued turn.
    const id = createHash("sha256").update(body).digest("hex");
    const name = `selection-${id}.json`;
    const path = await attachmentPath(project, name);
    const file = Bun.file(path);
    if (await file.exists()) {
      if ((await file.text()) !== body)
        throw new HttpError(409, "The saved clip selection has changed.");
    } else await writeFileAtomically(path, body);
    return c.json({ path: `.cutroom/attachments/${name}` });
  });
  app.post("/projects/:id/attachments/import", async (c) => {
    const input = z
      .object({
        path: z.string().refine(isAbsolute, "Choose an absolute file path."),
      })
      .parse(await c.req.json());
    const project = await options.projects.get(c.req.param("id"));
    const source = await realpath(input.path);
    const info = await stat(source);
    if (!info.isFile()) throw new HttpError(400, "Choose a regular file.");
    const local = relative(project.path, source);
    if (local !== ".." && !local.startsWith("../") && !isAbsolute(local))
      return c.json({ path: source });
    if (info.size > 50 * 1024 * 1024)
      throw new HttpError(
        400,
        "Attachments outside the project must be smaller than 50 MB. Add larger media to the project folder first.",
      );
    const folder = await attachmentPath(project, randomUUID());
    await mkdir(folder);
    const path = join(folder, basename(source));
    await copyFile(source, path, constants.COPYFILE_EXCL);
    return c.json({ path }, 201);
  });
  app.get("/projects/:id/attachments/:file", async (c) => {
    const file = z
      .string()
      .uuid()
      .parse(c.req.param("file").replace(/\.png$/, ""));
    const project = await options.projects.get(c.req.param("id"));
    const path = await projectPath(project, `.cutroom/attachments/${file}.png`);
    return new Response(Bun.file(path), {
      headers: {
        "content-type": "image/png",
        "cache-control": "private, max-age=86400",
      },
    });
  });
  /** Home follows changes to the list, without watching each folder. */
  app.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      const closed = Promise.withResolvers<void>();
      stream.onAbort(() => closed.resolve());
      const heartbeat = setInterval(() => {
        void stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
      }, 20_000);
      const stop = options.projects.subscribeRegistry(() => {
        void stream.writeSSE({ event: "projects", data: "{}" }).catch(() => {});
      });
      let stopExports: (() => void) | undefined;
      try {
        await stream.writeSSE({ event: "ready", data: "{}" });
        stopExports = options.subscribeHomeExports?.((progress) => {
          void stream
            .writeSSE({ event: "exports", data: JSON.stringify(progress) })
            .catch(() => {});
        });
        await closed.promise;
      } finally {
        stopExports?.();
        stop();
        clearInterval(heartbeat);
      }
    }),
  );
  app.get("/projects/:id/events", async (c) => {
    const project = await options.projects.get(c.req.param("id"));
    const origin = TabOriginSchema.optional().parse(c.req.query("origin"));
    return streamSSE(c, async (stream) => {
      let stopPreview: (() => void) | undefined;
      let stopAnimationFeedback: (() => void) | undefined;
      let stopMattes: (() => void) | undefined;
      let stopExports: (() => void) | undefined;
      let stopVariables: (() => void) | undefined;
      let watcher:
        | {
            close(): void;
            on(event: "error", listener: (error: Error) => void): unknown;
          }
        | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      // One debounce per path, so a burst touching several files reports each of them.
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const closed = Promise.withResolvers<void>();
      const sayIfGone = () =>
        options.projects.get(project.id).then(
          () => {},
          (error: unknown) => {
            if (error instanceof HttpError && error.status === 404)
              return stream.writeSSE({ event: "gone", data: "{}" });
          },
        );
      let watcherFailed = false;
      const watchProject = options.watch ?? watch;
      let current = project;
      let folderHint = options.projects.folderHint(project.id);
      const details = () => JSON.stringify({ ...current, folderHint });
      const stopRegistry = options.projects.subscribeRegistry((changed) => {
        const hint = options.projects.folderHint(project.id);
        if (changed?.id === project.id) current = changed;
        else if (folderHint === hint) return;
        folderHint = hint;
        void stream
          .writeSSE({ event: "project", data: details() })
          .catch(() => {});
      });
      try {
        stopPreview = await options.subscribePreview?.(project.id, (change) => {
          void stream
            .writeSSE({ event: "file-change", data: JSON.stringify(change) })
            .catch(() => {});
        });
        if (stream.aborted) return;
        stopAnimationFeedback = options.subscribeAnimationFeedback?.(
          project.id,
          (feedback) => {
            if (!origin || feedback.origin !== origin || !feedback.clips.length)
              return;
            void stream
              .writeSSE({
                event: "animation-left-behind",
                data: JSON.stringify(feedback),
              })
              .catch(() => {});
          },
        );
        stopMattes = options.subscribeMattes?.(project, (status) => {
          void stream
            .writeSSE({ event: "matte", data: JSON.stringify(status) })
            .catch(() => {});
        });
        stopExports = options.subscribeExports?.(project.id, (job) => {
          void stream
            .writeSSE({ event: "export", data: JSON.stringify(job) })
            .catch(() => {});
        });
        stopVariables = options.subscribeVariables?.(project.id, (change) => {
          void stream
            .writeSSE({ event: "variables", data: JSON.stringify(change) })
            .catch(() => {});
        });
        watcher = watchProject(
          project.path,
          { recursive: true },
          (_event, filename) => {
            // An event about the folder itself names no file.
            if (!filename) return void sayIfGone().catch(() => {});
            // View preferences are not project content: only the open timeline reads them again.
            if (filename.replaceAll("\\", "/") === VIEW_PATH) {
              clearTimeout(timers.get(filename));
              timers.set(
                filename,
                setTimeout(() => {
                  timers.delete(filename);
                  void stream
                    .writeSSE({ event: "view", data: "{}" })
                    .catch(() => {});
                }, 100),
              );
              return;
            }
            const review = [REVIEW_STATE_PATH, REVIEW_LEDGER_PATH].includes(
              filename.replaceAll("\\", "/"),
            );
            if (
              !review &&
              filename
                .split(/[\\/]/)
                .some((part) => part.startsWith(".") || part === "node_modules")
            )
              return;
            clearTimeout(timers.get(filename));
            timers.set(
              filename,
              setTimeout(() => {
                timers.delete(filename);
                void (async () => {
                  const path = filename.replaceAll("\\", "/");
                  if (
                    path === "renders" ||
                    (path.startsWith("renders/") &&
                      (await projectOutputs(project, path)).has(path))
                  )
                    return;
                  const resolveFile = (relative: string) =>
                    projectPath(project, relative)
                      .then(async (absolute) => ({
                        ...(await editorFile(relative, absolute)),
                        absolute,
                      }))
                      .catch((error: unknown) => {
                        if (
                          isMissing(error) ||
                          (error instanceof HttpError &&
                            [403, 404].includes(error.status))
                        )
                          return null;
                        throw error;
                      });
                  const file = await resolveFile(path);
                  if (path.startsWith("renders/") && file?.info.isDirectory())
                    return;
                  // A temp sibling is an echo only when its published file still
                  // matches the tracked write from this tab.
                  const published =
                    origin && isAtomicTempPath(path)
                      ? await resolveFile(
                          path.slice(0, path.lastIndexOf(".hf")),
                        )
                      : file;
                  const write =
                    origin && published?.info.isFile()
                      ? await timelineWriteStatus(published.absolute, origin)
                      : null;
                  await stream.writeSSE({
                    data: JSON.stringify({
                      changed: path,
                      version: file?.info.isFile() ? file.version : null,
                      ...(write === "confirmed" && { timelineSaveEcho: true }),
                      ...(write === "unconfirmed" && {
                        timelineReplayWrite: true,
                      }),
                    }),
                  });
                })().catch((error: unknown) => {
                  if (!stream.aborted)
                    console.error("Media watch failed:", error);
                });
              }, 100),
            );
          },
        );
        watcher.on("error", (error: unknown) => {
          watcherFailed = true;
          if (!stream.aborted) console.error("Project watch failed:", error);
          closed.resolve();
        });
        heartbeat = setInterval(() => {
          void stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
          // The folder's own watch misses a move of a folder above it.
          void sayIfGone().catch(() => {});
        }, 20_000);
        if (watcherFailed) return;
        await stream.writeSSE({
          event: "ready",
          data: details(),
        });
        if (!stream.aborted && !watcherFailed) {
          stream.onAbort(() => closed.resolve());
          await closed.promise;
        }
      } finally {
        stopRegistry();
        stopPreview?.();
        stopExports?.();
        stopMattes?.();
        stopVariables?.();
        stopAnimationFeedback?.();
        watcher?.close();
        for (const timer of timers.values()) clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
      }
    });
  });
  return app;
}
