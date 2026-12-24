import {
  parseGsapScriptAcornForWrite,
  type TweenCallInfo,
} from "@hyperframes/parsers/gsap-parser-acorn";
import { ancestor } from "acorn-walk";
import type {
  AnyNode,
  CallExpression,
  Expression,
  ExpressionStatement,
  ObjectExpression,
  Program,
} from "acorn";
import { selectorIdTokens } from "@hyperframes/core/compiler/selector-id-tokens";

export const FOUND_BY_ID = "A script finds it by its ID.";
const TIMED_BY_OTHERS =
  "Its animation is timed from a label or another animation.";
const VARYING_VALUES =
  "Its animation uses random, function-based or changing values.";
const RUNS_ELSEWHERE = "Its animation runs from a loop, condition or function.";
const LATE_SET = "A gsap.set on it comes after an animation it starts from.";

/** Where a script's own statements sit: where the list's last line ends, and the indent it is written at. */
interface Block {
  end: number;
  indent: string;
}

interface Tween {
  /** Its place among the script's tweens. */
  order: number;
  selector: string;
  method: string;
  /** The arguments between the target and the position, without callbacks, so each still runs once. */
  values: string[];
  position: number;
  positionText: string;
  /** Where the line its statement ends on ends, and the indent it is written at. */
  end: number;
  indent: string;
  global: boolean;
}

/**
 * Tweens on one stretch of a script that share a clock. A tween written on the timeline plays at
 * its own position; Cutroom writes the ones that would start before 0 in a timeline of their own,
 * `offset` seconds from the main one.
 */
interface Clock {
  offset: number;
  nested: boolean;
  block: Block;
}

export interface TweenUse extends Tween {
  clock: Clock;
}

export interface ScriptUses {
  timelineVar: string;
  hasDefaults: boolean;
  /** The tweens whose target names an id. */
  tweens: Map<string, TweenUse[]>;
  /** Why an id the script names can't gain a second element. */
  refusals: Map<string, string>;
  /** Text equal to an id matters only where the script looks elements up by a computed id. */
  words: Set<string>;
  computedLookup: boolean;
  /** The fixed beginnings of ids the script puts together, such as `#card-` + index. */
  prefixes: string[];
}

const TWEEN_METHODS = new Set(["to", "from", "fromTo", "set"]);
const CALLBACK = /^(?:on[A-Z]\w*|callbackScope)$/;
const LOOP_OR_BRANCH = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "IfStatement",
  "SwitchStatement",
  "TryStatement",
  "ConditionalExpression",
  "LogicalExpression",
]);

export const isFunction = (node: AnyNode) =>
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "ArrowFunctionExpression";

export const propertyName = (node: AnyNode): string | null => {
  if (node.type === "MemberExpression")
    return node.computed
      ? node.property.type === "Literal" &&
        typeof node.property.value === "string"
        ? node.property.value
        : null
      : node.property.type === "Identifier"
        ? node.property.name
        : null;
  if (node.type !== "Property" || node.computed) return null;
  if (node.key.type === "Identifier") return node.key.name;
  return node.key.type === "Literal" ? String(node.key.value) : null;
};

/** The text of a string written whole, as a quoted string or a template without values. */
export const textOf = (node: AnyNode | undefined): string | null =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && !node.expressions.length
      ? (node.quasis[0]!.value.cooked ?? null)
      : null;

/** Where a statement's line ends: after the statements and comment that share it. */
function lineEnd(statement: AnyNode, body: readonly AnyNode[], code: string) {
  let end = statement.end;
  for (const next of body)
    if (next.start >= end && !code.slice(end, next.start).includes("\n"))
      end = next.end;
  const [tail] = /^[^\n]*/.exec(code.slice(end))!;
  return /^\s*(?:\/\/.*|(?:\/\*(?:(?!\*\/).)*\*\/\s*)*)$/.test(tail)
    ? end + tail.trimEnd().length
    : end;
}

const indentAt = (code: string, at: number) =>
  /^[\t ]*/.exec(code.slice(code.lastIndexOf("\n", at - 1) + 1))![0];

export const seconds = (value: number) => Number(value.toFixed(6)) + 0;

function numberOf(node: AnyNode | undefined): number | null {
  if (node?.type === "UnaryExpression" && node.operator === "-") {
    const value = numberOf(node.argument);
    return value === null ? null : -value;
  }
  return node?.type === "Literal" && typeof node.value === "number"
    ? node.value
    : null;
}

/** The names a script binds once, to the value they keep. */
function constants(ast: Program) {
  const found = new Map<string, Expression | null>();
  const bind = (name: string, value: Expression | null) =>
    found.set(name, found.has(name) ? null : value);
  ancestor(ast, {
    VariableDeclaration(node) {
      for (const { id, init } of node.declarations)
        if (id.type === "Identifier")
          bind(id.name, node.kind === "const" ? (init ?? null) : null);
    },
    Function(node) {
      for (const param of node.params)
        if (param.type === "Identifier") bind(param.name, null);
      if (node.id) bind(node.id.name, null);
    },
  });
  return found;
}

/** Whether a value is the same each time and for each element it is read for. */
function isFixed(
  node: AnyNode | null,
  bound: ReadonlyMap<string, Expression | null>,
): boolean {
  if (!node) return true;
  const fixed = (child: AnyNode | null) => isFixed(child, bound);
  switch (node.type) {
    case "Literal":
      return !(
        typeof node.value === "string" && node.value.includes("random(")
      );
    case "TemplateLiteral":
      return (
        node.expressions.every(fixed) &&
        node.quasis.every(({ value }) => !value.raw.includes("random("))
      );
    case "UnaryExpression":
      return fixed(node.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return fixed(node.left) && fixed(node.right);
    case "ConditionalExpression":
      return (
        fixed(node.test) && fixed(node.consequent) && fixed(node.alternate)
      );
    case "ArrayExpression":
      return node.elements.every(fixed);
    case "SpreadElement":
      return fixed(node.argument);
    case "ObjectExpression":
      return node.properties.every((property) => {
        if (property.type === "SpreadElement") return fixed(property);
        const name = propertyName(property);
        if (name === null || property.kind !== "init" || CALLBACK.test(name))
          return false;
        return name === "ease" || fixed(property.value);
      });
    case "Identifier": {
      if (node.name === "undefined" || node.name === "Infinity") return true;
      const value = bound.get(node.name);
      return !!value && fixed(value);
    }
    case "MemberExpression":
      return fixed(node.object) && (!node.computed || fixed(node.property));
    case "CallExpression":
      return (
        node.callee.type === "MemberExpression" &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === "Math" &&
        !["random", null].includes(propertyName(node.callee)) &&
        node.arguments.every(fixed)
      );
    default:
      return false;
  }
}

/** A callback that can't reach the tween it belongs to acts the same whichever element that moves. */
const standsAlone = (callback: AnyNode, code: string) =>
  isFunction(callback) &&
  "params" in callback &&
  !callback.params.length &&
  !/\b(?:this|arguments)\b/.test(code.slice(callback.start, callback.end));

/** A tween's values as written, less its callbacks, or null when a second element could get others. */
function valuesOf(
  vars: ObjectExpression,
  code: string,
  bound: ReadonlyMap<string, Expression | null>,
): string | null {
  const kept: string[] = [];
  for (const property of vars.properties) {
    const name = propertyName(property);
    const text = code.slice(property.start, property.end);
    if (property.type === "Property" && name !== null && CALLBACK.test(name)) {
      if (!standsAlone(property.value, code)) return null;
      continue;
    }
    if (
      name !== "ease" &&
      !isFixed(property.type === "Property" ? property.value : property, bound)
    )
      return null;
    kept.push(text);
  }
  if (kept.length === vars.properties.length)
    return code.slice(vars.start, vars.end);
  return kept.length ? `{ ${kept.join(", ")} }` : "{}";
}

/** The statement list a statement is written straight into, or null when something decides whether it runs. */
function blockOf(
  statement: ExpressionStatement,
  ancestors: readonly AnyNode[],
  timelineVar: string,
  code: string,
): (Block & { line: number }) | null {
  const parent = ancestors[ancestors.indexOf(statement) - 1];
  const body: AnyNode[] | null =
    parent?.type === "Program" || parent?.type === "BlockStatement"
      ? parent.body
      : null;
  if (!body || ancestors.some(({ type }) => LOOP_OR_BRANCH.has(type)))
    return null;
  const makesTimeline = body.some(
    (node) =>
      node.type === "VariableDeclaration" &&
      node.declarations.some(
        ({ id }) => id.type === "Identifier" && id.name === timelineVar,
      ),
  );
  if (!makesTimeline && ancestors.some(isFunction)) return null;
  const last = body.findLast(({ type }) => type !== "ReturnStatement")!;
  return {
    line: lineEnd(statement, body, code),
    end: lineEnd(last, body, code),
    indent: indentAt(code, last.start),
  };
}

/** The calls of a chain such as `tl.set(…).to(…)`, first to last, and what the chain starts from. */
function chainOf(node: AnyNode) {
  const calls: CallExpression[] = [];
  let root = node;
  while (
    root.type === "CallExpression" &&
    root.callee.type === "MemberExpression" &&
    !(
      root.callee.object.type === "Identifier" &&
      root.callee.object.name === "gsap" &&
      propertyName(root.callee) === "timeline"
    )
  ) {
    calls.unshift(root);
    root = root.callee.object;
  }
  return { root, calls };
}

const nameOf = (call: CallExpression) => propertyName(call.callee);

/** The tweens of a timeline Cutroom wrote to play some of a piece's animation from partway in. */
function nestedTimeline(expression: Expression, timelineVar: string) {
  const { root, calls } = chainOf(expression);
  const [add] = calls;
  if (
    root.type !== "Identifier" ||
    root.name !== timelineVar ||
    calls.length !== 1 ||
    nameOf(add!) !== "add"
  )
    return null;
  const [content, at] = add!.arguments;
  const inner = content && chainOf(content);
  if (
    inner?.root.type !== "CallExpression" ||
    inner.calls.length < 3 ||
    nameOf(inner.calls.at(-1)!) !== "tweenFromTo" ||
    nameOf(inner.calls.at(-2)!) !== "addLabel"
  )
    return null;
  const from = numberOf(inner.calls.at(-1)!.arguments[0]);
  const start = numberOf(at);
  const tweens = inner.calls.slice(0, -2);
  if (
    from === null ||
    start === null ||
    !tweens.every((call) => TWEEN_METHODS.has(nameOf(call) ?? ""))
  )
    return null;
  return { offset: start - from, tweens };
}

/**
 * A script with each timeline Cutroom nested in it commented out at the same length, so what is
 * left reads as the author's own, and `restore` to put them back once it was edited.
 */
export function withoutNestedTimelines(code: string) {
  const kept = { code, restore: (edited: string) => edited };
  if (!code.includes("tweenFromTo")) return kept;
  const parsed = parseGsapScriptAcornForWrite(code);
  if (!parsed) return kept;
  const nested: { source: string; comment: string }[] = [];
  let text = code;
  ancestor(parsed.ast as Program, {
    ExpressionStatement({ start, end, expression }) {
      if (!nestedTimeline(expression, parsed.timelineVar)) return;
      const source = code.slice(start, end);
      const comment = `/*${source.slice(2, -2).replaceAll("*/", "* ")}*/`;
      nested.push({ source, comment });
      text = text.slice(0, start) + comment + text.slice(end);
    },
  });
  return {
    code: text,
    restore: (edited: string) =>
      nested.reduce(
        (script, { source, comment }) => script.replace(comment, () => source),
        edited,
      ),
  };
}

const memo = new Map<string, ScriptUses | null>();
const MEMO_SIZE = 32;

/** Everything a script does with ids it names, or null when it can't be read. */
export function scriptUses(code: string): ScriptUses | null {
  const known = memo.get(code);
  if (known !== undefined) return known;
  const uses = readScript(code);
  memo.set(code, uses);
  if (memo.size > MEMO_SIZE) memo.delete(memo.keys().next().value!);
  return uses;
}

function readScript(code: string): ScriptUses | null {
  const parsed = parseGsapScriptAcornForWrite(code);
  if (!parsed) return null;
  const ast = parsed.ast as Program;
  const { timelineVar } = parsed;
  const bound = constants(ast);
  const uses: ScriptUses = {
    timelineVar,
    hasDefaults: /\bdefaults\b/.test(code),
    tweens: new Map(),
    refusals: new Map(),
    words: new Set(),
    computedLookup: false,
    prefixes: [],
  };
  const read = new Set<AnyNode>();
  const add = (tween: TweenUse) => {
    for (const id of new Set(selectorIdTokens(tween.selector))) {
      const list = uses.tweens.get(id);
      if (list) list.push(tween);
      else uses.tweens.set(id, [tween]);
    }
  };
  const refuse = (selector: string, reason: string) => {
    for (const id of selectorIdTokens(selector))
      if (!uses.refusals.has(id)) uses.refusals.set(id, reason);
  };

  const valuesFor = (args: readonly AnyNode[], selector: string) => {
    const values: string[] = [];
    for (const arg of args) {
      if (arg.type !== "ObjectExpression") return null;
      const text = valuesOf(arg, code, bound);
      const staggers = arg.properties.some(
        (property) => propertyName(property) === "stagger",
      );
      if (text === null || (staggers && selector.includes(","))) return null;
      values.push(text);
    }
    return values;
  };

  const readTween = (
    { node, ancestors, method, positionArg, global }: TweenCallInfo,
    position: number | string,
  ) => {
    const call = node as CallExpression;
    const target = call.arguments[0];
    const selector = textOf(target);
    if (!target || selector === null || !selector.includes("#")) return;
    read.add(target);
    const chain = ancestors as AnyNode[];
    const statement = chain.findLast(
      (item) => item.type === "ExpressionStatement",
    );
    if (!statement || !chainOf(statement.expression).calls.includes(call))
      return refuse(selector, RUNS_ELSEWHERE);
    const found = blockOf(statement, chain, timelineVar, code);
    if (!found) return refuse(selector, RUNS_ELSEWHERE);
    const { line, ...block } = found;
    if (
      !global &&
      (!positionArg ||
        typeof position !== "number" ||
        !isFixed(positionArg, bound))
    )
      return refuse(selector, TIMED_BY_OTHERS);
    const values = valuesFor(
      call.arguments.slice(1).filter((arg) => arg !== positionArg),
      selector,
    );
    if (!values) return refuse(selector, VARYING_VALUES);
    add({
      order: call.start,
      selector,
      method,
      values,
      position: typeof position === "number" ? position : 0,
      positionText: positionArg
        ? code.slice(positionArg.start, positionArg.end)
        : "",
      end: line,
      indent: indentAt(code, statement.start),
      global: !!global,
      clock: { offset: 0, nested: false, block },
    });
  };

  for (const { call, animation } of parsed.located)
    if (!call.global || call.method === "set")
      readTween(call, animation.position);

  const readNested = (
    statement: ExpressionStatement,
    ancestors: readonly AnyNode[],
  ) => {
    const nested = nestedTimeline(statement.expression, timelineVar);
    const found = nested && blockOf(statement, ancestors, timelineVar, code);
    if (!nested || !found) return;
    const { line, ...block } = found;
    const clock = { offset: nested.offset, nested: true, block };
    for (const call of nested.tweens) {
      const [target, ...rest] = call.arguments;
      const selector = textOf(target);
      const position = numberOf(rest.at(-1));
      const values =
        selector === null || position === null
          ? null
          : valuesFor(rest.slice(0, -1), selector);
      if (!target || selector === null || position === null || !values)
        continue;
      read.add(target);
      add({
        order: rest[0]!.start,
        selector,
        method: nameOf(call)!,
        values,
        position,
        positionText: String(position),
        end: line,
        indent: indentAt(code, statement.start),
        global: false,
        clock,
      });
    }
  };

  const readText = (
    node: AnyNode,
    value: string,
    ancestors: readonly AnyNode[],
  ) => {
    if (read.has(node)) return;
    const parent = ancestors.at(-2);
    if (
      parent?.type === "MemberExpression" &&
      parent.property === node &&
      /__timelines$/.test(code.slice(parent.object.start, parent.object.end))
    )
      return;
    const lookup =
      parent?.type === "CallExpression" && nameOf(parent) === "getElementById";
    if (lookup) uses.refusals.set(value, FOUND_BY_ID);
    for (const [, id] of value.matchAll(
      /\[\s*id\s*[~|*^$]?=\s*["']?([^"'\]]+)/g,
    ))
      uses.refusals.set(id!, FOUND_BY_ID);
    if (value.includes("#")) refuse(value, FOUND_BY_ID);
    else uses.words.add(value);
    if (parent?.type === "BinaryExpression") startsId(value, ancestors);
  };
  /** Text an id is finished from: `"#card-" + i`, or `"card-" + i` given to getElementById. */
  const startsId = (text: string, ancestors: readonly AnyNode[]) => {
    const looksUp = ancestors.some(
      (node) =>
        node.type === "CallExpression" && nameOf(node) === "getElementById",
    );
    const prefix = /#([\w-]*)$/.exec(text)?.[1] ?? (looksUp ? text : undefined);
    if (prefix === undefined) return;
    if (prefix) uses.prefixes.push(prefix);
    else uses.computedLookup = true;
  };

  ancestor(ast, {
    ExpressionStatement(node, _state, ancestors) {
      readNested(node, ancestors as AnyNode[]);
    },
  });
  ancestor(ast, {
    Literal(node, _state, ancestors) {
      if (typeof node.value === "string")
        readText(node, node.value, ancestors as AnyNode[]);
    },
    TemplateLiteral(node, _state, ancestors) {
      const whole = textOf(node);
      if (whole !== null) return readText(node, whole, ancestors as AnyNode[]);
      for (const { value, tail } of node.quasis) {
        const text = value.cooked ?? "";
        refuse(tail ? text : text.replace(/#[\w-]*$/, ""), FOUND_BY_ID);
        if (!tail && text) startsId(text, ancestors as AnyNode[]);
      }
    },
    CallExpression(node) {
      if (
        nameOf(node) === "getElementById" &&
        textOf(node.arguments[0]) === null
      )
        uses.computedLookup = true;
    },
  });
  for (const [id, tweens] of uses.tweens) {
    const starts = tweens.find(({ method }) => method.startsWith("from"));
    if (starts && tweens.some((item) => item.global && item.end > starts.end))
      uses.refusals.set(id, LATE_SET);
  }
  return uses;
}

/** Why a script stops any of these ids from being given to a second element. */
export function scriptRefusal(
  uses: ScriptUses,
  ids: Iterable<string>,
): string | undefined {
  for (const id of ids) {
    const refusal = uses.refusals.get(id);
    if (refusal) return refusal;
    if (
      (uses.computedLookup && uses.words.has(id)) ||
      uses.prefixes.some((prefix) => id.startsWith(prefix))
    )
      return FOUND_BY_ID;
  }
}

export interface PieceTweens {
  tweens: readonly TweenUse[];
  /** The tween's target for the new piece. */
  target(selector: string): string;
  /** Seconds the piece plays later than the content it was cut from. */
  shift: number;
}

/** Adds each piece's copies of its tweens. Every line already in the script stays as it was. */
export function tweenEdits(
  { timelineVar, hasDefaults }: ScriptUses,
  pieces: readonly PieceTweens[],
) {
  const edits: { start: number; end: number; text: string }[] = [];
  const quote = (text: string) => JSON.stringify(text).replaceAll("</", "<\\/");
  for (const { tweens, target, shift } of pieces) {
    const clocks = new Map<string, TweenUse[]>();
    for (const tween of tweens) {
      const { nested, block } = tween.clock;
      const key = nested ? `nested at ${tween.end}` : `main in ${block.end}`;
      const list = clocks.get(key);
      if (list) list.push(tween);
      else clocks.set(key, [tween]);
    }
    const call = (tween: TweenUse, position?: string) =>
      `.${tween.method}(${[quote(target(tween.selector)), ...tween.values, ...(position === undefined ? [] : [position])].join(", ")})`;
    for (const group of clocks.values()) {
      const { nested, block, offset } = group[0]!.clock;
      const moved = seconds(offset + shift);
      const inPlace = !nested && !moved;
      for (const tween of group)
        if (tween.global || inPlace)
          edits.push({
            start: tween.end,
            end: tween.end,
            text: `\n${tween.indent}${tween.global ? "gsap" : timelineVar}${call(tween, tween.global ? undefined : tween.positionText)};`,
          });
      const timed = group.filter(({ global }) => !global);
      if (inPlace || !timed.length) continue;
      const lines = timed.every(({ position }) => position + moved >= 0)
        ? timed.map(
            (tween) =>
              `${timelineVar}${call(tween, String(seconds(tween.position + moved)))};`,
          )
        : [
            `${timelineVar}.add(`,
            `  gsap`,
            `    .timeline({ paused: true${hasDefaults ? `, defaults: ${timelineVar}.vars.defaults` : ""} })`,
            ...timed.map(
              (tween) => `    ${call(tween, String(tween.position))}`,
            ),
            `    .addLabel("end")`,
            `    .tweenFromTo(${-moved}, "end"),`,
            "  0,",
            ");",
          ];
      edits.push({
        start: block.end,
        end: block.end,
        text: lines.map((line) => `\n${block.indent}${line}`).join(""),
      });
    }
  }
  return edits;
}

const SCENE_GLOBALS = new Set([
  "Array",
  "Infinity",
  "JSON",
  "Math",
  "NaN",
  "Number",
  "Object",
  "String",
  "console",
  "document",
  "gsap",
  "isNaN",
  "parseFloat",
  "parseInt",
  "undefined",
  "window",
]);
const DOCUMENT_LOOKUPS = new Set([
  "getElementById",
  "querySelector",
  "querySelectorAll",
]);
const LEAVES_ELEMENT =
  /^(?:parentElement|parentNode|closest|ownerDocument|getRootNode|offsetParent|(?:next|previous)(?:Element)?Sibling|random)$/;

/** Every name a script declares, at any depth. */
function declaredNames(ast: Program) {
  const names = new Set<string>();
  const declare = (pattern: AnyNode | null | undefined): void => {
    if (!pattern) return;
    if (pattern.type === "Identifier") names.add(pattern.name);
    else if (pattern.type === "ObjectPattern")
      for (const property of pattern.properties)
        declare(property.type === "Property" ? property.value : property);
    else if (pattern.type === "ArrayPattern") pattern.elements.forEach(declare);
    else if (pattern.type === "AssignmentPattern") declare(pattern.left);
    else if (pattern.type === "RestElement") declare(pattern.argument);
  };
  ancestor(ast, {
    VariableDeclarator: ({ id }) => declare(id),
    Function(node) {
      declare(node.id);
      node.params.forEach(declare);
    },
    Class: ({ id }) => declare(id),
    CatchClause: ({ param }) => declare(param),
  });
  return names;
}

/**
 * A scene's own script for a second copy of the scene: its lookups find the copy's elements and its
 * timeline registers under the copy's name. Null unless everything it touches is inside the scene.
 */
export function sceneScript<
  Renames extends {
    ids: ReadonlyMap<string, string>;
    scene: { from: string; to: string } | null;
  },
>(
  code: string,
  renames: Renames,
  renamed: (selector: string, renames: Renames) => string,
): string | null {
  const parsed = parseGsapScriptAcornForWrite(code);
  if (!parsed || !renames.scene) return null;
  const ast = parsed.ast as Program;
  const { ids, scene } = renames;
  const names = declaredNames(ast);
  const bound = constants(ast);
  const edits: { start: number; end: number; text: string }[] = [];
  let contained = true;
  const write = (node: AnyNode, text: string) => {
    if (textOf(node) !== text)
      edits.push({
        start: node.start,
        end: node.end,
        text: JSON.stringify(text),
      });
  };
  /** Points a selector at the copy when each of its members starts from something inside the scene. */
  const point = (node: AnyNode) => {
    const selector = textOf(node)!;
    const starts = selector.split(",").every((member) => {
      const [first] = member.trim().split(/[\s>+~]/);
      return (
        selectorIdTokens(first!).some((id) => ids.has(id)) ||
        (first!.startsWith("[data-composition-id=") &&
          first!.includes(scene.from))
      );
    });
    if (!starts) contained = false;
    write(node, renamed(selector, renames));
  };
  const inScene: (node: AnyNode, parents: readonly AnyNode[]) => boolean = (
    node,
    parents,
  ) => {
    if (node.type !== "Identifier") return true;
    if (names.has(node.name)) return true;
    if (!SCENE_GLOBALS.has(node.name)) return false;
    const parent = parents.at(-2);
    const property =
      parent?.type === "MemberExpression" && parent.object === node
        ? propertyName(parent)
        : null;
    if (node.name === "window")
      return property === "__timelines" || property === "gsap";
    if (node.name === "gsap")
      return (
        parent?.type !== "MemberExpression" ||
        property === "timeline" ||
        TWEEN_METHODS.has(property ?? "")
      );
    if (node.name !== "document") return true;
    const call = parents.at(-3);
    return (
      !!property &&
      DOCUMENT_LOOKUPS.has(property) &&
      call?.type === "CallExpression" &&
      call.callee === parent &&
      textOf(call.arguments[0]) !== null
    );
  };
  ancestor(ast, {
    Identifier(node, _state, ancestors) {
      if (!inScene(node, ancestors as AnyNode[])) contained = false;
    },
    ThisExpression() {
      contained = false;
    },
    ImportExpression() {
      contained = false;
    },
    Literal(node) {
      if (typeof node.value === "string" && node.value.includes("random("))
        contained = false;
    },
    MemberExpression(node) {
      const property = propertyName(node);
      if (property === null ? false : LEAVES_ELEMENT.test(property))
        contained = false;
      if (!/__timelines$/.test(code.slice(node.object.start, node.object.end)))
        return;
      if (property !== scene.from) contained = false;
      else if (node.computed) write(node.property, scene.to);
      else
        edits.push({
          start: node.object.end,
          end: node.end,
          text: `[${JSON.stringify(scene.to)}]`,
        });
    },
    CallExpression(node) {
      const method = nameOf(node);
      const [target] = node.arguments;
      if (method === null || !target) return;
      const text = textOf(target);
      const onDocument =
        node.callee.type === "MemberExpression" &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === "document";
      if (method === "getElementById") {
        const id = text === null ? undefined : ids.get(text);
        if (id === undefined) contained = false;
        else write(target, id);
      } else if (onDocument && text !== null) point(target);
      else if (TWEEN_METHODS.has(method)) {
        if (text !== null) point(target);
        else if (
          target.type === "ArrayExpression" ||
          (target.type === "Identifier" &&
            textOf(bound.get(target.name) ?? undefined) !== null)
        )
          contained = false;
      }
    },
  });
  if (!contained) return null;
  let text = code;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  // A page's scripts share their top-level names, and the copy declares the same ones.
  return ast.body.some(({ type }) => /Declaration$/.test(type))
    ? `\n(() => {${text}})();\n`
    : text;
}
