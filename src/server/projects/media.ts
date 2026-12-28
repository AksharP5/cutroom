import { readdir, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { collectSubCompositionSrcs } from "@hyperframes/parsers/asset-resolution";
import { inMediaTrash, localMediaPath } from "../../shared/media";
import type { MediaClip, Project } from "../../shared/project";
import type { ElementStyleEdit } from "../../shared/timeline/elementStyle";
import { TimelineError } from "../../shared/timeline/errors";
import {
  compositionMarkup,
  compositionScope,
  sourceOf,
} from "../timeline/composition";
import { projectPath, readSource } from "./store";
import {
  canonicalAssetPath,
  resolveProjectPath,
  unavailableProjectFile,
} from "./path";

/** Refuses a fill with an image the project doesn't have, which would draw nothing. */
export async function checkFillImage(
  project: Project,
  composition: string,
  fill: ElementStyleEdit["fill"],
) {
  if (typeof fill !== "object" || !fill || !("src" in fill)) return;
  const path = localMediaPath(composition, fill.src);
  if (
    path === null ||
    inMediaTrash(path) ||
    (await canonicalAssetPath(project, path)) === null
  )
    throw new TimelineError(
      "not_found",
      `"${fill.src}" is not an image in this project. Write its path from the folder of ${composition}.`,
    );
}

/** Every HTML file in the project, as project-relative paths. Hidden and vendored folders are skipped. */
export async function compositionFiles(
  project: Pick<Project, "path">,
): Promise<string[]> {
  const sources: string[] = [];
  const ignored = new Set(["node_modules", "dist", "build"]);
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.html?$/i.test(entry.name))
        sources.push(relative(project.path, path));
      if (sources.length > 1000) return;
    }
  };
  await walk(project.path);
  return sources;
}

/** Follow the compiler's project-root mount paths without walking ignored folders. */
export async function* compositionSources(
  project: Pick<Project, "path">,
  options: {
    files?: Iterable<string>;
    changed?: Iterable<string>;
    readOverride?: (path: string) => Promise<string | null | undefined>;
  } = {},
) {
  const discovered = new Set(
    options.files ?? (await compositionFiles(project)),
  );
  const entries = new Set([
    "index.html",
    ...discovered,
    ...(options.changed ?? []),
  ]);
  const visited = new Map<string, boolean>();
  for (const entry of entries) {
    const compositions = new Map([[entry, false]]);
    for (const [path, mounted] of compositions) {
      const previous = visited.get(path);
      if (previous === true || previous === mounted || inMediaTrash(path))
        continue;
      visited.set(path, mounted);
      let canonical = path;
      let content = await options.readOverride?.(path);
      if (content === undefined && !discovered.has(path)) {
        // The history ledger records the owned source, including edits read through aliases.
        const resolved = await resolveProjectPath(project, path)
          .then(async (source) =>
            (await stat(source.absolute)).isFile() ? source : null,
          )
          .catch((error: unknown) => {
            if (unavailableProjectFile(error)) return null;
            throw error;
          });
        if (!resolved) continue;
        canonical = resolved.path;
        if (canonical !== path)
          content = await options.readOverride?.(canonical);
      }
      if (content === null) continue;
      content ??= (await readSource(project, path)).content;
      if (/data-composition-src/i.test(content))
        for (const src of collectSubCompositionSrcs(content)) {
          const child = localMediaPath("index.html", src);
          if (child && child !== "." && !child.includes("\0"))
            compositions.set(child, true);
        }
      yield { path, canonical, content, mounted };
    }
  }
}

/** The files each composition's clips play, once per file per composition. */
export async function listMedia(
  project: Project,
  composition?: string,
): Promise<MediaClip[]> {
  const sources = await compositionFiles(project);
  const media: MediaClip[] = [];
  for (const sourceFile of sources) {
    if (composition !== undefined && sourceFile !== composition) continue;
    const { content } = await readSource(project, sourceFile);
    const { all } = compositionMarkup(content, compositionScope(sourceFile));
    const files = new Map<string, MediaClip>();
    for (const element of all) {
      const kind = element.tag;
      if (kind !== "video" && kind !== "audio") continue;
      const src = sourceOf(element);
      const mediaPath = src && localMediaPath(sourceFile, src);
      if (!mediaPath) continue;
      const file = files.get(mediaPath);
      if (file) {
        file.uses++;
        // Linked picture and sound play one file; it lists as footage.
        if (kind === "video") file.kind = kind;
        continue;
      }
      files.set(mediaPath, {
        mediaPath,
        sourceFile,
        label: basename(mediaPath),
        kind,
        uses: 1,
      });
    }
    // Two files of one name in different folders read by their paths.
    const named = new Map<string, number>();
    for (const { label } of files.values())
      named.set(label, (named.get(label) ?? 0) + 1);
    for (const file of files.values())
      if (named.get(file.label)! > 1) file.label = file.mediaPath;
    for (const file of files.values())
      if (
        await projectPath(project, file.mediaPath).then(
          () => true,
          () => false,
        )
      )
        media.push(file);
  }
  return media;
}
