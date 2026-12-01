import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { VariableIdSchema } from "../../shared/variables";
import {
  compositionScope,
  parseComposition,
  scriptWritesText,
  setElementAttributes,
  sourceVariables,
} from "../timeline/composition";

type Element = ReturnType<typeof parseComposition>["root"];

/** `lt-name` reads as Name: a short prefix like `lt-` names the item, not the field. */
const label = (id: string) => {
  const words = id.split(/[-_]+/).filter(Boolean);
  const named =
    words.length > 1 && words[0]!.length <= 3 ? words.slice(1) : words;
  const text = named.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * Most registry lower thirds and titles write their words straight into the scene and declare no
 * variables, so a placed one had nothing to type a name into, and editing the shared scene would
 * rename every use. Each plain run of words with its own id becomes a string variable bound with
 * HyperFrames' `data-var-text`, defaulting to the words it shows, so every placement keeps its own
 * values and the picture is unchanged until one is set. Scenes that declare string variables
 * already set their words themselves and are left as they are, as are words a script writes.
 */
export function bindSceneWords(html: string, path: string) {
  const scope = compositionScope(path);
  const parsed = parseComposition(html, emptyTimelineSettings(), { scope });
  if (
    sourceVariables(html, scope).declarations.some(
      ({ type }) => type === "string",
    )
  )
    return html;
  const seen = new Map<string, number>();
  const words: { id: string; text: string }[] = [];
  const visit = (element: Element) => {
    const id = element.attrs.id;
    if (id) seen.set(id, (seen.get(id) ?? 0) + 1);
    const text = element.text.trim();
    if (
      id &&
      text &&
      !element.children.length &&
      !["script", "style", "title", "template"].includes(element.tag) &&
      element.attrs["data-var-text"] === undefined
    )
      words.push({ id, text });
    for (const child of element.children) visit(child);
  };
  visit(parsed.root);
  let bound = html;
  for (const { id, text } of words) {
    if (
      seen.get(id) !== 1 ||
      !VariableIdSchema.safeParse(id).success ||
      // HyperFrames sets every variable as `--id` on the root, which must not shadow the scene's own.
      html.includes(`--${id}`) ||
      scriptWritesText(parsed.scripts, id)
    )
      continue;
    const attributed = setElementAttributes(bound, id, [["data-var-text", id]]);
    if (!attributed) continue;
    bound = sourceVariables(attributed, scope).add({
      id,
      type: "string",
      label: label(id),
      default: text,
    });
  }
  return bound;
}
