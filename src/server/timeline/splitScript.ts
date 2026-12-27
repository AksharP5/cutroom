import {
  escapeCssIdentifier,
  selectorIdTokens,
} from "@hyperframes/core/compiler/selector-id-tokens";
import { parseGsapScriptAcornForWrite } from "@hyperframes/parsers/gsap-parser-acorn";
import type {
  AnyNode,
  CallExpression,
  ArrowFunctionExpression,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  Literal,
  ObjectExpression,
  Pattern,
  Program,
  Statement,
} from "acorn";
import { fullAncestor, recursive } from "acorn-walk";

/**
 * The scripts Cutroom can follow whole. Every statement is one of a few plain shapes, so nothing the
 * script does to the page goes unread: a timeline, constants, element lookups, tween calls written
 * straight on the timeline, and the timeline's registration.
 */
export interface PlainScript {
  timelineVar: string | null;
  /** What the timeline's defaults set: nothing, only a duration and ease, or something a copy could take differently. */
  defaults: "none" | "plain" | "other";
  /** The compositions the timeline is registered for. */
  registered: { name: string; start: number; end: number }[];
  tweens: ScriptTween[];
  labels: ScriptLabel[];
  /** Each selector the script finds elements by. */
  lookups: ScriptLookup[];
  /** Whether it runs inside a function, so its names stay out of the page's other scripts. */
  scoped: boolean;
  /** Where the statements end, and the indent they are written at. */
  end: number;
  indent: string;
}

export interface ScriptLookup {
  selector: string;
  /** Where the string is written, and whether it is an ID on its own. */
  start: number;
  end: number;
  byId: boolean;
  /** The tween written straight on this selector, or null when the script keeps or lists what it finds. */
  tween: ScriptTween | null;
}

/** A name the script gives a point in the timeline. */
interface ScriptLabel {
  name: string;
  place: Place;
  /** How many of the script's tweens are written before it. */
  after: number;
}

/** A start as GSAP reads it: a number, words such as "<" or "+=1", null for none given, or undefined for what only runs. */
type Place = number | string | null | undefined;

export interface ScriptTween {
  method: string;
  /** The values as written, or null when they are more than plain numbers and text. */
  values: string[] | null;
  /** Null when the start depends on another tween. */
  position: number | null;
  positionText: string;
  place: Place;
  /** Where its start is written, when that is a plain number or counts from a label. */
  placeAt: Span | null;
  /**
   * In a script with loops or functions, the numbers and label starts written in the page that its
   * start moves with, second for second, and that set nothing else.
   */
  movable: Literal[];
  /** The earliest it can start, when `place` is only known as the page runs. */
  least: number | null;
  /** Whether a loop makes one for each element it finds. */
  together: boolean;
  /** The selectors it finds what it moves by. */
  targets: readonly string[];
  /** Seconds it waits after its start, NaN when Cutroom can't tell. */
  delay: number;
  /** How long it runs, repeats included. */
  length: number;
  /** What it moves, such as "x" or "opacity". */
  properties: string[];
  /** A `gsap.set`, which runs as the page loads. */
  global: boolean;
  clock: Clock;
}

export interface Span {
  start: number;
  end: number;
}

/**
 * Tweens that share a clock. The author's play at their own positions. Cutroom writes the ones that
 * would start before 0 in a timeline of their own, `offset` seconds from the main one.
 */
interface Clock {
  offset: number;
  nested: boolean;
  /** Where the second it starts from is written. */
  fromAt: Span | null;
}

const AUTHORED: Clock = { offset: 0, nested: false, fromAt: null };

const TWEEN_METHODS = new Set(["to", "from", "fromTo", "set"]);
const FIXED_MATH = new Set([
  ..."PI E abs acos asin atan atan2 ceil cos exp floor hypot log max min pow round sign sin sqrt tan trunc".split(
    " ",
  ),
]);
const TIMING = new Set(
  "duration ease repeat repeatDelay yoyo immediateRender".split(" "),
);
/** What a copied tween may set. Each reads only the element it is on. */
const PLAIN_VALUES = new Set(
  (
    [...TIMING].join(" ") +
    " " +
    "x y z xPercent yPercent scale scaleX scaleY rotate rotation rotationX rotationY rotationZ skewX skewY " +
    "transform transformOrigin transformPerspective perspective opacity filter " +
    "width height minWidth minHeight maxWidth maxHeight left top right bottom inset zIndex clipPath objectPosition " +
    "margin marginTop marginRight marginBottom marginLeft padding paddingTop paddingRight paddingBottom paddingLeft " +
    "color background backgroundColor backgroundPosition backgroundSize boxShadow textShadow borderRadius borderColor " +
    "borderWidth outlineColor outlineWidth fontSize fontWeight letterSpacing lineHeight fill stroke strokeWidth " +
    "strokeDasharray strokeDashoffset fillOpacity strokeOpacity"
  ).split(" "),
);

export const seconds = (value: number) => Number(value.toFixed(6)) + 0;
/** Rounded down, so a tween that starts on a frame never waits for the next one. */
export const secondsBefore = (value: number) =>
  Math.floor(value * 1e6 + 1e-3) / 1e6;

/** The label a start counts from and the seconds after it, as in "intro+=0.5", or null for any other start. */
export function labelStart(place: Place) {
  const [, name, sign, amount] =
    /^([^<>+=-][^=]*?)(?:([+-])=(\d*\.?\d+))?$/.exec(String(place ?? "")) ?? [];
  return typeof place !== "string" || !name || !isNaN(Number(name))
    ? null
    : { name, offset: Number(amount ?? 0) * (sign === "-" ? -1 : 1) };
}

/** The text of a string written whole, as a quoted string or a template without values. */
const textOf = (node: AnyNode | undefined): string | null =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && !node.expressions.length
      ? (node.quasis[0]!.value.cooked ?? null)
      : null;

const isName = (node: AnyNode | undefined, name: string) =>
  node?.type === "Identifier" && node.name === name;

const nameOf = (node: AnyNode): string | null => {
  if (node.type === "MemberExpression")
    return node.computed
      ? textOf(node.property)
      : node.property.type === "Identifier"
        ? node.property.name
        : null;
  if (node.type !== "Property" || node.computed) return null;
  if (node.key.type === "Identifier") return node.key.name;
  return node.key.type === "Literal" ? String(node.key.value) : null;
};

const isMember = (node: AnyNode, object: string, name: string) =>
  node.type === "MemberExpression" &&
  isName(node.object, object) &&
  nameOf(node) === name;

/** The calls of a chain such as `tl.set(…).to(…)`, first to last, and what the chain starts from. */
function chainOf(node: Expression) {
  const calls: CallExpression[] = [];
  let root: AnyNode = node;
  while (
    root.type === "CallExpression" &&
    root.callee.type === "MemberExpression" &&
    !isMember(root.callee, "gsap", "timeline")
  ) {
    calls.unshift(root);
    root = root.callee.object;
  }
  return { root, calls };
}

/** Each name a script binds, all of them once and for good. */
type Binding =
  | { kind: "constant"; value: number | string }
  | { kind: "value"; node: AnyNode; scope: Scope }
  | { kind: "index" }
  | { kind: "function"; node: FunctionNode; scope: Scope }
  | { kind: "elements"; selectors: readonly string[] }
  | { kind: "data" }
  | { kind: "timeline" };

type FunctionNode =
  FunctionDeclaration | FunctionExpression | ArrowFunctionExpression;

interface Scope {
  names: Map<string, Binding>;
  up: Scope | null;
}

const isFunction = (node: AnyNode | null | undefined): node is FunctionNode =>
  node?.type === "FunctionDeclaration" ||
  node?.type === "FunctionExpression" ||
  node?.type === "ArrowFunctionExpression";

/** How many statements a script's loops may come to. */
const MOST_STEPS = 5000;

const indentAt = (code: string, at: number) =>
  /^[\t ]*/.exec(code.slice(code.lastIndexOf("\n", at - 1) + 1))![0];

/** Where the statements end: after the last one and any comment on its line. */
function listEnd(last: Statement, code: string) {
  const [tail] = /^[^\n]*/.exec(code.slice(last.end))!;
  return /^\s*(?:\/\/.*|(?:\/\*(?:(?!\*\/).)*\*\/\s*)*)$/.test(tail)
    ? last.end + tail.trimEnd().length
    : last.end;
}

/** A timeline Cutroom writes to play some of a piece's animation from partway in. */
const nestedTimeline = (
  timelineVar: string,
  indent: string,
  defaults: boolean,
  calls: readonly string[],
  from: string,
) =>
  [
    `${timelineVar}.add(`,
    "  gsap",
    `    .timeline({ paused: true${defaults ? `, defaults: ${timelineVar}.vars.defaults` : ""} })`,
    ...calls.map((call) => `    ${call}`),
    '    .addLabel("end")',
    `    .tweenFromTo(${from}, "end"),`,
    "  0,",
    ");",
  ].join(`\n${indent}`);

/** The calls of a statement that is exactly a timeline Cutroom wrote, and the second it starts from. */
function readNested(statement: Statement, timelineVar: string, code: string) {
  if (statement.type !== "ExpressionStatement") return null;
  const { root, calls } = chainOf(statement.expression);
  const [add] = calls;
  if (!isName(root, timelineVar) || nameOf(add!.callee) !== "add") return null;
  const [content] = add!.arguments;
  if (content?.type !== "CallExpression") return null;
  const inner = chainOf(content);
  const from = inner.calls.at(-1)!;
  if (!inner.calls.length || !from.arguments[0]) return null;
  const tweens = inner.calls.slice(0, -2);
  const written = (defaults: boolean) =>
    nestedTimeline(
      timelineVar,
      indentAt(code, statement.start),
      defaults,
      tweens.map((call) =>
        code
          .slice((call.callee as { object: AnyNode }).object.end, call.end)
          .trim(),
      ),
      code.slice(from.arguments[0]!.start, from.arguments[0]!.end),
    );
  const source = code.slice(statement.start, statement.end);
  const start = Number(
    code.slice(from.arguments[0].start, from.arguments[0].end),
  );
  return Number.isFinite(start) &&
    tweens.length &&
    (source === written(false) || source === written(true))
    ? {
        tweens,
        clock: {
          offset: -start,
          nested: true,
          fromAt: {
            start: from.arguments[0].start,
            end: from.arguments[0].end,
          },
        },
      }
    : null;
}

class Reader {
  private scope: Scope = { names: new Map(), up: null };
  private steps = 0;
  /** The numbers and text read since a start was begun, or null outside one. */
  private reading: Literal[] | null = null;
  /** What an element's place among others counts as while a start's earliest second is read. */
  private first = false;
  /** Whether what is followed now runs once for each element a selector finds. */
  private together = false;
  private depth = 0;
  /** Written numbers and text that set more than starts, so they can't change with one. */
  private readonly fixed = new Set<Literal>();
  /** What a tween that gives no duration lasts. */
  private duration = 0.5;
  private delay = 0;
  /** Where each label is, or null when that depends on a tween. */
  private readonly labels = new Map<string, number | null>();
  readonly script: PlainScript = {
    timelineVar: null,
    defaults: "none",
    registered: [],
    tweens: [],
    labels: [],
    lookups: [],
    scoped: false,
    end: 0,
    indent: "",
  };

  /** With `loops`, it also runs the loops and functions it can follow, tween by tween. */
  constructor(
    private readonly code: string,
    private readonly loops = false,
  ) {}

  private bind(name: string, binding: Binding) {
    if (
      this.scope.names.has(name) ||
      name === this.script.timelineVar ||
      ["gsap", "window", "document", "Math", "undefined", "Infinity"].includes(
        name,
      )
    )
      return false;
    this.scope.names.set(name, binding);
    return true;
  }

  private known(name: string): Binding | undefined {
    for (let scope: Scope | null = this.scope; scope; scope = scope.up) {
      const found = scope.names.get(name);
      if (found) return found;
    }
    return undefined;
  }

  private within<T>(scope: Scope, run: () => T): T {
    const outer = this.scope;
    this.scope = scope;
    try {
      return run();
    } finally {
      this.scope = outer;
    }
  }

  /** The code a name or a member of written data stands for, and where that code reads its own names. */
  private resolve(node: AnyNode): { node: AnyNode; scope: Scope } | null {
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      return known?.kind === "value"
        ? this.within(known.scope, () => this.resolve(known.node))
        : { node, scope: this.scope };
    }
    if (node.type !== "MemberExpression" || isName(node.object, "Math"))
      return { node, scope: this.scope };
    const from = this.resolve(node.object);
    const key = node.computed
      ? this.constant(node.property)
      : node.property.type === "Identifier"
        ? node.property.name
        : null;
    if (!from || key === null) return null;
    if (from.node.type === "ArrayExpression") {
      const item = from.node.elements[Number(key)];
      return item &&
        !from.node.elements.some((e) => e?.type === "SpreadElement")
        ? this.within(from.scope, () => this.resolve(item))
        : null;
    }
    if (
      from.node.type !== "ObjectExpression" ||
      from.node.properties.some(({ type }) => type === "SpreadElement")
    )
      return null;
    const found = from.node.properties.findLast(
      (property) => nameOf(property) === String(key),
    );
    return found?.type === "Property"
      ? this.within(from.scope, () => this.resolve(found.value))
      : null;
  }

  private note(literal: Literal) {
    if (this.reading) this.reading.push(literal);
    else this.fixed.add(literal);
  }

  /** What an expression comes to, following names, written data and fixed maths. */
  private worked(node: AnyNode): number | string | null {
    const found = this.resolve(node);
    if (!found) {
      const list =
        node.type === "MemberExpression" && nameOf(node) === "length"
          ? this.resolve(node.object)?.node
          : null;
      if (list?.type === "ArrayExpression") return list.elements.length;
      this.fix(node);
      return null;
    }
    if (found.node !== node)
      return this.within(found.scope, () => this.worked(found.node));
    if (node.type === "Literal") {
      if (typeof node.value !== "number" && typeof node.value !== "string")
        return null;
      this.note(node);
      return node.value;
    }
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      if (known?.kind === "index") return this.first ? 0 : null;
      return known?.kind === "constant" ? known.value : null;
    }
    if (node.type === "TemplateLiteral") {
      const parts = node.expressions.map((part) => this.worked(part));
      return parts.includes(null)
        ? null
        : node.quasis
            .map(
              ({ value }, index) => value.cooked + String(parts[index] ?? ""),
            )
            .join("");
    }
    if (node.type === "UnaryExpression") {
      const value = this.worked(node.argument);
      if (value === null) return null;
      if (node.operator === "-") return -value;
      return node.operator === "+" ? Number(value) : null;
    }
    if (node.type === "CallExpression") {
      const name = isMember(node.callee, "Math", nameOf(node.callee) ?? "")
        ? nameOf(node.callee)!
        : "";
      const values = node.arguments.map((part) => this.worked(part));
      const run: unknown = FIXED_MATH.has(name)
        ? Reflect.get(Math, name)
        : undefined;
      return typeof run === "function" && !values.includes(null)
        ? Number(run(...values))
        : null;
    }
    if (node.type !== "BinaryExpression") {
      this.fix(node);
      return null;
    }
    const left = this.worked(node.left);
    const right = this.worked(node.right);
    if (left === null || right === null) return null;
    if (node.operator === "+")
      return typeof left === "number" && typeof right === "number"
        ? left + right
        : `${left}${right}`;
    if (typeof left !== "number" || typeof right !== "number") return null;
    if (node.operator === "-") return left - right;
    if (node.operator === "*") return left * right;
    if (node.operator === "/") return left / right;
    return node.operator === "%" ? left % right : null;
  }

  /** The written numbers a sum goes up with, second for second. */
  private terms(node: AnyNode): Literal[] {
    const found = this.resolve(node);
    if (!found) return [];
    if (found.node !== node)
      return this.within(found.scope, () => this.terms(found.node));
    if (node.type === "Literal") return [node];
    if (node.type !== "BinaryExpression") return [];
    if (node.operator === "+")
      return [...this.terms(node.left), ...this.terms(node.right)];
    return node.operator === "-" ? this.terms(node.left) : [];
  }

  /** Whether an expression can only come to a number. */
  private numeric(node: AnyNode): boolean {
    const found = this.resolve(node);
    if (!found) return false;
    if (found.node !== node)
      return this.within(found.scope, () => this.numeric(found.node));
    if (node.type === "Literal") return typeof node.value === "number";
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      return (
        known?.kind === "index" ||
        (known?.kind === "constant" && typeof known.value === "number")
      );
    }
    if (node.type === "BinaryExpression")
      return node.operator === "+"
        ? this.numeric(node.left) && this.numeric(node.right)
        : ["-", "*", "/", "%"].includes(node.operator);
    return node.type === "CallExpression" && this.inert(node);
  }

  /** Whether a start is never sooner than it is for the first element of its list. */
  private rises(node: AnyNode): boolean {
    const found = this.resolve(node);
    if (!found) return false;
    if (found.node !== node)
      return this.within(found.scope, () => this.rises(found.node));
    if (this.worked(node) !== null) return true;
    if (node.type === "Identifier")
      return this.known(node.name)?.kind === "index";
    if (node.type !== "BinaryExpression") return false;
    const right = this.worked(node.right);
    const left = this.worked(node.left);
    if (node.operator === "+")
      return this.rises(node.left) && this.rises(node.right);
    if (node.operator === "-") return right !== null && this.rises(node.left);
    if (node.operator === "*")
      return right === null
        ? Number(left ?? -1) >= 0 && this.rises(node.right)
        : Number(right) >= 0 && this.rises(node.left);
    return (
      node.operator === "/" && Number(right ?? -1) > 0 && this.rises(node.left)
    );
  }

  /** Keeps every written number an expression could read as it is, inside functions too. */
  private fix(node: AnyNode) {
    recursive(node, null, {
      Literal: (literal) => {
        this.fixed.add(literal);
      },
      Identifier: ({ name }) => {
        const known = this.known(name);
        if (known?.kind === "value")
          this.within(known.scope, () => this.fix(known.node));
      },
      MemberExpression: (member, _, follow) => {
        const found = this.resolve(member);
        if (found && found.node !== member) {
          this.within(found.scope, () => this.fix(found.node));
          return;
        }
        follow(member.object, null);
        if (member.computed) follow(member.property, null);
      },
    });
  }

  /** A number or text that is written out or worked out from ones that are. */
  private constant(node: AnyNode | undefined): number | string | null {
    if (!node) return null;
    if (this.loops) return this.worked(node);
    if (node.type === "Literal")
      return typeof node.value === "number" || typeof node.value === "string"
        ? node.value
        : null;
    if (node.type === "TemplateLiteral") return textOf(node);
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      return known?.kind === "constant" ? known.value : null;
    }
    if (node.type === "UnaryExpression" && node.operator === "-") {
      const value = this.constant(node.argument);
      return typeof value === "number" ? -value : null;
    }
    if (node.type !== "BinaryExpression") return null;
    const left = this.constant(node.left);
    const right = this.constant(node.right);
    if (typeof left !== "number" || typeof right !== "number") return null;
    if (node.operator === "+") return left + right;
    if (node.operator === "-") return left - right;
    if (node.operator === "*") return left * right;
    return node.operator === "/" ? left / right : null;
  }

  /** Whether reading a value can do nothing to the page: no call, function or name from elsewhere. */
  private inert(node: AnyNode | null): boolean {
    const inert = (child: AnyNode | null) => this.inert(child);
    switch (node?.type) {
      case undefined:
      case "Literal":
        return true;
      case "Identifier":
        return (
          ["undefined", "Infinity"].includes(node.name) ||
          ["constant", "data", "value", "index"].includes(
            this.known(node.name)?.kind ?? "",
          )
        );
      case "TemplateLiteral":
        return node.expressions.every(inert);
      case "UnaryExpression":
        return node.operator !== "delete" && inert(node.argument);
      case "BinaryExpression":
      case "LogicalExpression":
        return inert(node.left) && inert(node.right);
      case "ConditionalExpression":
        return (
          inert(node.test) && inert(node.consequent) && inert(node.alternate)
        );
      case "ArrayExpression":
        return node.elements.every(inert);
      case "SpreadElement":
        return inert(node.argument);
      case "ObjectExpression":
        return node.properties.every((property) =>
          property.type === "SpreadElement"
            ? inert(property)
            : property.kind === "init" &&
              nameOf(property) !== null &&
              nameOf(property) !== "__proto__" &&
              inert(property.value),
        );
      case "MemberExpression":
        return isName(node.object, "Math")
          ? FIXED_MATH.has(nameOf(node) ?? "")
          : inert(node.object) && (!node.computed || inert(node.property));
      case "CallExpression":
        return (
          node.callee.type === "MemberExpression" &&
          isName(node.callee.object, "Math") &&
          inert(node.callee) &&
          node.arguments.every(inert)
        );
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return this.loops && this.works(node);
      default:
        return false;
    }
  }

  /** Whether a function only works out a value, as `(i) => i * 10` does. */
  private works({ params, body, async, generator }: FunctionNode): boolean {
    const [only] = body.type === "BlockStatement" ? body.body : [];
    const result =
      body.type !== "BlockStatement"
        ? body
        : body.body.length === 1 && only?.type === "ReturnStatement"
          ? only.argument
          : null;
    return (
      !!result &&
      !async &&
      !generator &&
      this.within(
        { names: new Map(), up: this.scope },
        () =>
          params.every(
            (param) =>
              param.type === "Identifier" &&
              this.bind(param.name, { kind: "data" }),
          ) && this.inert(result),
      )
    );
  }

  /** A tween's values as written, or null unless each is a plain number or text for a known property. */
  private plainValues(vars: ObjectExpression): string | null {
    const plain = vars.properties.every((property) => {
      const name = nameOf(property);
      if (property.type !== "Property" || !name || !PLAIN_VALUES.has(name))
        return false;
      if (
        property.value.type === "Literal" &&
        typeof property.value.value === "boolean"
      )
        return true;
      const value = this.constant(property.value);
      if (name === "repeat" && !(typeof value === "number" && value >= 0))
        return false;
      return value !== null && !/random\(|url\(|var\(/i.test(String(value));
    });
    return plain ? this.code.slice(vars.start, vars.end) : null;
  }

  private look(
    node: AnyNode,
    selector: string,
    byId: boolean,
    tween: ScriptTween | null = null,
  ) {
    this.script.lookups.push({
      selector,
      start: node.start,
      end: node.end,
      byId,
      tween,
    });
    return true;
  }

  private text(node: AnyNode | undefined): string | null {
    if (!this.loops) return textOf(node);
    const value = node && this.inert(node) ? this.worked(node) : null;
    return typeof value === "string" ? value : null;
  }

  /** The selector of `document.getElementById("x")` and its like, or null for anything else. */
  private lookup(node: AnyNode): string | null {
    if (node.type !== "CallExpression" || node.arguments.length !== 1)
      return null;
    const [target] = node.arguments;
    const text = this.text(target);
    if (text === null) return null;
    if (this.loops) {
      const { callee } = node;
      const inside =
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier"
          ? this.known(callee.object.name)
          : undefined;
      if (
        inside?.kind === "elements" &&
        /^querySelector(?:All)?$/.test(nameOf(callee) ?? "") &&
        ![text, ...inside.selectors].some((selector) => selector.includes(","))
      )
        return inside.selectors.map((selector) => `${selector} ${text}`).join();
      if (
        callee.type === "MemberExpression" &&
        isMember(callee.object, "gsap", "utils") &&
        nameOf(callee) === "toArray"
      )
        return text;
    }
    const byId = isMember(node.callee, "document", "getElementById");
    if (
      !byId &&
      !isMember(node.callee, "document", "querySelector") &&
      !isMember(node.callee, "document", "querySelectorAll")
    )
      return null;
    const selector = byId ? `#${escapeCssIdentifier(text)}` : text;
    this.look(target!, selector, byId);
    return selector;
  }

  /** The selectors of what a tween moves, or null when it could be anything. */
  private target(
    node: AnyNode | null | undefined,
    tween: ScriptTween | null,
  ): readonly string[] | null {
    if (!node) return null;
    const text = this.text(node);
    if (text !== null) {
      this.look(node, text, false, tween);
      return [text];
    }
    if (this.loops) {
      const found = this.resolve(node);
      if (found && found.node !== node)
        return this.within(found.scope, () => this.target(found.node, tween));
      if (
        node.type === "MemberExpression" &&
        node.computed &&
        this.inert(node.property)
      )
        return this.target(node.object, tween);
    }
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      return known?.kind === "elements" ? known.selectors : null;
    }
    if (node.type === "ObjectExpression")
      return node.properties.length ? null : [];
    if (node.type === "ArrayExpression") {
      const lists = node.elements.map((element) => this.target(element, null));
      return lists.includes(null) ? null : lists.flatMap((list) => list!);
    }
    const selector = this.lookup(node);
    return selector === null ? null : [selector];
  }

  /** Seconds into the timeline, or null when they depend on a tween. GSAP adds a label it doesn't know at the end. */
  private secondsAt(place: Place): number | null {
    if (typeof place === "number") return place >= 0 ? place : null;
    const start = labelStart(place);
    if (!start) return null;
    const from = this.labels.get(start.name) ?? null;
    this.labels.set(start.name, from);
    const at = from === null ? -1 : seconds(from + start.offset);
    return at >= 0 ? at : null;
  }

  /** A start, or false when Cutroom can't follow what giving it does. */
  private placeOf(node: AnyNode | undefined): Place | false {
    if (!node) return null;
    if (!this.inert(node)) return false;
    const place =
      (this.loops ? this.worked(node) : this.constant(node)) ?? undefined;
    if (typeof place !== "string" || /^[<>+-]/.test(place)) return place;
    const start = labelStart(place);
    return start ? !(start.name in {}) && place : !place.includes("=") && place;
  }

  private label(call: CallExpression): boolean {
    const [text, position, ...extra] = call.arguments;
    const name = this.constant(text);
    const place = this.placeOf(position);
    if (
      extra.length ||
      place === false ||
      typeof name !== "string" ||
      this.placeOf(text) === false ||
      labelStart(name)?.name !== name
    )
      return false;
    this.labels.set(name, this.secondsAt(place));
    this.script.labels.push({ name, place, after: this.script.tweens.length });
    return true;
  }

  private tween(call: CallExpression, clock: Clock, global: boolean): boolean {
    const method = nameOf(call.callee);
    if (!method || !TWEEN_METHODS.has(method)) return false;
    const [target, ...rest] = call.arguments;
    const objects = rest.slice(0, method === "fromTo" ? 2 : 1);
    const [position, ...extra] = rest.slice(objects.length);
    this.reading = [];
    const place = this.placeOf(position);
    const read = this.reading;
    this.reading = null;
    if (
      extra.length ||
      place === false ||
      (global && position) ||
      !objects.length ||
      !objects.every(
        (vars) => vars.type === "ObjectExpression" && this.inert(vars),
      )
    )
      return false;
    const values = objects.map((vars) =>
      this.plainValues(vars as ObjectExpression),
    );
    /** A number that differs between the elements of a list. */
    const counted =
      this.loops && place === undefined && this.numeric(position!);
    const at = this.secondsAt(place);
    const labelled = labelStart(place) !== null;
    let movable: Literal[] = [];
    let least: number | null = null;
    if (this.loops) {
      // Elements followed together start in turn, so nothing can count from where one of them ends.
      if (
        this.together &&
        !global &&
        !labelled &&
        !counted &&
        typeof place !== "number"
      )
        return false;
      for (const vars of objects) this.fix(vars);
      if (position && (counted || typeof place === "number"))
        movable = this.terms(position);
      if (labelled) {
        const written = this.resolve(position!)?.node;
        if (written?.type === "Literal") movable = [written];
      }
      movable = movable.filter(
        (term) => movable.indexOf(term) === movable.lastIndexOf(term),
      );
      for (const literal of read)
        if (!movable.includes(literal)) this.fixed.add(literal);
      this.reading = [];
      if (counted && this.rises(position!)) {
        this.first = true;
        least = Number(this.worked(position!) ?? NaN);
        this.first = false;
      }
      this.reading = null;
    }
    const timing = (name: string, unread = 0) => {
      for (const vars of objects)
        for (const property of (vars as ObjectExpression).properties)
          if (nameOf(property) === name && property.type === "Property")
            return Number(this.constant(property.value) ?? unread);
    };
    const repeat = timing("repeat") ?? 0;
    const duration =
      method === "set" ? 0 : (timing("duration") ?? this.duration);
    const tween: ScriptTween = {
      method,
      values:
        this.together || values.includes(null) ? null : (values as string[]),
      position: global ? 0 : at,
      positionText: labelled
        ? String(at)
        : position
          ? this.code.slice(position.start, position.end)
          : "",
      place: counted ? NaN : place,
      placeAt:
        position?.type === "Literal" && (typeof place === "number" || labelled)
          ? { start: position.start, end: position.end }
          : null,
      movable,
      least,
      together: this.together,
      targets: [],
      delay: timing("delay", NaN) ?? this.delay,
      length: duration * (repeat + 1) + (timing("repeatDelay") ?? 0) * repeat,
      properties: objects.flatMap((vars) =>
        (vars as ObjectExpression).properties.flatMap((property) => {
          const name = nameOf(property);
          return name && !TIMING.has(name) ? [name] : [];
        }),
      ),
      global,
      clock,
    };
    this.script.tweens.push(tween);
    const targets = this.target(target, tween);
    if (targets) tween.targets = targets;
    return !!targets;
  }

  private timeline(node: AnyNode): boolean {
    if (
      node.type !== "CallExpression" ||
      !isMember(node.callee, "gsap", "timeline") ||
      node.arguments.length > 1
    )
      return false;
    const [options] = node.arguments;
    if (!options) return true;
    if (options.type !== "ObjectExpression") return false;
    if (this.loops) this.fix(options);
    return options.properties.every((property) => {
      if (property.type !== "Property" || !this.inert(property.value))
        return false;
      const name = nameOf(property);
      if (name === "paused") return property.value.type === "Literal";
      if (name !== "defaults" || property.value.type !== "ObjectExpression")
        return false;
      this.script.defaults =
        this.plainValues(property.value) !== null &&
        property.value.properties.every((item) =>
          ["duration", "ease"].includes(nameOf(item)!),
        )
          ? "plain"
          : "other";
      for (const item of property.value.properties)
        if (item.type === "Property") {
          const name = nameOf(item);
          if (name === "duration")
            this.duration = Number(this.constant(item.value) ?? 0);
          if (name === "delay")
            this.delay = Number(this.constant(item.value) ?? NaN);
        }
      return true;
    });
  }

  private expression(node: Expression, statement: Statement): boolean {
    if (node.type === "AssignmentExpression") {
      const { operator, right } = node;
      const left: AnyNode = node.left;
      if (isMember(left, "window", "__timelines"))
        return (
          (operator === "=" || operator === "||=") &&
          /^(?:window\.__timelines\s*\|\|\s*)?\{\s*\}$/.test(
            this.code.slice(right.start, right.end),
          )
        );
      const name = left.type === "MemberExpression" ? nameOf(left) : null;
      if (
        operator !== "=" ||
        left.type !== "MemberExpression" ||
        !isMember(left.object, "window", "__timelines") ||
        name === null ||
        right.type !== "Identifier" ||
        this.known(right.name)?.kind !== "timeline"
      )
        return false;
      this.script.registered.push({
        name,
        start: left.object.end,
        end: left.end,
      });
      return true;
    }
    if (node.type !== "CallExpression") return false;
    const { timelineVar } = this.script;
    if (this.loops && node.callee.type === "Identifier") {
      const known = this.known(node.callee.name);
      return (
        known?.kind === "function" &&
        this.run(
          known.node,
          known.scope,
          node.arguments.map((argument) => this.passed(argument)),
        )
      );
    }
    if (
      this.loops &&
      node.callee.type === "MemberExpression" &&
      nameOf(node.callee) === "forEach"
    ) {
      const [each] = node.arguments;
      const { scope } = this;
      return (
        node.arguments.length === 1 &&
        isFunction(each) &&
        this.each(node.callee.object, (item, index) =>
          this.run(each, scope, [item, index]),
        )
      );
    }
    const { root, calls } = chainOf(node);
    if (isName(root, "gsap"))
      return calls.length === 1 && nameOf(calls[0]!.callee) === "set"
        ? this.tween(calls[0]!, AUTHORED, true)
        : false;
    if (!timelineVar || !isName(root, timelineVar) || !calls.length)
      return false;
    const nested = readNested(statement, timelineVar, this.code);
    const clock = nested?.clock ?? AUTHORED;
    return (nested?.tweens ?? calls).every((call) =>
      !nested && /^add(?:Label)?$/.test(nameOf(call.callee) ?? "")
        ? this.label(call)
        : this.tween(call, clock, false),
    );
  }

  /** What a value given to a function or taken from a list is bound to, or null when it can't be followed. */
  private passed(node: AnyNode | null): Binding | null {
    if (!node) return null;
    if (isFunction(node)) return { kind: "function", node, scope: this.scope };
    if (node.type === "Identifier") {
      const known = this.known(node.name);
      if (known && known.kind !== "timeline") return known;
    }
    const found = this.lookup(node);
    if (found !== null) return { kind: "elements", selectors: [found] };
    return this.inert(node) ? { kind: "value", node, scope: this.scope } : null;
  }

  /** Binds a parameter's names, or a declared item's. What isn't given takes the default written for it. */
  private bindTo(
    pattern: Pattern,
    binding: Binding | null | undefined,
  ): boolean {
    if (pattern.type === "AssignmentPattern")
      return this.bindTo(
        pattern.left,
        binding === undefined ? this.passed(pattern.right) : binding,
      );
    if (!binding) return false;
    if (pattern.type === "Identifier") return this.bind(pattern.name, binding);
    if (binding.kind !== "value") return false;
    const from = this.within(binding.scope, () => this.resolve(binding.node));
    if (!from) return false;
    const member = (key: string | number) =>
      this.within(from.scope, () => {
        const { node } = from;
        const found =
          node.type === "ArrayExpression"
            ? node.elements[Number(key)]
            : node.type === "ObjectExpression" &&
                !node.properties.some(({ type }) => type === "SpreadElement")
              ? node.properties.findLast(
                  (property) => nameOf(property) === String(key),
                )
              : null;
        if (found === undefined) return undefined;
        return this.passed(found?.type === "Property" ? found.value : found);
      });
    if (pattern.type === "ArrayPattern")
      return pattern.elements.every(
        (element, index) => !element || this.bindTo(element, member(index)),
      );
    return (
      pattern.type === "ObjectPattern" &&
      pattern.properties.every(
        (property) =>
          property.type === "Property" &&
          nameOf(property) !== null &&
          this.bindTo(property.value, member(nameOf(property)!)),
      )
    );
  }

  /** Runs a function whose statements can all be followed. */
  private run(
    { params, body, async, generator }: FunctionNode,
    scope: Scope,
    values: (Binding | null)[],
  ): boolean {
    if (async || generator || this.depth > 20 || ++this.steps > MOST_STEPS)
      return false;
    this.depth++;
    const followed = this.within(
      { names: new Map(), up: scope },
      () =>
        params.every((param, index) => this.bindTo(param, values[index])) &&
        (body.type === "BlockStatement"
          ? this.block(body.body)
          : this.expression(body, {
              type: "ExpressionStatement",
              expression: body,
              start: body.start,
              end: body.end,
            })),
    );
    this.depth--;
    return followed;
  }

  /** Runs a list's items one by one. Elements a selector finds are followed together, as Cutroom doesn't count them. */
  private each(
    list: AnyNode,
    run: (item: Binding | null, index: Binding) => boolean,
  ): boolean {
    const known =
      list.type === "Identifier" ? this.known(list.name) : undefined;
    const found = this.lookup(list);
    const selectors =
      found !== null
        ? [found]
        : known?.kind === "elements"
          ? known.selectors
          : null;
    if (selectors) {
      const outer = this.together;
      this.together = true;
      const followed = run({ kind: "elements", selectors }, { kind: "index" });
      this.together = outer;
      return followed;
    }
    const from = this.inert(list) ? this.resolve(list) : null;
    if (
      from?.node.type !== "ArrayExpression" ||
      from.node.elements.some((item) => !item || item.type === "SpreadElement")
    )
      return false;
    return from.node.elements.every((item, value) =>
      run(
        this.within(from.scope, () => this.passed(item)),
        { kind: "constant", value },
      ),
    );
  }

  private block(list: readonly Statement[]): boolean {
    return (
      list.every(
        (node) =>
          node.type !== "FunctionDeclaration" ||
          this.bind(node.id.name, {
            kind: "function",
            node,
            scope: this.scope,
          }),
      ) &&
      list.every(
        (node, index) =>
          node.type === "FunctionDeclaration" ||
          (node.type === "ReturnStatement" && index === list.length - 1
            ? !node.argument ||
              this.expression(node.argument, {
                type: "ExpressionStatement",
                expression: node.argument,
                start: node.start,
                end: node.end,
              })
            : this.statement(node)),
      )
    );
  }

  private inner(node: Statement): boolean {
    return this.within({ names: new Map(), up: this.scope }, () =>
      this.block(node.type === "BlockStatement" ? node.body : [node]),
    );
  }

  /** Follows `for (const item of list)` and `for (let i = 0; i < 5; i++)`. */
  private loop(node: Statement): boolean {
    if (node.type === "ForOfStatement") {
      const { left, right, body } = node;
      const [item, ...more] =
        left.type === "VariableDeclaration" ? left.declarations : [];
      return (
        !node.await &&
        !!item &&
        !more.length &&
        this.each(right, (value) =>
          this.within(
            { names: new Map(), up: this.scope },
            () => this.bindTo(item.id, value) && this.inner(body),
          ),
        )
      );
    }
    if (node.type !== "ForStatement") return false;
    const { init, test, update, body } = node;
    if (init?.type !== "VariableDeclaration" || init.declarations.length !== 1)
      return false;
    const [{ id, init: from }] = init.declarations as [
      (typeof init.declarations)[number],
    ];
    const by =
      update?.type === "UpdateExpression" && update.operator === "++"
        ? 1
        : update?.type === "AssignmentExpression" && update.operator === "+="
          ? this.constant(update.right)
          : null;
    const counted =
      update?.type === "UpdateExpression"
        ? update.argument
        : update?.type === "AssignmentExpression"
          ? update.left
          : null;
    let value = from && this.inert(from) ? this.constant(from) : null;
    if (
      id.type !== "Identifier" ||
      typeof value !== "number" ||
      typeof by !== "number" ||
      !(by > 0) ||
      !counted ||
      !isName(counted, id.name) ||
      test?.type !== "BinaryExpression" ||
      !isName(test.left, id.name) ||
      !["<", "<="].includes(test.operator) ||
      !this.inert(test.right)
    )
      return false;
    const until = this.constant(test.right);
    if (typeof until !== "number") return false;
    for (
      ;
      test.operator === "<" ? value < until : value <= until;
      value += by
    ) {
      const at = value;
      if (++this.steps > MOST_STEPS) return false;
      const followed = this.within(
        { names: new Map(), up: this.scope },
        () =>
          this.bind(id.name, { kind: "constant", value: at }) &&
          this.inner(body),
      );
      if (!followed) return false;
    }
    return true;
  }

  private statement(node: Statement): boolean {
    if (++this.steps > MOST_STEPS) return false;
    if (node.type === "EmptyStatement") return true;
    if (this.loops && node.type === "BlockStatement") return this.inner(node);
    if (this.loops && /^For/.test(node.type)) return this.loop(node);
    if (node.type === "ExpressionStatement")
      return this.expression(node.expression, node);
    if (node.type !== "VariableDeclaration") return false;
    return node.declarations.every(({ id, init }) => {
      if (id.type !== "Identifier" || !init) return false;
      if (this.timeline(init)) {
        if (this.script.timelineVar) return false;
        const bound = this.bind(id.name, { kind: "timeline" });
        this.script.timelineVar = id.name;
        return bound;
      }
      if (this.loops && isFunction(init))
        return this.bind(id.name, {
          kind: "function",
          node: init,
          scope: this.scope,
        });
      const found = this.lookup(init);
      if (found !== null)
        return this.bind(id.name, { kind: "elements", selectors: [found] });
      if (this.loops)
        return (
          this.inert(init) &&
          this.bind(id.name, { kind: "value", node: init, scope: this.scope })
        );
      const value = this.constant(init);
      return (
        this.inert(init) &&
        this.bind(
          id.name,
          value === null ? { kind: "data" } : { kind: "constant", value },
        )
      );
    });
  }

  read(ast: Program): PlainScript | null {
    let list = ast.body as Statement[];
    const [only] = list;
    const call =
      list.length === 1 && only?.type === "ExpressionStatement"
        ? only.expression
        : null;
    if (
      call?.type === "CallExpression" &&
      !call.arguments.length &&
      (call.callee.type === "FunctionExpression" ||
        call.callee.type === "ArrowFunctionExpression") &&
      !call.callee.params.length &&
      !call.callee.async &&
      !call.callee.generator &&
      call.callee.body.type === "BlockStatement"
    ) {
      list = call.callee.body.body;
      this.script.scoped = true;
    }
    const statements = list.filter(
      (node) =>
        !(
          node.type === "ExpressionStatement" && node.directive === "use strict"
        ),
    );
    const last = statements.at(-1);
    if (
      !last ||
      !(this.loops
        ? this.block(statements)
        : statements.every((node) => this.statement(node)))
    )
      return null;
    for (const tween of this.script.tweens)
      tween.movable = tween.movable.filter((term) => !this.fixed.has(term));
    this.script.end = listEnd(last, this.code);
    this.script.indent = indentAt(this.code, last.start);
    return this.script;
  }
}

const MEMO_SIZE = 32;

function reads(loops: boolean) {
  const memo = new Map<string, PlainScript | null>();
  return (code: string): PlainScript | null => {
    const known = memo.get(code);
    if (known !== undefined) return known;
    const parsed = parseGsapScriptAcornForWrite(code);
    const script =
      parsed && new Reader(code, loops).read(parsed.ast as Program);
    memo.set(code, script);
    if (memo.size > MEMO_SIZE) memo.delete(memo.keys().next().value!);
    return script;
  };
}

/** Reads a script, or gives null when any of it is more than Cutroom can follow. */
export const plainScript = reads(false);

/**
 * Reads a script that also has loops, functions and values worked out by functions, with one tween
 * for each time it makes one. Its tweens say what moves them, and can't be copied.
 */
export const loopScript = reads(true);

export interface PieceTweens {
  tweens: readonly { tween: ScriptTween; selector: string }[];
  /** Seconds the piece plays later than the content it was cut from. */
  shift: number;
}

const ADDS_STYLES =
  /\b(?:insertRule|adoptedStyleSheets|replaceSync|createElement|innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment)\b/;
const ANIMATES =
  /@(?:-webkit-)?keyframes\b|(?:^|[{;\s])animation(?:-name)?\s*:/i;

/** A string as the script writes it, with `workedOut` for each part only running it would tell. */
function writtenText(node: AnyNode, workedOut: string): string {
  if (node.type === "Literal") return String(node.value);
  if (node.type === "BinaryExpression" && node.operator === "+")
    return (
      writtenText(node.left, workedOut) + writtenText(node.right, workedOut)
    );
  return node.type === "TemplateLiteral"
    ? node.quasis.map(({ value }) => value.cooked ?? "").join(workedOut)
    : workedOut;
}

/**
 * The CSS a script adds to animate the page, with `workedOut` for each part it works out:
 * undefined for none, null when Cutroom can't tell which rules there are.
 */
export function scriptAnimationCss(
  code: string,
  workedOut: string,
): string | null | undefined {
  if (!ADDS_STYLES.test(code) || !ANIMATES.test(code)) return;
  const tree = parseGsapScriptAcornForWrite(code);
  if (!tree) return null;
  const sheets: string[] = [];
  let whole = true;
  fullAncestor(tree.ast, (node, _, ancestors) => {
    const joins = (item: AnyNode | undefined) =>
      item?.type === "TemplateLiteral" ||
      (item?.type === "BinaryExpression" && item.operator === "+");
    if (joins(ancestors.at(-2)) || !(joins(node) || node.type === "Literal"))
      return;
    const text = writtenText(node, workedOut);
    if (!ANIMATES.test(text)) return;
    const css = /<style\b[^>]*>([^]*?)<\/style/i.exec(text)?.[1] ?? text;
    if (css.includes("{") && css.split("{").length === css.split("}").length)
      sheets.push(css);
    else whole = false;
  });
  if (!whole) return null;
  return sheets.length ? sheets.join("\n") : undefined;
}

const quote = (text: string) => JSON.stringify(text).replaceAll("</", "<\\/");

/** A piece's copies of its tweens, in the order the script has them, for after its last statement. */
export function pieceScript(
  { timelineVar, defaults, indent }: PlainScript,
  { tweens, shift }: PieceTweens,
): string {
  const { offset, nested } =
    tweens.find(({ tween }) => !tween.global)?.tween.clock ?? AUTHORED;
  const moved = secondsBefore(offset + shift);
  const startOf = (tween: ScriptTween) =>
    secondsBefore(tween.position! + offset + shift);
  const call = (item: (typeof tweens)[number], position?: string) =>
    `.${item.tween.method}(${[quote(item.selector), ...item.tween.values!, ...(position === undefined ? [] : [position])].join(", ")})`;
  const at = ({ tween }: (typeof tweens)[number]) =>
    moved || nested ? String(startOf(tween)) : tween.positionText;
  const inside = tweens.filter(
    ({ tween }) => !tween.global && startOf(tween) < 0,
  ).length;
  const lines = tweens.flatMap((item) =>
    item.tween.global
      ? [`gsap${call(item)};`]
      : inside
        ? []
        : [`${timelineVar}${call(item, at(item))};`],
  );
  if (inside)
    lines.push(
      nestedTimeline(
        timelineVar!,
        indent,
        defaults !== "none",
        tweens
          .filter(({ tween }) => !tween.global)
          .map((item) => call(item, String(item.tween.position))),
        String(-moved),
      ),
    );
  return lines.map((line) => `\n${indent}${line}`).join("");
}

export interface Renames {
  ids: ReadonlyMap<string, string>;
  scene: { from: string; to: string } | null;
}

/**
 * A scene's own script for a second copy of the scene: its lookups find the copy's elements and its
 * timeline registers under the copy's name. Null unless Cutroom can follow it and everything it
 * finds is inside the scene.
 */
export function sceneScript(
  code: string,
  renames: Renames,
  renamed: (selector: string, renames: Renames) => string,
): string | null {
  const script = plainScript(code);
  const { ids, scene } = renames;
  if (
    !script ||
    !scene ||
    /random\(/.test(code) ||
    script.registered.length !== 1 ||
    script.registered[0]!.name !== scene.from
  )
    return null;
  const edits = script.registered.map(({ start, end }) => ({
    start,
    end,
    text: `[${quote(scene.to)}]`,
  }));
  for (const { selector, start, end, byId } of script.lookups) {
    const inside = selector.split(",").every((member) => {
      const [first] = member.trim().split(/[\s>+~]/);
      return (
        selectorIdTokens(first!).some((id) => ids.has(id)) ||
        first === `[data-composition-id="${scene.from}"]`
      );
    });
    if (!inside) return null;
    const next = byId
      ? ids.get(selectorIdTokens(selector)[0]!)!
      : renamed(selector, renames);
    if (next !== selector) edits.push({ start, end, text: quote(next) });
  }
  let text = code;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  // Both copies declare the same names, and a page's scripts share theirs.
  return script.scoped ? text : `\n(() => {${text}\n})();\n`;
}
