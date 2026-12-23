import { scanHtmlOpeningTags } from "@hyperframes/parsers";

/** Marks a clip whose shown version has no sound, so its linked audio plays nothing. */
export const VERSION_SILENT_ATTRIBUTE = "data-cutroom-version-silent";

/**
 * Take the file off linked audio whose version is silent. The renderer refuses an audio element
 * whose file has no sound, even a hidden one. The element stays, as others may start from it.
 */
export function dropSilentVersions(html: string) {
  if (!html.includes(VERSION_SILENT_ATTRIBUTE)) return html;
  const sources = scanHtmlOpeningTags(html).flatMap(({ name, attributes }) =>
    name === "audio" &&
    attributes.some(({ name }) => name === VERSION_SILENT_ATTRIBUTE)
      ? attributes.filter(({ name }) => name === "src")
      : [],
  );
  return sources
    .toSorted((a, b) => b.start - a.start)
    .reduce(
      (html, { start, end }) =>
        `${html.slice(0, start)}data-hidden${html.slice(end)}`,
      html,
    );
}
