/**
 * The live document as the preview compares it between edits: `documentElement.outerHTML` of a
 * copy whose attributes are in name order, without Cutroom's own marks or the grading canvases
 * and rules the runtime adds, and with saved values in place of the runtime's seek writes and of
 * grade drafts. It walks the page rather than copying it, which took most of the comparison's
 * time on a large timeline. Template contents are written as they are, as the copy left them.
 * Processing instructions and prefixed elements throw, so the update reloads. Runs inside the
 * preview too, so it uses nothing outside itself.
 */
export function structureMarkup(
  root: Element,
  {
    omit,
    grades,
    seeks,
    gradeAttribute,
    maxGain,
  }: {
    /** An element left out with its subtree, such as the first look's stand-in. */
    omit: Element | null;
    /** The saved grade of each clip showing a draft; null when none is saved. */
    grades: ReadonlyMap<Element, string | null>;
    /** Attribute values from before the runtime's writes; null when it added the attribute. */
    seeks: ReadonlyMap<Element, ReadonlyMap<string, { before: string | null }>>;
    gradeAttribute: string;
    /** One gain stage's ceiling: a bus above it is not a fader set in place. */
    maxGain: number;
  },
) {
  const HTML = "http://www.w3.org/1999/xhtml";
  const local = new Set([
    HTML,
    "http://www.w3.org/2000/svg",
    "http://www.w3.org/1998/Math/MathML",
  ]);
  const empty = new Set([
    "area",
    "base",
    "basefont",
    "bgsound",
    "br",
    "col",
    "embed",
    "frame",
    "hr",
    "img",
    "input",
    "keygen",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]);
  const raw = new Set([
    "style",
    "script",
    "xmp",
    "iframe",
    "noembed",
    "noframes",
    "plaintext",
  ]);
  const entities: Record<string, string> = {
    "&": "&amp;",
    '"': "&quot;",
    "<": "&lt;",
    ">": "&gt;",
    "\u00a0": "&nbsp;",
  };
  const escape = (value: string, pattern: RegExp) =>
    pattern.test(value)
      ? value.replace(pattern, (character) => entities[character]!)
      : value;
  const out: string[] = [];
  /** The file a media address names, whether or not it asks for the preview copy of it. */
  const withoutCopy = (src: string) => {
    if (!URL.canParse(src, root.baseURI)) return src;
    const url = new URL(src, root.baseURI);
    for (const name of [...url.searchParams.keys()])
      if (name.startsWith("hf-proxy")) url.searchParams.delete(name);
    return url.href;
  };
  // Linked clips repeat the same names. Reuse their order for this walk only.
  const orders = new Map<string, string[]>();
  // The copy's attribute changes, in the order it made them, then its sort.
  const attributesOf = (element: Element): [string, string][] | null => {
    if (element === omit) return null;
    const attributes = new Map<string, string>();
    // Names then values: iterating `attributes` makes an Attr object for each one, which was
    // most of a walk on a large timeline.
    for (const name of element.getAttributeNames())
      attributes.set(name, element.getAttribute(name)!);
    const set = (name: string, value: string | null) =>
      value === null ? attributes.delete(name) : attributes.set(name, value);
    const saved = grades.get(element);
    if (saved !== undefined) set(gradeAttribute, saved);
    for (const [name, { before }] of seeks.get(element) ?? [])
      set(name, before);
    if (element === root) {
      attributes.delete("data-hf-preview-seek-hold");
      attributes.delete("data-cutroom-media-corrections");
    } else if (
      // During native seeks the runtime puts its still immediately before the held video.
      // Authored canvases can also opt out of layout, so keep them in the comparison.
      (element.localName === "canvas" &&
        attributes.has("data-layout-ignore") &&
        attributes.get("aria-hidden") === "true" &&
        element.nextElementSibling?.matches("video[data-hf-seek-video]")) ||
      attributes.has("data-cutroom-video-hold") ||
      attributes.has("data-cutroom-edit-frame") ||
      attributes.has("data-cutroom-caption-line") ||
      // The runtime draws a graded video on its own canvas and moves it beside whichever
      // element it draws above; a fresh document makes its own.
      attributes.has("data-hf-color-grading-canvas")
    )
      return null;
    const name = element.namespaceURI === HTML ? element.localName : null;
    // The runtime adds these rules when a seek first holds the old picture and when it first draws
    // a graded clip, and keeps them.
    if (
      name === "style" &&
      element.parentElement === element.ownerDocument.head &&
      (attributes.has("data-hf-color-grading-hide") ||
        element.textContent.startsWith("@layer hf-seek-hold {"))
    )
      return null;
    if (name === "video") {
      attributes.delete("data-cutroom-held");
      attributes.delete("data-cutroom-flow");
      attributes.delete("data-cutroom-sd");
    }
    if (name === "video" || name === "audio") {
      attributes.set("preload", "none");
      // The runtime changes a clip to its preview copy, under a still while that loads, whenever
      // it finds the browser cannot play the file.
      const src = attributes.get("src");
      if (src) attributes.set("src", withoutCopy(src));
      if (attributes.delete("data-hf-preview-still"))
        attributes.delete("poster");
    }
    // Gain checks and timing updates both set these faders in place.
    if (
      name === "hf-audio-group" &&
      attributes.has("id") &&
      (attributes.has("data-cutroom-track") ||
        (!attributes.has("data-automation") &&
          ((level) => level >= 0 && level <= maxGain)(
            Number(attributes.get("data-volume") ?? 1),
          )))
    )
      attributes.delete("data-volume");
    const names = [...attributes.keys()];
    const key = names.join("\0");
    let sorted = orders.get(key);
    if (!sorted) {
      sorted = names.sort((a, b) => a.localeCompare(b));
      orders.set(key, sorted);
    }
    return sorted.map((name) => [name, attributes.get(name)!]);
  };
  const write = (node: Node, live: boolean) => {
    if (
      node.nodeType === Node.TEXT_NODE ||
      node.nodeType === Node.CDATA_SECTION_NODE
    ) {
      const parent = node.parentNode;
      out.push(
        parent instanceof Element &&
          parent.namespaceURI === HTML &&
          raw.has(parent.localName)
          ? node.nodeValue!
          : escape(node.nodeValue!, /[&<>\u00a0]/g),
      );
      return;
    }
    if (node.nodeType === Node.COMMENT_NODE) {
      out.push(`<!--${node.nodeValue}-->`);
      return;
    }
    // The parser makes neither; only a script could, so the check fails closed rather than
    // write them differently from the copy.
    if (!(node instanceof Element) || node.prefix !== null)
      throw new Error("The live preview holds markup its check cannot read.");
    // The runtime takes a scene and its scripts out of the page and puts them back as the playhead
    // moves, so only the scene's place counts. Its styles stay.
    const scene = node.getAttribute("data-hf-scene");
    if (scene !== null && node.localName !== "style") {
      if (node.localName !== "script") out.push(`<!--hf-scene:${scene}-->`);
      return;
    }
    const attributes = live
      ? attributesOf(node)
      : [...node.attributes].map(({ name, value }): [string, string] => [
          name,
          value,
        ]);
    if (!attributes) return;
    const tag = local.has(node.namespaceURI ?? "")
      ? node.localName
      : node.tagName;
    out.push("<", tag);
    for (const [name, value] of attributes)
      out.push(" ", name, '="', escape(value, /[&"<>\u00a0]/g), '"');
    out.push(">");
    if (node.namespaceURI === HTML && empty.has(node.localName)) return;
    const template = node instanceof HTMLTemplateElement;
    const parent = template ? node.content : node;
    for (let child = parent.firstChild; child; child = child.nextSibling)
      write(child, live && !template);
    out.push("</", tag, ">");
  };
  write(root, true);
  return out.join("");
}
