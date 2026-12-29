import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { Transcript } from "../src/client/components/chat/Transcript";

function reply(text: string) {
  const html = renderToStaticMarkup(
    <Transcript
      project={{ id: "film", path: "/film" }}
      messages={[
        {
          id: "report",
          role: "assistant",
          text,
          status: "streaming",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]}
      provider="codex"
      busy
    />,
  );
  return parseHTML(html).document;
}

test("a long review keeps its timecodes and the paragraph below the table", () => {
  const rows = "| 00:00:02:12 | Check the opening transition. |\n".repeat(40);
  const report = reply(
    "| Start | Note |\n|---|---|\n" + rows + "\nKeep the **last shot**.",
  );
  expect(report.querySelectorAll("td.chat-timecode")).toHaveLength(40);
  expect(report.querySelector("td")?.textContent).toBe("00:00:02:12");
  expect(report.querySelector("table + p strong")?.textContent).toBe(
    "last shot",
  );
});

test("blank lines in a long code block or reference link stay in context", () => {
  const instructions = "Hold the wide shot.\n".repeat(60);
  const code = reply("```text\n" + instructions + "\nZoom out.\n```");
  expect(code.querySelector("pre code")?.textContent).toBe(
    instructions + "\nZoom out.\n",
  );
  const linked = reply(
    "[Preview][clip]\n" + instructions + "\nLast cut.\n\n[clip]: /review.mp4",
  );
  expect(linked.querySelector("a")?.getAttribute("href")).toBe("/review.mp4");
});
