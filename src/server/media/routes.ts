import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { extname, relative } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import {
  isMissing,
  projectPath,
  projectStatePath,
  resolveProjectPath,
} from "../projects/path";
import type { ProjectStore } from "../projects/store";
import type { Project } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { createMediaService } from "./service";
import type { MediaService } from "./service";
import { isFragmented } from "./filmstrip";
import { peakRange } from "./range";
import { piecePlaylist } from "./pieces";
import { decodeSoundPart, soundPartRange } from "./soundPart";
import { pictureSourceWire, sourcePictures } from "./pictureIndex";
import type { SourcePictures } from "./pictureIndex";
import { mediaFileDetails } from "../timeline/media";
import { footageSourceType, isMediaItem, mediaKind } from "../../shared/media";
import { mediaCacheKey, mediaFingerprint, pictureRevision } from "./cacheKeys";

const PathSchema = z.string().min(1).max(4096);
const KeySchema = z.string().regex(/^[a-f0-9]{64}$/);
const TimeSchema = z.coerce.number().finite().nonnegative();
const RangeSchema = z
  .object({
    level: z.coerce.number().int().nonnegative().default(0),
    start: TimeSchema.default(0),
    end: TimeSchema.default(Number.MAX_VALUE),
  })
  .refine(
    (range) => range.end >= range.start,
    "Range end must follow its start.",
  );
/** Both names must describe a visible video in this project, including through a link. */
export async function projectVideo(
  project: Project,
  path: string,
  { libraryOnly = false } = {},
) {
  const isVideo = (path: string) =>
    mediaKind(path)?.kind === "video" &&
    (!libraryOnly || isMediaItem(path)) &&
    !path.split(/[\\/]/).some((part) => part.startsWith("."));
  if (!isVideo(path))
    throw new HttpError(404, "Choose a video in the project.");
  const source = await resolveProjectPath(project, path);
  if (!isVideo(source.path))
    throw new HttpError(404, "Choose a video in the project.");
  return source.path;
}
function headers(etag: string, type: string) {
  return {
    "content-type": type,
    "cache-control": "private, max-age=0, must-revalidate",
    etag,
  };
}
export function createMediaRoutes(
  store: ProjectStore,
  media: MediaService = createMediaService(),
) {
  const api = new Hono();
  api.post("/media/viewer-active", (c) => {
    media.viewerActive();
    return c.body(null, 204);
  });
  for (const route of [
    "probe",
    "peaks",
    "filmstrip",
    "frame",
    "library-frame",
    "thumbnail",
    "scrub",
    "proxy",
    "pcm",
  ] as const)
    api.get(`/projects/:id/media/${route}`, async (c) => {
      const kind = route === "library-frame" ? "frame" : route;
      c.header("cache-control", "no-store");
      const project = await store.get(c.req.param("id"));
      const requested = PathSchema.parse(c.req.query("path"));
      const path =
        route === "thumbnail" || route === "library-frame"
          ? await projectVideo(project, requested, {
              libraryOnly: route === "library-frame",
            })
          : requested;
      const query = c.req.query();
      const range =
        kind === "peaks" &&
        ["level", "start", "end"].some((field) => query[field] !== undefined)
          ? RangeSchema.parse(query)
          : undefined;
      const time =
        kind === "frame" ? TimeSchema.parse(c.req.query("time")) : undefined;
      const result = await media
        .request(project, path, kind, time)
        .catch(async (error: unknown) => {
          if (
            kind !== "proxy" ||
            !(error instanceof HttpError) ||
            error.status !== 422
          )
            throw error;
          // A file the browser decodes but the pipeline cannot read as it is wrapped.
          const video = await projectVideo(project, path);
          if (
            extname(path).toLowerCase() !== ".mkv" &&
            !(await isFragmented(await projectPath(project, video)))
          )
            throw error;
          return media.request(project, video, "copy");
        });
      if (!result.artifact && result.state.status === "failed")
        return c.json({ key: result.key, job: result.state }, 422);
      const etag = `"${result.key}"`;
      // A filmstrip's layout answers at once; each sheet follows as it is made. The finished
      // strip can hold fewer tiles than the probe promised, so the tag names the count.
      if (result.metadata) {
        const tag = `"${result.key}-${result.metadata.count}"`;
        const h = headers(tag, "application/json");
        if (c.req.header("if-none-match") === tag)
          return new Response(null, { status: 304, headers: h });
        return new Response(
          JSON.stringify({
            ...result.metadata,
            key: result.key,
            sheets: result.metadata.sheets.map((sheet) => ({
              ...sheet,
              spriteUrl: `/api/cutroom/projects/${encodeURIComponent(project.id)}/media/filmstrip/${result.key}/sprite?sheet=${sheet.index}`,
            })),
          }),
          { headers: h },
        );
      }
      if (!result.artifact) {
        c.header("retry-after", "1");
        const part =
          kind === "pcm" ? soundPartRange(c.req.header("range")) : null;
        const pcm = (samples: Uint8Array<ArrayBuffer>) =>
          c.body(samples, 206, { "content-type": "application/octet-stream" });
        if (part && result.job?.partialPcm) {
          const file = await projectStatePath(
            project,
            result.job.partialPcm,
            true,
          );
          const bytes = await Bun.file(file)
            .slice(part.start, part.start + part.length)
            .bytes()
            .catch((error: unknown) => {
              // The worker may not have opened the file yet, or just renamed it.
              if (!isMissing(error)) throw error;
            });
          // A short range would tell the player it reached the end of the recording.
          if (bytes?.length === part.length) return pcm(bytes);
        }
        // A part that cannot be read waits for the whole file, whose job says what is wrong.
        const samples =
          part &&
          result.info &&
          (await decodeSoundPart(
            await projectPath(project, path),
            part,
            c.req.raw.signal,
            {
              wav: !!result.info.soundCopy && result.info.soundCopy !== "m4a",
              audioStream: result.info.audioStream,
            },
            result.job,
          ).catch(() => null));
        if (samples) return pcm(samples);
        return c.json({ key: result.key, job: result.state }, 202);
      }
      // The Media panel probes what it shows, footage just imported included. Starting a video's
      // sound copy then lets the first preview page that places it name the copy.
      if (kind === "probe") void media.sound(project, path).catch(() => {});
      if (range) {
        const slice = await peakRange(
          result.artifact,
          range.level,
          range.start,
          range.end,
        );
        const etag = `"${result.key}-${slice.variant}"`;
        const h = headers(etag, "application/octet-stream");
        if (c.req.header("if-none-match") === etag) {
          await slice.body.cancel();
          return new Response(null, { status: 304, headers: h });
        }
        return new Response(slice.body, {
          headers: { ...h, "content-length": String(slice.length) },
        });
      }
      const h = headers(
        etag,
        kind === "frame" || kind === "thumbnail"
          ? "image/jpeg"
          : kind === "scrub" || kind === "proxy"
            ? "video/mp4"
            : kind === "peaks" || kind === "pcm"
              ? "application/octet-stream"
              : "application/json",
      );
      if (c.req.header("if-none-match") === etag)
        return new Response(null, { status: 304, headers: h });
      return new Response(Bun.file(result.artifact), { headers: h });
    });
  // The source viewer uses the preview's on-demand pieces until their MP4 is assembled.
  api.get("/projects/:id/media/editing-proxy", async (c) => {
    const project = await store.get(c.req.param("id"));
    const path = PathSchema.parse(c.req.query("path"));
    const source = await projectVideo(project, path);
    const query = new URLSearchParams({ path });
    const version = c.req.query("v");
    if (version) query.set("v", version);
    return (
      (await proxyPreview(media, project, source, {
        piece: c.req.query(PROXY_PIECE_PARAM) ?? null,
        pieceUri(piece) {
          query.set(PROXY_PIECE_PARAM, String(piece));
          return `?${query}`;
        },
        signal: c.req.raw.signal,
      })) ?? new Response(null, { status: 422 })
    );
  });
  // Lightweight stat-only version check so a pending probe never commits stale metadata.
  api.get("/projects/:id/media/version", async (c) => {
    c.header("cache-control", "no-store");
    const project = await store.get(c.req.param("id"));
    const path = PathSchema.parse(c.req.query("path"));
    let absolute: string;
    try {
      absolute = await projectPath(project, path);
    } catch {
      return c.json({ version: null, probeEtag: null });
    }
    try {
      const info = await stat(absolute, { bigint: true });
      if (!info.isFile()) return c.json({ version: null, probeEtag: null });
      return c.json({
        version: pictureRevision(path, info),
        probeEtag: `"${mediaCacheKey("probe", mediaFingerprint(absolute, info))}"`,
      });
    } catch {
      return c.json({ version: null, probeEtag: null });
    }
  });
  // Length, size, picture and sound of one media file, so an agent can plan a cut without probing it.
  api.get("/projects/:id/media/details", async (c) => {
    const path = PathSchema.refine(
      (value) => mediaKind(value) !== undefined,
      "Choose a media file.",
    ).parse(c.req.query("path"));
    const details = await mediaFileDetails(
      await store.get(c.req.param("id")),
      path,
    );
    if (!details)
      throw new HttpError(404, "Choose a media file in the project.");
    return c.json(details);
  });
  // The pictures export selects from the video, which the footage pipeline selects the same way.
  api.get("/projects/:id/media/frames", async (c) => {
    return framesOf(
      await store.get(c.req.param("id")),
      c.req.query("path"),
      c.req.header("if-none-match"),
    );
  });
  // The footage pipeline's reads: a project video's own bytes, in ranges. Only video containers
  // outside hidden folders, checked on the path asked for and on the file a link resolves to.
  api.get("/projects/:id/media/source", async (c) => {
    const project = await store.get(c.req.param("id"));
    const path = PathSchema.parse(c.req.query("path"));
    const type = footageSourceType(path);
    const file = type && (await projectPath(project, path));
    if (
      !file ||
      footageSourceType(relative(await realpath(project.path), file)) !==
        type ||
      !(await stat(file)).isFile()
    )
      throw new HttpError(404, "Choose a video in the project.");
    return new Response(Bun.file(file), {
      headers: { "content-type": type, "cache-control": "no-store" },
    });
  });
  api.get("/projects/:id/media/filmstrip/:key/sprite", async (c) => {
    const project = await store.get(c.req.param("id"));
    const key = KeySchema.parse(c.req.param("key"));
    const sheet = z.coerce
      .number()
      .int()
      .nonnegative()
      .safe()
      .default(0)
      .parse(c.req.query("sheet"));
    const h = {
      ...headers(`"${key}-${sheet}"`, "image/jpeg"),
      "cache-control": "private, max-age=31536000, immutable",
    };
    const file = await media.sprite(project, key, sheet);
    if (!file)
      return new Response(null, {
        status: 202,
        headers: { "retry-after": "1", "cache-control": "no-store" },
      });
    return new Response(
      c.req.header("if-none-match") === h.etag ? null : Bun.file(file),
      {
        status: c.req.header("if-none-match") === h.etag ? 304 : 200,
        headers: h,
      },
    );
  });
  return Object.assign(api, { media, dispose: () => media.dispose() });
}

/** Each index's response body, encoded once while the index is in memory. */
const wires = new WeakMap<SourcePictures, { body: string; etag: string }>();

/**
 * A project video's picture index and playable end, from which the viewer selects the pictures
 * export writes. JSON `null` for a file with no video; files that are not media answer 422. The
 * body names one file revision, so a document that has it already revalidates for nothing.
 */
export async function framesOf(
  project: Project,
  path: string | undefined,
  ifNoneMatch: string | null | undefined,
) {
  const file = await projectPath(project, PathSchema.parse(path));
  const source = await sourcePictures(file, { projectDir: project.path }).catch(
    () => {
      throw new HttpError(422, "The file has no readable video.");
    },
  );
  let wire = source && wires.get(source);
  if (source && !wire) {
    const body = JSON.stringify(pictureSourceWire(source));
    wire = {
      body,
      etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`,
    };
    wires.set(source, wire);
  }
  const headers = new Headers({
    "content-type": "application/json",
    "cache-control": "private, no-cache",
  });
  if (!wire) return new Response("null", { headers });
  headers.set("etag", wire.etag);
  return ifNoneMatch === wire.etag
    ? new Response(null, { status: 304, headers })
    : new Response(wire.body, { headers });
}

/**
 * Scrub proxies for the sandboxed preview, below its capability: `scrub?path=` answers the
 * proxy's key once it exists, and `scrub/<key>` serves that MP4 with byte ranges.
 */
export async function scrubPreview(
  media: MediaService,
  project: Project,
  route: string,
  path: string | null,
): Promise<Response> {
  try {
    const key = /^scrub\/([a-f0-9]{64})$/.exec(route)?.[1];
    if (key)
      return new Response(Bun.file(await media.scrub(project, key)), {
        headers: {
          "content-type": "video/mp4",
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    if (route !== "scrub") throw new HttpError(404, "Not found.");
    const result = await media.request(
      project,
      PathSchema.parse(path),
      "scrub",
    );
    const headers = { "cache-control": "no-store" };
    if (result.artifact) return Response.json({ key: result.key }, { headers });
    return Response.json(
      { key: result.key, job: result.state },
      result.state.status === "failed"
        ? { status: 422, headers }
        : { status: 202, headers: { ...headers, "retry-after": "1" } },
    );
  } catch (error) {
    if (error instanceof HttpError)
      return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof z.ZodError)
      return Response.json({ error: "Choose a media path." }, { status: 400 });
    throw error;
  }
}

const ProxySamplesQuery = z.object({
  path: PathSchema,
  at: z.coerce.number().finite(),
});

export async function proxySamplesPreview(
  media: MediaService,
  project: Project,
  query: URLSearchParams,
) {
  const parsed = ProxySamplesQuery.safeParse(Object.fromEntries(query));
  const headers = { "cache-control": "no-store" };
  if (!parsed.success)
    return new Response("Choose a media path and time.", {
      status: 400,
      headers,
    });
  try {
    const page = await media.proxySamples(
      project,
      parsed.data.path,
      parsed.data.at,
    );
    return page
      ? Response.json(page, { headers })
      : new Response(null, { status: 204, headers });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return new Response(error.message, { status: error.status, headers });
  }
}

/** Response headers the sandboxed preview's runtime reads from an editing proxy request. */
export const proxyExposedHeaders = "retry-after, x-hf-proxy-progress";
/** The query naming one piece of an editing proxy, or `init` for their shared header. */
export const PROXY_PIECE_PARAM = "cutroom-piece";
const PieceSchema = z.union([
  z.literal("init"),
  z.coerce.number().int().nonnegative().safe(),
]);

/**
 * The editing proxy for HyperFrames' runtime, which asks `<asset>?hf-proxy=h264` for a video its
 * browser cannot decode. While the proxy is made, once its pieces are planned, the answer is an
 * HLS playlist of them, which the preview's `<video>` plays as it would the file: each piece is
 * fetched as the playhead needs it and made first. Then the MP4, with byte ranges. 202 with
 * progress until either exists. Null for a video Cutroom makes no proxy of, which HyperFrames' own
 * transcoder keeps.
 */
export async function proxyPreview(
  media: MediaService,
  project: Project,
  path: string,
  {
    pieceUri,
    piece,
    signal,
  }: {
    pieceUri: (piece: number | "init") => string;
    piece: string | null;
    signal: AbortSignal;
  },
): Promise<Response | null> {
  const headers = { "cache-control": "no-store" };
  if (piece !== null) {
    const parsed = PieceSchema.safeParse(piece);
    if (!parsed.success)
      return new Response("Choose a piece.", { status: 400, headers });
    const body = await media
      .proxyPiece(project, path, parsed.data, signal)
      .catch((error: unknown) => {
        if (error instanceof HttpError)
          return new Response(error.message, { status: error.status, headers });
        // The preview stopped asking, for instance after moving on to another piece.
        if (signal.aborted) return new Response(null, { status: 204, headers });
        throw error;
      });
    if (!body || body instanceof Response) return body;
    return new Response(body, {
      headers: { ...headers, "content-type": "video/mp4" },
    });
  }
  const result = await media
    .proxyPoll(project, path)
    .catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 422) return null;
      throw error;
    });
  if (!result) return null;
  if (result.artifact)
    return new Response(Bun.file(result.artifact), {
      headers: { ...headers, "content-type": "video/mp4" },
    });
  if (result.state.status === "failed")
    return new Response(result.state.error, { status: 502, headers });
  if (result.pieces?.cuts.length)
    return new Response(piecePlaylist(result.pieces, pieceUri), {
      headers: { ...headers, "content-type": "application/vnd.apple.mpegurl" },
    });
  return new Response(null, {
    status: 202,
    headers: {
      ...headers,
      // Planning the pieces reads the file's packets, well under a second.
      "retry-after": result.pieces ? "1" : "0.25",
      "x-hf-proxy-progress": result.state.progress.toFixed(3),
    },
  });
}
