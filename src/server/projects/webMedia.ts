import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { extname, join, posix } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import {
  downloadToTemp,
  isBlockedNetworkHost,
  isUrlNotPermittedError,
  runFfprobe,
} from "@hyperframes/engine";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import { decodeAuthoredAttribute } from "@hyperframes/parsers";
import { fileContentVersion } from "@hyperframes/studio-server";
import type { FileMutationInput } from "@hyperframes/studio-server";
import { z } from "zod";
import { openImportSource } from "../../local/mediaImport";
import { HttpError } from "../../shared/errors";
import { FONT_FILE_EXTENSIONS } from "../../shared/fonts";
import { isWebAddress, mediaKind, sourceUrl } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { WebMedia } from "../../shared/webMedia";
import { fontFileExtension } from "../fonts/fontFile";
import type { HistoryWho } from "../history/historyLog";
import { bundledGsapFile } from "../library/scripts";
import { localMediaInputOptions } from "../media/input";
import { importMedia } from "./mediaImport";
import { projectSources } from "./mediaFiles";
import { imageOverridesAt, mapReferences } from "./mediaReferences";
import type { ReferencePlace } from "./mediaReferences";
import { projectStatePath } from "./path";
import type { ReviewService } from "./review";
import { sceneSources } from "./sceneSources";
import type { ProjectStore } from "./store";
import { VERSIONS_ATTRIBUTE } from "../timeline/versions";

const STAGING = ".cutroom/cache/web-media";
const STYLESHEET_BYTES = 4 * 1024 * 1024;
const DOWNLOADS_AT_ONCE = 4;

const NAMES_WEB_ADDRESS = /(?:https?:)?\/\/(?!www\.w3\.org\/)[\w[]/i;
const SCANNED = /\.(?:html?|css|svg|[cm]?[jt]sx?)$/i;

const LOADED_ATTRIBUTES: Record<string, readonly string[]> = {
  video: ["src", "poster"],
  audio: ["src"],
  source: ["src", "srcset"],
  img: ["src", "srcset"],
  image: ["href", "xlink:href"],
};
const VALUE_ATTRIBUTES = [
  "data-composition-variables",
  "data-variable-values",
  VERSIONS_ATTRIBUTE,
];

type LoadedKind = "stylesheet" | "media";
type WebKind = LoadedKind | "script";

function webAddress(value: string) {
  if (!isWebAddress(value) || value.includes("${")) return null;
  const url = URL.parse(value, "https://localhost");
  if (!url || url.pathname.toLowerCase().endsWith(".eot")) return null;
  const { hash } = url;
  url.hash = "";
  return { address: url.href, hash };
}

const attributeOf = (
  { tag }: Extract<ReferencePlace, object>,
  name: string,
) => {
  const attribute = tag.attributes.find((item) => item.name === name);
  return attribute?.kind === "value"
    ? decodeAuthoredAttribute(attribute.value)
    : undefined;
};

const isStylesheetLink = (place: Extract<ReferencePlace, object>) =>
  place.tag.name === "link" &&
  /(?:^|\s)stylesheet(?:\s|$)/i.test(attributeOf(place, "rel") ?? "");

const namesAsset = (address: string) => {
  const { pathname } = new URL(address);
  return (
    mediaKind(pathname) !== undefined ||
    FONT_FILE_EXTENSIONS.some((extension) => pathname.endsWith(extension))
  );
};

function fontsAlreadyEmbedded(address: string) {
  const { hostname, pathname, searchParams } = new URL(address);
  return (
    hostname === "fonts.googleapis.com" &&
    /^\/css2?$/.test(pathname) &&
    !searchParams
      .getAll("family")
      .some((family) => /(?:^|\|)Material (?:Icons|Symbols)/.test(family))
  );
}

function webKind(address: string, place: ReferencePlace): WebKind | null {
  if (place === "css") return "media";
  if (place === "css-import")
    return fontsAlreadyEmbedded(address) ? null : "stylesheet";
  if (place === "script") return namesAsset(address) ? "media" : null;
  const { tag, attribute } = place;
  if (tag.name === "script" && attribute === "src")
    return bundledGsapFile(address) ? null : "script";
  if (attribute === "href" && isStylesheetLink(place))
    return fontsAlreadyEmbedded(address) ? null : "stylesheet";
  return VALUE_ATTRIBUTES.includes(attribute) ||
    LOADED_ATTRIBUTES[tag.name]?.includes(attribute)
    ? "media"
    : null;
}

const NEVER_FETCHED = {
  network:
    "This address is on this computer or its network, which Cutroom never downloads from. Import the file in Media instead.",
  insecure: "Cutroom downloads only from addresses that start with https.",
};

function refusal(address: string) {
  const { protocol, hostname } = new URL(address);
  if (isBlockedNetworkHost(hostname)) return NEVER_FETCHED.network;
  if (protocol !== "https:") return NEVER_FETCHED.insecure;
}

async function webSources(project: Project) {
  const { sources } = await projectSources(project);
  const resolveScene = sceneSources(project.path);
  return sources
    .filter(
      ({ path, before }) =>
        SCANNED.test(path) &&
        !path.split("/").some(isProjectIgnoredDir) &&
        NAMES_WEB_ADDRESS.test(before),
    )
    .map((source) => ({
      ...source,
      sceneImages: imageOverridesAt(source.path, resolveScene),
    }));
}

async function findWebFiles(project: Project) {
  const files = new Map<
    string,
    { uses: number; kind: LoadedKind; inScript: boolean }
  >();
  const scripts = new Set<string>();
  for (const { path, before, sceneImages } of await webSources(project))
    mapReferences(before, path, sceneImages, (value, _url, _from, place) => {
      const web = webAddress(value);
      const kind = web && webKind(web.address, place);
      if (!kind) return value;
      if (kind === "script") scripts.add(web.address);
      else {
        const file = files.get(web.address);
        files.set(web.address, {
          uses: (file?.uses ?? 0) + 1,
          kind: file?.kind ?? kind,
          inScript: place === "script" || (file?.inScript ?? false),
        });
      }
      return value;
    });
  return { files, scripts };
}
type WebFiles = Awaited<ReturnType<typeof findWebFiles>>;

async function localCopyEdits(
  project: Project,
  copies: ReadonlyMap<string, string>,
) {
  const edits: FileMutationInput[] = [];
  for (const { path, absolute, before, sceneImages } of await webSources(
    project,
  )) {
    const copyOf = (value: string, place: ReferencePlace) => {
      const web = webAddress(value);
      if (!web || !webKind(web.address, place)) return;
      const copy = copies.get(web.address);
      return copy === undefined ? undefined : { copy, hash: web.hash };
    };
    const after = mapReferences(
      before,
      path,
      sceneImages,
      (value, _url, fromFile, place) => {
        if (
          typeof place === "object" &&
          place.attribute === "integrity" &&
          copyOf(attributeOf(place, "href") ?? "", {
            ...place,
            attribute: "href",
          })
        )
          return "";
        const local = copyOf(value, place);
        if (!local) return value;
        const resolvedAgainst = place === "script" ? "index.html" : fromFile;
        return sourceUrl(resolvedAgainst, local.copy) + local.hash;
      },
    );
    if (after !== before)
      edits.push({
        sourceFile: path,
        absPath: absolute,
        before,
        after,
        expectedVersion: fileContentVersion(before),
      });
  }
  return edits;
}

const ProbeSchema = z.object({
  format: z.object({ format_name: z.string() }),
  streams: z.array(z.object({ codec_type: z.string().optional() })),
});
const CONTAINERS: Record<string, string> = {
  mov: "mp4",
  matroska: "webm",
  mp3: "mp3",
  wav: "wav",
  flac: "flac",
  aac: "aac",
  ogg: "ogg",
};

const notMedia = () =>
  new Error("This address isn't a video, sound, picture or font.");

async function assetExtension(
  file: string,
  address: string,
  signal: AbortSignal,
) {
  const handle = await open(file);
  const head = Buffer.alloc(4096);
  const { bytesRead } = await handle
    .read(head, 0, head.length, 0)
    .finally(() => handle.close());
  const opening = head.toString("latin1", 0, bytesRead);
  const font = fontFileExtension(head);
  if (font) return font;
  const named = mediaKind(new URL(address).pathname);
  const written = extname(new URL(address).pathname).slice(1).toLowerCase();
  const image = opening.startsWith("\x89PNG")
    ? "png"
    : opening.startsWith("\xff\xd8\xff")
      ? "jpg"
      : opening.startsWith("GIF8")
        ? "gif"
        : opening.startsWith("RIFF") && opening.startsWith("WEBP", 8)
          ? "webp"
          : /^ftypavi[fs]/.test(opening.slice(4))
            ? "avif"
            : /<svg[\s>]/i.test(opening)
              ? "svg"
              : null;
  if (image) return named?.kind === "image" ? written : image;
  const probe = ProbeSchema.safeParse(
    await runFfprobe(
      file,
      [
        "-v",
        "error",
        ...localMediaInputOptions,
        "-show_entries",
        "format=format_name:stream=codec_type",
        "-of",
        "json",
      ],
      signal,
    ).then(JSON.parse, () => null),
  ).data;
  const holds = (type: string) =>
    probe?.streams.some((stream) => stream.codec_type === type) ?? false;
  if (!probe || !(holds("video") || holds("audio"))) throw notMedia();
  if (named && named.kind !== "image") return written;
  const container = CONTAINERS[probe.format.format_name.split(",")[0]!];
  if (!container) throw notMedia();
  return container === "mp4" && !holds("video") ? "m4a" : container;
}

function fileStem(address: string) {
  const last = posix.basename(new URL(address).pathname);
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    name = last.replaceAll("%", "");
  }
  const stem = name
    .slice(0, name.length - extname(name).length)
    .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return Array.from(stem).slice(0, 80).join("") || "web file";
}

const FailureSchema = z.object({
  kind: z.string(),
  message: z.string(),
  status: z.number().optional(),
});

function problemOf(error: unknown) {
  if (isUrlNotPermittedError(error))
    return "This address leads to this computer or its network, which Cutroom never downloads from.";
  const failure = FailureSchema.safeParse(error).data;
  if (!failure) return error instanceof Error ? error.message : String(error);
  const { kind, message, status = 0 } = failure;
  if (status === 401 || status === 403)
    return `The site refused the download (${status}). The file may be gone or need a sign-in.`;
  if (status === 404 || status === 410)
    return `The site no longer has this file (${status}).`;
  if (status >= 400) return `The site answered with an error (${status}).`;
  switch (kind) {
    case "invalid_payload":
      return "This address opens a web page, not a file. It may need a sign-in.";
    case "timeout":
      return "The download stalled or took too long.";
    case "network":
      return "Cutroom couldn't reach the site.";
    case "length_mismatch":
      return /limit/.test(message)
        ? "The file is larger than 8 GB."
        : "The download ended before the whole file arrived.";
    case "filesystem":
      return /free/.test(message)
        ? "There isn't enough free disk space."
        : "Cutroom couldn't save the file.";
    default:
      return "The site didn't send a file Cutroom can save.";
  }
}

const importable = (name: string) =>
  mediaKind(name) !== undefined ||
  FONT_FILE_EXTENSIONS.some((extension) => name.endsWith(extension)) ||
  name.endsWith(".css");

const mapStylesheet = (
  css: string,
  address: string,
  replace: (url: string, kind: LoadedKind) => string,
) =>
  mapReferences(
    css,
    "web.css",
    () => undefined,
    (value, _url, _from, place) => {
      if (/^(?:data:|blob:|#)/i.test(value)) return value;
      const web = webAddress(URL.parse(value, address)?.href ?? "");
      if (!web) return value;
      return (
        replace(web.address, place === "css-import" ? "stylesheet" : "media") +
        web.hash
      );
    },
  );

type Download = { file: string; extension: string };
type Progress = { done: number; total: number };

async function fetchWebFiles(
  wanted: ReadonlyMap<string, LoadedKind>,
  staging: string,
  progress: Progress,
  signal: AbortSignal,
) {
  const queue = Array.from(wanted, ([address, kind]) => ({ address, kind }));
  const seen = new Set(wanted.keys());
  const running = new Set<Promise<void>>();
  const downloads = new Map<string, Download>();
  const problems = new Map<string, string>();
  const fetchFile = async ({ address, kind }: (typeof queue)[number]) => {
    try {
      const refused = refusal(address);
      if (refused) throw new Error(refused);
      const file = await downloadToTemp(
        address,
        join(staging, randomUUID()),
        undefined,
        signal,
      );
      if (kind === "media") {
        const extension = await assetExtension(file, address, signal);
        downloads.set(address, { file, extension });
        return;
      }
      if ((await stat(file)).size > STYLESHEET_BYTES)
        throw new Error("The stylesheet is larger than 4 MB.");
      downloads.set(address, { file, extension: "css" });
      mapStylesheet(await readFile(file, "utf8"), address, (url, kind) => {
        if (!seen.has(url)) {
          seen.add(url);
          queue.push({ address: url, kind });
          progress.total++;
        }
        return url;
      });
    } catch (error) {
      if (!signal.aborted) problems.set(address, problemOf(error));
    } finally {
      progress.done++;
    }
  };
  for (;;) {
    while (!signal.aborted && running.size < DOWNLOADS_AT_ONCE) {
      const next = queue.shift();
      if (!next) break;
      const task = fetchFile(next).finally(() => running.delete(task));
      running.add(task);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  signal.throwIfAborted();
  return { downloads, problems };
}

type Caller = { token?: string; who?: HistoryWho };

async function importDownloads(
  store: ProjectStore,
  reviews: ReviewService,
  project: Project,
  downloads: ReadonlyMap<string, Download>,
  staging: string,
  { signal, token, who }: Caller & { signal: AbortSignal },
) {
  const taken = new Set(
    (
      await readdir(await projectStatePath(project, "assets", true)).catch(
        () => [],
      )
    ).map((name) => name.toLowerCase()),
  );
  const names = new Map<string, string>();
  for (const [address, { extension }] of downloads) {
    const stem = fileStem(address);
    let name = `${stem}.${extension}`;
    for (let copy = 2; taken.has(name.toLowerCase()); copy++)
      name = `${stem} ${copy}.${extension}`;
    taken.add(name.toLowerCase());
    names.set(address, name);
  }
  const ready = join(staging, "ready");
  await mkdir(ready);
  const sources = await Promise.all(
    Array.from(downloads, async ([address, { file, extension }]) => {
      const path = join(ready, names.get(address)!);
      if (extension === "css")
        await writeFile(
          path,
          mapStylesheet(await readFile(file, "utf8"), address, (url) => {
            const name = names.get(url);
            return name === undefined ? url : encodeURIComponent(name);
          }),
        );
      else await rename(file, path);
      const source = await openImportSource(path, undefined, importable);
      await source.file.close();
      return { path, identity: source.identity };
    }),
  );
  const { files } = await importMedia(
    store,
    reviews,
    project,
    { sources },
    { signal, agentToken: token, who, accepts: importable },
  );
  const copies = new Map(
    Array.from(names, ([address, name]) => [address, `assets/${name}`]),
  );
  if ([...copies.values()].some((path, index) => files[index] !== path))
    throw new HttpError(
      409,
      "The project's assets folder changed during the download. Try again.",
    );
  return copies;
}

type Job = {
  found: WebFiles;
  staging?: string;
  progress: Progress;
  cancel: AbortController;
  finished: Promise<void>;
};

async function stagedBytes(staging: string) {
  const entries = await readdir(staging, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  const sizes = await Promise.all(
    entries.map((entry) =>
      entry.isFile()
        ? lstat(join(entry.parentPath, entry.name)).then(
            ({ size }) => size,
            () => 0,
          )
        : 0,
    ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

export function createWebMedia(store: ProjectStore, reviews: ReviewService) {
  const jobs = new Map<string, Job>();
  const problems = new Map<string, Map<string, string>>();
  const errors = new Map<string, string>();

  const status = async (project: Project): Promise<WebMedia> => {
    const job = jobs.get(project.id);
    const { files, scripts } = job?.found ?? (await findWebFiles(project));
    const failed = problems.get(project.id);
    const error = errors.get(project.id);
    return {
      files: Array.from(files, ([url, { uses, inScript }]) => {
        const refused = refusal(url);
        const problem = refused ?? failed?.get(url);
        return {
          url,
          uses,
          ...(inScript && { inScript }),
          ...(problem && { problem }),
          ...(refused && { blocked: true as const }),
        };
      }),
      scripts: [...scripts],
      download: job
        ? {
            ...job.progress,
            bytes: job.staging ? await stagedBytes(job.staging) : 0,
          }
        : null,
      ...(error && { error }),
    };
  };

  const run = async (
    project: Project,
    job: Job,
    urls: ReadonlySet<string>,
    caller: Caller,
  ) => {
    const { signal } = job.cancel;
    const root = await projectStatePath(project, STAGING, true);
    try {
      await rm(root, { recursive: true, force: true });
      const staging = join(root, randomUUID());
      await mkdirWithinProjectAsync(project.path, staging);
      job.staging = staging;
      const fetched = await fetchWebFiles(
        new Map(
          Array.from(job.found.files).flatMap(([url, { kind }]) =>
            urls.has(url) ? [[url, kind]] : [],
          ),
        ),
        staging,
        job.progress,
        signal,
      );
      problems.set(project.id, fetched.problems);
      if (!fetched.downloads.size) return;
      const copies = await importDownloads(
        store,
        reviews,
        project,
        fetched.downloads,
        staging,
        { signal, ...caller },
      );
      const used = [...urls].filter((url) => copies.has(url)).length;
      await reviews.editAssets(
        project,
        caller.token,
        () =>
          store.mutateWithEntry(
            project,
            `Use local ${used === 1 ? "copy of 1 web file" : `copies of ${used} web files`}`,
            async () =>
              store.writeFiles(project, await localCopyEdits(project, copies)),
            caller.who,
          ),
        { sources: true, historyId: ({ entry }) => entry?.id },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  return {
    status,
    running: () => jobs.size > 0,
    async start(project: Project, urls: ReadonlySet<string>, caller: Caller) {
      if (jobs.has(project.id))
        throw new HttpError(409, "This project's web files are downloading.");
      const finished = Promise.withResolvers<void>();
      const job: Job = {
        found: { files: new Map(), scripts: new Set() },
        progress: { done: 0, total: urls.size },
        cancel: new AbortController(),
        finished: finished.promise,
      };
      jobs.set(project.id, job);
      const end = () => {
        jobs.delete(project.id);
        finished.resolve();
      };
      try {
        job.found = await findWebFiles(project);
        if ([...urls].some((url) => !job.found.files.has(url)))
          throw new HttpError(
            409,
            "The project does not use one of these web files. Read the list again.",
          );
      } catch (error) {
        end();
        throw error;
      }
      errors.delete(project.id);
      void run(project, job, urls, caller)
        .catch((error: unknown) => {
          if (job.cancel.signal.aborted) return;
          errors.set(
            project.id,
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(end);
      return status(project);
    },
    async cancel(project: Project) {
      const job = jobs.get(project.id);
      job?.cancel.abort();
      await job?.finished;
      return status(project);
    },
    async dispose() {
      const running = [...jobs.values()];
      for (const { cancel } of running) cancel.abort();
      await Promise.all(running.map(({ finished }) => finished));
    },
  };
}
