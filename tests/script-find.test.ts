import { expect, test } from "bun:test";
import { findInScript } from "../src/client/components/scriptFind";
import type { ScriptWord } from "../src/client/components/scriptLines";

const script = (text: string): ScriptWord[] =>
  text.split(" ").map((word, index) => ({
    id: `w${index}`,
    index,
    text: word.replace(/[[\]]/g, ""),
    start: index,
    end: index + 1,
    cut: word.startsWith("["),
    timelineStart: index,
    timelineEnd: index + 1,
  }));
const found = (text: string, query: string) =>
  findInScript(script(text), query).map((match) =>
    match.map((word) => word.text).join(" "),
  );

test("finding a filler word leaves longer words that contain it alone", () => {
  expect(found("Um, the umbrella album. So um we go", "um")).toEqual([
    "Um,",
    "um",
  ]);
  expect(found("Um, the umbrella album.", "umbr")).toEqual(["umbrella"]);
  expect(found("the album", "um")).toEqual([]);
});

test("a phrase is found across punctuation, hyphens, accents and spacing", () => {
  const text = "Pull the B-roll, over the café. It’s B roll over again";
  expect(found(text, "b roll over")).toEqual(["B-roll, over", "B roll over"]);
  expect(found(text, "the cafe")).toEqual(["the café."]);
  expect(found(text, "it's")).toEqual(["It’s"]);
  expect(found("今日 は 晴れ です", "今日は")).toEqual(["今日 は"]);
  expect(found(text, " , ")).toEqual([]);
});

test("a phrase is found across words cut from its middle, and cut words are found too", () => {
  expect(found("so I [um] think [I] think", "I think")).toEqual([
    "I think",
    "I think",
  ]);
  expect(found("so I [um] think", "um")).toEqual(["um"]);
});
