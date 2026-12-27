import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CaptureNotes } from "../src/client/edit/CaptureNotes";

test("a single crop stays visible alongside a different cause", () => {
  const notes = [
    { start: 24, end: 25, reason: "camera-1 crops part of a pixel" },
    { start: 25, end: 48, reason: "No clip covers the frame" },
  ];
  const html = renderToStaticMarkup(
    <CaptureNotes notes={notes} fps={{ num: 24, den: 1 }} clips={[]} />,
  );
  expect(html).not.toContain("<details");
  expect(html).toContain(
    "Whole-frame capture at 00:00:01:00. camera-1 crops part of a pixel.",
  );
  expect(html).toContain(
    "Whole-frame capture at 00:00:01:01 to 00:00:01:23. No clip covers the frame.",
  );
});

test("a reason names each clip as the timeline does", () => {
  const clip = (id: string, label: string | null, src: string | null) => ({
    id,
    label,
    src,
    title: null,
  });
  const html = renderToStaticMarkup(
    <CaptureNotes
      notes={[
        {
          start: 0,
          end: 24,
          reason: "broll-sunset-n2883j is rotated over another picture",
        },
        {
          start: 24,
          end: 48,
          reason: '"broll-sunset-n2883j", "title-k2" have authored layer order',
        },
      ]}
      fps={{ num: 24, den: 1 }}
      clips={[
        clip("broll-sunset-n2883j", null, "assets/broll-sunset.mp4"),
        clip("title-k2", "Opening title", null),
      ]}
    />,
  ).replaceAll("&quot;", '"');
  expect(html).toContain('"broll-sunset.mp4" is rotated over another picture.');
  expect(html).toContain(
    '"broll-sunset.mp4", "Opening title" have authored layer order.',
  );
});
