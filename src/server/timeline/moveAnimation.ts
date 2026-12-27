import { toSeconds } from "../../shared/timeline/apply";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { frameTime } from "../../shared/timeline/time";
import type { SceneElement } from "../projects/sceneSources";
import type { ParsedComposition, SourceElement } from "./composition";
import {
  indexOf,
  inside,
  mayPick,
  partsOf,
  picksHere,
  selectorsOf,
} from "./splitPage";
import type { PageUses } from "./splitPage";
import { labelStart, loopScript, seconds, secondsBefore } from "./splitScript";
import type { PlainScript, ScriptTween } from "./splitScript";
import type { Literal } from "acorn";

/**
 * Moving a clip's animation with the clip. A tween moves only when Cutroom can follow the page's
 * whole script, its start is a plain number and everything it moves is in clips that went the same
 * way. The rest of the script stays as written, and a clip left out of step is reported.
 */
export interface MovedAnimation {
  /** The starts to write, by where they sit in the page. */
  edits: { start: number; end: number; text: string }[];
  /** Moved clips whose animation, if they have any, all plays in step with them. */
  followed: ReadonlySet<string>;
  /** Clips with animation that doesn't keep in step, or null when Cutroom can't follow the page. */
  behind: ReadonlySet<string> | null;
}

const NOTHING: MovedAnimation = {
  edits: [],
  followed: new Set(),
  behind: null,
};

function visit(
  elements: readonly SourceElement[],
  each: (element: SourceElement) => void,
) {
  for (const element of elements) {
    each(element);
    visit(element.children, each);
    visit(element.content, each);
  }
}

/**
 * Whether the page can come to hold other classes and ids than the ones written in it. One without
 * a doctype also reads them without their case.
 */
function shifty({ page, html }: ParsedComposition) {
  const names = new Set<string>();
  for (const { tag, attrs, openEnd, end } of page.elements) {
    if (attrs.id) names.add(`#${attrs.id}`);
    for (const name of (attrs.class ?? "").split(/\s+/)) names.add(`.${name}`);
    if (
      /^(?:class|id)$/i.test(attrs.attributeName ?? attrs.attributename ?? "")
    )
      return true;
    if (tag === "noscript" && /<script\b/i.test(html.slice(openEnd, end)))
      return true;
  }
  return (
    !/^(?:\s|<!--[^]*?-->)*<!doctype html/i.test(html) &&
    new Set([...names].map((name) => name.toLowerCase())).size < names.size
  );
}

/**
 * Finds the clips a selector could pick something in, and whether it names an id in them. Anything
 * outside every clip counts as the root.
 */
function pickerOf(
  page: PageUses,
  clips: ReadonlyMap<string, SourceElement>,
  scenes: ReadonlyMap<string, readonly SceneElement[]>,
): (selector: string) => ReadonlyMap<SourceElement, boolean> {
  const { parents } = indexOf(page);
  const byId = new Map<string, SourceElement[]>();
  const byClass = new Map<string, SourceElement[]>();
  const add = (
    map: Map<string, SourceElement[]>,
    name: string,
    element: SourceElement,
  ) => {
    const list = map.get(name);
    if (list) list.push(element);
    else map.set(name, [element]);
  };
  for (const element of page.elements) {
    if (element.attrs.id) add(byId, element.attrs.id, element);
    for (const name of new Set((element.attrs.class ?? "").split(/\s+/)))
      if (name) add(byClass, name, element);
  }
  const owners = new Map([...clips.values()].map((clip) => [clip, clip]));
  const ownerOf = (element: SourceElement) => {
    for (
      let at: SourceElement | undefined = element;
      at;
      at = parents.get(at)
    ) {
      const owner = owners.get(at);
      if (owner) return owner;
    }
    return page.root;
  };
  /** What scene files and templates add to the page, by the clip that plays it. */
  const added: { element: SceneElement; owner: SourceElement }[] = [];
  /** Elements that a clip draws from elsewhere, as an SVG `<use>` does. */
  const drawn = new Map<SourceElement, Set<SourceElement>>();
  const draws = (id: string, owner: SourceElement) => {
    for (const element of byId.get(id) ?? [])
      if (ownerOf(element) !== owner)
        drawn.set(element, (drawn.get(element) ?? new Set()).add(owner));
  };
  for (const element of page.elements) {
    const { tag, attrs, content } = element;
    for (const scene of scenes.get(attrs["data-composition-src"] ?? "") ?? [])
      added.push({ element: scene, owner: ownerOf(element) });
    visit(content, (item) => added.push({ element: item, owner: page.root }));
    for (const [name, value] of Object.entries(attrs)) {
      if (tag !== "a" && /(?:^|:)href$/.test(name) && value.startsWith("#"))
        draws(value.slice(1), ownerOf(element));
      if (value.includes("url("))
        for (const [, id] of value.matchAll(/url\(\s*["']?#([^"')\s]+)/g))
          draws(id!, ownerOf(element));
    }
  }
  for (const { uses } of page.styles)
    for (const id of uses?.urls ?? []) draws(id, page.root);

  const known = new Map<string, ReadonlyMap<SourceElement, boolean>>();
  return (selector) => {
    const read = known.get(selector);
    if (read) return read;
    const found = new Map<SourceElement, boolean>();
    for (const one of selectorsOf(selector)) {
      const parts = partsOf(one);
      const last = parts?.at(-1);
      const candidates = last?.ids.length
        ? (byId.get(last.ids[0]!) ?? [])
        : last?.classes.length
          ? (byClass.get(last.classes[0]!) ?? [])
          : page.elements;
      for (const element of candidates)
        if (picksHere(page, { parts }, element)) {
          const owner = ownerOf(element);
          const named = parts?.some(({ ids }) =>
            ids.some((id) =>
              byId.get(id)?.some((item) => ownerOf(item) === owner),
            ),
          );
          found.set(owner, !!named && found.get(owner) !== false);
          if (!drawn.size) continue;
          for (
            let at: SourceElement | undefined = element;
            at;
            at = parents.get(at)
          )
            for (const other of drawn.get(at) ?? []) found.set(other, false);
        }
      for (const { element, owner } of added)
        if (!last || mayPick(last, element)) found.set(owner, false);
      // HyperFrames gives media without an id one of these.
      if (/#hf-(?:video|audio|img)-\d/.test(one)) found.set(page.root, false);
    }
    known.set(selector, found);
    return found;
  };
}

/** A time as it is written: to a thousandth where that is what it comes to, never past the frame it starts on. */
function written(value: number) {
  const round = Math.round(value * 1e3) / 1e3;
  return Math.abs(value - round) < 2e-6 ? round : secondsBefore(value);
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-5;

/** The seconds after "<", ">", "+=" or "-=" in a start, or null when they depend on a length. */
function offsetOf(place: string): number | null {
  const [, minus, amount] = /^[<>]?(?:\+=|(-)=)?(-?[\d.]*)$/.exec(place) ?? [];
  return amount === undefined ? null : Number(amount) * (minus ? -1 : 1);
}

/** How one start is written: a tween's own, or the one all tweens of a nested timeline share. */
interface Start {
  tweens: ScriptTween[];
  at: { start: number; end: number };
  /** The number written there, when it is only part of the start. */
  part?: number;
  /** The second it comes to, NaN when Cutroom can't tell. */
  value: number;
  /** How far its tweens should go. */
  by: number;
}

/** A point in the timeline: where it was, how far it went, and the rewritten starts that took it there. */
interface Moment {
  /** Null when Cutroom can't tell. */
  at: number | null;
  shift: number | null;
  causes: () => Start[];
  /** Whether it counts from animation the edit adds to or takes away from the page. */
  lost?: boolean;
}

const STILL: Moment = { at: 0, shift: 0, causes: () => [] };

/** When a tween starts, and the point its start counts from. */
interface Played extends Moment {
  from: Moment;
  /** Whether it would start before 0, or could. */
  early: boolean;
}

/**
 * How far each tween goes when some starts are rewritten. A loop makes the `changed` ones for each
 * element it finds, and the edit changes how many there are.
 */
function playedBy(
  script: PlainScript,
  moving: ReadonlySet<Start>,
  changed: ReadonlySet<ScriptTween>,
) {
  const starts = new Map(
    [...moving].flatMap((start) =>
      start.tweens.map((t) => [t, start] as const),
    ),
  );
  const shifts = new Map<ScriptTween, Played>();
  /** The ends of the tweens so far that moved, and where all of them end the timeline. */
  const moved: Moment[] = [];
  let before: number | null = 0;
  let after = 0;
  const atEnd = (): Moment => {
    const until = moved.length;
    const at = before;
    return {
      at,
      shift: until ? (at === null ? null : after - at) : 0,
      lost: moved.slice(0, until).some(({ lost }) => lost),
      causes: () =>
        moved
          .slice(0, until)
          .filter(
            (end) =>
              at === null || end.at! + Math.max(0, end.shift!) >= at - 1e-6,
          )
          .flatMap(({ causes }) => causes()),
    };
  };
  let previous = { start: STILL, end: STILL };
  const labels = new Map<string, Moment>();
  /** The point a start counts from, and how many seconds after it. */
  const countsFrom = (place: ScriptTween["place"]) => {
    if (typeof place === "number")
      return { from: STILL, offset: isNaN(place) ? null : place };
    const label = labelStart(place);
    if (label) {
      if (!labels.has(label.name)) labels.set(label.name, atEnd());
      return { from: labels.get(label.name)!, offset: label.offset };
    }
    const offset = offsetOf(place ?? "");
    if (place?.startsWith("<")) return { from: previous.start, offset };
    if (place?.startsWith(">")) return { from: previous.end, offset };
    const from = atEnd();
    return place === null || place?.match(/^[+-]=/)
      ? { from, offset }
      : { from: { ...from, shift: from.shift && null }, offset: null };
  };
  const pending = [...script.labels];
  const placeLabels = (count: number) => {
    while (pending[0] && pending[0].after <= count) {
      const { name, place } = pending.shift()!;
      const { from, offset } = countsFrom(place);
      const at = from.at === null || offset === null ? null : from.at + offset;
      labels.set(name, { ...from, at });
    }
  };
  const clocks = new Set<unknown>();
  for (const [index, tween] of script.tweens.entries()) {
    placeLabels(index);
    if (tween.global) continue;
    const { clock } = tween;
    const own = starts.get(tween);
    const causes = () => (own ? [own] : []);
    if (clock.nested) {
      shifts.set(tween, {
        at: null,
        shift: own?.by ?? 0,
        causes,
        from: STILL,
        early: false,
      });
      if (clocks.has(clock)) continue;
      clocks.add(clock);
      const inside = script.tweens.filter((item) => item.clock === clock);
      const end = Math.max(
        ...inside.map(
          ({ position, delay, length }) => position! + delay + length,
        ),
      );
      previous = {
        start: STILL,
        end: { at: end + clock.offset, shift: own?.by ?? 0, causes },
      };
    } else {
      const { from, offset } = countsFrom(tween.place);
      const at =
        from.at === null || offset === null
          ? null
          : from.at + offset + tween.delay;
      const shift = from.shift === null ? null : (own?.by ?? from.shift);
      const early =
        !!shift &&
        (at === null
          ? !!own && shift < 0 && !((tween.least ?? NaN) + shift > -1e-6)
          : at + shift < -1e-6);
      const start = {
        at,
        shift: early ? null : shift,
        causes: () => [
          ...causes(),
          ...((own && !early) || from.lost ? [] : from.causes()),
        ],
        lost: from.lost,
      };
      const lasts = tween.values && script.defaults !== "other";
      previous = {
        start,
        end: { ...start, at: at === null || !lasts ? null : at + tween.length },
      };
      shifts.set(tween, { ...start, from, early });
    }
    if (changed.has(tween)) {
      const lost = { at: null, shift: null, causes: () => [], lost: true };
      previous = { start: lost, end: lost };
    }
    const { end } = previous;
    if (end.shift !== 0) moved.push(end);
    if (end.at === null || end.shift === null) before = null;
    else if (before !== null) {
      before = Math.max(before, end.at);
      after = Math.max(after, end.at + end.shift);
    }
  }
  return shifts;
}

/** The changes that keep the page's animation on the clips an edit moved. */
export function moveAnimation(
  parsed: ParsedComposition,
  after: Timeline,
  {
    shifts,
    moved,
    split,
    pasted,
    scenes,
  }: {
    /** How many seconds each clip's content went. */
    shifts: ReadonlyMap<string, number>;
    /** The ones among them that only moved, not slipped or changed speed. */
    moved: ReadonlySet<string>;
    /** The clips new pieces or copies came from. */
    split: ReadonlySet<string>;
    /** The elements the edit adds from the clipboard. */
    pasted: readonly SourceElement[];
    /** The elements of the scene files the page plays, by their `src`. */
    scenes: ReadonlyMap<string, readonly SceneElement[]>;
  },
): MovedAnimation {
  const { page, elements, timeline } = parsed;
  if (![...moved].some((id) => shifts.get(id))) return NOTHING;
  const scripts = page.scripts.map((block) => ({
    ...block,
    uses:
      block.element && block.element.attrs.type !== "module"
        ? loopScript(block.text)
        : block.uses,
  }));
  if (scripts.some(({ uses }) => !uses)) return NOTHING;
  const name = page.root.attrs["data-composition-id"];
  const main = scripts.filter(({ uses }) =>
    uses!.registered.some((entry) => entry.name === name),
  );
  if (main.length !== 1) return NOTHING;
  const { element, text, uses: script } = main[0]!;
  if (!element || script?.registered.length !== 1) return NOTHING;
  let program = false;
  visit(pasted, ({ tag }) => (program ||= tag === "script"));
  if (program || shifty(parsed)) return NOTHING;
  // GSAP moves everything else along to make room for a tween that starts before 0.
  if (
    [...playedBy(script, new Set(), new Set())].some(([{ delay }, { at }]) =>
      at === null ? !(delay >= 0) : !(at > -1e-6),
    )
  )
    return NOTHING;

  const before = new Map<SourceElement, Clip>();
  const clips = new Map<string, SourceElement>();
  for (const clip of timeline.clips) {
    const own = elements.get(clip.id);
    if (!own) continue;
    clips.set(clip.id, own);
    before.set(own, clip);
  }
  if ([...clips.values()].some((clip) => inside(element, clip))) return NOTHING;
  const now = new Map(after.clips.map((clip) => [clip.id, clip]));
  const pick = pickerOf(page, clips, scenes);
  /** Whole frames where that is what it is, before the rounding seconds are kept with. */
  const exact = (shift: number) => {
    const { num, den } = after.fps;
    const frames = frameTime(Math.round((shift * num) / den), after.fps);
    return near(shift, frames) ? frames : shift;
  };
  /** The clips a tween moves, when they first show, and how far they went: null when that differs, undefined for none. */
  const targetsOf = ({ targets }: ScriptTween) => {
    const ids = new Set<string>();
    const goes = new Set<number | null>();
    let shown = Infinity;
    /** Whether the edit adds to or takes from the elements it finds. */
    let resized = false;
    for (const selector of targets)
      for (const [owner, named] of pick(selector)) {
        const clip = before.get(owner);
        if (!clip) {
          goes.add(0);
          shown = 0;
          continue;
        }
        const next = now.get(clip.id);
        resized ||= !next || (!named && (split.size > 0 || pasted.length > 0));
        if (!next) continue;
        ids.add(clip.id);
        const shift = exact(shifts.get(clip.id) ?? 0);
        goes.add(
          (shift && !moved.has(clip.id)) || (split.has(clip.id) && !named)
            ? null
            : shift,
        );
        shown = Math.min(
          shown,
          toSeconds(clip.start, timeline.fps),
          toSeconds(next.start, after.fps),
        );
      }
    const [by] = goes;
    return { ids, shown, resized, by: goes.size > 1 ? null : by };
  };
  const tweens = new Map(
    script.tweens
      .filter(({ global }) => !global)
      .map((tween) => [tween, targetsOf(tween)] as const),
  );
  const changed = new Set(
    [...tweens].flatMap(([tween, { resized }]) =>
      tween.together && resized ? [tween] : [],
    ),
  );
  /** Seconds from its start to its end. */
  const lengthOf = (tween: ScriptTween) =>
    tween.values && script.defaults !== "other"
      ? tween.delay + tween.length
      : Infinity;
  /** Seconds between its end and when its clips first show. It plays the same where it is when they never show sooner. */
  const spare = (tween: ScriptTween) =>
    tween.clock.nested || tween.position === null
      ? -Infinity
      : tweens.get(tween)!.shown - tween.position - lengthOf(tween);

  const moving = new Set<Start>();
  const clocks = new Set<unknown>();
  for (const [tween, { by }] of tweens) {
    if (!by) continue;
    const { clock, place, placeAt, position } = tween;
    if (!clock.nested) {
      if (!placeAt || tween.movable.length) continue;
      const value = (position ?? NaN) + by;
      if (
        labelStart(place) ||
        (value > -1e-6 &&
          value + tween.delay > -1e-6 &&
          near(written(value) - position!, by))
      )
        moving.add({ tweens: [tween], at: placeAt, value, by });
      continue;
    }
    if (clocks.has(clock)) continue;
    clocks.add(clock);
    const inner = [...tweens.keys()].filter((item) => item.clock === clock);
    const value = -clock.offset - by;
    if (
      clock.fromAt &&
      inner.every((item) => tweens.get(item)!.by === by) &&
      value > -1e-6 &&
      value <
        Math.max(...inner.map((item) => item.position! + lengthOf(item))) - 1e-6
    )
      moving.add({ tweens: inner, at: clock.fromAt, value, by });
  }

  // A number in a loop or function can start many tweens, so the most shared one that all of them
  // can go with is the one to change.
  const shared = new Map<Literal, ScriptTween[]>();
  for (const tween of tweens.keys())
    if (!tween.clock.nested)
      for (const literal of tween.movable) {
        const list = shared.get(literal);
        if (list) list.push(tween);
        else shared.set(literal, [tween]);
      }
  const taken = new Set<ScriptTween>();
  const used = (list: readonly ScriptTween[]) =>
    list.filter((tween) => tweens.get(tween)!.by !== undefined).length;
  for (const [literal, list] of [...shared].sort(
    ([, a], [, b]) => used(b) - used(a) || a.length - b.length,
  )) {
    const goes = new Set(list.flatMap((tween) => tweens.get(tween)!.by ?? []));
    const [by] = goes;
    if (
      goes.size !== 1 ||
      !by ||
      list.some(
        (tween) =>
          taken.has(tween) ||
          (tween.position ?? tween.least ?? Infinity) + tween.delay + by <
            -1e-6,
      )
    )
      continue;
    const part = typeof literal.value === "number" ? literal.value : undefined;
    if (part !== undefined && !near(written(part + by) - part, by)) continue;
    for (const tween of list) taken.add(tween);
    moving.add({
      tweens: list,
      at: literal,
      part,
      value: list.length === 1 ? (list[0]!.position ?? NaN) + by : NaN,
      by,
    });
  }

  // Later starts can count from earlier ones. Leave out each start that would take a tween
  // somewhere its own clip didn't go, until none does.
  let played = playedBy(script, moving, changed);
  for (;;) {
    const wrong = [...tweens].find(([tween, { by }]) => {
      const { shift, early, lost, causes } = played.get(tween)!;
      if (by === undefined) return early;
      if (lost) return causes().length > 0;
      return shift === null || !(near(shift, 0) || (by && near(shift, by)));
    });
    if (!wrong) break;
    const causes = played.get(wrong[0])!.causes();
    if (!causes.length) return NOTHING;
    for (const start of causes) moving.delete(start);
    played = playedBy(script, moving, changed);
  }

  const landed = [...moving].flatMap((start) =>
    start.tweens.map((tween) => ({
      tween,
      at: start.tweens.length === 1 ? start.value + tween.delay : 0,
    })),
  );
  const order = [...tweens.keys()];
  const stays = (tween: ScriptTween) =>
    spare(tween) > -1e-6 &&
    landed.every(({ tween: other, at }) => {
      const end = tween.position! + tween.delay + tween.length;
      return (
        ![...tweens.get(other)!.ids].some((id) =>
          tweens.get(tween)!.ids.has(id),
        ) ||
        at > end + 1e-6 ||
        (near(at, end) && order.indexOf(other) > order.indexOf(tween))
      );
    });
  const inStep = new Set<string>();
  const behind = new Set<string>();
  for (const [tween, { ids, by, resized }] of tweens) {
    if (by === undefined) continue;
    const { shift, lost } = played.get(tween)!;
    /** Whether its elements start one after another, so the later ones moved up or down the list. */
    const inTurn =
      (typeof tween.place === "number" && isNaN(tween.place)) ||
      tween.properties.includes("stagger");
    const follows =
      !lost &&
      !(resized && inTurn) &&
      ((by !== null && near(shift!, by)) || (near(shift!, 0) && stays(tween)));
    for (const id of ids) (follows ? inStep : behind).add(id);
  }
  for (const { element: other, uses } of scripts)
    if (uses !== script)
      for (const tween of uses!.tweens)
        if (!tween.global)
          for (const id of targetsOf(tween).ids)
            if (!inside(other, clips.get(id)!)) behind.add(id);
  // The browser moves what can't be in a table out of it, and out of a clip that is the table.
  const inOrder = page.elements.every(({ children }) =>
    children.every(
      ({ start }, index) => !index || start > children[index - 1]!.start,
    ),
  );
  /** A start as it is to be written: seconds, or a label and the seconds after it. */
  const textOf = ({ tweens: [tween], at, part, value, by }: Start) => {
    if (part !== undefined) return String(written(part + by));
    const label = labelStart(tween!.place);
    if (!label) return String(Math.max(0, written(value)));
    const { from } = played.get(tween!)!;
    const offset = label.offset + by - from.shift!;
    const base = from.at === null ? 0 : from.at + from.shift!;
    const after = seconds(written(base + offset) - base);
    return text
      .slice(at.start, at.end)
      .replace(
        /(?:[+-]=[\d.]+)?(["'])$/,
        `${after ? `${after < 0 ? "-" : "+"}=${Math.abs(after)}` : ""}$1`,
      );
  };
  return {
    edits: [...moving].flatMap((start) => {
      const { at } = start;
      const next = textOf(start);
      return next === text.slice(at.start, at.end)
        ? []
        : [
            {
              start: element.openEnd + at.start,
              end: element.openEnd + at.end,
              text: next,
            },
          ];
    }),
    followed: new Set(
      [...moved].filter(
        (id) =>
          shifts.get(id) && !behind.has(id) && (inStep.has(id) || inOrder),
      ),
    ),
    behind,
  };
}
