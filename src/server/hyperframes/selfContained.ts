import { parseGsapScriptAcornForWrite } from "@hyperframes/parsers/gsap-parser-acorn";
import type { AnyNode, CallExpression, Program } from "acorn";
import { full } from "acorn-walk";
import { memberName } from "../projects/motionScript.ts";

const GLOBALS = new Set([
  "Array",
  "Boolean",
  "Infinity",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "Set",
  "String",
  "isNaN",
  "parseFloat",
  "parseInt",
  "undefined",
]);
/** What a script may use of these globals. They stand for nothing else, so none is ever passed on. */
const MEMBERS: Record<string, ReadonlySet<string>> = {
  window: new Set(["__timelines", "gsap"]),
  gsap: new Set(["parseEase", "set", "timeline", "utils"]),
  document: new Set([
    "createElement",
    "createElementNS",
    "createTextNode",
    "getElementById",
    "querySelector",
    "querySelectorAll",
  ]),
};
const SVG = "http://www.w3.org/2000/svg";
/** Elements that never load a file. */
const DRAWN = new Set([
  ...["b", "br", "circle", "defs", "div", "ellipse", "em", "g", "i", "li"],
  ...["line", "p", "path", "polygon", "polyline", "rect", "span", "strong"],
  ...["svg", "text", "tspan", "ul"],
]);
/** Members that lead out of the scene, to the page's clock, or to code this check cannot read. */
const REFUSED = new Set([
  ...["addEventListener", "constructor", "defaultView", "getRootNode"],
  ...["endTime", "globalTime", "globalTimeline", "ownerDocument", "parent"],
  ...["parentElement", "parentNode", "random", "rawTime", "startTime"],
  ...["ticker", "__proto__"],
]);
/**
 * Text that can name a file, read an element's timing, or ask for a random value, wherever it is
 * written: `element.src`, `setAttribute("href", ...)`, `"url(...)"`, `"random(0, 5)"`.
 */
const REFUSED_TEXT =
  /\b(?:src|srcset|href|dataset|attributes|closest)\b|(?:url|image-set|random)\(|@import|data-(?:start|duration|composition)|\bgetAttribute/i;

const isTrue = (node: AnyNode | undefined) =>
  node?.type === "Literal" && node.value === true;
const text = (node: AnyNode | undefined) =>
  node?.type === "Literal" ? node.value : undefined;

function pausedTimeline({ arguments: [options] }: CallExpression) {
  return (
    options?.type === "ObjectExpression" &&
    options.properties.some(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        property.key.type === "Identifier" &&
        property.key.name === "paused" &&
        isTrue(property.value),
    )
  );
}

function drawnElement(name: string, args: CallExpression["arguments"]) {
  const tag = name === "createElement" ? args[0] : args[1];
  return (
    DRAWN.has(String(text(tag))) &&
    (name === "createElement" || text(args[0]) === SVG)
  );
}

/**
 * Whether a scene's script draws the same pictures wherever the scene sits on the timeline and
 * whatever else is in the project: it only builds paused GSAP timelines from its own page. It says
 * no to anything it does not recognise.
 */
export function selfContained(code: string) {
  if (REFUSED_TEXT.test(code)) return false;
  const parsed = parseGsapScriptAcornForWrite(code);
  if (!parsed) return false;
  const ast: Program = parsed.ast;
  const declared = new Set<string>();
  full(ast, (node, _, type) => {
    if (type === "VariablePattern" && node.type === "Identifier")
      declared.add(node.name);
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression") &&
      node.id
    )
      declared.add(node.id.name);
  });
  const reserved = [...GLOBALS, ...Object.keys(MEMBERS)];
  if (reserved.some((name) => declared.has(name))) return false;

  let contained = true;
  /** The `window`, `gsap` and `document` names read as the object of a member they may use. */
  const used = new Set<AnyNode>();
  /** The global a node stands for: `gsap`, or `window.gsap`. */
  const globalOf = (node: AnyNode): string | undefined =>
    node.type === "Identifier" && Object.hasOwn(MEMBERS, node.name)
      ? node.name
      : node.type === "MemberExpression" &&
          node.object.type === "Identifier" &&
          node.object.name === "window" &&
          memberName(node) === "gsap"
        ? "gsap"
        : undefined;
  const calls = new Map<AnyNode, CallExpression>();
  full(ast, (node) => {
    if (node.type === "CallExpression") calls.set(node.callee, node);
  });
  full(ast, (node, _, type) => {
    if (node.type === "MemberExpression") {
      const name = memberName(node);
      // `items[index]` reads a list; a name put together from text could be any member.
      if (
        name === null
          ? /^(?:TemplateLiteral|CallExpression)$/.test(node.property.type) ||
            (node.property.type === "BinaryExpression" &&
              /["'`]/.test(code.slice(node.property.start, node.property.end)))
          : REFUSED.has(name)
      )
        contained = false;
      const owner = globalOf(node.object);
      if (!owner) return;
      const call = calls.get(node);
      if (
        name === null ||
        !MEMBERS[owner]!.has(name) ||
        (owner === "gsap" && name === "timeline"
          ? !call || !pausedTimeline(call)
          : name.startsWith("createElement") &&
            (!call || !drawnElement(name, call.arguments)))
      )
        contained = false;
      used.add(node.object);
      return;
    }
    if (
      /^(?:Await|Import|Meta|This|Yield)/.test(node.type) ||
      (type !== "VariablePattern" &&
        node.type === "Identifier" &&
        !declared.has(node.name) &&
        !GLOBALS.has(node.name) &&
        !Object.hasOwn(MEMBERS, node.name))
    )
      contained = false;
  });
  // A bare `window`, `document` or `gsap` handed on could be used for anything.
  full(ast, (node, _, type) => {
    if (type !== "VariablePattern" && globalOf(node) && !used.has(node))
      contained = false;
  });
  return contained;
}
