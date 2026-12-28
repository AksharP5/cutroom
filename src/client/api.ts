import { z } from "zod";
import { EventStream } from "./eventStream";
import {
  EDIT_HISTORY_HEADER,
  EDIT_WARNING_HEADER,
} from "../shared/timeline/schema";

/** Fresh for each page, including a duplicated tab; never stored with project data. */
export const tabOrigin = crypto.randomUUID();

/** App, timeline and preview share one project connection per tab. */
const projectStreams = new Map<
  string,
  { source: EventStream; listeners: number }
>();

export function subscribeProjectEvents(
  projectId: string,
  type:
    | "message"
    | "project"
    | "file-change"
    | "export"
    | "ready"
    | "gone"
    /** What the server sends between these two is lost. */
    | "dropped"
    | "reconnected"
    | "view"
    | "variables"
    | "matte"
    | "animation-left-behind",
  listener: (event: MessageEvent<string>) => void,
) {
  let stream = projectStreams.get(projectId);
  if (!stream) {
    stream = {
      source: new EventStream(
        `/api/cutroom/projects/${encodeURIComponent(projectId)}/events?origin=${tabOrigin}`,
      ),
      listeners: 0,
    };
    projectStreams.set(projectId, stream);
  }
  const shared = stream;
  shared.listeners++;
  const stop = shared.source.listen(type, listener);
  return () => {
    stop();
    if (--shared.listeners) return;
    shared.source.close();
    projectStreams.delete(projectId);
  };
}

/** A file change from the preview server's watcher, which owns preview invalidation. */
const previewChangeSchema = z.object({
  projectId: z.string(),
  path: z.string(),
  /** The file's content version after the change; null when it was removed. */
  version: z.string().nullable(),
  affectsPreview: z.boolean(),
  affectedCompositions: z.array(z.string()).nullable(),
});

export function subscribeFileChanges(
  projectId: string,
  changed: (change: z.infer<typeof previewChangeSchema>) => void,
) {
  return subscribeProjectEvents(projectId, "file-change", (event) => {
    const change = previewChangeSchema.safeParse(JSON.parse(event.data)).data;
    if (change?.projectId === projectId) changed(change);
  });
}

export function subscribePreviewChanges(
  projectId: string,
  changed: (change: z.infer<typeof previewChangeSchema>) => void,
) {
  return subscribeFileChanges(projectId, (change) => {
    if (change.affectsPreview) changed(change);
  });
}

/** Tells this tab of a file that changed while its events were lost, as the server would have. */
export function announceMissedChange(
  projectId: string,
  path: string,
  version: string | null,
) {
  const source = projectStreams.get(projectId)?.source;
  source?.announce("message", JSON.stringify({ changed: path, version }));
  source?.announce(
    "file-change",
    JSON.stringify({
      projectId,
      path,
      version,
      affectsPreview: true,
      affectedCompositions: null,
    }),
  );
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** The error's code when the server sends one, such as a timeline refusal's. */
    public readonly code?: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let committedEntry: ((projectId: string, entryId: string) => void) | undefined;

/** Hears each history entry this tab's writes commit, before the history list is read again. */
export function onCommittedEntry(
  listener: (projectId: string, entryId: string) => void,
) {
  committedEntry = listener;
}

let editWarning: ((projectId: string, warning: string) => void) | undefined;

export function onEditWarning(
  listener: (projectId: string, warning: string) => void,
) {
  editWarning = listener;
}

/** For a successful write sent without `api`: `path` is the part after /api/cutroom. */
export function reportCommittedEntry(path: string, headers: Headers) {
  const projectId = /^\/projects\/([^/?]+)/.exec(path)?.[1];
  if (!projectId) return;
  const id = decodeURIComponent(projectId);
  const entryId = headers.get(EDIT_HISTORY_HEADER);
  if (entryId) committedEntry?.(id, entryId);
  const warning = headers.get(EDIT_WARNING_HEADER);
  if (warning) editWarning?.(id, warning);
}

/** Revalidate the last two reads so Undo and Redo can reuse either answer. */
export type ReadCache<T> = {
  entries?: readonly { path: string; etag: string; value: T }[];
};

export function rememberRead<T>(
  cache: ReadCache<T>,
  path: string,
  etag: string,
  value: NoInfer<T>,
) {
  const other = cache.entries?.find(
    (item) => item.path === path && item.etag !== etag,
  );
  const entry = { path, etag, value };
  cache.entries = other ? [entry, other] : [entry];
}

/** `readAfter` holds the answer until it settles, as a key's save waits for its edit to be drawn. */
export async function api<T>(
  path: string,
  schema: z.ZodType<T>,
  {
    readAfter,
    reuse,
    ...init
  }: RequestInit & {
    readAfter?: Promise<unknown>;
    reuse?: ReadCache<NoInfer<T>>;
  } = {},
  onHeaders?: (headers: Headers) => void,
): Promise<T> {
  const cache = !init.method || init.method === "GET" ? reuse : undefined;
  const previous = cache?.entries?.filter((item) => item.path === path);
  const response = await fetch(`/api/cutroom${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
      ...(previous?.length && {
        "if-none-match": previous.map((item) => item.etag).join(", "),
      }),
    },
  });
  await readAfter;
  const etag = cache && response.headers.get("etag");
  if (cache && previous && response.status === 304) {
    const hit = previous.find((item) => item.etag === etag);
    if (hit) {
      rememberRead(cache, path, hit.etag, hit.value);
      onHeaders?.(response.headers);
      return hit.value;
    }
  }
  const value: unknown = await response.json().catch((error: unknown) => {
    if (response.ok) throw error;
    return null;
  });
  if (!response.ok) {
    const error = z
      .object({ error: z.string(), code: z.string().optional() })
      .safeParse(value);
    throw new ApiError(
      response.status,
      error.success ? error.data.error : `Request failed (${response.status})`,
      error.success ? error.data.code : undefined,
      value,
    );
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    console.error(`Invalid API response from ${path}:`, parsed.error.issues);
    throw new ApiError(
      response.status,
      `Cutroom could not read the answer from ${path}.`,
      "invalid_response",
      value,
    );
  }
  if (cache) {
    if (etag) rememberRead(cache, path, etag, parsed.data);
    else cache.entries = undefined;
  }
  reportCommittedEntry(path, response.headers);
  onHeaders?.(response.headers);
  return parsed.data;
}

export function json(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  body?: unknown,
): RequestInit {
  return {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

/** A project file as the browser loads it; `version` changes when the file is replaced. */
export const mediaUrl = (
  projectId: string,
  path: string,
  version?: string | null,
) =>
  `/api/projects/${encodeURIComponent(projectId)}/preview/${path.split("/").map(encodeURIComponent).join("/")}${version ? `?v=${encodeURIComponent(version)}` : ""}`;

/** `HH:MM:SS:FF` at the composition's nominal frame rate. */
export function frameTimecode(seconds: number, fps: number): string {
  const rate = Math.round(fps);
  const frames = Math.floor(Math.max(0, seconds) * fps + 1e-6);
  return [
    Math.floor(frames / rate / 3600),
    Math.floor(frames / rate / 60) % 60,
    Math.floor(frames / rate) % 60,
    frames % rate,
  ]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

export function timecode(seconds: number): string {
  // 8.29 * 100 is 828.9999999999999, which is still 829 hundredths.
  const hundredths = Math.floor(Math.max(0, seconds) * 100 + 1e-6);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(hundredths / 6000))}:${pad(Math.floor(hundredths / 100) % 60)}.${pad(hundredths % 100)}`;
}
