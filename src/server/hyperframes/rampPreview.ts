import { join } from "node:path";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { transform } from "lightningcss";
import type { Selector } from "lightningcss";
import {
  AudioAutomationError,
  parseAutomation,
  RATE_TARGET,
  serializeAutomation,
} from "@hyperframes/core/audio-automation";
import type { HfAutomation } from "@hyperframes/core/audio-automation";
import {
  decodeAuthoredAttribute,
  scanHtmlOpeningTags,
} from "@hyperframes/parsers";
import { requestSubPath } from "@hyperframes/studio-server";
import { isPrivateProjectFile } from "@hyperframes/studio-server/safe-path";
import { HttpError } from "../../shared/errors";
import { mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import { AUDIO_SAMPLE_RATE, resolvePiece } from "../../shared/timeline/piece";
import {
  placedKey,
  placedMedia,
  startAtPlayed,
} from "../../shared/timeline/placedMedia";
import {
  documentRampRuns,
  isSlowed,
  rampWavBytes,
} from "../../shared/timeline/rampRuns";
import type { RampRun } from "../../shared/timeline/rampRuns";
import { projectPath } from "../projects/store";
import type { GrowingRamp, MediaService } from "../media/service";
import { wavHeader } from "./rampAudio";

type Edit = { from: number; to: number; text: string };
type RampAsset = { path: string; run: RampRun; frames: number };
const companionAttrs = [
  "data-start",
  "data-duration",
  "data-end",
  "data-track-index",
  "data-hf-auto-start",
  "data-hf-media-start-basis",
  "data-hf-authored-duration",
  "data-hf-authored-end",
  "data-volume",
  "data-audio-group",
  "data-hf-group-render-id",
  "data-fade-in",
  "data-fade-out",
  "data-fx-chain",
  "data-muted",
];
const attr = (name: string, value: string) =>
  ` ${name}="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}"`;

const replacedAttrs = new Set([
  "src",
  "data-automation",
  "data-media-start",
  "data-playback-start",
  "data-playback-rate",
]);

/** A derived sound element must not change which authored styles match the picture. */
export function safeMediaStyles(styles: string[], external: boolean) {
  let audio = !external;
  let video = !external;
  const inspect = (selector: Selector) => {
    for (const part of selector) {
      if (
        part.type === "attribute" &&
        replacedAttrs.has(part.name.toLowerCase())
      )
        audio = video = false;
      if (
        (part.type === "attribute" && part.name.toLowerCase() === "muted") ||
        (part.type === "type" && part.name.toLowerCase() === "audio") ||
        (part.type === "combinator" &&
          ["next-sibling", "later-sibling"].includes(part.value)) ||
        (part.type === "id" && part.name.startsWith("cutroom-ramp-"))
      )
        video = false;
      if (part.type !== "pseudo-class") continue;
      if (
        part.kind === "is" ||
        part.kind === "not" ||
        part.kind === "where" ||
        part.kind === "any"
      ) {
        part.selectors.forEach(inspect);
        continue;
      }
      if (part.kind === "has") {
        part.selectors.forEach(inspect);
        // HyperFrames scopes a scene by checking for this compiler-owned root.
        if (
          !part.selectors.every(
            (parts) =>
              parts.length === 1 &&
              parts[0]?.type === "attribute" &&
              parts[0].name === "data-hf-inner-root" &&
              !parts[0].operation,
          )
        )
          video = false;
        continue;
      }
      if (
        ![
          "root",
          "hover",
          "focus",
          "focus-visible",
          "focus-within",
          "active",
        ].includes(part.kind)
      )
        audio = video = false;
    }
  };
  for (const style of styles) {
    if (!(audio || video)) break;
    try {
      transform({
        filename: "preview.css",
        code: Buffer.from(style),
        visitor: {
          Rule(rule) {
            if (rule.type === "import") audio = video = false;
          },
          Selector: inspect,
        },
      });
    } catch {
      return { audio: false, video: false };
    }
  }
  return { audio, video };
}

/** Whether an element plays sound prepared for a speed change instead of its own file. */
export const isRampSlice = (src: string | undefined) =>
  !!src && /\/ramp-audio\/[a-f0-9]{64}-\d+-\d+\.wav$/.test(src);

export type RampWindow = [src: string, seconds: number, onDemand?: boolean];

/** Most timelines change no speed, and their large pages need no second parse. */
const mayRamp = (html: string) =>
  scanHtmlOpeningTags(html).some(({ attributes }) =>
    attributes.some(
      (attribute) =>
        attribute.kind === "value" &&
        ((attribute.name === "data-playback-rate" &&
          isSlowed(decodeAuthoredAttribute(attribute.value))) ||
          (attribute.name === "data-automation" &&
            // Named outright, or behind an escape in the JSON or the markup.
            /rate|\\|&#/.test(attribute.value))),
    ),
  );

/** Project files and compiled Studio cache retain the authored source. */
export async function prepareRampPreview(
  html: string,
  request: URL,
  prefix: string,
  project: Project,
  media: Pick<MediaService, "rampRun" | "rampPins">,
  plan?: ReturnType<MediaService["planRamps"]>,
) {
  if (!mayRamp(html)) return null;
  const document = parse(html, { sourceCodeLocationInfo: true });
  type Node = DefaultTreeAdapterTypes.Element;
  const entries: Node[] = [];
  const ids = new Set<string>();
  const styles: string[] = [];
  let externalStyle = false;
  let base: string | undefined;
  const visit = (
    parent: DefaultTreeAdapterTypes.ParentNode,
    hidden: boolean,
  ) => {
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
      const id = attrs.get("id");
      if (id) ids.add(id);
      if (node.tagName === "base") base ??= attrs.get("href");
      if (
        node.tagName === "link" &&
        /(?:^|\s)stylesheet(?:\s|$)/i.test(attrs.get("rel") ?? "")
      )
        externalStyle = true;
      if (node.tagName === "style")
        styles.push(
          node.childNodes
            .map((child) => ("value" in child ? child.value : ""))
            .join(""),
        );
      const disabled = hidden || attrs.has("data-hidden");
      if (!disabled && (node.tagName === "audio" || node.tagName === "video"))
        entries.push(node);
      visit(node, disabled);
    }
  };
  visit(document, false);
  const safe = safeMediaStyles(styles, externalStyle);
  // Group continuous source audio before stretching so a razor doesn't interrupt the sound.
  let placement:
    | (ReturnType<typeof placedMedia> & {
        runs: ReturnType<typeof documentRampRuns>;
      })
    | undefined;
  const documentBase = URL.parse(base ?? request.href, request);
  if (!documentBase) return null;
  const edits: Edit[] = [];
  const pending: Promise<boolean>[] = [];
  const assets = new Map<string, RampAsset>();
  const pieces: RampWindow[] = [];
  const pins = media.rampPins();
  let ramp = false;
  const visited = Promise.all(
    entries.map(async (node, index) => {
      if (node.tagName === "audio" ? !safe.audio : !safe.video) return;
      const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
      const raw = attrs.get("data-automation");
      const slow = isSlowed(attrs.get("data-playback-rate"));
      const location = node.sourceCodeLocation;
      const src = attrs.get("src");
      if (
        (!raw && !slow) ||
        !src ||
        !location?.startTag ||
        attrs.has("loop") ||
        attrs.has("muted") ||
        attrs.has("data-var-src") ||
        (node.tagName === "video" &&
          (!location.endTag ||
            ![undefined, "true"].includes(attrs.get("data-has-audio"))))
      )
        return;
      let envelope: HfAutomation;
      try {
        envelope = raw ? parseAutomation(raw) : { version: 1, lanes: [] };
      } catch (error) {
        if (!(error instanceof AudioAutomationError)) throw error;
        // A source diagnostic shouldn't make the whole viewer unavailable.
        return;
      }
      const lane = envelope.lanes.find((entry) => entry.target === RATE_TARGET);
      if (!lane?.points.length && !slow) return;
      if (!placement) {
        const placed = placedMedia(html);
        placement = {
          ...placed,
          runs: documentRampRuns({ ...placed, includeSlow: true }),
        };
      }
      const { fps, placed, runs } = placement;
      const key = placedKey(node.tagName, {
        getAttribute: (name) => attrs.get(name) ?? null,
      });
      const item = placed.get(key);
      const slice = runs.get(key);
      if (item?.kind !== "media" || !slice) return;
      const piece = resolvePiece(item, fps);
      const url = URL.parse(src, documentBase);
      if (
        !url ||
        url.origin !== request.origin ||
        !url.pathname.startsWith(`${prefix}preview/`) ||
        url.search ||
        url.hash
      )
        return;
      const path = requestSubPath(url.href, "isolated/:key/preview");
      if (!path || path.includes("\0") || !mediaKind(path)) return;
      const canonical = await projectPath(project, path).catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status < 500) return null;
          if (
            error instanceof Error &&
            "code" in error &&
            ["ENOTDIR", "EACCES", "EPERM"].includes(String(error.code))
          )
            return null;
          throw error;
        },
      );
      if (
        !canonical ||
        isPrivateProjectFile(project.path, join(project.path, path))
      )
        return;
      ramp = true;
      const timing = new Map(
        startAtPlayed(piece, (name) => attrs.get(name) ?? null),
      );
      const prepare = async () => {
        if (plan) return plan(canonical, slice, pins);
        // A standalone page has no live document to rebuild from. Warm its cache first.
        const result = await media.rampRun(
          project,
          path,
          slice.run,
          slice.frames,
          pins,
        );
        if (result.pending) pending.push(result.pending);
        return result.available ? result.key : undefined;
      };
      const id = await prepare().catch((error: unknown) => {
        console.warn("Could not prepare preview ramp audio:", error);
        return null;
      });
      if (!id) return;
      // Every piece of a run asks for the same extent, so any one of them can rebuild it.
      assets.set(id, { path, run: slice.run, frames: slice.frames });
      const prepared = `${prefix}ramp-audio/${id}-${slice.from}-${slice.to}.wav`;
      pieces.push([
        prepared,
        (slice.to - slice.from) / AUDIO_SAMPLE_RATE,
        !!plan,
      ]);
      // A trimmed mount re-times the clip-local lanes; the rate lane goes into the prepared sound.
      const mixed = timing.get("data-automation");
      timing.delete("data-automation");
      const lanes = mixed ? parseAutomation(mixed) : envelope;
      const remaining = lanes.lanes.filter(
        (entry) => entry.target !== RATE_TARGET,
      );
      const audio = remaining.length
        ? serializeAutomation({ ...lanes, lanes: remaining })
        : null;
      if (node.tagName === "video") {
        let id = `cutroom-ramp-${index}`;
        while (ids.has(id)) id += "-";
        ids.add(id);
        const routing = companionAttrs
          .flatMap((name) => {
            const value = timing.get(name) ?? attrs.get(name);
            return value === undefined ? [] : [attr(name, value)];
          })
          .join("");
        edits.push({
          from: location.endTag!.endOffset,
          to: location.endTag!.endOffset,
          text: `<audio style="display:none!important"${attr("id", id)}${attr("src", prepared)}${routing}${audio ? attr("data-automation", audio) : ""}></audio>`,
        });
        const offset = location.startTag.endOffset - 1;
        edits.push({ from: offset, to: offset, text: " muted" });
        return;
      }
      const replacements = new Map<string, string | null>([
        ["src", prepared],
        ["data-automation", audio],
        ["data-media-start", null],
        ["data-playback-start", null],
        ["data-playback-rate", null],
        ...timing,
      ]);
      for (const [name, value] of replacements) {
        const span = location.attrs?.[name];
        if (span)
          edits.push({
            from: span.startOffset,
            to: span.endOffset,
            text: value === null ? "" : attr(name, value).slice(1),
          });
      }
    }),
  );
  await visited.catch((error: unknown) => {
    pins.release();
    throw error;
  });
  if (!ramp) {
    pins.release();
    return null;
  }
  for (const { from, to, text } of edits.sort((a, b) => b.from - a.from))
    html = html.slice(0, from) + text + html.slice(to);
  return { html, assets, pending, pieces, pins };
}

/**
 * Run samples `[from, to)` as a WAV of their own: a header, then that byte range of the run,
 * streamed. A single HTTP range is honoured, as a browser asks for when it seeks.
 */
export async function rampSliceResponse(
  file:
    | string
    | GrowingRamp
    | { frames: number; prepare: () => Promise<string | GrowingRamp> },
  from: number,
  to: number,
  range: string | undefined,
  signal = new AbortController().signal,
  head = false,
) {
  const sourceFile = typeof file === "string" ? Bun.file(file) : file;
  const data = rampWavBytes(from);
  const covered =
    "frames" in sourceFile
      ? sourceFile.frames >= to
      : rampWavBytes(to) <= sourceFile.size;
  if (to <= from || !covered)
    throw new HttpError(404, "The ramp audio run does not cover this clip.");
  const header = wavHeader(to - from);
  const size = rampWavBytes(to - from);
  const asked = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
  let first = 0;
  let last = size - 1;
  if (asked && (asked[1] || asked[2])) {
    if (asked[1]) {
      first = Number(asked[1]);
      if (asked[2]) last = Math.min(last, Number(asked[2]));
    } else first = Math.max(0, size - Number(asked[2]));
    if (first > last)
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
  }
  let pending =
    first < header.length
      ? header.subarray(first, Math.min(header.length, last + 1))
      : null;
  let position = data + Math.max(0, first - header.length);
  const end = data + Math.max(0, last + 1 - header.length);
  const headers = new Headers({
    "Content-Type": "audio/wav",
    "Accept-Ranges": "bytes",
    "Content-Length": String(last - first + 1),
  });
  if (asked && (asked[1] || asked[2]))
    headers.set("Content-Range", `bytes ${first}-${last}/${size}`);
  const options = { status: headers.has("Content-Range") ? 206 : 200, headers };
  // A metadata probe or a discarded seek should not start a full stretch.
  if (head || position === end)
    return new Response(head ? null : pending, options);
  signal.throwIfAborted();
  const prepared =
    "prepare" in sourceFile ? await sourceFile.prepare() : sourceFile;
  const run = typeof prepared === "string" ? Bun.file(prepared) : prepared;
  const reader =
    "slice" in run ? run.slice(position, end).stream().getReader() : null;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  let held = false;
  const source: UnderlyingDefaultSource<Uint8Array> = {
    async pull(controller) {
      if (pending) {
        controller.enqueue(pending);
        pending = null;
        return;
      }
      if ("frames" in run && position < end) {
        // Opening another page can release this document's pins before the final read.
        if (!held) {
          run.hold(active);
          held = true;
        }
        try {
          const bytes = await run.read(
            position,
            Math.min(end, position + 1024 * 1024),
            active,
          );
          if (!bytes.length) throw new Error("The ramp audio ended early.");
          position += bytes.length;
          controller.enqueue(bytes);
          if (position === end) stop.abort();
        } catch (error) {
          stop.abort();
          throw error;
        }
        return;
      }
      const next = await reader?.read();
      if (!next || next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      stop.abort();
      return reader?.cancel();
    },
  };
  const body = new ReadableStream(source, { highWaterMark: 0 });
  return new Response(body, options);
}
