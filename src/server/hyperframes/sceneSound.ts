import {
  HF_AUDIO_AUTOMATION_ATTR,
  parseAutomation,
  sampleAutomationLane,
  VOLUME_TARGET,
} from "@hyperframes/core/audio-automation";
import {
  fadeGain,
  HF_AUDIO_FADE_IN_ATTR,
  HF_AUDIO_FADE_OUT_ATTR,
  readElementFades,
} from "@hyperframes/core/audio-fade";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { mixFromHead, scaledAutomation } from "../../shared/timeline/mix.ts";
import { secondsOf, subtract } from "../../shared/timeline/piece.ts";
import {
  HOST_ATTRIBUTES,
  placedKey,
  placedMedia,
} from "../../shared/timeline/placedMedia.ts";

/** What the track a scene sits on does to its sound: its gain, or 0 while the mix silences it. */
export const SCENE_GAIN_ATTRIBUTE = "data-cutroom-scene-gain";

const gainOf = (value: string | undefined) => {
  const gain = Number(value ?? 1);
  return Number.isFinite(gain) && gain >= 0 ? gain : 1;
};

/**
 * HyperFrames mixes each sound inside a scene and has no mix for the scene itself. In a document
 * with its scenes inlined, this writes each scene clip's gain, fades, volume points and silence, and those of the
 * scenes around it, onto the sounds it plays, so preview and export both hear them. A sound the scene
 * clip ends early keeps its own fades where they were, rather than fitting them into what plays.
 */
export function mixSceneSound(
  html: string,
  read = () => parse(html, { sourceCodeLocationInfo: true }),
) {
  if (!HOST_ATTRIBUTES.slice(1).some((name) => html.includes(name)))
    return html;
  const edits: { from: number; to: number; text: string }[] = [];
  let placed: ReturnType<typeof placedMedia>["placed"] | undefined;
  const visit = (
    parent: DefaultTreeAdapterTypes.ParentNode,
    /** Null until the timeline's own root, whose level is the main bus. */
    scene: { gain: number; shaped: boolean } | null,
  ) => {
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
      const get = {
        getAttribute: (name: string) => attrs.get(name) ?? null,
      };
      if (HOST_ATTRIBUTES.some((name) => attrs.has(name))) {
        const { fadeIn, fadeOut } = readElementFades(get);
        visit(
          node,
          scene
            ? {
                gain:
                  scene.gain *
                  gainOf(attrs.get("data-volume")) *
                  gainOf(attrs.get(SCENE_GAIN_ATTRIBUTE)),
                shaped:
                  scene.shaped ||
                  fadeIn > 0 ||
                  fadeOut > 0 ||
                  attrs.has(HF_AUDIO_AUTOMATION_ATTR),
              }
            : { gain: 1, shaped: false },
        );
        continue;
      }
      const location = node.sourceCodeLocation;
      if (
        (node.tagName !== "audio" && node.tagName !== "video") ||
        !scene ||
        !location ||
        attrs.has("muted")
      ) {
        visit(node, scene);
        continue;
      }
      const write = (name: string, value: string) => {
        if (attrs.get(name) === value) return;
        const span = location.attrs?.[name];
        const at = location.startOffset + 1 + node.tagName.length;
        const text = `${name}="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;
        edits.push(
          span
            ? { from: span.startOffset, to: span.endOffset, text }
            : { from: at, to: at, text: ` ${text}` },
        );
      };
      if (scene.gain === 0) {
        if (node.tagName === "video") {
          write("muted", "");
          write("data-cutroom-muted", "");
        } else if (!attrs.has("data-hidden")) {
          write("data-hidden", "");
          write("data-cutroom-track-hidden", "");
        }
        continue;
      }
      if (scene.gain !== 1)
        write(
          "data-volume",
          String(
            Math.min(
              MAX_AUDIO_GAIN,
              gainOf(attrs.get("data-volume")) * scene.gain,
            ),
          ),
        );
      const own = readElementFades(get);
      const fades = own.fadeIn > 0 || own.fadeOut > 0;
      if (!scene.shaped && !fades) continue;
      placed ??= placedMedia(html).placed;
      const item = placed.get(placedKey(node.tagName, get));
      if (!item) continue;
      const length = secondsOf(subtract(item.edge.end, item.edge.start));
      const volume = attrs.get("data-volume");
      const cut = fades
        ? mixFromHead(
            {
              ...own,
              automation: get.getAttribute(HF_AUDIO_AUTOMATION_ATTR),
              volume: volume === undefined ? null : gainOf(volume),
            },
            0,
            secondsOf(subtract(item.local.end, item.local.start)),
            length,
          )
        : null;
      if (cut) {
        if (own.fadeIn > 0) write(HF_AUDIO_FADE_IN_ATTR, String(cut.fadeIn));
        if (own.fadeOut > 0) write(HF_AUDIO_FADE_OUT_ATTR, String(cut.fadeOut));
      }
      const hosts = (item.mixedHosts ?? []).map(
        ({ start, end, automation, ...fades }) => ({
          fades,
          volume: automation
            ? parseAutomation(automation).lanes.find(
                ({ target }) => target === VOLUME_TARGET,
              )
            : undefined,
          at: secondsOf(subtract(start, item.edge.start)),
          length: secondsOf(subtract(end, start)),
        }),
      );
      const automation = scaledAutomation(
        cut ? cut.automation : get.getAttribute(HF_AUDIO_AUTOMATION_ATTR),
        length,
        hosts.flatMap(({ at, length, fades, volume }) => [
          at,
          at + fades.fadeIn,
          at + length - fades.fadeOut,
          at + length,
          ...(volume?.points.map(({ t }) => at + t) ?? []),
        ]),
        (time) =>
          hosts.reduce(
            (gain, { at, length, fades, volume }) =>
              gain *
              fadeGain(time - at, length, fades) *
              (volume ? sampleAutomationLane(volume, time - at) : 1),
            1,
          ),
      );
      if (automation) write(HF_AUDIO_AUTOMATION_ATTR, automation);
    }
  };
  visit(read(), null);
  return edits
    .sort((a, b) => b.from - a.from)
    .reduce(
      (text, { from, to, text: next }) =>
        text.slice(0, from) + next + text.slice(to),
      html,
    );
}
