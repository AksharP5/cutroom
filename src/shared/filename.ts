const nameBytes = new TextEncoder();
export const MAX_FILENAME_BYTES = 255;
export const fitsOnDisk = (name: string) =>
  nameBytes.encode(name).length <= MAX_FILENAME_BYTES;

/** Keep whole characters, including their combining marks. Leave room for extensions and suffixes. */
export function filenameStem(text: string, bytes: number, length = bytes) {
  if (text.length <= length && nameBytes.encode(text).length <= bytes)
    return text;
  let end = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    bytes -= nameBytes.encode(segment).length;
    if (bytes < 0 || end + segment.length > length) break;
    end += segment.length;
  }
  return text.slice(0, end).trimEnd();
}

/** A copy number belongs before the extension, even when the original name fills the disk limit. */
export function numberedFilename(
  stem: string,
  extension: string,
  copy: number,
  reserve = 0,
) {
  const suffix = copy > 1 ? ` ${copy}${extension}` : extension;
  const room = MAX_FILENAME_BYTES - nameBytes.encode(suffix).length - reserve;
  return (filenameStem(stem, room) || "media") + suffix;
}
