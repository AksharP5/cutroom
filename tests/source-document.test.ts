import { expect, test } from "bun:test";
import { parseSourceDocument } from "@hyperframes/studio-server";

test("a hand-written file's escaped text in an attribute reads back as written", () => {
  // No ids yet, as a file someone wrote by hand: the label's text is `R&amp;D`.
  const { document } = parseSourceDocument(
    `<!doctype html><html><head></head><body><main data-composition-id="main"><video id="take" data-label="R&amp;amp;D &amp;lt;b&amp;gt;"></video></main></body></html>`,
  );
  const take = document.querySelector("#take")!;
  expect(take.getAttribute("data-label")).toBe("R&amp;D &lt;b&gt;");
  expect(take.getAttribute("data-hf-id")).toMatch(/^hf-/);
});
