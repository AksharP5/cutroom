import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, normalize, relative } from "node:path";
import { collectSubCompositionSrcs } from "@hyperframes/parsers/asset-resolution";
import { parseSourceDocument } from "@hyperframes/studio-server";
import { inMediaTrash, localMediaPath } from "../../shared/media";
import type { MediaClip, Project } from "../../shared/project";
import { ProjectDocumentSchema } from "../../shared/project";
import { projectPath, readSource } from "./store";
import { resolveProjectPath, unavailableProjectFile } from "./path";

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

export async function listMedia(project: Project): Promise<MediaClip[]> {
  const sources = await compositionFiles(project);
  const media: MediaClip[] = [];
  let metadata: ReturnType<typeof ProjectDocumentSchema.parse> | undefined;
  for (const sourceFile of sources) {
    const source = await readSource(project, sourceFile);
    const { document } = parseSourceDocument(source.content);
    const elements = [...document.querySelectorAll("video, audio")];
    const groups = new Map<string, Element[]>();
    for (const element of elements) {
      const id = element.getAttribute("data-cutroom-transcript");
      if (!id) continue;
      const group = groups.get(id) ?? [];
      group.push(element);
      groups.set(id, group);
    }
    const displayedTranscripts = new Set(
      elements
        .filter((element) => !element.id.includes("-cut-"))
        .map((element) => element.getAttribute("data-cutroom-transcript")),
    );
    const missing = [
      ...document.querySelectorAll("template[data-cutroom-anchor]"),
    ].filter(
      (anchor) =>
        !displayedTranscripts.has(anchor.getAttribute("data-cutroom-anchor")),
    );
    if (missing.length) {
      metadata ??= ProjectDocumentSchema.parse(
        JSON.parse(
          await readFile(await projectPath(project, "cutroom.json"), "utf8"),
        ),
      );
      for (const anchor of missing) {
        const transcript = metadata.transcripts.find(
          (item) =>
            item.id === anchor.getAttribute("data-cutroom-anchor") &&
            normalize(item.sourceFile) === normalize(sourceFile),
        );
        if (!transcript) continue;
        const original = parseSourceDocument(
          transcript.original.html,
        ).document.querySelector("video, audio");
        if (!original) continue;
        const pieces = groups.get(transcript.id) ?? [];
        const start = pieces.length
          ? Math.min(
              ...pieces.map((element) =>
                Number(element.getAttribute("data-start") ?? 0),
              ),
            )
          : Number(
              anchor.getAttribute("data-cutroom-start") ??
                transcript.original.start,
            );
        const duration = pieces.reduce(
          (sum, element) =>
            sum + Number(element.getAttribute("data-duration") ?? 0),
          0,
        );
        original.setAttribute("id", transcript.elementId);
        original.setAttribute("data-start", String(start));
        original.setAttribute("data-duration", String(duration));
        original.removeAttribute("data-cutroom-transcript");
        elements.push(original);
      }
    }
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index]!;
      // A clip linked to a transcript's clip is cut with it and shows through it.
      if (element.hasAttribute("data-cutroom-partner")) continue;
      if (
        element.hasAttribute("data-cutroom-transcript") &&
        element.id.includes("-cut-")
      )
        continue;
      const src =
        element.getAttribute("src") ??
        element.querySelector("source")?.getAttribute("src");
      const mediaPath = src && localMediaPath(sourceFile, src);
      if (!mediaPath) continue;
      const exists = await projectPath(project, mediaPath).then(
        () => true,
        () => false,
      );
      if (!exists) continue;
      const group = groups.get(
        element.getAttribute("data-cutroom-transcript") ?? "",
      );
      const start = group
        ? Math.min(
            ...group.map((piece) =>
              Number(piece.getAttribute("data-start") ?? 0),
            ),
          )
        : Number(element.getAttribute("data-start") ?? "0");
      const duration = group
        ? group.reduce(
            (sum, piece) =>
              sum + Number(piece.getAttribute("data-duration") ?? 0),
            0,
          )
        : Number(element.getAttribute("data-duration") ?? "0");
      media.push({
        elementId: element.id || `media:${index}`,
        mediaPath,
        sourceFile,
        label: element.getAttribute("aria-label") ?? basename(mediaPath),
        kind: element.tagName.toUpperCase() === "VIDEO" ? "video" : "audio",
        start: Number.isFinite(start) ? start : 0,
        duration: Number.isFinite(duration) ? duration : 0,
      });
    }
  }
  return media;
}
