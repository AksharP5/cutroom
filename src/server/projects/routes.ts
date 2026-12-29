import { ImportScriptSchema } from "../../shared/transcriptInput";
import { importWords } from "../transcript/import";
import {
  EDIT_HISTORY_HEADER,
  EDITOR_HISTORY_HEADER,
  EDIT_SUMMARY_HEADER,
  TAB_ORIGIN_HEADER,
  TabOriginSchema,
} from "../../shared/timeline/schema";
import { projectMutationGuard } from "./authorization";
import { Hono } from "hono";
import type { Context } from "hono";
import { writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { formatValidationError } from "../../shared/validationError";
import { fileContentVersion } from "@hyperframes/studio-server";
import { historyActor } from "./historyActor";
import { readId } from "../history/historyId";
import { createTimelineRoutes } from "../timeline/routes";
import { sourceWithCurrentStyles } from "../timeline/read";
import { captureTimelineWrite } from "../timeline/watch";
import { HistoryRequestSchema, historySummary, replayHistory } from "./history";
import {
  AnnotationInputSchema,
  AnnotationPatchSchema,
  CreateProjectSchema,
  CutWordsSchema,
  DuplicateTimelineSchema,
  HistoryPageSchema,
  ImportProjectSchema,
  MediaSourcesPageSchema,
  NewTimelineSchema,
  RelocateProjectSchema,
  RenameProjectSchema,
  RenameTimelineSchema,
  SCRIPT_REVISION_HEADER,
  SourceWriteSchema,
  TranscribeInputSchema,
  transcriptChanges,
  PROJECT_DOCUMENT_PATH,
} from "../../shared/project";
import {
  AGENT_HEADER,
  AgentReviewActionSchema,
  HumanReviewActionSchema,
  ReviewAddSchema,
  ReviewAcceptAllSchema,
  NoteContentSchema,
  ReviewReorderSchema,
} from "../../shared/review";
import type { ReviewActor } from "../../shared/review";
import { AcceptRowSchema } from "../../shared/timeline/reviewChanges";
import { CaptionTimesSchema } from "../../shared/captionLines";
import { nearbyCaptions } from "../captions/nearby";
import { HttpError } from "../../shared/errors";
import {
  ExportDefaultsSchema,
  ExportDestinationSchema,
} from "../../shared/export";
import {
  MediaRelinkSchema,
  MediaRemoveSchema,
  MediaRenameSchema,
} from "../../shared/media";
import type { JobState } from "../../shared/jobs";
import type { MediaClip, Project } from "../../shared/project";
import { exportFolder, nextExportName } from "../hyperframes/exportName";
import { revalidatedJson } from "../revalidate";
import {
  editSummary,
  importSummary,
  TranscriptReadSchema,
  transcriptsReply,
} from "../mcp/transcriptReply";
import { createTranscriptService } from "../transcript/service";
import type { TranscriptService } from "../transcript/service";
import { sweepLeftovers } from "./leftovers";
import { listMedia } from "./media";
import {
  emptyTrash,
  mediaUses,
  relinkMedia,
  removeMedia,
  renameMedia,
  trashSize,
} from "./mediaFiles";
import { ReviewFileError, addAnnotation, reviewPosition } from "./review";
import type { ReviewService } from "./review";
import { ProjectFolderChangedError, readSource } from "./store";
import {
  timelineReplayEffects,
  createTimeline,
  duplicateTimeline,
  renameScene,
  renameTimeline,
  timelineName,
} from "./timelines";
import { playedCompositions } from "./sceneSources";
import { projectViews } from "./view";
import { isTimelinePath } from "../../shared/sourcePaths";
import {
  canonicalAssetPath,
  canonicalProjectPath,
  listTimelines,
  projectStatePath,
  projectWritePath,
} from "./path";
import type { ProjectStore } from "./store";

export function parseInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new HttpError(400, formatValidationError(parsed.error));
  return parsed.data;
}

export function historyWho(
  reviews: ReviewService,
  c: Context,
  project: Project,
) {
  return historyActor(reviews, c, project).who;
}

/** `reviews` must be the server's one review service, so every route shares its per-project queue. */
export function createProjectRoutes(
  store: ProjectStore,
  reviews: ReviewService,
  transcripts: TranscriptService = createTranscriptService(
    store,
    createTimelineRoutes(store, reviews).editInWindow,
  ),
  /** A video's editing proxy, which asking for starts; null when it needs none. */
  proxyState: (
    project: Project,
    path: string,
  ) => Promise<Readonly<JobState> | null> = async () => null,
  timelineSnapshot?: ReturnType<
    typeof createTimelineRoutes
  >["timelineSnapshot"],
  /** Why a project cannot leave the list yet, such as a running export; undefined when it can. */
  removalBlocker: (project: Project) => string | undefined = () => undefined,
  /** The composition the project is exporting now, if any. */
  exporting: (project: Project) => string | undefined = () => undefined,
  /** A video's filmstrip, which asking for starts. */
  filmstripState: (
    project: Project,
    path: string,
  ) => Promise<Readonly<JobState> | null> = async () => null,
  reservedNames?: (directory: string) => string[],
) {
  const api = new Hono();
  const agentWho = (c: Context, project: Project) =>
    historyWho(reviews, c, project);
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  api.use("/projects", projectMutationGuard(reviews));
  api.get("/projects", async (c) => c.json({ projects: await store.list() }));
  const listed = (project: Project) => ({
    ...project,
    folderHint: store.folderHint(project.id),
  });
  api.post("/projects", async (c) => {
    const project = await store.create(
      parseInput(CreateProjectSchema, await c.req.json()),
    );
    return c.json(listed(project), 201);
  });
  api.post("/projects/import", async (c) => {
    const project = await store.importProject(
      parseInput(ImportProjectSchema, await c.req.json()),
    );
    void sweepLeftovers(project);
    return c.json(listed(project));
  });
  api.get("/projects/:id", async (c) => {
    const project = await store.get(c.req.param("id"));
    return c.json(listed(project));
  });
  api.patch("/projects/:id", async (c) => {
    const { name } = parseInput(RenameProjectSchema, await c.req.json());
    return c.json(await store.rename(c.req.param("id"), name));
  });
  api.post("/projects/:id/relocate", async (c) => {
    if (c.req.header(AGENT_HEADER) !== undefined)
      throw new HttpError(403, "Only the owner can say where a project moved.");
    const { path } = parseInput(RelocateProjectSchema, await c.req.json());
    const project = await store.relocate(c.req.param("id"), path);
    void sweepLeftovers(project);
    return c.json(listed(project));
  });
  // Removing only forgets the registry entry and requires direct access.
  api.delete("/projects/:id", async (c) => {
    if (c.req.header(AGENT_HEADER) !== undefined)
      throw new HttpError(403, "Only the owner can remove a project.");
    return c.json(await store.remove(c.req.param("id"), removalBlocker));
  });
  api.get("/projects/:id/export-defaults", async (c) => {
    const query = parseInput(
      ExportDestinationSchema.partial({ directory: true }).extend({
        chapters: z.stringbool().optional(),
        captions: z.literal("srt").optional(),
        stems: z.stringbool().optional(),
      }),
      c.req.query(),
    );
    const project = await store.get(c.req.param("id"));
    if (query.directory && !isAbsolute(query.directory))
      throw new HttpError(400, "Enter an absolute output folder.");
    const defaultDirectory = await projectStatePath(project, "renders", true);
    const directory =
      !query.directory || query.directory === defaultDirectory
        ? defaultDirectory
        : await exportFolder(query.directory);
    c.header("Cache-Control", "no-store");
    return c.json({
      directory,
      filename: await nextExportName(
        directory,
        query.filename,
        query,
        reservedNames,
      ),
      loudness: await projectViews.readExportLoudness(project),
    });
  });
  // The Export dialog's loudness target, remembered for the project outside its history.
  api.put("/projects/:id/export-defaults", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { loudness } = parseInput(
      ExportDefaultsSchema.pick({ loudness: true }),
      await c.req.json(),
    );
    await projectViews.saveExportLoudness(project, loudness);
    return c.json({ loudness });
  });
  api.get("/projects/:id/document", async (c) => {
    const document = await store.document(await store.get(c.req.param("id")));
    // Status lives in the review queue; never echo a stale pre-queue copy.
    return c.json({
      ...document,
      annotations: document.annotations.map(
        ({ status: _status, position, ...annotation }) => ({
          ...annotation,
          ...reviewPosition(position),
        }),
      ),
    });
  });
  api.get("/projects/:id/notebook", async (c) => {
    const project = await store.get(c.req.param("id"));
    const document = await store.document(project);
    const review = await reviews
      .list(project)
      .then((items) => ({ items }))
      .catch((error: unknown) => {
        if (error instanceof ReviewFileError)
          return { items: [], reviewError: error.message };
        throw error;
      });
    return c.json({
      ...review,
      transcriptVersion: fileContentVersion(
        JSON.stringify(document.transcripts),
      ),
    });
  });
  api.get("/projects/:id/media", async (c) => {
    const project = await store.get(c.req.param("id"));
    // A file a timeline plays under several names, through links, is one take there.
    const files = new Map<string, MediaClip>();
    for (const clip of await listMedia(project)) {
      const owned =
        (await canonicalAssetPath(project, clip.mediaPath)) ?? clip.mediaPath;
      const key = `${clip.sourceFile}\0${owned}`;
      const file = files.get(key);
      if (!file) {
        files.set(key, { ...clip, mediaPath: owned, label: basename(owned) });
        continue;
      }
      file.uses += clip.uses;
      if (clip.kind === "video") file.kind = clip.kind;
    }
    const media = [...files.values()];
    // Two files of one name in different folders read by their paths.
    const named = new Map<string, number>();
    for (const { sourceFile, label } of media)
      named.set(
        `${sourceFile}\0${label}`,
        (named.get(`${sourceFile}\0${label}`) ?? 0) + 1,
      );
    for (const file of media)
      if (named.get(`${file.sourceFile}\0${file.label}`)! > 1)
        file.label = file.mediaPath;
    // Asking for a video's proxy starts making it, so only the open timeline's are asked for.
    const played = await playedCompositions(
      project.path,
      (await projectViews.readOpen(project)) ?? "index.html",
    );
    const videos = [
      ...new Set(
        media.flatMap((clip) =>
          clip.kind === "video" && played.has(clip.sourceFile)
            ? [clip.mediaPath]
            : [],
        ),
      ),
    ];
    const proxies = new Map(
      await Promise.all(
        videos.map(
          async (path) => [path, await proxyState(project, path)] as const,
        ),
      ),
    );
    return c.json({
      media: media.map((clip) => {
        const proxy = proxies.get(clip.mediaPath);
        return proxy ? { ...clip, proxy } : clip;
      }),
    });
  });
  api.get("/projects/:id/media/sources", async (c) => {
    const project = await store.get(c.req.param("id"));
    const query = c.req.query();
    const { limit, offset, composition } = parseInput(MediaSourcesPageSchema, {
      limit: query.limit === undefined ? undefined : Number(query.limit),
      offset: query.offset === undefined ? undefined : Number(query.offset),
      composition: query.composition,
    });
    const sources = new Map<
      string,
      {
        mediaPath: string;
        kind: "video" | "audio";
        uses: number;
      }
    >();
    for (const { mediaPath, kind, uses } of await listMedia(
      project,
      composition,
    )) {
      const source = sources.get(mediaPath);
      if (source) {
        source.uses += uses;
        // Linked picture and audio can reference the same file, which needs one proxy.
        if (kind === "video") source.kind = kind;
      } else sources.set(mediaPath, { mediaPath, kind, uses });
    }
    const paths = [...sources.keys()].sort();
    const media = await Promise.all(
      paths.slice(offset, offset + limit).map(async (path) => {
        const source = sources.get(path)!;
        if (source.kind !== "video") return source;
        const [proxy, filmstrip] = await Promise.all([
          proxyState(project, path),
          filmstripState(project, path),
        ]);
        return {
          ...source,
          ...(proxy && { proxy }),
          ...(filmstrip && { filmstrip }),
        };
      }),
    );
    return c.json({
      media,
      total: paths.length,
      nextOffset: offset + limit < paths.length ? offset + limit : null,
    });
  });
  api.post("/projects/:id/media/rename", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(MediaRenameSchema, await c.req.json());
    if (/\.html?$/i.test(input.path)) {
      const { composition, historyId } = await reviews.renameTimeline(
        project,
        c.req.header(AGENT_HEADER),
        canonicalProjectPath(input.path),
        () => renameScene(store, project, input, agentWho(c, project)),
      );
      return c.json({ path: composition, historyId });
    }
    return c.json(
      await reviews.editAssets(
        project,
        c.req.header(AGENT_HEADER),
        () => renameMedia(store, project, input, agentWho(c, project)),
        {
          sources: true,
          historyId: (result) => result.historyId,
        },
      ),
    );
  });
  api.post("/projects/:id/media/relink", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(MediaRelinkSchema, await c.req.json());
    return c.json(
      await reviews.editAssets(
        project,
        c.req.header(AGENT_HEADER),
        () => relinkMedia(store, project, input, agentWho(c, project)),
        {
          sources: true,
          historyId: (result) => result.historyId,
        },
      ),
    );
  });
  api.get("/projects/:id/timelines", async (c) =>
    c.json({
      timelines: await listTimelines(await store.get(c.req.param("id"))),
    }),
  );
  api.post("/projects/:id/timelines/duplicate", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(DuplicateTimelineSchema, await c.req.json());
    const result = await reviews.editAssets(
      project,
      c.req.header(AGENT_HEADER),
      () => duplicateTimeline(store, project, input, agentWho(c, project)),
    );
    if (result.historyId) c.header(EDIT_HISTORY_HEADER, result.historyId);
    return c.json(result, 201);
  });
  api.post("/projects/:id/timelines", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(NewTimelineSchema, await c.req.json());
    const result = await createTimeline(
      store,
      project,
      input,
      agentWho(c, project),
    );
    if (result.historyId) c.header(EDIT_HISTORY_HEADER, result.historyId);
    return c.json(result, 201);
  });
  api.post("/projects/:id/timelines/rename", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(RenameTimelineSchema, await c.req.json());
    const from = canonicalProjectPath(input.composition);
    // The export reads the file as it goes.
    if (exporting(project) === from)
      throw new HttpError(
        409,
        `${timelineName(project, from)} is exporting. Wait for the export to finish or cancel it, then rename it.`,
      );
    const result = await reviews.renameTimeline(
      project,
      c.req.header(AGENT_HEADER),
      from,
      () => renameTimeline(store, project, input, agentWho(c, project)),
    );
    if (result.historyId) c.header(EDIT_HISTORY_HEADER, result.historyId);
    return c.json(result);
  });
  /** The editor asks this before it removes, so its question is not a refused request. */
  api.get("/projects/:id/media/uses", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { path } = parseInput(MediaRemoveSchema.pick({ path: true }), {
      path: c.req.query("path"),
    });
    return c.json({ uses: await mediaUses(project, path) });
  });
  api.post("/projects/:id/media/remove", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(MediaRemoveSchema, await c.req.json());
    if (exporting(project) === canonicalProjectPath(input.path))
      throw new HttpError(
        409,
        `${input.path} is exporting. Wait for the export to finish or cancel it, then remove it.`,
      );
    const result = await reviews.editAssets(
      project,
      c.req.header(AGENT_HEADER),
      async () => {
        const uses = await mediaUses(project, input.path);
        if (uses && !input.confirmUsed) return { uses, historyId: undefined };
        return {
          ...(await removeMedia(store, project, input, agentWho(c, project))),
          uses,
        };
      },
      {
        sources: true,
        historyId: (result) => result.historyId,
      },
    );
    if (!("trash" in result))
      return c.json(
        {
          error: `${input.path} has ${result.uses} ${result.uses === 1 ? "use" : "uses"} in the project. Removing it leaves existing clips and references offline until the file is back. Send confirmUsed: true to remove it anyway.`,
          uses: result.uses,
        },
        409,
      );
    return c.json(result);
  });
  api.get("/projects/:id/media/trash", async (c) =>
    c.json(await trashSize(await store.get(c.req.param("id")))),
  );
  api.delete("/projects/:id/media/trash", async (c) => {
    if (c.req.header(AGENT_HEADER) !== undefined)
      throw new HttpError(403, "Only the owner can empty a project's trash.");
    const project = await store.get(c.req.param("id"));
    await emptyTrash(store, project);
    return c.json(await trashSize(project));
  });
  api.get("/projects/:id/source", async (c) =>
    c.json(
      await readSource(
        await store.get(c.req.param("id")),
        c.req.query("path") ?? "index.html",
      ),
    ),
  );
  api.put("/projects/:id/source", async (c) => {
    const project = await store.get(c.req.param("id"));
    let historyId: string | null;
    const checkFolder = () => {
      store.assertCurrentFolder(project);
      if (historyId && historyId !== readId(project.path))
        throw new ProjectFolderChangedError();
    };
    const body = parseInput(SourceWriteSchema, await c.req.json());
    let content = body.content;
    const token = c.req.header(AGENT_HEADER);
    const result = await reviews.editComposition(
      project,
      body.path,
      token,
      () =>
        store.mutateWithEntry(
          project,
          `${body.expectedVersion === null ? "Create" : "Edit"} ${body.path}`,
          async (project) => {
            historyId = readId(project.path);
            const absolute = await projectWritePath(project, body.path, {
              allowMissing: body.expectedVersion === null,
            });
            const source =
              body.expectedVersion === null
                ? null
                : await readSource(project, body.path);
            if (source && source.version !== body.expectedVersion)
              throw new HttpError(
                409,
                "The file changed outside this editor. Refresh before saving.",
              );
            const maxBytes = 10 * 1024 * 1024;
            if (Buffer.byteLength(body.content) > maxBytes)
              throw new HttpError(
                422,
                "Choose a text file smaller than 10 MB.",
              );
            try {
              const updated = await sourceWithCurrentStyles(
                store,
                project,
                body.path,
                body.content,
                source?.content,
              );
              if (
                updated !== body.content &&
                Buffer.byteLength(updated) > maxBytes
              )
                throw new Error("The updated file would exceed 10 MB.");
              content = updated;
            } catch (error) {
              console.warn(
                `Cutroom could not update the generated styles in ${body.path}:`,
                error instanceof Error ? error.message : String(error),
              );
            }
            if (!source) {
              checkFolder();
              await mkdirWithinProjectAsync(project.path, dirname(absolute));
              const destination = await projectWritePath(project, body.path, {
                allowMissing: true,
              });
              checkFolder();
              try {
                writeFileSync(destination, content, { flag: "wx" });
              } catch (error) {
                if (
                  error instanceof Error &&
                  "code" in error &&
                  error.code === "EEXIST"
                )
                  throw new HttpError(
                    409,
                    "The file already exists. Read it before saving.",
                  );
                throw error;
              }
              store.captureHistoryCreation(destination, content);
            } else {
              checkFolder();
              store.writeFiles(project, [
                {
                  sourceFile: body.path,
                  absPath: absolute,
                  before: source.content,
                  after: content,
                  expectedVersion: source.version,
                },
              ]);
            }
            checkFolder();
            return readSource(project, body.path);
          },
          agentWho(c, project),
        ),
      body.noteId,
      { create: body.expectedVersion === null },
    );
    checkFolder();
    if (result.content !== content)
      throw new HttpError(
        409,
        "The file changed outside this editor. Refresh before saving.",
      );
    return c.json(result);
  });
  api.post("/projects/:id/annotations", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(AnnotationInputSchema, await c.req.json());
    const { value, entry } = await addAnnotation(
      store,
      project,
      input,
      agentWho(c, project),
    );
    if (entry) c.header(EDIT_HISTORY_HEADER, entry.id);
    return c.json(value, 201);
  });
  api.patch("/projects/:id/annotations/:annotationId", async (c) => {
    const project = await store.get(c.req.param("id"));
    const patch = parseInput(AnnotationPatchSchema, await c.req.json());
    return c.json(
      await reviews.edit(
        project,
        c.req.param("annotationId"),
        patch,
        agentWho(c, project),
      ),
    );
  });
  api.delete("/projects/:id/annotations/:annotationId", async (c) => {
    const project = await store.get(c.req.param("id"));
    await reviews.remove(
      project,
      c.req.param("annotationId"),
      agentWho(c, project),
    );
    return c.json({ ok: true });
  });
  api.get("/projects/:id/review", async (c) => {
    const project = await store.get(c.req.param("id"));
    return c.json({
      items: await reviews.list(project),
    });
  });
  api.put("/projects/:id/review/:noteId/frame", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { framePath } = parseInput(
      NoteContentSchema.pick({ framePath: true }).required(),
      await c.req.json(),
    );
    await reviews.attachFrame(project, c.req.param("noteId"), framePath);
    return c.json({ ok: true });
  });
  api.post("/projects/:id/review", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(ReviewAddSchema, await c.req.json());
    return c.json(
      await reviews.add(
        project,
        input,
        c.req.header(AGENT_HEADER),
        agentWho(c, project),
      ),
      201,
    );
  });
  api.post("/projects/:id/review/changes", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { composition, entries, includeShifts } = parseInput(
      z.object({
        composition: z.string(),
        entries: z.array(z.string()),
        includeShifts: z.boolean().optional(),
      }),
      await c.req.json(),
    );
    return c.json(
      await reviews.entryChanges(
        project,
        canonicalProjectPath(composition),
        new Set(entries),
        includeShifts,
      ),
    );
  });
  api.post("/projects/:id/review/changes/accept-all", async (c) => {
    const project = await store.get(c.req.param("id"));
    const token = c.req.header(AGENT_HEADER);
    if (
      token !== undefined &&
      reviews.agent(project, token).turn.kind !== "external"
    )
      throw new HttpError(
        409,
        "Only the owner or an outside client can accept agent changes.",
      );
    const scope = parseInput(ReviewAcceptAllSchema, await c.req.json());
    const composition =
      scope.scope === "composition"
        ? canonicalProjectPath(scope.composition)
        : undefined;
    const accepted = await reviews.acceptChanges(
      project,
      undefined,
      composition,
    );
    return c.json({ accepted });
  });
  api.post("/projects/:id/review/changes/accept", async (c) => {
    if (c.req.header(AGENT_HEADER))
      throw new HttpError(409, "Only the owner can accept agent changes.");
    const { editId } = parseInput(
      z.object({ editId: z.string().optional() }),
      await c.req.text().then((text) => (text ? JSON.parse(text) : {})),
    );
    await reviews.acceptChanges(await store.get(c.req.param("id")), editId);
    return c.json({ ok: true });
  });
  api.post("/projects/:id/review/changes/accept-row", async (c) => {
    if (c.req.header(AGENT_HEADER))
      throw new HttpError(409, "Only the owner can accept agent changes.");
    const input = parseInput(AcceptRowSchema, await c.req.json());
    const project = await store.get(c.req.param("id"));
    await reviews.acceptChanges(project, undefined, undefined, {
      ...input,
      composition: canonicalProjectPath(input.composition),
    });
    return c.json({ ok: true });
  });
  api.patch("/projects/:id/review/order", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { noteId, beforeId } = parseInput(
      ReviewReorderSchema,
      await c.req.json(),
    );
    const token = c.req.header(AGENT_HEADER);
    const actor: ReviewActor =
      token === undefined ? { kind: "human" } : reviews.agent(project, token);
    return c.json({
      items: await reviews.reorder(project, noteId, beforeId, actor),
    });
  });
  api.post("/projects/:id/review/:itemId/human", async (c) => {
    if (c.req.header(AGENT_HEADER) !== undefined)
      throw new HttpError(409, "Agents must use the agent review route.");
    const project = await store.get(c.req.param("id"));
    const { expectedReview, ...action } = parseInput(
      HumanReviewActionSchema,
      await c.req.json(),
    );
    return c.json(
      await reviews.act(
        project,
        c.req.param("itemId"),
        action,
        {
          kind: "human",
        },
        expectedReview,
      ),
    );
  });
  api.post("/projects/:id/review/:itemId/agent", async (c) => {
    const project = await store.get(c.req.param("id"));
    const action = parseInput(AgentReviewActionSchema, await c.req.json());
    const actor = reviews.agent(project, c.req.header(AGENT_HEADER));
    return c.json(
      await reviews.act(project, c.req.param("itemId"), action, actor),
    );
  });
  api.get("/transcription", async (c) =>
    c.json(await transcripts.availability()),
  );
  api.get("/projects/:id/transcripts", async (c) => {
    const project = await store.get(c.req.param("id"));
    const query = c.req.query();
    if (query.detail === undefined) {
      const { revisions, ...list } = await transcripts.list(project);
      // A new title can change what a cut would ripple without moving a single word.
      // Keep the header bounded on projects with many timelines.
      const encoded = new URLSearchParams(revisions).toString();
      if (encoded.length > 4096)
        return revalidatedJson(c, { ...list, revisions });
      if (encoded) c.header(SCRIPT_REVISION_HEADER, encoded);
      return revalidatedJson(c, list);
    }

    const read = parseInput(TranscriptReadSchema, {
      ...query,
      from: query.from === undefined ? undefined : Number(query.from),
      to: query.to === undefined ? undefined : Number(query.to),
    });
    const list = await transcripts.list(project, read.transcriptId);
    return c.json(transcriptsReply(list, read));
  });
  api.post("/projects/:id/transcripts/import", async (c) => {
    const project = await store.get(c.req.param("id"));
    const request = parseInput(ImportScriptSchema, await c.req.json());
    const { input, skippedWords } = await importWords(
      project,
      request.sourceFile,
      request,
    );
    // Preserve the original HTTP contract for callers sending complete, identified words.
    const replace =
      request.replace ?? request.words?.every((word) => "id" in word) ?? false;
    const imported = await transcripts.importTranscript(project, input, {
      who: agentWho(c, project),
      replace,
    });
    const view = { ...imported, ...(skippedWords && { skippedWords }) };
    return c.json(
      c.req.query("detail") === "summary" ? importSummary(view) : view,
      201,
    );
  });
  api.post("/projects/:id/transcribe", async (c) => {
    const project = await store.get(c.req.param("id"));
    return c.json(
      await transcripts.start(
        project,
        parseInput(TranscribeInputSchema, await c.req.json()),
        agentWho(c, project),
      ),
      202,
    );
  });
  api.post("/projects/:id/transcripts/:transcriptId/fill", async (c) => {
    const project = await store.get(c.req.param("id"));
    return c.json(
      await transcripts.fill(
        project,
        c.req.param("transcriptId"),
        agentWho(c, project),
        c.req.query("dismiss"),
      ),
    );
  });
  api.get("/transcription-jobs/:jobId", (c) =>
    c.json(transcripts.getJob(c.req.param("jobId"))),
  );
  api.delete("/transcription-jobs/:jobId", (c) => {
    const job = transcripts.getJob(c.req.param("jobId"));
    reviews.authorize(c.req.header(AGENT_HEADER), job.projectId);
    return c.json(transcripts.cancel(job.id));
  });
  api.post("/projects/:id/transcripts/:transcriptId/cuts", async (c) => {
    const project = await store.get(c.req.param("id"));
    const transcriptId = c.req.param("transcriptId");
    const body: unknown = await c.req.json();
    const input = parseInput(CutWordsSchema, body);
    const summaryOnly = c.req.query("detail") === "summary";
    const { captionTimes, positionsOnly } = parseInput(
      z.object({
        captionTimes: CaptionTimesSchema,
        positionsOnly: z.union([z.boolean(), z.literal("runs")]).optional(),
      }),
      body,
    );
    const transcript = (await store.document(project)).transcripts.find(
      (item) => item.id === transcriptId,
    );
    if (!transcript) throw new HttpError(404, "Transcript not found.");
    let review: Awaited<ReturnType<typeof transcripts.cutWords>>["review"];
    let label = "";
    const view = await reviews.editComposition(
      project,
      transcript.sourceFile,
      c.req.header(AGENT_HEADER),
      async () => {
        const result = await transcripts.cutWords(
          project,
          transcriptId,
          input,
          agentWho(c, project),
          { captionTimes, summaryOnly },
        );
        review = result.review;
        label = result.label;
        return result;
      },
      input.noteId,
      {
        label: () => label,
        shiftedClips: () => review?.shifted,
        marks: () => review?.marks,
        movement: () => review?.movement,
      },
    );
    // The sentence that names other tracks the cut reached, as a timeline edit's reply has it.
    if (label) c.header(EDIT_SUMMARY_HEADER, encodeURIComponent(label));
    if (summaryOnly) return c.json(editSummary(view, input.action));
    if (positionsOnly && input.expectedWordsVersion === view.wordsVersion) {
      const { words, clips, ...edit } = view;
      return c.json({
        ...edit,
        ...transcriptChanges({ words, clips }, positionsOnly === "runs"),
      });
    }
    return c.json(view);
  });
  const editorHistory = (c: Context) =>
    c.req.header(EDITOR_HISTORY_HEADER) === "1" ? "editor" : undefined;
  api.get("/projects/:id/history", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { who } = historyActor(reviews, c, project);
    const history = await store.historyIfAvailable(project);
    const { limit, before } = c.req.query();
    const page =
      limit === undefined && before === undefined
        ? undefined
        : parseInput(HistoryPageSchema, {
            limit: limit === undefined ? undefined : Number(limit),
            before,
          });
    const view = page ?? editorHistory(c);
    const summary = await historySummary(project, history?.list(), who, view);
    c.header("vary", EDITOR_HISTORY_HEADER);
    return view === "editor" ? revalidatedJson(c, summary) : c.json(summary);
  });
  for (const direction of ["undo", "redo"] as const) {
    api.post(`/projects/:id/history/${direction}`, async (c) => {
      const project = await store.get(c.req.param("id"));
      const body = await c.req.text();
      const input = parseInput(
        HistoryRequestSchema,
        body ? JSON.parse(body) : {},
      );
      const actor = historyActor(reviews, c, project);
      const composition = input.composition
        ? canonicalProjectPath(input.composition)
        : undefined;
      const origin =
        composition && !input.withEntries && actor.review.kind === "human"
          ? parseInput(
              TabOriginSchema.optional(),
              c.req.header(TAB_ORIGIN_HEADER),
            )
          : undefined;
      // The response carries the timeline and history that the composition and the project
      // document make together, so the tab can take their file events as its own.
      const answered = new Set([composition, PROJECT_DOCUMENT_PATH]);
      const confirmWrites: (() => void)[] = [];
      const result = await replayHistory(
        reviews,
        project,
        actor,
        direction,
        input,
        origin
          ? (path, absolute, version) => {
              if (!answered.has(path)) return;
              const confirm = captureTimelineWrite(
                absolute,
                () => version,
                origin,
              );
              if (confirm) confirmWrites.push(confirm);
            }
          : undefined,
      );
      if (!result.ok) return c.json(result, 409);
      // A timeline the step removed, such as an undone duplicate, takes its view settings along.
      for (const { path, after } of result.entry?.files ?? [])
        if (isTimelinePath(path) && after === null)
          await projectViews.forgetTimeline(project, path);
      const effects =
        result.entry &&
        (await timelineReplayEffects(
          await store.history(project),
          result.entry.files,
        ));
      if (result.skipped) {
        const history = await store.history(project);
        return c.json({
          ...result,
          history: await historySummary(
            project,
            history.list(),
            actor.who,
            editorHistory(c),
          ),
        });
      }
      if (!composition || !timelineSnapshot || !result.entry)
        return c.json({ ...result, ...effects });
      const view = await timelineSnapshot(project, composition).catch(
        (error: unknown) => {
          // The inverse already landed. A missing or unreadable composition is shown by the normal refresh.
          if (error instanceof HttpError) return null;
          throw error;
        },
      );
      const history = await store.history(project);
      const activeView = view && !view.error ? view : null;
      const response = c.json({
        ...result,
        ...effects,
        view: activeView,
        ...(activeView?.timeline &&
          input.captionTimes && {
            nearbyCaptions: await nearbyCaptions(
              project,
              composition,
              activeView.timeline,
              input.captionTimes,
            ),
          }),
        history: await historySummary(
          project,
          history.list(),
          actor.who,
          editorHistory(c),
        ),
      });
      if (
        activeView &&
        result.entry.files.every(
          ({ path, before, after }) => answered.has(path) && before && after,
        )
      )
        for (const confirm of confirmWrites) confirm();
      return response;
    });
  }
  return api;
}
