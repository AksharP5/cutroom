import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { _setDownloadFetchForTests } from "@hyperframes/engine";
import { localizeRemoteImageSources } from "@hyperframes/producer";

afterEach(() => _setDownloadFetchForTests());

test("export downloads a remote image whose query string the saved file escapes", async () => {
  const requested: string[] = [];
  using server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      requested.push(pathname + search);
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        headers: { "content-type": "image/png" },
      });
    },
  });
  _setDownloadFetchForTests((url, init) => {
    const { pathname, search } = new URL(url);
    return fetch(new URL(pathname + search, server.url), init);
  });
  // A composition Cutroom has rewritten: its serializer writes the URL's `&` as `&amp;`.
  const { document } = parseHTML(
    '<!doctype html><html><head></head><body><img src="https://media.example.com/still.png?a=1&b=2"></body></html>',
  );
  const html = document.toString();
  expect(html).toContain(
    'src="https://media.example.com/still.png?a=1&amp;b=2"',
  );

  const dir = await mkdtemp(join(tmpdir(), "cutroom-remote-"));
  try {
    const localized = await localizeRemoteImageSources(html, dir);
    expect(requested).toEqual(["/still.png?a=1&b=2"]);
    expect(localized.html).not.toContain("media.example.com");
    expect(localized.remoteMediaAssets.size).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
