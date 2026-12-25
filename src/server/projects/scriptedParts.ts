import { randomUUID } from "node:crypto";
import { fullAncestor } from "acorn-walk";
import type { AnyNode } from "acorn";
import { parseHTML } from "linkedom";
import {
  ITERATORS,
  isFunction,
  memberName,
  readMotionScript,
  stringValue,
} from "./motionScript";
import type { MotionScript, MotionTween, Path } from "./motionScript";

/** What the page's scripts decide about one element, whatever its file says. */
export type Scripted = {
  words: boolean;
  /** Its words show at first, and the timeline puts others in their place later. */
  replaces: boolean;
  properties: Set<string>;
};

const WORDS = new Set([
  "textContent",
  "innerText",
  "innerHTML",
  "outerHTML",
  "nodeValue",
  "data",
]);
const WORD_CALLS = new Set([
  "insertAdjacentHTML",
  "insertAdjacentText",
  "replaceChildren",
  "replaceWith",
  "setHTMLUnsafe",
]);
const WORD_TWEENS = new Set([
  "innerHTML",
  "innerText",
  "scrambleText",
  "text",
  "textContent",
]);
/** Array methods that hand back some of the same elements. */
const SAME_ELEMENTS = new Set([
  "concat",
  "filter",
  "from",
  "reverse",
  "slice",
  "toArray",
]);
const CHILD_TEXT = new Set(["childNodes", "firstChild", "lastChild"]);

const camel = (property: string) =>
  property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

/**
 * What scripts decide about each part, by its address. The parts are marked by their place in the
 * source, so the copy the scripts' selectors are matched against names the same elements.
 */
export function scriptedParts(
  html: string,
  parts: ReadonlyMap<string, { openEnd: number }>,
  codes: readonly string[],
): Map<string, Scripted> {
  const scripted = new Map<string, Scripted>();
  if (!parts.size || !codes.some(Boolean)) return scripted;
  const mark = `data-cutroom-part-${randomUUID()}`;
  const ids = [...parts.keys()];
  let copy = "";
  let cursor = 0;
  for (const [index, { openEnd }] of [...parts.values()].entries()) {
    const at = openEnd - (html[openEnd - 2] === "/" ? 2 : 1);
    copy += `${html.slice(cursor, at)} ${mark}="${index}"`;
    cursor = at;
  }
  const { document } = parseHTML(copy + html.slice(cursor));
  const root =
    [...document.querySelectorAll("template")]
      .map(({ content }) => content)
      .find((content) => content.querySelector(`[${mark}]`)) ?? document;
  for (const [element, found] of scriptedElements(codes, root)) {
    const at = element.getAttribute(mark);
    if (at !== null) scripted.set(ids[Number(at)]!, found);
  }
  return scripted;
}

/**
 * Finds the elements whose words or look the scripts set themselves. Targets are followed through
 * names, loops and helper calls. A target only known while the page runs is left out.
 */
function scriptedElements(
  codes: readonly string[],
  root: ParentNode,
): Map<Element, Scripted> {
  const count = (selector: string) => query(selector).length;
  const scripts = codes.flatMap(
    (code) => readMotionScript(code, 0, count) ?? [],
  );
  const found = new Map<Element, Scripted>();
  /** Elements whose own words a script reads, so what it writes back comes from the file. */
  const reads = new Set<Element>();

  function query(selector: string, from: ParentNode = root): Element[] {
    try {
      return [...from.querySelectorAll(selector)];
    } catch {
      return [];
    }
  }

  const bindingOf = (script: MotionScript, name: string, path: Path) => {
    const own = script.bindings.find(name, path);
    if (own) return { script, binding: own };
    for (const other of scripts) {
      const binding = other.bindings.find(name, [other.ast]);
      if (binding) return { script: other, binding };
    }
    return null;
  };

  const text = (
    script: MotionScript,
    node: AnyNode | null | undefined,
    path: Path,
    depth = 0,
  ): string | null => {
    if (!node || depth > 8) return null;
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = text(script, node.left, path, depth + 1);
      const right = text(script, node.right, path, depth + 1);
      return left === null || right === null ? null : left + right;
    }
    if (node.type === "TemplateLiteral") {
      let value = "";
      for (const [index, quasi] of node.quasis.entries()) {
        value += quasi.value.cooked ?? "";
        const expression = node.expressions[index];
        if (!expression) continue;
        const inner = text(script, expression, path, depth + 1);
        if (inner === null) return null;
        value += inner;
      }
      return value;
    }
    if (node.type !== "Identifier") return stringValue(node);
    const held = bindingOf(script, node.name, path);
    return held?.binding.declarator?.init && !held.binding.reassigned
      ? text(
          held.script,
          held.binding.declarator.init,
          held.binding.path,
          depth + 1,
        )
      : null;
  };

  const property = (script: MotionScript, node: AnyNode, path: Path) =>
    node.type === "MemberExpression"
      ? (memberName(node) ?? text(script, node.property, path))
      : null;

  const elementsOf = (
    script: MotionScript,
    node: AnyNode | null | undefined,
    path: Path,
    depth = 0,
  ): Element[] => {
    if (!node || depth > 12) return [];
    const follow = (next: AnyNode | null | undefined, at = path, of = script) =>
      elementsOf(of, next, at, depth + 1);
    const selector = text(script, node, path);
    if (selector !== null) return query(selector);
    switch (node.type) {
      case "ArrayExpression":
        return node.elements.flatMap((element) => follow(element));
      case "SpreadElement":
        return follow(node.argument);
      case "ChainExpression":
        return follow(node.expression);
      case "ConditionalExpression":
        return [...follow(node.consequent), ...follow(node.alternate)];
      case "LogicalExpression":
        return [...follow(node.left), ...follow(node.right)];
      case "MemberExpression":
        return node.computed || CHILD_TEXT.has(memberName(node) ?? "")
          ? follow(node.object)
          : [];
      case "Identifier": {
        const held = bindingOf(script, node.name, path);
        if (!held) return [];
        const { binding } = held;
        if (binding.declarator) {
          const loop = binding.path.at(-3);
          return follow(
            loop?.type === "ForOfStatement"
              ? loop.right
              : binding.declarator.init,
            binding.path,
            held.script,
          );
        }
        const owner = binding.path.at(-1);
        if (!owner || !("params" in owner)) return [];
        const index = owner.params.findIndex(
          (param) => param.type === "Identifier" && param.name === node.name,
        );
        const call = binding.path.at(-2);
        if (
          index === 0 &&
          call?.type === "CallExpression" &&
          call.callee.type === "MemberExpression" &&
          ITERATORS.has(memberName(call.callee) ?? "")
        )
          return follow(call.callee.object, binding.path, held.script);
        const name =
          owner.type === "FunctionDeclaration"
            ? owner.id?.name
            : call?.type === "VariableDeclarator" &&
                call.id.type === "Identifier"
              ? call.id.name
              : undefined;
        return index < 0 || name === undefined
          ? []
          : calls(name).flatMap(({ script, args, path }) =>
              follow(args[index], path, script),
            );
      }
      case "CallExpression": {
        if (node.callee.type !== "MemberExpression") return [];
        const { object } = node.callee;
        const method = memberName(node.callee) ?? "";
        const argument = text(script, node.arguments[0], path);
        if (method === "getElementById")
          return argument === null
            ? []
            : query("[id]").filter(({ id }) => id === argument);
        if (method === "getElementsByClassName")
          return argument === null
            ? []
            : query("[class]").filter((element) =>
                element.classList.contains(argument),
              );
        if (method === "querySelector" || method === "querySelectorAll") {
          if (argument === null) return [];
          const within = follow(object);
          const matches = within.length
            ? within.flatMap((from) => query(argument, from))
            : query(argument);
          return method === "querySelector" ? matches.slice(0, 1) : matches;
        }
        if (!SAME_ELEMENTS.has(method)) return [];
        return [
          ...follow(object),
          ...(method === "filter" || method === "slice"
            ? []
            : follow(node.arguments[0])),
        ];
      }
      default:
        return [];
    }
  };

  /** Every call of a function by its name. */
  const calls = (name: string) =>
    scripts.flatMap((script) => {
      const made: { script: MotionScript; args: AnyNode[]; path: Path }[] = [];
      fullAncestor(script.ast, (node, _state, ancestors) => {
        if (
          node.type === "CallExpression" &&
          node.callee.type === "Identifier" &&
          node.callee.name === name
        )
          made.push({ script, args: node.arguments, path: [...ancestors] });
      });
      return made;
    });

  const scripted = (element: Element) => {
    const known = found.get(element) ?? {
      words: false,
      replaces: false,
      properties: new Set<string>(),
    };
    found.set(element, known);
    return known;
  };

  for (const script of scripts) {
    fullAncestor(script.ast, (node, _state, ancestors) => {
      const parent = ancestors.at(-2);
      if (node.type === "MemberExpression") {
        const name = property(script, node, ancestors);
        const written =
          parent?.type === "AssignmentExpression" && parent.left === node;
        if (name && WORDS.has(name) && (!written || parent.operator !== "="))
          for (const element of elementsOf(script, node.object, ancestors))
            reads.add(element);
        if (!written || !name) return;
        if (WORDS.has(name))
          for (const element of elementsOf(script, node.object, ancestors))
            scripted(element).words = true;
        else if (
          node.object.type === "MemberExpression" &&
          memberName(node.object) === "style"
        )
          for (const element of elementsOf(
            script,
            node.object.object,
            ancestors,
          ))
            scripted(element).properties.add(camel(name));
        return;
      }
      if (
        node.type !== "CallExpression" ||
        node.callee.type !== "MemberExpression"
      )
        return;
      const { object } = node.callee;
      const method = memberName(node.callee) ?? "";
      if (WORD_CALLS.has(method))
        for (const element of elementsOf(script, object, ancestors))
          scripted(element).words = true;
      if (
        method === "setProperty" &&
        object.type === "MemberExpression" &&
        memberName(object) === "style"
      ) {
        const name = text(script, node.arguments[0], ancestors);
        if (name)
          for (const element of elementsOf(script, object.object, ancestors))
            scripted(element).properties.add(camel(name));
      }
    });
    for (const tween of script.tweens) {
      const values = settledValues(script, tween);
      if (!values.size) continue;
      for (const element of elementsOf(script, tween.args[0], tween.path))
        for (const name of values)
          if (!WORD_TWEENS.has(name)) scripted(element).properties.add(name);
          else if (tween.start) scripted(element).replaces = true;
          else scripted(element).words = true;
    }
  }
  for (const element of reads) {
    const known = found.get(element);
    if (known) known.words = false;
  }
  return found;

  /**
   * The properties a tween decides outright. One that starts later on its timeline animates from
   * what the file says, so the file's value still shows until then. A fade in is the exception:
   * the file only holds the value it is hidden with.
   */
  function settledValues(script: MotionScript, tween: MotionTween) {
    const { method, args, timeline, start } = tween;
    const names = new Set<string>();
    if (method === "from") return names;
    const first = timeline === "gsap" || start === null || start === 0;
    const visit = (node: AnyNode | null | undefined) => {
      if (node?.type === "ArrayExpression") node.elements.forEach(visit);
      if (node?.type === "Identifier")
        visit(
          bindingOf(script, node.name, tween.path)?.binding.declarator?.init,
        );
      if (node?.type !== "ObjectExpression") return;
      for (const item of node.properties) {
        if (item.type !== "Property" || item.computed) continue;
        const key =
          item.key.type === "Identifier"
            ? item.key.name
            : stringValue(item.key);
        if (!key) continue;
        if (key === "css" || key === "keyframes" || key.endsWith("%")) {
          visit(item.value);
          continue;
        }
        const name = key === "autoAlpha" ? "opacity" : camel(key);
        const { value } = item;
        const hides = value.type === "Literal" && Number(value.value) === 0;
        if (
          method === "fromTo" ||
          WORD_TWEENS.has(name) ||
          (first && method === "set") ||
          (name === "opacity" && !hides)
        )
          names.add(name);
      }
    };
    visit(args[method === "fromTo" ? 2 : 1]);
    return names;
  }
}
