import type { Project } from "../../shared/project";
import { MediaInfoSchema, needsVideoProxy } from "../../shared/media";
import type { MediaService } from "../media/service";
import { scrubWidth } from "../media/settings";

/** Names the videos a frame capture read from smaller editing copies. */
export const CAPTURE_COPIES_HEADER = "x-cutroom-copies";
/** On a capture page, the copies it draws from; on a video's address, the copy's key. */
export const CAPTURE_COPY_PARAM = "cutroom-copy";

type VideoElement = Pick<
  HTMLRewriterTypes.Element,
  "getAttribute" | "hasAttribute"
>;

/** Only a video whose own style sets its size and fit keeps its place when its pixels change. */
const keepsPlace = (video: VideoElement) => {
  const style = video.getAttribute("style") ?? "";
  return (
    /(?:^|;)\s*width\s*:\s*[\d.]/i.test(style) &&
    /(?:^|;)\s*height\s*:\s*[\d.]/i.test(style) &&
    !/(?:^|;)\s*object-fit\s*:\s*(?:none|scale-down)/i.test(style) &&
    !video.hasAttribute("data-cutroom-matte")
  );
};

const PAGE = "http://preview.invalid/";
const localPath = (src: string, base: string) => {
  if (!URL.canParse(src, base)) return null;
  const { origin, pathname } = new URL(src, base);
  const root = new URL(base);
  if (origin !== root.origin || !pathname.startsWith(root.pathname))
    return null;
  try {
    return decodeURIComponent(pathname.slice(root.pathname.length));
  } catch {
    return null;
  }
};

/**
 * The scrub proxies at least `width` pixels wide that can stand in for the composition's videos,
 * as keys by project path. Asking starts the missing ones. Left out are videos the capture draws
 * from the source itself: those Chromium cannot decode, HDR and cutouts.
 */
export async function captureCopies(
  media: MediaService,
  project: Project,
  html: string,
  width: number,
): Promise<ReadonlyMap<string, string>> {
  const usable = new Map<string, boolean>();
  new HTMLRewriter()
    .on("video[src]", {
      element(video) {
        const path = localPath(video.getAttribute("src") ?? "", PAGE);
        if (path)
          usable.set(path, usable.get(path) !== false && keepsPlace(video));
      },
    })
    .transform(html);
  const copies = await Promise.all(
    [...usable].map(async ([path, keeps]) => {
      if (!keeps) return [];
      const copy = await (async () => {
        const probe = await media.request(project, path, "probe");
        if (!probe.artifact) return null;
        const { video } = MediaInfoSchema.parse(
          await Bun.file(probe.artifact).json(),
        );
        if (
          !video ||
          video.alpha ||
          video.hdr ||
          needsVideoProxy(video.codec) ||
          scrubWidth(video) < width
        )
          return null;
        return media.request(project, path, "scrub");
      })().catch(() => null);
      return copy?.artifact ? [[path, copy.key] as const] : [];
    }),
  );
  return new Map(copies.flat());
}

/**
 * Points a capture page's videos at their copies, on the same paths, so nothing else changes.
 * Videos inside the composition's scenes stay on the source.
 */
export const drawFromCopies = (
  html: string,
  composition: string,
  base: string,
  copies: ReadonlyMap<string, string>,
) => {
  let scenes = 0;
  return new HTMLRewriter()
    .on("[data-composition-file]", {
      element(scene) {
        if (scene.getAttribute("data-composition-file") === composition) return;
        scenes++;
        scene.onEndTag(() => {
          scenes--;
        });
      },
    })
    .on("video[src]", {
      element(video) {
        if (scenes) return;
        const src = video.getAttribute("src") ?? "";
        const key = copies.get(localPath(src, base) ?? "");
        if (!key || !keepsPlace(video)) return;
        const url = new URL(src, base);
        url.searchParams.set(CAPTURE_COPY_PARAM, key);
        video.setAttribute("src", url.pathname + url.search + url.hash);
      },
    })
    .transform(html);
};
