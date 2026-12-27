import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { fileContentVersion } from "@hyperframes/studio-server";
import { Hono } from "hono";
import { HttpError } from "../../shared/errors";
import {
  LayerTextQuerySchema,
  LayerTextUpdateSchema,
} from "../../shared/layerText";
import { LOOK_FIELDS, scriptedLookReason } from "../../shared/layerText";
import type { LayerTextSnapshot, LookField } from "../../shared/layerText";
import type { Project } from "../../shared/project";
import { AGENT_HEADER } from "../../shared/review";
import { TimelineError } from "../../shared/timeline/apply";
import {
  editStyle,
  sameStyle,
  takesStyleField,
} from "../../shared/timeline/elementStyle";
import { isPinnedGsap } from "../hyperframes/previewTimingPolicy";
import { inspectLayerText } from "../timeline/composition";
import { compositionFonts } from "../timeline/read";
import { undeclaredFontReason } from "../timeline/titles";
import { projectMutationGuard } from "./authorization";
import { lockedCompositionTracks } from "./lockedCompositionTracks";
import { checkFillImage } from "./media";
import { projectWritePath, resolveProjectPath } from "./path";
import { scriptedParts } from "./scriptedParts";
import type { ReviewService } from "./review";
import { historyWho, parseInput } from "./routes";
import { readSource } from "./store";
import type { ProjectStore } from "./store";

async function compositionFile(project: Project, path: string) {
  const requested = posix.normalize(path.replaceAll("\\", "/"));
  const resolved = await resolveProjectPath(project, requested);
  if (!/\.html?$/i.test(requested) || !/\.html?$/i.test(resolved.path))
    throw new HttpError(400, "Choose an HTML composition inside the project.");
  const absolute = await projectWritePath(project, requested);
  if (absolute !== resolved.absolute)
    throw new HttpError(
      409,
      "The composition path changed. Inspect layers again.",
    );
  return resolved;
}

/** The code of a page's scripts, with the project's own files read in. Web libraries are not. */
const pageScripts = (
  project: Project,
  composition: string,
  scripts: readonly { src: string | null; code: string }[],
) =>
  Promise.all(
    scripts.map(async ({ src, code }) => {
      if (src === null) return code;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) return "";
      const file = src.replace(/[?#].*$/, "");
      const source = await resolveProjectPath(
        project,
        posix.join(posix.dirname(composition), file),
      )
        .catch(() => resolveProjectPath(project, file))
        .then(({ absolute }) => readFile(absolute, "utf8"))
        .catch(() => "");
      return isPinnedGsap(source) ? "" : source;
    }),
  );

/** The look fields a CSS property, as a script names it, draws. */
const lookFields = (property: string): LookField[] => {
  if (property === "filter") return ["shadow", "blur"];
  if (property === "font")
    return ["fontFamily", "fontSize", "fontWeight", "italic", "lineHeight"];
  if (property === "fontStyle") return ["italic"];
  if (/^webkitTextStroke/i.test(property)) return ["stroke"];
  if (/^border\w*Radius$/.test(property)) return ["borderRadius"];
  if (/^(?:border|outline)(?!Collapse|Spacing|Image)/.test(property))
    return ["border"];
  if (/^background(?:Color|Image)?$/.test(property)) return ["fill"];
  if (property === "mixBlendMode") return ["blend"];
  return LOOK_FIELDS.filter((field) => field === property);
};

export function createLayerTextRoutes(
  store: ProjectStore,
  reviews: ReviewService,
) {
  const api = new Hono();
  api.use("/projects/:id/layer-text", projectMutationGuard(reviews));
  const path = "/projects/:id/layer-text";
  const read = async (
    project: Project,
    { path: composition }: Awaited<ReturnType<typeof compositionFile>>,
    clipId: string | undefined,
  ) => {
    const [source, document] = await Promise.all([
      readSource(project, composition),
      store.document(project),
    ]);
    const lockedTracks = await lockedCompositionTracks(
      project,
      composition,
      document.timelines,
    );
    const inspect = async (
      content = source.content,
      version = source.version,
    ) => {
      try {
        const { locked, layers, parts, elements, scripts, write } =
          inspectLayerText(content, composition, lockedTracks, clipId);
        const scripted = scriptedParts(
          content,
          elements,
          await pageScripts(project, composition, scripts),
        );
        const reasonFor = (id: string, reason: string | null) =>
          reason ??
          (scripted.get(id)?.words
            ? "A script sets this text at runtime. Edit it in Source."
            : null);
        const snapshot: LayerTextSnapshot = {
          composition,
          clipId,
          version,
          locked,
          layers: layers.map((layer) => ({
            ...layer,
            reason: reasonFor(layer.id, layer.reason),
          })),
          parts: parts.map((part) => ({
            ...part,
            // An empty element a script fills has no words here, and says why.
            reason: reasonFor(part.id, part.reason),
            replaced: scripted.get(part.id)?.replaces ?? false,
            scripted: [
              ...new Set(
                [...(scripted.get(part.id)?.properties ?? [])].flatMap(
                  lookFields,
                ),
              ),
            ],
          })),
        };
        return { snapshot, write };
      } catch (error) {
        if (error instanceof TimelineError)
          throw new HttpError(
            error.code === "not_found" ? 404 : 422,
            error.message,
          );
        throw error;
      }
    };
    return { source, inspect };
  };
  api.get(path, async (c) => {
    const input = parseInput(LayerTextQuerySchema, c.req.query());
    const project = await store.get(c.req.param("id"));
    const composition = await compositionFile(project, input.composition);
    const { inspect } = await read(project, composition, input.clipId);
    return c.json((await inspect()).snapshot);
  });
  api.post(path, async (c) => {
    const input = parseInput(LayerTextUpdateSchema, await c.req.json());
    const project = await store.get(c.req.param("id"));
    const file = await compositionFile(project, input.composition);
    const { path: composition } = file;
    const { clipId, layerId, text, style, opacity } = input;
    if (text === undefined && !style && opacity === undefined)
      throw new HttpError(400, "Pass text, style or opacity to change.");
    const label = text === undefined ? "Edit part style" : "Edit layer text";
    const result = await reviews.editComposition(
      project,
      composition,
      c.req.header(AGENT_HEADER),
      () =>
        store.mutateWithEntry(
          project,
          label,
          async () => {
            // Read the lock in the same queue as timeline changes, even if the HTML version is unchanged.
            const { source, inspect } = await read(project, file, clipId);
            if (source.version !== input.expectedVersion)
              throw new HttpError(
                409,
                "The source changed. Inspect layers again before editing.",
              );
            const current = await inspect();
            if (current.snapshot.locked)
              throw new HttpError(422, "This graphic is on a locked track.");
            const target = current.snapshot.parts.find(
              ({ id }) => id === layerId,
            );
            if (!target)
              throw new HttpError(
                422,
                "This layer cannot be edited here. Use Source.",
              );
            if (text !== undefined && target.reason)
              throw new HttpError(422, target.reason);
            if (text !== undefined && target.text === null)
              throw new HttpError(422, "This part has no words of its own.");
            const kind =
              target.tag === "img"
                ? "image"
                : target.tag === "video"
                  ? "video"
                  : "element";
            const misplaced = Object.keys(style ?? {}).find(
              (field) => !takesStyleField(kind, field),
            );
            if (misplaced)
              throw new HttpError(422, `This part does not take ${misplaced}.`);
            const scripted = target.scripted.filter((field) =>
              field === "opacity"
                ? opacity !== undefined
                : style?.[field] !== undefined,
            );
            if (scripted.length)
              throw new HttpError(422, scriptedLookReason(scripted));
            if (style?.fontFamily) {
              const fonts = await compositionFonts(
                project,
                composition,
                source.content,
              );
              if (!fonts.has(style.fontFamily))
                throw new HttpError(
                  422,
                  undeclaredFontReason(style.fontFamily, fonts),
                );
            }

            await checkFillImage(project, composition, style?.fill);

            const after = current.write(layerId, { text, style, opacity });
            if (after === source.content) return current.snapshot;
            const next = (await inspect(after, fileContentVersion(after)))
              .snapshot;
            const updated = next.parts.find(({ id }) => id === layerId);
            if (
              !updated ||
              (text !== undefined &&
                (updated.text !== text || updated.reason !== null)) ||
              !sameStyle(updated.style, editStyle(target.style, style ?? {})) ||
              (opacity !== undefined && updated.opacity !== opacity)
            )
              throw new HttpError(
                422,
                "This edit could not preserve the layer's markup. Use Source.",
              );
            const destination = await compositionFile(project, composition);
            if (destination.path !== composition)
              throw new HttpError(
                409,
                "The composition path changed. Inspect layers again.",
              );
            store.writeFiles(project, [
              {
                sourceFile: composition,
                absPath: destination.absolute,
                before: source.content,
                after,
                expectedVersion: input.expectedVersion,
              },
            ]);
            return next;
          },
          historyWho(reviews, c, project),
        ),
      input.noteId,
      { label },
    );
    return c.json(result);
  });
  return api;
}
