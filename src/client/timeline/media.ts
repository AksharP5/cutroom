import { z } from "zod";
import {
  mediaSettings,
  peakLevels,
  previewMediaPath,
} from "../../shared/media";
import { waveformPeak } from "./math";
import { subscribePreviewChanges } from "../api";
import { fetchMediaReady } from "../mediaAsset";
import { filmGrades } from "./filmGrades";
import type { Grade } from "../../shared/timeline/grade";
import type { Clip, Fps } from "../../shared/timeline/schema";

/** Waveform buckets fetched per request: 16 seconds at the finest level, 18 hours at the coarsest. */
export const PEAK_CHUNK = 8192;
/**
 * Decoded pixels kept, in bytes. A sprite sheet is up to 2.9 MB, so 192 MB is about 66 sheets,
 * over an hour of footage in view at once; a single frame is 58 KB, so 32 MB is about 550.
 */
const SHEET_BYTES = 192 * 2 ** 20;
const FRAME_BYTES = 32 * 2 ** 20;
const STILL_BYTES = 16 * 2 ** 20;
const SCENE_BYTES = 16 * 2 ** 20;
/** Single frames asked for at once; the rest wait, newest first. */
const FRAME_REQUESTS = 4;
/** A frame is one FFmpeg seek, so it is asked for again sooner than the server's one second. */
export const FRAME_POLL_MS = 200;
const POLL_MS = 1000;
/** Bytes before the bucket pairs in a ranged waveform response. */
const PEAK_HEADER = 48;

const FilmSchema = z.object({
  tileWidth: z.number().positive(),
  tileHeight: z.number().positive(),
  count: z.number().int().positive(),
  sheets: z.array(
    z.object({
      start: z.number().int().nonnegative(),
      columns: z.number().int().positive(),
      spriteUrl: z.string(),
    }),
  ),
});
export type Film = z.infer<typeof FilmSchema>;

/** The cell at or immediately before a source time, without touching the media cache. */
export function filmTileAt(strip: Film, time: number) {
  const index = Math.min(
    strip.count - 1,
    Math.max(0, Math.floor(time / mediaSettings.filmstripInterval + 1e-6)),
  );
  const sheet = strip.sheets[Math.floor(index / mediaSettings.tilesPerSheet)];
  if (!sheet) return;
  const cell = index - sheet.start;
  return {
    index,
    spriteUrl: sheet.spriteUrl,
    x: (cell % sheet.columns) * strip.tileWidth,
    y: Math.floor(cell / sheet.columns) * strip.tileHeight,
    width: strip.tileWidth,
    height: strip.tileHeight,
  };
}

/** A picture from the server, decoded once it is ready. Null when there is none. */
export async function loadPicture(
  url: string,
  pollMs: number,
  signal: AbortSignal,
  options?: ImageBitmapOptions,
) {
  const response = await fetchMediaReady(url, signal, pollMs);
  if (!response) return null;
  const blob = await response.blob();
  if (blob.type !== "image/svg+xml") return createImageBitmap(blob, options);
  // Chromium decodes SVG through an image element, even when it rejects the same blob.
  const source = URL.createObjectURL(blob);
  const image = new Image();
  try {
    image.src = source;
    await image.decode();
    signal.throwIfAborted();
    // An SVG without a width and height only becomes a bitmap at a size given here.
    const { naturalWidth, naturalHeight } = image;
    const resizeHeight = options?.resizeHeight ?? naturalHeight;
    const resizeWidth = Math.max(
      1,
      Math.round((naturalWidth * resizeHeight) / naturalHeight),
    );
    return await createImageBitmap(image, {
      ...options,
      resizeWidth,
      resizeHeight,
    });
  } finally {
    URL.revokeObjectURL(source);
  }
}

export type TimelineMedia = ReturnType<typeof createTimelineMedia>;

type TileReader = TimelineMedia["peekTile"];
const tileReaders = new Map<string, TileReader>();
const tileReaderKey = (projectId: string, composition: string) =>
  `${projectId}\0${composition}`;

/** The timeline canvas owns the decoded sheets. Viewers only borrow pixels from it. */
export function attachTimelineTiles(
  projectId: string,
  composition: string,
  read: TileReader,
) {
  const key = tileReaderKey(projectId, composition);
  tileReaders.set(key, read);
  return () => {
    if (tileReaders.get(key) === read) tileReaders.delete(key);
  };
}

export function peekTimelineTile(
  projectId: string,
  composition: string,
  src: string,
  time?: number,
) {
  return tileReaders.get(tileReaderKey(projectId, composition))?.(src, time);
}

interface Cache<T> {
  start(key: string): Promise<void>;
  known(key: string): boolean;
  failed(key: string): boolean;
  /** The value if it is in memory; never starts a load. */
  peek(key: string): T | undefined;
  get(key: string): T | undefined;
  clear(): void;
}

/**
 * Filmstrips, frames and waveforms for one composition's clips, from the server's media cache.
 * Every read answers at once from memory: undefined means not there yet, or never. A first read
 * starts the fetch, and `onLoad` runs when something new can be drawn.
 */
export function createTimelineMedia(
  projectId: string,
  composition: string,
  onLoad: () => void,
  versions: Readonly<Record<string, string | null>> = {},
) {
  const project = `/api/cutroom/projects/${encodeURIComponent(projectId)}/media`;
  const closing = new AbortController();
  const grades = filmGrades(projectId, onLoad);
  /** LUTs drawn, whose changes redraw what is held instead of replacing it. */
  const luts = new Set<string>();
  // Every clip asks on every paint, so a source's path is resolved and encoded once.
  const paths = new Map<
    string,
    { path: string; encoded: string; version: string } | null
  >();
  const pathOf = (src: string) => {
    let path = paths.get(src);
    if (path === undefined) {
      const resolved = previewMediaPath(composition, src, versions);
      // Null is the watcher's word that the file is gone: renamed or removed while a clip
      // still names it. There is nothing to ask the server for.
      path =
        resolved === null || versions[resolved] === null
          ? null
          : {
              path: resolved,
              encoded: encodeURIComponent(resolved),
              version: encodeURIComponent(versions[resolved] ?? ""),
            };
      paths.set(src, path);
    }
    return path;
  };
  const route = (kind: string, src: string, query = "") => {
    const path = pathOf(src);
    return path === null
      ? null
      : `${project}/${kind}?path=${path.encoded}&v=${path.version}${query}`;
  };
  const stillUrl = (src: string) => {
    const path = pathOf(src);
    return path === null
      ? null
      : `/api/projects/${encodeURIComponent(projectId)}/preview/${path.encoded.replaceAll("%2F", "/")}?v=${path.version}`;
  };

  /** Keys read since the last paint began, which are never dropped to make room. */
  const drawn = new Set<string>();

  /**
   * One value per key, loaded on first read. A key that failed or has nothing stays null and is
   * not asked for again; a load that gives up with undefined is asked for again on the next
   * read. With `bytes`, pictures past that many decoded bytes are closed, least
   * recently drawn first, except those the latest paint drew: a view that needs more than the
   * limit keeps what it shows.
   */
  function cache<T>(load: (key: string) => Promise<T | null>): Cache<T>;
  function cache(
    load: (key: string) => Promise<ImageBitmap | null | undefined>,
    bytes: number,
  ): Cache<ImageBitmap>;
  function cache<T>(
    load: (key: string) => Promise<T | null | undefined>,
    bytes = Infinity,
  ): Cache<T> {
    const values = new Map<string, T | null>();
    const loading = new Set<string>();
    const weigh = (value: T | null) =>
      value instanceof ImageBitmap ? value.width * value.height * 4 : 0;
    const drop = (value: T | null) => {
      if (value instanceof ImageBitmap) value.close();
    };
    let held = 0;
    const start = (key: string) => {
      loading.add(key);
      return load(key)
        .catch((error: unknown) => {
          if (!closing.signal.aborted)
            console.warn(`Timeline media failed to load: ${key}`, error);
          return null;
        })
        .then((value) => {
          loading.delete(key);
          if (value === undefined) return;
          if (closing.signal.aborted) return drop(value);
          values.set(key, value);
          held += weigh(value);
          for (const [old, picture] of values) {
            if (held <= bytes) break;
            if (old === key || drawn.has(old)) continue;
            values.delete(old);
            held -= weigh(picture);
            drop(picture);
          }
          if (value !== null) onLoad();
        });
    };
    return {
      start,
      known: (key: string) => values.has(key) || loading.has(key),
      failed: (key: string) => values.get(key) === null,
      peek(key: string): T | undefined {
        const value = values.get(key);
        if (value === undefined || value === null) return undefined;
        if (bytes !== Infinity) {
          values.delete(key);
          values.set(key, value);
          drawn.add(key);
        }
        return value;
      },
      get(key: string): T | undefined {
        if (!values.has(key) && !loading.has(key)) void start(key);
        drawn.add(key);
        return this.peek(key);
      },
      clear() {
        for (const value of values.values()) drop(value);
        values.clear();
        held = 0;
      },
    };
  }

  const films = cache(async (url) => {
    const response = await fetchMediaReady(url, closing.signal, POLL_MS);
    return response && FilmSchema.parse(await response.json());
  });
  /** Sheets the server is still making, polled only while a paint shows them. */
  const polling = new Map<string, AbortController>();
  const pictures = cache((url) => {
    const stop = new AbortController();
    polling.set(url, stop);
    return loadPicture(
      url,
      POLL_MS,
      AbortSignal.any([closing.signal, stop.signal]),
    )
      .catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
        return undefined;
      })
      .finally(() => polling.delete(url));
  }, SHEET_BYTES);
  const stills = cache(
    (url) =>
      loadPicture(url, POLL_MS, closing.signal, {
        resizeHeight: mediaSettings.tileHeight,
        resizeQuality: "high",
      }),
    STILL_BYTES,
  );
  const frames = cache(
    (url) => loadPicture(url, FRAME_POLL_MS, closing.signal),
    FRAME_BYTES,
  );
  const scenes = cache(
    (url) =>
      loadPicture(url, POLL_MS, closing.signal, {
        resizeHeight: mediaSettings.tileHeight,
        resizeQuality: "high",
      }),
    SCENE_BYTES,
  );
  /** The picture each scene showed last, which stays until a newer one arrives. */
  const lastScenes = new Map<string, { key: string; url: string }>();
  // Images, stylesheets and nested scenes can change without touching the host HTML.
  const revisions = new Map<string, number>();
  let unwatch: (() => void) | undefined;
  const watchScenes = () =>
    subscribePreviewChanges(projectId, ({ affectedCompositions }) => {
      let changed = false;
      for (const path of affectedCompositions ?? revisions.keys()) {
        const version = revisions.get(path);
        if (version === undefined) continue;
        revisions.set(path, version + 1);
        changed = true;
      }
      if (!changed) return;
      sceneAddresses = new WeakMap();
      requestScenes([]);
      onLoad();
    });
  // Every scene clip asks on every paint, and an edit replaces the clips it changes.
  let sceneAddresses = new WeakMap<Clip, { url: string | null; key: string }>();
  function sceneAddress(clip: Clip, src: string, fps: Fps) {
    const known = sceneAddresses.get(clip);
    if (known) return known;
    const path = previewMediaPath(composition, src, versions);
    if (path && !revisions.has(path)) {
      revisions.set(path, 0);
      unwatch ??= watchScenes();
    }
    // A third of the way in, a scene has usually finished arriving and not begun to leave.
    const time =
      (clip.mediaStart ?? 0) +
      ((clip.duration * fps.den) / fps.num) * (clip.playbackRate / 3);
    const address = {
      url:
        path &&
        `/api/projects/${encodeURIComponent(projectId)}/thumbnail/${encodeURIComponent(path)}?${new URLSearchParams(
          {
            t: time.toFixed(3),
            format: "png",
            output: "preview",
            host: composition,
            edited: String(revisions.get(path)),
            ...(clip.sceneValues && { variables: clip.sceneValues }),
          },
        )}`,
      key: `${path}\0${clip.sceneValues ?? ""}`,
    };
    sceneAddresses.set(clip, address);
    return address;
  }
  const peaks = cache(async (url) => {
    const response = await fetchMediaReady(url, closing.signal, POLL_MS);
    if (!response) return null;
    const bytes = await response.arrayBuffer();
    const pairs = new Int16Array(
      bytes,
      PEAK_HEADER,
      (bytes.byteLength - PEAK_HEADER) >> 1,
    );
    // Remap once per cached range, never per column or animation frame.
    return Float32Array.from(pairs, (peak) => waveformPeak(peak / 32768));
  });

  const firstPeaks = new Map<string, string>();

  /** Loads the pictures last asked for, `limit` at a time. */
  function requests(pictures: Cache<ImageBitmap>, limit: number) {
    let wanted: readonly string[] = [];
    let fetching = 0;
    const pump = () => {
      while (fetching < limit) {
        const url = wanted.find((candidate) => !pictures.known(candidate));
        if (!url) return;
        fetching++;
        void pictures.start(url).then(() => {
          fetching--;
          pump();
        });
      }
    };
    return (urls: readonly string[]) => {
      wanted = urls;
      pump();
    };
  }
  const requestFrames = requests(frames, FRAME_REQUESTS);
  // Each one is a browser drawing the scene, so they never take more than one core from editing.
  const requestScenes = requests(scenes, 1);

  const frameUrl = (src: string, time: number) =>
    route("frame", src, `&time=${time}`);
  let lastPeak:
    | { src: string; level: number; chunk: number; url: string | null }
    | undefined;
  const peakUrl = (src: string, level: number, chunk: number) => {
    if (
      lastPeak?.src === src &&
      lastPeak.level === level &&
      lastPeak.chunk === chunk
    )
      return lastPeak.url;
    const seconds = peakLevels[level]! / mediaSettings.peakSampleRate;
    // Half a bucket inside each end, so rounding cannot widen the range by one.
    const start = (chunk * PEAK_CHUNK + 0.5) * seconds;
    const end = ((chunk + 1) * PEAK_CHUNK - 0.5) * seconds;
    const url = route(
      "peaks",
      src,
      `&level=${level}&start=${start}&end=${end}`,
    );
    lastPeak = { src, level, chunk, url };
    return url;
  };

  return {
    /** Only a source already used by this canvas needs its decoded media replaced. */
    updateVersions(next: Readonly<Record<string, string | null>>) {
      const mediaChanged = [...paths.entries()].some(([src, path]) => {
        const file = path?.path ?? previewMediaPath(composition, src, versions);
        const nextFile = previewMediaPath(composition, src, next);
        // A file reported gone and a file the listing no longer has are the same state.
        return (
          file !== nextFile ||
          (file !== null && (versions[file] ?? null) !== (next[file] ?? null))
        );
      });
      const redraw = [...luts].some(
        (path) => (next[path] ?? null) !== (versions[path] ?? null),
      );
      versions = next;
      sceneAddresses = new WeakMap();
      return { mediaChanged, redraw };
    },
    /** Call when a paint begins: what it reads from here on is what the view shows. */
    beginPaint(settled: boolean) {
      drawn.clear();
      grades.beginPaint(settled);
      // The server makes the sheets polled most recently first, so a sheet scrolled off screen
      // stops polling: back in view, it asks anew and goes ahead. A paint draws synchronously,
      // so by the next microtask it has read every sheet it shows.
      queueMicrotask(() => {
        for (const [url, stop] of polling) if (!drawn.has(url)) stop.abort();
      });
    },
    grades,
    grade(grade: Grade) {
      const key = grades.identify(grade, composition, versions);
      if (key?.lutPath) luts.add(key.lutPath);
      return key;
    },
    /** A video's sprite sheets: one tile every `filmstripInterval` seconds. */
    film(src: string) {
      const url = route("filmstrip", src);
      return url === null ? undefined : films.get(url);
    },
    sheet: (url: string) => pictures.get(url),
    /** A decoded sprite cell or still. A miss never starts a request or a decode. */
    peekTile(src: string, time?: number) {
      if (time === undefined) {
        const url = stillUrl(src);
        const image = url === null ? undefined : stills.peek(url);
        return (
          image && {
            image,
            index: 0,
            x: 0,
            y: 0,
            width: image.width,
            height: image.height,
          }
        );
      }
      const url = route("filmstrip", src);
      const strip = url === null ? undefined : films.peek(url);
      if (!strip) return;
      const tile = filmTileAt(strip, time);
      const image = tile && pictures.peek(tile.spriteUrl);
      return tile && image ? { ...tile, image } : undefined;
    },
    /** An image file, scaled down to the height of a filmstrip tile. */
    still(src: string) {
      const url = stillUrl(src);
      return url === null ? undefined : stills.get(url);
    },
    /** The frame at a time, if it has arrived. `wantFrames` asks for it. */
    frame(src: string, time: number) {
      const url = frameUrl(src, time);
      return url === null ? undefined : frames.peek(url);
    },
    /**
     * Replaces the frames being waited for with these, most wanted first. Frames no longer in
     * the list are not started, so an empty list stops everything not already on its way.
     */
    wantFrames(list: readonly { src: string; time: number }[]) {
      requestFrames(list.flatMap(({ src, time }) => frameUrl(src, time) ?? []));
    },
    /**
     * The picture of a scene clip. Until it arrives, `missing` is what to pass to `wantScenes`, and
     * the last one the scene showed stands in.
     */
    scene(clip: Clip, src: string, fps: Fps) {
      const { url, key } = sceneAddress(clip, src, fps);
      if (url === null) return {};
      const picture = scenes.peek(url);
      if (picture) {
        if (lastScenes.get(clip.id)?.url !== url)
          lastScenes.set(clip.id, { key, url });
        return { picture };
      }
      const last = lastScenes.get(clip.id);
      return {
        picture: last?.key === key ? scenes.peek(last.url) : undefined,
        missing: url,
      };
    },
    /** As `wantFrames`, for the scene pictures `scene` reports missing. */
    wantScenes: requestScenes,
    /**
     * Minimum and maximum pairs of one chunk of a waveform level, bucket `chunk * PEAK_CHUNK`
     * onward. With `fetch` false it only answers from memory.
     */
    peaks(src: string, level: number, chunk: number, fetch: boolean) {
      const url = peakUrl(src, level, chunk);
      if (url === null) return undefined;
      // A source whose first request found no audio is not asked for any other range.
      const first = firstPeaks.get(src);
      if (first === undefined) firstPeaks.set(src, url);
      else if (peaks.failed(first)) return undefined;
      return fetch ? peaks.get(url) : peaks.peek(url);
    },
    dispose() {
      unwatch?.();
      closing.abort();
      grades.dispose();
      requestFrames([]);
      requestScenes([]);
      firstPeaks.clear();
      lastPeak = undefined;
      paths.clear();
      for (const held of [films, pictures, stills, scenes, frames, peaks])
        held.clear();
    },
  };
}
