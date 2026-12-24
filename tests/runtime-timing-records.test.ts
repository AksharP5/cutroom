import { beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

type RecordFilter = (records: readonly MutationRecord[]) => boolean;

let movesTiming: RecordFilter;

beforeAll(async () => {
  const module: {
    createTimingRecordFilter: (attributes: readonly string[]) => RecordFilter;
  } = await import(
    new URL(
      "../vendor/hyperframes/packages/core/src/runtime/mutationRecords.ts",
      import.meta.url,
    ).href
  );
  movesTiming = module.createTimingRecordFilter(["data-start", "id"]);
});

const { document } = parseHTML(`<!doctype html><html><body>
  <canvas id="grade" data-hf-ignore></canvas>
  <div id="title"></div>
  <video id="talk" data-hf-ignore></video>
</body></html>`);
const element = (id: string) => document.getElementById(id)!;
const childList = (added: Element[], removed: Element[] = []) =>
  ({
    type: "childList",
    attributeName: null,
    target: document.body,
    addedNodes: added,
    removedNodes: removed,
  }) as unknown as MutationRecord;
const attribute = (target: Element, attributeName: string) =>
  ({
    type: "attributes",
    attributeName,
    target,
    addedNodes: [],
    removedNodes: [],
  }) as unknown as MutationRecord;

test("a graded clip's own canvas coming and going does not move the composition's timing", () => {
  const canvas = element("grade");
  expect(
    movesTiming([
      childList([], [canvas]),
      attribute(canvas, "id"),
      childList([canvas]),
    ]),
  ).toBe(false);
});

test("elements a clip can be timed from still move the composition's timing", () => {
  expect(movesTiming([childList([element("title")])])).toBe(true);
  expect(movesTiming([attribute(element("title"), "id")])).toBe(true);
  expect(movesTiming([childList([element("talk")])])).toBe(true);
  expect(
    movesTiming([
      attribute(element("grade"), "id"),
      attribute(element("title"), "data-start"),
    ]),
  ).toBe(true);
});
