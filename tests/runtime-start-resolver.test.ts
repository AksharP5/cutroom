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

test("an implicit reference target starts at local zero in its own scene", () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <main data-composition-id="main" data-start="0">
      <div id="anchor" data-start="10" data-duration="2"></div>
      <section data-composition-id="trimmed" data-start="2" data-playback-start="4">
        <div id="anchor" data-duration="1"></div>
        <div id="after-trimmed" data-start="anchor" data-duration="1"></div>
      </section>
      <section data-composition-id="later" data-start="5">
        <div id="anchor" data-duration="2"></div>
        <div id="after-later" data-start="anchor" data-duration="1"></div>
      </section>
    </main>
  </body></html>`);
  const { resolveStartForElement } = createRuntimeStartTimeResolver({
    documentRef: document,
  });

  expect(
    resolveStartForElement(document.getElementById("after-trimmed")!),
  ).toBe(-1);
  expect(resolveStartForElement(document.getElementById("after-later")!)).toBe(
    7,
  );
});

test("explicit media starts and their local references keep their own bases", () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <main data-composition-id="main" data-start="0">
      <section data-composition-id="scene" data-start="5">
        <audio id="local" data-start="1" data-duration="2"></audio>
        <audio id="after-local" data-start="local" data-duration="1"></audio>
        <audio id="global" data-start="7" data-duration="2" data-hf-media-start-basis="global"></audio>
        <audio id="after-global" data-start="global" data-duration="1"></audio>
      </section>
    </main>
  </body></html>`);
  const { resolveMediaStartForElement } = createRuntimeStartTimeResolver({
    documentRef: document,
  });

  expect(resolveMediaStartForElement(document.getElementById("local")!)).toBe(
    6,
  );
  expect(
    resolveMediaStartForElement(document.getElementById("after-local")!),
  ).toBe(8);
  expect(resolveMediaStartForElement(document.getElementById("global")!)).toBe(
    7,
  );
  expect(
    resolveMediaStartForElement(document.getElementById("after-global")!),
  ).toBe(14);
});
