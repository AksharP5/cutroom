import { parse } from "node:path";
import { unlink } from "node:fs/promises";
import { createFileAtomically } from "@hyperframes/core/atomic-file";
import type { CubeLut3D } from "@hyperframes/core/color-luts";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { HttpError } from "../../shared/errors";
import { localMediaPath, mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { frames, sourceAt, pictureAt } from "../../shared/timeline/piece";
import type { Clip, Fps, Timeline } from "../../shared/timeline/schema";
import { readSourceStill } from "../hyperframes/captureStill";
import { projectPath, projectWritePath } from "../projects/path";
import { chooseLutPath, writeCube } from "./luts";

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const linear = (v: number) =>
  v < 0.081 ? v / 4.5 : ((v + 0.099) / 1.099) ** (1 / 0.45);
const encoded = (v: number) =>
  clamp(v < 0.018 ? 4.5 * v : 1.099 * v ** 0.45 - 0.099);
const delta = 6 / 29;
const f = (t: number) =>
  t > delta ** 3 ? Math.cbrt(t) : t / (3 * delta ** 2) + 4 / 29;
const inverse = (t: number) =>
  t > delta ? t ** 3 : 3 * delta ** 2 * (t - 4 / 29);

function lab(red: number, green: number, blue: number) {
  const r = linear(red),
    g = linear(green),
    b = linear(blue);
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return { L: 116 * y - 16, a: 500 * (x - y), b: 200 * (y - z) };
}

type Lab = ReturnType<typeof lab>;
const inSkinRange = ({ L, b }: Lab) => L >= 15 && L <= 95 && b >= 0;

function parts(pixels: Uint8Array) {
  const skin: Lab[] = [],
    rest: Lab[] = [];
  for (let i = 0; i < pixels.length; i += 3) {
    const p = lab(pixels[i] / 255, pixels[i + 1] / 255, pixels[i + 2] / 255);
    (p.a >= 4 && inSkinRange(p) ? skin : rest).push(p);
  }
  return {
    skin,
    rest,
    split: Math.min(skin.length, rest.length) >= (pixels.length / 3) * 0.02,
  };
}

function anchors(pixels: Lab[]) {
  const lightness = new Float64Array(pixels.length);
  let a = 0,
    b = 0;
  for (const [i, p] of pixels.entries()) {
    lightness[i] = p.L;
    a += p.a;
    b += p.b;
  }
  lightness.sort();
  const L = [0.05, 0.5, 0.95].map(
    (q) => lightness[Math.round((pixels.length - 1) * q)],
  );
  return { L, a: a / pixels.length, b: b / pixels.length };
}

function fit(source: Lab[], target: Lab[]) {
  const before = anchors(source),
    after = anchors(target);
  const knots: { x: number; y: number }[] = [];
  for (let i = 0; i < before.L.length;) {
    const x = before.L[i];
    const start = i;
    let sum = 0;
    while (before.L[i] === x) sum += after.L[i++];
    knots.push({ x, y: sum / (i - start) });
  }
  const lightness = (L: number) => {
    let left = knots[0];
    for (const right of knots) {
      if (L <= right.x) {
        if (right === left) return Math.max(0, L + left.y - left.x);
        return (
          left.y + ((right.y - left.y) * (L - left.x)) / (right.x - left.x)
        );
      }
      left = right;
    }
    return Math.min(100, L + left.y - left.x);
  };
  return {
    anchors: { before, after },
    lightness,
    a: after.a - before.a,
    b: after.b - before.b,
  };
}

export function matchCube(source: Uint8Array, target: Uint8Array) {
  const from = parts(source),
    to = parts(target);
  const split = from.split && to.split;
  const rest = split
    ? fit(from.rest, to.rest)
    : fit(from.skin.concat(from.rest), to.skin.concat(to.rest));
  const skin = split ? fit(from.skin, to.skin) : rest;
  const size = 33;
  const data = new Float32Array(3 * size ** 3);
  let i = 0;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const p = lab(r / (size - 1), g / (size - 1), b / (size - 1));
        const t = inSkinRange(p) ? clamp((p.a - 2) / 4.5) : 0;
        const weight = t * t * (3 - 2 * t);
        const mix = (a: number, b: number) => a + weight * (b - a);
        const fy = (mix(rest.lightness(p.L), skin.lightness(p.L)) + 16) / 116;
        const x = 0.95047 * inverse(fy + (p.a + mix(rest.a, skin.a)) / 500);
        const y = inverse(fy);
        const z = 1.08883 * inverse(fy - (p.b + mix(rest.b, skin.b)) / 200);
        data[i++] = encoded(3.2404542 * x - 1.5371385 * y - 0.4985314 * z);
        data[i++] = encoded(-0.969266 * x + 1.8760108 * y + 0.041556 * z);
        data[i++] = encoded(0.0556434 * x - 0.2040259 * y + 1.0572252 * z);
      }
  const cube: CubeLut3D = {
    size,
    title: null,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    data,
  };
  return {
    cube,
    anchors: split
      ? { skin: skin.anchors, rest: rest.anchors }
      : { whole: rest.anchors },
  };
}

async function frame(
  project: Pick<Project, "path">,
  path: string,
  video?: { clip: Clip; fps: Fps },
) {
  const signal = AbortSignal.timeout(30000);
  const png = video
    ? await readSourceStill(
        project,
        path,
        (source) => {
          const { clip, fps } = video;
          const midpoint = frames(
            clip.start + Math.floor(clip.duration / 2),
            fps,
          );
          const time = sourceAt(
            resolveClip(clip, fps, false, source.end?.time),
            midpoint,
          );
          const ordinal = pictureAt(source.index, time);
          return ordinal === null ? null : Number(ordinal);
        },
        signal,
      )
    : undefined;
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new HttpError(503, "FFmpeg is required to match colours.");
  const child = Bun.spawn(
    [
      ffmpeg,
      "-v",
      "error",
      "-nostdin",
      "-protocol_whitelist",
      png ? "pipe" : "file",
      "-format_whitelist",
      "png_pipe,jpeg_pipe,webp_pipe,gif,mov,image2,svg_pipe",
      "-i",
      png ? "pipe:0" : await projectPath(project, path),
      "-frames:v",
      "1",
      "-vf",
      "scale=w='min(iw,640)':h='min(ih,640)':force_original_aspect_ratio=decrease:flags=area",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdin: png ?? "ignore", stdout: "pipe", stderr: "ignore", signal },
  );
  const [pixels, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    child.exited,
  ]);
  if (code !== 0 || !pixels.length)
    throw new HttpError(422, `Could not read a frame from ${path}.`);
  return pixels;
}

export async function matchGrade(
  project: Pick<Project, "path">,
  timeline: Timeline,
  composition: string,
  src: string,
  reference: string,
) {
  const path = localMediaPath(composition, src);
  const clip = timeline.clips
    .filter((c) => c.src === src && (c.kind === "video" || c.kind === "image"))
    .sort((a, b) => a.start - b.start)[0];
  if (!clip || !path)
    throw new HttpError(
      400,
      "Choose a video or image source in this timeline.",
    );
  if (mediaKind(reference)?.kind !== "image")
    throw new HttpError(400, "Choose a reference still in the project.");
  const [source, target] = await Promise.all([
    frame(
      project,
      path,
      clip.kind === "video" ? { clip, fps: timeline.fps } : undefined,
    ),
    frame(project, reference),
  ]);
  const { cube, anchors } = matchCube(source, target);
  const lutPath = await chooseLutPath(
    project,
    `match-${parse(path).name}`,
    async (absolute) => !(await Bun.file(absolute).exists()),
  );
  const content = writeCube(cube, parse(lutPath).name);
  return {
    path: lutPath,
    anchors,
    async save<T>(
      save: () => Promise<T>,
      capture: (absolute: string, content: string) => void,
    ) {
      const absolute = await projectWritePath(project, lutPath, {
        allowMissing: true,
        sourceOnly: false,
      });
      try {
        createFileAtomically(absolute, content);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        )
          throw new HttpError(409, "That LUT name was taken. Match again.");
        throw error;
      }
      capture(absolute, content);
      try {
        return await save();
      } catch (error) {
        await unlink(absolute);
        throw error;
      }
    },
  };
}
