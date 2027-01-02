// Added by Cutroom so the page goes back to how it was when the playhead goes back past a timeline's callback.
import type { GsapPlaced } from "./gsap";

type CallbackName = "onStart" | "onComplete";
type PlacedCallbacks = GsapPlaced & { _end?: number; vars?: Record<string, unknown> };
type PlaceOf = (child: GsapPlaced) => number | null;
type Change = { tween: PlacedCallbacks; name: CallbackName; undo: () => void };

const FLOAT_NOISE = 1e-6;
const changesOf = new WeakMap<object, Change[]>();
const followed = new WeakSet<object>();
const followedVersions = new WeakMap<object, string>();
const startedByACallback = new WeakSet<Animation>();
let landing = 0;

const transitionsOn = (elements: Iterable<Element>): Animation[] => {
  if (typeof CSSTransition === "undefined") return [];
  const running = [...elements].flatMap((element) => element.getAnimations({ subtree: true }));
  return [...new Set(running)].filter((animation) => animation instanceof CSSTransition);
};

/** Each property of a style on its own: the film may have moved the element's others since. */
function styleUndo(element: HTMLElement | SVGElement, before: string | null): () => void {
  const old = document.createElement("i").style;
  old.cssText = before ?? "";
  // GSAP writes the transform from its own copy of it, which an undo would leave behind.
  const heldByGsap = "_gsap" in element;
  const changed = [...new Set([...old, ...element.style])]
    .filter((name) => !(heldByGsap && name === "transform"))
    .map((name) => [name, old.getPropertyValue(name), old.getPropertyPriority(name)] as const)
    .filter(([name, value]) => value !== element.style.getPropertyValue(name));
  return () => {
    for (const [name, value, priority] of changed) element.style.setProperty(name, value, priority);
  };
}

function recordUndo({
  type,
  target,
  attributeName,
  attributeNamespace,
  oldValue,
  addedNodes,
  removedNodes,
  nextSibling,
}: MutationRecord): () => void {
  if (type === "characterData") return () => void ((target as CharacterData).data = oldValue ?? "");
  if (type === "childList") {
    return () => {
      for (const node of addedNodes) if (node.parentNode === target) target.removeChild(node);
      const next = nextSibling?.parentNode === target ? nextSibling : null;
      for (const node of removedNodes) target.insertBefore(node, next);
    };
  }
  const element = target as HTMLElement | SVGElement;
  if (attributeName === "style") return styleUndo(element, oldValue);
  return () => {
    if (oldValue === null) element.removeAttributeNS(attributeNamespace, attributeName!);
    else element.setAttributeNS(attributeNamespace, attributeName!, oldValue);
  };
}

/** One undo of everything the records hold, or null when they hold nothing. */
function undoOf(records: MutationRecord[]): { undo: () => void; elements: Set<Element> } | null {
  if (records.length === 0) return null;
  const styled = new Set<Node>();
  const undos = records
    .filter(({ target, attributeName }) => {
      if (attributeName !== "style") return true;
      if (styled.has(target)) return false;
      styled.add(target);
      return true;
    })
    .map(recordUndo)
    .reverse();
  const elements = new Set(
    records.flatMap(({ target }) => (target instanceof Element ? target : [])),
  );
  return { undo: () => undos.forEach((undo) => undo()), elements };
}

function follow(tween: PlacedCallbacks, name: CallbackName, changes: Change[], placeOf: PlaceOf) {
  const vars = tween.vars;
  const callback = vars?.[name];
  if (!vars || typeof callback !== "function" || followed.has(callback)) return;
  const firesBothWays = name === "onComplete" && vars.onReverseComplete === callback;
  let changedPage = false;
  const run = function (this: unknown, ...args: unknown[]) {
    const observer = new MutationObserver(() => {});
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterDataOldValue: true,
      attributeOldValue: true,
    });
    try {
      return callback.apply(this, args);
    } finally {
      const change = undoOf(observer.takeRecords());
      observer.disconnect();
      changedPage = change !== null;
      if (change) {
        changes.push({
          tween,
          name,
          undo: () => {
            change.undo();
            for (const transition of transitionsOn(change.elements)) transition.cancel();
          },
        });
        const passed = landing - (placeOfCallback(tween, name, placeOf) ?? landing);
        for (const transition of transitionsOn(change.elements)) {
          if (passed > 0 && transition.playState === "running" && !startedByACallback.has(transition))
            transition.currentTime = passed * 1000;
          startedByACallback.add(transition);
        }
      }
    }
  };
  followed.add(run);
  vars[name] = run;
  if (!firesBothWays) return;
  const back = function (this: unknown, ...args: unknown[]) {
    if (!changedPage) callback.apply(this, args);
  };
  followed.add(back);
  vars.onReverseComplete = back;
}

function placeOfCallback(tween: PlacedCallbacks, name: CallbackName, placeOf: PlaceOf) {
  return placeOf(name === "onStart" ? tween : { _start: tween._end, parent: tween.parent });
}

/** Call before a seek that lets callbacks run. One that lands short of its target first takes back from there. */
export function followCallbacks(
  owner: object,
  animations: () => unknown[],
  t: number,
  version: string,
  placeOf: PlaceOf,
  target = t,
): void {
  landing = target;
  let changes = changesOf.get(owner);
  if (!changes) changesOf.set(owner, (changes = []));
  if (!version || followedVersions.get(owner) !== version) {
    followedVersions.set(owner, version);
    for (const animation of animations() as PlacedCallbacks[]) {
      if (placeOf(animation) === null) continue;
      follow(animation, "onStart", changes, placeOf);
      follow(animation, "onComplete", changes, placeOf);
    }
  }
  if (changes.length === 0) return;
  const ahead = changes.filter(({ tween, name }) => {
    const at = placeOfCallback(tween, name, placeOf);
    return at !== null && at > t + FLOAT_NOISE;
  });
  if (ahead.length === 0) return;
  for (const { undo } of [...ahead].reverse()) undo();
  const undone = new Set(ahead);
  changes.splice(0, changes.length, ...changes.filter((change) => !undone.has(change)));
}
