import { createRuntimeStartTimeResolver } from "@hyperframes/core/runtime/start-resolver";
import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

test("a caller fallback does not become a clip or composition start", () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <main id="main" data-composition-id="main">
      <div id="timed" data-start="2"></div>
      <div id="missing" data-start="unknown"></div>
      <div id="a" data-start="b"></div>
      <div id="b" data-start="a"></div>
    </main>
  </body></html>`);
  const resolver = createRuntimeStartTimeResolver({ documentRef: document });
  const { resolveStartForElement } = resolver;

  expect(
    resolveStartForElement(document.getElementById("main")!, NaN),
  ).toBeNaN();
  expect(resolveStartForElement(document.getElementById("timed")!, 40)).toBe(2);
  const missing = document.getElementById("missing")!;
  expect(resolveStartForElement(missing, -3)).toBe(0);
  expect(resolveStartForElement(missing, 6)).toBe(6);
  expect(resolveStartForElement(document.getElementById("a")!)).toBe(0);
});

test("a nested reference follows the target's effective end in its time basis", () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <main data-composition-id="main" data-start="0">
      <section data-composition-id="scene" data-start="5">
        <audio id="local" data-start="1" data-end="3"></audio>
        <div id="after-local" data-start="local"></div>
        <video id="global" data-start="7" data-end="9" data-hf-media-start-basis="global"></video>
        <div id="after-global" data-start="global"></div>
        <div id="inherited" data-end="9"></div>
        <div id="after-inherited" data-start="inherited"></div>
      </section>
    </main>
  </body></html>`);
  const { resolveDurationForElement, resolveStartForElement } =
    createRuntimeStartTimeResolver({ documentRef: document });

  expect(resolveStartForElement(document.getElementById("after-local")!)).toBe(
    8,
  );
  expect(resolveDurationForElement(document.getElementById("global")!)).toBe(2);
  expect(resolveStartForElement(document.getElementById("after-global")!)).toBe(
    9,
  );
  expect(resolveDurationForElement(document.getElementById("inherited")!)).toBe(
    4,
  );
  expect(
    resolveStartForElement(document.getElementById("after-inherited")!),
  ).toBe(9);
});
