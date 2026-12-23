import { expect, test } from "bun:test";
import {
  durationLabel,
  editedLabel,
  gridStep,
  listStep,
  homePath,
  posterUrl,
} from "../src/client/home";

test("a project's folder reads from ~ when it is under a home folder", () => {
  expect(homePath("/home/ana/Videos/cutroom/talk")).toBe(
    "~/Videos/cutroom/talk",
  );
  expect(homePath("/Users/ana/Movies/talk")).toBe("~/Movies/talk");
  expect(homePath("C:\\Users\\ana\\Videos\\talk")).toBe("~\\Videos\\talk");
  expect(homePath("/media/drive/talk")).toBe("/media/drive/talk");
  expect(homePath("/home/ana")).toBe("~");
  expect(homePath("/homework/talk")).toBe("/homework/talk");
});

test("last edited reads as an age for a week, then as a date", () => {
  const now = new Date(2026, 5, 20, 12).getTime();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  expect(editedLabel(ago(59_000), now)).toBe("Just now");
  // A clock a little behind the server's must not read as a negative age.
  expect(editedLabel(ago(-5_000), now)).toBe("Just now");
  expect(editedLabel(ago(minute), now)).toBe("1 min ago");
  expect(editedLabel(ago(hour - 1), now)).toBe("59 min ago");
  expect(editedLabel(ago(2 * hour + 59 * minute), now)).toBe("2 h ago");
  expect(editedLabel(ago(day), now)).toBe("1 d ago");
  expect(editedLabel(ago(7 * day - 1), now)).toBe("6 d ago");
  const thisYear = editedLabel(ago(8 * day), now);
  expect(thisYear).toContain("12");
  expect(thisYear).not.toContain("ago");
  expect(thisYear).not.toContain("2026");
  expect(editedLabel(ago(300 * day), now)).toContain("2025");
});

test("durations drop the hours until there are any", () => {
  expect(durationLabel(0)).toBe("0:00");
  expect(durationLabel(12)).toBe("0:12");
  expect(durationLabel(94)).toBe("1:34");
  expect(durationLabel(1265)).toBe("21:05");
  expect(durationLabel(3754)).toBe("1:02:34");
  // Rounding carries into the next unit instead of printing 59:60.
  expect(durationLabel(3599.6)).toBe("1:00:00");
});

test("the poster is the frame a third of the way in, past a cold open", () => {
  const project = { id: "a b", updatedAt: "2026-06-20T12:00:00.000Z" };
  const long = new URL(posterUrl(project, { duration: 90 }), "http://x");
  expect(long.pathname).toBe("/api/projects/a%20b/thumbnail/index.html");
  expect(long.searchParams.get("t")).toBe("30.00");
  expect(
    new URL(posterUrl(project, { duration: 1 }), "http://x").searchParams.get(
      "t",
    ),
  ).toBe("0.33");
  // An edit changes the address, so an open home asks for the new frame.
  expect(posterUrl(project, { duration: 90 })).not.toBe(
    posterUrl(
      { ...project, updatedAt: "2026-06-20T12:05:00.000Z" },
      {
        duration: 90,
      },
    ),
  );
});

test("arrow keys walk a list and stop at its ends", () => {
  const step = (key: string, index: number) => listStep(key, index, 3);
  expect(step("ArrowDown", 0)).toBe(1);
  expect(step("ArrowDown", 2)).toBeNull();
  expect(step("ArrowUp", 1)).toBe(0);
  expect(step("ArrowUp", 0)).toBeNull();
  expect(step("Home", 2)).toBe(0);
  expect(step("End", 0)).toBe(2);
  expect(step("Enter", 1)).toBeNull();
});

test("arrow keys keep their column in a grid", () => {
  // Three columns over a last row of two.
  const step = (key: string, index: number) => gridStep(key, index, 8, 3);
  expect(step("ArrowRight", 2)).toBe(3);
  expect(step("ArrowLeft", 0)).toBeNull();
  expect(step("ArrowRight", 7)).toBeNull();
  expect(step("ArrowDown", 1)).toBe(4);
  expect(step("ArrowUp", 4)).toBe(1);
  expect(step("ArrowUp", 1)).toBeNull();
  // Nothing is under the third column of the last row, so Down takes its last project.
  expect(step("ArrowDown", 5)).toBe(7);
  expect(step("ArrowDown", 7)).toBeNull();
  expect(step("Home", 7)).toBe(0);
  expect(step("End", 0)).toBe(7);
});
