import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { _setDownloadFetchForTests } from "@hyperframes/engine";
import {
  localizeRemoteBackgroundImages,
  localizeRemoteImageSources,
} from "@hyperframes/producer";

afterEach(() => _setDownloadFetchForTests());

/** Routes export downloads to a local server and returns the paths it was asked for. */
function serveDownloads() {
  const requested: string[] = [];
  const server = Bun.serve({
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
  return { requested, [Symbol.dispose]: () => server.stop(true) };
}

test("export downloads a remote image whose query string the saved file escapes", async () => {
  using downloads = serveDownloads();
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
    expect(downloads.requested).toEqual(["/still.png?a=1&b=2"]);
    expect(localized.html).not.toContain("media.example.com");
    expect(localized.remoteMediaAssets.size).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("export decodes a background URL in a style attribute but keeps style sheet text as written", async () => {
  using downloads = serveDownloads();
  const html =
    '<!doctype html><html><head><style>.a::before { content: \"<\" } .a { background: url("https://media.example.com/a&amp;b.png") }</style></head>' +
    '<body><div style="background: url(https://media.example.com/c.png?x=1&amp;y=2)"></div></body></html>';
  const dir = await mkdtemp(join(tmpdir(), "cutroom-remote-"));
  try {
    await localizeRemoteBackgroundImages(html, dir);
    expect(downloads.requested.toSorted()).toEqual([
      "/a&amp;b.png",
      "/c.png?x=1&y=2",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
