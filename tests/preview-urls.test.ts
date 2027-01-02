import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { rewriteIsolatedPreviewUrls } from "../src/server/hyperframes/previewUrls";
import { createReviewService } from "../src/server/projects/review";
import { createProjectStore } from "../src/server/projects/store";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function walkElements(
  root: DefaultTreeAdapterTypes.ParentNode,
  visit: (el: DefaultTreeAdapterTypes.Element) => void,
) {
  for (const node of root.childNodes) {
    if (!("tagName" in node)) continue;
    visit(node);
    walkElements(node, visit);
    if (node.tagName === "template") {
      walkElements((node as DefaultTreeAdapterTypes.Template).content, visit);
    }
  }
}

function textContent(node: DefaultTreeAdapterTypes.ParentNode): string {
  let out = "";
  for (const child of node.childNodes) {
    if ("value" in child) out += child.value;
    else if ("childNodes" in child) out += textContent(child);
  }
  return out;
}

function attr(
  el: DefaultTreeAdapterTypes.Element,
  name: string,
): string | undefined {
  return el.attrs.find((entry) => entry.name === name)?.value;
}

describe("rewriteIsolatedPreviewUrls", () => {
  test("GSAP from the CDN loads Cutroom's bundled copy in parser order, since the sandbox cannot reach the network", () => {
    const prefix = "/api/isolated/secret-key/";
    const cdn = "https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/";
    const output = rewriteIsolatedPreviewUrls(
      `<!doctype html><html><head>
<script src="${cdn}gsap.min.js" integrity="sha384-pinned"></script>
<script src="${cdn}CustomEase.min.js"></script>
<script src="${cdn}NotShipped.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"></script>
<script src="https://unpkg.com/gsap@3/dist/gsap.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/gsap/dist/gsap.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/2.1.3/TweenMax.min.js"></script>
</head><body><script>gsap.timeline()</script></body></html>`,
      "proj",
      prefix,
    );
    const scripts: { src?: string; integrity?: string }[] = [];
    walkElements(parse(output), (el) => {
      if (el.tagName === "script" && attr(el, "src"))
        scripts.push({
          src: attr(el, "src"),
          integrity: attr(el, "integrity"),
        });
    });
    expect(scripts).toEqual([
      { src: `${prefix}vendor/npm/gsap@3.15.0/dist/gsap.min.js` },
      { src: `${prefix}vendor/npm/gsap@3.15.0/dist/CustomEase.min.js` },
      { src: `${cdn}NotShipped.min.js` },
      ...Array.from({ length: 3 }, () => ({
        src: `${prefix}vendor/npm/gsap@3.15.0/dist/gsap.min.js`,
      })),
      {
        src: "https://cdnjs.cloudflare.com/ajax/libs/gsap/2.1.3/TweenMax.min.js",
      },
    ]);
  });

  test("rewrites URL attributes, importmaps, CSS URLs, and studio scripts without altering visible text", () => {
    const projectId = "proj 1";
    const previewBase = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
    const prefix = "/api/isolated/secret-key/";
    const input = `<!doctype html>
<html>
<head>
  <base href="${previewBase}">
  <meta name="hyperframes-gsap-base-url" content="/api/vendor/npm">
  <script data-hyperframes-preview-runtime="1" src="/api/runtime.js"></script>
  <script>(function(){var seen=window.__hfPreviewErrors=[],kinds=window.__hfPreviewErrorKinds=[],known={SyntaxError:1},runtime="/api/runtime.js";})();</script>
  <script data-hf-gsap-fallback>(function(){var cdnBase="/api/vendor/npm/gsap@3.15.0/dist/";})();</script>
  <script src="/api/vendor/npm/gsap@3.15.0/dist/gsap.min.js"></script>
  <script type="importmap">{"imports":{"/":"${previewBase}","${previewBase}":"${previewBase}","gsap":"/api/vendor/npm/gsap@3.15.0/dist/gsap.min.js"},"scopes":{"${previewBase}sub/":{"./a.js":"${previewBase}sub/a.js"}}}</script>
  <link rel="stylesheet" href="${previewBase}theme.css">
  <style>
    @import "${previewBase}base.css";
    .bg { background: url("${previewBase}bg.png"); }
    .label::after { content: "/api/runtime.js"; }
  </style>
  <title>/api/runtime.js</title>
</head>
<body>
  <div id="title" title="/api/runtime.js" aria-label="/api/vendor/npm/gsap">/api/runtime.js and /api/vendor/npm/gsap and ${previewBase}clip.mp4</div>
  <video id="clip" src="${previewBase}clip.mp4?v=1&amp;b=2" poster="${previewBase}poster.jpg"></video>
  <img id="img" src="${previewBase}hero.png" srcset="${previewBase}hero.png 1x, ${previewBase}hero@2x.png 2x" alt="${previewBase}hero.png" style="background-image: url('${previewBase}bg2.png')">
  <div id="scene" data-composition-src="${previewBase}scenes/intro.html"></div>
  <template><video id="tpl-video" src="${previewBase}tpl.mp4"></video><p>/api/runtime.js</p></template>
  <script id="authored">window.label = "/api/runtime.js";</script>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    let baseHref: string | undefined;
    let runtimeSrc: string | undefined;
    let gsapSrc: string | undefined;
    let metaContent: string | undefined;
    let linkHref: string | undefined;
    let importMapText = "";
    let fallbackScriptText = "";
    let earlyErrorsText = "";
    let styleText = "";
    let titleText = "";
    let templateText = "";

    walkElements(doc, (el) => {
      const id = attr(el, "id");
      if (id) byId.set(id, el);
      if (el.tagName === "base") baseHref = attr(el, "href");
      if (
        el.tagName === "meta" &&
        attr(el, "name") === "hyperframes-gsap-base-url"
      ) {
        metaContent = attr(el, "content");
      }
      if (el.tagName === "link") linkHref = attr(el, "href");
      if (el.tagName === "style") styleText = textContent(el);
      if (el.tagName === "title") titleText = textContent(el);
      if (el.tagName === "p") templateText = textContent(el);
      if (el.tagName === "script") {
        if (attr(el, "data-hyperframes-preview-runtime") === "1") {
          runtimeSrc = attr(el, "src");
        } else if (attr(el, "src")?.includes("gsap")) {
          gsapSrc = attr(el, "src");
        } else if (attr(el, "type") === "importmap") {
          importMapText = textContent(el);
        } else if (attr(el, "data-hf-gsap-fallback") !== undefined) {
          fallbackScriptText = textContent(el);
        } else if (textContent(el).includes("__hfPreviewErrors")) {
          earlyErrorsText = textContent(el);
        }
      }
    });

    // Real URL references are rewritten to the isolated prefix.
    expect(baseHref).toBe(`${prefix}preview/`);
    expect(metaContent).toBe(`${prefix}vendor/npm`);
    expect(runtimeSrc).toBe(`${prefix}runtime.js`);
    expect(gsapSrc).toBe(`${prefix}vendor/npm/gsap@3.15.0/dist/gsap.min.js`);
    expect(linkHref).toBe(`${prefix}preview/theme.css`);
    expect(JSON.parse(importMapText)).toEqual({
      imports: {
        "/": `${prefix}preview/`,
        [`${prefix}preview/`]: `${prefix}preview/`,
        [previewBase]: `${prefix}preview/`,
        "/api/vendor/npm/": `${prefix}vendor/npm/`,
        [`${prefix}vendor/npm/`]: `${prefix}vendor/npm/`,
        [prefix]: `${prefix}preview/`,
        gsap: `${prefix}vendor/npm/gsap@3.15.0/dist/gsap.min.js`,
      },
      scopes: {
        [`${previewBase}sub/`]: {
          "./a.js": `${prefix}preview/sub/a.js`,
        },
        [`${prefix}preview/sub/`]: {
          "./a.js": `${prefix}preview/sub/a.js`,
        },
      },
    });
    expect(fallbackScriptText).toContain(
      `cdnBase="${prefix}vendor/npm/gsap@3.15.0/dist/"`,
    );
    expect(earlyErrorsText).toContain(`runtime="${prefix}runtime.js"`);
    expect(styleText).toContain(`@import "${prefix}preview/base.css"`);
    expect(styleText).toContain(`url("${prefix}preview/bg.png")`);
    expect(attr(byId.get("clip")!, "src")).toBe(
      `${prefix}preview/clip.mp4?v=1&b=2`,
    );
    expect(attr(byId.get("clip")!, "poster")).toBe(
      `${prefix}preview/poster.jpg`,
    );
    expect(attr(byId.get("img")!, "src")).toBe(`${prefix}preview/hero.png`);
    expect(attr(byId.get("img")!, "srcset")).toBe(
      `${prefix}preview/hero.png 1x, ${prefix}preview/hero@2x.png 2x`,
    );
    expect(attr(byId.get("img")!, "style")).toBe(
      `background-image: url('${prefix}preview/bg2.png')`,
    );
    expect(attr(byId.get("scene")!, "data-composition-src")).toBe(
      `${prefix}preview/scenes/intro.html`,
    );
    expect(attr(byId.get("tpl-video")!, "src")).toBe(
      `${prefix}preview/tpl.mp4`,
    );

    // Visible text, non-URL attributes, CSS content strings, and authored scripts are untouched.
    const titleEl = byId.get("title")!;
    expect(textContent(titleEl)).toBe(
      `/api/runtime.js and /api/vendor/npm/gsap and ${previewBase}clip.mp4`,
    );
    expect(attr(titleEl, "title")).toBe("/api/runtime.js");
    expect(attr(titleEl, "aria-label")).toBe("/api/vendor/npm/gsap");
    expect(attr(byId.get("img")!, "alt")).toBe(`${previewBase}hero.png`);
    expect(styleText).toContain('content: "/api/runtime.js"');
    expect(titleText).toBe("/api/runtime.js");
    expect(templateText).toBe("/api/runtime.js");
    expect(textContent(byId.get("authored")!)).toBe(
      'window.label = "/api/runtime.js";',
    );
  });

  test("isolated preview route preserves matching visible title text while rewriting real URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cutroom-preview-urls-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await createProjectStore({ dataDir: dir });
    cleanups.push(() => store.close());
    const project = await store.create({
      name: "URL text preservation",
      width: 320,
      height: 240,
      duration: 2,
    });
    const previewBase = `/api/projects/${encodeURIComponent(project.id)}/preview/`;
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html>
<html>
<head>
  <script type="importmap">{"imports":{"util":"/lib/util.js"}}</script>
</head>
<body>
  <main data-composition-id="main" data-width="320" data-height="240" data-duration="2">
    <div id="title-runtime" class="clip" data-start="0" data-duration="2" data-track-index="0">/api/runtime.js</div>
    <p id="title-vendor">/api/vendor/npm/gsap</p>
    <p id="title-asset">${previewBase}clip.mp4</p>
    <img id="poster" src="${previewBase}poster.png" alt="/api/runtime.js">
  </main>
</body>
</html>`,
    );
    const api = createHyperframesApi(store, createReviewService(store));
    cleanups.push(() => api.dispose());
    const app = new Hono().route("/api", api);

    const redirect = await app.request(
      `http://127.0.0.1:4317/api/projects/${project.id}/isolated-preview`,
    );
    expect(redirect.status).toBe(302);
    const location = redirect.headers.get("location");
    expect(location).toBeTruthy();
    const isolatedUrl = new URL(location!, "http://127.0.0.1:4317");
    const prefix = isolatedUrl.pathname.replace(/preview$/, "");
    const response = await app.request(isolatedUrl.href);
    expect(response.status).toBe(200);
    const html = await response.text();
    const doc = parse(html);

    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    let runtimeSrc: string | undefined;
    let baseHref: string | undefined;
    let gsapMetaContent: string | undefined;
    let importMapText = "";
    let fallbackText = "";
    walkElements(doc, (el) => {
      const id = attr(el, "id");
      if (id) byId.set(id, el);
      if (el.tagName === "base") baseHref = attr(el, "href");
      if (
        el.tagName === "meta" &&
        attr(el, "name") === "hyperframes-gsap-base-url"
      ) {
        gsapMetaContent = attr(el, "content");
      }
      if (
        el.tagName === "script" &&
        attr(el, "data-hyperframes-preview-runtime") === "1"
      ) {
        runtimeSrc = attr(el, "src");
      }
      if (el.tagName === "script" && attr(el, "type") === "importmap") {
        importMapText = textContent(el);
      }
      if (
        el.tagName === "script" &&
        attr(el, "data-hf-gsap-fallback") !== undefined
      ) {
        fallbackText = textContent(el);
      }
    });

    expect(textContent(byId.get("title-runtime")!)).toBe("/api/runtime.js");
    expect(textContent(byId.get("title-vendor")!)).toBe("/api/vendor/npm/gsap");
    expect(textContent(byId.get("title-asset")!)).toBe(
      `${previewBase}clip.mp4`,
    );
    expect(attr(byId.get("poster")!, "alt")).toBe("/api/runtime.js");

    expect(baseHref).toBe(`${prefix}preview/`);
    expect(runtimeSrc).toBe(`${prefix}runtime.js`);
    expect(gsapMetaContent).toBe(`${prefix}vendor/npm`);
    expect(fallbackText).toContain(`${prefix}vendor/npm/gsap@`);
    expect(attr(byId.get("poster")!, "src")).toBe(
      `${prefix}preview/poster.png`,
    );
    const importMap = JSON.parse(importMapText) as {
      imports: Record<string, string>;
    };
    expect(importMap.imports["/"]).toBe(`${prefix}preview/`);
    expect(importMap.imports[`${prefix}preview/`]).toBe(`${prefix}preview/`);
    expect(importMap.imports[previewBase]).toBe(`${prefix}preview/`);
    expect(importMap.imports["/api/vendor/npm/"]).toBe(`${prefix}vendor/npm/`);
    expect(importMap.imports.util).toBe(`${prefix}preview/lib/util.js`);
  });

  test("skips CSS comments and string literals while rewriting real CSS url() and @import rules", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html>
<head>
  <style>
    @import "${previewBase}theme.css";
    @import '${previewBase}print.css';
    @import /* keep comment */ url(${previewBase}font.css);
    /* url(${previewBase}commented.png) @import "${previewBase}commented.css" */
    .a::before { content: "url(${previewBase}picture.png)"; }
    .b::before { content: "escaped \\"url(${previewBase}picture.png)\\""; }
    .c::after { content: '/api/runtime.js'; }
    .bg { background: url(${previewBase}picture.png); }
    .bg2 { background-image: url("${previewBase}bg.png"); }
  </style>
</head>
<body>
  <div id="inline-text" style='content: "url(${previewBase}picture.png)"; background: url(${previewBase}picture.png)'></div>
  <div id="inline-entity" style="background: url(&quot;${previewBase}entity.png&quot;)"></div>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    let styleText = "";
    walkElements(doc, (el) => {
      const id = attr(el, "id");
      if (id) byId.set(id, el);
      if (el.tagName === "style") styleText = textContent(el);
    });

    expect(styleText).toContain(`@import "${prefix}preview/theme.css";`);
    expect(styleText).toContain(`@import '${prefix}preview/print.css';`);
    expect(styleText).toContain(`url(${prefix}preview/font.css)`);
    expect(styleText).toContain(
      `background: url(${prefix}preview/picture.png);`,
    );
    expect(styleText).toContain(
      `background-image: url("${prefix}preview/bg.png");`,
    );

    expect(styleText).toContain(`/* url(${previewBase}commented.png)`);
    expect(styleText).toContain(`content: "url(${previewBase}picture.png)";`);
    expect(styleText).toContain(
      `content: "escaped \\"url(${previewBase}picture.png)\\"";`,
    );
    expect(styleText).toContain(`content: '/api/runtime.js';`);

    expect(attr(byId.get("inline-text")!, "style")).toBe(
      `content: "url(${previewBase}picture.png)"; background: url(${prefix}preview/picture.png)`,
    );
    expect(attr(byId.get("inline-entity")!, "style")).toBe(
      `background: url("${prefix}preview/entity.png")`,
    );
  });

  test("rewrites image variable declarations and override tables without altering string variables", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const declarations = [
      {
        id: "picture",
        type: "image",
        label: "Picture",
        default: `${previewBase}default.png`,
      },
      {
        id: "cover",
        type: "image",
        label: "Cover",
        default: { url: `${previewBase}cover.png`, alt: "Cover" },
      },
      {
        id: "caption",
        type: "string",
        label: "Caption",
        default: `${previewBase}default.png`,
      },
    ];
    const input = `<!doctype html>
<html data-composition-variables='${JSON.stringify(declarations)}'>
<head>
  <script data-hf-preview-variables>window.__hfVariables=${JSON.stringify({
    picture: `${previewBase}override.png`,
    caption: `${previewBase}override.png`,
  })};</script>
  <script>window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${JSON.stringify(
    {
      card: {
        picture: { url: `${previewBase}card.png`, alt: "Card" },
        caption: `${previewBase}card.png`,
      },
    },
  )});</script>
</head>
<body>
  <main id="main" data-composition-id="main">
    <img id="bound" data-var-src="picture" src="${previewBase}fallback.png">
    <div id="host" data-composition-id="card" data-composition-src="${previewBase}card.html" data-variable-values='${JSON.stringify(
      {
        picture: `${previewBase}host.png`,
        caption: `${previewBase}host.png`,
      },
    )}'><section data-hf-inner-root="true" data-composition-variables='${JSON.stringify(declarations)}'></section></div>
  </main>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    let htmlEl: DefaultTreeAdapterTypes.Element | undefined;
    let previewVarsScript = "";
    let scopedVarsScript = "";
    walkElements(doc, (el) => {
      if (el.tagName === "html") htmlEl = el;
      const id = attr(el, "id");
      if (id) byId.set(id, el);
      if (el.tagName === "script") {
        if (attr(el, "data-hf-preview-variables") !== undefined) {
          previewVarsScript = textContent(el);
        } else if (textContent(el).includes("__hfVariablesByComp")) {
          scopedVarsScript = textContent(el);
        }
      }
    });

    expect(JSON.parse(attr(htmlEl!, "data-composition-variables")!)).toEqual([
      {
        id: "picture",
        type: "image",
        label: "Picture",
        default: `${prefix}preview/default.png`,
      },
      {
        id: "cover",
        type: "image",
        label: "Cover",
        default: { url: `${prefix}preview/cover.png`, alt: "Cover" },
      },
      {
        id: "caption",
        type: "string",
        label: "Caption",
        default: `${previewBase}default.png`,
      },
    ]);

    expect(
      JSON.parse(previewVarsScript.slice("window.__hfVariables=".length, -1)),
    ).toEqual({
      picture: `${prefix}preview/override.png`,
      caption: `${previewBase}override.png`,
    });

    const scopedPrefix =
      "window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ";
    expect(JSON.parse(scopedVarsScript.slice(scopedPrefix.length, -2))).toEqual(
      {
        card: {
          picture: { url: `${prefix}preview/card.png`, alt: "Card" },
          caption: `${previewBase}card.png`,
        },
      },
    );

    expect(
      JSON.parse(attr(byId.get("host")!, "data-variable-values")!),
    ).toEqual({
      picture: `${prefix}preview/host.png`,
      caption: `${previewBase}host.png`,
    });
    expect(attr(byId.get("bound")!, "data-var-src")).toBe("picture");
    expect(attr(byId.get("bound")!, "src")).toBe(
      `${prefix}preview/fallback.png`,
    );
  });

  test("preserves project preview and vendor prefixes as importmap aliases for absolute module imports", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html>
<head>
  <script type="importmap">{"imports":{"/":"${previewBase}","${previewBase}":"${previewBase}"}}</script>
  <script type="module">import { x } from "${previewBase}module.js";</script>
</head>
<body></body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    let importMapText = "";
    walkElements(doc, (el) => {
      if (el.tagName === "script" && attr(el, "type") === "importmap") {
        importMapText = textContent(el);
      }
    });

    const parsed = JSON.parse(importMapText) as {
      imports: Record<string, string>;
    };
    expect(parsed.imports["/"]).toBe(`${prefix}preview/`);
    expect(parsed.imports[`${prefix}preview/`]).toBe(`${prefix}preview/`);
    expect(parsed.imports[previewBase]).toBe(`${prefix}preview/`);
    expect(parsed.imports["/api/vendor/npm/"]).toBe(`${prefix}vendor/npm/`);
  });

  test("rewrites srcset candidates with leading whitespace and commas inside URLs", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html>
<body>
  <img id="ws" srcset="  ${previewBase}a.png 1x, ${previewBase}b.png 2x">
  <img id="comma" srcset="${previewBase}a,b.png 1x, ${previewBase}c.png 2x">
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(doc, (el) => {
      const id = attr(el, "id");
      if (id) byId.set(id, el);
    });

    expect(attr(byId.get("ws")!, "srcset")).toBe(
      `  ${prefix}preview/a.png 1x, ${prefix}preview/b.png 2x`,
    );
    expect(attr(byId.get("comma")!, "srcset")).toBe(
      `${prefix}preview/a,b.png 1x, ${prefix}preview/c.png 2x`,
    );
  });

  test("scopes variable type resolution per composition when root and mounted scenes reuse a variable id", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";

    // Direction 1: string in root, same-named image in mounted scene.
    const rootStringInput = `<!doctype html>
<html data-composition-variables='${JSON.stringify([
      {
        id: "foo",
        type: "string",
        label: "Foo",
        default: `${previewBase}root-default.png`,
      },
    ])}'>
<head>
  <script data-hf-preview-variables>window.__hfVariables=${JSON.stringify({
    foo: `${previewBase}root-override.png`,
  })};</script>
  <script>window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${JSON.stringify(
    {
      main: { foo: `${previewBase}main-scoped.png` },
      card: { foo: `${previewBase}card-scoped.png` },
    },
  )});</script>
</head>
<body>
  <main data-composition-id="main">
    <div id="host" data-composition-id="card" data-variable-values='${JSON.stringify(
      { foo: `${previewBase}card-host.png` },
    )}'>
      <section data-hf-inner-root="true" data-composition-variables='${JSON.stringify(
        [
          {
            id: "foo",
            type: "image",
            label: "Foo",
            default: `${previewBase}card-default.png`,
          },
        ],
      )}'></section>
    </div>
  </main>
</body>
</html>`;

    const rootStringOutput = rewriteIsolatedPreviewUrls(
      rootStringInput,
      projectId,
      prefix,
    );
    const rootStringDoc = parse(rootStringOutput);
    let rootVars = "";
    let scopedVars = "";
    let hostEl: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(rootStringDoc, (el) => {
      if (attr(el, "id") === "host") hostEl = el;
      if (el.tagName === "script") {
        if (attr(el, "data-hf-preview-variables") !== undefined) {
          rootVars = textContent(el);
        } else if (textContent(el).includes("__hfVariablesByComp")) {
          scopedVars = textContent(el);
        }
      }
    });

    const scopedPrefix =
      "window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ";
    expect(
      JSON.parse(rootVars.slice("window.__hfVariables=".length, -1)),
    ).toEqual({
      foo: `${previewBase}root-override.png`,
    });
    expect(JSON.parse(scopedVars.slice(scopedPrefix.length, -2))).toEqual({
      main: { foo: `${previewBase}main-scoped.png` },
      card: { foo: `${prefix}preview/card-scoped.png` },
    });
    expect(JSON.parse(attr(hostEl!, "data-variable-values")!)).toEqual({
      foo: `${prefix}preview/card-host.png`,
    });

    // Direction 2: image in root, same-named string in mounted scene.
    const rootImageInput = `<!doctype html>
<html>
<head>
  <script data-hf-preview-variables>window.__hfVariables=${JSON.stringify({
    foo: `${previewBase}root-override.png`,
  })};</script>
  <script>window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${JSON.stringify(
    {
      main: { foo: `${previewBase}main-scoped.png` },
      card: { foo: `${previewBase}card-scoped.png` },
    },
  )});</script>
</head>
<body>
  <main data-composition-id="main" data-composition-variables='${JSON.stringify(
    [
      {
        id: "foo",
        type: "image",
        label: "Foo",
        default: `${previewBase}root-default.png`,
      },
    ],
  )}'>
    <div id="host" data-composition-id="card" data-composition-variables='${JSON.stringify(
      [
        {
          id: "foo",
          type: "string",
          label: "Foo",
          default: `${previewBase}card-default.png`,
        },
      ],
    )}' data-variable-values='${JSON.stringify({
      foo: `${previewBase}card-host.png`,
    })}'></div>
  </main>
</body>
</html>`;

    const rootImageOutput = rewriteIsolatedPreviewUrls(
      rootImageInput,
      projectId,
      prefix,
    );
    const rootImageDoc = parse(rootImageOutput);
    let rootImageVars = "";
    let scopedImageVars = "";
    let imageHostEl: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(rootImageDoc, (el) => {
      if (attr(el, "id") === "host") imageHostEl = el;
      if (el.tagName === "script") {
        if (attr(el, "data-hf-preview-variables") !== undefined) {
          rootImageVars = textContent(el);
        } else if (textContent(el).includes("__hfVariablesByComp")) {
          scopedImageVars = textContent(el);
        }
      }
    });

    expect(
      JSON.parse(rootImageVars.slice("window.__hfVariables=".length, -1)),
    ).toEqual({
      foo: `${prefix}preview/root-override.png`,
    });
    expect(JSON.parse(scopedImageVars.slice(scopedPrefix.length, -2))).toEqual({
      main: { foo: `${prefix}preview/main-scoped.png` },
      card: { foo: `${previewBase}card-scoped.png` },
    });
    expect(JSON.parse(attr(imageHostEl!, "data-variable-values")!)).toEqual({
      foo: `${previewBase}card-host.png`,
    });
  });

  test("preserves both original and isolated keys for custom exact importmap entries and scopes", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html>
<head>
  <script type="importmap">${JSON.stringify({
    imports: {
      [`${previewBase}alias.js`]: `${previewBase}real.js`,
      [`${previewBase}explicit.js`]: `${previewBase}from-original.js`,
      [`${prefix}preview/explicit.js`]: `${prefix}preview/keep-explicit.js`,
    },
    scopes: {
      [`${previewBase}sub/`]: {
        [`${previewBase}sub/a.js`]: `${previewBase}sub/b.js`,
      },
    },
  })}</script>
</head>
<body></body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    let importMapText = "";
    walkElements(doc, (el) => {
      if (el.tagName === "script" && attr(el, "type") === "importmap") {
        importMapText = textContent(el);
      }
    });

    const parsed = JSON.parse(importMapText) as {
      imports: Record<string, string>;
      scopes: Record<string, Record<string, string>>;
    };
    expect(parsed.imports[`${previewBase}alias.js`]).toBe(
      `${prefix}preview/real.js`,
    );
    expect(parsed.imports[`${prefix}preview/alias.js`]).toBe(
      `${prefix}preview/real.js`,
    );
    expect(parsed.imports[`${previewBase}explicit.js`]).toBe(
      `${prefix}preview/from-original.js`,
    );
    expect(parsed.imports[`${prefix}preview/explicit.js`]).toBe(
      `${prefix}preview/keep-explicit.js`,
    );
    expect(parsed.scopes[`${previewBase}sub/`]).toEqual({
      [`${previewBase}sub/a.js`]: `${prefix}preview/sub/b.js`,
      [`${prefix}preview/sub/a.js`]: `${prefix}preview/sub/b.js`,
    });
    expect(parsed.scopes[`${prefix}preview/sub/`]).toEqual({
      [`${previewBase}sub/a.js`]: `${prefix}preview/sub/b.js`,
      [`${prefix}preview/sub/a.js`]: `${prefix}preview/sub/b.js`,
    });
  });

  test("rewrites quoted and url() candidates inside CSS image-set() without touching type() or content strings", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html>
<head>
  <style>
    .hero { background-image: image-set("${previewBase}a.png" 1x, "${previewBase}b.png" type("image/png") 2x); }
    .mixed { background-image: image-set(url("${previewBase}u.png") 1x, '${previewBase}q.png' type("${previewBase}not-a-url") 2x); }
    .webkit { background-image: -webkit-image-set('${previewBase}w1.png' 1x, "${previewBase}w2.png" 2x); }
    .literal::before { content: 'image-set("${previewBase}a.png" 1x)'; }
  </style>
</head>
<body>
  <div id="inline-set" style='background-image: image-set("${previewBase}inline.png" 1x)'></div>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    let styleText = "";
    let inlineSet: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(doc, (el) => {
      if (el.tagName === "style") styleText = textContent(el);
      if (attr(el, "id") === "inline-set") inlineSet = el;
    });

    expect(styleText).toContain(
      `image-set("${prefix}preview/a.png" 1x, "${prefix}preview/b.png" type("image/png") 2x)`,
    );
    expect(styleText).toContain(
      `image-set(url("${prefix}preview/u.png") 1x, '${prefix}preview/q.png' type("${previewBase}not-a-url") 2x)`,
    );
    expect(styleText).toContain(
      `-webkit-image-set('${prefix}preview/w1.png' 1x, "${prefix}preview/w2.png" 2x)`,
    );
    expect(styleText).toContain(
      `content: 'image-set("${previewBase}a.png" 1x)';`,
    );
    expect(attr(inlineSet!, "style")).toBe(
      `background-image: image-set("${prefix}preview/inline.png" 1x)`,
    );
  });

  test("lets a root string declaration override an html image declaration with the same id", () => {
    const projectId = "p1";
    const previewBase = `/api/projects/${projectId}/preview/`;
    const prefix = "/api/isolated/secret/";
    const input = `<!doctype html>
<html data-composition-variables='${JSON.stringify([
      {
        id: "banner",
        type: "image",
        label: "Banner",
        default: `${previewBase}html-default.png`,
      },
    ])}'>
<head>
  <script data-hf-preview-variables>window.__hfVariables=${JSON.stringify({
    banner: `${previewBase}literal-text.png`,
  })};</script>
</head>
<body>
  <main id="main" data-composition-id="main" data-composition-variables='${JSON.stringify(
    [
      {
        id: "banner",
        type: "string",
        label: "Banner",
        default: `${previewBase}root-string.png`,
      },
    ],
  )}' data-variable-values='${JSON.stringify({
    banner: `${previewBase}root-override.png`,
  })}'></main>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(input, projectId, prefix);
    const doc = parse(output);
    let previewVarsScript = "";
    let mainEl: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(doc, (el) => {
      if (
        el.tagName === "script" &&
        attr(el, "data-hf-preview-variables") !== undefined
      ) {
        previewVarsScript = textContent(el);
      }
      if (attr(el, "id") === "main") mainEl = el;
    });

    expect(
      JSON.parse(previewVarsScript.slice("window.__hfVariables=".length, -1)),
    ).toEqual({
      banner: `${previewBase}literal-text.png`,
    });
    expect(JSON.parse(attr(mainEl!, "data-variable-values")!)).toEqual({
      banner: `${previewBase}root-override.png`,
    });
  });

  test("resolves mounted scene image variables declared on the scene html element after flattening", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "cutroom-preview-urls-"));
    cleanups.push(() => rm(projectDir, { recursive: true, force: true }));
    const projectId = "p1";
    await writeFile(
      join(projectDir, "card.html"),
      `<!doctype html>
<html data-composition-variables='${JSON.stringify([
        {
          id: "picture",
          type: "image",
          label: "Picture",
          default: "a.png",
        },
        {
          id: "caption",
          type: "string",
          label: "Caption",
          default: "hello",
        },
      ])}'>
<body>
  <div id="card" data-composition-id="card" data-width="320" data-height="180" data-duration="2" data-fps="30">
    <img data-var-src="picture" src="a.png">
  </div>
</body>
</html>`,
    );
    const previewBase = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
    const prefix = "/api/isolated/secret/";
    // Compiled flattened output: the scene's <html> wrapper (carrying data-composition-variables)
    // has been discarded, leaving data-composition-file on the host and values in __hfVariablesByComp.
    const compiled = `<!doctype html>
<html>
<head>
  <script>window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${JSON.stringify(
    {
      card: {
        picture: `${previewBase}a.png`,
        caption: `${previewBase}caption.png`,
      },
    },
  )});</script>
</head>
<body>
  <main data-composition-id="main" data-width="320" data-height="180" data-duration="2" data-fps="30">
    <div id="host" data-composition-id="card" data-composition-file="card.html" data-variable-values='${JSON.stringify(
      {
        picture: `${previewBase}override.png`,
        caption: `${previewBase}keep-string.png`,
      },
    )}'><div data-hf-inner-root="true"></div></div>
  </main>
</body>
</html>`;

    const output = rewriteIsolatedPreviewUrls(
      compiled,
      projectId,
      prefix,
      projectDir,
    );
    const doc = parse(output);
    let scopedScript = "";
    let hostEl: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(doc, (el) => {
      if (
        el.tagName === "script" &&
        textContent(el).includes("window.__hfVariablesByComp")
      ) {
        scopedScript = textContent(el);
      }
      if (attr(el, "id") === "host") hostEl = el;
    });

    const scopedPrefix =
      "window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ";
    expect(JSON.parse(scopedScript.slice(scopedPrefix.length, -2))).toEqual({
      card: {
        picture: `${prefix}preview/a.png`,
        caption: `${previewBase}caption.png`,
      },
    });
    expect(JSON.parse(attr(hostEl!, "data-variable-values")!)).toEqual({
      picture: `${prefix}preview/override.png`,
      caption: `${previewBase}keep-string.png`,
    });
  });

  test("resolves nested data-composition-src image overrides on standalone parent scene preview", async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-standalone-src-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const store = await createProjectStore({ dataDir: root });
    cleanups.push(() => store.close());
    const review = createReviewService(store);
    const app = new Hono();
    app.route("/api", createHyperframesApi(store, review));

    const project = await store.create({ name: "Standalone parent scene" });
    const previewBase = `/api/projects/${encodeURIComponent(project.id)}/preview/`;
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-duration="2" data-fps="30">
        <div data-composition-src="parent.html" data-composition-id="parent" data-start="0" data-duration="2"></div>
      </main></body></html>`,
    );
    await writeFile(
      join(project.path, "parent.html"),
      `<!doctype html><html><body><main data-composition-id="parent" data-width="320" data-height="180" data-duration="2" data-fps="30">
        <div id="child-host" data-composition-src="child.html" data-composition-id="child" data-start="0" data-duration="2" data-variable-values='${JSON.stringify(
          {
            picture: `${previewBase}override.png`,
            caption: `${previewBase}keep-caption.png`,
          },
        )}'></div>
      </main></body></html>`,
    );
    await writeFile(
      join(project.path, "child.html"),
      `<!doctype html><html data-composition-variables='${JSON.stringify([
        { id: "picture", type: "image", label: "Picture", default: "a.png" },
        { id: "caption", type: "string", label: "Caption", default: "hi" },
      ])}'><body><div data-composition-id="child" data-width="320" data-height="180" data-duration="2" data-fps="30"><img data-var-src="picture" src="a.png"></div></body></html>`,
    );
    await writeFile(join(project.path, "a.png"), "a");
    await writeFile(join(project.path, "override.png"), "b");

    const isoRes = await app.request(
      `/api/projects/${encodeURIComponent(project.id)}/isolated-preview?composition=parent.html`,
    );
    expect(isoRes.status).toBe(302);
    const location = isoRes.headers.get("location")!;
    const htmlRes = await app.request(location);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    const prefix = new URL(location).pathname.slice(
      0,
      new URL(location).pathname.indexOf("preview"),
    );
    const doc = parse(html);
    let childHost: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(doc, (el) => {
      if (attr(el, "id") === "child-host") childHost = el;
    });
    expect(childHost).toBeDefined();
    expect(JSON.parse(attr(childHost!, "data-variable-values")!)).toEqual({
      picture: `${prefix}preview/override.png`,
      caption: `${previewBase}keep-caption.png`,
    });

    // Direct rewriter check with absolute /api/projects/<id>/preview/ override on data-composition-src.
    const direct = rewriteIsolatedPreviewUrls(
      `<!doctype html><html><body><main data-composition-id="parent"><div id="child-host" data-composition-src="${previewBase}child.html" data-composition-id="child" data-variable-values='${JSON.stringify(
        {
          picture: `${previewBase}override.png`,
          caption: `${previewBase}keep-caption.png`,
        },
      )}'></div></main></body></html>`,
      project.id,
      prefix,
      project.path,
      "parent.html",
    );
    const directDoc = parse(direct);
    let directHost: DefaultTreeAdapterTypes.Element | undefined;
    walkElements(directDoc, (el) => {
      if (attr(el, "id") === "child-host") directHost = el;
    });
    expect(JSON.parse(attr(directHost!, "data-variable-values")!)).toEqual({
      picture: `${prefix}preview/override.png`,
      caption: `${previewBase}keep-caption.png`,
    });
  });

  test("resolves nested parent mounts across rebased, root-relative, sibling, percent-encoded, and prefixed srcs", async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-nested-mounts-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const store = await createProjectStore({ dataDir: root });
    cleanups.push(() => store.close());
    const review = createReviewService(store);
    const app = new Hono();
    app.route("/api", createHyperframesApi(store, review));

    const project = await store.create({ name: "Nested parent mounts" });
    const previewBase = `/api/projects/${encodeURIComponent(project.id)}/preview/`;
    await mkdir(join(project.path, "nested"), { recursive: true });
    await mkdir(join(project.path, "scenes"), { recursive: true });

    const makeChild = (compId: string) =>
      `<!doctype html><html data-composition-variables='${JSON.stringify([
        { id: "hero", type: "image", label: "Hero", default: "a.png" },
        { id: "note", type: "string", label: "Note", default: "text" },
      ])}'><body><div data-composition-id="${compId}" data-width="320" data-height="180" data-duration="2" data-fps="30"><img data-var-src="hero" src="a.png"></div></body></html>`;

    await writeFile(join(project.path, "a.png"), "a");
    await writeFile(join(project.path, "override.png"), "b");
    await writeFile(
      join(project.path, "scenes", "child.html"),
      makeChild("child"),
    );
    await writeFile(
      join(project.path, "scenes", "my child.html"),
      makeChild("spaced"),
    );
    await writeFile(
      join(project.path, "nested", "sibling.html"),
      makeChild("sibling"),
    );
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-duration="2" data-fps="30">
        <div data-composition-src="nested/parent.html" data-composition-id="parent" data-start="0" data-duration="2"></div>
      </main></body></html>`,
    );

    const values = JSON.stringify({
      hero: `${previewBase}override.png`,
      note: `${previewBase}keep-note.png`,
    });
    await writeFile(
      join(project.path, "nested", "parent.html"),
      `<!doctype html><html><body><main data-composition-id="parent" data-width="320" data-height="180" data-duration="2" data-fps="30">
        <div id="mount-parent-rel" data-composition-src="../scenes/child.html" data-composition-id="child" data-start="0" data-duration="2" data-variable-values='${values}'></div>
        <div id="mount-root-rel" data-composition-src="/scenes/child.html" data-composition-id="child" data-start="0" data-duration="2" data-variable-values='${values}'></div>
        <div id="mount-sibling" data-composition-src="sibling.html" data-composition-id="sibling" data-start="0" data-duration="2" data-variable-values='${values}'></div>
        <div id="mount-encoded" data-composition-src="../scenes/my%20child.html" data-composition-id="spaced" data-start="0" data-duration="2" data-variable-values='${values}'></div>
        <div id="mount-preview-prefixed" data-composition-src="${previewBase}scenes/my%20child.html?v=1#top" data-composition-id="spaced" data-start="0" data-duration="2" data-variable-values='${values}'></div>
        <div id="mount-isolated-prefixed" data-composition-src="/api/projects/${encodeURIComponent(project.id)}/isolated-preview/scenes/child.html" data-composition-id="child" data-start="0" data-duration="2" data-variable-values='${values}'></div>
      </main></body></html>`,
    );

    const isoRes = await app.request(
      `/api/projects/${encodeURIComponent(project.id)}/isolated-preview?composition=${encodeURIComponent("nested/parent.html")}`,
    );
    expect(isoRes.status).toBe(302);
    const location = isoRes.headers.get("location")!;
    const htmlRes = await app.request(location);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    const prefix = new URL(location).pathname.slice(
      0,
      new URL(location).pathname.indexOf("preview/"),
    );

    const doc = parse(html);
    const byId = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(doc, (el) => {
      const id = attr(el, "id");
      if (id) byId.set(id, el);
    });

    for (const id of [
      "mount-parent-rel",
      "mount-root-rel",
      "mount-sibling",
      "mount-encoded",
      "mount-preview-prefixed",
      "mount-isolated-prefixed",
    ]) {
      expect(JSON.parse(attr(byId.get(id)!, "data-variable-values")!)).toEqual({
        hero: `${prefix}preview/override.png`,
        note: `${previewBase}keep-note.png`,
      });
    }
    expect(
      attr(byId.get("mount-isolated-prefixed")!, "data-composition-src"),
    ).toBe(`${prefix}preview/scenes/child.html`);

    // Void element carrying data-composition-file (with or without trailing slash, including nested
    // inside an enclosing mount) must not throw "No end tag" or pop the enclosing mount scope.
    const voidHtml = rewriteIsolatedPreviewUrls(
      `<!doctype html><html><body><main data-composition-id="parent" data-variables='[{"id":"hero","type":"string","default":"x"}]'>
        <img id="void-mount" src="${previewBase}override.png" data-composition-file="scenes/child.html" data-composition-id="child" data-variable-values='${values}'>
        <div id="after-void" data-composition-id="parent" data-variable-values='${values}'></div>
        <div id="outer-mount" data-composition-file="scenes/child.html" data-composition-id="child">
          <img id="nested-self-closing" src="${previewBase}override.png" data-composition-file="nested/sibling.html" data-composition-id="sibling" />
          <div id="after-nested-self-closing" data-variable-values='${values}'></div>
        </div>
      </main></body></html>`,
      project.id,
      prefix,
      project.path,
      "nested/parent.html",
    );
    const voidDoc = parse(voidHtml);
    const voidById = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(voidDoc, (el) => {
      const id = attr(el, "id");
      if (id) voidById.set(id, el);
    });
    expect(attr(voidById.get("void-mount")!, "src")).toBe(
      `${prefix}preview/override.png`,
    );
    expect(
      JSON.parse(attr(voidById.get("void-mount")!, "data-variable-values")!),
    ).toEqual({
      hero: `${prefix}preview/override.png`,
      note: `${previewBase}keep-note.png`,
    });
    expect(
      JSON.parse(attr(voidById.get("after-void")!, "data-variable-values")!),
    ).toEqual({
      hero: `${previewBase}override.png`,
      note: `${previewBase}keep-note.png`,
    });
    expect(
      JSON.parse(
        attr(
          voidById.get("after-nested-self-closing")!,
          "data-variable-values",
        )!,
      ),
    ).toEqual({
      hero: `${prefix}preview/override.png`,
      note: `${previewBase}keep-note.png`,
    });

    // Direct rewriter check with unrebased paths and isolated-prefix src.
    const direct = rewriteIsolatedPreviewUrls(
      `<!doctype html><html><body><main data-composition-id="parent">
        <div id="direct-root-rel" data-composition-src="/scenes/child.html" data-composition-id="child" data-variable-values='${values}'></div>
        <div id="direct-sibling" data-composition-src="sibling.html" data-composition-id="sibling" data-variable-values='${values}'></div>
        <div id="direct-encoded" data-composition-src="scenes/my%20child.html" data-composition-id="spaced" data-variable-values='${values}'></div>
        <div id="direct-iso-base" data-composition-src="${prefix}preview/scenes/child.html" data-composition-id="child" data-variable-values='${values}'></div>
      </main></body></html>`,
      project.id,
      prefix,
      project.path,
      "nested/parent.html",
    );
    const directDoc = parse(direct);
    const directById = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(directDoc, (el) => {
      const id = attr(el, "id");
      if (id) directById.set(id, el);
    });
    for (const id of [
      "direct-root-rel",
      "direct-sibling",
      "direct-encoded",
      "direct-iso-base",
    ]) {
      expect(
        JSON.parse(attr(directById.get(id)!, "data-variable-values")!),
      ).toEqual({
        hero: `${prefix}preview/override.png`,
        note: `${previewBase}keep-note.png`,
      });
    }
  });

  test("keeps per-file variable types isolated when two child mounts share a composition id", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "cutroom-shared-compid-"));
    cleanups.push(() => rm(projectDir, { recursive: true, force: true }));
    const projectId = "p1";
    const previewBase = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
    const prefix = "/api/isolated/secret/";

    await writeFile(
      join(projectDir, "child-a.html"),
      `<!doctype html><html data-composition-variables='${JSON.stringify([
        { id: "hero", type: "image", label: "Hero", default: "a.png" },
      ])}'><body><div data-composition-id="card" data-width="320" data-height="180" data-duration="2" data-fps="30"><img data-var-src="hero" src="a.png"></div></body></html>`,
    );
    await writeFile(
      join(projectDir, "child-b.html"),
      `<!doctype html><html data-composition-variables='${JSON.stringify([
        { id: "hero", type: "string", label: "Hero", default: "text" },
      ])}'><body><div data-composition-id="card" data-width="320" data-height="180" data-duration="2" data-fps="30"><p data-var="hero"></p></div></body></html>`,
    );

    const aValues = JSON.stringify({ hero: `${previewBase}a.png` });
    const bValues = JSON.stringify({ hero: `${previewBase}b.png` });

    // Runtime data-composition-src mounts sharing data-composition-id="card".
    const runtimeHtml = `<!doctype html><html><body><main data-composition-id="main">
      <div id="src-a" data-composition-id="card" data-composition-src="child-a.html" data-variable-values='${aValues}'></div>
      <div id="src-b" data-composition-id="card" data-composition-src="child-b.html" data-variable-values='${bValues}'></div>
    </main></body></html>`;

    const runtimeOut = rewriteIsolatedPreviewUrls(
      runtimeHtml,
      projectId,
      prefix,
      projectDir,
    );
    const runtimeDoc = parse(runtimeOut);
    const runtimeById = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(runtimeDoc, (el) => {
      const id = attr(el, "id");
      if (id) runtimeById.set(id, el);
    });
    expect(
      JSON.parse(attr(runtimeById.get("src-a")!, "data-variable-values")!),
    ).toEqual({
      hero: `${prefix}preview/a.png`,
    });
    expect(
      JSON.parse(attr(runtimeById.get("src-b")!, "data-variable-values")!),
    ).toEqual({
      hero: `${previewBase}b.png`,
    });

    // Flattened data-composition-file mounts (and inner descendants) sharing data-composition-id="card".
    const flattenedHtml = `<!doctype html><html><body><main data-composition-id="main">
      <div id="flat-a" data-composition-id="card" data-composition-file="child-a.html" data-variable-values='${aValues}'>
        <div data-hf-inner-root="true">
          <div id="inner-a" data-variable-values='${aValues}'></div>
        </div>
      </div>
      <div id="flat-b" data-composition-id="card" data-composition-file="child-b.html" data-variable-values='${bValues}'>
        <div data-hf-inner-root="true">
          <div id="inner-b" data-variable-values='${bValues}'></div>
        </div>
      </div>
    </main></body></html>`;

    const flattenedOut = rewriteIsolatedPreviewUrls(
      flattenedHtml,
      projectId,
      prefix,
      projectDir,
    );
    const flattenedDoc = parse(flattenedOut);
    const flattenedById = new Map<string, DefaultTreeAdapterTypes.Element>();
    walkElements(flattenedDoc, (el) => {
      const id = attr(el, "id");
      if (id) flattenedById.set(id, el);
    });
    expect(
      JSON.parse(attr(flattenedById.get("flat-a")!, "data-variable-values")!),
    ).toEqual({
      hero: `${prefix}preview/a.png`,
    });
    expect(
      JSON.parse(attr(flattenedById.get("inner-a")!, "data-variable-values")!),
    ).toEqual({
      hero: `${prefix}preview/a.png`,
    });
    expect(
      JSON.parse(attr(flattenedById.get("flat-b")!, "data-variable-values")!),
    ).toEqual({
      hero: `${previewBase}b.png`,
    });
    expect(
      JSON.parse(attr(flattenedById.get("inner-b")!, "data-variable-values")!),
    ).toEqual({
      hero: `${previewBase}b.png`,
    });
  });
});
