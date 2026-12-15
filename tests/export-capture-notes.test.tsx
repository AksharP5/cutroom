import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CaptureNotes } from "../src/client/edit/CaptureNotes";

test("a single crop stays visible alongside a different cause", () => {
  const notes = [
    { start: 24, end: 25, reason: "camera-1 crops part of a pixel" },
    { start: 25, end: 48, reason: "No clip covers the frame" },
  ];
  const html = renderToStaticMarkup(
    <CaptureNotes notes={notes} fps={{ num: 24, den: 1 }} />,
  );
  expect(html).not.toContain("<details");
  expect(html).toContain(
    "Whole-frame capture at 00:00:01:00. camera-1 crops part of a pixel.",
  );
  expect(html).toContain(
    "Whole-frame capture at 00:00:01:01 to 00:00:01:23. No clip covers the frame.",
  );
});
