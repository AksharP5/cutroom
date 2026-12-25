import {
  escapeCssIdentifier,
  selectorIdTokens,
} from "@hyperframes/core/compiler/selector-id-tokens";
import { parseGsapScriptAcornForWrite } from "@hyperframes/parsers/gsap-parser-acorn";
import type {
  AnyNode,
  CallExpression,
  Expression,
  ObjectExpression,
  Program,
  Statement,
} from "acorn";
import { fullAncestor } from "acorn-walk";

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
  | { kind: "elements"; selectors: readonly string[] }
  | { kind: "data" }
  | { kind: "timeline" };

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
  private readonly bound = new Map<string, Binding>();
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

  constructor(private readonly code: string) {}

  private bind(name: string, binding: Binding) {
    if (
      this.bound.has(name) ||
      ["gsap", "window", "document", "Math", "undefined", "Infinity"].includes(
        name,
      )
    )
      return false;
    this.bound.set(name, binding);
    return true;
  }

  /** A number or text that is written out or worked out from ones that are. */
  private constant(node: AnyNode | undefined): number | string | null {
    if (!node) return null;
    if (node.type === "Literal")
      return typeof node.value === "number" || typeof node.value === "string"
        ? node.value
        : null;
    if (node.type === "TemplateLiteral") return textOf(node);
    if (node.type === "Identifier") {
      const known = this.bound.get(node.name);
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
          ["constant", "data"].includes(this.bound.get(node.name)?.kind ?? "")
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
      default:
        return false;
    }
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

  /** The selector of `document.getElementById("x")` and its like, or null for anything else. */
  private lookup(node: AnyNode): string | null {
    if (node.type !== "CallExpression" || node.arguments.length !== 1)
      return null;
    const [target] = node.arguments;
    const text = textOf(target);
    if (text === null) return null;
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
    const text = textOf(node);
    if (text !== null) {
      this.look(node, text, false, tween);
      return [text];
    }
    if (node.type === "Identifier") {
      const known = this.bound.get(node.name);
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
    const place = this.constant(node) ?? undefined;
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
    const place = this.placeOf(position);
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
    const at = this.secondsAt(place);
    const labelled = labelStart(place) !== null;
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
      values: values.includes(null) ? null : (values as string[]),
      position: global ? 0 : at,
      positionText: labelled
        ? String(at)
        : position
          ? this.code.slice(position.start, position.end)
          : "",
      place,
      placeAt:
        position?.type === "Literal" && (typeof place === "number" || labelled)
          ? { start: position.start, end: position.end }
          : null,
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
        this.bound.get(right.name)?.kind !== "timeline"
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

  private statement(node: Statement): boolean {
    if (node.type === "EmptyStatement") return true;
    if (node.type === "ExpressionStatement")
      return this.expression(node.expression, node);
    if (node.type !== "VariableDeclaration") return false;
    return node.declarations.every(({ id, init }) => {
      if (id.type !== "Identifier" || !init) return false;
      if (this.timeline(init)) {
        if (this.script.timelineVar) return false;
        this.script.timelineVar = id.name;
        return this.bind(id.name, { kind: "timeline" });
      }
      const found = this.lookup(init);
      if (found !== null)
        return this.bind(id.name, { kind: "elements", selectors: [found] });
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
    if (!last || !statements.every((node) => this.statement(node))) return null;
    this.script.end = listEnd(last, this.code);
    this.script.indent = indentAt(this.code, last.start);
    return this.script;
  }
}

const memo = new Map<string, PlainScript | null>();
const MEMO_SIZE = 32;

/** Reads a script, or gives null when any of it is more than Cutroom can follow. */
export function plainScript(code: string): PlainScript | null {
  const known = memo.get(code);
  if (known !== undefined) return known;
  const parsed = parseGsapScriptAcornForWrite(code);
  const script = parsed && new Reader(code).read(parsed.ast as Program);
  memo.set(code, script);
  if (memo.size > MEMO_SIZE) memo.delete(memo.keys().next().value!);
  return script;
}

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
