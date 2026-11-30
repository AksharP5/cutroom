// Added by Cutroom for audio embedded in saved compositions.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const INLINE_AUDIO_SUFFIX = ".hf-inline-audio";

// A saved Cutroom HTML file is limited to 10 MiB. Mounted scenes can bring many files into a mix.
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

function decodeAudio(src: string): Buffer {
  if (Buffer.byteLength(src) > MAX_SOURCE_BYTES)
    throw new Error("Embedded audio exceeds the 10 MiB source limit");
  const url = new URL(src);
  url.hash = "";
  const comma = url.href.indexOf(",");
  if (url.protocol !== "data:" || comma < 0) throw new Error("Invalid audio data URL");
  const payload = url.href
    .slice(comma + 1)
    .replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const base64 = /; *base64$/i.test(url.href.slice(5, comma).trim());
  return Buffer.from(base64 ? atob(payload) : payload, "latin1");
}

/** Give the mixer one private file per data URL, under the work directory it already cleans up. */
export function inlineAudioStager(workDir: string) {
  const files = new Map<string, string>();
  let directory: string | undefined;
  let written = 0;
  return (src: string) => {
    const cached = files.get(src);
    if (cached) return cached;
    const bytes = decodeAudio(src);
    if (!bytes.length) throw new Error("Embedded audio is empty");
    if (bytes.length > MAX_TOTAL_BYTES - written)
      throw new Error("Embedded audio exceeds 128 MiB per mix");
    directory ??= mkdtempSync(resolve(workDir, "inline-"));
    const file = join(directory, files.size + INLINE_AUDIO_SUFFIX);
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    written += bytes.length;
    files.set(src, file);
    return file;
  };
}
