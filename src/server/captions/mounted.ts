const LINE =
  /<div [^>]*class="caption-group clip" data-start="([\d.]+)" data-duration="([\d.]+)"[^>]*>.*?<\/div>\n?/gs;
/** A script, or a selector that reads an element's place among the others. */
const COUNTS_LINES =
  /<script|(?:[+~]|:(?:nth|first|last|only|has|empty)\b)[^{}]*\{/i;
/** Seconds kept past each edge, more than timing is ever rounded by. */
const EDGE = 0.1;

/**
 * A captions file for one of the several clips a razor left it in, with only the lines that clip
 * can show. Whole, every clip would add every caption of the take to the page.
 */
export function mountedCaptions(html: string, host: Element) {
  if (
    !host.hasAttribute("data-hf-original-composition-id") ||
    host.hasAttribute("data-playback-rate") ||
    !html.includes(" data-cutroom-captions=") ||
    COUNTS_LINES.test(html.replace(LINE, ""))
  )
    return html;
  const from = Number(
    host.getAttribute("data-playback-start") ??
      host.getAttribute("data-media-start") ??
      0,
  );
  const duration = Number(host.getAttribute("data-duration") || Number.NaN);
  if (!Number.isFinite(from + duration)) return html;
  return html.replace(LINE, (line, start: string, length: string) =>
    Number(start) < from + duration + EDGE &&
    Number(start) + Number(length) > from - EDGE
      ? line
      : "",
  );
}
