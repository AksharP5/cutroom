import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  unlink,
} from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { runFfprobe } from "@hyperframes/engine";
import {
  collectSubCompositionSrcs,
  isRemoteOrInlineUrl,
  resolveAuthoredAssetFile,
} from "@hyperframes/parsers/asset-resolution";
import hyperframes from "hyperframes/package.json" with { type: "json" };
import { defaultTreeAdapter, parse, serialize } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ExportQuality } from "../../shared/export.ts";
import { MEDIA_TRASH } from "../../shared/media.ts";
import { projectSourceTypes } from "../../shared/sourcePaths.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { sourceReferences } from "../projects/edited.ts";
import { projectPath, projectStatePath } from "../projects/path.ts";
import { APP_STATE_DIR, previewTimingPolicy } from "./previewTimingPolicy.ts";
import { restoreSourcePart, saveSourcePart } from "./sourcePartCache.ts";

const maxBytes = 10_000_000_000;

export type Overlay = {
  html: string;
  sources: Record<string, string>;
  holds?: number[];
  start: number;
  end: number;
  projectDir: string;
  entryFile: string;
  fps: Fps;
  quality: ExportQuality;
};

/** A declarative layer depends on the frames within its host, not the host's placement. */
function localOverlay(input: Overlay) {
  const document = parse(input.html);
  const children = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.filter(defaultTreeAdapter.isElementNode);
  const body = children(children(document)[0]!).find(
    (node) => node.tagName === "body",
  )!;
  const root = children(body)[0]!;
  const host = children(root)[0]!;
  const start = host.attrs.find(({ name }) => name === "data-start")!;
  const origin = Math.round(
    (Number(start.value) * input.fps.num) / input.fps.den,
  );
  start.value = "0";
  root.attrs.find(({ name }) => name === "data-duration")!.value =
    host.attrs.find(({ name }) => name === "data-duration")!.value;
  return {
    ...input,
    html: serialize(document),
    start: input.start - origin,
    end: input.end - origin,
    holds: input.holds?.map((frame) => frame - origin),
  };
}

async function overlayKey(input: Overlay) {
  const { projectDir, entryFile, html, sources } = input;
  const hash = createHash("sha256");
  const fingerprint = async (path: string, absolute: string) => {
    const info = await stat(absolute, { bigint: true });
    if (!info.isFile()) return;
    hash.update(
      JSON.stringify([
        path,
        String(info.size),
        String(info.mtimeNs),
        sources[absolute],
      ]),
    );
    return true;
  };
  const timing = previewTimingPolicy(projectDir);
  const pending = new Map([[entryFile, html]]);
  const seen = new Set([entryFile]);
  for (const [owner, source] of pending) {
    timing.read(join(projectDir, owner), source);
    if (!timing.contract()) break;
    const scenes = new Set(
      /\.html?$/i.test(owner) ? collectSubCompositionSrcs(source) : [],
    );
    for (const url of new Set(sourceReferences(source, owner))) {
      if (isRemoteOrInlineUrl(url)) continue;
      const file = resolveAuthoredAssetFile(
        projectDir,
        scenes.has(url) ? "index.html" : owner,
        url,
      );
      if (!file) continue;
      const path = relative(projectDir, file);
      if (seen.has(path)) continue;
      seen.add(path);
      const absolute = await projectPath({ path: projectDir }, path);
      if (!(await fingerprint(path, absolute))) continue;
      if (projectSourceTypes.has(extname(path).toLowerCase()))
        pending.set(
          path,
          sources[absolute] ?? (await readFile(absolute, "utf8")),
        );
    }
  }
  // Scripts can read the root clock and construct URLs that appear nowhere in the markup.
  if (!timing.contract()) {
    const visit = async (dir: string) => {
      const entries = await readdir(join(projectDir, dir), {
        withFileTypes: true,
      });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const path = join(dir, entry.name);
        if (
          [
            entryFile,
            APP_STATE_DIR,
            MEDIA_TRASH,
            ".git",
            "node_modules",
          ].includes(path)
        )
          continue;
        if (entry.isSymbolicLink())
          throw new Error("Cannot track linked scene assets.");
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && !seen.has(path))
          await fingerprint(path, join(projectDir, path));
      }
    };
    await visit("");
  }
  const layer = timing.contract() ? localOverlay(input) : input;
  hash.update(
    JSON.stringify([
      hyperframes.version,
      entryFile,
      layer.html,
      layer.start,
      layer.end,
      layer.holds,
      layer.fps,
      layer.quality,
    ]),
  );
  return hash.digest("hex");
}

async function prune(dir: string) {
  const entries = [];
  let bytes = 0;
  for (const name of await readdir(dir)) {
    if (!/^overlay-[a-f0-9]{64}\.mov$/.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    if (!info.isFile()) continue;
    bytes += info.size;
    entries.push({ path, size: info.size, used: info.mtimeMs });
  }
  for (const entry of entries.sort((a, b) => a.used - b.used)) {
    if (bytes <= maxBytes) break;
    await unlink(entry.path);
    bytes -= entry.size;
  }
}

export async function overlayCache(layer: Overlay, signal: AbortSignal) {
  const dir = await projectStatePath(
    { path: layer.projectDir },
    ".cutroom/cache/overlays",
    true,
  );
  const key = await overlayKey(layer);
  const cached = join(dir, `overlay-${key}.mov`);
  const fresh = async () =>
    !signal.aborted && key === (await overlayKey(layer));
  const valid = async (path: string) => {
    const data = await runFfprobe(
      path,
      [
        "-count_packets",
        "-show_entries",
        "stream=codec_name,nb_read_packets",
        "-of",
        "csv=p=0",
      ],
      signal,
    );
    return data.trim() === `prores,${layer.end - layer.start}`;
  };
  return {
    restore: (output: string) =>
      restoreSourcePart(cached, output, fresh, valid),
    async save(output: string) {
      if ((await stat(output)).size > maxBytes) return;
      await mkdir(dir, { recursive: true });
      await saveSourcePart(output, cached, fresh, valid);
      await prune(dir);
    },
  };
}
