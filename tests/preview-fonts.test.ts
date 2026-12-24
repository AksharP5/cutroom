import { expect, test } from "bun:test";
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
