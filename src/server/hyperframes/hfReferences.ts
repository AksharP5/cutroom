/** Generated element ids: "hf-" and four base-36 characters. */
export const isGeneratedHfId = (id: string) => /^hf-[0-9a-z]{4}$/.test(id);

/**
 * The ids a page mentions anywhere other than its own data-hf-id attributes, such as in CSS,
 * scripts or another attribute. A mention can make an id select whichever element carries it.
 */
export function hfReferences(html: string) {
  const text = html.replace(/\sdata-hf-id="[^"]*"/g, "");
  let generated: Set<string> | undefined;
  /** Every generated id the page mentions, found in one pass, including inside longer names. */
  const mentioned = () =>
    (generated ??= new Set(
      Array.from(
        text.matchAll(/hf-(?=([0-9a-z]{4}))/g),
        ([, suffix]) => `hf-${suffix}`,
      ),
    ));
  return {
    mentioned,
    // Authored ids can be arbitrary strings, so they keep an exact substring check.
    has: (id: string) =>
      isGeneratedHfId(id) ? mentioned().has(id) : text.includes(id),
  };
}
