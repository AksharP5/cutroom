import { hdrToSdrToneMapFilter } from "@hyperframes/core";
import { extractMediaMetadata, isHdrColorSpace } from "@hyperframes/engine";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import type { Project } from "../../shared/project";
import { sourcePictures } from "../media/pictureIndex";
import type { SourcePictures } from "../media/pictureIndex";
import { clipMatte } from "../../shared/matte";
import { readBackground } from "../../shared/timeline/background";
import { cutOutPicture } from "../matte/export";
import type { MatteService } from "../matte/service";
import { projectPath } from "../projects/path";
import { parseInput } from "../projects/routes";
import { extractSourcePicture } from "../timeline/freeze";
import { chromeSdrColourFilters, previewSdrColourFilters } from "./videoColour";

const CapturePictureSchema = z.object({
  path: z.string().min(1).max(4096),
  ordinal: z.coerce.number().int().nonnegative(),
  /** A removed background's edge refine, with the picture's media time and the times the clip plays. */
  background: z.string().max(100).optional(),
  at: z.coerce.number().default(0),
  from: z.coerce.number().default(0),
  to: z.coerce.number().default(0),
});

/** A capture page can read one indexed source picture without waiting for an editing proxy. */
export async function captureStill(
  project: Project,
  query: Record<string, string>,
  signal: AbortSignal,
  mattes?: MatteService,
) {
  const { path, ordinal, ...clip } = parseInput(CapturePictureSchema, query);
  const background = readBackground(clip.background);
  const status = background && (await mattes?.status(project));
  // An export shows a clip with no subject, or whose removal failed, as shot.
  const cutout =
    status && clipMatte(status, path, clip.from, clip.to).state === "ready";
  const picture = await readSourceStill(
    project,
    path,
    () => ordinal,
    signal,
    // An export keeps a cutout in the colours the viewer's compositor draws.
    cutout ? previewSdrColourFilters : chromeSdrColourFilters,
  );
  const bytes = cutout
    ? await cutOutPicture(picture, {
        project,
        src: path,
        at: clip.at,
        status,
        background,
        signal,
      })
    : picture;
  return new Response(new Uint8Array(bytes), {
    headers: { "content-type": "image/png", "cache-control": "no-store" },
  });
}

export async function readSourceStill(
  project: Pick<Project, "path">,
  path: string,
  select: (source: SourcePictures) => number | null,
  signal: AbortSignal,
  sdrColour = chromeSdrColourFilters,
) {
  const file = await projectPath(project, path);
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg)
    throw new HttpError(503, "FFmpeg is required to capture this picture.");
  const [source, metadata] = await Promise.all([
    sourcePictures(file, { projectDir: project.path, signal }),
    extractMediaMetadata(file),
  ]);
  const ordinal = source && select(source);
  if (!source || ordinal === null || ordinal >= source.packets.length)
    throw new HttpError(422, "The source has no picture at that frame.");
  const hdr = metadata.colorSpace;
  const colour =
    hdr && isHdrColorSpace(hdr)
      ? [
          hdrToSdrToneMapFilter(hdr, {
            keyframeTransfers: hdr.colorTransfer
              ? [hdr.colorTransfer]
              : undefined,
          }),
        ]
      : sdrColour(metadata);
  return extractSourcePicture(
    ffmpeg,
    source,
    ordinal,
    metadata,
    colour,
    signal,
  );
}
