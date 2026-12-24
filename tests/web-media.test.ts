import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { _setDownloadFetchForTests } from "@hyperframes/engine";
import { createApp } from "../src/server/app";
import { createLifetime } from "../src/server/lifetime";
import { createReviewService } from "../src/server/projects/review";
import { createWebMedia } from "../src/server/projects/webMedia";
import type { Project } from "../src/shared/project";
import { WebMediaSchema } from "../src/shared/webMedia";

const baseUrl = "http://127.0.0.1:4937";
const site = "https://media.example.com";
let root: string;
let runtime: Awaited<ReturnType<typeof createApp>>;
let project: Project;
let picture: Uint8Array<ArrayBuffer>;
let video: Uint8Array<ArrayBuffer>;

const request = (path: string, method = "GET", body?: object) =>
  runtime.app.request(`${baseUrl}/api/cutroom/projects/${project.id}/${path}`, {
    method,
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
const web = async (method = "GET", body?: object) =>
  WebMediaSchema.parse(await (await request("media/web", method, body)).json());
const downloaded = async () => {
  for (;;) {
    const state = await web();
    if (!state.download) return state;
    await Bun.sleep(20);
  }
};
const source = (path: string) => readFile(join(project.path, path), "utf8");

async function generated(name: string, input: string, ...options: string[]) {
  const path = join(root, name);
  const made = spawnSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", input],
    ...options,
    path,
  ]);
  expect(made.status, made.stderr?.toString()).toBe(0);
  return new Uint8Array(await readFile(path));
}

/** Answers downloads with these files and returns every address asked for. */
function serve(files: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  _setDownloadFetchForTests(async (url) => {
    asked.push(url);
    return files[url]?.() ?? new Response("gone", { status: 404 });
  });
  return asked;
}

const page = (body: string, head = "") =>
  `<!doctype html><html><head>${head}</head><body><div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="640" data-height="360">${body}</div></body></html>`;

beforeEach(async () => {
  root = await mkdtemp("/var/tmp/cutroom-web-media.test-");
  picture = await generated(
    "a.png",
    "color=red:s=16x16",
    ...["-frames:v", "1"],
  );
  video = await generated(
    "a.mp4",
    "testsrc2=s=64x36:r=30:d=1",
    ...["-pix_fmt", "yuv420p"],
  );
  runtime = await createApp({
    dataDir: join(root, "data"),
    projectsDir: join(root, "projects"),
    port: 4937,
  });
  project = await runtime.projects.create({ name: "Web files" });
});

afterEach(async () => {
  _setDownloadFetchForTests();
  await runtime.dispose();
  await rm(root, { recursive: true, force: true });
});

test("a download fetches each address once, points every use at its copy, and undoes as one step", async () => {
  const before = page(
    `<video id="a" class="clip" data-start="0" data-duration="2" data-track-index="0" src="${site}/take.mp4?v=1&amp;w=2"></video>
<video id="b" class="clip" data-start="2" data-duration="2" data-track-index="0" src="${site}/take.mp4?v=1&amp;w=2"></video>
<a href="${site}/logo.png">Credit</a><img id="late">
<script>document.getElementById("late").src = "${site}/logo.png";</script>`,
    `<meta property="og:image" content="${site}/logo.png">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=block">
<link rel="stylesheet" integrity="sha384-x" href="${site}/kit/theme.css"><link rel="stylesheet" href="styles/own.css">`,
  );
  await mkdir(join(project.path, "styles"));
  await Bun.write(join(project.path, "index.html"), before);
  await Bun.write(
    join(project.path, "styles/own.css"),
    `.card{background:url("${site}/logo.png")}`,
  );
  const font = await readFile("src/client/fonts/InstrumentSans-var.woff2");
  const asked = serve({
    [`${site}/take.mp4?v=1&w=2`]: () => new Response(video),
    [`${site}/logo.png`]: () => new Response(picture),
    [`${site}/kit/theme.css`]: () =>
      new Response(
        `@font-face{font-family:Example;src:url(../fonts/regular.woff2)}.bg{background:url(../img/bg.png)}`,
      ),
    [`${site}/fonts/regular.woff2`]: () => new Response(font),
    [`${site}/img/bg.png`]: () => new Response(picture),
  });

  const { files } = await web();
  expect(files).toEqual([
    { url: `${site}/kit/theme.css`, uses: 1 },
    { url: `${site}/take.mp4?v=1&w=2`, uses: 2 },
    { url: `${site}/logo.png`, uses: 2, inScript: true },
  ]);
  expect(asked).toEqual([]);

  await web("POST", { urls: files.map(({ url }) => url) });
  expect(await downloaded()).toEqual({
    files: [],
    scripts: [],
    download: null,
  });
  expect(asked.toSorted()).toEqual([
    `${site}/fonts/regular.woff2`,
    `${site}/img/bg.png`,
    `${site}/kit/theme.css`,
    `${site}/logo.png`,
    `${site}/take.mp4?v=1&w=2`,
  ]);
  const after = await source("index.html");
  expect(after.match(/src="assets\/take\.mp4"/g)).toHaveLength(2);
  expect(after).toContain(`.src = "assets/logo.png"`);
  expect(after).toContain(`integrity="" href="assets/theme.css"`);
  expect(after).toContain(`<a href="${site}/logo.png">`);
  expect(after).toContain(`content="${site}/logo.png"`);
  expect(after).toContain("https://fonts.googleapis.com/css2?family=Inter");
  expect(await source("styles/own.css")).toContain(`url("../assets/logo.png")`);
  const theme = await source("assets/theme.css");
  expect(theme).toContain("url(bg.png)");
  expect(theme).toContain("url(regular.woff2)");
  expect(await readFile(join(project.path, "assets/regular.woff2"))).toEqual(
    font,
  );

  expect((await request("history/undo", "POST")).status).toBe(200);
  expect(await source("index.html")).toBe(before);
  expect(await source("styles/own.css")).toContain(`${site}/logo.png`);
  expect(await readdir(join(project.path, "assets"))).toEqual(
    expect.arrayContaining(["bg.png", "logo.png", "take.mp4", "theme.css"]),
  );
});

test("files that can't be downloaded keep their address and say why, and local addresses are never asked for", async () => {
  const urls = {
    good: `${site}/good.png`,
    gone: `${site}/gone.png`,
    login: `${site}/login.png`,
    page: `${site}/page.png`,
    inward: `${site}/inward.png`,
    network: "http://192.168.1.4/cam.png",
    metadata: "https://169.254.169.254/latest.png",
    plain: "http://media.example.com/plain.png",
  };
  await Bun.write(
    join(project.path, "index.html"),
    page(
      Object.values(urls)
        .map((url) => `<img src="${url}">`)
        .join("\n"),
    ),
  );
  const asked = serve({
    [urls.good]: () => new Response(picture),
    [urls.login]: () => new Response("no", { status: 403 }),
    [urls.page]: () =>
      new Response("<!doctype html><html><body>Sign in</body></html>", {
        headers: { "content-type": "text/html" },
      }),
    [urls.inward]: () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/secret.png" },
      }),
  });
  await web("POST", { urls: Object.values(urls) });
  const { files } = await downloaded();
  const problems = new Map(files.map(({ url, problem }) => [url, problem]));
  expect(problems.has(urls.good)).toBe(false);
  expect(problems.get(urls.gone)).toContain("404");
  expect(problems.get(urls.login)).toContain("403");
  expect(problems.get(urls.page)).toContain("web page");
  expect(problems.get(urls.inward)).toContain("this computer or its network");
  expect(files.filter(({ blocked }) => blocked).map(({ url }) => url)).toEqual([
    urls.network,
    urls.metadata,
    urls.plain,
  ]);
  expect(new Set(asked)).toEqual(
    new Set([urls.good, urls.gone, urls.login, urls.page, urls.inward]),
  );
  const after = await source("index.html");
  expect(after).toContain(`src="assets/good.png"`);
  expect(after).toContain(`src="${urls.gone}"`);
});

test("cancelling a download changes nothing in the project", async () => {
  const before = page(
    `<img src="${site}/quick.png"><video src="${site}/slow.mp4"></video>`,
  );
  await Bun.write(join(project.path, "index.html"), before);
  const slow = Promise.withResolvers<void>();
  serve({
    [`${site}/quick.png`]: () => new Response(picture),
    [`${site}/slow.mp4`]: () => {
      slow.resolve();
      return new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(video.slice(0, 500)),
        }),
      );
    },
  });
  const assets = await readdir(join(project.path, "assets"));
  const { files, download } = await web("POST", {
    urls: [`${site}/quick.png`, `${site}/slow.mp4`],
  });
  expect(download).toMatchObject({ total: 2 });
  await slow.promise;
  expect(await web("DELETE")).toEqual({ files, scripts: [], download: null });
  expect(await source("index.html")).toBe(before);
  expect(await readdir(join(project.path, "assets"))).toEqual(assets);
  expect(await readdir(join(project.path, ".cutroom/cache"))).not.toContain(
    "web-media",
  );
});

test("at most four files download at once, and stylesheets never hold up the files they name", async () => {
  const sheets = Array.from({ length: 6 }, (_, i) => `${site}/${i}/theme.css`);
  await Bun.write(
    join(project.path, "index.html"),
    page(
      "",
      sheets.map((url) => `<link rel="stylesheet" href="${url}">`).join(""),
    ),
  );
  let open = 0;
  let most = 0;
  _setDownloadFetchForTests(async (url) => {
    most = Math.max(most, ++open);
    await Bun.sleep(20);
    open--;
    return url.endsWith(".css")
      ? new Response(".a{background:url(a.png)}.b{background:url(b.png)}")
      : new Response(picture);
  });
  const assets = join(project.path, "assets");
  const already = (await readdir(assets)).length;
  await web("POST", { urls: sheets });
  expect(await downloaded()).toEqual({
    files: [],
    scripts: [],
    download: null,
  });
  expect(most).toBe(4);
  expect(await readdir(assets)).toHaveLength(already + 18);
});

test("a download cancelled before its first file starts asks for nothing and ends", async () => {
  const before = page(`<img src="${site}/logo.png">`);
  await Bun.write(join(project.path, "index.html"), before);
  const asked = serve({ [`${site}/logo.png`]: () => new Response(picture) });
  const media = createWebMedia(
    runtime.projects,
    createReviewService(runtime.projects),
  );
  const started = media.start(project, new Set([`${site}/logo.png`]), {});
  expect((await media.cancel(project)).download).toBeNull();
  await started;
  expect(asked).toEqual([]);
  expect(await source("index.html")).toBe(before);
});

test("the server refuses to stop while a web file downloads", async () => {
  await Bun.write(
    join(project.path, "index.html"),
    page(`<img src="${site}/logo.png">`),
  );
  const answer = Promise.withResolvers<Response>();
  serve({ [`${site}/logo.png`]: () => answer.promise });
  let closed = false;
  const lifetime = createLifetime({
    work: runtime.activeWork,
    connected: () => true,
    quietMs: () => undefined,
    close: () => (closed = true),
  });
  const stop = () =>
    lifetime.control(
      new Request("http://local/stop?window", { method: "POST" }),
    );
  await web("POST", { urls: [`${site}/logo.png`] });
  const refusal = await stop();
  expect(refusal?.status).toBe(409);
  expect(await refusal?.json()).toMatchObject({ work: { importing: true } });
  expect(closed).toBe(false);

  answer.resolve(new Response(picture));
  await downloaded();
  expect((await stop())?.status).toBe(202);
  expect(closed).toBe(true);
});
