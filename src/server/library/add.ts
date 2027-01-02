import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import { COMPONENT_SECONDS, libraryTitle } from "../../shared/library";
import type { LibraryAdd, LibraryAdded } from "../../shared/library";
import { sourceUrl } from "../../shared/media";
import { editorFile } from "../media/cacheKeys";
import type { Project } from "../../shared/project";
import { applyAll, randomClipId, toFrames } from "../../shared/timeline/apply";
import { TimelineError } from "../../shared/timeline/errors";
import { CommandSchema } from "../../shared/timeline/schema";
import { higherPlacementTrack, newTrack } from "../../shared/timeline/tracks";
import type { Timeline, TimelineView } from "../../shared/timeline/schema";
import { checkVariableValues } from "../../shared/variables";
import type { HistoryWho } from "../history/historyLog";
import { projectWritePath } from "../projects/path";
import type { ReviewService } from "../projects/review";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import type { createTimelineRoutes } from "../timeline/routes";
import {
  compositionScope,
  setElementAttributes,
  sourceVariables,
} from "../timeline/composition";
import { NEEDS_MARKUP, REGISTRY_LICENSE, sceneFile } from "./registry";
import type { Library, RegistryItem } from "./registry";
import { npmFileHash, npmModule } from "./npmFiles";
import { PROJECT_VENDOR, gsapDist, withProjectScripts } from "./scripts";
import { bindSceneWords } from "./textFields";

type TimelineRoutes = Pick<
  ReturnType<typeof createTimelineRoutes>,
  "editInWindow" | "timelineSnapshot"
>;

type LibraryAddInput = Required<Pick<LibraryAdd, "composition" | "mode">> &
  Omit<LibraryAdd, "composition" | "mode">;

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("'", "&#39;");

/**
 * What a fragment's "Timeline integration" note adds to a host's timeline: its `tl.` statements
 * and the helpers they use, each to its last line, without the note's words or the names the
 * host sets itself.
 */
export function integrationRecipe(snippet: string) {
  const note = /Timeline integration\b([\s\S]*?)-->/.exec(snippet)?.[1] ?? "";
  const starts =
    /^\s*(?:tl\.|if \(|gsap\.[\w.]+\(|\w+\.forEach\(|(?:const|let|var) (?!(?:tl|startTime|endTime)\b))/;
  let open = 0;
  return note
    .split("\n")
    .filter((line) => {
      if (!open && !starts.test(line)) return false;
      open += line.split(/[([{]/).length - line.split(/[)\]}]/).length;
      return true;
    })
    .join("\n");
}

/** The GSAP files a fragment's recipe runs on. */
const recipeScripts = (recipe: string) => [
  "gsap.min.js",
  ...(recipe.includes("MotionPathPlugin") ? ["MotionPathPlugin.min.js"] : []),
];

/** What a snippet puts on the page itself: no comments, styles or scripts. */
const markup = (snippet: string) =>
  snippet
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, "")
    .trim();

/**
 * A composition at the timeline's size around a fragment component: its markup, styles and
 * script as written, its variables declared on the root, and its own timeline built from the
 * recipe its author wrote for hosts, from the start when it would begin after the clip ends.
 * Like the rest of the item, the recipe runs only in the preview's sandbox and the renderer.
 */
export function componentHost(
  item: Pick<RegistryItem, "name" | "variables">,
  snippet: string,
  size: { width: number; height: number },
  path: string,
) {
  const recipe = integrationRecipe(snippet).replaceAll("</", "<\\/");
  // Modules run after the page's other scripts, in order, so a recipe that uses what one made is one too.
  const afterModules = /<script\b[^>]*\btype\s*=\s*["']module["']/i.test(
    snippet,
  )
    ? ' type="module"'
    : "";
  const declarations = item.variables.length
    ? ` data-composition-variables='${attribute(JSON.stringify(item.variables))}'`
    : "";
  return `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
${recipeScripts(recipe)
  .map(
    (file) =>
      `    <script src="${sourceUrl(path, `${PROJECT_VENDOR}/${file}`)}"></script>`,
  )
  .join("\n")}
  </head>
  <body>
    <div data-composition-id="${item.name}" data-width="${size.width}" data-height="${size.height}" data-duration="${COMPONENT_SECONDS}"${declarations}>
      <style>
        [data-composition-id="${item.name}"] {
          position: relative;
          width: ${size.width}px;
          height: ${size.height}px;
          overflow: hidden;
          display: grid;
          place-items: center;
        }
      </style>
${snippet}
      <script${afterModules}>
        (function () {
          var tl = gsap.timeline({ paused: true });
          var startTime = 0;
          var endTime = ${COMPONENT_SECONDS};
${recipe}
          var first = tl.getChildren(false)[0];
          if (first && first.startTime() >= endTime) tl.shiftChildren(-first.startTime());
          window.__timelines = window.__timelines || {};
          window.__timelines["${item.name}"] = tl;
        })();
      </script>
    </div>
  </body>
</html>
`;
}

/** `compositions/name.html`, then `compositions/name-2.html` and on. */
const numbered = (path: string, copy: number) =>
  copy === 1 ? path : path.replace(/(\.[^./]+)?$/, `-${copy}$1`);

/**
 * An item's files as they land in a project, its scene first: GSAP, its plugins and the pinned npm
 * files pointed at the project's own copies (which join the list), and a fragment component
 * replaced by its host. `size` is the timeline's, which a host is drawn at.
 */
export async function itemProjectFiles(
  library: Library,
  item: RegistryItem,
  size: { width: number; height: number },
) {
  const cached = await library.files(item);
  const bytesOf = (target: string) =>
    readFile(join(library.itemDir(item.name), target));
  const scene = sceneFile(item);
  if (!scene || !cached.some(({ target }) => target === scene.target))
    throw new HttpError(422, `${item.title} has no composition to place.`);
  const text = new TextDecoder();
  const snippet = text.decode(await bytesOf(scene.target));
  const drawn = markup(snippet);
  if (!drawn) throw new HttpError(422, `${item.title}: ${NEEDS_MARKUP}`);
  const fragment =
    item.type === "hyperframes:component" &&
    !/\bdata-composition-id\s*=/.test(drawn);
  const files: {
    path: string;
    bytes: Uint8Array | string;
    /** The scene as Cutroom copied it before its words became variables. */
    unbound?: string;
  }[] = [];
  const vendored = new Set<string>();
  const local = (html: string, path: string) => {
    const result = withProjectScripts(html, path);
    for (const file of result.vendored) vendored.add(file);
    return result.html;
  };
  for (const { target } of cached) {
    // A fragment plays from its host, which holds it; on its own it is no composition.
    if (fragment && target === scene.target) continue;
    const bytes = await bytesOf(target);
    const html = /\.html?$/i.test(target) && local(text.decode(bytes), target);
    if (html !== false && target === scene.target) {
      const bound = bindSceneWords(html, target);
      files.push({
        path: target,
        bytes: bound,
        ...(bound !== html && { unbound: html }),
      });
    } else files.push({ path: target, bytes: html === false ? bytes : html });
  }
  const host = posix.join("compositions", `${item.name}.html`);
  if (fragment) {
    for (const file of recipeScripts(integrationRecipe(snippet)))
      vendored.add(file);
    files.push({
      path: host,
      bytes: componentHost(item, local(snippet, host), size, host),
    });
  }
  // A set yields what is added while it is read, so a module's own imports follow it.
  for (const file of vendored) {
    let bytes: Uint8Array | string;
    if (!npmFileHash(file)) bytes = await readFile(join(gsapDist, file));
    else {
      bytes = await library.npmFileBytes(file);
      if (file.endsWith(".js")) {
        const module = npmModule(file, text.decode(bytes));
        bytes = module.code;
        for (const needed of module.imports) vendored.add(needed);
      }
    }
    files.push({ path: `${PROJECT_VENDOR}/${file}`, bytes });
  }
  const scenePath = fragment ? host : scene.target;
  files.sort(
    (a, b) => Number(b.path === scenePath) - Number(a.path === scenePath),
  );
  return { scene: scenePath, files, fragment };
}

/**
 * The commands that place the item: its tracks made first when they are new, then the clip. On
 * top, the clip goes on the first track above `track` with its whole length free, so it cuts
 * nothing, and under captions showing there. A part marked from an In point is inserted at its marked length and slipped by
 * `start`: the clip keeps its place and length and plays the item from there, and nothing past
 * the marked part is overwritten.
 */
function placement(
  timeline: Timeline,
  input: Pick<LibraryAddInput, "track" | "at" | "mode" | "duration" | "start">,
  item: RegistryItem,
  src: string,
  label: string,
) {
  const start = input.start ?? 0;
  const sourceEnd = toFrames(item.duration ?? COMPONENT_SECONDS, timeline.fps);
  const duration = input.duration ?? sourceEnd - start;
  if (start >= sourceEnd)
    throw new HttpError(
      422,
      `Choose an In point within ${label}'s ${sourceEnd} frames.`,
    );
  const id = start
    ? randomClipId(
        item.name,
        null,
        new Set(timeline.clips.map((clip) => clip.id)),
      )
    : undefined;
  const destination =
    timeline.tracks.find(({ index }) => index === input.track) ??
    newTrack(input.track, "video");
  if (destination.kind !== "video")
    throw new HttpError(422, `Place ${label} on or above a video track.`);
  const { track, prepare } =
    input.mode === "top"
      ? higherPlacementTrack(timeline, destination, input.at, duration)
      : {
          track: destination,
          prepare: timeline.tracks.includes(destination)
            ? []
            : [{ type: "setTrack", index: destination.index, kind: "video" }],
        };
  return z.array(CommandSchema).parse([
    ...prepare,
    {
      type: "insert",
      // The range on top is free, so nothing is cut or pushed along.
      mode: input.mode === "top" ? "overwrite" : input.mode,
      track: track.index,
      at: input.at,
      clip: {
        ...(id && { id }),
        kind: "composition",
        src,
        duration,
        label,
      },
    },
    ...(id ? [{ type: "slip", clipId: id, by: start }] : []),
  ]);
}

/**
 * Copies a library item into the project and places it as a scene clip, in one history entry.
 * Files the project already has unchanged are reused. An edited copy of the item's scene keeps
 * its edits and the new one goes in beside it as `name-2.html`; an edited asset is kept as it is.
 * The item's license, author and source are recorded in cutroom.json beside the files it added;
 * an item without a license of its own carries the registry's, marked as inherited.
 */
export async function addLibraryItem({
  store,
  reviews,
  library,
  timeline,
  project,
  input,
  token,
  who,
}: {
  store: ProjectStore;
  reviews: ReviewService;
  library: Library;
  timeline: TimelineRoutes;
  project: Project;
  input: LibraryAddInput;
  token: string | undefined;
  who: HistoryWho | undefined;
}): Promise<LibraryAdded> {
  const item = await library.item(input.name);
  const { disabled } = library.describe(item, false);
  if (disabled) throw new HttpError(422, `${item.title}: ${disabled}`);
  const title = libraryTitle(item.title);
  const label = `Added ${title} from the HyperFrames library`;
  // A placement the engine refuses, such as onto an audio or locked track, is refused before
  // anything is downloaded or written.
  const current: TimelineView | { error: string } =
    await timeline.timelineSnapshot(project, input.composition);
  if ("error" in current) throw new HttpError(422, current.error);
  const refusal = (error: unknown) =>
    error instanceof TimelineError ? new HttpError(422, error.message) : error;
  try {
    applyAll(
      current.timeline,
      placement(
        current.timeline,
        input,
        item,
        "compositions/placed.html",
        title,
      ),
      { composition: input.composition },
    );
  } catch (error) {
    throw refusal(error);
  }
  // Downloads happen before the edit starts, so a slow network never holds the project.
  // The preview and export draw a composition without a size at 1920 x 1080.
  const { scene, files } = await itemProjectFiles(
    library,
    item,
    current.size ?? { width: 1920, height: 1080 },
  );
  // Values are checked against the scene as it lands, its words' variables included.
  const sceneBytes = files.find(({ path }) => path === scene)!.bytes;
  const declarations = sourceVariables(
    typeof sceneBytes === "string"
      ? sceneBytes
      : new TextDecoder().decode(sceneBytes),
    compositionScope(scene),
  ).declarations;
  const variables = checkVariableValues(input.variables ?? {}, declarations);

  return reviews.editComposition(
    project,
    input.composition,
    token,
    async () => {
      const { value, entry } = await store.mutateWithEntry(
        project,
        label,
        async () => {
          const added: string[] = [];
          const kept: string[] = [];
          const placedFiles = new Set<string>();
          /**
           * Puts `bytes` at `path` unless the project has them there already. A different file
           * at `path` is the project's own edit: kept, or, with `rename`, left beside a new copy.
           */
          const place = async (
            path: string,
            bytes: Uint8Array | string,
            rename: boolean,
            unbound?: string,
          ): Promise<string> => {
            const hash = sha256(bytes);
            for (let copy = 1; copy < 100; copy++) {
              const target = numbered(path, copy);
              placedFiles.add(target);
              const absolute = await projectWritePath(project, target, {
                allowMissing: true,
                sourceOnly: false,
              });
              const existing = await readFile(absolute).catch(
                (error: unknown) => {
                  if (
                    error instanceof Error &&
                    "code" in error &&
                    error.code === "ENOENT"
                  )
                    return null;
                  throw error;
                },
              );
              if (existing && sha256(existing) === hash) return target;
              // A copy an earlier Cutroom made, untouched since, takes the words' variables in
              // place: their defaults are the words it shows, so its other uses look the same.
              if (
                existing &&
                unbound !== undefined &&
                typeof bytes === "string" &&
                sha256(existing) === sha256(unbound)
              ) {
                const source = await readSource(project, target);
                store.writeFiles(project, [
                  {
                    sourceFile: target,
                    absPath: absolute,
                    before: source.content,
                    after: bytes,
                    expectedVersion: source.version,
                  },
                ]);
                added.push(target);
                return target;
              }
              if (existing && !rename) {
                kept.push(target);
                return target;
              }
              if (existing) {
                placedFiles.delete(target);
                continue;
              }
              await mkdirWithinProjectAsync(project.path, dirname(absolute));
              await writeFile(absolute, bytes, { flag: "wx" });
              store.captureHistoryCreation(absolute, bytes);
              added.push(target);
              return target;
            }
            throw new HttpError(
              409,
              `The project has too many edited copies of ${path}.`,
            );
          };

          let scenePath = scene;
          for (const file of files) {
            // An edited scene stays beside the new copy; edited assets and GSAP stay as authored.
            const placed = await place(
              file.path,
              file.bytes,
              file.path === scene,
              file.unbound,
            );
            if (file.path === scene) scenePath = placed;
          }

          let before = new Set<string>();
          const src = sourceUrl(input.composition, scenePath);
          const view = await timeline
            .editInWindow(
              project,
              input.composition,
              (latest: Timeline) => {
                before = new Set(latest.clips.map((clip) => clip.id));
                // The engine writes a clip as inserted, so its slip is a second edit in this entry.
                return placement(latest, input, item, src, title).filter(
                  ({ type }) => type !== "slip",
                );
              },
              token !== undefined,
            )
            .catch((error: unknown) => {
              throw refusal(error);
            });
          const clip = view.timeline.clips.find(
            (candidate) =>
              !before.has(candidate.id) &&
              candidate.kind === "composition" &&
              candidate.src === src,
          );
          if (!clip)
            throw new HttpError(
              500,
              `${title} was not placed on the timeline.`,
            );
          const start = input.start;
          if (start)
            await timeline
              .editInWindow(
                project,
                input.composition,
                () => [{ type: "slip", clipId: clip.id, by: start }],
                token !== undefined,
              )
              .catch((error: unknown) => {
                throw refusal(error);
              });

          if (Object.keys(variables).length) {
            const source = await readSource(project, input.composition);
            const after = setElementAttributes(source.content, clip.id, [
              ["data-variable-values", JSON.stringify(variables)],
            ]);
            if (!after)
              throw new HttpError(500, `${title}'s values were not saved.`);
            store.writeFiles(project, [
              {
                sourceFile: input.composition,
                absPath: await projectWritePath(project, input.composition),
                before: source.content,
                after,
                expectedVersion: source.version,
              },
            ]);
          }

          const document = await store.document(project);
          const record = {
            name: item.name,
            ref: library.ref,
            source: `registry/${item.type === "hyperframes:block" ? "blocks" : "components"}/${item.name}`,
            license: item.license ?? REGISTRY_LICENSE,
            ...(item.license ? {} : { licenseInherited: true as const }),
            ...(item.author && { author: item.author }),
            files: files
              .map(({ path }) => (path === scene ? scenePath : path))
              .filter((path) => !path.startsWith(`${PROJECT_VENDOR}/`)),
          };
          const others = (document.library ?? []).filter(
            (entry) => entry.name !== item.name,
          );
          const previous = document.library?.find(
            (entry) => entry.name === item.name,
          );
          // The store matches a write to the read it changes, so the record goes on that object.
          document.library = [
            ...others,
            previous
              ? {
                  ...record,
                  files: [...new Set([...previous.files, ...record.files])],
                }
              : record,
          ];
          await store.writeDocument(project, document);
          const versions = Object.fromEntries(
            await Promise.all(
              [...placedFiles].map(async (path) => [
                path,
                (
                  await editorFile(
                    path,
                    await projectWritePath(project, path, {
                      sourceOnly: false,
                    }),
                  )
                ).version,
              ]),
            ),
          );
          return {
            clipId: clip.id,
            composition: scenePath,
            added,
            kept,
            versions,
            textVariables: declarations
              .filter(({ type }) => type === "string")
              .map(({ id }) => id),
          };
        },
        who,
        { category: "library" },
      );
      return { entry, value: { ...value, historyId: entry?.id } };
    },
    input.noteId,
    { label },
  );
}
