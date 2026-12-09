import { join } from "node:path";
import { decodeAuthoredAttribute } from "@hyperframes/parsers";
import { requestSubPath } from "@hyperframes/studio-server";
import { isPrivateProjectFile } from "@hyperframes/studio-server/safe-path";
import { mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { MediaService } from "../media/service";

/** The query that asks for a preview video's sound alone. */
export const SOUND_PARAM = "cutroom-sound";
/** An authored `<audio>` src as the preview serves it once the video's sound copy is made. */
export const soundSrc = (src: string) => `${src}?${SOUND_PARAM}=1`;

/** The sound copy of a project video the preview may play: null until it is made. */
export function previewSound(
  media: Pick<MediaService, "sound">,
  project: Project,
  path: string,
) {
  if (
    mediaKind(path)?.kind !== "video" ||
    isPrivateProjectFile(project.path, join(project.path, path))
  )
    return Promise.resolve(null);
  return media.sound(project, path);
}

/**
 * Points each `<audio>` that plays a project video at that video's sound alone, once the copy is
 * made, and starts the copies not made yet. A seek in the video file reads the picture's bytes
 * around the sound it needs, which can hold play for half a second or more. The copy has the same
 * packets on the same clock. Export and every other reader keep the video file.
 */
export async function soundPreview(
  html: string,
  request: URL,
  prefix: string,
  project: Project,
  media: Pick<MediaService, "sound">,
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
    paths.set(src, requestSubPath(url.href, "isolated/:key/preview"));
  }
  const ready = new Map(
    await Promise.all(
      [...new Set(paths.values())].map(
        async (path) =>
          [
            path,
            await previewSound(media, project, path).catch((error: unknown) => {
              console.warn("Could not copy the preview's sound:", error);
              return null;
            }),
          ] as const,
      ),
    ),
  );
  const copied = new Set(
    [...paths].filter(([, path]) => ready.get(path)).map(([src]) => src),
  );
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
