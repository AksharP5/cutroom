import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { gsap } from "gsap";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  LibraryAddedSchema,
  LibraryCatalogSchema,
  librarySearch,
} from "../src/shared/library";
import { ProjectDocumentSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { claudeToolPermissions } from "../src/server/agents/tool-permissions";
import { componentHost } from "../src/server/library/add";
import { createLibraryPreviews } from "../src/server/library/preview";
import {
  LIBRARY_POSTERS,
  LIBRARY_RELEASE,
  LibraryFramesSchema,
  createLibrary,
} from "../src/server/library/registry";
import { npmModule } from "../src/server/library/npmFiles";
import { withProjectScripts } from "../src/server/library/scripts";
import { createMcpServer } from "../src/server/mcp/server";
import { createLibraryRoutes } from "../src/server/library/routes";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";
import {
  COMMIT,
  REF,
  fragmentHtml,
  plainHtml,
  registryFetch,
} from "./library-fixture";

const index = `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1280" data-height="720" data-duration="12" data-fps="30"></main></body></html>`;

async function libraryFixture() {
  const fixture = await projectFixture();
  const registry = registryFetch();
  const library = createLibrary({
    dataDir: join(fixture.directory, "data"),
    fetchImpl: registry.fetchImpl,
    ref: REF,
  });
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app.route("/api/cutroom", timeline);
  fixture.app.route(
    "/api/cutroom",
    createLibraryRoutes(fixture.store, fixture.review, library, timeline),
  );
  const project = await fixture.store.create({ name: "Library" });
  await writeFile(join(project.path, "index.html"), index);
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fixture.request(path, method, body);
    return {
      status: response.status,
      body: (await response.json()) as unknown,
    };
  };
  const ok = async (path: string, method = "GET", body?: unknown) => {
    const result = await call(path, method, body);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  };
  const read = (path: string) => readFile(join(project.path, path), "utf8");
  const timelineView = async () =>
    TimelineViewSchema.parse(await ok(`/projects/${project.id}/timeline`));
  return { fixture, registry, project, call, ok, read, timelineView };
}

test("the list keeps valid blocks and components, says which can't be added, and is read once", async () => {
  const { fixture, registry, ok } = await libraryFixture();
  try {
    const catalog = LibraryCatalogSchema.parse(await ok("/library"));
    // Items that would write outside the project, at its root, under node_modules, or fetch code
    // from outside the pinned registry fail validation and are left out, as are examples.
    expect(catalog.items.map((item) => item.name)).toEqual([
      "lt-plain",
      "lt-clean-bar",
      "blur-in",
      "grain",
      "motion-blur",
      "halo",
      "old-title",
      "future-chart",
      "elsewhere",
      "globe",
      "pinned",
      "swapped",
      "eased",
      "redirected",
      "oversize",
    ]);
    const byName = new Map(catalog.items.map((item) => [item.name, item]));
    expect(byName.get("lt-clean-bar")).toMatchObject({
      kind: "block",
      category: "lower-thirds",
      duration: 4.8,
      hasPoster: true,
      cached: false,
    });
    expect(byName.get("blur-in")).toMatchObject({
      kind: "component",
      category: "text-effects",
    });
    expect(byName.get("old-title")?.disabled).toBe(
      "Deprecated: Use title-card instead",
    );
    expect(byName.get("motion-blur")).toMatchObject({
      disabled: "Needs your own HTML",
      hidden: true,
    });
    expect(byName.get("future-chart")?.disabled).toBe("Needs HyperFrames 0.11");
    // three.js from a CDN cannot load in preview or export, unless it is a release Cutroom pins;
    // GSAP and its plugins can, locally, and so can Google Fonts.
    expect(byName.get("globe")?.disabled).toBe("Needs online scripts");
    expect(byName.get("pinned")?.disabled).toBeUndefined();
    expect(byName.get("eased")?.disabled).toBeUndefined();
    // HyperFrames tags its demos as transitions too; only one checked over a cut stays one.
    expect(byName.get("eased")?.category).toBe("demos");
    // Items are read at the release's commit, never at a tag that could move.
    expect(
      registry.state.requests.every(
        (url) =>
          !url.includes("raw.githubusercontent.com") ||
          url.includes(`/hyperframes/${COMMIT}/registry/`),
      ),
    ).toBe(true);

    // The pinned tag never changes, so a complete list is not fetched again, even after a restart.
    const requests = registry.state.requests.length;
    registry.state.offline = true;
    const restarted = createLibraryRoutes(
      fixture.store,
      fixture.review,
      createLibrary({
        dataDir: join(fixture.directory, "data"),
        fetchImpl: registry.fetchImpl,
        ref: REF,
      }),
      createTimelineRoutes(fixture.store, fixture.review),
    );
    const again = LibraryCatalogSchema.parse(
      await (await restarted.request("/library")).json(),
    );
    expect(again.items).toHaveLength(15);
    expect(again.offline).toBe(false);
    expect(registry.state.requests.length).toBe(requests);
  } finally {
    await fixture.close();
  }
});

test("with no saved list and no network, the library says it can't be reached", async () => {
  const { fixture, registry, call } = await libraryFixture();
  try {
    registry.state.offline = true;
    const result = await call("/library");
    expect(result.status).toBe(502);
    expect(result.body).toMatchObject({
      error: expect.stringContaining("Can't reach the HyperFrames library."),
    });
  } finally {
    await fixture.close();
  }
});

test("adding a block copies its files, places one clip, records its license, and undoes in one step", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    const added = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 1,
        at: 30,
        mode: "overwrite",
        variables: { name: "Akshar" },
      }),
    );
    expect(added.composition).toBe("compositions/lt-clean-bar.html");
    // Documentation is left out; the scene and its asset land at the item's targets.
    expect(added.added.sort()).toEqual([
      "assets/lt/bar.png",
      "compositions/lt-clean-bar.html",
    ]);
    expect(existsSync(join(project.path, "TEMPLATE.md"))).toBe(false);
    expect(await read("assets/lt/bar.png")).toBe("PNG bytes");
    // The sandboxed preview cannot reach the CDN, so GSAP loads from the project's own copy.
    const scene = await read("compositions/lt-clean-bar.html");
    expect(scene).toContain(
      `<script src="../assets/vendor/gsap.min.js"></script>`,
    );
    expect(scene).not.toContain("cdn.jsdelivr.net");

    const view = await timelineView();
    const clip = view.timeline.clips.find((item) => item.id === added.clipId);
    // 4.8 seconds at 30 fps.
    expect(clip).toMatchObject({
      kind: "composition",
      track: 1,
      start: 30,
      duration: 144,
      label: "Lower Third, Clean Bar",
    });
    expect(await read("index.html")).toContain(
      `data-variable-values="{&quot;name&quot;:&quot;Akshar&quot;}"`,
    );
    const document = ProjectDocumentSchema.parse(
      JSON.parse(await read("cutroom.json")),
    );
    expect(document.library).toEqual([
      {
        name: "lt-clean-bar",
        ref: REF,
        source: "registry/blocks/lt-clean-bar",
        license: "Apache-2.0",
        author: "HeyGen",
        files: ["compositions/lt-clean-bar.html", "assets/lt/bar.png"],
      },
    ]);

    const history = (await ok(`/projects/${project.id}/history`)) as {
      entries: { label: string }[];
    };
    expect(history.entries.at(-1)?.label).toBe(
      "Added Lower Third, Clean Bar from the HyperFrames library",
    );

    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect((await timelineView()).timeline.clips).toEqual([]);
    expect(
      existsSync(join(project.path, "compositions/lt-clean-bar.html")),
    ).toBe(false);
    expect(existsSync(join(project.path, "assets/lt/bar.png"))).toBe(false);
    expect(
      ProjectDocumentSchema.parse(JSON.parse(await read("cutroom.json")))
        .library ?? [],
    ).toEqual([]);

    await ok(`/projects/${project.id}/history/redo`, "POST");
    expect((await timelineView()).timeline.clips).toHaveLength(1);
    expect(await read("assets/lt/bar.png")).toBe("PNG bytes");
  } finally {
    await fixture.close();
  }
});

test("by default an item goes over the picture, on the first free track above, cutting nothing", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    // Footage on V1 for the whole 12 seconds, and a title on V2 for its first 2.
    await writeFile(
      join(project.path, "index.html"),
      index.replace(
        "</main>",
        `<div id="talk" class="clip" data-start="0" data-duration="12" data-track-index="0">Talk</div><div id="card" class="clip" data-start="0" data-duration="2" data-track-index="1">Card</div></main>`,
      ),
    );
    const before = await read("index.html");
    const place = async (at: number) =>
      LibraryAddedSchema.parse(
        await ok(`/projects/${project.id}/library`, "POST", {
          name: "lt-clean-bar",
          track: 0,
          at,
        }),
      ).clipId;
    const clipOf = async (id: string) =>
      (await timelineView()).timeline.clips.find((clip) => clip.id === id);

    // V2 is busy at 1 second, so the item goes on a new V3 rather than onto the footage.
    const high = await place(30);
    expect(await clipOf(high)).toMatchObject({ track: 2, start: 30 });
    // V2 is free from 4 seconds on, so the next one goes there.
    const low = await place(120);
    expect(await clipOf(low)).toMatchObject({ track: 1, start: 120 });
    expect(await clipOf("talk")).toMatchObject({
      track: 0,
      start: 0,
      duration: 360,
    });

    // Each placement, its new track included, is one undo step.
    await ok(`/projects/${project.id}/history/undo`, "POST");
    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect(await read("index.html")).toBe(before);
  } finally {
    await fixture.close();
  }
});

test("on top, an item goes under captions showing there, and one undo puts their track back", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    // Captions straight over the footage, with no track between them.
    await writeFile(
      join(project.path, "index.html"),
      index.replace(
        "</main>",
        `<div id="talk" class="clip" data-start="0" data-duration="12" data-track-index="0">Talk</div><div id="words" class="clip" data-composition-id="words" data-composition-src="words.html" data-track-kind="captions" data-start="0" data-duration="12" data-track-index="1"></div></main>`,
      ),
    );
    const before = await read("index.html");
    const { clipId } = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 0,
        at: 30,
      }),
    );
    const { clips } = (await timelineView()).timeline;
    const trackOf = (id: string) => clips.find((clip) => clip.id === id)?.track;
    expect([trackOf("talk"), trackOf(clipId), trackOf("words")]).toEqual([
      0, 1, 2,
    ]);
    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect(await read("index.html")).toBe(before);
  } finally {
    await fixture.close();
  }
});

test("a second use shares unchanged files; an edited scene stays and the new copy goes beside it", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    const add = (at: number) =>
      ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 0,
        at,
      }).then((body) => LibraryAddedSchema.parse(body));
    await add(0);
    const again = await add(200);
    expect(again).toMatchObject({
      composition: "compositions/lt-clean-bar.html",
      added: [],
      kept: [],
    });

    const scene = join(project.path, "compositions/lt-clean-bar.html");
    await writeFile(
      scene,
      (await readFile(scene, "utf8")).replace(
        "Name Surname</span>",
        "Edited</span>",
      ),
    );
    await writeFile(join(project.path, "assets/lt/bar.png"), "my own bar");
    const edited = await add(400);
    expect(edited.composition).toBe("compositions/lt-clean-bar-2.html");
    expect(edited.added).toEqual(["compositions/lt-clean-bar-2.html"]);
    expect(edited.kept).toEqual(["assets/lt/bar.png"]);
    expect(await read("compositions/lt-clean-bar.html")).toContain(
      "Edited</span>",
    );
    expect(await read("assets/lt/bar.png")).toBe("my own bar");
    expect(
      (await timelineView()).timeline.clips.map((clip) => clip.src),
    ).toEqual([
      "compositions/lt-clean-bar.html",
      "compositions/lt-clean-bar.html",
      "compositions/lt-clean-bar-2.html",
    ]);
  } finally {
    await fixture.close();
  }
});

test("an untouched copy from before words became variables takes them in place, undoably", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    await mkdir(join(project.path, "compositions"), { recursive: true });
    await writeFile(
      join(project.path, "compositions/lt-plain.html"),
      plainHtml,
    );
    const added = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-plain",
        track: 0,
        at: 0,
        variables: { "lt-name": "Sam Rivera" },
      }),
    );
    // The file had no manual edits, so no name-2.html: the same file now has the field.
    expect(added).toMatchObject({
      composition: "compositions/lt-plain.html",
      textVariables: ["lt-name"],
    });
    const scene = await read("compositions/lt-plain.html");
    expect(scene).toContain(
      `<div id="lt-name" data-var-text="lt-name">Maya Chen</div>`,
    );
    // An id that reads as noise as a label stays plain words.
    expect(scene).toContain(`<div id="lt-sw-fill">on screen</div>`);
    expect(
      (await timelineView()).timeline.clips.map((clip) => clip.src),
    ).toEqual(["compositions/lt-plain.html"]);

    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect(await read("compositions/lt-plain.html")).toBe(plainHtml);
  } finally {
    await fixture.close();
  }
});

test("a fragment component plays from a generated host at the timeline's size, 3 seconds long", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    await rm(join(project.path, "assets/vendor/gsap.min.js"));
    const added = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "blur-in",
        track: 0,
        at: 0,
        mode: "insert",
      }),
    );
    expect(added.composition).toBe("compositions/blur-in.html");
    // The fragment is not a composition on its own, so only its host goes in, with the GSAP
    // copy an imported project may lack.
    expect(added.added).toEqual([
      "compositions/blur-in.html",
      "assets/vendor/gsap.min.js",
    ]);
    const host = await read("compositions/blur-in.html");
    expect(host).toContain(
      `data-composition-id="blur-in" data-width="1280" data-height="720" data-duration="3"`,
    );
    expect(host).toContain("tl.fromTo('.hf-ui-blur-in span', { opacity: 0 }");
    expect(host).toContain(`window.__timelines["blur-in"] = tl;`);
    expect(host).toContain(
      `<script src="../assets/vendor/gsap.min.js"></script>`,
    );
    expect((await timelineView()).timeline.clips[0]).toMatchObject({
      kind: "composition",
      duration: 90,
    });

    // A whole-composition component goes in as it is, at the length it names.
    const grain = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "grain",
        track: 1,
        at: 0,
      }),
    );
    expect(grain.composition).toBe("compositions/components/grain.html");
    expect(
      (await timelineView()).timeline.clips.find(
        ({ src }) => src === grain.composition,
      ),
    ).toMatchObject({ duration: 120 });
  } finally {
    await fixture.close();
  }
});

test("a host's recipe cannot close its script, and its declarations stay one attribute", () => {
  const host = componentHost(
    {
      name: "x",
      variables: [{ id: "a", type: "string", label: "A", default: "it's" }],
    },
    fragmentHtml.replace(
      "startTime);",
      "startTime);\n  tl.set('</script><script>alert(1)', {});",
    ),
    { width: 1920, height: 1080 },
    "compositions/x.html",
  );
  expect(host).toContain("tl.set('<\\/script><script>alert(1)', {});");
  expect(host).toContain(
    `data-composition-variables='[{"id":"a","type":"string","label":"A","default":"it&#39;s"}]'`,
  );
});

test("a host animates with every line of its note's example, and none of its words", () => {
  const host = componentHost(
    { name: "sign", variables: [] },
    `<div class="sign">Open</div>
<!--
  Timeline integration example (paste into your timeline):
  The sign swings (twice), then rests.

  const startTime = 0;
  const settle = (p) => 1 - Math.exp(-2 * p);
  // Swing in
  tl.fromTo(".sign", {
    rotation: 40,
  }, {
    rotation: 0,
    ease: settle,
  }, startTime);
  var STEPS = [
    [0.5, 20],
  ];
  STEPS.forEach(function (step) {
    tl.set(".sign", { y: step[1] }, startTime + step[0]);
  });
  gsap.utils.toArray(".lamp").forEach(function (lamp) {
    tl.set(lamp, { opacity: 0 }, endTime);
  });
-->`,
    { width: 1920, height: 1080 },
    "compositions/sign.html",
  );
  const script = host.slice(
    host.lastIndexOf("<script>") + 8,
    host.lastIndexOf("</script>"),
  );
  const calls: unknown[][] = [];
  const timeline = {
    fromTo: (...args: unknown[]) => calls.push(args),
    set: (...args: unknown[]) => calls.push(args),
    getChildren: () => [],
  };
  new Function("window", "gsap", script)(
    {},
    { timeline: () => timeline, utils: { toArray: () => ["lamp"] } },
  );
  expect(calls).toEqual([
    [".sign", { rotation: 40 }, { rotation: 0, ease: expect.any(Function) }, 0],
    [".sign", { y: 20 }, 0.5],
    ["lamp", { opacity: 0 }, 3],
  ]);
});

test("a recipe written for a later moment plays from the start of its clip", () => {
  const host = componentHost(
    { name: "wipe", variables: [] },
    `<i class="cell"></i><!-- Timeline integration example:
  tl.to({}, { duration: 0.6 }, 3.0);
  tl.to({}, { duration: 0.6 }, 3.6);
-->`,
    { width: 1920, height: 1080 },
    "compositions/wipe.html",
  );
  const script = host.slice(
    host.lastIndexOf("<script>") + 8,
    host.lastIndexOf("</script>"),
  );
  const window: { __timelines?: Record<string, gsap.core.Timeline> } = {};
  new Function("window", "gsap", script)(window, gsap);
  expect(
    window.__timelines?.wipe
      ?.getChildren(false)
      .map((move) => Number(move.startTime().toFixed(3))),
  ).toEqual([0, 0.6]);
});

test("a host loads the GSAP plugin its recipe moves with", () => {
  const host = componentHost(
    { name: "arc", variables: [] },
    `<i class="dot"></i><!-- Timeline integration:
  if (window.MotionPathPlugin) gsap.registerPlugin(MotionPathPlugin); tl.to(".dot", { motionPath: "#arc" }, startTime);
-->`,
    { width: 1920, height: 1080 },
    "compositions/arc.html",
  );
  expect(host).toContain('src="../assets/vendor/MotionPathPlugin.min.js"');
  expect(host).toContain('tl.to(".dot", { motionPath: "#arc" }, startTime);');
});

test("refused items leave the project untouched", async () => {
  const { fixture, project, call, read } = await libraryFixture();
  try {
    const before = await read("index.html");
    const outside = await call(`/projects/${project.id}/library`, "POST", {
      name: "elsewhere",
      track: 0,
      at: 0,
    });
    expect(outside.status).toBe(422);
    expect(outside.body).toMatchObject({
      error: expect.stringContaining("https://cdn.jsdelivr.net"),
    });
    const deprecated = await call(`/projects/${project.id}/library`, "POST", {
      name: "old-title",
      track: 0,
      at: 0,
    });
    expect(deprecated.status).toBe(422);
    // A release can bring effects the list does not know yet; they would place an empty clip.
    const effect = await call(`/projects/${project.id}/library`, "POST", {
      name: "halo",
      track: 0,
      at: 0,
    });
    expect(effect.status).toBe(422);
    expect(effect.body).toMatchObject({ error: "Halo: Needs your own HTML" });
    // Items that would write outside the project, at its root (bunfig.toml), under node_modules, or
    // take code from outside the pinned registry are not in the library at all.
    for (const name of ["escape", "root-config", "node-modules", "cdn-code"]) {
      const refused = await call(`/projects/${project.id}/library`, "POST", {
        name,
        track: 0,
        at: 0,
      });
      expect(refused.status, name).toBe(404);
    }
    expect(existsSync(join(project.path, "bunfig.toml"))).toBe(false);
    expect(await read("index.html")).toBe(before);
    expect(existsSync(join(project.path, "compositions"))).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("a redirect is refused rather than followed", async () => {
  const fixture = await projectFixture();
  try {
    const library = createLibrary({
      dataDir: join(fixture.directory, "data"),
      ref: REF,
      fetchImpl: (async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://example.com/registry.json" },
        })) as unknown as typeof fetch,
    });
    await expect(library.catalog()).rejects.toThrow("redirected");
  } finally {
    await fixture.close();
  }
});

test("agents search freely, and adding from the library always asks", () => {
  const permissions = claudeToolPermissions(true);
  expect(permissions.allowedTools).toContain(
    "mcp__cutroom_studio__library_search",
  );
  expect(permissions.allowedTools).not.toContain(
    "mcp__cutroom_studio__library_add",
  );
  expect(permissions.settings.permissions.ask).toContain(
    "mcp__cutroom_studio__library_add",
  );
});

test("a placement the timeline refuses writes nothing and leaves no history", async () => {
  const { fixture, project, call, ok, read } = await libraryFixture();
  try {
    const view = TimelineViewSchema.parse(
      await ok(`/projects/${project.id}/timeline`),
    );
    await ok(`/projects/${project.id}/commands`, "POST", {
      expectedRevision: view.revision,
      commands: [{ type: "setTrack", index: 1, kind: "audio" }],
    });
    const entries = async () =>
      (
        (await ok(`/projects/${project.id}/history`)) as {
          entries: unknown[];
        }
      ).entries.length;
    const before = {
      entries: await entries(),
      source: await read("index.html"),
    };
    const refused = await call(`/projects/${project.id}/library`, "POST", {
      name: "lt-clean-bar",
      track: 1,
      at: 0,
    });
    expect(refused.status).toBe(422);
    expect(await entries()).toBe(before.entries);
    expect(await read("index.html")).toBe(before.source);
    expect(existsSync(join(project.path, "compositions"))).toBe(false);
    expect(existsSync(join(project.path, "assets/lt"))).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("item files and posters refuse redirects and bodies past their caps", async () => {
  const { fixture, project, call } = await libraryFixture();
  try {
    for (const [name, reason] of [
      ["redirected", "redirected"],
      ["oversize", "larger than"],
    ] as const) {
      const added = await call(`/projects/${project.id}/library`, "POST", {
        name,
        track: 0,
        at: 0,
      });
      expect(added.status, name).toBe(502);
      expect(added.body).toMatchObject({
        error: expect.stringContaining(reason),
      });
    }
    expect(existsSync(join(project.path, "compositions"))).toBe(false);
    const poster = await call("/library/posters/redirected");
    expect(poster.status).toBe(502);
  } finally {
    await fixture.close();
  }
});

test("a script an item loads from npm goes into the project once its bytes match the pinned ones", async () => {
  const { fixture, project, ok, call, read } = await libraryFixture();
  try {
    const swapped = await call(`/projects/${project.id}/library`, "POST", {
      name: "swapped",
      track: 0,
      at: 0,
    });
    expect(swapped.status).toBe(502);
    expect(existsSync(join(project.path, "compositions"))).toBe(false);

    await ok(`/projects/${project.id}/library`, "POST", {
      name: "pinned",
      track: 0,
      at: 0,
    });
    expect(await read("compositions/pinned.html")).toContain(
      `<script src="../assets/vendor/three%400.147.0/examples/js/shaders/CopyShader.js"></script>`,
    );
    expect(
      await read(
        "assets/vendor/three@0.147.0/examples/js/shaders/CopyShader.js",
      ),
    ).toContain("THREE.CopyShader = CopyShader;");

    const copied = "three@0.147.0/examples/js/shaders/CopyShader.js";
    await writeFile(
      join(fixture.directory, "data/library", REF, "npm", copied),
      "tampered",
    );
    await rm(join(project.path, "assets/vendor", copied));
    await ok(`/projects/${project.id}/library`, "POST", {
      name: "pinned",
      track: 0,
      at: 200,
    });
    expect(await read(`assets/vendor/${copied}`)).toContain(
      "THREE.CopyShader = CopyShader;",
    );
  } finally {
    await fixture.close();
  }
});

test("modules load from the project, with the import map and the package's own names resolved", () => {
  const { html, vendored } = withProjectScripts(
    `<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/"}}</script>
<script type="module">import * as THREE from "three"; import { RenderPass } from "three/addons/postprocessing/RenderPass.js"; import other from "https://example.com/other.js";</script>
<script>import("https://cdn.jsdelivr.net/npm/three@0.184.0/+esm");</script>`,
    "compositions/components/scene.html",
  );
  expect(html.trim())
    .toBe(`<script type="module">import * as THREE from "./assets/vendor/three%400.170.0/build/three.module.js"; import { RenderPass } from "./assets/vendor/three%400.170.0/examples/jsm/postprocessing/RenderPass.js"; import other from "https://example.com/other.js";</script>
<script>import("./assets/vendor/three%400.184.0/build/three.module.js");</script>`);
  expect([...vendored]).toEqual([
    "three@0.170.0/build/three.module.js",
    "three@0.170.0/examples/jsm/postprocessing/RenderPass.js",
    "three@0.184.0/build/three.module.js",
  ]);

  // An item's own files can use its map's names, so a map to them stays as written.
  const own = `<script type="importmap">{"imports":{"three":"./assets/three.module.min.js"}}</script><script type="module">import * as THREE from "three";</script>`;
  expect(withProjectScripts(own, "compositions/scene.html").html).toBe(own);

  expect(
    npmModule(
      "three@0.170.0/examples/jsm/postprocessing/RenderPass.js",
      `import {\n\tColor\n} from 'three';\nimport { Pass } from './Pass.js';\n// from 'three'\n`,
    ),
  ).toEqual({
    code: `import {\n\tColor\n} from '../../../build/three.module.js';\nimport { Pass } from './Pass.js';\n// from 'three'\n`,
    imports: [
      "three@0.170.0/build/three.module.js",
      "three@0.170.0/examples/jsm/postprocessing/Pass.js",
    ],
  });
});

test("a damaged or tampered cache counts as not downloaded", async () => {
  const { fixture, registry, project, ok, read } = await libraryFixture();
  try {
    const add = (at: number) =>
      ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 0,
        at,
      });
    await add(0);
    const cached = join(
      fixture.directory,
      "data/library",
      REF,
      "items/lt-clean-bar",
    );
    await writeFile(join(cached, ".files.json"), "{not json");
    await writeFile(join(cached, "assets/lt/bar.png"), "tampered");
    const fetched = registry.state.requests.length;
    await rm(join(project.path, "assets/lt/bar.png"));
    await add(200);
    // Both were fetched again, so the project gets the registry's bytes, not the tampered ones.
    expect(registry.state.requests.length).toBeGreaterThan(fetched);
    expect(await read("assets/lt/bar.png")).toBe("PNG bytes");
  } finally {
    await fixture.close();
  }
});

test("GSAP plugins load from the project's own copies", async () => {
  const { fixture, project, ok, read } = await libraryFixture();
  try {
    const added = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "eased",
        track: 0,
        at: 0,
      }),
    );
    expect(added.added).toContain("assets/vendor/CustomEase.min.js");
    const scene = await read("compositions/eased.html");
    expect(scene).toContain('src="../assets/vendor/CustomEase.min.js"');
    expect(scene).not.toContain("cdn.jsdelivr.net");
  } finally {
    await fixture.close();
  }
});

test("an item without a license records the registry's, marked as inherited", async () => {
  const { fixture, project, ok, read } = await libraryFixture();
  try {
    await ok(`/projects/${project.id}/library`, "POST", {
      name: "blur-in",
      track: 0,
      at: 0,
    });
    expect(
      ProjectDocumentSchema.parse(JSON.parse(await read("cutroom.json")))
        .library,
    ).toEqual([
      {
        name: "blur-in",
        ref: REF,
        source: "registry/components/blur-in",
        license: "Apache-2.0",
        licenseInherited: true,
        files: ["compositions/blur-in.html"],
      },
    ]);
  } finally {
    await fixture.close();
  }
});

test("undoing a second use keeps the files the first one placed", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    const add = (at: number) =>
      ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 0,
        at,
      }).then((body) => LibraryAddedSchema.parse(body));
    const first = await add(0);
    await add(200);
    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect(
      (await timelineView()).timeline.clips.map((clip) => clip.id),
    ).toEqual([first.clipId]);
    expect(await read("assets/lt/bar.png")).toBe("PNG bytes");
    expect(await read("compositions/lt-clean-bar.html")).toContain(
      "lt-clean-bar",
    );
  } finally {
    await fixture.close();
  }
});

test("the Library reads the release Cutroom's HyperFrames packages pin", async () => {
  const pinned = JSON.parse(
    await readFile(
      new URL("../node_modules/hyperframes/package.json", import.meta.url),
      "utf8",
    ),
  ) as { version: string };
  expect<string>(LIBRARY_RELEASE.version).toBe(pinned.version);
  expect(LIBRARY_RELEASE.commit).toBe(COMMIT);
});

test("search matches the title as the panel shows it, commas included", () => {
  const matches = librarySearch("Lower Third, Clean");
  expect(
    matches({
      title: "Lower Third — Clean Bar",
      name: "lt-clean-bar",
      tags: [],
      description: "Minimal",
    }),
  ).toBe(true);
});

test("an item the list missed on a bad connection appears once the registry answers", async () => {
  const fixture = await projectFixture();
  try {
    const registry = registryFetch();
    let dropped = false;
    const library = createLibrary({
      dataDir: join(fixture.directory, "data"),
      fetchImpl: Object.assign(
        async (...[input, init]: Parameters<typeof fetch>) => {
          if (!dropped && String(input).includes("/blocks/lt-plain/")) {
            dropped = true;
            throw new TypeError("fetch failed");
          }
          return registry.fetchImpl(input, init);
        },
        { preconnect: fetch.preconnect },
      ),
      ref: REF,
      retryMs: 0,
    });
    const names = async () =>
      (await library.catalog()).items.map(({ name }) => name);
    expect(await names()).not.toContain("lt-plain");
    expect(await names()).toContain("lt-plain");
    const requests = registry.state.requests.length;
    await names();
    expect(registry.state.requests.length).toBe(requests);
  } finally {
    await fixture.close();
  }
});

test("a slow download goes on while its file keeps arriving, and stops when it stalls", async () => {
  const fixture = await projectFixture();
  try {
    const registry = registryFetch();
    let chunks = 8;
    const library = createLibrary({
      dataDir: join(fixture.directory, "data"),
      fetchImpl: Object.assign(
        async (...[input, init]: Parameters<typeof fetch>) => {
          if (!String(input).endsWith("bar.png"))
            return registry.fetchImpl(input, init);
          let sent = 0;
          return new Response(
            new ReadableStream({
              async pull(controller) {
                if (sent++ === 8) return controller.close();
                if (sent > chunks)
                  return new Promise((_, reject) =>
                    init!.signal!.addEventListener("abort", () =>
                      reject(init!.signal!.reason),
                    ),
                  );
                await Bun.sleep(40);
                controller.enqueue(new Uint8Array(4));
              },
            }),
          );
        },
        { preconnect: fetch.preconnect },
      ),
      ref: REF,
      timeoutMs: 200,
    });
    const item = await library.item("lt-clean-bar");
    chunks = 3;
    await expect(library.files(item)).rejects.toThrow(
      "Can't reach the HyperFrames library.",
    );
    chunks = 8;
    await library.files(item);
    expect(
      await readFile(join(library.itemDir(item.name), "assets/lt/bar.png")),
    ).toHaveLength(32);
  } finally {
    await fixture.close();
  }
});

test("a saved list goes offline when a download fails, and back once the registry answers", async () => {
  const fixture = await projectFixture();
  try {
    const registry = registryFetch();
    const library = createLibrary({
      dataDir: join(fixture.directory, "data"),
      fetchImpl: registry.fetchImpl,
      ref: REF,
      retryMs: 0,
    });
    const routes = createLibraryRoutes(
      fixture.store,
      fixture.review,
      library,
      createTimelineRoutes(fixture.store, fixture.review),
    );
    const list = async () =>
      LibraryCatalogSchema.parse(
        await (await routes.request("/library")).json(),
      );
    expect((await list()).offline).toBe(false);
    // The list is saved; the network drops before any item was downloaded.
    registry.state.offline = true;
    const item = await library.item("lt-clean-bar");
    await expect(library.files(item)).rejects.toThrow(
      "Can't reach the HyperFrames library.",
    );
    const offline = await list();
    expect(offline.offline).toBe(true);
    // The panel disables what it has not downloaded.
    expect(
      offline.items.find(({ name }) => name === "lt-clean-bar")?.cached,
    ).toBe(false);
    registry.state.offline = false;
    expect((await list()).offline).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("a preview serves only its own files, under a sandboxing policy", async () => {
  const fixture = await projectFixture();
  try {
    const registry = registryFetch();
    const previews = createLibraryPreviews(
      createLibrary({
        dataDir: join(fixture.directory, "data"),
        fetchImpl: registry.fetchImpl,
        ref: REF,
      }),
    );
    const open = await previews.request(
      "/cutroom/library/lt-clean-bar/preview?width=640&height=360",
    );
    expect(open.status).toBe(302);
    const page = open.headers.get("location")!;
    expect(page).toMatch(
      /^\/api\/isolated\/[0-9a-f-]{36}\/lt-clean-bar\/640x360\/$/,
    );
    const request = (path: string) =>
      previews.request(`http://127.0.0.1${path.replace(/^\/api/, "")}`);
    const document = await request(page);
    expect(document.status).toBe(200);
    expect(document.headers.get("content-security-policy")).toStartWith(
      "sandbox allow-scripts; default-src 'none'",
    );
    const html = await document.text();
    expect(html).toContain(
      'data-hyperframes-preview-runtime="1" src="../../runtime.js"',
    );
    // The scene goes in at its own length, with its asset beside it.
    expect(html).toContain('data-duration="4.8"');
    expect((await request(`${page}assets/lt/bar.png`)).status).toBe(200);
    const runtime = await request(
      `${page.replace(/\/[^/]+\/\d+x\d+\/$/, "/")}runtime.js`,
    );
    expect(runtime.status).toBe(200);
    const built = new URL(
      "hyperframe.runtime.iife.js",
      import.meta.resolve("@hyperframes/core"),
    );
    // The vendor build adds one newline to the file after embedding the runtime.
    expect(`${await runtime.text()}\n`).toBe(await Bun.file(built).text());
    // Nothing outside the built folder, no hidden file, and no folder that was never built.
    for (const path of [
      `${page}..%2F..%2F..%2Fcatalog.json`,
      `${page}.preview@640x360.html`,
      page.replace("640x360", "1920x1080"),
    ])
      expect((await request(path)).status, path).toBe(404);
  } finally {
    await fixture.close();
  }
});

test("a part marked from an In point keeps its place and length and plays from there, in one step", async () => {
  const { fixture, project, ok, read, timelineView } = await libraryFixture();
  try {
    const added = LibraryAddedSchema.parse(
      await ok(`/projects/${project.id}/library`, "POST", {
        name: "lt-clean-bar",
        track: 0,
        at: 30,
        start: 24,
        duration: 60,
      }),
    );
    const clip = (await timelineView()).timeline.clips.find(
      ({ id }) => id === added.clipId,
    );
    // 24 frames in at 30 fps.
    expect(clip).toMatchObject({ start: 30, duration: 60, mediaStart: 0.8 });
    expect(await read("index.html")).toContain('data-playback-start="0.8"');
    await ok(`/projects/${project.id}/history/undo`, "POST");
    expect((await timelineView()).timeline.clips).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("an overwrite from an In point past a Library item's end leaves the destination alone", async () => {
  const { fixture, project, call, ok, read, timelineView } =
    await libraryFixture();
  try {
    const source = index.replace(
      "</main>",
      '<div id="title" data-start="0" data-duration="2" data-track-index="0">Keep me</div></main>',
    );
    await writeFile(join(project.path, "index.html"), source);
    const history = `/projects/${project.id}/history`;
    const before = await ok(history);
    const add = (range: { start: number; duration?: number }) =>
      call(`/projects/${project.id}/library`, "POST", {
        name: "blur-in",
        track: 0,
        at: 0,
        mode: "overwrite",
        ...range,
      });
    for (const range of [{ start: 300, duration: 60 }, { start: 90 }]) {
      const refused = await add(range);
      expect(refused.status).toBe(422);
    }
    expect(await read("index.html")).toBe(source);
    expect(await ok(history)).toEqual(before);
    expect(existsSync(join(project.path, "compositions"))).toBe(false);

    // A component's 3 seconds is only its default length; a title can hold
    // longer, as dragging its end on the timeline allows.
    expect((await add({ start: 60, duration: 60 })).status).toBe(200);
    expect((await timelineView()).timeline.clips).toContainEqual(
      expect.objectContaining({
        kind: "composition",
        mediaStart: 2,
        duration: 60,
      }),
    );
  } finally {
    await fixture.close();
  }
});

test("search gives lengths in the timeline's frames, as library_add takes them", async () => {
  const { fixture, project, ok } = await libraryFixture();
  try {
    const found = (await ok(
      `/projects/${project.id}/library?query=${encodeURIComponent("lower third")}`,
    )) as { items: { name: string; duration: number }[] };
    // 4.8 seconds at the timeline's 30 fps.
    expect(found.items).toEqual([
      expect.objectContaining({ name: "lt-clean-bar", duration: 144 }),
    ]);
    const component = (await ok(
      `/projects/${project.id}/library?query=blur`,
    )) as { items: { name: string; duration: number }[] };
    expect(component.items[0]).toMatchObject({ name: "blur-in", duration: 90 });
    await writeFile(
      join(project.path, "fast.html"),
      index.replace('data-fps="30"', 'data-fps="60"'),
    );
    const { server } = createMcpServer({
      fetch: (url, init) => fixture.app.request(url, init),
    });
    const client = new Client({ name: "library-test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    expect(
      await client.callTool({
        name: "library_search",
        arguments: {
          projectId: project.id,
          query: "lower third",
          composition: "fast.html",
        },
      }),
    ).toMatchObject({
      structuredContent: { result: { items: [{ duration: 288 }] } },
    });
    await client.close();
  } finally {
    await fixture.close();
  }
});

test("a preview carries the fonts its item names, as an export does", async () => {
  const fixture = await projectFixture();
  try {
    const previews = createLibraryPreviews(
      createLibrary({
        dataDir: join(fixture.directory, "data"),
        fetchImpl: registryFetch().fetchImpl,
        ref: REF,
      }),
    );
    const open = await previews.request(
      "/cutroom/library/blur-in/preview?width=640&height=360",
    );
    const page = open.headers.get("location")!.replace(/^\/api/, "");
    expect(await (await previews.request(page)).text()).toMatch(
      /@font-face \{[^}]*font-family: "Inter"[^}]*src: url\("data:font\/woff2/,
    );
  } finally {
    await fixture.close();
  }
});

test("previews at two sizes share the item's files, and only a component host is drawn per size", async () => {
  const fixture = await projectFixture();
  try {
    const registry = registryFetch();
    const library = createLibrary({
      dataDir: join(fixture.directory, "data"),
      fetchImpl: registry.fetchImpl,
      ref: REF,
    });
    const previews = createLibraryPreviews(library);
    for (const [name, size] of [
      ["lt-clean-bar", "width=640&height=360"],
      ["lt-clean-bar", "width=1080&height=1920"],
      ["blur-in", "width=640&height=360"],
      ["blur-in", "width=1080&height=1920"],
    ])
      expect(
        (await previews.request(`/cutroom/library/${name}/preview?${size}`))
          .status,
      ).toBe(302);
    const files = async (name: string) =>
      (await readdir(library.previewDir(name), { recursive: true })).sort();
    expect(await files("lt-clean-bar")).toEqual([
      ".preview@1080x1920.html",
      ".preview@640x360.html",
      "assets",
      "assets/lt",
      "assets/lt/bar.png",
      "assets/vendor",
      "assets/vendor/gsap.min.js",
      "compositions",
      "compositions/lt-clean-bar.html",
      "index@1080x1920.html",
      "index@640x360.html",
    ]);
    expect(
      (await files("blur-in")).filter((path) =>
        path.startsWith("compositions/"),
      ),
    ).toEqual([
      "compositions/blur-in@1080x1920.html",
      "compositions/blur-in@640x360.html",
    ]);
  } finally {
    await fixture.close();
  }
});

test("startup removes the caches of other HyperFrames releases", async () => {
  const fixture = await projectFixture();
  try {
    const root = join(fixture.directory, "data/library");
    await mkdir(join(root, "v0.9.20/items/old"), { recursive: true });
    await mkdir(join(root, REF), { recursive: true });
    await createLibrary({
      dataDir: join(fixture.directory, "data"),
      ref: REF,
    }).removeOtherReleases();
    expect(await readdir(root)).toEqual([REF]);
  } finally {
    await fixture.close();
  }
});

test("the drawn posters are the pinned release's, and every poster the list offers ships", async () => {
  // A new pin needs `bun scripts/draw-library-posters.ts`; until then the old frames are ignored.
  const drawn = LibraryFramesSchema.parse(
    await Bun.file(join(LIBRARY_POSTERS, "frames.json")).json(),
  );
  expect(drawn.release).toBe(LIBRARY_RELEASE.version);
  const shipped = (await readdir(LIBRARY_POSTERS))
    .filter((file) => file.endsWith(".webp"))
    .sort();
  expect(shipped).toEqual(
    Object.entries(drawn.items)
      .filter(([, item]) => item.poster)
      .map(([name]) => `${name}.webp`)
      .sort(),
  );
});
