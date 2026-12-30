import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  rm,
  chmod,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { previewDependencies } from "../src/server/hyperframes/previewTiming";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { test, expect, spyOn } from "bun:test";
import { Hono } from "hono";
import * as timingWork from "../src/server/hyperframes/previewTiming";
import * as hyperframes from "@hyperframes/studio-server";
import { createMediaService } from "../src/server/media/service";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createProjectStore } from "../src/server/projects/store";
import { createReviewService } from "../src/server/projects/review";
import {
  liveUpdatePlan,
  previewDocument,
} from "../src/server/hyperframes/previewBridge";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { cutTitle, defaultTitle } from "../src/shared/timeline/title";
import type { Title } from "../src/shared/timeline/schema";
import { PreviewTimingSchema } from "../src/shared/preview";
import type { PreviewTiming } from "../src/shared/preview";
import { z } from "zod";
import { renderCaptions } from "../src/server/captions/captions";
import { trackStackingStyle } from "../src/server/timeline/composition";
import { transitionStyle } from "../src/server/timeline/transitions";
import { projectFixture } from "./project-fixture";

test("the first usable recording wakes the preview even if another copy is still queued", async () => {
  const { store, app, review, close } = await projectFixture();
  const media = createMediaService();
  const slow = Promise.withResolvers<boolean>();
  const editor = createHyperframesApi(store, review, {
    ...media,
    async sound(_project, path, options) {
      options?.pending?.push(
        path === "queued.mkv"
          ? slow.promise
          : Promise.resolve(path === "ready.mkv"),
      );
      return null;
    },
  });
  app.route("/api", editor);
  try {
    const project = await store.create({
      name: "Recordings",
      width: 320,
      height: 240,
      duration: 3,
    });
    const clips = ["failed", "ready", "queued"].map(
      (id, i) =>
        `<audio id="${id}" src="${id}.mkv" data-start="${i}" data-duration="1" data-track-index="0"></audio>`,
    );
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="3">${clips.join("")}</main>`,
    );
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=recordings`,
    );
    const url = redirect.headers.get("location")!;
    const page = await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(page.status).toBe(200);
    const response = await app.request(`${url}&cutroom-audio-ready=1`, {
      signal: AbortSignal.timeout(1500),
    });
    expect(await response.json()).toEqual({ ready: true });
  } finally {
    slow.resolve(false);
    await media.dispose();
    await close();
  }
});

test("concurrent timing readers share approval when the compiled cache cannot finalize", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-shared-timing-"));
  const persisted = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let block = false;
  const store = {
    ...persisted,
    async document(...args: Parameters<typeof persisted.document>) {
      const document = await persisted.document(...args);
      if (block) {
        block = false;
        entered.resolve();
        await release.promise;
      }
      return document;
    },
  };
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signed = Promise.withResolvers<void>();
  let observeSignature = false;
  const signature = hyperframes.createProjectSignatureAsync;
  const signatureSpy = spyOn(
    hyperframes,
    "createProjectSignatureAsync",
  ).mockImplementation(async (...args) => {
    const result = await signature(...args);
    if (observeSignature) signed.resolve();
    return result;
  });
  try {
    const project = await store.create({
      name: "Shared timing",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    // A second body child keeps this document on the compiler path.
    const html =
      '<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="2">Words</div></main><aside hidden></aside></body></html>';
    await writeFile(path, html);
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      expect(
        (
          await app.request(url, {
            headers: {
              "sec-fetch-dest": "iframe",
              "sec-fetch-site": "same-origin",
            },
          })
        ).status,
      ).toBe(200);
      expect(
        await (await app.request(`${url}&cutroom-status=1`)).json(),
      ).toEqual({ allowed: true });
      return url;
    };
    const urls = await Promise.all([load("one"), load("two")]);
    await writeFile(path, html.replace('data-start="0"', 'data-start="1"'));
    block = true;
    const first = app.request(`${urls[0]}&cutroom-timing=1`);
    await entered.promise;
    observeSignature = true;
    const second = app.request(`${urls[1]}&cutroom-timing=1`);
    await signed.promise;
    // App metadata changes the upstream cache key, but not the canonical picture.
    const settings = join(project.path, "cutroom.json");
    await writeFile(settings, (await readFile(settings, "utf8")) + "\n");
    release.resolve();
    const body = z.object({
      live: z.literal(true),
      timing: PreviewTimingSchema.nullable(),
    });
    for (const response of await Promise.all([first, second])) {
      expect(response.status).toBe(200);
      const result = body.parse(await response.json());
      expect(result.timing).not.toBeNull();
      expect(result.timing?.clips[0]?.values["data-start"]).toBe("1");
    }
  } finally {
    release.resolve();
    signatureSpy.mockRestore();
    await editor.dispose();
    await persisted.close();
    await rm(root, { recursive: true, force: true });
  }
});

const snapshot = (html: string, dependencies = "") => {
  const { timing } = previewDocument(html, "index.html", dependencies);
  if (!timing)
    throw new Error("Expected an explicitly enabled timing snapshot");
  return timing;
};

const source = `<html><head><style>video { position:absolute }</style></head><body><main data-composition-id="main" data-fps="30000/1001" data-duration="10"><video id="v" data-start="0" data-duration="2.535867" data-media-start="0" src="a.mp4" data-link="pair"></video><audio id="a" data-start="0" data-duration="2.535867" data-media-start="0" src="a.mp4" data-link="pair"></audio><div id="title" class="clip" data-start="0" data-duration="2">Words</div></main><script>window.answer=42</script></body></html>`;

test("every preview installs the capture controller, so a first look drafts before it is saved; a first adjustment still reloads", () => {
  for (const composition of ["index.html", "compositions/scene.html"])
    expect(previewDocument(source, composition, "stable").html).toContain(
      "function adjustmentCapture",
    );
  const plain = previewDocument(source, "index.html", "stable");
  const adjustment =
    '<div id="look" class="clip" data-cutroom-adjustment data-track-index="2" data-start="1" data-duration="2"></div>';
  const layered = previewDocument(
    source.replace("</main>", adjustment + "</main>"),
    "index.html",
    "stable",
  );
  expect(layered.timing?.structure).not.toBe(plain.timing?.structure);
});

test("saved timing snapshots use the fresh preview's rational boundaries and include linked partners", () => {
  const before = snapshot(source);
  const after = snapshot(
    source
      .replaceAll('data-start="0"', 'data-start="0.033367"')
      .replaceAll('data-media-start="0"', 'data-media-start="1"'),
  );
  expect(after.structure).toBe(before.structure);
  expect(after.revision).not.toBe(before.revision);
  expect(after.clips.map((clip) => clip.id)).toEqual(["v", "a", "title"]);
  expect(Number(after.clips[0]!.values["data-start"])).toBe(1001 / 30000);
  expect(after.clips[0]!.values).toEqual(after.clips[1]!.values);
});

/** What a loaded `before` document does when `after` is saved: reload, or the in-place plan. */
const liveChange = (before: string, after: string) => {
  const [from, to] = [snapshot(before), snapshot(after)];
  if (from.structure !== to.structure) return "reload";
  const plan = liveUpdatePlan(from.clips, to.clips);
  return "refuse" in plan ? "reload" : plan;
};

for (const [name, change] of [
  ["script", source.replace("answer=42", "answer=43")],
  ["CSS", source.replace("position:absolute", "position:fixed")],
  [
    "sub-composition",
    source.replace(
      'id="title"',
      'id="title" data-composition-src="nested.html"',
    ),
  ],
  ["order", source.replace(/(<video.*?<\/video>)(<audio.*?<\/audio>)/, "$2$1")],
] as const)
  test(`${name} changes require a fresh document`, () => {
    expect(liveChange(source, change)).toBe("reload");
  });

test("removing clips and changing the composition's length keep the loaded document", () => {
  const shorter = source
    .replace(/<audio.*?<\/audio>/, "")
    .replace('data-duration="10"', 'data-duration="7.5"');
  expect(liveChange(source, shorter)).toEqual({ remove: ["a"], insert: [] });
  expect(snapshot(shorter).duration).toBe("7.5");
  // Undo adds it back after the clip that was before it.
  expect(liveChange(shorter, source)).toEqual({
    remove: [],
    insert: [{ id: "a", after: "v", before: null }],
  });
  expect(snapshot(source).clips.find(({ id }) => id === "a")?.html).toBe(
    '<audio crossorigin="anonymous" preload="none" data-hf-cutroom-clip-id="a" id="a" data-start="0" data-duration="2.5358666666666667" data-media-start="0" src="a.mp4" data-link="pair"></audio>',
  );
});

test("a look's length travels with the timing, so an edit that changes the timeline's length keeps the loaded document", () => {
  const look = (seconds: string) =>
    `<div id="cutroom-look" class="clip" data-cutroom-adjustment data-cutroom-look data-start="0" data-duration="${seconds}" data-track-index="3" data-color-grading='{"adjust":{"contrast":0.1}}'></div></main>`;
  // A root written by hand can disagree with the look's six decimals until Cutroom writes it.
  const graded = source
    .replace('data-duration="10"', 'data-duration="9.9999999"')
    .replace("</main>", look("10"));
  const shorter = source
    .replace(/<audio.*?<\/audio>/, "")
    .replace('data-duration="10"', 'data-duration="7.5"')
    .replace("</main>", look("7.5"));
  expect(liveChange(graded, shorter)).toEqual({ remove: ["a"], insert: [] });
  expect(snapshot(shorter).lookDuration).toBe("7.5");
  expect(liveChange(shorter, graded)).not.toBe("reload");
  // Its grade is still structure.
  expect(liveChange(graded, graded.replace("contrast", "saturation"))).toBe(
    "reload",
  );
});

test("added clips go next to a clip that stays in their gap, and changed clips are added again", () => {
  const split = source.replace(
    /(<video.*?<\/video>)/,
    '$1<video id="v-2" data-start="1" data-duration="1.5" data-media-start="1" src="a.mp4"></video>',
  );
  expect(liveChange(source, split)).toEqual({
    remove: [],
    insert: [{ id: "v-2", after: "v", before: null }],
  });
  // Added first in the gap: before the clip that follows it, nearest first.
  const ahead = source.replace(
    "<video",
    '<div id="t1" data-start="0" data-duration="1">One</div><div id="t2" data-start="0" data-duration="1">Two</div><video',
  );
  expect(liveChange(source, ahead)).toEqual({
    remove: [],
    insert: [
      { id: "t2", after: null, before: "v" },
      { id: "t1", after: null, before: "t2" },
    ],
  });
  // Turning a clip off changes its other attributes, so it is replaced where it was.
  const off = source.replace('id="a"', 'id="a" data-hidden=""');
  expect(liveChange(source, off)).toEqual({
    remove: ["a"],
    insert: [{ id: "a", after: "v", before: null }],
  });
  for (const changed of [
    source.replace('src="a.mp4"', 'src="b.mp4"'),
    source.replace('id="v"', 'id="v" data-track-index="2"'),
  ])
    expect(liveChange(source, changed)).toEqual({
      remove: ["v"],
      insert: [{ id: "v", after: null, before: "a" }],
    });
  expect(liveChange(source, source.replace("Words", "Other"))).toEqual({
    remove: ["title"],
    insert: [{ id: "title", after: "a", before: null }],
  });
  // With nothing staying in a gap, the added clips have no neighbour to go next to.
  const empty = source.replace(
    /<video.*?<\/video>|<audio.*?<\/audio>|<div id="title".*?<\/div>/g,
    "",
  );
  expect(liveChange(empty, source)).toBe("reload");
});

test("a clip added right after generated captions or a scene goes after their host; other structure there still reloads", () => {
  const captions = (kind = ' data-track-kind="captions"') =>
    `\n<div id="subs" class="clip" data-composition-id="subs" data-start="0" data-duration="10" data-track-index="3"${kind}><div class="caption-group clip" data-start="0" data-duration="1">Hi</div></div>`;
  const title = (id: string) =>
    `\n<div id="${id}" class="clip" data-start="1" data-duration="2">New</div>`;
  const saved = (...parts: string[]) =>
    source.replace("</main>", `${parts.join("")}\n</main>`);
  expect(liveChange(saved(captions()), saved(captions(), title("t1")))).toEqual(
    { remove: [], insert: [{ id: "t1", after: "subs", before: null }] },
  );
  // Undo takes it out again, and the next title goes beside the first one.
  expect(liveChange(saved(captions(), title("t1")), saved(captions()))).toEqual(
    { remove: ["t1"], insert: [] },
  );
  expect(
    liveChange(
      saved(captions(), title("t1")),
      saved(captions(), title("t1"), title("t2")),
    ),
  ).toEqual({ remove: [], insert: [{ id: "t2", after: "t1", before: null }] });
  expect(
    liveChange(saved(captions("")), saved(captions(""), title("t1"))),
  ).toEqual({
    remove: [],
    insert: [{ id: "t1", after: "subs", before: null }],
  });
  // Only a host is a known place: anything between reloads.
  expect(
    liveChange(
      saved(captions(), "<span></span>"),
      saved(captions(), "<span></span>", title("t1")),
    ),
  ).toBe("reload");
  // A host the page lists as a clip cannot be the place an added clip follows.
  const [v, a, words] = snapshot(source).clips;
  expect(
    liveUpdatePlan(
      [v!, a!],
      [v!, a!, { ...words!, slot: "9:0", follows: "v" }],
    ),
  ).toEqual({ refuse: "Added clips need a fresh document." });
});

test("a new track's stacking rule travels with the timing; other stacking CSS reloads", () => {
  const stacking = (tracks: number[], extra = "") =>
    trackStackingStyle("main", tracks).replace("</style>", `${extra}</style>`);
  const saved = (tracks: number[], extra = "", clips = "") =>
    source
      .replace("<head>", `<head>${stacking(tracks, extra)}`)
      .replace("</main>", `${clips}</main>`);
  const title = `<div id="t1" class="clip" data-start="1" data-duration="2" data-track-index="3">New</div>`;
  expect(liveChange(saved([0, 1, 2]), saved([0, 1, 2, 3], "", title))).toEqual({
    remove: [],
    insert: [{ id: "t1", after: "title", before: null }],
  });
  expect(snapshot(saved([0, 1, 2, 3])).trackStyle).toContain(
    '[data-track-index="3"]',
  );
  // Undo takes the rule out with the title.
  expect(liveChange(saved([0, 1, 2, 3], "", title), saved([0, 1, 2]))).toEqual({
    remove: ["t1"],
    insert: [],
  });
  // Rules Cutroom does not write, and CSS beside its own, stay structure.
  expect(
    liveChange(
      saved([0, 1, 2]),
      saved([0, 1, 2]).replace("z-index:2}", "z-index:9}"),
    ),
  ).toBe("reload");
  expect(liveChange(saved([0, 1, 2], "p{}"), saved([0, 1, 2], "q{}"))).toBe(
    "reload",
  );
});

test("a removed clip takes the whitespace before it, so indented sources stay live", () => {
  const indented = source.replace(/(<video|<audio|<div)/g, "\n    $1");
  const lifted = indented.replace(/\n {4}<audio.*?<\/audio>/, "");
  expect(liveChange(indented, lifted)).toEqual({ remove: ["a"], insert: [] });
  expect(snapshot(indented).clips.map(({ space }) => space)).toEqual([
    "\n    ",
    "\n    ",
    "\n    ",
  ]);
  // Whitespace left behind joins the next clip's, so that clip comes back with it.
  const leftBehind = indented.replace(/<audio.*?<\/audio>/, "");
  expect(liveChange(indented, leftBehind)).toEqual({
    remove: ["a", "title"],
    insert: [{ id: "title", after: "v", before: null }],
  });
});

test("a clip holding a stylesheet is structure, so CSS inside it reloads", () => {
  const styled = (css: string) =>
    source.replace("Words</div>", `<style>${css}</style>Words</div>`);
  const before = styled("main{background:#111}");
  expect(snapshot(before).clips.find(({ id }) => id === "title")?.slot).toBe(
    null,
  );
  expect(
    liveChange(
      before,
      styled(
        "video{animation:spin 2s infinite}@keyframes spin{to{rotate:1turn}}",
      ),
    ),
  ).toBe("reload");
  expect(liveChange(before, before.replace(/<div.*?<\/div>/, ""))).toBe(
    "reload",
  );
});

test("a clip holding another clip or a composition is structure, not a movable clip", () => {
  const holding = source
    .replace(/ id="(v|a|title)"/g, ' id="$1" data-hf-cutroom-clip-id="$1"')
    .replace(
      "Words</div>",
      'Words<span data-hf-cutroom-clip-id="inner" data-start="0" data-duration="1"></span></div>',
    );
  expect(snapshot(holding).clips.find(({ id }) => id === "title")?.slot).toBe(
    null,
  );
  expect(liveChange(holding, holding.replace(/<div.*?<\/div>/, ""))).toBe(
    "reload",
  );
});

test("generated HF ids change nothing, and a referenced one is added again with its clip", () => {
  for (const id of ["hf-abcd", "authored-id"]) {
    const generated = source.replace('id="v"', `data-hf-id="${id}" id="v"`);
    expect(snapshot(generated).structure).toBe(
      snapshot(generated.replace(id, "hf-ef01")).structure,
    );
    // Even a substring in a longer string can be significant to authored code.
    const referenced = generated.replace(
      "</style>",
      `[data-value="hf-xx${id}"]{opacity:.5}</style>`,
    );
    expect(
      liveChange(
        referenced,
        referenced.replace(
          `data-hf-id="${id}" id="v"`,
          'data-hf-id="hf-ef01" id="v"',
        ),
      ),
    ).toEqual({
      remove: ["v"],
      insert: [{ id: "v", after: null, before: "a" }],
    });
  }
});

test("only stable, unreferenced media identities can update without compiling", () => {
  const ids = new Set(["voice", "camera"]);
  const group = 'data-audio-group="cutroom-main-track-1"';
  const page = `<main data-composition-id="main" data-duration="3">
    <video id="camera" muted data-hf-id="hf-abc1" data-start="0" data-duration="3" src="camera.mp4"></video>
    <audio id="voice" ${group} data-hf-id="hf-abc2" data-start="0" data-duration="3" src="voice.wav"></audio>
  </main>`;
  const approved = timingWork.previewSourceTiming(page, ids);
  expect(approved).not.toBeNull();
  expect(
    timingWork.previewSourceTiming(page.replace("hf-abc2", "hf-abc1"), ids),
  ).toBeNull();
  for (const changed of [
    page.replace("hf-abc2", "hf-def1"),
    page.replace(' data-hf-id="hf-abc2"', ""),
    page.replace("<main ", '<main data-hf-id="hf-abc3" '),
    `<style>[data-value="hf-abc1"]{opacity:0.5}</style>${page}`,
  ]) {
    expect(timingWork.previewSourceTiming(changed, ids, approved!)).toBeNull();
  }
});

test("a Cutroom track fader travels with the timing update, but an authored group's fader reloads", () => {
  const grouped = source.replace(
    "</main>",
    '<hf-audio-group id="cutroom-a1" data-cutroom-track="1" data-volume="1"></hf-audio-group><hf-audio-group id="bus" data-volume="1"></hf-audio-group></main>',
  );
  expect(
    snapshot(
      grouped.replace(
        'data-track="1" data-volume="1"',
        'data-track="1" data-volume="0.5"',
      ),
    ).structure,
  ).toBe(snapshot(grouped).structure);
  expect(
    snapshot(
      grouped.replace('id="bus" data-volume="1"', 'id="bus" data-volume="0.5"'),
    ).structure,
  ).not.toBe(snapshot(grouped).structure);
});

test("the signature of other project files belongs to the document revision", () => {
  expect(snapshot(source, "before").structure).not.toBe(
    snapshot(source, "after").structure,
  );
});

/** A compiled preview with a captions scene and a scene that plays video, as the scene manifest names them. */
const scenes = ({
  captions = "Hello there",
  captionsHash = "c1",
  broll = "b.mp4",
  brollHash = "b1",
  shared = "s1",
} = {}) =>
  `<html><head><meta name="hf-scene-parts" content='{"shared":"${shared}","scenes":{"captions":"${captionsHash}","broll":"${brollHash}"}}'><style data-hf-scene="captions">.word{color:white}</style></head><body><main data-composition-id="main" data-duration="10"><div id="title" class="clip" data-start="0" data-duration="2">Words</div><div data-hf-scene="captions" data-composition-file="compositions/captions.html" data-composition-id="captions" data-start="0" data-duration="10"><div class="caption-group">${captions}</div></div><div data-hf-scene="broll" data-composition-file="compositions/broll.html" data-composition-id="broll" data-start="2" data-duration="4"><video src="${broll}"></video></div></main></body></html>`;

test("a scene the page can swap is not structure: its parts and its file change only its hash, but a scene with media reloads", () => {
  const files = (captions: string) =>
    `compositions/broll.html\0b\ncompositions/captions.html\0${captions}`;
  const before = previewDocument(scenes(), "index.html", files("1"));
  const after = previewDocument(
    scenes({ captions: "Hello there again", captionsHash: "c2", shared: "s2" }),
    "index.html",
    files("2"),
  );
  expect(after.timing?.structure).toBe(before.timing!.structure);
  expect(after.timing?.revision).not.toBe(before.timing!.revision);
  expect(after.timing?.scenes).toEqual({ captions: "c2" });
  expect(after.sceneParts.get("captions")).toContain("Hello there again");
  expect(after.sceneParts.get("captions")).toContain(".word{color:white}");
  const media = previewDocument(
    scenes({ broll: "c.mp4", brollHash: "b2" }),
    "index.html",
    files("1"),
  );
  expect(media.timing?.structure).not.toBe(before.timing!.structure);
  const otherFile = previewDocument(
    scenes(),
    "index.html",
    files("1").replace("broll.html\0b", "broll.html\0c"),
  );
  expect(otherFile.timing?.structure).not.toBe(before.timing!.structure);
});

const titleSource = (font: string | null = null) => {
  const attrs = titleAttributes(
    { ...defaultTitle({ num: 30, den: 1 }), font },
    { num: 30, den: 1 },
  )
    .flatMap(([name, value]) => (value === null ? [] : [`${name}="${value}"`]))
    .join(" ");
  return `<html><head><style>@font-face{font-family:Test;src:url(test.woff2)}</style>${titleStyle(font ? [font] : [])}</head><body><main data-composition-id="main" data-duration="10" data-fps="30"><div id="title" class="clip" data-start="1" data-duration="4" ${attrs}>A &amp; B<br>&lt;script&gt;words&lt;/script&gt;</div></main></body></html>`;
};

test("title snapshots carry the exact validated attribute and decoded text values; only the generated font rules may change", () => {
  const source = titleSource();
  const before = snapshot(source);
  const changed = snapshot(
    source
      .replace('data-title-size="64px"', 'data-title-size="96px"')
      .replace("A &amp; B", "C &lt; D"),
  );
  expect(changed.structure).toBe(before.structure);
  expect(changed.revision).not.toBe(before.revision);
  expect(changed.clips[0]?.title?.attributes).toContainEqual([
    "data-title-size",
    "96px",
  ]);
  expect(changed.clips[0]?.title?.text).toEqual([
    "C < D",
    { br: null },
    "<script>words</script>",
  ]);
  expect(changed.titleStyle).toBe(before.titleStyle);
  const font = snapshot(titleSource("Test"));
  expect(font.structure).toBe(before.structure);
  expect(font.revision).not.toBe(before.revision);
  expect(font.titleStyle).toContain(
    '[data-title-font="Test"]{font-family:"Test",sans-serif}',
  );
  const withSceneFont = snapshot(
    source.replace(
      "</head>",
      '<style>@font-face{font-family:"Instrument Sans";src:url(scene-font.woff2)}</style></head>',
    ),
  );
  expect(withSceneFont.titleStyle).toBe(before.titleStyle);
});

test("the first title's rules come and go right after the track rules, and stay structure anywhere else", () => {
  const css = (style: string) => style.replace(/^<style[^>]*>|<\/style>$/g, "");
  const page = (rules: string, tracks: number[], title = "") =>
    `<html><head><style data-cutroom-track-stacking="main">${css(trackStackingStyle("main", tracks))}${rules}</style></head><body><main data-composition-id="main" data-duration="10" data-fps="30"><video id="clip" data-start="0" data-duration="2" data-track-index="0"></video>${title}</main></body></html>`;
  const title = titleSource()
    .match(/<div id="title".*<\/div>/)![0]
    .replace("<div", '<div data-track-index="1"');
  const authored = "\n.a{color:red}\n.b{color:blue}";
  const rules = `\n\n${css(titleStyle([])).trim()}`;
  const before = snapshot(page(authored, [0]));
  const added = snapshot(page(rules + authored, [0, 1], title));
  expect(before.titleStyle).toBeNull();
  expect(added.titleStyle).toBe(rules);
  expect(added.structure).toBe(before.structure);
  const unused = snapshot(page(rules + authored, [0]));
  expect(unused.titleStyle).toBe(rules);
  expect(unused.structure).toBe(before.structure);
  const last = snapshot(page(authored + rules, [0, 1], title));
  expect(last.titleStyle).not.toBeNull();
  expect(last.structure).not.toBe(before.structure);
});

test("the first title joins a project with a dissolve, whose page alone quiets hidden sound's motion", () => {
  const css = (style: string) => style.replace(/^<style[^>]*>|<\/style>$/g, "");
  const dissolve = `\n\n${css(transitionStyle()).trim()}`;
  const page = (rules: string, title = "") =>
    previewDocument(
      `<html><head><style data-cutroom-track-stacking="main">${css(trackStackingStyle("main", [0]))}${rules}</style></head><body><main data-composition-id="main" data-duration="10" data-fps="30"><audio id="sound" data-start="0" data-duration="2" data-track-index="0" data-transition-out="dissolve" data-transition-out-duration="0.5"></audio>${title}</main></body></html>`,
      "index.html",
      "files",
    );
  const before = page(dissolve);
  const added = page(
    `\n\n${css(titleStyle([])).trim()}${dissolve}`,
    titleSource().match(/<div id="title".*<\/div>/)![0],
  );
  const quiet = ":where(audio:not([controls])):is(";
  expect(before.html).toContain(quiet);
  expect(added.html).not.toContain(quiet);
  expect(added.timing!.titleStyle).not.toBeNull();
  expect(added.timing!.structure).toBe(before.timing!.structure);
});

test("compiled title rules may share a sheet, but surrounding CSS, conditions and referenced break identities remain significant", () => {
  const merged = (font: string | null = null) =>
    titleSource(font).replace(
      titleStyle(font ? [font] : []),
      `<style>.before{color:red}\n${titleStyle(font ? [font] : [])
        .replace(/^<style[^>]*>|<\/style>$/g, "")
        .trim()}\n.after{color:blue}</style>`,
    );
  const before = snapshot(merged());
  expect(before.clips[0]?.title).not.toBeNull();
  expect(snapshot(merged("Test")).structure).toBe(before.structure);
  expect(
    snapshot(merged().replace("color:blue", "color:green")).structure,
  ).not.toBe(before.structure);
  expect(
    snapshot(merged().replace("<style>.before", '<style media="print">.before'))
      .clips[0]?.title,
  ).toBeNull();
  const br = merged().replace("<br>", '<br data-hf-id="break-id">');
  expect(snapshot(br).clips[0]?.title?.text).toEqual([
    "A & B",
    { br: "break-id" },
    "<script>words</script>",
  ]);
  expect(
    snapshot(br.replace(".before{", '[data-hf-id="break-id"]{')).clips[0]
      ?.title,
  ).toBeNull();
});

for (const [name, transform] of [
  [
    "invalid attribute",
    (s: string) =>
      s.replace(
        'data-title-color="#ffffff"',
        'data-title-color="red;position:fixed"',
      ),
  ],
  [
    "undeclared font",
    (s: string) =>
      s.replace(
        'data-title-size="64px"',
        'data-title-size="64px" data-title-font="Unknown"',
      ),
  ],
  ["markup", (s: string) => s.replace("A &amp; B", "<span>A &amp; B</span>")],
  [
    "empty words",
    (s: string) =>
      s.replace("A &amp; B<br>&lt;script&gt;words&lt;/script&gt;", ""),
  ],
  [
    "styled break",
    (s: string) => s.replace("<br>", '<br style="display:none">'),
  ],
  [
    "managed CSS",
    (s: string) => s.replace("line-height:1.15", "line-height:2"),
  ],
  [
    "stylesheet version",
    (s: string) =>
      s.replace('data-cutroom-titles="1"', 'data-cutroom-titles="2"'),
  ],
  [
    "duplicate stylesheet",
    (s: string) => s.replace("</head>", titleStyle([]) + "</head>"),
  ],
  [
    "inert stylesheet",
    (s: string) =>
      s.replace(titleStyle([]), `<template>${titleStyle([])}</template>`),
  ],
  [
    "title version",
    (s: string) =>
      s.replace('data-cutroom-title="1"', 'data-cutroom-title="2"'),
  ],
] as const)
  test(`${name} cannot enter the live title contract`, () => {
    const changed = snapshot(transform(titleSource()));
    expect(changed.structure).not.toBe(snapshot(titleSource()).structure);
    expect(changed.clips[0]?.title).toBeNull();
    expect(changed.titleStyle).toBeNull();
  });

test("app state does not invalidate timing, but other source files do", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-preview-timing-"));
  try {
    await mkdir(join(dir, ".cutroom"));
    await writeFile(join(dir, "index.html"), source);
    await writeFile(join(dir, "scene.html"), "Original scene");
    const before = await previewDependencies(dir, "index.html");
    await writeFile(
      join(dir, "index.html"),
      source.replace('data-start="0"', 'data-start="1"'),
    );
    await writeFile(join(dir, "cutroom.json"), "{}");
    await writeFile(join(dir, ".cutroom", "ids.json"), '["new-id"]');
    expect(await previewDependencies(dir, "index.html")).toBe(before);
    await writeFile(join(dir, "scene.html"), "Changed scene");
    expect(await previewDependencies(dir, "index.html")).not.toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saving cutroom.json while dependencies are scanned keeps the fingerprint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-preview-save-"));
  try {
    await writeFile(join(dir, "index.html"), source);
    await writeFile(join(dir, "scene.html"), "Original scene");
    await writeFile(join(dir, "cutroom.json"), "{}");
    const before = await previewDependencies(dir, "index.html");
    let saving = true;
    const saves = (async () => {
      for (let save = 0; saving; save++) {
        replaceFileAtomically(
          join(dir, "cutroom.json"),
          JSON.stringify({ save }),
        );
        await Bun.sleep(0);
      }
    })();
    const scans = [];
    for (let scan = 0; scan < 200; scan++)
      scans.push(await previewDependencies(dir, "index.html"));
    saving = false;
    await saves;
    expect(scans.filter((scan) => scan !== before)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "unavailable fingerprints disable timing without preventing the full document",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cutroom-fingerprint-"));
    const aux = join(dir, "aux");
    await mkdir(aux);
    await writeFile(join(aux, "unused.tmp"), "temporary");
    await chmod(aux, 0o400);
    try {
      const dependencies = await previewDependencies(dir, "index.html");
      expect(dependencies).toBeNull();
      const html =
        '<html><body><main data-composition-id="main" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="4">Words</div></main></body></html>';
      expect(
        previewDocument(html, "index.html", "stable").timing,
      ).not.toBeNull();
      const full = previewDocument(html, "index.html", dependencies);
      expect(full.timing).toBeNull();
      expect(full.html).toContain("Words");
    } finally {
      await chmod(aux, 0o700);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("scripted preview responses skip dependency and timing work, including forged markers", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-reload-only-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  // Spies call the real implementations. The eligible response below proves the
  // counters observe the same bindings used by the HTTP pipeline.
  const dependencies = spyOn(timingWork, "previewDependencies");
  const snapshot = spyOn(timingWork, "servedTiming");
  try {
    const project = await store.create({
      name: "Reload only",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const html =
      '<html><head><meta name="cutroom-timing-contract" content="attributes"></head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="4">Words</div></main></body></html>';
    const preview = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const response = await app.request(redirect.headers.get("location")!, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("Words");
      expect(text).toContain(
        '<meta name="cutroom-timing-contract" content="attributes">',
      );
    };
    await writeFile(
      path,
      html.replace("</body>", "<script>window.authored=true</script></body>"),
    );
    await preview("scripted");
    expect(dependencies).toHaveBeenCalledTimes(0);
    expect(snapshot).toHaveBeenCalledTimes(0);
    await writeFile(path, html);
    await preview("eligible");
    expect(dependencies).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally {
    dependencies.mockRestore();
    snapshot.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the version many undos return to keeps its in-place updates, open or opened again", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-many-undos-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  try {
    const project = await store.create({
      name: "Many undos",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    // A second body child keeps this document on the compiler path.
    const html =
      '<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="2">Words</div></main><aside hidden></aside></body></html>';
    const open = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const headers = {
        "sec-fetch-dest": "iframe",
        "sec-fetch-site": "same-origin",
      };
      expect((await app.request(url, { headers })).status).toBe(200);
      expect(
        await (await app.request(`${url}&cutroom-status=1`)).json(),
      ).toEqual({ allowed: true });
      return url;
    };
    await writeFile(path, html);
    const url = await open("first");
    const live = async () =>
      z
        .object({ live: z.boolean(), timing: z.unknown() })
        .parse(await (await app.request(`${url}&cutroom-timing=1`)).json());
    for (let edit = 1; edit <= 66; edit++) {
      await writeFile(
        path,
        html.replace('data-start="0"', `data-start="${edit / 100}"`),
      );
      expect((await live()).timing, `edit ${edit}`).not.toBeNull();
      await writeFile(path, html);
      expect((await live()).timing, `undo ${edit}`).not.toBeNull();
      if (edit === 10) await open("again");
    }
  } finally {
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a compile whose source changes after signing cannot approve the signed version", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-stale-sign-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  let afterSignature: (() => Promise<void>) | null = null;
  const signature = hyperframes.createProjectSignatureAsync;
  const spy = spyOn(
    hyperframes,
    "createProjectSignatureAsync",
  ).mockImplementation(async (...args) => {
    const result = await signature(...args);
    const hook = afterSignature;
    afterSignature = null;
    await hook?.();
    return result;
  });
  try {
    const project = await store.create({
      name: "Stale signature",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const plain =
      '<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="2">Words</div></main></body></html>';
    const scripted = plain.replace(
      "</main>",
      "</main><script>document.body.dataset.authored='1'</script>",
    );
    const iframe = {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    };
    const previewUrl = async (document: string, query = "") =>
      (
        await app.request(
          `/api/projects/${project.id}/isolated-preview?document=${document}${query}`,
        )
      ).headers.get("location")!;

    // The scripted version sits in the upstream compiled cache.
    await writeFile(path, scripted);
    expect((await app.request(await previewUrl("warm"))).status).toBe(200);

    // A capture compile signs the scripted version, then the plain one lands before the compiler reads.
    afterSignature = () => writeFile(path, plain);
    expect(
      (await app.request(await previewUrl("capture", "&hf-capture=1"))).status,
    ).toBe(200);

    const loaded = await previewUrl("loaded");
    expect((await app.request(loaded, iframe)).status).toBe(200);
    expect(
      await (await app.request(`${loaded}&cutroom-status=1`)).json(),
    ).toEqual({ allowed: true });

    // Undo back to the cached scripted version: it must not be treated as script-free.
    await writeFile(path, scripted);
    const timing = (await (
      await app.request(`${loaded}&cutroom-timing=1`)
    ).json()) as { timing: unknown };
    expect(timing.timing).toBeNull();

    // Undo can also land while the preview is reading timing for the preceding edit.
    await writeFile(path, plain.replace("Words", "Edited"));
    afterSignature = () => writeFile(path, plain);
    expect((await app.request(`${loaded}&cutroom-timing=1`)).status).toBe(204);
  } finally {
    spy.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("asked while a page's document compiles, the server says whether that page can take edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-opening-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  let signed = () => {};
  let compile = Promise.resolve();
  const signature = hyperframes.createProjectSignatureAsync;
  const spy = spyOn(
    hyperframes,
    "createProjectSignatureAsync",
  ).mockImplementation(async (...args) => {
    const result = await signature(...args);
    signed();
    await compile;
    return result;
  });
  try {
    const project = await store.create({
      name: "Opening page",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const page = (words: string) =>
      `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="2">${words}</div></main></body></html>`;
    for (const [document, saved, allowed] of [
      ["untouched", null, true],
      ["edited", "Edited", false],
    ] as const) {
      await writeFile(path, page(document));
      const url = (
        await app.request(
          `/api/projects/${project.id}/isolated-preview?document=${document}`,
        )
      ).headers.get("location")!;
      const reached = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      signed = reached.resolve;
      compile = held.promise;
      const opened = app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      await reached.promise;
      if (saved) await writeFile(path, page(saved));
      const status = app.request(`${url}&cutroom-status=1`);
      held.resolve();
      expect((await opened).status).toBe(200);
      expect(await (await status).json(), document).toEqual({ allowed });
    }
  } finally {
    spy.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("media cache writes during a compile keep live timing for the opening tab and a tab sharing the compile", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-app-state-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  // Each hook runs once, on the next signature computation, before or after it.
  let beforeSignature: (() => Promise<void>) | null = null;
  let afterSignature: (() => Promise<void>) | null = null;
  const signature = hyperframes.createProjectSignatureAsync;
  const spy = spyOn(
    hyperframes,
    "createProjectSignatureAsync",
  ).mockImplementation(async (...args) => {
    const before = beforeSignature;
    beforeSignature = null;
    await before?.();
    const result = await signature(...args);
    const after = afterSignature;
    afterSignature = null;
    await after?.();
    return result;
  });
  try {
    const project = await store.create({
      name: "App state",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    // A second body child keeps this document on the compiler path.
    const html =
      '<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="title" class="clip" data-start="0" data-duration="2">Words</div></main><aside hidden></aside></body></html>';
    await writeFile(path, html);
    let frames = 0;
    const cacheFrame = async () => {
      await mkdir(join(project.path, ".cutroom", "cache", "frames"), {
        recursive: true,
      });
      await writeFile(
        join(project.path, ".cutroom", "cache", "frames", `${++frames}.png`),
        "frame",
      );
    };
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const approved = async (url: string) =>
      (await (await app.request(`${url}&cutroom-status=1`)).json()) as {
        allowed: boolean;
      };

    // Opening a project extracts filmstrip frames while its first document compiles.
    afterSignature = cacheFrame;
    const opened = await load("opened");
    expect(frames).toBe(1);
    expect(await approved(opened)).toEqual({ allowed: true });

    const first = await load("first");
    const second = await load("second");
    for (const url of [first, second])
      expect(await approved(url)).toEqual({ allowed: true });

    // Both tabs read one timing edit. The first compiles it; the second signs the same
    // source and shares that compile. A cache write lands before the compile is checked.
    await writeFile(path, html.replace('data-start="0"', 'data-start="1"'));
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const shared = Promise.withResolvers<void>();
    afterSignature = async () => {
      beforeSignature = async () => {
        checking.resolve();
        await release.promise;
      };
    };
    const firstTiming = app.request(`${first}&cutroom-timing=1`);
    await checking.promise;
    afterSignature = async () => shared.resolve();
    const secondTiming = app.request(`${second}&cutroom-timing=1`);
    await shared.promise;
    await cacheFrame();
    release.resolve();
    for (const response of await Promise.all([firstTiming, secondTiming])) {
      expect(response.status).toBe(200);
      const result = z
        .object({ live: z.literal(true), timing: PreviewTimingSchema })
        .parse(await response.json());
      expect(result.timing.clips[0]?.values["data-start"]).toBe("1");
    }
  } finally {
    spy.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an approved root resumes fast timing after a compiled structural edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-source-timing-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Source timing",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const html =
      '<html><head><style>main { color:red }</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="words" class="clip" data-start="0" data-duration="2">Words</div></main></body></html>';
    await writeFile(path, html);
    const redirected = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=source-timing`,
    );
    const url = redirected.headers.get("location")!;
    const loaded = await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(loaded.status).toBe(200);
    signature.mockClear();

    const edited = html.replace('data-start="0"', 'data-start="1"');
    await writeFile(path, edited);
    const readTiming = async () => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      const { timing } = z
        .object({ timing: PreviewTimingSchema })
        .parse(await response.json());
      return timing;
    };
    const applied = await readTiming();
    expect(applied.clips[0]?.values["data-start"]).toBe("1");
    expect(signature).not.toHaveBeenCalled();

    await writeFile(path, edited.replace("color:red", "color:blue"));
    expect((await readTiming()).structure).not.toBe(applied.structure);
    expect(signature).toHaveBeenCalled();

    // A clip that was not cut from another needs the compiler.
    const split = edited
      .replace("color:red", "color:blue")
      .replace(
        'data-duration="2">Words</div>',
        'data-duration="1">Words</div><div id="right" class="clip" data-start="2" data-duration="1">More words</div>',
      );
    await writeFile(path, split);
    signature.mockClear();
    expect((await readTiming()).clips.map(({ id }) => id)).toEqual([
      "words",
      "right",
    ]);
    expect(signature).toHaveBeenCalled();

    await writeFile(path, split.replace('data-start="2"', 'data-start="2.5"'));
    signature.mockClear();
    expect((await readTiming()).clips[1]?.values["data-start"]).toBe("2.5");
    expect(signature).not.toHaveBeenCalled();
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a timing read that repeats from the source still carries the changed scene the page lacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-scene-timing-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Scene timing",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const captionsPath = join(project.path, "compositions", "captions.html");
    const html =
      '<html><head></head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="words" class="clip" data-start="0" data-duration="2">Words</div><div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="4"></div></main></body></html>';
    const captions = (words: string) =>
      `<!doctype html><html><head></head><body><template><style>[data-composition-id="captions"] .caption-group{color:#fff}</style><div data-composition-id="captions" data-width="320" data-height="240"><div class="caption-group">${words}</div></div></template></body></html>`;
    await mkdir(join(project.path, "compositions"), { recursive: true });
    await writeFile(path, html);
    await writeFile(captionsPath, captions("Hello there"));
    const redirected = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=scene-timing`,
    );
    const url = redirected.headers.get("location")!;
    const loaded = await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(loaded.status).toBe(200);
    const reply = z.object({
      timing: PreviewTimingSchema,
      scenes: z.record(z.string(), z.string()),
    });
    const readTiming = async (shown: string) => {
      const response = await app.request(
        `${url}&cutroom-timing=1&cutroom-scene=${shown}`,
      );
      expect(response.status).toBe(200);
      return reply.parse(await response.json());
    };
    const before = (await readTiming("")).timing.scenes.captions!;
    expect(before).toBeString();

    // A ripple writes both files; the page has applied neither.
    await writeFile(
      path,
      html.replace(
        'data-start="0" data-duration="2"',
        'data-start="1" data-duration="2"',
      ),
    );
    await writeFile(captionsPath, captions("Hello there again"));
    const compiled = await readTiming(before);
    expect(compiled.timing.scenes.captions).not.toBe(before);
    expect(compiled.scenes.captions).toContain("Hello there again");
    signature.mockClear();
    const repeated = await readTiming(before);
    expect(signature).not.toHaveBeenCalled();
    expect(repeated.timing.revision).toBe(compiled.timing.revision);
    expect(repeated.scenes.captions).toBe(compiled.scenes.captions);
    expect((await readTiming(compiled.timing.scenes.captions!)).scenes).toEqual(
      {},
    );
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a project whose root is its only fingerprinted file keeps live timing", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-root-only-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  try {
    const project = await store.create({
      name: "Root only",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    for (const entry of await readdir(project.path))
      if (entry !== "index.html" && entry !== "cutroom.json")
        await rm(join(project.path, entry), { recursive: true, force: true });
    expect(await previewDependencies(project.path, "index.html")).toBe("");
    const html =
      '<html><head></head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="words" class="clip" data-start="0" data-duration="2">Words</div></main></body></html>';
    await writeFile(path, html);
    const redirected = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=root-only`,
    );
    const url = redirected.headers.get("location")!;
    await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    await writeFile(path, html.replace('data-start="0"', 'data-start="1"'));
    const response = await app.request(`${url}&cutroom-timing=1`);
    expect(response.status).toBe(200);
    const { timing } = z
      .object({ timing: PreviewTimingSchema })
      .parse(await response.json());
    expect(timing.clips[0]?.values["data-start"]).toBe("1");
  } finally {
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("authored timing reads agree with a fresh compile on media windows", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-media-timing-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Media timing",
      width: 320,
      height: 240,
      duration: 6,
    });
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:size=16x16:rate=60",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      join(project.path, "media.mp4"),
    ]);
    const path = join(project.path, "index.html");
    const html = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="60" data-duration="6">
      <audio id="past-source" src="media.mp4" data-start="0.112" data-duration="2.9" data-media-start="0.23" data-track-index="1"></audio>
      <audio id="slow" src="media.mp4" data-start="0.112" data-duration="1.6" data-media-start="0.1" data-playback-rate="0.5" data-track-index="2"></audio>
      <video id="off-grid" src="media.mp4" data-fps="24" data-start="0.112" data-duration="0.55" data-media-start="0.143" data-track-index="3"></video>
      <video id="explicit-end" src="media.mp4" data-start="0.112" data-duration="0.48" data-end="1" data-track-index="4"></video>
    </main></body></html>`;
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({ timing: PreviewTimingSchema })
        .parse(await response.json()).timing;
    };
    await writeFile(path, html);
    const loaded = await load("media-timing");

    await writeFile(
      path,
      html.replaceAll('data-start="0.112"', 'data-start="0.223"'),
    );
    signature.mockClear();
    const fast = await read(loaded);
    expect(signature).not.toHaveBeenCalled();
    const fresh = await read(await load("media-timing-fresh"));
    expect(fast.clips.map(({ id, values }) => ({ id, values }))).toEqual(
      fresh.clips.map(({ id, values }) => ({ id, values })),
    );
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a razor and a ripple delete through clips and a title update in place exactly as a fresh preview has them, the look's length included", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-cut-timing-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const media = createMediaService();
  const editor = createHyperframesApi(store, createReviewService(store), media);
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Cut timing",
      width: 320,
      height: 240,
      duration: 9,
    });
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:size=16x16:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      join(project.path, "media.mp4"),
    ]);
    const path = join(project.path, "index.html");
    const style =
      'style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"';
    const pair = (n: number, start: string, duration: string, link: string) =>
      `<video id="a-${n}" src="media.mp4" muted data-link="${link}" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="0" ${style}></video>
<audio id="voice-${n}" src="media.mp4" data-link="${link}" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="1"></audio>`;
    const music = (id: string, start: string, duration: string) =>
      `<audio id="${id}" src="media.mp4" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="2" data-volume="0.3"></audio>`;
    const fps = { num: 30, den: 1 };
    const words: Title = {
      ...defaultTitle(fps),
      out: { preset: "wipe", frames: 9 },
    };
    const title = (id: string, start: string, duration: string, look = words) =>
      `<div id="${id}" class="clip" data-start="${start}" data-duration="${duration}" data-track-index="4" ${titleAttributes(
        look,
        fps,
      )
        .flatMap(([name, value]) =>
          value === null ? [] : [`${name}="${value}"`],
        )
        .join(" ")}>Cut through</div>`;
    const composition = (duration: string, clips: string[]) =>
      `<!doctype html><html><head>${titleStyle([])}</head><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="${duration}">
${clips.join("\n")}
<div id="cutroom-look" class="clip" data-cutroom-adjustment data-cutroom-look data-start="0" data-duration="${duration}" data-track-index="3" data-color-grading='{"adjust":{"contrast":0.1}}'></div>
</main></body></html>`;
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const Snapshot = z.object({
      timing: PreviewTimingSchema,
      pictures: z.object({ videos: z.record(z.string(), z.unknown()) }),
    });
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return Snapshot.parse(await response.json());
    };
    const attributes = (html: string | null) =>
      [...(html ?? "").matchAll(/\s([\w-]+)="([^"]*)"/g)]
        .map(([, name, value]) => `${name}=${value}`)
        .sort();
    const expectFresh = async (loaded: string, name: string) => {
      signature.mockClear();
      const live = await read(loaded);
      expect(signature).not.toHaveBeenCalled();
      const fresh = await read(await load(name));
      const shape = ({ html, ...clip }: (typeof fresh.timing.clips)[number]) =>
        clip;
      expect(live.timing.structure).toBe(fresh.timing.structure);
      expect(live.timing.duration).toBe(fresh.timing.duration);
      expect(live.timing.lookDuration).toBe(fresh.timing.lookDuration);
      expect(live.timing.clips.map(shape)).toEqual(
        fresh.timing.clips.map(shape),
      );
      return { live, fresh };
    };

    const footage = [
      pair(1, "0", "3", "lk-1"),
      pair(2, "3", "3", "lk-2"),
      pair(3, "6", "3", "lk-3"),
      music("music", "0", "9"),
    ];
    await writeFile(
      path,
      composition("9", [...footage, title("words", "0", "3")]),
    );
    // The voices play the file's sound copy, as a long take's do.
    while (!(await media.sound(project, "media.mp4"))?.artifact)
      await Bun.sleep(20);
    const loaded = await load("cut-timing");

    // An agent renames one title and the editor adds a second one with its own words.
    await writeFile(
      path,
      composition("9", [
        ...footage,
        title("words", "0", "3").replace("Cut through", "Alice &amp; Bob"),
        title("next", "3", "3").replace("Cut through", "&lt;Part two&gt;"),
      ]),
    );
    const named = await expectFresh(loaded, "cut-timing-titles");
    for (const id of ["words", "next"]) {
      const saved = named.fresh.timing.clips.find((clip) => clip.id === id)!;
      const updated = named.live.timing.clips.find((clip) => clip.id === id)!;
      expect(attributes(updated.html)).toEqual(attributes(saved.html));
      expect(updated.html).toContain(
        id === "words" ? ">Alice &amp; Bob</div>" : ">&lt;Part two&gt;</div>",
      );
    }

    // E at 1.5 s, as the timeline writes it: the right halves get new ids and a new link, and
    // neither half of the title animates at the cut.
    const { left, right } = cutTitle(words);
    const razor = composition("9", [
      pair(1, "0", "1.5", "lk-1"),
      pair(1, "1.5", "1.5", "lk-4")
        .replace('id="a-1"', 'id="a-1-p4x2"')
        .replace('id="voice-1"', 'id="voice-1-k9q1"'),
      pair(2, "3", "3", "lk-2"),
      pair(3, "6", "3", "lk-3"),
      music("music", "0", "1.5"),
      music("music-r7d3", "1.5", "7.5"),
      title("words", "0", "1.5", left),
      title("words-m3c8", "1.5", "1.5", right),
    ]);
    await writeFile(path, razor);
    const { live, fresh } = await expectFresh(loaded, "cut-timing-razor");
    expect(
      live.timing.clips.find(({ id }) => id === "voice-1-k9q1")?.html,
    ).toContain('src="media.mp4?cutroom-sound=1"');
    for (const id of ["a-1-p4x2", "voice-1-k9q1", "music-r7d3", "words-m3c8"]) {
      const piece = (snapshot: typeof live) =>
        snapshot.timing.clips.find((clip) => clip.id === id)?.html ?? null;
      expect(attributes(piece(live))).toEqual(attributes(piece(fresh)));
    }
    // The resting picture of the new piece is the one a fresh preview shows.
    expect(live.pictures.videos).toEqual(fresh.pictures.videos);

    // Shift+X on the middle pair closes 3 s through the music, which splits in two.
    await writeFile(
      path,
      composition("6", [
        pair(1, "0", "3", "lk-1"),
        pair(3, "3", "3", "lk-3").replaceAll(
          'data-media-start="3"',
          'data-media-start="6"',
        ),
        music("music", "0", "3"),
        music("music-t2b8", "3", "3").replace(
          'data-media-start="3"',
          'data-media-start="6"',
        ),
        title("words", "0", "3"),
      ]),
    );
    const rippled = await expectFresh(loaded, "cut-timing-ripple");
    const update = await read(
      `${loaded}&cutroom-revision=${live.timing.revision}`,
    );
    expect(update.timing.clips.find(({ id }) => id === "a-3")?.html).toBeNull();
    expect(
      update.timing.clips.find(({ id }) => id === "music-t2b8")?.html,
    ).toContain('id="music-t2b8"');
    expect(rippled.live.pictures.videos).toEqual(rippled.fresh.pictures.videos);

    // Undo brings the deleted pair back in place, beside its neighbours.
    await writeFile(path, razor);
    const undone = await expectFresh(loaded, "cut-timing-undo");
    const restored = await read(
      `${loaded}&cutroom-revision=${rippled.live.timing.revision}`,
    );
    expect(
      restored.timing.clips.find(({ id }) => id === "a-2")?.html,
    ).toContain('id="a-2"');
    const unknown = await read(`${loaded}&cutroom-revision=stale`);
    expect(unknown.timing.clips).toEqual(undone.live.timing.clips);
    expect(undone.live.pictures.videos).toEqual(undone.fresh.pictures.videos);

    // Undoing the razor in a preview loaded after it joins the title again, its exit restored.
    const cut = await load("cut-timing-cut");
    await writeFile(
      path,
      composition("9", [
        pair(1, "0", "3", "lk-1"),
        pair(2, "3", "3", "lk-2"),
        pair(3, "6", "3", "lk-3"),
        music("music", "0", "9"),
        title("words", "0", "3"),
      ]),
    );
    const joined = await expectFresh(cut, "cut-timing-join");
    expect(
      joined.live.timing.clips.find(({ id }) => id === "words")?.title
        ?.attributes,
    ).toContainEqual(["data-title-out", "wipe"]);

    // With a title the preview cannot read, no title carries settings. A title with no exit
    // keeps its left half as it was, and the right half still enters without its transition.
    const unread = title("other", "4", "2").replace(
      'data-title-size="64px"',
      'data-title-size="64em"',
    );
    const held = { ...words, out: { ...words.out, preset: "none" as const } };
    await writeFile(
      path,
      composition("9", [
        pair(1, "0", "3", "lk-1"),
        title("words", "0", "3", held),
        unread,
      ]),
    );
    const unreadable = await load("cut-timing-unreadable");
    await writeFile(
      path,
      composition("9", [
        pair(1, "0", "3", "lk-1"),
        title("words", "0", "1.5", held),
        title("words-m3c8", "1.5", "1.5", cutTitle(held).right),
        unread,
      ]),
    );
    const piece = await expectFresh(unreadable, "cut-timing-unreadable-razor");
    expect(
      piece.live.timing.clips.find(({ id }) => id === "words-m3c8")?.html,
    ).toContain('data-title-in="none"');
  } finally {
    signature.mockRestore();
    await media.dispose();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("with a named scene mounted, razors and undos stay in place with the scene's pictures, but a change to the scene or its host reloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-scene-timing-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Scene timing",
      width: 320,
      height: 240,
      duration: 4,
    });
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:size=16x16:rate=30",
      "-t",
      "4",
      "-c:v",
      "libx264",
      join(project.path, "media.mp4"),
    ]);
    const path = join(project.path, "index.html");
    const scenes = join(project.path, "compositions");
    const scene = (words: string) =>
      `<!doctype html><html><body><template><div data-composition-id="captions" data-width="320" data-height="240" data-duration="4"><video id="shot" src="../media.mp4" muted data-start="0" data-duration="4"></video><div id="captions-line-1" class="caption-group clip" data-start="0.5" data-duration="2">${words}</div></div></template></body></html>`;
    const host = (start = "0") =>
      `<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="${start}" data-duration="4" data-track-index="2" data-width="320" data-height="240" data-track-kind="captions"></div>`;
    const words = (start: string, duration: string, id = "words") =>
      `<div id="${id}" class="clip" data-start="${start}" data-duration="${duration}" data-track-index="0">Words</div>`;
    const composition = (clips: string) =>
      `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4">${clips}</main></body></html>`;
    const original = composition(words("0", "4") + host());
    await mkdir(scenes);
    await writeFile(join(scenes, "captions.html"), scene("Make room"));
    await writeFile(join(scenes, "other.html"), scene("Make room"));
    await writeFile(path, original);
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({
          timing: PreviewTimingSchema,
          pictures: z
            .object({ videos: z.record(z.string(), z.unknown()) })
            .nullable(),
        })
        .parse(await response.json());
    };
    const loaded = await load("scene-timing");
    const approved = (await read(loaded)).timing;

    for (const [name, html] of [
      [
        "razor",
        composition(words("0", "2") + words("2", "2", "words-r1") + host()),
      ],
      ["undo", original],
    ]) {
      await writeFile(path, html!);
      signature.mockClear();
      const live = await read(loaded);
      expect(signature, name).not.toHaveBeenCalled();
      const fresh = await read(await load(`scene-timing-${name}`));
      expect(live.timing.structure).toBe(approved.structure);
      expect(
        live.timing.clips.map(({ id, values }) => ({ id, values })),
      ).toEqual(fresh.timing.clips.map(({ id, values }) => ({ id, values })));
      expect(Object.keys(live.pictures!.videos)).toHaveLength(1);
      expect(live.pictures).toEqual(fresh.pictures);
    }

    for (const [name, change] of [
      [
        "new words",
        () => writeFile(join(scenes, "captions.html"), scene("Other words")),
      ],
      [
        "another scene",
        () => writeFile(path, original.replace("captions.html", "other.html")),
      ],
      ["removed", () => writeFile(path, composition(words("0", "4")))],
      [
        "moved",
        () => writeFile(path, composition(words("0", "4") + host("1"))),
      ],
    ] as const) {
      await change();
      signature.mockClear();
      expect((await read(loaded)).timing.structure, name).not.toBe(
        approved.structure,
      );
      expect(signature, name).toHaveBeenCalled();
    }
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

// A bare host's in-point moves the media mounted in it, so its edits take the compiler. A dot
// folder is outside the fingerprint, so a document reading one, through another scene, a link or a
// URL suffix, always reloads, as does a scene whose URL is not a plain path to an HTML file.
const reloadScene =
  '<!doctype html><html><body><template><div data-composition-id="scene" data-width="320" data-height="240" data-duration="4"><div id="line" class="clip" data-start="0" data-duration="2">Make room</div></div></template></body></html>';
for (const [label, host, files, [file, from, to], outcome] of [
  [
    "a bare scene's in-point",
    '<div id="scene" class="clip" data-composition-src="compositions/scene.html" data-start="0" data-duration="4" data-media-start="0"></div>',
    { "compositions/scene.html": reloadScene },
    ["index.html", 'data-media-start="0"', 'data-media-start="1"'],
    "compiles",
  ],
  [
    "a scene in a dot folder",
    '<div id="scene" class="clip" data-composition-id="wrapper" data-composition-src="compositions/wrapper.html" data-start="0" data-duration="4"></div>',
    {
      "compositions/wrapper.html":
        '<!doctype html><html><body><template><div data-composition-id="wrapper" data-width="320" data-height="240" data-duration="4"><div id="inner" class="clip" data-composition-id="scene" data-composition-src="../.scenes/scene.html" data-start="0" data-duration="4"></div></div></template></body></html>',
      ".scenes/scene.html": reloadScene,
    },
    [".scenes/scene.html", "Make room", "New words"],
    "reloads",
  ],
  [
    "a scene named with an escape",
    '<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene%2Ehtml" data-start="0" data-duration="4"></div>',
    { "compositions/scene%2Ehtml": reloadScene },
    ["compositions/scene%2Ehtml", "Make room", "New words"],
    "reloads",
  ],
  [
    "a dot-folder scene behind a URL fragment",
    '<div id="scene" class="clip" data-composition-id="scene" data-composition-src=".scenes/scene#scene.html" data-start="0" data-duration="4"></div>',
    { ".scenes/scene": reloadScene },
    [".scenes/scene", "Make room", "New words"],
    "reloads",
  ],
  [
    "a scene behind a query",
    '<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html?v=1" data-start="0" data-duration="4"></div>',
    { "compositions/scene.html": reloadScene },
    ["compositions/scene.html", "Make room", "New words"],
    "reloads",
  ],
  [
    "a scene linked to a dot folder",
    '<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="4"></div>',
    {
      ".scenes/scene.html": reloadScene,
      "compositions/scene.html": { link: "../.scenes/scene.html" },
    },
    [".scenes/scene.html", "Make room", "New words"],
    "reloads",
  ],
] as const)
  test(`${label} ${outcome === "compiles" ? "takes the compiler" : "always reloads"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-scene-reload-"));
    const store = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const editor = createHyperframesApi(store, createReviewService(store));
    const app = new Hono().route("/api", editor);
    const signature = spyOn(hyperframes, "createProjectSignatureAsync");
    try {
      const project = await store.create({
        name: "Scene reload",
        width: 320,
        height: 240,
        duration: 4,
      });
      const write = async (path: string, content: string) => {
        await mkdir(join(project.path, path, ".."), { recursive: true });
        await writeFile(join(project.path, path), content);
      };
      await write(
        "index.html",
        `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4"><div id="words" class="clip" data-start="0" data-duration="4">Words</div>${host}</main></body></html>`,
      );
      for (const [path, content] of Object.entries(files)) {
        if (typeof content === "string") await write(path, content);
        else {
          await mkdir(join(project.path, path, ".."), { recursive: true });
          await symlink(content.link, join(project.path, path));
        }
      }
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=scene-reload`,
      );
      const url = redirect.headers.get("location")!;
      const loaded = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(loaded.status).toBe(200);
      const path = join(project.path, file);
      await writeFile(path, (await readFile(path, "utf8")).replace(from, to));
      signature.mockClear();
      const response = await app.request(`${url}&cutroom-timing=1`);
      if (outcome === "reloads") expect(response.status).toBe(409);
      else {
        expect(response.status).toBe(200);
        expect(signature).toHaveBeenCalled();
      }
    } finally {
      signature.mockRestore();
      await editor.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("a Script cut that rewrites generated captions swaps their scene as a fresh preview serves it, without compiling", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-caption-cut-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Caption cut",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const captionsPath = join(project.path, "compositions", "captions.html");
    const clip = (id: string, start: string, duration: string) =>
      `<div id="${id}" class="clip" data-start="${start}" data-duration="${duration}" data-track-index="0">Words</div>`;
    const page = (head: string, tail: string, length: string) =>
      `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30">\n${clip("head", "0", head)}\n${clip("tail", head, "2")}\n<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="${length}" data-track-index="1" data-width="320" data-height="240" data-track-kind="captions"></div></main></body></html>`;
    const captions = (
      groups: {
        start: number;
        end: number;
        words: [string, string, number][];
      }[],
      length: number,
      html: string,
    ) =>
      renderCaptions(
        {
          style: "karaoke",
          font: null,
          transcriptId: "t1",
          edits: {},
          wordTransforms: {},
          groups: groups.map(({ start, end, words }) => ({
            start,
            end,
            words: words.map(([id, text, at]) => ({ id, text, start: at })),
          })),
        },
        { id: "captions", width: 320, height: 240 },
        length,
        html,
      );
    const before = page("2", "2", "4");
    await mkdir(join(project.path, "compositions"), { recursive: true });
    await writeFile(path, before);
    await writeFile(
      captionsPath,
      captions(
        [
          {
            start: 0,
            end: 1.6,
            words: [
              ["w0", "One", 0],
              ["w1", "two", 0.5],
              ["w2", "three", 1],
            ],
          },
          { start: 2.2, end: 3.4, words: [["w3", "Four.", 2.2]] },
        ],
        4,
        before,
      ),
    );
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({
          timing: PreviewTimingSchema,
          scenes: z.record(z.string(), z.string()),
        })
        .parse(await response.json());
    };
    const loaded = await load("caption-cut");
    await read(loaded);

    // Cutting "two" closes half a second: the lines regroup and every later time moves.
    const after = page("1.5", "2", "3.5");
    await writeFile(path, after);
    await writeFile(
      captionsPath,
      captions(
        [
          {
            start: 0,
            end: 1.1,
            words: [
              ["w0", "One", 0],
              ["w2", "three", 0.5],
            ],
          },
          { start: 1.7, end: 2.9, words: [["w3", "Four.", 1.7]] },
        ],
        3.5,
        after,
      ),
    );
    signature.mockClear();
    const live = await read(loaded);
    expect(signature).not.toHaveBeenCalled();
    const fresh = await read(await load("caption-cut-fresh"));
    expect(live.timing.scenes).toEqual(fresh.timing.scenes);
    expect(live.scenes.captions).toBe(fresh.scenes.captions!);
    expect(live.scenes.captions).not.toContain(">two<");
    expect(live.timing.clips.map(({ id, values }) => ({ id, values }))).toEqual(
      fresh.timing.clips.map(({ id, values }) => ({ id, values })),
    );

    // The loaded page has fonts only for the characters it was compiled with.
    await writeFile(path, before);
    await writeFile(
      captionsPath,
      captions(
        [
          {
            start: 0,
            end: 1.6,
            words: [
              ["w0", "One", 0],
              ["w1", "два", 0.5],
              ["w2", "three", 1],
            ],
          },
          { start: 2.2, end: 3.4, words: [["w3", "Four.", 2.2]] },
        ],
        4,
        before,
      ),
    );
    signature.mockClear();
    const restored = await read(loaded);
    expect(signature).toHaveBeenCalled();
    expect(restored.scenes.captions).toContain(">два<");

    // A captions file Cutroom did not write is compiled, never rebuilt from.
    await writeFile(
      captionsPath,
      (await readFile(captionsPath, "utf8")).replace(
        ' data-word-id="w2"',
        ' data-word-id="w2" title="hand"',
      ),
    );
    signature.mockClear();
    const edited = await read(loaded);
    expect(signature).toHaveBeenCalled();
    expect(edited.scenes.captions).toContain('title="hand"');
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("correcting caption words swaps in the scene a fresh preview serves, without compiling", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-caption-word-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Caption word",
      width: 320,
      height: 240,
      duration: 4,
    });
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({
          timing: PreviewTimingSchema,
          scenes: z.record(z.string(), z.string()),
        })
        .parse(await response.json());
    };
    await mkdir(join(project.path, "compositions"), { recursive: true });
    const page = `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30">\n<div id="shot" class="clip" data-start="0" data-duration="4" data-track-index="0">Words</div>\n<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="4" data-track-index="1" data-width="320" data-height="240" data-track-kind="captions"></div></main></body></html>`;
    await writeFile(join(project.path, "index.html"), page);
    const correct = (edits: Record<string, string>, moved = false) =>
      writeFile(
        join(project.path, "compositions", "captions.html"),
        renderCaptions(
          {
            style: "karaoke",
            font: null,
            transcriptId: "t1",
            layout: {},
            edits,
            wordTransforms: moved ? { w0: { x: 10 } } : {},
            groups: [
              {
                start: 0,
                end: 1.6,
                words: [
                  { id: "w0", text: edits.w0 ?? "Ones", start: 0 },
                  { id: "w1", text: edits.w1 ?? "ate", start: 0.5 },
                ],
              },
            ],
          },
          { id: "captions", width: 320, height: 240 },
          4,
          page,
        ),
      );
    await correct({});
    const loaded = await load("caption-word");
    await read(loaded);
    for (const [name, change, shown] of [
      ["first", () => correct({ w1: "eaten" }), ">eaten<"],
      ["second", () => correct({ w0: "Onset", w1: "eaten" }), ">Onset<"],
      ["moved", () => correct({ w0: "Onset", w1: "eaten" }, true), ">Onset<"],
      ["put back", () => correct({ w1: "eaten" }), ">Ones<"],
    ] as const) {
      await change();
      signature.mockClear();
      const live = await read(loaded);
      expect(signature, name).not.toHaveBeenCalled();
      expect(live.scenes.captions, name).toContain(shown);
      const fresh = await read(await load(`caption-word-${name}`));
      expect(live.timing.scenes, name).toEqual(fresh.timing.scenes);
      expect(live.scenes.captions, name).toBe(fresh.scenes.captions!);
    }

    // A page opened on corrected captions takes the next correction too.
    const corrected = await load("caption-word-corrected");
    await read(corrected);
    await correct({ w0: "Onset", w1: "eaten" });
    signature.mockClear();
    const next = await read(corrected);
    expect(signature).not.toHaveBeenCalled();
    expect(next.scenes.captions).toContain(">Onset<");
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("each Script cut on one loaded preview swaps in the caption scene a fresh preview serves, serving only the new scene", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-caption-cuts-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  const served = spyOn(timingWork, "servedTiming");
  const sourceTiming = spyOn(timingWork, "previewSourceTiming");
  try {
    const project = await store.create({
      name: "Caption cuts",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const captionsPath = join(project.path, "compositions", "captions.html");
    const write = async (
      head: number,
      length: number,
      groups: [number, number, [string, string, number][]][],
    ) => {
      const page = `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30">\n<div id="head" class="clip" data-start="0" data-duration="${head}" data-track-index="0">Words</div>\n<div id="tail" class="clip" data-start="${head}" data-duration="2" data-track-index="0">Words</div>\n<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="${length}" data-track-index="1" data-width="320" data-height="240" data-track-kind="captions"></div></main></body></html>`;
      await writeFile(path, page);
      await writeFile(
        captionsPath,
        renderCaptions(
          {
            style: "karaoke",
            font: null,
            transcriptId: "t1",
            edits: {},
            wordTransforms: {},
            groups: groups.map(([start, end, words]) => ({
              start,
              end,
              words: words.map(([id, text, at]) => ({ id, text, start: at })),
            })),
          },
          { id: "captions", width: 320, height: 240 },
          length,
          page,
        ),
      );
    };
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const response = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(response.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({
          timing: PreviewTimingSchema,
          scenes: z.record(z.string(), z.string()),
        })
        .parse(await response.json());
    };
    await mkdir(join(project.path, "compositions"), { recursive: true });
    const original: [number, number, [string, string, number][]][] = [
      [
        0,
        1.6,
        [
          ["w0", "One", 0],
          ["w1", "two", 0.5],
          ["w2", "three", 1],
        ],
      ],
      [2.2, 3.4, [["w3", "Four.", 2.2]]],
    ];
    await write(2, 4, original);
    const loaded = await load("caption-cuts");
    const approved = await read(loaded);

    const cuts: [
      number,
      number,
      [number, number, [string, string, number][]][],
    ][] = [
      [
        1.5,
        3.5,
        [
          [
            0,
            1.1,
            [
              ["w0", "One", 0],
              ["w2", "three", 0.5],
            ],
          ],
          [1.7, 2.9, [["w3", "Four.", 1.7]]],
        ],
      ],
      [
        1,
        3,
        [
          [0, 0.6, [["w0", "One", 0]]],
          [1.2, 2.4, [["w3", "Four.", 1.2]]],
        ],
      ],
    ];
    for (const [index, [head, length, groups]] of cuts.entries()) {
      await write(head, length, groups);
      signature.mockClear();
      served.mockClear();
      sourceTiming.mockClear();
      const live = await read(loaded);
      expect(signature).not.toHaveBeenCalled();
      // The approved scene is proven to serve as compiled on the preview's first cut only, and the
      // page's timing is read once, from the page with the approved caption timing.
      expect(served).toHaveBeenCalledTimes(index === 0 ? 2 : 1);
      expect(sourceTiming).toHaveBeenCalledTimes(1);
      const fresh = await read(await load(`caption-cuts-fresh-${index}`));
      expect(live.timing.scenes).toEqual(fresh.timing.scenes);
      expect(live.scenes.captions).toBe(fresh.scenes.captions!);
      expect(
        live.timing.clips.map(({ id, values }) => ({ id, values })),
      ).toEqual(fresh.timing.clips.map(({ id, values }) => ({ id, values })));
    }

    // Undo restores the approved files: their timing is the approved read, not read again.
    await write(2, 4, original);
    sourceTiming.mockClear();
    const undone = await read(loaded);
    expect(sourceTiming).not.toHaveBeenCalled();
    expect(undone.timing).toEqual(approved.timing);
  } finally {
    sourceTiming.mockRestore();
    served.mockRestore();
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const footage of [false, true])
  test(`with a title beside ${footage ? "a scene with footage" : "generated captions"}, a ripple delete updates in place as a fresh preview has it`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-titled-scene-"));
    const store = await createProjectStore({
      dataDir: root,
      projectsDir: join(root, "projects"),
    });
    const editor = createHyperframesApi(store, createReviewService(store));
    const app = new Hono().route("/api", editor);
    const signature = spyOn(hyperframes, "createProjectSignatureAsync");
    try {
      const project = await store.create({
        name: "Titled scene",
        width: 320,
        height: 240,
        duration: 4,
      });
      const load = async (document: string) => {
        const redirect = await app.request(
          `/api/projects/${project.id}/isolated-preview?document=${document}`,
        );
        const url = redirect.headers.get("location")!;
        const response = await app.request(url, {
          headers: {
            "sec-fetch-dest": "iframe",
            "sec-fetch-site": "same-origin",
          },
        });
        expect(response.status).toBe(200);
        return url;
      };
      const read = async (url: string) => {
        const response = await app.request(`${url}&cutroom-timing=1`);
        expect(response.status).toBe(200);
        return z
          .object({
            timing: PreviewTimingSchema,
            scenes: z.record(z.string(), z.string()),
          })
          .parse(await response.json());
      };
      await mkdir(join(project.path, "compositions"), { recursive: true });
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=black:size=16x16:rate=30",
        "-t",
        "4",
        "-c:v",
        "libx264",
        join(project.path, "media.mp4"),
      ]);
      const fps = { num: 30, den: 1 };
      const words: Title = {
        ...defaultTitle(fps),
        out: { preset: "wipe", frames: 9 },
      };
      const write = async (head: number, tail: number, look = words) => {
        const length = head + tail;
        const page = `<html><head>${titleStyle([])}</head><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30">
<div id="head" class="clip" data-start="0" data-duration="${head}" data-track-index="0">Words</div>
<div id="tail" class="clip" data-start="${head}" data-duration="${tail}" data-track-index="0">Words</div>
<div id="title" class="clip" data-start="${head}" data-duration="1" data-track-index="2" ${titleAttributes(
          look,
          fps,
        )
          .flatMap(([name, value]) =>
            value === null ? [] : [`${name}="${value}"`],
          )
          .join(" ")}>Chapter</div>
<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="${footage ? 3 : length}" data-track-index="1" data-width="320" data-height="240" data-track-kind="captions"></div></main></body></html>`;
        await writeFile(join(project.path, "index.html"), page);
        await writeFile(
          join(project.path, "compositions", "captions.html"),
          footage
            ? '<!doctype html><html><body><template><div data-composition-id="captions" data-width="320" data-height="240" data-duration="3"><video id="shot" src="../media.mp4" muted data-start="0" data-duration="3"></video></div></template></body></html>'
            : renderCaptions(
                {
                  style: "karaoke",
                  font: null,
                  transcriptId: "t1",
                  edits: {},
                  wordTransforms: {},
                  groups: [
                    {
                      start: head,
                      end: head + 1,
                      words: [{ id: "w0", text: "One", start: head }],
                    },
                  ],
                },
                { id: "captions", width: 320, height: 240 },
                length,
                page,
              ),
        );
      };
      await write(2, 2);
      const loaded = await load("titled-scene");
      await read(loaded);
      const cut: Title = { ...words, out: { ...words.out, preset: "none" } };
      for (const [name, change] of [
        ["ripple", () => write(1.5, 2)],
        // A cut through a title turns off its transition there.
        ...(footage
          ? []
          : [["cut title", () => write(1.5, 1.5, cut)] as const]),
        ["undo", () => write(2, 2)],
      ] as const) {
        await change();
        signature.mockClear();
        const live = await read(loaded);
        expect(signature, name).not.toHaveBeenCalled();
        const fresh = await read(await load(`titled-scene-${name}`));
        expect(live.timing.scenes, name).toEqual(fresh.timing.scenes);
        const shown = ({ timing }: typeof live) =>
          timing.clips.map(({ id, values, title }) => ({ id, values, title }));
        expect(shown(live), name).toEqual(shown(fresh));
      }
    } finally {
      signature.mockRestore();
      await editor.dispose();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

const fadeOut =
  'data-transition-out="dissolve" data-transition-out-duration="0.1" data-transition-out-align="center" data-transition-out-under=""';
const fadeIn =
  'data-transition-in="dissolve" data-transition-in-duration="0.1" data-transition-in-align="center"';

/** A project of linked pictures and sounds from one recording, read as the open preview reads it. */
async function withTalk(
  run: (talk: {
    /** Saves the page. */
    save: (html: string) => Promise<void>;
    /** Opens a fresh preview and gives its address. */
    load: (document: string) => Promise<string>;
    /** What a preview is told after an edit. */
    read: (url: string) => Promise<PreviewTiming>;
    /** How many times a page was compiled since it was last cleared. */
    signature: { mockClear(): void };
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "cutroom-talk-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const media = createMediaService();
  const editor = createHyperframesApi(store, createReviewService(store), media);
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Talk",
      width: 320,
      height: 240,
      duration: 6,
    });
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:size=16x16:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000",
      "-t",
      "8",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      join(project.path, "talk.mp4"),
    ]);
    const path = join(project.path, "index.html");
    const load = async (document: string) => {
      const redirect = await app.request(
        `/api/projects/${project.id}/isolated-preview?document=${document}`,
      );
      const url = redirect.headers.get("location")!;
      const loaded = await app.request(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(loaded.status).toBe(200);
      return url;
    };
    const read = async (url: string) => {
      const response = await app.request(`${url}&cutroom-timing=1`);
      expect(response.status).toBe(200);
      return z
        .object({ live: z.literal(true), timing: PreviewTimingSchema })
        .parse(await response.json()).timing;
    };
    await run({ save: (html) => writeFile(path, html), load, read, signature });
  } finally {
    signature.mockRestore();
    await media.dispose();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

const clips = ({ clips }: PreviewTiming) =>
  clips.map(({ html, ...clip }) => clip);
const markup = (timing: PreviewTiming) =>
  new Map(
    timing.clips.map(({ id, html }) => [
      id,
      new Map(
        Array.from(
          (html ?? "").matchAll(/ ([\w-]+)="([^"]*)"/g),
          ([, name, value]) => [name!, value!] as const,
        ),
      ),
    ]),
  );

for (const [kind, described] of [
  ["fades", "with a crossfade into the next piece"],
  ["edges", "whose sounds fade in and out on their own"],
  ["mixed", "with a crossfade on a mixed dialogue track"],
  ["scene", "with a crossfade beside a scene"],
  ["plain", "without fades"],
  ["unspaced", "whose first clip has no space before it"],
] as const)
  test(`a Script cut ${described} is answered without compiling, as a fresh preview reads it`, async () => {
    const fades = kind !== "plain" && kind !== "unspaced";
    const [soundIn, soundOut] =
      kind === "edges"
        ? ['data-fade-in="0.02"', 'data-fade-out="0.02"']
        : [fadeIn, fadeOut];
    await withTalk(async ({ save, load, read, signature }) => {
      // A fader pins each routed clip's generated ID, including the new tail.
      const mixed = kind === "mixed";
      const bus = mixed
        ? '<hf-audio-group id="cutroom-main-track-1" data-cutroom-track="1" data-volume="0.8"></hf-audio-group>'
        : "";
      const routing = (id: string) =>
        mixed
          ? ` data-audio-group="cutroom-main-track-1" data-hf-id="hf-abc${id === "0-cut" ? "3" : id}"`
          : "";
      const pair = (
        id: string,
        link: string,
        start: string,
        duration: string,
        media: string,
        extra = "",
        video = "",
      ) =>
        `<video id="talk-${id}" class="clip" src="talk.mp4" muted data-link="${link}" data-start="${start}" data-media-start="${media}" data-duration="${duration}" data-track-index="0"${video}></video>
<audio id="voice-${id}"${routing(id)} class="clip" src="talk.mp4" data-link="${link}" data-start="${start}" data-media-start="${media}" data-duration="${duration}" data-track-index="1"${extra ? ` ${extra}` : ""}></audio>`;
      const page = (clips: string[]) =>
        `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="6">${bus}${kind === "unspaced" ? "" : "\n"}${clips.join("\n")}
</main></body></html>`;
      const scene = kind === "scene" ? ' data-cutroom-scene="camera"' : "";
      const original = page([
        pair("0", "lk-0", "0", "2", "0", fades ? soundOut : ""),
        pair("1", "lk-1", "2", "2", "2", fades ? `${soundIn} ${soundOut}` : ""),
        pair("2", "lk-2", "4", "2", "4", fades ? soundIn : "", scene),
      ]);
      // The writer's Script cut: the clip keeps its head, and a new piece carries its tail and fade.
      const cut = page([
        pair("0", "lk-0", "0", "0.5", "0"),
        pair("0-cut", "lk-9", "0.5", "1", "1", fades ? soundOut : ""),
        pair(
          "1",
          "lk-1",
          "1.5",
          "2",
          "2",
          fades ? `${soundIn} ${soundOut}` : "",
        ),
        pair("2", "lk-2", "3.5", "2", "4", fades ? soundIn : "", scene),
      ]);
      await save(original);
      const url = await load("fade-cut");

      await save(cut);
      signature.mockClear();
      const live = await read(url);
      expect(signature).not.toHaveBeenCalled();
      const fresh = await read(await load("fade-cut-reloaded"));
      expect(clips(live)).toEqual(clips(fresh));
      for (const id of [
        "talk-0-cut",
        "voice-0-cut",
        ...(fades ? ["voice-0"] : []),
      ])
        expect(markup(live).get(id)).toEqual(markup(fresh).get(id)!);

      await save(original);
      signature.mockClear();
      await read(url);
      expect(signature).not.toHaveBeenCalled();

      if (mixed) {
        // Changing a fade and gain together must not restore the old level.
        await save(
          cut.replace('id="voice-0"', 'id="voice-0" data-volume="0.35"'),
        );
        const quieter = await read(url);
        expect(markup(quieter).get("voice-0")?.get("data-volume")).toBe("0.35");
      }
    });
  });

test("changing a clip's settings is answered without compiling, as a fresh preview reads it", () =>
  withTalk(async ({ save, load, read, signature }) => {
    const page = (picture = "", sound = "") =>
      `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4">
<video id="talk" class="clip" src="talk.mp4" muted data-link="lk" data-start="0" data-duration="4" data-track-index="0" style="object-fit: contain"${picture}></video>
<audio id="voice" class="clip" src="talk.mp4" data-link="lk" data-start="0" data-duration="4" data-track-index="1"${sound}></audio>
</main></body></html>`;
    const grade = (value: object) =>
      ` data-color-grading="${JSON.stringify(value).replaceAll('"', "&quot;")}"`;
    await save(page());
    // Pages opened before and after the sound's copy is made name different files.
    let url: string;
    for (let opened = 0; ; opened++) {
      url = await load(`settings-${opened}`);
      const source = markup(await read(url))
        .get("voice")
        ?.get("src");
      if (source?.includes("cutroom-sound")) break;
      await Bun.sleep(50);
    }
    for (const [index, edited] of [
      page("", ' data-volume="0.4"'),
      page("", ' data-hidden=""'),
      page(' data-hidden=""'),
      page(grade({ adjust: { exposure: 0.3 } })),
      page(grade({ lut: { src: "luts/look.cube", intensity: 0.5 } })),
      page().replace(
        "object-fit: contain",
        "object-fit: contain; scale: 1.2; opacity: 0.6; clip-path: inset(4px 0px 0px 0px)",
      ),
      page(
        ' data-x="10" data-hf-edit-base-x="0" data-y="4" data-hf-edit-base-y="0"',
      ),
      page(),
    ].entries()) {
      await save(edited);
      signature.mockClear();
      const live = await read(url);
      expect(signature).not.toHaveBeenCalled();
      const fresh = await read(await load(`settings-reloaded-${index}`));
      expect(clips(live)).toEqual(clips(fresh));
      expect(markup(live).get("talk")).toEqual(markup(fresh).get("talk")!);
      expect(markup(live).get("voice")).toEqual(markup(fresh).get("voice")!);
    }
  }));

test("a Script cut that adds a crossfaded clip beside generated captions is refused before compiling", async () => {
  const root = await mkdtemp(join(tmpdir(), "cutroom-caption-fade-cut-"));
  const store = await createProjectStore({
    dataDir: root,
    projectsDir: join(root, "projects"),
  });
  const editor = createHyperframesApi(store, createReviewService(store));
  const app = new Hono().route("/api", editor);
  const signature = spyOn(hyperframes, "createProjectSignatureAsync");
  try {
    const project = await store.create({
      name: "Caption fade cut",
      width: 320,
      height: 240,
      duration: 4,
    });
    const path = join(project.path, "index.html");
    const captionsPath = join(project.path, "compositions", "captions.html");
    const clip = (id: string, start: string, duration: string, fade = "") =>
      `<div id="${id}" class="clip" data-start="${start}" data-duration="${duration}" data-track-index="0" ${fade}>Words</div>`;
    const page = (clips: string, length: string) =>
      `<html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30">\n${clips}\n<div id="captions" class="clip" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="${length}" data-track-index="1" data-width="320" data-height="240" data-track-kind="captions"></div></main></body></html>`;
    const captions = (
      words: [string, string, number][],
      length: number,
      html: string,
    ) =>
      renderCaptions(
        {
          style: "karaoke",
          font: null,
          transcriptId: "t1",
          edits: {},
          wordTransforms: {},
          groups: [
            {
              start: 0,
              end: length,
              words: words.map(([id, text, start]) => ({ id, text, start })),
            },
          ],
        },
        { id: "captions", width: 320, height: 240 },
        length,
        html,
      );
    const before = page(
      `${clip("head", "0", "2", fadeOut)}\n${clip("tail", "2", "2", fadeIn)}`,
      "4",
    );
    await mkdir(join(project.path, "compositions"), { recursive: true });
    await writeFile(path, before);
    await writeFile(
      captionsPath,
      captions(
        [
          ["w0", "One", 0],
          ["w1", "two", 1],
          ["w2", "three", 2],
        ],
        4,
        before,
      ),
    );
    const redirect = await app.request(
      `/api/projects/${project.id}/isolated-preview?document=caption-fade-cut`,
    );
    const url = redirect.headers.get("location")!;
    const loaded = await app.request(url, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(loaded.status).toBe(200);
    expect((await app.request(`${url}&cutroom-timing=1`)).status).toBe(200);

    // Cutting "two" rewrites the captions, and the kept tail of "head" is a new crossfaded clip.
    const after = page(
      `${clip("head", "0", "1")}\n${clip("head-cut", "1", "0.5", fadeOut)}\n${clip("tail", "1.5", "2", fadeIn)}`,
      "3.5",
    );
    await writeFile(path, after);
    await writeFile(
      captionsPath,
      captions(
        [
          ["w0", "One", 0],
          ["w2", "three", 1.5],
        ],
        3.5,
        after,
      ),
    );
    signature.mockClear();
    const cut = await app.request(`${url}&cutroom-timing=1`);
    expect(cut.status).toBe(409);
    expect(signature).not.toHaveBeenCalled();
  } finally {
    signature.mockRestore();
    await editor.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
