import { expect, test } from "bun:test";
import { NoteVisibility } from "../src/client/edit/noteVisibility";

const note = { id: "one", frame: 10, end: null };
test("single-frame notes hold for 1s in playback, fade for 200ms, and remain exact when parked", () => {
  const visibility = new NoteVisibility();
  expect(visibility.update([note], 9, 0, 0).size).toBe(0);
  expect(visibility.update([note], 11, 1, 20).get("one")).toBe("shown");
  expect(visibility.update([note], 40, 1, 1019).get("one")).toBe("shown");
  expect(visibility.update([note], 41, 1, 1020).get("one")).toBe("fading");
  expect(visibility.update([note], 45, 1, 1220).size).toBe(0);
  expect(visibility.update([note], 10, 0, 1300).get("one")).toBe("shown");
  expect(visibility.update([note], 11, 0, 1310).size).toBe(0);
});

test("ranged notes remain visible throughout their range and hold on reverse playback", () => {
  const visibility = new NoteVisibility();
  const range = { ...note, end: 100 };
  visibility.update([range], 10, 1, 0);
  expect(visibility.update([range], 90, 1, 2000).get("one")).toBe("shown");
  expect(visibility.update([range], 101, 1, 2100).get("one")).toBe("fading");
  expect(visibility.update([range], 110, 1, 2300).size).toBe(0);
  visibility.update([note], 12, 0, 3000);
  expect(visibility.update([note], 9, -1, 3010).get("one")).toBe("shown");
});

test("a loop wrap shows no note it jumps back over", () => {
  const visibility = new NoteVisibility();
  visibility.update([note], 90, 1, 0);
  expect(visibility.update([note], 0, 1, 30).size).toBe(0);
  expect(visibility.update([note], 12, 1, 430).get("one")).toBe("shown");
});
