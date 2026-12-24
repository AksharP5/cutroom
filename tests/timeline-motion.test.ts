import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { cssEasing } from "../src/client/timeline/math";
import {
  clipOffset,
  clipOffsets,
  slideClips,
  syncMotion,
  takeSlide,
} from "../src/client/timeline/motion";
import type { Slide } from "../src/client/timeline/bodies";

const SPRING_SETTLE =
  "linear(0, 0.0874, 0.2575, 0.433, 0.584, 0.7032, 0.7925, 0.8572, 0.9029, 0.9347, 0.9564, 0.9711, 0.9809, 0.9875, 0.9918, 0.9947, 1)";
const SPRING_STOPS = [
  0, 0.0874, 0.2575, 0.433, 0.584, 0.7032, 0.7925, 0.8572, 0.9029, 0.9347,
  0.9564, 0.9711, 0.9809, 0.9875, 0.9918, 0.9947, 1,
];

describe("cssEasing", () => {
  test("parses --spring-settle linear() with exact stops, midpoint interpolation and monotonicity", () => {
    const ease = cssEasing(SPRING_SETTLE);
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
    // CSS Easing Level 2 extrapolates past the first and last stops using the edge segment slope.
    expect(ease(-0.5)).toBeCloseTo(-0.5 * 16 * 0.0874, 6);
    expect(ease(1.5)).toBeCloseTo(1 + 0.5 * 16 * (1 - 0.9947), 6);

    for (let i = 0; i < SPRING_STOPS.length; i++) {
      expect(ease(i / 16)).toBeCloseTo(SPRING_STOPS[i]!, 6);
    }
    // Midpoint between stop 0 (0) and stop 1 (0.0874).
    expect(ease(0.5 / 16)).toBeCloseTo(0.0874 / 2, 6);
    // Midpoint between stop 2 (0.2575) and stop 3 (0.433).
    expect(ease(2.5 / 16)).toBeCloseTo((0.2575 + 0.433) / 2, 6);

    let prev = -Infinity;
    for (let step = 0; step <= 100; step++) {
      const value = ease(step / 100);
      expect(value).toBeGreaterThanOrEqual(prev);
      prev = value;
    }
  });

  test("handles minified linear(), percentage stops, double-position stops, and invalid strings", () => {
    const minified = cssEasing(
      "linear(0,.0874,.2575,.433,.584,.7032,.7925,.8572,.9029,.9347,.9564,.9711,.9809,.9875,.9918,.9947,1)",
    );
    expect(minified(4 / 16)).toBeCloseTo(0.584, 6);

    const pct = cssEasing("linear(0, 0.5 25%, 1)");
    expect(pct(0.25)).toBeCloseTo(0.5, 6);
    expect(pct(0.125)).toBeCloseTo(0.25, 6);
    expect(pct(0.625)).toBeCloseTo(0.75, 6);

    const plateau = cssEasing("linear(0, 0.5 25% 75%, 1)");
    expect(plateau(0.25)).toBeCloseTo(0.5, 6);
    expect(plateau(0.5)).toBeCloseTo(0.5, 6);
    expect(plateau(0.75)).toBeCloseTo(0.5, 6);
    expect(plateau(0.875)).toBeCloseTo(0.75, 6);

    // Out-of-order input percentage is clamped up to the preceding stop.
    const clamped = cssEasing("linear(0, 0.4 60%, 0.8 40%, 1)");
    expect(clamped(0.3)).toBeCloseTo(0.2, 6);
    expect(clamped(0.6)).toBeCloseTo(0.8, 6);
    expect(clamped(0.8)).toBeCloseTo(0.9, 6);

    // Extrapolation before the first stop and after the last stop per CSS Easing Level 2.
    const inset = cssEasing("linear(0 25%, 1 75%)");
    expect(inset(0)).toBeCloseTo(-0.5, 6);
    expect(inset(0.25)).toBeCloseTo(0, 6);
    expect(inset(0.5)).toBeCloseTo(0.5, 6);
    expect(inset(0.75)).toBeCloseTo(1, 6);
    expect(inset(1)).toBeCloseTo(1.5, 6);

    // Duplicate input at the ends returns the boundary stop's output instead of dividing by zero.
    const dupStart = cssEasing("linear(0 25% 25%, 1 75%)");
    expect(dupStart(0)).toBe(0);
    const dupEnd = cssEasing("linear(0 25%, 1 75% 75%)");
    expect(dupEnd(1)).toBe(1);

    // Percentage-first stop grammar (<percentage>{1,2} <number>).
    const pctFirst = cssEasing("linear(25% 0, 75% 1)");
    expect(pctFirst(0)).toBeCloseTo(-0.5, 6);
    expect(pctFirst(0.5)).toBeCloseTo(0.5, 6);
    expect(pctFirst(1)).toBeCloseTo(1.5, 6);

    const pctFirstPlateau = cssEasing("linear(0, 25% 75% 0.5, 1)");
    expect(pctFirstPlateau(0.25)).toBeCloseTo(0.5, 6);
    expect(pctFirstPlateau(0.5)).toBeCloseTo(0.5, 6);
    expect(pctFirstPlateau(0.75)).toBeCloseTo(0.5, 6);

    // Overshoot values above 1 or below 0 are preserved, and function names are case-insensitive.
    const overshoot = cssEasing("linear(0, 1.2 50%, 1)");
    expect(overshoot(0.5)).toBeCloseTo(1.2, 6);
    expect(cssEasing("LINEAR(0, 0.2, 1)")(0.5)).toBeCloseTo(0.2, 6);

    // Invalid strings (including non-decimal numbers, trailing decimal dots, and split percentages) fall back to identity.
    for (const invalid of [
      "linear()",
      "linear(0)",
      "linear(0 0% 100%)",
      "linear(0, nope, 1)",
      "linear(0, 0. 50%, 1)",
      "linear(0, 0 50.%, 1)",
      "linear(0, 0.5 20px, 1)",
      "linear(0, 0x1, 1)",
      "linear(0, 0b1, 1)",
      "linear(0, 0o1, 1)",
      "linear(0, Infinity, 1)",
      "linear(0, NaN, 1)",
      "linear(0, 25% 0.5 75%, 1)",
      "ease-out",
    ]) {
      const fallback = cssEasing(invalid);
      expect(fallback(0.37)).toBe(0.37);
    }
  });
});

describe("slideClips and takeSlide", () => {
  const originalDocument = globalThis.document;
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const originalRAF = globalThis.requestAnimationFrame;
  const originalCancelRAF = globalThis.cancelAnimationFrame;

  afterEach(() => {
    globalThis.document = originalDocument;
    globalThis.getComputedStyle = originalGetComputedStyle;
    globalThis.requestAnimationFrame = originalRAF;
    globalThis.cancelAnimationFrame = originalCancelRAF;
  });

  function setupDom(durationToken: string, easeToken = SPRING_SETTLE) {
    const { document } = parseHTML(`<!doctype html><html><body>
      <div class="tl-lanes">
        <div data-clip="a"></div>
        <div data-clip-label="a"></div>
        <div data-clip-outline="a"></div>
        <div data-clip-mix="a"></div>
        <div data-clip-speed="a"></div>
        <div data-clip="b"></div>
      </div>
    </body></html>`);
    let now = 1000;
    Object.defineProperty(document, "timeline", {
      value: {
        get currentTime() {
          return now;
        },
      },
      configurable: true,
    });
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    globalThis.document = document as unknown as Document;
    globalThis.getComputedStyle = (() => ({
      getPropertyValue(name: string) {
        if (name === "--duration-settle") return durationToken;
        if (name === "--spring-settle") return easeToken;
        return "";
      },
    })) as unknown as typeof getComputedStyle;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      callbacks.delete(id);
    }) as typeof cancelAnimationFrame;
    const root = document.querySelector(".tl-lanes") as unknown as HTMLElement;
    const stepFrame = (advanceMs: number) => {
      now += advanceMs;
      const batch = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of batch) cb(now);
    };
    return { document, root, stepFrame, callbacks };
  }

  test("slides DOM boxes, labels, outlines, mix and speed overlays on --spring-settle and clears on finish", () => {
    const { root, stepFrame } = setupDom("300ms");
    const bodySlides: Slide[] = [];
    let bodyAt = 0;
    slideClips(root, new Map([["a", { x: 160, y: 80 }]]), (slides, at) => {
      bodySlides.push(...slides);
      bodyAt = at;
    });
    expect(root.hasAttribute("data-sliding")).toBe(true);
    expect(bodySlides).toHaveLength(1);
    expect(bodySlides[0]!.duration).toBe(300);
    expect(bodyAt).toBe(1000);
    expect(clipOffset(root, "a")).toEqual({ x: 160, y: 80 });

    const speedEl = root.querySelector("[data-clip-speed='a']") as HTMLElement;
    expect(speedEl.style.translate).toBe("160px 80px");

    // Advance halfway (150ms = 8/16 -> stop 8 = 0.9029, remaining = 0.0971).
    stepFrame(150);
    const mid = clipOffset(root, "a")!;
    expect(mid.x).toBeCloseTo(160 * (1 - 0.9029), 3);
    expect(mid.y).toBeCloseTo(80 * (1 - 0.9029), 3);
    expect(speedEl.style.translate).toBe(`${mid.x}px ${mid.y}px`);

    // Finish at 300ms.
    stepFrame(150);
    expect(root.hasAttribute("data-sliding")).toBe(false);
    expect(clipOffset(root, "a")).toBeNull();
    expect(clipOffsets(root)).toBeNull();
    expect(speedEl.style.translate ?? "").toBe("");
  });

  test("takeSlide cancels grabbed clip mid-return, restores translate, cancels bodies, and leaves other clips sliding", () => {
    const { root, stepFrame, callbacks } = setupDom("300ms");
    const cancelledBodies: string[] = [];
    slideClips(
      root,
      new Map([
        ["a", { x: 160, y: 80 }],
        ["b", { x: -100, y: 0 }],
      ]),
      () => {},
    );
    // Advance 75ms (4/16 -> stop 4 = 0.584, remaining = 0.416).
    stepFrame(75);
    const taken = takeSlide(root, ["a"], (ids) => {
      cancelledBodies.push(...ids);
    });
    expect(taken.get("a")!.x).toBeCloseTo(160 * (1 - 0.584), 3);
    expect(taken.get("a")!.y).toBeCloseTo(80 * (1 - 0.584), 3);
    expect(cancelledBodies).toEqual(["a"]);
    expect(clipOffset(root, "a")).toBeNull();
    expect(
      (root.querySelector("[data-clip='a']") as HTMLElement).style.translate ??
        "",
    ).toBe("");
    // Clip b is still sliding.
    expect(root.hasAttribute("data-sliding")).toBe(true);
    expect(clipOffset(root, "b")).not.toBeNull();

    // Cancelling the remaining clip stops the animation loop and removes data-sliding.
    const takenB = takeSlide(root, ["b"], (ids) => {
      cancelledBodies.push(...ids);
    });
    expect(takenB.has("b")).toBe(true);
    expect(root.hasAttribute("data-sliding")).toBe(false);
    expect(callbacks.size).toBe(0);
  });

  test("syncMotion attaches newly remounted DOM elements mid-slide and restores them on finish", () => {
    const { document, root, stepFrame } = setupDom("300ms");
    slideClips(root, new Map([["a", { x: 200, y: -40 }]]), () => {});
    // Simulate virtualization unmounting clip `a` while scrolling away.
    for (const el of [
      ...root.querySelectorAll(
        "[data-clip='a'], [data-clip-label='a'], [data-clip-outline='a'], [data-clip-mix='a'], [data-clip-speed='a']",
      ),
    ])
      el.remove();
    // Advance 75ms (4/16 -> stop 4 = 0.584, remaining = 0.416) while unmounted.
    stepFrame(75);
    expect(root.hasAttribute("data-sliding")).toBe(true);
    const live = clipOffset(root, "a")!;
    expect(live.x).toBeCloseTo(200 * (1 - 0.584), 3);
    expect(live.y).toBeCloseTo(-40 * (1 - 0.584), 3);

    // Remount clip `a` as the user scrolls back and sync before paint.
    const remounted = document.createElement("div") as unknown as HTMLElement;
    remounted.setAttribute("data-clip", "a");
    root.appendChild(remounted);
    syncMotion(root);
    expect(remounted.style.translate).toBe(`${live.x}px ${live.y}px`);

    // Subsequent frames keep animating the remounted node until finish clears it.
    stepFrame(75);
    const mid = clipOffset(root, "a")!;
    expect(remounted.style.translate).toBe(`${mid.x}px ${mid.y}px`);

    stepFrame(150);
    expect(root.hasAttribute("data-sliding")).toBe(false);
    expect(remounted.style.translate ?? "").toBe("");
  });

  test("prefers-reduced-motion (--duration-settle: 0ms) skips sliding immediately", () => {
    const { root } = setupDom("0ms");
    let called = false;
    slideClips(root, new Map([["a", { x: 160, y: 80 }]]), () => {
      called = true;
    });
    expect(called).toBe(false);
    expect(root.hasAttribute("data-sliding")).toBe(false);
    expect(clipOffset(root, "a")).toBeNull();
  });
});
