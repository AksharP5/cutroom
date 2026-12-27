import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTIONS_ATTRIBUTE,
  groupWords,
  renderCaptions,
} from "../src/server/captions/captions";
import { createLinter } from "../src/server/hyperframes/lint";

test("captions Cutroom writes for a long take are not flagged as too large, a custom file that size is", async () => {
  // Every word ends a sentence, so each gets its own caption line: past HyperFrames' 300-line limit.
  const words = Array.from({ length: 360 }, (_, index) => ({
    id: `w${index}`,
    text: "Right.",
    start: index * 0.4,
    end: index * 0.4 + 0.3,
  }));
  const frame = { id: "captions", width: 1920, height: 1080 };
  const groups = groupWords(words, frame).map(({ start, end, words }) => ({
    start,
    end,
    words: words.map(({ id, text, start }) => ({ id, text, start })),
  }));
  const mount = (file: string, track: number) =>
    `<div id="${file}" class="clip" data-composition-src="compositions/${file}.html" data-start="0" data-duration="1500" data-track-index="${track}"></div>`;
  const page = `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="1500">${mount("captions", 1)}${mount("custom", 2)}</main></body></html>`;
  const captions = renderCaptions(
    {
      style: "karaoke",
      font: null,
      transcriptId: "t",
      groups,
      edits: {},
      wordTransforms: {},
    },
    frame,
    1500,
    page,
  );
  const custom = captions.replace(`${CAPTIONS_ATTRIBUTE}="1"`, "");
  const dir = await mkdtemp(join(tmpdir(), "cutroom-captions-lint-"));
  const linter = createLinter();
  try {
    await mkdir(join(dir, "compositions"));
    await writeFile(join(dir, "compositions/captions.html"), captions);
    await writeFile(join(dir, "compositions/custom.html"), custom);
    await writeFile(join(dir, "index.html"), page);
    const { results } = await linter.project(dir);
    const tooLarge = (file: string) =>
      results
        .find((result) => result.file === file)
        ?.result.findings.find(
          ({ code }) => code === "composition_file_too_large",
        )?.severity;
    expect(tooLarge("compositions/captions.html")).toBe("info");
    expect(tooLarge("compositions/custom.html")).toBe("warning");
    const html = await linter.html(captions, {
      compSrcPath: "compositions/captions.html",
      isSubComposition: true,
    });
    expect(html.findings.map(({ code, severity }) => [code, severity])).toEqual(
      [["composition_file_too_large", "info"]],
    );
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("captions no timeline plays any more are not reported for a font only a timeline declares", async () => {
  const page =
    '<!doctype html><html><head><style>@font-face{font-family:"Instrument Sans";src:url(assets/fonts/InstrumentSans-var.woff2)}</style></head><body><main data-composition-id="main" data-width="1080" data-height="1920" data-duration="2"></main></body></html>';
  const captions = renderCaptions(
    {
      style: "karaoke",
      font: null,
      transcriptId: "t",
      groups: [
        { start: 0, end: 1, words: [{ id: "w", text: "Hello", start: 0 }] },
      ],
      edits: {},
      wordTransforms: {},
    },
    { id: "captions", width: 1080, height: 1920 },
    2,
    page,
  );
  const linter = createLinter();
  const codes = async (projectFontFamilies?: string[]) =>
    (
      await linter.html(captions, {
        compSrcPath: "compositions/captions.html",
        isSubComposition: true,
        projectFontFamilies,
      })
    ).findings.map(({ code }) => code);
  try {
    expect(await codes()).toEqual([]);
    expect(await codes(["instrument sans"])).toEqual([]);
    expect(await codes([])).toEqual(["font_family_without_font_face"]);
  } finally {
    await linter.close();
  }
});
