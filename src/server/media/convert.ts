import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { filenameStem, MAX_FILENAME_BYTES } from "../../shared/filename";
import { importedName, mediaKind } from "../../shared/media";
import { heicToJpeg } from "./heic";
import { localMediaInputOptions } from "./input";

// HyperFrames adds a copy number up to (9999) and stages the upload beside it as .hfXXXXXX.tmp.
const uploadRoom = " (9999).hf000000.tmp".length;

/** Leave room for the converted extension and any copy number without splitting a character. */
export function mediaDestination(name: string, copy: number | "upload") {
  const original = importedName(name);
  if (copy === "upload" && !mediaKind(original)) return original;
  const extension = extname(original);
  if (!extension) return original;
  const suffix =
    typeof copy === "number" && copy > 1 ? ` ${copy}${extension}` : extension;
  const room =
    MAX_FILENAME_BYTES -
    Buffer.byteLength(suffix) -
    (copy === "upload" ? uploadRoom : 0);
  const stem = filenameStem(original.slice(0, -extension.length), room);
  return (stem || "media") + suffix;
}

/** What a file needs before it is imported, by the name it gets, or undefined when nothing. */
export const conversion = (name: string) =>
  extname(importedName(name)) === extname(name)
    ? undefined
    : ({ ".jpg": "photo", ".flac": "sound" } as const)[
        extname(importedName(name))
      ];

/** Writes a sound file's first track to `to` as FLAC, or says why it cannot be read. */
export async function soundToFlac(
  from: string,
  to: string,
  signal?: AbortSignal,
) {
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg)
    return "this sound needs FFmpeg. Install it, then import the file again";
  const child = Bun.spawn(
    [
      ...[ffmpeg, "-v", "error", "-y", ...localMediaInputOptions, "-i", from],
      ...["-map", "0:a:0", "-c:a", "flac", "-f", "flac", to],
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore", signal },
  );
  const code = await child.exited;
  signal?.throwIfAborted();
  return code === 0
    ? undefined
    : "Cutroom cannot read this sound. Convert it to WAV, then import that";
}

/** Converts the files in an upload that need it, leaving out those it cannot read. */
export async function convertUploads(form: FormData) {
  const refused: { name: string; reason: string }[] = [];
  const convert = async (file: File, kind: "photo" | "sound") => {
    if (kind === "photo") {
      const photo = await heicToJpeg(Buffer.from(await file.arrayBuffer()));
      return "reason" in photo ? photo.reason : photo.jpeg;
    }
    const directory = await mkdtemp(join(tmpdir(), "cutroom-sound-"));
    try {
      const from = join(directory, "from");
      const to = join(directory, "to");
      await Bun.write(from, file);
      return (await soundToFlac(from, to)) ?? (await readFile(to));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  for (const field of new Set(form.keys())) {
    const values = form.getAll(field);
    if (
      !values.some(
        (value) =>
          value instanceof File &&
          mediaDestination(value.name, "upload") !== value.name,
      )
    )
      continue;
    form.delete(field);
    for (const value of values) {
      if (!(value instanceof File)) {
        form.append(field, value);
        continue;
      }
      const kind = conversion(value.name);
      const content = kind ? await convert(value, kind) : value;
      if (typeof content === "string")
        refused.push({ name: value.name, reason: content });
      else
        form.append(
          field,
          new File([content], mediaDestination(value.name, "upload")),
        );
    }
  }
  return refused;
}
