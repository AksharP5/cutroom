import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileForRender } from "@hyperframes/producer";
import { injectDeterministicFontFaces } from "@hyperframes/core/fonts/embed";
import { createPreviewFontFetch } from "../src/server/hyperframes/previewFonts";

test("a font server that never answers holds the preview once, and is asked again later", async () => {
  let asked = 0;
  let answers = false;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      asked++;
      if (!answers) await Bun.sleep(60_000);
      return new Response("faces");
    },
  });
  try {
    const fetchFont = createPreviewFontFetch({ answerMs: 100, restMs: 400 });
    const url = server.url.href;
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(fetchFont(url, { signal })).rejects.toThrow("cancelled");
    expect(fetchFont(url)).rejects.toThrow("did not answer");
    await Bun.sleep(200);
    answers = true;
    expect(fetchFont(url)).rejects.toThrow("a moment ago");
    expect(asked).toBe(1);
    await Bun.sleep(400);
    expect(await (await fetchFont(url)).text()).toBe("faces");
  } finally {
    await server.stop(true);
  }
});

test("a font file that takes longer than the wait still arrives once the server has answered", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("first "));
            await Bun.sleep(300);
            controller.enqueue(new TextEncoder().encode("last"));
            controller.close();
          },
        }),
      ),
  });
  try {
    const fetchFont = createPreviewFontFetch({ answerMs: 100 });
    const response = await fetchFont(server.url.href);
    expect(await response.text()).toBe("first last");
  } finally {
    await server.stop(true);
  }
});

test("code and serif text in a system font keep their kind of font in an export", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-system-fonts-"));
  const index = join(dir, "index.html");
  await writeFile(
    index,
    `<style>code { font-family: ui-monospace, Menlo, monospace; } q { font-family: serif; } p { font-family: system-ui; }</style><main data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="1"><code>code</code><q>quote</q><p>words</p></main>`,
  );
  try {
    const { html } = await compileForRender(
      dir,
      index,
      join(dir, "downloads"),
      {
        entryFile: "index.html",
      },
    );
    expect(html).toContain(
      "font-family: JetBrains Mono, ui-monospace, Menlo, monospace",
    );
    expect(html).toContain("font-family: EB Garamond, serif");
    expect(html).toContain("font-family: Inter, system-ui");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("an apostrophe in a scene's text or a mistake in its styles leaves the rest of an export alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-broken-styles-"));
  const index = join(dir, "index.html");
  const scene = (id: string, styles: string) =>
    writeFile(
      join(dir, `${id}.html`),
      `<template><div data-composition-id="${id}" data-duration="1"><style>${styles}</style><p>words</p></div></template>`,
    );
  await scene("mistake", "p { color: red;");
  await scene("plain", "p { font-family: system-ui; }");
  const host = (id: string, attributes = "") =>
    `<div id="${id}-clip" class="clip" data-composition-id="${id}" data-composition-src="${id}.html" data-start="0" data-duration="1" data-track-index="0"${attributes}></div>`;
  await writeFile(
    index,
    `<head></head><main data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="1">${host("mistake", ` data-variable-values='{"lead":"I&apos;ll look","accent":"teal"}'`)}${host("plain")}</main>`,
  );
  try {
    const { html } = await compileForRender(
      dir,
      index,
      join(dir, "downloads"),
      { entryFile: "index.html" },
    );
    expect(html).toContain("font-family: Inter, system-ui");
    expect(html).toContain("--accent: teal");
    expect(html).not.toContain("--lead: I'll look");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a page keeps its fonts when its words change but not its characters, or lose some it is asked to keep", async () => {
  const cache = await mkdtemp(join(tmpdir(), "cutroom-fonts-"));
  const { HYPERFRAMES_FONT_CACHE_DIR } = process.env;
  process.env.HYPERFRAMES_FONT_CACHE_DIR = cache;
  // Google can answer the same characters with a different file each time it is asked.
  let answers = 0;
  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      if (String(input).includes("fonts.googleapis.com"))
        return new Response(
          `@font-face{font-family:'Inter';font-style:italic;font-weight:400;src:url(https://fonts.gstatic.com/${answers++}) format('woff2')}`,
        );
      const font = Buffer.alloc(48);
      font.write("wOF2");
      font.writeUInt32BE(font.length, 8);
      font.writeUInt32BE(answers, 44);
      return new Response(font);
    },
    { preconnect: fetch.preconnect },
  );
  const fonts = async (words: string, keptCharacters?: Set<string>) =>
    /<style data-hyperframes-deterministic-fonts[^>]*>[^<]*/.exec(
      await injectDeterministicFontFaces(
        `<html><head><style>p{font-family:Inter}</style></head><body><p>${words}</p></body></html>`,
        { fetchImpl, keptCharacters },
      ),
    )?.[0];
  try {
    const first = await fonts("Quick wax");
    expect(first).toContain("font-style: italic");
    expect(await fonts("Wax quick")).toBe(first);

    const kept = new Set<string>();
    const whole = await fonts("Quick wax, café 東京", kept);
    expect(await fonts("Wax", kept)).toBe(whole);
    expect(await fonts("Wax")).not.toBe(whole);
  } finally {
    if (HYPERFRAMES_FONT_CACHE_DIR === undefined)
      delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = HYPERFRAMES_FONT_CACHE_DIR;
    await rm(cache, { recursive: true });
  }
});

test("a linked Google font that only a script names is embedded, and one nothing names is not", async () => {
  const cache = await mkdtemp(join(tmpdir(), "cutroom-script-fonts-"));
  const { HYPERFRAMES_FONT_CACHE_DIR } = process.env;
  process.env.HYPERFRAMES_FONT_CACHE_DIR = cache;
  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === "fonts.googleapis.com")
        return new Response(
          `@font-face{font-family:'${url.searchParams.get("family")?.split(":")[0]}';font-style:normal;font-weight:900;src:url(https://fonts.gstatic.com/a) format('woff2')}`,
        );
      const font = Buffer.alloc(48);
      font.write("wOF2");
      font.writeUInt32BE(font.length, 8);
      return new Response(font);
    },
    { preconnect: fetch.preconnect },
  );
  try {
    const page = await injectDeterministicFontFaces(
      `<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@900&amp;family=Lexend&amp;display=block"></head><body><canvas></canvas><script>document.querySelector("canvas").getContext("2d").font = "900 80px 'Figtree'";</script></body></html>`,
      { fetchImpl },
    );
    const embedded = [...page.matchAll(/font-family: "([^"]+)"/g)].map(
      ([, family]) => family,
    );
    expect(new Set(embedded)).toEqual(new Set(["Figtree"]));
  } finally {
    if (HYPERFRAMES_FONT_CACHE_DIR === undefined)
      delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = HYPERFRAMES_FONT_CACHE_DIR;
    await rm(cache, { recursive: true });
  }
});

test("a font file that stops arriving partway is given up on, and the next one is not waited for", async () => {
  let asked = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      asked++;
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("first "));
            await Bun.sleep(100);
            controller.enqueue(new TextEncoder().encode("second"));
          },
        }),
      );
    },
  });
  try {
    const fetchFont = createPreviewFontFetch({ stallMs: 300 });
    const url = server.url.href;
    const response = await fetchFont(url);
    await expect(response.text()).rejects.toThrow("did not answer");
    await expect(fetchFont(url)).rejects.toThrow("a moment ago");
    expect(asked).toBe(1);
  } finally {
    await server.stop(true);
  }
}, 2000);
