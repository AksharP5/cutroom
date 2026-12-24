import { expect, test } from "bun:test";
import { chaptersText } from "../src/server/timeline/chapters";
import type { Marker } from "../src/shared/timeline/schema";

const marker = (frame: number, name: string): Marker => ({
  id: String(frame),
  frame,
  duration: 0,
  name,
  note: "",
  color: "blue",
});
const fps = { num: 30, den: 1 };

test("at a join, the file names the later chapter and the export reports the omission", () => {
  const markers = [
    marker(0, "Intro"),
    marker(300, "Setup"),
    marker(300, "Scene"),
    marker(600, "Wrap"),
  ];
  const notes: string[] = [];
  expect(chaptersText({ markers, fps }, { start: 0, end: 900 }, notes)).toBe(
    "0:00 Intro\n0:10 Scene\n0:20 Wrap\n",
  );
  expect(notes).toEqual([
    "Chapters file left out “Setup” because another chapter starts at the same time.",
  ]);
  expect(() => chaptersText({ markers, fps }, { start: 0, end: 600 })).toThrow(
    "3 named markers",
  );
});

test("chapters start at In, add Intro only when needed and keep names on one line", () => {
  const markers = [
    marker(0, "Before"),
    marker(111_900, "An hour later"),
    marker(600, "  Packing\nup  "),
    marker(610, " "),
    marker(900, "On the road"),
    marker(112_200, "At Out"),
  ];
  expect(chaptersText({ markers, fps }, { start: 300, end: 112_200 })).toBe(
    "0:00 Intro\n0:10 Packing up\n0:20 On the road\n1:02:00 An hour later\n",
  );
  expect(chaptersText({ markers, fps }, { start: 600, end: 112_200 })).toBe(
    "0:00 Packing up\n0:10 On the road\n1:01:50 An hour later\n",
  );
});

test("chapters need three named markers in range and ten seconds between starts before rounding", () => {
  const markers = [
    marker(0, "A"),
    marker(310, "B"),
    marker(609, "C"),
    marker(700, ""),
  ];
  expect(() => chaptersText({ markers, fps }, { start: 0, end: 900 })).toThrow(
    "10 seconds",
  );
  expect(() => chaptersText({ markers, fps }, { start: 1, end: 900 })).toThrow(
    "3 named markers",
  );
});
