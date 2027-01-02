import { readFileSync } from "node:fs";

/**
 * A small HyperFrames registry served through an injected fetch, so library tests never reach
 * the network. Each file is what the real registry serves, cut down.
 */
export const REF = "v0.10.87";
export const COMMIT = "098a01112dba6063d6c966086c9f1edab8f8b7da";
const BASE = `https://raw.githubusercontent.com/heygen-com/hyperframes/${COMMIT}/registry/`;
const CDN = "https://static.heygen.ai/hyperframes-oss/";

export const blockHtml = `<!doctype html>
<html><head><meta charset="UTF-8" /><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script></head>
<body><div id="root" data-composition-id="lt-clean-bar" data-start="0" data-duration="4" data-width="1920" data-height="1080"
data-composition-variables='[{"id":"name","type":"string","label":"Name","default":"Name Surname"}]'>
<div class="bar"><img src="../assets/lt/bar.png" /><span data-var-text="name">Name Surname</span></div>
<script>window.__timelines = window.__timelines || {}; window.__timelines["lt-clean-bar"] = gsap.timeline({ paused: true });</script>
</div></body></html>
`;

export const fragmentHtml = `<!--
  Blur In.
-->
<div data-hf-ui-root class="hf-ui-blur-in"><span>Design</span> <span>systems</span></div>
<style>.hf-ui-blur-in span { display: inline-block; font-family: Inter; }</style>
<script>(function () { var vars = window.__hyperframes ? window.__hyperframes.getVariables() : {}; })();</script>
<!--
  Timeline integration:
  tl.fromTo('.hf-ui-blur-in span', { opacity: 0 }, { opacity: 1, duration: 0.36, stagger: 0.04 }, startTime);
-->
`;

const grainHtml = `<!doctype html><html><body><div id="root" data-composition-id="grain" data-duration="4" data-width="1920" data-height="1080"><div class="grain"></div>
<script>window.__timelines = window.__timelines || {}; window.__timelines.grain = { pause() {}, seek() {}, duration: () => 4 };</script></div></body></html>`;

/** An effect to paste into a page that has elements for it; it draws nothing itself. */
const effectHtml = `<!--
  Usage: <div data-composition-id="root"><p data-halo>Words</p></div>
-->
<style>[data-halo] { filter: drop-shadow(0 0 9px white); }</style>
<script>document.querySelectorAll("[data-halo]");</script>`;

/** A lower third that writes its words into the scene, as most of the registry's do. */
export const plainHtml = `<!doctype html><html><body><div id="root" data-composition-id="lt-plain" data-duration="3" data-width="1920" data-height="1080"><div id="lt-name">Maya Chen</div><div id="lt-sw-fill">on screen</div></div></body></html>`;

const items: Record<string, unknown> = {
  "blocks/lt-plain": {
    name: "lt-plain",
    type: "hyperframes:block",
    title: "lt-plain",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "lt-plain.html",
        target: "compositions/lt-plain.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/lt-clean-bar": {
    name: "lt-clean-bar",
    type: "hyperframes:block",
    title: "Lower Third — Clean Bar",
    description: "Minimal white-card lower third",
    tags: ["lower-third", "overlay"],
    license: "Apache-2.0",
    author: "HeyGen",
    dimensions: { width: 1920, height: 1080 },
    duration: 4.8,
    variables: [
      { id: "name", type: "string", label: "Name", default: "Name Surname" },
    ],
    files: [
      {
        path: "lt-clean-bar.html",
        target: "compositions/lt-clean-bar.html",
        type: "hyperframes:composition",
      },
      {
        path: "bar.png",
        url: `${CDN}registry/blocks/lt-clean-bar/bar.png`,
        target: "assets/lt/bar.png",
        type: "hyperframes:asset",
      },
      {
        path: "TEMPLATE.md",
        target: "TEMPLATE.md",
        type: "hyperframes:asset",
      },
    ],
    preview: { poster: `${CDN}docs/images/catalog/blocks/lt-clean-bar.png` },
  },
  "components/blur-in": {
    name: "blur-in",
    type: "hyperframes:component",
    title: "Blur In",
    description: "Words resolve out of blur",
    tags: ["text-effect"],
    variables: [
      {
        id: "size",
        type: "number",
        label: "Size",
        default: 52,
        min: 24,
        max: 120,
      },
    ],
    files: [
      {
        path: "blur-in.html",
        target: "compositions/components/blur-in.html",
        type: "hyperframes:snippet",
      },
    ],
  },
  "components/grain": {
    name: "grain",
    type: "hyperframes:component",
    title: "Grain",
    description: "Film grain over the frame",
    tags: ["effect", "grain"],
    files: [
      {
        path: "grain.html",
        target: "compositions/components/grain.html",
        type: "hyperframes:snippet",
      },
    ],
  },
  "components/motion-blur": {
    name: "motion-blur",
    type: "hyperframes:component",
    title: "Motion Blur",
    description: "For elements of your own",
    tags: ["effect"],
    files: [
      {
        path: "motion-blur.html",
        target: "compositions/components/motion-blur.html",
        type: "hyperframes:snippet",
      },
    ],
  },
  "components/halo": {
    name: "halo",
    type: "hyperframes:component",
    title: "Halo",
    description: "For elements of your own",
    tags: ["effect"],
    files: [
      {
        path: "halo.html",
        target: "compositions/components/halo.html",
        type: "hyperframes:snippet",
      },
    ],
  },
  "blocks/old-title": {
    name: "old-title",
    type: "hyperframes:block",
    title: "Old Title",
    description: "Replaced",
    tags: ["title-card"],
    deprecated: "Use title-card instead",
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "a.html",
        target: "compositions/a.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/future-chart": {
    name: "future-chart",
    type: "hyperframes:block",
    title: "Future Chart",
    description: "Needs a newer runtime",
    tags: ["chart"],
    minCliVersion: "0.11.0",
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "c.html",
        target: "compositions/c.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/escape": {
    name: "escape",
    type: "hyperframes:block",
    title: "escape",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "e.html",
        target: "../outside.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/root-config": {
    name: "root-config",
    type: "hyperframes:block",
    title: "root-config",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "r.html",
        target: "compositions/r.html",
        type: "hyperframes:composition",
      },
      { path: "bunfig.toml", target: "bunfig.toml", type: "hyperframes:asset" },
    ],
  },
  "blocks/node-modules": {
    name: "node-modules",
    type: "hyperframes:block",
    title: "node-modules",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "n.html",
        target: "compositions/n.html",
        type: "hyperframes:composition",
      },
      {
        path: "index.js",
        target: "assets/node_modules/pkg/index.js",
        type: "hyperframes:asset",
      },
    ],
  },
  "blocks/cdn-code": {
    name: "cdn-code",
    type: "hyperframes:block",
    title: "cdn-code",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "c.html",
        target: "compositions/cdn-code.html",
        type: "hyperframes:composition",
      },
      {
        path: "x.js",
        url: `${CDN}registry/x.js`,
        target: "compositions/lib/x.js",
        type: "hyperframes:asset",
      },
    ],
  },
  "blocks/elsewhere": {
    name: "elsewhere",
    type: "hyperframes:block",
    title: "elsewhere",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "x.html",
        target: "compositions/elsewhere.html",
        type: "hyperframes:composition",
      },
      {
        path: "bar.png",
        // Pinned by hash for a scene's own script, which a manifest's file is not checked against.
        url: "https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-500-normal.woff2",
        target: "assets/elsewhere.png",
        type: "hyperframes:asset",
      },
    ],
  },
  "blocks/globe": {
    name: "globe",
    type: "hyperframes:block",
    title: "globe",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "globe.html",
        target: "compositions/globe.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/pinned": {
    name: "pinned",
    type: "hyperframes:block",
    title: "pinned",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "pinned.html",
        target: "compositions/pinned.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/swapped": {
    name: "swapped",
    type: "hyperframes:block",
    title: "swapped",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "swapped.html",
        target: "compositions/swapped.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/eased": {
    name: "eased",
    type: "hyperframes:block",
    title: "eased",
    description: "A fixture block",
    tags: ["transition"],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "eased.html",
        target: "compositions/eased.html",
        type: "hyperframes:composition",
      },
    ],
  },
  "blocks/redirected": {
    name: "redirected",
    type: "hyperframes:block",
    title: "redirected",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    preview: { poster: `${CDN}docs/far.png` },
    files: [
      {
        path: "redirected.html",
        target: "compositions/redirected.html",
        type: "hyperframes:composition",
      },
      {
        path: "far.png",
        url: `${CDN}registry/far.png`,
        target: "assets/far.png",
        type: "hyperframes:asset",
      },
    ],
  },
  "blocks/oversize": {
    name: "oversize",
    type: "hyperframes:block",
    title: "oversize",
    description: "A fixture block",
    tags: [],
    dimensions: { width: 1920, height: 1080 },
    duration: 3,
    files: [
      {
        path: "oversize.html",
        target: "compositions/oversize.html",
        type: "hyperframes:composition",
      },
      {
        path: "huge.png",
        url: `${CDN}registry/huge.png`,
        target: "assets/huge.png",
        type: "hyperframes:asset",
      },
    ],
  },
};

const THREE = "https://cdn.jsdelivr.net/npm/three@0.147.0/examples/js/";

const page = (id: string, body = "") =>
  `<!doctype html><html><body><div id="root" data-composition-id="${id}" data-duration="3" data-width="1920" data-height="1080">${body}</div></body></html>`;

const files: Record<string, string> = {
  [`${BASE}blocks/lt-clean-bar/lt-clean-bar.html`]: blockHtml,
  [`${CDN}registry/blocks/lt-clean-bar/bar.png`]: "PNG bytes",
  [`${BASE}blocks/lt-clean-bar/TEMPLATE.md`]: "# Template",
  [`${BASE}components/blur-in/blur-in.html`]: fragmentHtml,
  [`${BASE}components/grain/grain.html`]: grainHtml,
  [`${BASE}components/motion-blur/motion-blur.html`]: effectHtml,
  [`${BASE}components/halo/halo.html`]: effectHtml,
  [`${CDN}docs/images/catalog/blocks/lt-clean-bar.png`]: "poster bytes",
  [`${BASE}blocks/old-title/a.html`]: page("old-title"),
  [`${BASE}blocks/future-chart/c.html`]: page("future-chart"),
  [`${BASE}blocks/elsewhere/x.html`]: page("elsewhere"),
  "https://example.com/bar.png": "PNG bytes",
  [`${BASE}blocks/globe/globe.html`]: page(
    "globe",
    '<script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script>',
  ),
  [`${BASE}blocks/pinned/pinned.html`]: page(
    "pinned",
    `<script src="${THREE}shaders/CopyShader.js"></script>`,
  ),
  [`${THREE}shaders/CopyShader.js`]: readFileSync(
    new URL("fixtures/three-copy-shader.txt", import.meta.url),
    "utf8",
  ),
  [`${BASE}blocks/swapped/swapped.html`]: page(
    "swapped",
    `<script src="${THREE}postprocessing/RenderPass.js"></script>`,
  ),
  [`${THREE}postprocessing/RenderPass.js`]: "other bytes",
  [`${BASE}blocks/eased/eased.html`]: page(
    "eased",
    '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/CustomEase.min.js"></script><link rel="preconnect" href="https://fonts.gstatic.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&amp;display=block">',
  ),
  [`${BASE}blocks/lt-plain/lt-plain.html`]: plainHtml,
  [`${BASE}blocks/redirected/redirected.html`]: page("redirected"),
  [`${BASE}blocks/oversize/oversize.html`]: page("oversize"),
};

/** Files whose answer is not a plain body: a redirect, or a size beyond any cap. */
const special: Record<string, () => Response> = {
  [`${CDN}registry/far.png`]: () =>
    new Response("", {
      status: 302,
      headers: { location: "https://example.com/far.png" },
    }),
  [`${CDN}docs/far.png`]: () =>
    new Response("", {
      status: 302,
      headers: { location: "https://example.com/far.png" },
    }),
  // A body that runs past the 64 MB file cap, without the test holding 64 MB.
  [`${CDN}registry/huge.png`]: () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        },
      }),
    ),
};

/** The registry, served by URL; `offline` makes every request fail as a dropped network does. */
export function registryFetch() {
  const state = { offline: false, requests: [] as string[] };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    state.requests.push(url);
    if (state.offline) throw new TypeError("fetch failed");
    if (url === `${BASE}registry.json`)
      return Response.json({
        name: "hyperframes",
        homepage: "https://hyperframes.heygen.com",
        items: [
          ...Object.keys(items).map((key) => {
            const [dir, name] = key.split("/");
            return {
              name,
              type:
                dir === "blocks"
                  ? "hyperframes:block"
                  : "hyperframes:component",
            };
          }),
          { name: "starter", type: "hyperframes:example" },
        ],
      });
    const item =
      /registry\/(blocks|components)\/([^/]+)\/registry-item\.json$/.exec(url);
    if (item && url.startsWith(BASE)) {
      const value = items[`${item[1]}/${item[2]}`];
      return value ? Response.json(value) : new Response("", { status: 404 });
    }
    const answer = special[url];
    if (answer) return answer();
    const body = files[url];
    return body === undefined
      ? new Response("", { status: 404 })
      : new Response(body);
  }) as typeof fetch;
  return { fetchImpl, state };
}
