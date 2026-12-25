import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "parse5";
import { z } from "zod";
import { createMcpServer } from "../src/server/mcp/server";
import { createVariableRoutes } from "../src/server/projects/variables";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import {
  SceneVariablesSchema,
  VariablesStateSchema,
  renderCommand,
} from "../src/shared/variables";
import {
  elementAttributes,
  parseComposition,
} from "../src/server/timeline/composition";
import { readColourVariable } from "../src/server/timeline/style";
import { emptyTimelineSettings } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

const DECLARATIONS = [
  { id: "title", type: "string", label: "Title", default: "Hello" },
  { id: "accent", type: "color", label: "Accent", default: "#ff0000" },
  {
    id: "size",
    type: "number",
    label: "Size",
    default: 64,
    min: 8,
    max: 200,
  },
];
const SOURCE = `<!doctype html>
<html data-composition-variables='${JSON.stringify(DECLARATIONS)}'>
<head><meta charset="utf-8"><style>#headline{color:var(--accent)}</style></head>
<body>
  <div id="root" data-composition-id="main" data-width="320" data-height="240" data-duration="2">
    <h1 id="headline" class="clip" data-start="0" data-duration="2" data-track-index="0" data-var-text="title">Hello</h1>
    <p id="caption" class="clip" data-start="0" data-duration="2" data-track-index="1" style="color: #00ff00">Plain words</p>
  </div>
</body>
</html>
`;

async function fixture(beforeVariableEdit?: () => Promise<void>) {
  const f = await projectFixture();
  const variables = createVariableRoutes(f.store, {
    ...f.review,
    editComposition: (project, composition, token, work) =>
      f.review.editComposition(project, composition, token, async () => {
        await beforeVariableEdit?.();
        return work();
      }),
  });
  f.app.route("/api/cutroom", variables);
  const editor = createHyperframesApi(f.store, f.review);
  f.app.route("/api", editor);
  const project = await f.store.create({
    name: "Template",
    duration: 2,
    width: 320,
    height: 240,
  });
  const file = join(project.path, "index.html");
  await writeFile(file, SOURCE);
  const json = async (response: Response) => {
    const body: unknown = await response.json();
    if (!response.ok)
      throw new Error(
        `${response.status} ${z.object({ error: z.string() }).parse(body).error}`,
      );
    return VariablesStateSchema.parse(body);
  };
  const base = `/projects/${project.id}/variables`;
  return {
    ...f,
    variables,
    project,
    source: () => readFile(file, "utf8"),
    read: async () => json(await f.request(base)),
    preview: (values: unknown) =>
      f.request(`${base}/preview`, "PUT", { values }),
    setDefault: (id: string, value: unknown) =>
      f.request(`${base}/default`, "POST", { id, value }),
    declare: (body: unknown) => f.request(`${base}/declare`, "POST", body),
    undo: () => f.request(`/projects/${project.id}/history/undo`, "POST"),
    json,
    async close() {
      await editor.dispose();
      await f.close();
    },
  };
}

/** The declarations HyperFrames will read from the written file, through a real HTML parser. */
function writtenDeclarations(html: string): unknown {
  const root = parse(html).childNodes.find(
    (node) => "tagName" in node && node.tagName === "html",
  );
  const attribute =
    root && "attrs" in root
      ? root.attrs.find((item) => item.name === "data-composition-variables")
      : undefined;
  return attribute && JSON.parse(attribute.value);
}

/** Script elements an HTML parser finds, so markup inside an attribute value does not count. */
function scripts(html: string): number {
  const count = (node: unknown): number => {
    const parsed = z
      .object({
        tagName: z.string().optional(),
        childNodes: z.array(z.unknown()).optional(),
      })
      .parse(node);
    return (
      Number(parsed.tagName === "script") +
      (parsed.childNodes ?? []).reduce<number>(
        (sum, child) => sum + count(child),
        0,
      )
    );
  };
  return count(parse(html));
}

test("image overrides name project assets and preserve authored image metadata when saved", async () => {
  const f = await fixture();
  try {
    const logo = {
      id: "logo",
      type: "image",
      label: "Logo",
      default: { url: "assets/first.svg", alt: "Logo", fit: "contain" },
    };
    const source = SOURCE.replace(
      JSON.stringify(DECLARATIONS),
      JSON.stringify([...DECLARATIONS, logo]),
    );
    await writeFile(join(f.project.path, "index.html"), source);
    await mkdir(join(f.project.path, "assets"), { recursive: true });
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>';
    await writeFile(join(f.project.path, "assets/first.svg"), image);
    await writeFile(join(f.project.path, "assets/hold#2.svg"), image);
    expect(
      (await f.json(await f.preview({ logo: logo.default.url }))).preview,
    ).toEqual({});
    for (const url of [
      "https://example.invalid/logo.svg",
      "/assets/first.svg",
      "assets/hold#2.svg",
      "assets%2ffirst.svg",
      "assets/missing.svg",
      "../first.svg",
      "index.html",
    ]) {
      expect((await f.preview({ logo: url })).ok).toBe(false);
    }
    const url = "assets/hold%232.svg";
    expect((await f.json(await f.preview({ logo: url }))).preview).toEqual({
      logo: url,
    });
    expect(await f.source()).toBe(source);
    expect((await f.json(await f.setDefault("logo", url))).preview).toEqual({});
    expect(writtenDeclarations(await f.source())).toEqual([
      ...DECLARATIONS,
      { ...logo, default: { ...logo.default, url } },
    ]);
    const media = `/projects/${f.project.id}/media`;
    const path = "assets/hold#2.svg";
    expect((await f.request(`${media}/remove`, "POST", { path })).status).toBe(
      409,
    );
    const renamed = await f.request(`${media}/rename`, "POST", {
      path,
      name: "new#2.svg",
    });
    expect(renamed.status, await renamed.text()).toBe(200);
    expect(writtenDeclarations(await f.source())).toEqual([
      ...DECLARATIONS,
      { ...logo, default: { ...logo.default, url: "assets/new%232.svg" } },
    ]);
    expect((await f.undo()).ok).toBe(true);
    expect((await f.undo()).ok).toBe(true);
    expect(await f.source()).toBe(source);
  } finally {
    await f.close();
  }
});

test("previewed overrides are checked against each declaration and never touch the source", async () => {
  const f = await fixture();
  try {
    const heard: unknown[] = [];
    f.variables.subscribe(f.project.id, (change) => heard.push(change));
    const state = await f.json(
      await f.preview({ title: "Q4 report", accent: "#0066ff", size: 64 }),
    );
    // The size equals its default, so it is not an override.
    expect(state.preview).toEqual({ title: "Q4 report", accent: "#0066ff" });
    expect(heard).toEqual([
      {
        composition: "index.html",
        preview: { title: "Q4 report", accent: "#0066ff" },
      },
    ]);
    expect(await f.source()).toBe(SOURCE);
    for (const [values, problem] of [
      [{ accent: "red; background: url(//evil)" }, "hex"],
      [{ accent: "var(--x)" }, "hex"],
      [{ size: 500 }, "200"],
      [{ size: "64" }, "number"],
      [{ subtitle: "x" }, "no such variable"],
      [{ title: "x".repeat(2001) }, "2000"],
    ] as const) {
      const response = await f.preview(values);
      expect([400, 422]).toContain(response.status);
      expect(await response.text()).toContain(problem);
    }
    // A refused set leaves the last accepted one.
    expect((await f.read()).preview).toEqual({
      title: "Q4 report",
      accent: "#0066ff",
    });
    expect((await f.json(await f.preview({}))).preview).toEqual({});
  } finally {
    await f.close();
  }
});

test("Set default rewrites only the declaration, as one undo step, and keeps hostile text as data", async () => {
  const f = await fixture();
  try {
    await f.json(await f.preview({ title: "x", accent: "#0066ff" }));
    const hostile = `Q4 "report" </html><script>alert(1)</script> &amp; it's '<b>`;
    const state = await f.json(await f.setDefault("title", hostile));
    // The written default is the override, so only the other override is left.
    expect(state.preview).toEqual({ accent: "#0066ff" });
    expect(
      state.declarations.find((item) => item.id === "title")?.default,
    ).toBe(hostile);
    const written = await f.source();
    expect(writtenDeclarations(written)).toEqual(
      DECLARATIONS.map((item) =>
        item.id === "title" ? { ...item, default: hostile } : item,
      ),
    );
    // Every byte outside the attribute value is as written, and no script element appeared.
    const [before, after] = SOURCE.split(JSON.stringify(DECLARATIONS));
    expect(written.startsWith(before!)).toBe(true);
    expect(written.endsWith(after!)).toBe(true);
    expect(scripts(written)).toBe(0);
    expect((await f.undo()).ok).toBe(true);
    expect(await f.source()).toBe(SOURCE);
  } finally {
    await f.close();
  }
});

test("saving a variable default keeps a newer preview from another client", async () => {
  const editing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await fixture(() => {
    editing.resolve();
    return resume.promise;
  });
  try {
    await f.json(await f.preview({ title: "Draft", accent: "#0066ff" }));
    const heard: unknown[] = [];
    f.variables.subscribe(f.project.id, (change) => heard.push(change.preview));
    const saved = f.setDefault("title", "Draft");
    await editing.promise;
    try {
      const latest = { title: "Follow-up", accent: "#116622" };
      await f.json(await f.preview(latest));
      resume.resolve();
      const state = await f.json(await saved);
      expect(state.preview).toEqual(latest);
      expect((await f.read()).preview).toEqual(latest);
      expect(state.declarations[0]?.default).toBe("Draft");
      expect(heard).toEqual([latest]);
    } finally {
      resume.resolve();
      await saved;
    }
  } finally {
    await f.close();
  }
});

test("saving a variable default validates against source that changed while waiting", async () => {
  const editing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await fixture(() => {
    editing.resolve();
    return resume.promise;
  });
  try {
    const saved = f.setDefault("size", 120);
    await editing.promise;
    try {
      const newer = SOURCE.replace('"max":200', '"max":100');
      await writeFile(join(f.project.path, "index.html"), newer);
      resume.resolve();
      const response = await saved;
      expect(response.status).toBe(422);
      expect(await response.text()).toContain("100");
      expect(await f.source()).toBe(newer);
    } finally {
      resume.resolve();
      await saved;
    }
  } finally {
    await f.close();
  }
});

test("declaring a variable binds a text element's words or colour, one undo step each", async () => {
  const f = await fixture();
  try {
    const words = await f.json(
      await f.declare({
        variable: {
          id: "caption-text",
          type: "string",
          label: "Caption",
          default: "Plain words",
        },
        bind: { clipId: "caption", to: "text" },
      }),
    );
    expect(words.declarations.map((item) => item.id)).toEqual([
      "title",
      "accent",
      "size",
      "caption-text",
    ]);
    expect(await f.source()).toContain(
      `<p id="caption" class="clip" data-start="0" data-duration="2" data-track-index="1" style="color: #00ff00" data-var-text="caption-text">Plain words</p>`,
    );
    await f.json(
      await f.declare({
        variable: {
          id: "caption-color",
          type: "color",
          label: "Caption colour",
          default: "#00ff00",
        },
        bind: { clipId: "caption", to: "color" },
      }),
    );
    expect(await f.source()).toContain(
      `style="color: var(--caption-color)" data-var-text="caption-text"`,
    );
    for (const [body, status] of [
      // An id the composition already declares.
      [
        {
          variable: { id: "title", type: "string", label: "T", default: "" },
        },
        409,
      ],
      // Words take a string variable.
      [
        {
          variable: { id: "n", type: "number", label: "N", default: 1 },
          bind: { clipId: "caption", to: "text" },
        },
        422,
      ],
      [
        {
          variable: { id: "x", type: "string", label: "X", default: "" },
          bind: { clipId: "missing", to: "text" },
        },
        404,
      ],
      // Words that already take a variable.
      [
        {
          variable: { id: "again", type: "string", label: "A", default: "" },
          bind: { clipId: "caption", to: "text" },
        },
        409,
      ],
      // An id that would not be a plain CSS custom property.
      [
        {
          variable: { id: "a;b", type: "string", label: "X", default: "" },
        },
        400,
      ],
    ] as const) {
      const response = await f.declare(body);
      expect(response.status).toBe(status);
    }
    expect((await f.undo()).ok).toBe(true);
    expect((await f.undo()).ok).toBe(true);
    expect(await f.source()).toBe(SOURCE);
  } finally {
    await f.close();
  }
});

test("a font variable takes a project family, binds a clip's font and quotes a name CSS would misread", async () => {
  const f = await fixture();
  try {
    const added = await f.json(
      await f.declare({
        variable: { id: "face", type: "font", label: "Face", default: "Inter" },
        bind: { clipId: "caption", to: "font" },
      }),
    );
    expect(added.declarations.at(-1)).toMatchObject({ default: "Inter" });
    expect(await f.source()).toContain(
      'style="color: #00ff00; font-family: var(--face), sans-serif"',
    );
    const timeline = parseComposition(
      await f.source(),
      emptyTimelineSettings(),
    ).timeline;
    expect(
      timeline.clips.find(({ id }) => id === "caption")?.variableBindings,
    ).toEqual({ font: "face" });

    const shown = await f.json(await f.preview({ face: "Source Sans 3" }));
    expect(shown.preview).toEqual({ face: '"Source Sans 3"' });
    expect((await f.preview({ face: "Inter; color: red" })).status).toBe(422);
    await f.json(await f.setDefault("face", "Source Sans 3"));
    expect((await f.read()).declarations.at(-1)).toMatchObject({
      default: '"Source Sans 3"',
    });

    await f.request(`/projects/${f.project.id}/variables/remove`, "POST", {
      id: "face",
    });
    expect(
      parseComposition(
        await f.source(),
        emptyTimelineSettings(),
      ).timeline.clips.find(({ id }) => id === "caption")?.style.fontFamily,
    ).toBe("Source Sans 3");

    await writeFile(
      join(f.project.path, "index.html"),
      `<html data-composition-variables='[{"id":"face","type":"font","label":"Face","default":{"name":"Lora","source":"google"}}]'><body><main data-composition-id="main" data-duration="2"></main></body></html>`,
    );
    await f.json(await f.setDefault("face", "Inter"));
    expect((await f.read()).declarations.at(-1)).toMatchObject({
      default: { name: "Inter", source: "google" },
    });
  } finally {
    await f.close();
  }
});

test("removing a variable leaves its value where it was used, as one undo step", async () => {
  const f = await fixture();
  try {
    const remove = (id: string) =>
      f.request(`/projects/${f.project.id}/variables/remove`, "POST", { id });
    const used = SOURCE.replace(
      "color: #00ff00",
      "color: var(--accent, #000); width: calc(var(--size) * 1px)",
    ).replace(
      "</head>",
      "<style>h1 { border-color: var(--accent); outline: 1px solid var( --accent , rgb(0, 0, 0) ); color: var(--accent-2) }</style></head>",
    );
    await writeFile(join(f.project.path, "index.html"), used);
    const [title, accent] = (await f.read()).declarations;
    await f.json(await f.preview({ title: "Seen", accent: "#111111" }));

    const left = await f.json(await remove("accent"));
    expect(left.declarations.map(({ id }) => id)).toEqual(["title", "size"]);
    expect(left.preview).toEqual({ title: "Seen" });
    expect(await f.source()).toContain(
      `style="color: ${accent!.default}; width: calc(var(--size) * 1px)"`,
    );
    expect(await f.source()).toContain(
      `border-color: ${accent!.default}; outline: 1px solid ${accent!.default}; color: var(--accent-2)`,
    );
    await f.json(await remove("title"));
    expect(await f.source()).toContain(
      `data-track-index="0">${title!.default}</h1>`,
    );
    expect((await f.undo()).ok).toBe(true);
    expect((await f.undo()).ok).toBe(true);
    expect(await f.source()).toBe(used);

    // A value cannot close the rule it lands in, as when HyperFrames applies it.
    await writeFile(
      join(f.project.path, "index.html"),
      used.replace("var(--accent-2)", "var(--title)"),
    );
    await f.json(await f.setDefault("title", "red } </style><b>"));
    await f.json(await remove("title"));
    expect(await f.source()).toContain("color: red  /styleb }</style>");
    expect(await f.source()).toContain("red } &lt;/style&gt;&lt;b&gt;</h1>");

    // A script would lose the value, so it goes first.
    const read = used.replace(
      "</body>",
      "<script>const { size } = window.__hyperframes.getVariables();</script></body>",
    );
    await writeFile(join(f.project.path, "index.html"), read);
    const refused = await remove("size");
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("script here reads size");
    expect(await f.source()).toBe(read);
    expect((await remove("missing")).status).toBe(404);

    // A scene file can declare on its <html>, outside the template it renders.
    const composition = "scene.html";
    const scene = `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Kept"}]'><body><template><main data-composition-id="scene" data-duration="1"><p data-var-text="title">Old</p></main></template></body></html>`;
    await mkdir(join(f.project.path, "scenes"));
    await writeFile(join(f.project.path, "scenes", composition), scene);
    const response = await f.request(
      `/projects/${f.project.id}/variables/remove`,
      "POST",
      { composition: `scenes/${composition}`, id: "title" },
    );
    expect(response.status).toBe(200);
    expect(
      await readFile(join(f.project.path, "scenes", composition), "utf8"),
    ).toBe(
      `<html><body><template><main data-composition-id="scene" data-duration="1"><p>Kept</p></main></template></body></html>`,
    );
  } finally {
    await f.close();
  }
});

test("the render command carries the shown values and survives quotes in them", async () => {
  const command = renderCommand("/films/It's here", {
    composition: "scenes/card.html",
    declarations: [
      { id: "title", type: "string", label: "Title", default: "Q3" },
      { id: "size", type: "number", label: "Size", default: 40 },
    ],
    preview: { title: "Don't" },
  });
  const words = Bun.spawnSync([
    "sh",
    "-c",
    command.replace(/^npx/, "printf '%s\\n'"),
  ]).stdout.toString();
  expect(words.trimEnd().split("\n")).toEqual([
    "hyperframes",
    "render",
    "/films/It's here",
    "--composition",
    "scenes/card.html",
    "--variables",
    '{"title":"Don\'t","size":40}',
  ]);
});

test("agents list, preview, default and declare variables through typed tools, and export them", async () => {
  const f = await fixture();
  const server = createMcpServer({
    fetch: (url, init) => f.app.request(url, init),
  });
  const client = new Client({ name: "variables-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const call = async (name: string, args: Record<string, unknown>) =>
    z
      .object({
        isError: z.boolean().optional(),
        content: z.array(z.object({ text: z.string() })),
        structuredContent: z.object({ result: z.unknown() }).optional(),
      })
      .parse(
        await client.callTool({
          name,
          arguments: { projectId: f.project.id, ...args },
        }),
      );
  try {
    const listed = await call("variables_list", {});
    expect(
      VariablesStateSchema.parse(listed.structuredContent?.result).declarations,
    ).toHaveLength(3);
    const bound = await call("variables_bind", {
      id: "accent",
      bind: { clipId: "caption", to: "color" },
    });
    expect(bound.isError).not.toBe(true);
    expect(await f.source()).toContain("color: var(--accent)");
    await mkdir(join(f.project.path, "assets"), { recursive: true });
    await writeFile(
      join(f.project.path, "assets", "cover.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"/>',
    );
    const beforeImage = (await f.source()).replace(
      "</div>",
      '<img id="cover" class="clip" src="assets/cover.svg" data-start="0" data-duration="2" data-track-index="2"></div>',
    );
    await writeFile(join(f.project.path, "index.html"), beforeImage);
    const declaration = {
      id: "cover-image",
      type: "image" as const,
      label: "Cover image",
      default: "assets/cover.svg",
    };
    const target = { clipId: "cover", to: "image" };
    const declared = await call("variables_declare", {
      variable: declaration,
      bind: target,
    });
    expect(
      VariablesStateSchema.parse(declared.structuredContent?.result)
        .declarations,
    ).toContainEqual(declaration);
    expect(await f.source()).toContain('data-var-src="cover-image"');
    expect((await call("history_undo", {})).isError).not.toBe(true);
    expect(await f.source()).toBe(beforeImage);
    const invalid = await call("variables_declare", {
      variable: { ...declaration, default: "../cover.svg" },
      bind: target,
    });
    expect(invalid.isError).toBe(true);
    expect(await f.source()).toBe(beforeImage);
    const previewed = await call("variables_preview", {
      values: { title: "From an agent" },
    });
    expect(
      VariablesStateSchema.parse(previewed.structuredContent?.result).preview,
    ).toEqual({ title: "From an agent" });
    expect(
      (await call("variables_preview", { values: { accent: "blue" } })).isError,
    ).toBe(true);
    const removed = await call("variables_remove", { id: "title" });
    expect(
      VariablesStateSchema.parse(
        removed.structuredContent?.result,
      ).declarations.map(({ id }) => id),
    ).not.toContain("title");
    expect((await call("history_undo", {})).isError).not.toBe(true);
    await call("variables_set_default", { id: "size", value: 96 });
    expect(
      (writtenDeclarations(await f.source()) as { default: unknown }[])[2]
        ?.default,
    ).toBe(96);
    // Export refuses a value its declaration does not accept, before any job starts.
    const refused = await call("export_start", {
      variables: { size: 999 },
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("200");
    const undeclared = await call("export_start", {
      variables: { nope: "x" },
    });
    expect(undeclared.isError).toBe(true);

    const composition = "scene.html";
    const scene = join(f.project.path, composition);
    const wrapper = `<html data-composition-variables='[{"id":"edition","type":"string","label":"Edition","default":"Wrapper default"},{"id":"title","type":"string","label":"Title","default":"Wrapper title"}]'>`;
    const source = `<!doctype html>${wrapper}<body><template><main data-composition-id="scene" data-duration="1" data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Scene default"}]'></main></template></body></html>`;
    await writeFile(scene, source);
    const sceneVariables = await call("variables_list", { composition });
    expect(
      VariablesStateSchema.parse(
        sceneVariables.structuredContent?.result,
      ).declarations.map(({ id, default: value }) => [id, value]),
    ).toEqual([
      ["edition", "Wrapper default"],
      ["title", "Scene default"],
    ]);
    const saved = await call("variables_set_default", {
      composition,
      id: "title",
      value: "Scene changed",
    });
    expect(saved.isError).not.toBe(true);
    const changed = await readFile(scene, "utf8");
    expect(changed).toContain(wrapper);
    expect(changed).toContain("Scene changed");
    expect(changed).not.toContain("Scene default");
    expect((await call("history_undo", {})).isError).not.toBe(true);
    expect(await readFile(scene, "utf8")).toBe(source);
  } finally {
    await client.close();
    await server.close();
    await f.close();
  }
});

test("existing variables bind without new declarations and undo restores the exact source", async () => {
  const f = await fixture();
  try {
    const response = await f.request(
      `/projects/${f.project.id}/variables/bind`,
      "POST",
      {
        id: "title",
        bind: { clipId: "caption", to: "text" },
      },
    );
    expect(response.ok).toBe(true);
    expect(
      (await f.json(response)).declarations.map((variable) => variable.id),
    ).toEqual(DECLARATIONS.map((variable) => variable.id));
    expect(await f.source()).toContain('data-var-text="title">Plain words');
    await f.undo();
    expect(await f.source()).toBe(SOURCE);
    expect(
      (
        await f.request(`/projects/${f.project.id}/variables/bind`, "POST", {
          id: "accent",
          bind: { clipId: "caption", to: "color" },
        })
      ).ok,
    ).toBe(true);
    expect(await f.source()).toContain("color: var(--accent)");
    await f.undo();
    expect(await f.source()).toBe(SOURCE);
  } finally {
    await f.close();
  }
});

test("binding rejects incompatible, duplicate-id, multiline and nontext targets without editing", async () => {
  const f = await fixture();
  try {
    for (const [source, id, to] of [
      [SOURCE, "size", "text"],
      [SOURCE, "missing", "text"],
      [
        SOURCE.replace("</body>", '<p id="caption">Duplicate</p></body>'),
        "title",
        "text",
      ],
      [SOURCE.replace("Plain words", "Plain<br>words"), "title", "text"],
      [SOURCE.replace("Plain words", ""), "accent", "color"],
      [SOURCE.replace('style="color: #00ff00"', ""), "accent", "color"],
    ] as const) {
      await writeFile(join(f.project.path, "index.html"), source);
      expect(
        (
          await f.request(`/projects/${f.project.id}/variables/bind`, "POST", {
            id,
            bind: { clipId: "caption", to },
          })
        ).status,
      ).toBeGreaterThanOrEqual(400);
      expect(await f.source()).toBe(source);
    }
  } finally {
    await f.close();
  }
});

test("image variables leave responsive and paired still sources under source control", async () => {
  const f = await fixture();
  try {
    const declaration = {
      id: "art",
      type: "image",
      label: "Artwork",
      default: "assets/art.svg",
    };
    const authored = SOURCE.replace(
      JSON.stringify(DECLARATIONS),
      JSON.stringify([...DECLARATIONS, declaration]),
    );
    const image =
      '<img id="artwork" class="clip" src="assets/art.svg" data-start="0" data-duration="2" data-track-index="2">';
    for (const markup of [
      image.replace("<img", '<img srcset="assets/art-2x.svg 2x"'),
      `<picture><source srcset="assets/web.webp">${image}</picture>`,
      image.replace(
        "<img",
        '<img data-cutroom-freeze-export="assets/hold.png"',
      ),
    ]) {
      const source = authored.replace("</div>", markup + "</div>");
      await writeFile(join(f.project.path, "index.html"), source);
      const response = await f.request(
        `/projects/${f.project.id}/variables/bind`,
        "POST",
        { id: declaration.id, bind: { clipId: "artwork", to: "image" } },
      );
      expect(response.status).toBe(422);
      expect(await f.source()).toBe(source);
    }
  } finally {
    await f.close();
  }
});

test("one scene instance owns its overrides, including guarded MCP saves", async () => {
  const f = await fixture();
  const server = createMcpServer({
    fetch: (url, init) => f.app.request(url, init),
  });
  const client = new Client({ name: "instance-variables", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const child = join(f.project.path, "scenes", "title.html");
    await mkdir(join(f.project.path, "scenes"));
    await mkdir(join(f.project.path, "art"));
    await writeFile(join(f.project.path, "art", "first.svg"), "<svg/>");
    await writeFile(join(f.project.path, "art", "next#2.svg"), "<svg/>");
    const scene = `<template><main data-composition-id="title-scene" data-width="160" data-height="120" data-duration="2" data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Common"},{"id":"art","type":"image","label":"Art","default":{"url":"../art/first.svg","alt":"Front cover"}}]'></main></template>`;
    const hosts = `<div id="left" class="clip" data-composition-id="title-scene" data-composition-src="scenes/title.html" data-start="0" data-duration="2" data-track-index="0" data-variable-values='{"scriptOption":{"speed":2},"scriptText":"art/next%232.svg"}'></div><div id="right" class="clip" data-composition-id="title-scene" data-composition-src="scenes/title.html" data-start="0" data-duration="2" data-track-index="1" data-variable-values='{"title":"Second"}'></div>`;
    const parent = `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="120" data-duration="2">${hosts}</main></body></html>`;
    await writeFile(child, scene);
    await writeFile(join(f.project.path, "index.html"), parent);
    const route = `/projects/${f.project.id}/variables/instance`;
    const read = async (clipId: string) =>
      SceneVariablesSchema.parse(
        await (await f.request(`${route}?clipId=${clipId}`)).json(),
      );
    const call = async (name: string, args: Record<string, unknown>) =>
      z
        .object({
          isError: z.boolean().optional(),
          structuredContent: z.object({ result: z.unknown() }).optional(),
        })
        .parse(
          await client.callTool({
            name,
            arguments: { projectId: f.project.id, ...args },
          }),
        );
    const initial = SceneVariablesSchema.parse(
      (await call("variables_instance_read", { clipId: "left" }))
        .structuredContent?.result,
    );
    expect(initial.scene).toBe("scenes/title.html");
    expect(initial.values).toEqual({});
    expect(initial.declarations[1]?.default).toEqual({
      url: "art/first.svg",
      alt: "Front cover",
    });
    const replies = await Promise.all(
      ["First edit", "Second edit"].map((value) =>
        f.request(route, "PUT", {
          clipId: "left",
          id: "title",
          value,
          expectedVersion: initial.version,
        }),
      ),
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const committed = SceneVariablesSchema.parse(
      await replies.find(({ status }) => status === 200)!.json(),
    );
    expect((await read("left")).values).toEqual(committed.values);
    expect((await read("right")).values).toEqual({ title: "Second" });

    const saved = SceneVariablesSchema.parse(
      (
        await call("variables_instance_set", {
          clipId: "left",
          id: "art",
          value: "art/next%232.svg",
          expectedVersion: committed.version,
        })
      ).structuredContent?.result,
    );
    expect(saved.values).toEqual({
      ...committed.values,
      art: "art/next%232.svg",
    });
    const authored = await f.source();
    expect(
      JSON.parse(elementAttributes(authored, "left")!["data-variable-values"]!),
    ).toEqual({
      ...committed.values,
      scriptOption: { speed: 2 },
      scriptText: "art/next%232.svg",
      art: { url: "art/next%232.svg", alt: "Front cover" },
    });
    expect(elementAttributes(authored, "right")).toEqual(
      elementAttributes(parent, "right"),
    );
    expect(await readFile(child, "utf8")).toBe(scene);
    const mediaRoute = `/projects/${f.project.id}/media`;
    const remove = await f.request(`${mediaRoute}/remove`, "POST", {
      path: "art/next#2.svg",
    });
    expect(remove.status).toBe(409);
    const rename = await f.request(`${mediaRoute}/rename`, "POST", {
      path: "art/next#2.svg",
      name: "new #3.svg",
    });
    expect(rename.status).toBe(200);
    expect((await read("left")).values.art).toBe("art/new%20%233.svg");
    expect(
      JSON.parse(
        elementAttributes(await f.source(), "left")!["data-variable-values"]!,
      ),
    ).toMatchObject({
      art: { url: "art/new%20%233.svg", alt: "Front cover" },
      scriptText: "art/next%232.svg",
    });
    await f.undo();
    expect(await f.source()).toBe(authored);
    const reset = SceneVariablesSchema.parse(
      (
        await call("variables_instance_set", {
          clipId: "left",
          id: "art",
          value: null,
          expectedVersion: saved.version,
        })
      ).structuredContent?.result,
    );
    expect(reset.values).toEqual(committed.values);
    expect((await call("history_undo", {})).isError).not.toBe(true);
    expect(await f.source()).toBe(authored);
    expect((await call("history_undo", {})).isError).not.toBe(true);
    await f.undo();
    expect(await f.source()).toBe(parent);

    await writeFile(child, scene.replace('"Common"', '"Latest"'));
    const stale = await f.request(route, "PUT", {
      clipId: "left",
      id: "title",
      value: "Stale edit",
      expectedVersion: initial.version,
    });
    expect(stale.status).toBe(409);
    expect(await f.source()).toBe(parent);
    const document = await f.store.document(f.project);
    document.timelines["index.html"] = {
      tracks: [
        {
          index: 0,
          kind: "video",
          name: null,
          locked: true,
          autoSelect: true,
          syncLock: true,
          enabled: true,
          muted: false,
          solo: false,
          volume: 1,
          fx: [],
        },
      ],
      markers: [],
      range: { in: null, out: null },
      soloAudioGroups: [],
    };
    await f.store.writeDocument(f.project, document);
    expect((await read("left")).locked).toBe(true);
    expect(
      (
        await f.request(route, "PUT", {
          clipId: "left",
          id: "title",
          value: "Not saved",
        })
      ).status,
    ).toBe(422);
    expect(await f.source()).toBe(parent);
  } finally {
    await client.close();
    await server.close();
    await f.close();
  }
});

test("queued declarations cannot race to duplicate a variable", async () => {
  const f = await fixture();
  try {
    const body = {
      variable: { id: "new", type: "string", label: "New", default: "Hello" },
    };
    const responses = await Promise.all([f.declare(body), f.declare(body)]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      (await f.read()).declarations.filter((variable) => variable.id === "new"),
    ).toHaveLength(1);
    await f.undo();
    expect(await f.source()).toBe(SOURCE);
  } finally {
    await f.close();
  }
});

test("binding uses the external template scope and refuses locked tracks", async () => {
  const f = await fixture();
  try {
    const file = join(f.project.path, "scene.html");
    const source = `<template><div data-composition-id="scene" data-width="320" data-height="240" data-duration="2" data-composition-variables='${JSON.stringify(DECLARATIONS)}'><p id="caption" class="clip" data-start="0" data-duration="2" data-track-index="1" style="color:#00ff00">Scene words</p></div></template>`;
    await writeFile(file, source);
    expect(
      (
        await f.request(`/projects/${f.project.id}/variables/bind`, "POST", {
          composition: "scene.html",
          id: "title",
          bind: { clipId: "caption", to: "text" },
        })
      ).ok,
    ).toBe(true);
    expect(await readFile(file, "utf8")).toContain(
      'data-var-text="title">Scene words',
    );
    expect(await f.source()).toBe(SOURCE);
    await f.undo();
    expect(await readFile(file, "utf8")).toBe(source);
    const document = await f.store.document(f.project);
    document.timelines = {
      ...document.timelines,
      "index.html": {
        tracks: [
          {
            index: 1,
            kind: "video",
            name: null,
            locked: true,
            autoSelect: true,
            syncLock: true,
            enabled: true,
            muted: false,
            solo: false,
            volume: 1,
            fx: [],
          },
        ],
        markers: [],
        range: { in: null, out: null },
        soloAudioGroups: [],
      },
    };
    await f.store.writeDocument(f.project, document);
    const response = await f.request(
      `/projects/${f.project.id}/variables/bind`,
      "POST",
      {
        id: "title",
        bind: { clipId: "caption", to: "text" },
      },
    );
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("locked");
    expect(await f.source()).toBe(SOURCE);
  } finally {
    await f.close();
  }
});

test("current colour binding follows real declarations and important precedence", () => {
  expect(
    readColourVariable(
      'font-family: "x; color: var(--fake)"; color: var(--real)',
    ),
  ).toBe("real");
  expect(
    readColourVariable("color:var(--first);color:#00ff00"),
  ).toBeUndefined();
  expect(
    readColourVariable("color:var(--first)!important;color:var(--last)"),
  ).toBe("first");
  expect(
    readColourVariable(
      "color:var(--first)!important;color:var(--last)!important",
    ),
  ).toBe("last");
});

test("declare keeps colour binding available on ordinary shapes without inline colour", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.project.path, "index.html"),
      SOURCE.replace('style="color: #00ff00"', "").replace("Plain words", ""),
    );
    expect(
      (
        await f.declare({
          variable: {
            id: "shape-color",
            type: "color",
            label: "Shape colour",
            default: "#ffffff",
          },
          bind: { clipId: "caption", to: "color" },
        })
      ).status,
    ).toBe(201);
    expect(await f.source()).toContain("color: var(--shape-color)");
  } finally {
    await f.close();
  }
});
