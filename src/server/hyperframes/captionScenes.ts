import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { createHash } from "node:crypto";
import type { PreviewTiming } from "../../shared/preview";
import type { Project } from "../../shared/project";
import { canonicalSeconds } from "../../shared/timeline/apply";
import { renderCaptions } from "../captions/captions";
import { placedCaptions } from "../captions/project";
import { previewDocument } from "./previewBridge";
import { fingerprint } from "./previewTiming";

/** The scene manifest's hash of a scene's compiled parts. */
const sceneHash = (parts: string[]) =>
  createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
const STAMP = /\sdata-hf-id="[^"]*"/g;
const STAGE = ' class="caption-stage">';
/** After the stage: the end of a captions file, and of its served host. */
const FILE_END = "\n</div>\n</template></body></html>\n";
const HOST_END = "\n</div></div>";

const attribute = (tag: string, name: string) => {
  const found = [...tag.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))];
  return found.length === 1 ? found[0]![1]! : undefined;
};
const retimed = (tag: string, start: string, duration: string) =>
  tag
    .replace(/(\sdata-start=")[^"]*"/, `$1${start}"`)
    .replace(/(\sdata-duration=")[^"]*"/, `$1${duration}"`);
/** The id the compiler stamps on an element the page writes with no children. */
const stamped = (tag: string) =>
  attribute(ensureHfIds(`${tag}</div>`), "data-hf-id");
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
};
/** The characters of the caption words a served scene shows. */
const shownCharacters = (scene: string) =>
  new Set(
    [...scene.matchAll(/class="caption-word"[^>]*>([^<]*)</g)].flatMap(
      ([, text]) => [
        ...text!.replace(
          /&(?:amp|lt|gt|quot);/g,
          (entity) => ENTITIES[entity]!,
        ),
      ],
    ),
  );
const seconds = (value: string) =>
  value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0;

type ApprovedPreview = {
  compiled: PreviewTiming;
  sceneParts: ReadonlyMap<string, string>;
  served: { html: string };
  /** Each scene's approved caption host, read once per compiled preview. */
  captionHosts?: Map<string, CaptionHost | null>;
};
type CaptionHost = NonNullable<ReturnType<typeof readCaptionHost>>;

/**
 * An approved scene's caption host as the compiler wrote it, when serving it again in a page of
 * its own gives its served markup: the proof that a page built around a new stage serves as a
 * compile would.
 */
function readCaptionHost(
  name: string,
  parts: string,
  base: string,
  fps: string | undefined,
) {
  const split = parts.indexOf("</style>") + "</style>".length;
  const style = parts.slice(0, split);
  // Served timing is snapped to the frame grid; the compiler wrote it as the files do.
  const host = parts
    .slice(split)
    .replace(
      /(\sdata-(?:start|duration)=")([^"]*)"/g,
      (_, name: string, value: string) =>
        `${name}${canonicalSeconds(Number(value))}"`,
    );
  const hostTag = host.slice(0, host.indexOf(">") + 1);
  const stageAt = host.indexOf(STAGE);
  const stageStart = host.lastIndexOf("<div", stageAt);
  const innerTag = host.slice(hostTag.length, stageStart);
  const start = attribute(hostTag, "data-start");
  const duration = attribute(hostTag, "data-duration");
  const id = attribute(hostTag, "data-hf-id");
  const innerId = attribute(innerTag, "data-hf-id");
  if (
    split < "</style>".length ||
    sceneHash([style, host]) !== base ||
    stageAt < 0 ||
    host.indexOf(STAGE, stageAt + 1) >= 0 ||
    !host.endsWith(HOST_END) ||
    !start ||
    !duration ||
    !id ||
    !innerId
  )
    return null;
  const serve = (host: string) =>
    previewDocument(
      `<!doctype html><html><head><meta name="hf-scene-parts" content='{"shared":"","scenes":{"${name}":""}}'>${style}</head><body><main data-composition-id="${name}-scene"${fps ? ` data-fps="${fps}"` : ""}>${host}</main></body></html>`,
      "index.html",
      "",
    ).sceneParts.get(name);
  if (serve(host) !== parts) return null;
  return {
    style,
    host,
    hostTag,
    stageStart,
    innerTag,
    start,
    duration,
    id,
    innerId,
    serve,
    // The page's font subset covers only the characters it was compiled with.
    shown: shownCharacters(host),
  };
}

function captionHost(prior: ApprovedPreview, name: string) {
  const hosts = (prior.captionHosts ??= new Map());
  if (hosts.has(name)) return hosts.get(name)!;
  const parts = prior.sceneParts.get(name);
  const base = prior.compiled.scenes[name];
  const root = /<[a-z]+\s[^>]*\sdata-composition-id="[^"]*"[^>]*>/.exec(
    prior.served.html,
  )?.[0];
  const host =
    parts && base
      ? readCaptionHost(name, parts, base, root && attribute(root, "data-fps"))
      : null;
  hosts.set(name, host);
  return host;
}

/**
 * Generated captions whose words or timing changed since the approved preview was compiled,
 * served as a compile would serve them: the approved scene with the new file's stage, stamped
 * as the compiler stamps a file, and the host's new timing. Only when the rest is proven the
 * same: the approved file, rebuilt from the new one and the served stage, must be the file the
 * preview was compiled from, and serving the approved scene again must give its served markup.
 * `page` comes back with each host's approved timing, to check the rest of the timeline.
 */
export async function captionDataUpdate(
  project: Project,
  page: string,
  prior: ApprovedPreview & { dependencies: string },
  dependencies: string,
) {
  const files = prior.dependencies.split("\n");
  const hashes: Record<string, string> = {};
  const sceneParts = new Map<string, string>();
  let approved = page;
  const placed = await placedCaptions(project, "index.html", page);
  for (const item of placed) {
    const { file, content, captions, frame, fileDuration, clipId } = item;
    const entry = (text: string) =>
      fingerprint(file, `${Buffer.byteLength(text)}\0`, text);
    if (files.includes(entry(content))) continue;
    const name = frame.id;
    const sourceTags = [...page.matchAll(/<div\s[^>]*>/g)]
      .map(([tag]) => tag)
      .filter((tag) => attribute(tag, "id") === clipId);
    const sourceTag = sourceTags[0];
    if (
      !sourceTag ||
      sourceTags.length !== 1 ||
      placed.some((other) => other !== item && other.file === file) ||
      content !== renderCaptions(captions, frame, fileDuration, page)
    )
      return;
    const approvedHost = captionHost(prior, name);
    if (!approvedHost) return;
    const {
      style,
      host,
      hostTag,
      stageStart,
      innerTag,
      innerId,
      serve,
      shown,
      start: oldStart,
      duration: oldDuration,
      id: servedId,
    } = approvedHost;
    const fileStart = content.indexOf(`<div${STAGE}`);
    const newStart = attribute(sourceTag, "data-start");
    const newDuration = attribute(sourceTag, "data-duration");
    if (
      attribute(hostTag, "data-composition-file") !== file ||
      attribute(hostTag, "data-hf-cutroom-clip-id") !== clipId ||
      fileStart < 0 ||
      !content.endsWith(FILE_END) ||
      !newStart ||
      !newDuration ||
      !seconds(newStart) ||
      !seconds(newDuration)
    )
      return;
    const head = content.slice(0, fileStart);
    // The saved line choices, corrections and word styles, each written only once there are any.
    const overrides =
      /(?<= data-caption-transcript="[^"]*")(?: data-caption-(?:layout|word-edits|word-transforms)="[^"]*")*/;
    const oldOverrides = overrides.exec(innerTag)?.[0];
    const newOverrides = overrides.exec(head)?.[0];
    if (oldOverrides === undefined || newOverrides === undefined) return;
    const before =
      head
        .replace(overrides, () => oldOverrides)
        .replace(
          / data-duration="[^"]*"( data-cutroom-captions=)/,
          ` data-duration="${oldDuration}"$1`,
        ) +
      host.slice(stageStart, -HOST_END.length).replace(STAMP, "") +
      FILE_END;
    const index = files.indexOf(entry(before));
    const approvedTag = retimed(sourceTag, oldStart, oldDuration);
    const nextId = stamped(sourceTag);
    if (
      index < 0 ||
      stamped(approvedTag) !== servedId ||
      !nextId ||
      (nextId !== servedId && prior.served.html.includes(nextId)) ||
      captions.groups.some(({ words }) =>
        words.some(({ text }) => [...text].some((c) => !shown.has(c))),
      )
    )
      return;
    const stampedFile = ensureHfIds(content);
    const stage = stampedFile.slice(
      stampedFile.lastIndexOf("<div", stampedFile.indexOf(STAGE)),
      -FILE_END.length,
    );
    // The compiler keeps the file root's id on the root it flattens into the host.
    const rootId = attribute(
      /<div\s[^>]*\sdata-cutroom-captions="[^"]*"[^>]*>/.exec(
        stampedFile,
      )?.[0] ?? "",
      "data-hf-id",
    );
    if (
      !stampedFile.endsWith(FILE_END) ||
      stage.replace(STAMP, "") !== content.slice(fileStart, -FILE_END.length) ||
      !rootId
    )
      return;
    const next =
      retimed(hostTag, newStart, newDuration).replace(
        ` data-hf-id="${servedId}"`,
        ` data-hf-id="${nextId}"`,
      ) +
      innerTag
        .replace(overrides, () => newOverrides)
        .replace(` data-hf-id="${innerId}"`, ` data-hf-id="${rootId}"`) +
      stage +
      HOST_END;
    const served = serve(next);
    if (!served) return;
    files[index] = entry(content);
    approved = approved.replace(sourceTag, approvedTag);
    hashes[name] = sceneHash([style, next]);
    sceneParts.set(name, served);
  }
  if (!sceneParts.size || files.join("\n") !== dependencies) return;
  return { page: approved, hashes, parts: sceneParts };
}
