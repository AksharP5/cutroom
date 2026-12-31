// Modified by Cutroom to schedule short sounds on the audio clock and keep auditioned takes live.
import { isAudioElement } from "./domRealm";
import { readElementPlaybackRate, readElementRateSpec, SOUND_LEAD_SECONDS } from "./media";
import { isWebKit } from "./mediaClock";
import { isLongSource } from "./preloadMedia";
import type { WebAudioTransport } from "./webAudioTransport";

export { bytesOfSource } from "./preloadMedia";

/** Short sounds can reach EOF before the gate opens. WebKit also starts longer sounds late. */
export function decodesFirst(
  el: HTMLMediaElement,
  webAudio: WebAudioTransport,
  sourceStart: number,
): boolean {
  return (
    !el.hasAttribute("data-cutroom-version-owner") &&
    (isWebKit() || (!el.loop && el.duration - sourceStart <= SOUND_LEAD_SECONDS)) &&
    isAudioElement(el) &&
    !isLongSource(el) &&
    webAudio.fitsDecodeBudget(el) &&
    typeof readElementRateSpec(el) === "number" &&
    readElementPlaybackRate(el) === 1
  );
}
