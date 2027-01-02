// Added by Cutroom so animated GIF, WebP, AVIF and SVG images follow the timeline, not the browser's clock.
import { parseAnimatedGifMetadata } from "../media/gif";
import { withoutAssetRevision } from "../previewProxyBox";
import { swallow } from "./diagnostics";
import { registerFrameSource } from "./frameSources";
import { sniffImageMimeType } from "./imageStillness";
import { readMovingDrawing } from "./movingDrawing";
import { swappedElements } from "./proxySrc";

const MAY_MOVE = /\.(?:gif|webp|avif|apng|svg)$/i;
/** Pictures kept ready to show, so a loop is decoded once unless it is long. */
const KEPT_PICTURES = 120;

type Pictures = {
  /** The address of the picture at `time` seconds, loaded and decoded. */
  at: (time: number) => Promise<string>;
  close: () => void;
};

async function decoded(picture: Blob): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = URL.createObjectURL(picture);
  await image.decode();
  return image;
}

async function readDrawing(address: string): Promise<Pictures | null> {
  const response = await fetch(address);
  if (!response.ok) return null;
  const drawing = readMovingDrawing(await response.text());
  if (!drawing) return null;
  let shown: { svg: string; image: HTMLImageElement } | null = null;
  return {
    async at(time) {
      const svg = drawing.at(time);
      if (shown?.svg === svg) return shown.image.src;
      const last = shown;
      shown = { svg, image: await decoded(new Blob([svg], { type: "image/svg+xml" })) };
      if (last) URL.revokeObjectURL(last.image.src);
      return shown.image.src;
    },
    close() {
      if (shown) URL.revokeObjectURL(shown.image.src);
      drawing.close();
    },
  };
}

function playsOf(image: Element, bytes: Uint8Array, repeats: number): number {
  const asked = image.getAttribute("data-loop")?.trim().toLowerCase();
  if (asked !== undefined) return ["false", "0", "no"].includes(asked) ? 1 : Infinity;
  const gif = parseAnimatedGifMetadata(bytes);
  if (gif) return gif.loopCount === 0 ? Infinity : Math.max(1, gif.loopCount ?? 1);
  return repeats + 1;
}

async function readPictures(image: Element, address: string): Promise<Pictures | null> {
  if (typeof ImageDecoder === "undefined") return null;
  const response = await fetch(address);
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = sniffImageMimeType(bytes);
  if (!type || !(await ImageDecoder.isTypeSupported(type))) return null;
  const decoder = new ImageDecoder({ data: bytes, type });
  await Promise.all([decoder.tracks.ready, decoder.completed]);
  const track = decoder.tracks.selectedTrack;
  if (!track?.animated || track.frameCount < 2) {
    decoder.close();
    return null;
  }
  const ends: number[] = [];
  for (let frameIndex = 0; frameIndex < track.frameCount; frameIndex++) {
    const { image: picture } = await decoder.decode({ frameIndex });
    ends.push((ends.at(-1) ?? 0) + (picture.duration ?? 100_000) / 1_000_000);
    picture.close();
  }
  const kept = new Map<number, Promise<HTMLImageElement>>();
  const draw = async (frameIndex: number) => {
    const { image: picture } = await decoder.decode({ frameIndex });
    const canvas = new OffscreenCanvas(picture.displayWidth, picture.displayHeight);
    canvas.getContext("2d")!.drawImage(picture, 0, 0);
    picture.close();
    return decoded(await canvas.convertToBlob());
  };
  const forget = (index: number) => {
    void kept.get(index)?.then(
      (drawn) => URL.revokeObjectURL(drawn.src),
      () => {},
    );
    kept.delete(index);
  };
  const length = ends.at(-1)!;
  const plays = playsOf(image, bytes, track.repetitionCount);
  const indexAt = (time: number) => {
    if (time >= length * plays) return ends.length - 1;
    // A frame's own time can land a rounding error before the picture that starts there.
    const into = (time + 1e-6) % length;
    return ends.findIndex((end) => into < end);
  };
  const picture = (index: number) => {
    const drawn = kept.get(index) ?? draw(index);
    kept.delete(index);
    kept.set(index, drawn);
    if (kept.size > KEPT_PICTURES) forget(kept.keys().next().value!);
    return drawn;
  };
  return {
    async at(time) {
      const index = indexAt(time);
      const { src } = await picture(index);
      // Playback asks for the next one soon.
      void picture((index + 1) % ends.length).catch(() => {});
      return src;
    },
    close() {
      for (const index of [...kept.keys()]) forget(index);
      decoder.close();
    },
  };
}

/** Keeps every moving image in the page on the picture its clip's time shows. Returns its clean-up. */
export function followMovingImages(): () => void {
  const followed = new Map<HTMLImageElement, { shown: string; stop: () => void }>();
  const follow = (image: HTMLImageElement) => {
    const src = image.getAttribute("src");
    const known = followed.get(image);
    if (known?.shown === src) return;
    if (known) {
      known.stop();
      followed.delete(image);
    }
    const path = withoutAssetRevision(src ?? "").replace(/[?#].*$/, "");
    if (!src || image.srcset || !MAY_MOVE.test(path)) return;
    let pictures: Pictures | null = null;
    const entry = { shown: src, stop: () => {} };
    const reading = /\.svg$/i.test(path)
      ? readDrawing(image.src)
      : readPictures(image, image.src);
    const ready = reading
      .catch((error: unknown) => {
        // A picture this page may not read plays as the browser plays it.
        swallow("runtime.movingImages.read", error);
        return null;
      })
      .then((read) => {
        if (followed.get(image) === entry) pictures = read;
        else read?.close();
        if (!read) entry.stop();
      });
    try {
      entry.stop = registerFrameSource({
        element: image,
        ready,
        dispose() {
          pictures?.close();
          swappedElements.delete(image);
          // Another src, set by a script or an edit, stays.
          if (entry.shown !== src && image.getAttribute("src") === entry.shown) image.src = src;
        },
        async render(time, signal) {
          if (!pictures) return;
          const drawn = await pictures.at(time);
          if (signal.aborted) return;
          if (drawn !== entry.shown) {
            entry.shown = drawn;
            swappedElements.set(image, src);
            image.src = drawn;
            await image.decode();
          }
        },
      });
    } catch (error) {
      // The page already draws this image from a source of its own.
      swallow("runtime.movingImages.register", error);
    }
    followed.set(image, entry);
  };
  const followIn = (root: ParentNode) => {
    for (const image of root.querySelectorAll("img")) follow(image);
  };
  const changes = new MutationObserver((records) => {
    for (const { target, addedNodes } of records) {
      if (target instanceof HTMLImageElement) follow(target);
      for (const node of addedNodes) {
        if (node instanceof HTMLImageElement) follow(node);
        else if (node instanceof Element) followIn(node);
      }
    }
    for (const [image, { stop }] of followed)
      if (!image.isConnected) {
        stop();
        followed.delete(image);
      }
  });
  changes.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  followIn(document);
  return () => {
    changes.disconnect();
    for (const { stop } of followed.values()) stop();
    followed.clear();
  };
}
