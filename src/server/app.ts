import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PREVIEW_NONCE_HEADER,
  previewProof,
} from "@hyperframes/core/preview-proof";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { z } from "zod";
import { installedLauncher, managedInstall } from "../../scripts/install";
import { formatValidationError } from "../shared/validationError";
import { HttpError } from "../shared/errors";
import { NO_ENV_FILE } from "../local/server";
import { version } from "../shared/version";
import { AGENT_HEADER } from "../shared/review";
import { createAgentRoutes, createAgentService } from "./agents";
import { createHyperframesApi } from "./hyperframes/api";
import { sweepStaging } from "./hyperframes/ownedDirectories";
import { createMcpHttpHandler } from "./mcp/server";
import { createReviewService } from "./projects/review";
import { createProjectRoutes } from "./projects/routes";
import { createMediaImportRoutes } from "./projects/mediaImportRoutes";
import { createWebMediaRoutes } from "./projects/webMediaRoutes";
import { sweepLeftovers } from "./projects/leftovers";
import { sweepMediaImports } from "./projects/mediaImport";
import { createDuplicateRoutes, sweepDuplicates } from "./projects/duplicate";
import type { Project, RunningWork } from "../shared/project";
import { projectStatePath, unavailableProjectFile } from "./projects/path";
import { createProjectStore, trackEditReceipt } from "./projects/store";
import {
  EDIT_HISTORY_HEADER,
  EDIT_WARNING_HEADER,
} from "../shared/timeline/schema";
import { createTimelineRoutes } from "./timeline/routes";
import { createCaptionRoutes } from "./captions/routes";
import { createWorkspaceRoutes } from "./workspace";
import { createVariableRoutes } from "./projects/variables";
import { createMotionRoutes } from "./projects/motion";
import { createLayerTextRoutes } from "./projects/layerText";
import {
  createTranscriptService,
  sweepTranscriptions,
} from "./transcript/service";
import { createMediaRoutes } from "./media/routes";
import { createJoinRoutes } from "./timeline/joins";
import { createSyncRoutes } from "./media/sync";
import { createMatteRoutes } from "./matte/routes";
import { sweepDownloads } from "./matte/model";
import { createMatteService } from "./matte/service";
import { sweepCutouts } from "./matte/export";
import { createFontRoutes } from "./fonts/routes";
import { createBeatRoutes } from "./beats/routes";
import { createGradeRoutes } from "./grade/routes";
import { createLibrary } from "./library/registry";
import { createLibraryPreviews } from "./library/preview";
import { createLibraryRoutes } from "./library/routes";
import { allowsLocalRequest } from "./localAccess";
import { createPlaybackLogRoutes } from "./playbackLog";

export async function createApp(
  options: {
    dataDir?: string;
    projectsDir?: string;
    port?: number;
    staticDir?: string;
    allowDevOrigin?: boolean;
    isChanging?: () => boolean;
  } = {},
) {
  process.env.HYPERFRAMES_NO_TELEMETRY = "1";
  process.env.DO_NOT_TRACK = "1";
  const defaultDataDir = join(homedir(), ".local", "share", "cutroom");
  const defaultProjectsDir = join(homedir(), "Videos", "Cutroom");
  const dataDir = resolve(
    options.dataDir ?? process.env.CUTROOM_DATA_DIR ?? defaultDataDir,
  );
  const projectsDir = resolve(
    options.projectsDir ??
      process.env.CUTROOM_PROJECTS_DIR ??
      defaultProjectsDir,
  );
  const port = options.port ?? Number(process.env.CUTROOM_PORT || 4317);
  const baseUrl = `http://127.0.0.1:${port}`;
  const projects = await createProjectStore({ dataDir, projectsDir });
  const listed = projects.registered();
  await Promise.all(listed.map(sweepMediaImports));
  // Cutouts of exports a closed server never finished.
  await Promise.all(
    listed.map((project) =>
      sweepCutouts(project).catch((error: unknown) =>
        console.warn(
          `Could not clean up unfinished cutouts in ${project.path}:`,
          error,
        ),
      ),
    ),
  );
  await Promise.all(
    listed.flatMap((project) =>
      ["renders", ".cutroom/renders"].map((folder) =>
        projectStatePath(project, folder)
          .then(sweepStaging)
          .catch((error: unknown) => {
            if (!unavailableProjectFile(error))
              console.warn(
                `Could not clean up unfinished exports in ${project.path}:`,
                error,
              );
          }),
      ),
    ),
  );
  await sweepDownloads();
  await sweepDuplicates([
    projects.projectsDir,
    ...listed.map(({ path }) => dirname(path)),
  ]);
  // In the background: a project can hold tens of gigabytes of them.
  void (async () => {
    await sweepTranscriptions();
    for (const project of listed) await sweepLeftovers(project);
  })().catch((error: unknown) =>
    console.warn("Could not clear unfinished files:", error),
  );
  const review = createReviewService(projects);
  const mediaImport = createMediaImportRoutes(projects, review);
  const agents = await createAgentService({
    projects,
    review,
    dataDir,
    studioUrl: baseUrl,
  });
  const media = createMediaRoutes(projects);
  const matteService = createMatteService();
  const editor = createHyperframesApi(
    projects,
    review,
    media.media,
    undefined,
    matteService,
  );
  const app = new Hono();
  let closing = false;
  let shutdown: Promise<void> | undefined;
  app.use("*", async (c, next) => {
    if (closing)
      return c.json(
        { error: "Cutroom is closing. Reopen the app to continue." },
        503,
      );
    if (!allowsLocalRequest(c.req.raw, baseUrl, options.allowDevOrigin))
      return c.json(
        {
          error:
            "This request cannot access your local workspace. Mutations require Cutroom's Origin header.",
        },
        403,
      );
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    // Restricts self-navigation by sandboxed preview frames as well as their initial load.
    if (!new URL(c.req.url).pathname.startsWith("/api/"))
      c.header(
        "content-security-policy",
        "frame-src 'self'; object-src 'none'",
      );
    await next();
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.header(AGENT_HEADER) !== undefined) editor.serveAgents();
    const { id: entryId, warnings } = await trackEditReceipt(next);
    if (entryId && !c.res.headers.has(EDIT_HISTORY_HEADER))
      c.header(EDIT_HISTORY_HEADER, entryId);
    if (c.res.ok && warnings.length)
      c.header(EDIT_WARNING_HEADER, warnings.join(" "));
  });
  app.onError((error, c) => {
    if (error instanceof HttpError)
      return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError)
      return c.json({ error: formatValidationError(error) }, 400);
    if (error instanceof SyntaxError)
      return c.json({ error: "The request body is not valid JSON." }, 400);
    console.error(error);
    if (
      /\b(?:ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded/i.test(
        error.message,
      )
    )
      return c.json(
        {
          error:
            "Not saved: the disk is full. Free some space, then try again.",
        },
        507,
      );
    return c.json({ error: error.message }, 500);
  });
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const install = managedInstall(root);
  const mcpCommand = () => {
    const launcher = install && installedLauncher(install.installRoot);
    const settings = [
      ...(dataDir === defaultDataDir ? [] : [`CUTROOM_DATA_DIR=${dataDir}`]),
      ...(projectsDir === defaultProjectsDir
        ? []
        : [`CUTROOM_PROJECTS_DIR=${projectsDir}`]),
      ...(port === 4317 ? [] : [`CUTROOM_PORT=${port}`]),
    ];
    return [
      ...(settings.length ? ["env", ...settings] : []),
      ...(launcher
        ? [Bun.which("cutroom") === launcher ? "cutroom" : launcher, "mcp"]
        : [
            install ? join(install.runtimeBin, "bun") : process.execPath,
            NO_ENV_FILE,
            join(install?.root ?? root, "src/server/mcp/stdio.ts"),
          ]),
    ]
      .map((argument) =>
        /^[\w@%+=:,./-]+$/.test(argument)
          ? argument
          : `'${argument.replaceAll("'", "'\\''")}'`,
      )
      .join(" ");
  };
  /** Work in a project that must finish before it can leave the list or be copied. */
  const busy = (project: Project, then: string, caller?: "agent") => {
    if (editor.runningExport(project.id))
      return `"${project.name}" is exporting. Wait for the export to finish or cancel it, then ${then}.`;
    // The agent asking is waiting on this request, so it is not writing.
    if (caller === "agent") return;
    const working = agents.working(project.id);
    if (working)
      return `An agent is working in "${project.name}" (${working.title}). Stop it or wait for it to finish, then ${then}.`;
  };
  const duplicates = createDuplicateRoutes(
    projects,
    review,
    (project, native) =>
      busy(project, "duplicate it", native ? "agent" : undefined),
  );
  const timeline = createTimelineRoutes(
    projects,
    review,
    editor.checkPlacement,
    media.media,
  );
  const transcripts = createTranscriptService(projects, timeline.editInWindow, {
    media: media.media,
  });
  const mattes = createMatteRoutes(
    projects,
    timeline.timelineSnapshot,
    matteService,
  );
  const variables = createVariableRoutes(projects, review);
  const webMedia = createWebMediaRoutes(projects, review);
  const activeWork = async () => ({
    exporting: !!editor.runningExport(),
    agentRunning: !!agents.working(),
    transcribing: transcripts.running(),
    importing: mediaImport.running() || webMedia.running(),
    removingBackground: matteService.running(),
    duplicating: duplicates.running(),
    changing: options.isChanging?.() ?? false,
  });
  app.route(
    "/api/cutroom",
    createWorkspaceRoutes({
      projects,
      review,
      dataDir,
      projectsDir,
      get mcpCommand() {
        return mcpCommand();
      },
      subscribePreview: editor.subscribe,
      subscribeAnimationFeedback: timeline.subscribeAnimationFeedback,
      subscribeHomeExports: editor.subscribeHomeExports,
      subscribeExports: editor.subscribeExports,
      subscribeVariables: variables.subscribe,
      subscribeMattes: mattes.mattes.subscribe,
      activeWork,
    }),
  );
  app.route(
    "/api/cutroom",
    createProjectRoutes(
      projects,
      review,
      transcripts,
      media.media.proxyState,
      timeline.timelineSnapshot,
      (project) => busy(project, "remove the project"),
      (project) => editor.runningExport(project.id)?.composition,
      media.media.filmstripState,
      editor.reservedNames,
    ),
  );
  app.get("/api/cutroom/projects/:id/running", async (c) => {
    const { id } = await projects.get(c.req.param("id"));
    return c.json({
      transcription: transcripts.runningJob(id),
      mediaImport: mediaImport.ofWindow(id),
    } satisfies RunningWork);
  });
  app.route("/api/cutroom", duplicates.api);
  app.route("/api/cutroom", webMedia.api);
  app.route("/api/cutroom", timeline);
  app.route("/api/cutroom", variables);
  app.route("/api/cutroom", createMotionRoutes(projects, review));
  app.route("/api/cutroom", createLayerTextRoutes(projects, review));
  app.route(
    "/api/cutroom",
    createCaptionRoutes(projects, review, transcripts, timeline.editInWindow),
  );
  app.route("/api/cutroom", createFontRoutes(projects, review));
  app.route("/api/cutroom", createGradeRoutes(projects, review));
  app.route(
    "/api/cutroom",
    createBeatRoutes(projects, review, timeline.timelineSnapshot),
  );
  app.route(
    "/api/cutroom",
    createSyncRoutes(projects, media.media, timeline.timelineSnapshot),
  );
  // Before the agent routes, whose guard refuses agents' writes to every route mounted after them.
  app.route("/api/cutroom", mattes);
  const library = createLibrary({ dataDir });
  await library
    .removeOtherReleases()
    .catch((error: unknown) =>
      console.error("Cannot remove old library caches:", error),
    );
  app.route(
    "/api/cutroom",
    createLibraryRoutes(projects, review, library, timeline),
  );
  // Before the project previews, which answer every other /api/isolated/ key.
  app.route("/api", createLibraryPreviews(library));
  app.route("/api/cutroom", createAgentRoutes(agents));
  app.route("/api/cutroom", media);
  app.route(
    "/api/cutroom",
    createJoinRoutes(projects, media.media, timeline.timelineSnapshot),
  );
  app.route("/api", editor);
  app.route(
    "/api/cutroom",
    createPlaybackLogRoutes(dataDir, media.media.workedWithin),
  );
  const mcp = createMcpHttpHandler({ baseUrl });
  app.all("/mcp", (c) => mcp(c.req.raw));
  // The HyperFrames CLI verifies the local server before it reads a project's selection.
  // Only attest to Cutroom's listener, regardless of the request's Host header.
  app.get("/__hyperframes_config", (c) => {
    const nonce = c.req.header(PREVIEW_NONCE_HEADER);
    if (!nonce) return c.notFound();
    const config = { app: "cutroom", version };
    const proof = previewProof(nonce, { address: "127.0.0.1", port }, config);
    if (!proof) return c.notFound();
    c.header("cache-control", "no-store");
    return c.json({ ...config, proof });
  });
  app.get("/health", (c) => c.json({ ok: true, app: "cutroom", version }));
  app.all("/api/*", (c) =>
    c.json({ error: "This API route does not exist." }, 404),
  );
  const staticDir = options.staticDir ?? resolve(root, "dist");
  const builtFiles = (path?: string) =>
    serveStatic({
      root: staticDir,
      path,
      // Names in assets/ carry a hash of their content. Kept, the browser compiles them only once.
      onFound: (file, c) =>
        c.header(
          "cache-control",
          basename(dirname(file)) === "assets"
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        ),
    });
  app.get("*", builtFiles());
  app.get("*", builtFiles("index.html"));
  return {
    app,
    dataDir,
    projects,
    agents,
    review,
    editor,
    mediaImport,
    activeWork,
    mcpSessions: mcp.sessions,
    dispose() {
      closing = true;
      return (shutdown ??= (async () => {
        const failures: unknown[] = [];
        for (const cleanup of [
          () => mediaImport.dispose(),
          () => webMedia.dispose(),
          () => duplicates.dispose(),
          () => agents.dispose(),
          () => transcripts.dispose(),
          () => mcp.dispose(),
          () => editor.dispose(),
          () => media.dispose(),
          () => mattes.mattes.close(),
          () => projects.close(),
        ]) {
          try {
            await cleanup();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length)
          throw new AggregateError(
            failures,
            "Cutroom could not finish closing every service.",
          );
      })());
    },
  };
}
