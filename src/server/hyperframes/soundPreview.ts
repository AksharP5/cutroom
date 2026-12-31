import { join } from "node:path";
import { decodeAuthoredAttribute } from "@hyperframes/parsers";
import { requestSubPath } from "@hyperframes/studio-server";
import { isPrivateProjectFile } from "@hyperframes/studio-server/safe-path";
import { mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import { playbackFlags } from "../media/header";
import type { MediaService, SoundOptions } from "../media/service";

/** Serve the same audio track as export, preserving the file, its timestamps and all byte ranges. */
export async function playbackSound(path: string, response: Response) {
  if (!response.body) return response;
  const range = response.headers
    .get("Content-Range")
    ?.match(/^bytes (\d+)-(\d+)\//);
  let start = Number(range?.[1] ?? 0);
  const end = Number(range?.[2] ?? Infinity);
  const flags = (await playbackFlags(path)).filter(
    ({ offset }) => offset >= start && offset <= end,
  );
  if (!flags.length) return response;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const { offset, value } of flags) {
          const at = offset - start;
          if (at >= 0 && at < chunk.length) chunk[at] = value;
        }
        start += chunk.length;
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, response);
}

/** The query that asks for a preview video's sound alone. */
export const SOUND_PARAM = "cutroom-sound";
/**
 * Chromium leaves a response open once it has buffered enough, and allows a page six connections.
 * It always reads this much, so buffered clips never keep the next one waiting.
 */
const OPEN_SOUND_RANGE_BYTES = 1024 * 1024;
/** An authored `<audio>` src as the preview serves it, for a video whose sound it copies. */
export const soundSrc = (src: string) => `${src}?${SOUND_PARAM}=1`;

/** The sound copy of a project video the preview may play, which asking starts. */
export function previewSound(
  media: Pick<MediaService, "sound">,
  project: Project,
  path: string,
  options?: SoundOptions,
) {
  if (
    mediaKind(path)?.kind !== "video" ||
    isPrivateProjectFile(project.path, join(project.path, path))
  )
    return Promise.resolve(null);
  return media.sound(project, path, options);
}

/**
 * A preview `<audio>`'s request for a video's sound alone: the copy, or null for the video file
 * when there is none, as after the file is replaced. A page names a copy only once it is made, so
 * one element never gets bytes of both.
 */
export async function soundResponse(
  media: Pick<MediaService, "sound">,
  project: Project,
  path: string,
  range?: string,
) {
  const sound = await previewSound(media, project, path).catch(() => null);
  if (!sound?.artifact) return null;
  const file = Bun.file(sound.artifact);
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": sound.format === "wav" ? "audio/wav" : "audio/mp4",
  });
  const start = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? NaN);
  if (!(start < file.size)) return new Response(file, { headers });
  const end = Math.min(file.size, start + OPEN_SOUND_RANGE_BYTES);
  headers.set("Content-Range", `bytes ${start}-${end - 1}/${file.size}`);
  return new Response(file.slice(start, end), { status: 206, headers });
}

/**
 * Points each `<audio>` that plays a project video whose sound the media service copies at that
 * copy once it is made, and starts the copies not made yet, so the next page the preview loads
 * plays them. For MKV recordings the viewer can prepare that page when the copy is ready.
 * `pins` keep the copies it names through cache eviction while the document is open:
 * an element whose URL served the video file and then the copy, or the reverse, stalls or fails
 * to decode. A seek in the video file reads the picture's bytes
 * around the sound it needs, which can hold play for half a second or more. The copy keeps
 * the source clock, with silence for gaps in PCM. `copied` records which URLs this page uses so a live gain edit
 * checks the same URL even if another copy has finished since. Export keeps the video file.
 */
export async function soundPreview(
  html: string,
  request: URL,
  prefix: string,
  project: Project,
  media: Pick<MediaService, "sound">,
  { copied, ...options }: SoundOptions & { copied: Set<string> },
) {
  if (!html.includes("<audio")) return html;
  let base: string | null = null;
  const sources = new Set<string>();
  new HTMLRewriter()
    .on("base[href]", {
      element(element) {
        base ??= element.getAttribute("href");
      },
    })
    .on("audio[src]", {
      element(element) {
        sources.add(element.getAttribute("src")!);
      },
    })
    .transform(html);
  const documentBase = URL.parse(
    base === null ? request.href : decodeAuthoredAttribute(base),
    request,
  );
  if (!documentBase) return html;
  const assets = `${prefix}preview/`;
  const paths = new Map<string, string>();
  for (const src of sources) {
    if (src.includes("?") || src.includes("#")) continue;
    const url = URL.parse(decodeAuthoredAttribute(src), documentBase);
    if (
      url?.origin !== request.origin ||
      !url.pathname.startsWith(assets) ||
      url.pathname.startsWith(`${assets}comp/`)
    )
      continue;
    const path = requestSubPath(url.href, "isolated/:key/preview");
    if (path !== null) paths.set(src, path);
  }
  const copies = new Map(
    await Promise.all(
      [...new Set(paths.values())].map(
        async (path) =>
          [
            path,
            await previewSound(media, project, path, options).catch(
              (error: unknown) => {
                console.warn("Could not copy the preview's sound:", error);
                return null;
              },
            ),
          ] as const,
      ),
    ),
  );
  for (const [src, path] of paths)
    if (copies.get(path)?.artifact) copied.add(src);
  if (!copied.size) return html;
  return new HTMLRewriter()
    .on("audio[src]", {
      element(element) {
        const src = element.getAttribute("src")!;
        if (copied.has(src)) element.setAttribute("src", soundSrc(src));
      },
    })
    .transform(html);
}
