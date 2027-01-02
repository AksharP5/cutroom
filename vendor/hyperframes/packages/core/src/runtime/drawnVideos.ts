// Added by Cutroom so a scene that draws its clips on a canvas finds their pictures in an export.
import { isRenderFrameVideo } from "./preloadMedia";
import { findInjectedRenderFrame } from "./renderFrameSibling";
import { flushPausedVideoCallbacks, stagePausedVideoCallbacks } from "./pausedVideoCallbacks";

const LOADED = ["loadedmetadata", "loadeddata", "canplay", "canplaythrough"];
const announced = new WeakSet<HTMLVideoElement>();

/** The decoded picture an export shows in place of a clip whose own file it never loads. */
export function exportedPicture(video: HTMLVideoElement): HTMLImageElement | null {
  if (!isRenderFrameVideo(video)) return null;
  const picture = findInjectedRenderFrame(video);
  return picture?.complete && picture.naturalWidth > 0 ? picture : null;
}

function answerWithPicture<K extends "readyState" | "videoWidth" | "videoHeight">(
  owner: object,
  property: K,
  answer: (picture: HTMLImageElement) => number,
): void {
  const native = Object.getOwnPropertyDescriptor(owner, property)?.get;
  if (!native) return;
  Object.defineProperty(HTMLVideoElement.prototype, property, {
    configurable: true,
    enumerable: true,
    get(this: HTMLVideoElement) {
      const picture = exportedPicture(this);
      return picture ? answer(picture) : native.call(this);
    },
  });
}

export function installExportedPictures(): void {
  answerWithPicture(HTMLMediaElement.prototype, "readyState", () => 4);
  answerWithPicture(HTMLVideoElement.prototype, "videoWidth", (picture) => picture.naturalWidth);
  answerWithPicture(HTMLVideoElement.prototype, "videoHeight", (picture) => picture.naturalHeight);
}

/** Called once a clip's next picture is decoded, before the page is taken to its frame. */
export function announceExportedPicture(video: HTMLVideoElement): void {
  const picture = exportedPicture(video);
  if (!picture) return;
  if (!announced.has(video)) {
    announced.add(video);
    for (const type of LOADED) video.dispatchEvent(new Event(type));
  }
  stagePausedVideoCallbacks(video, {
    mediaTime: video.currentTime,
    width: picture.naturalWidth,
    height: picture.naturalHeight,
  });
  flushPausedVideoCallbacks(video);
}
