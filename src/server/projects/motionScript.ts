import { full, fullAncestor } from "acorn-walk";
import type {
  AnyNode,
  CallExpression,
  Expression,
  Pattern,
  Program,
  SpreadElement,
  Super,
  VariableDeclarator,
} from "acorn";
import { parseGsapScriptAcornForWrite } from "@hyperframes/parsers/gsap-parser-acorn";

type Argument = Expression | SpreadElement;
export type Path = readonly AnyNode[];
type Binding = {
  name: string;
  scope: AnyNode;
  declarator: VariableDeclarator | null;
  path: Path;
  reassigned: boolean;
};
type TweenMethod = "to" | "from" | "fromTo" | "set";
type Target =
  { selector: string; elements: Element[]; reason: null } | { reason: string };

export type MotionTimeline = {
  name: string;
  binding: Binding;
  /** The `gsap.timeline()` call that makes it. */
  root: CallExpression;
  topLevel: boolean;
  /** Declared by its own top-level statement, with nothing chained on it. */
  plain: boolean;
  /** Composition ids it is registered under. */
  registrations: string[];
  startReason: string | null;
};
export type MotionTween = {
  /** Where the method name sits, which no other call shares. */
  id: number;
  method: TweenMethod;
  args: readonly Argument[];
  path: Path;
  /** The timeline it is on, "gsap" for a standalone call, or null when that can't be told. */
  timeline: MotionTimeline | "gsap" | null;
  /** When it begins, in seconds on its timeline, when the script's labels and constants say. */
  start: number | null;
  reason: string | null;
};
export type MotionScript = NonNullable<ReturnType<typeof readMotionScript>>;

const COMPUTED_TARGET = "Computed targets stay in Source.";
const UNKNOWN_TIMELINE =
  "Cutroom can't tell which timeline this animation is on. Use Source.";

/** Methods that leave the animations already on a timeline where they are, and return the timeline. */
const STEADY_CALLS = new Set([
  "to",
  "from",
  "fromTo",
  "set",
  "add",
  "addLabel",
  "addPause",
  "call",
  "eventCallback",
  "pause",
  "play",
  "progress",
  "removeLabel",
  "seek",
  "time",
  "totalProgress",
  "totalTime",
]);
const READS = new Set([
  "duration",
  "progress",
  "time",
  "totalDuration",
  "totalTime",
]);
const STEADY_GSAP = new Set([
  "config",
  "defaults",
  "delayedCall",
  "from",
  "fromTo",
  "getProperty",
  "parseEase",
  "quickSetter",
  "quickTo",
  "registerEase",
  "registerPlugin",
  "set",
  "ticker",
  "timeline",
  "to",
  "utils",
]);
export const ITERATORS = new Set([
  "each",
  "every",
  "filter",
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "some",
]);

export const numberValue = (
  node: Argument | null | undefined,
): number | null => {
  if (
    node?.type === "UnaryExpression" &&
    (node.operator === "-" || node.operator === "+") &&
    node.argument.type === "Literal"
  ) {
    const value = numberValue(node.argument);
    return value !== null && node.operator === "-" ? -value : value;
  }
  return node?.type === "Literal" &&
    typeof node.value === "number" &&
    Number.isFinite(node.value)
    ? node.value
    : null;
};

export const stringValue = (
  node: AnyNode | null | undefined,
): string | null => {
  if (node?.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0]?.value.cooked ?? null;
  return node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : null;
};

/** Only ordinary own keys: spreads, accessors and duplicate/computed keys have no single field to edit. */
export function fields(
  node: Argument | undefined,
): Map<string, Expression> | null {
  if (node?.type !== "ObjectExpression") return null;
  const result = new Map<string, Expression>();
  for (const property of node.properties) {
    if (
      property.type !== "Property" ||
      property.computed ||
      property.method ||
      property.shorthand ||
      property.kind !== "init"
    )
      return null;
    const key =
      property.key.type === "Identifier"
        ? property.key.name
        : stringValue(property.key);
    if (!key || result.has(key)) return null;
    result.set(key, property.value);
  }
  return result;
}

/** Timeline options a new tween can rely on. It writes its own ease and duration. */
export function simpleTimelineOptions(args: readonly Argument[]) {
  if (args.length === 0) return true;
  const options = args.length === 1 ? fields(args[0]) : null;
  if (!options) return false;
  return [...options].every(([key, option]) => {
    if (key === "paused")
      return option.type === "Literal" && typeof option.value === "boolean";
    const defaults = key === "defaults" ? fields(option) : null;
    return (
      !!defaults &&
      [...defaults.keys()].every((key) => key === "duration" || key === "ease")
    );
  });
}

const steadyOptions = (args: readonly Argument[]) =>
  args.every(
    (options) =>
      options.type === "ObjectExpression" &&
      options.properties.every(
        (option) =>
          option.type === "Property" &&
          !option.computed &&
          option.key.type === "Identifier" &&
          /^(paused|defaults|id|data|on[A-Z]\w*)$/.test(option.key.name),
      ),
  );

/** The name in `object.name`. */
export const memberName = (node: AnyNode | null | undefined) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier"
    ? node.property.name
    : null;

export const isFunction = (node: AnyNode) =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

const isRegistry = (node: AnyNode) =>
  memberName(node) === "__timelines" ||
  (node.type === "Identifier" && node.name === "__timelines") ||
  (node.type === "Literal" && node.value === "__timelines");

/** Why the code at the end of this path may run more than once, or not at all. */
function repeatReason(path: Path): string | null {
  for (const [index, node] of path.entries()) {
    const child = path[index + 1];
    if (!child) return null;
    switch (node.type) {
      case "Program":
      case "ExpressionStatement":
      case "BlockStatement":
      case "VariableDeclaration":
      case "VariableDeclarator":
      case "MemberExpression":
        continue;
      case "CallExpression":
        if (node.callee === child) continue;
        if (isFunction(child) && ITERATORS.has(memberName(node.callee) ?? ""))
          return "A loop makes this animation, so one value here can set several. Use Source.";
        break;
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const call = path[index - 1];
        if (
          call?.type === "CallExpression" &&
          call.callee === node &&
          !node.async &&
          !node.generator
        )
          continue;
        break;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        return "A loop makes this animation, so one value here can set several. Use Source.";
      case "IfStatement":
      case "ConditionalExpression":
      case "LogicalExpression":
      case "SwitchStatement":
        return "This animation only runs under a condition. Use Source.";
    }
    if (path.slice(index).some(isFunction))
      return "A function makes this animation, so it can run more than once. Use Source.";
    return "This animation is part of a longer expression. Use Source.";
  }
  return null;
}

/** Every name a script declares, found the way JavaScript finds it. */
function readBindings(ast: Program) {
  const scopes = new Map<AnyNode, Map<string, Binding>>();
  const names = (pattern: Pattern) => {
    if (pattern.type === "Identifier") return [pattern.name];
    const found: string[] = [];
    full(pattern, (node, _state, type) => {
      if (node.type === "Identifier" && type === "VariablePattern")
        found.push(node.name);
    });
    return found;
  };
  const declare = (
    scope: AnyNode,
    name: string,
    path: Path,
    declarator: VariableDeclarator | null = null,
  ) => {
    const scoped = scopes.get(scope) ?? new Map<string, Binding>();
    scopes.set(scope, scoped);
    const existing = scoped.get(name);
    if (existing) existing.reassigned = true;
    else scoped.set(name, { name, scope, declarator, path, reassigned: false });
  };
  fullAncestor(ast, (node, _state, ancestors) => {
    const outer = ancestors.slice(0, -1);
    const block = () =>
      outer.findLast(
        (scope) =>
          isFunction(scope) ||
          /^(Program|BlockStatement|StaticBlock|SwitchStatement|For(In|Of)?Statement)$/.test(
            scope.type,
          ),
      ) ?? ast;
    switch (node.type) {
      case "VariableDeclaration": {
        const scope =
          node.kind === "var"
            ? (outer.findLast(
                (scope) => isFunction(scope) || scope.type === "StaticBlock",
              ) ?? ast)
            : block();
        for (const declarator of node.declarations)
          for (const name of names(declarator.id))
            declare(
              scope,
              name,
              [...ancestors, declarator],
              declarator.id.type === "Identifier" ? declarator : null,
            );
        break;
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (node.id)
          declare(
            node.type === "FunctionDeclaration" ? block() : node,
            node.id.name,
            [...ancestors],
          );
        for (const name of node.params.flatMap(names))
          declare(node, name, [...ancestors]);
        break;
      case "ClassDeclaration":
        if (node.id) declare(block(), node.id.name, [...ancestors]);
        break;
      case "CatchClause":
        if (node.param)
          for (const name of names(node.param))
            declare(node.body, name, [...ancestors]);
    }
  });
  const find = (name: string, path: Path) => {
    for (const node of path.toReversed()) {
      const binding = scopes.get(node)?.get(name);
      if (binding) return binding;
    }
    return undefined;
  };
  fullAncestor(ast, (node, _state, ancestors) => {
    const written =
      node.type === "AssignmentExpression"
        ? node.left
        : (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
            node.left.type !== "VariableDeclaration"
          ? node.left
          : node.type === "UpdateExpression" &&
              node.argument.type === "Identifier"
            ? node.argument
            : null;
    for (const name of written ? names(written) : []) {
      const binding = find(name, ancestors);
      if (binding) binding.reassigned = true;
    }
  });
  return {
    find,
    all: [...scopes.values()].flatMap((scope) => [...scope.values()]),
  };
}

/**
 * Read one inline script's GSAP calls. Each is judged by itself: it must run exactly once, on a
 * timeline and target held in names that are never set again.
 */
export function readMotionScript(
  code: string,
  start: number,
  targetCount: (selector: string) => number,
) {
  const parsed = parseGsapScriptAcornForWrite(code, targetCount);
  if (!parsed) return null;
  const ast: Program = parsed.ast;
  const bindings = readBindings(ast);
  const isGlobal = (
    node: AnyNode | null | undefined,
    name: string,
    path: Path,
  ) =>
    node?.type === "Identifier" &&
    node.name === name &&
    !bindings.find(name, path);
  const makesTimeline = (node: CallExpression, path: Path) =>
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "timeline" &&
    isGlobal(node.callee.object, "gsap", path);
  /** `tl` in `tl.to(...).to(...)`, or the `gsap.timeline()` a chain starts from. */
  const chainRoot = (node: Expression | Super, path: Path) => {
    let root = node;
    while (
      root.type === "CallExpression" &&
      root.callee.type === "MemberExpression" &&
      !makesTimeline(root, path)
    )
      root = root.callee.object;
    return root;
  };

  const timelines = new Map<Binding, MotionTimeline>();
  for (const binding of bindings.all) {
    const init = binding.declarator?.init;
    if (!init) continue;
    const root = chainRoot(init, binding.path);
    if (root.type !== "CallExpression" || !makesTimeline(root, binding.path))
      continue;
    let steady = steadyOptions(root.arguments);
    full(init, (node) => {
      if (
        node.type === "CallExpression" &&
        node !== root &&
        chainRoot(node, binding.path) === root
      )
        steady &&= STEADY_CALLS.has(memberName(node.callee) ?? "");
    });
    timelines.set(binding, {
      name: binding.name,
      binding,
      root,
      topLevel: binding.scope === ast,
      plain: root === init && binding.path.length === 3,
      registrations: [],
      startReason: steady
        ? null
        : `Start stays in Source because ${binding.name} is made with settings that can change its speed or start.`,
    });
  }

  /** Follow one use of a timeline outward. False when it could move what is already on it. */
  const steadyUse = (timeline: MotionTimeline, path: Path) => {
    let index = path.length - 1;
    for (;;) {
      const node = path[index];
      const parent = path[index - 1];
      if (parent?.type === "MemberExpression" && parent.object === node) {
        const name = memberName(parent) ?? "";
        const call = path[index - 2];
        if (name === "labels") return true;
        if (call?.type !== "CallExpression" || call.callee !== parent)
          return false;
        if (!call.arguments.length && READS.has(name)) return true;
        if (!STEADY_CALLS.has(name)) return false;
        index -= 2;
        continue;
      }
      if (
        parent?.type === "AssignmentExpression" &&
        parent.operator === "=" &&
        parent.left.type === "MemberExpression" &&
        isRegistry(parent.left.object)
      ) {
        const key = parent.left.computed
          ? stringValue(parent.left.property)
          : memberName(parent.left);
        if (key !== null) timeline.registrations.push(key);
        return key !== null;
      }
      const call = path[index - 2];
      return (
        parent?.type === "ExpressionStatement" ||
        parent === timeline.binding.declarator ||
        (parent?.type === "ArrowFunctionExpression" &&
          call?.type === "CallExpression" &&
          memberName(call.callee) === "forEach")
      );
    }
  };

  const placed = new Map<number, number | undefined>(
    parsed.located.map(({ call, animation }) => [
      call.node.callee.property.start,
      animation.resolvedStart,
    ]),
  );
  const tweens: MotionTween[] = [];
  const references = new Set<string>();
  let timelineCalls = 0;
  let pageReason: string | null = null;
  fullAncestor(ast, (node, _state, ancestors, type) => {
    const parent = ancestors.at(-2);
    const above = ancestors.at(-3);
    if (isRegistry(node)) {
      const steady =
        parent?.type === "MemberExpression" && parent.object === node
          ? above?.type === "AssignmentExpression" && above.left === parent
          : parent?.type === "LogicalExpression"
            ? above?.type === "AssignmentExpression" && isRegistry(above.left)
            : (parent?.type === "AssignmentExpression" &&
                parent.left === node) ||
              parent?.type === "UnaryExpression" ||
              (parent?.type === "IfStatement" && parent.test === node);
      if (!steady)
        pageReason ??=
          "Start stays in Source because a script on this page reads window.__timelines, which can change a timeline's speed or start.";
    }
    if (node.type === "Identifier") {
      const binding = bindings.find(node.name, ancestors);
      if (!binding || binding.scope === ast) references.add(node.name);
      const timeline = binding && timelines.get(binding);
      if (
        timeline &&
        type !== "VariablePattern" &&
        !steadyUse(timeline, ancestors)
      )
        timeline.startReason ??= `Start stays in Source because the script also uses ${node.name} in a way that can change its speed or start.`;
      if (
        isGlobal(node, "gsap", ancestors) &&
        parent?.type !== "UnaryExpression" &&
        !(
          parent?.type === "MemberExpression" &&
          STEADY_GSAP.has(memberName(parent) ?? "")
        )
      )
        pageReason ??=
          "Start stays in Source because a script on this page uses gsap in a way that can change a timeline's speed or start.";
    }
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression"
    )
      return;
    if (makesTimeline(node, ancestors)) timelineCalls++;
    const method = memberName(node.callee);
    if (
      method !== "to" &&
      method !== "from" &&
      method !== "fromTo" &&
      method !== "set"
    )
      return;
    const root = chainRoot(node.callee.object, ancestors);
    const binding =
      root.type === "Identifier"
        ? bindings.find(root.name, ancestors)
        : bindings.all.find(
            (binding) =>
              binding.declarator &&
              ancestors.includes(binding.declarator) &&
              timelines.get(binding)?.root === root,
          );
    const timeline = isGlobal(node.callee.object, "gsap", ancestors)
      ? "gsap"
      : ((binding && timelines.get(binding)) ?? null);
    if (!timeline && node.arguments[1]?.type !== "ObjectExpression") return;
    const path = [...ancestors];
    const id = node.callee.property.start;
    const [vars, position] = node.arguments.slice(method === "fromTo" ? 2 : 1);
    const place = placed.get(id) ?? numberValue(position);
    const held = fields(vars)?.get("delay");
    const delay = held ? parsed.resolve(held) : 0;
    tweens.push({
      id,
      method,
      args: node.arguments,
      path,
      timeline,
      start: place === null || typeof delay !== "number" ? null : place + delay,
      reason: tweenReason(timeline, method, path),
    });
  });
  tweens.sort((a, b) => a.id - b.id);

  function tweenReason(
    timeline: MotionTween["timeline"],
    method: TweenMethod,
    path: Path,
  ) {
    const reason = repeatReason(path);
    if (reason) return reason;
    if (timeline === "gsap")
      return method === "set"
        ? null
        : "Standalone gsap.to/from/fromTo calls stay in Source. Use a named timeline for editable motion.";
    if (!timeline || repeatReason(timeline.binding.path))
      return UNKNOWN_TIMELINE;
    return timeline.binding.reassigned
      ? `The script sets ${timeline.name} again, so this animation's timeline isn't certain. Use Source.`
      : null;
  }

  /** The elements one call's target names in this file. */
  const resolveTarget = (
    tween: MotionTween,
    root: ParentNode,
    usedElsewhere: (name: string) => boolean,
  ): Target => {
    /** Another script on the page can set it, or this one does so more than once. */
    const canChange = ({ path, scope, reassigned, name }: Binding) => {
      const declaration = path.at(-2);
      return (
        reassigned ||
        (scope === ast &&
          usedElsewhere(name) &&
          !(
            declaration?.type === "VariableDeclaration" &&
            declaration.kind === "const"
          ))
      );
    };
    const heldValue = (node: Argument, path: Path) => {
      if (node.type !== "Identifier") return null;
      const binding = bindings.find(node.name, path);
      const declarator = binding?.declarator;
      return declarator?.init &&
        !canChange(binding!) &&
        declarator.end <= node.start &&
        !repeatReason(binding!.path)
        ? { value: declarator.init, path: binding!.path }
        : null;
    };
    const text = (node: Argument | undefined, path: Path) =>
      node ? stringValue(heldValue(node, path)?.value ?? node) : null;
    const query = (selector: string, from: ParentNode, all = true): Target => {
      try {
        const found = [...from.querySelectorAll(selector)];
        return {
          selector,
          elements: all ? found : found.slice(0, 1),
          reason: null,
        };
      } catch {
        return {
          reason: "This selector cannot be resolved statically. Use Source.",
        };
      }
    };
    const resolve = (node: Argument | null | undefined, path: Path): Target => {
      if (!node) return { reason: COMPUTED_TARGET };
      const selector = text(node, path);
      if (selector !== null) return query(selector, root);
      if (node.type === "Identifier") {
        const binding = bindings.find(node.name, path);
        if (binding && canChange(binding))
          return {
            reason: `The script can set ${node.name} again, so this target isn't certain. Use Source.`,
          };
        const held = heldValue(node, path);
        // An array can gain or lose elements after it is made. A query's result can't.
        return held?.value.type === "CallExpression" &&
          memberName(held.value.callee) !== "toArray"
          ? resolve(held.value, held.path)
          : { reason: COMPUTED_TARGET };
      }
      if (node.type === "ArrayExpression") {
        const selectors: string[] = [];
        const elements = new Set<Element>();
        for (const element of node.elements) {
          const part = resolve(element, path);
          if (part.reason !== null) return part;
          selectors.push(part.selector);
          for (const found of part.elements) elements.add(found);
        }
        return {
          selector: selectors.join(", "),
          elements: [...elements],
          reason: null,
        };
      }
      if (
        node.type !== "CallExpression" ||
        node.callee.type !== "MemberExpression" ||
        node.callee.object.type === "Super" ||
        node.arguments.length !== 1
      )
        return { reason: COMPUTED_TARGET };
      const { object } = node.callee;
      const method = memberName(node.callee);
      const argument = text(node.arguments[0], path);
      if (argument === null) return { reason: COMPUTED_TARGET };
      const page = isGlobal(object, "document", path);
      if (method === "getElementById" && page) {
        const element = [...root.querySelectorAll("[id]")].find(
          (element) => element.id === argument,
        );
        return {
          selector: `#${argument}`,
          elements: element ? [element] : [],
          reason: null,
        };
      }
      if (
        method === "toArray" &&
        object.type === "MemberExpression" &&
        memberName(object) === "utils" &&
        isGlobal(object.object, "gsap", path)
      )
        return query(argument, root);
      if (method !== "querySelector" && method !== "querySelectorAll")
        return { reason: COMPUTED_TARGET };
      const all = method === "querySelectorAll";
      if (page) return query(argument, root, all);
      const from = resolve(object, path);
      if (from.reason !== null) return from;
      return from.elements.length === 1
        ? query(argument, from.elements[0]!, all)
        : { reason: COMPUTED_TARGET };
    };
    return resolve(tween.args[0], tween.path);
  };

  return {
    ast,
    bindings,
    code,
    start,
    timelines: [...timelines.values()],
    timelineCalls,
    tweens,
    pageReason,
    references,
    resolveTarget,
  };
}
