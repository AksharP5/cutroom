import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMcpServer } from "../src/server/mcp/server";
import { LintReportSchema } from "../src/shared/lint";
import { projectFixture } from "./project-fixture";

test("MCP and editor lint include root timeline notes alongside HyperFrames findings", async () => {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  const server = createMcpServer({
    fetch: (url, init) => project.app.request(url, init),
  });
  const client = new Client({ name: "lint-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const created = await project.store.create({ name: "Lint" });
    await writeFile(
      join(created.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8" data-no-timeline>
<video id="broll" class="clip" data-start="0" data-duration="3" data-track-index="0" src="assets/broll.mp4"></video>
</main></body></html>`,
    );
    const answer = await client.callTool({
      name: "project_lint",
      arguments: { projectId: created.id },
    });
    expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
    const lint = z
      .object({
        structuredContent: z.object({
          result: z.object({
            errors: z.number(),
            warnings: z.number(),
            findings: z.array(z.record(z.string(), z.unknown())),
          }),
        }),
      })
      .parse(answer).structuredContent.result;
    expect(lint.errors).toBeGreaterThan(0);
    expect(lint.findings[0]?.severity).toBe("error");
    expect(lint.findings).toContainEqual(
      expect.objectContaining({
        code: "video_missing_muted",
        severity: "error",
        elementId: "broll",
        file: "index.html",
        line: 2,
      }),
    );
    expect(JSON.stringify(lint)).not.toContain("snippet");

    const alternate = "Alternate.HTM";
    const authored = [
      "<!doctype html><html><head>",
      '<script src="assets/vendor/gsap.min.js"></script>',
      "<script>window.custom = true;</script>",
      "<style>.scenic { color: red; }</style>",
      '<link rel="stylesheet" href="scene.css">',
      '</head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="8" data-no-timeline>',
      '<div id="clip" data-start="0" data-duration="4" data-track-index="0"',
      ' onclick="window.custom = false;"',
      ' style="animation: fade-in 1s">Test</div>',
      "</main></body></html>",
    ].join("\n");
    const nested = "compositions/detail.html";
    await mkdir(join(created.path, "compositions"), { recursive: true });
    await Promise.all([
      writeFile(join(created.path, alternate), authored),
      writeFile(join(created.path, nested), authored),
    ]);

    const rootWarnings = (report: unknown) =>
      LintReportSchema.parse(report).findings.filter(({ code }) =>
        code.startsWith("cutroom_root_timeline_"),
      );
    const full = await client.callTool({
      name: "project_lint",
      arguments: { projectId: created.id },
    });
    expect(full.isError, JSON.stringify(full)).not.toBe(true);
    const fullReport = z
      .object({
        result: z.object({ warnings: z.number(), ...LintReportSchema.shape }),
      })
      .parse(full.structuredContent).result;
    const warnings = rootWarnings(fullReport);
    expect(fullReport.warnings).toBe(
      fullReport.findings.filter(({ severity }) => severity === "warning")
        .length,
    );
    expect(
      warnings.map(({ code, file, line, fixHint, severity }) => ({
        code,
        file,
        line,
        actionable: !!fixHint,
        severity,
      })),
    ).toEqual(
      (
        [
          ["script", 3],
          ["stylesheet", 4],
          ["stylesheet", 5],
          ["handler", 8],
          ["inline_style", 9],
        ] as const
      ).map(([kind, line]) => ({
        code: `cutroom_root_timeline_${kind}`,
        file: alternate,
        line,
        actionable: true,
        severity: "info",
      })),
    );

    const lintFromEditor = async (open: string) => {
      const response = await project.app.request(
        `/api/projects/${created.id}/lint?${new URLSearchParams({ composition: open })}`,
      );
      expect(response.ok).toBe(true);
      return rootWarnings(await response.json());
    };
    expect(await lintFromEditor(alternate)).toEqual(warnings);
    expect(await lintFromEditor("index.html")).toEqual(warnings);
    expect(await lintFromEditor("index.html")).toEqual(warnings);
    expect(await readFile(join(created.path, alternate), "utf8")).toBe(
      authored,
    );
    expect(await readFile(join(created.path, nested), "utf8")).toBe(authored);

    await writeFile(
      join(created.path, alternate),
      authored.replace("<script>window.custom = true;</script>", ""),
    );
    expect(await lintFromEditor("index.html")).toEqual(warnings.slice(1));
  } finally {
    await client.close();
    await server.close();
    await editor.dispose();
    await project.close();
  }
});

test("editor lint caches unchanged revisions and invalidates when the composition changes", async () => {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  try {
    const created = await project.store.create({ name: "Lint cache" });
    const index = join(created.path, "index.html");
    const broken = `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8" data-no-timeline>
<video id="broll" class="clip" data-start="0" data-duration="3" data-track-index="0" src="assets/broll.mp4"></video>
</main></body></html>`;
    const fixed = broken.replace(
      'src="assets/broll.mp4">',
      'src="assets/broll.mp4" muted>',
    );
    const codes = async () => {
      const response = await project.app.request(
        `/api/projects/${created.id}/lint?composition=index.html`,
      );
      expect(response.ok).toBe(true);
      return LintReportSchema.parse(await response.json()).findings.map(
        ({ code }) => code,
      );
    };

    await writeFile(index, broken);
    const first = await codes();
    expect(first).toContain("video_missing_muted");
    expect(await codes()).toEqual(first);

    await writeFile(index, fixed);
    const afterFix = await codes();
    expect(afterFix).not.toContain("video_missing_muted");
    expect(await codes()).toEqual(afterFix);

    await writeFile(index, broken);
    expect(await codes()).toEqual(first);
  } finally {
    await editor.dispose();
    await project.close();
  }
});

test("an agent edit followed immediately by project_lint returns fresh results even while watched", async () => {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  const server = createMcpServer({
    fetch: (url, init) => project.app.request(url, init),
  });
  const client = new Client({ name: "lint-fresh-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  let unsubscribe: (() => void) | undefined;
  try {
    await server.connect(remote);
    await client.connect(local);
    const created = await project.store.create({ name: "Watched agent lint" });
    await writeFile(
      join(created.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="8" data-no-timeline>
<video id="broll" class="clip" data-start="0" data-duration="3" data-track-index="0" src="assets/broll.mp4"></video>
</main></body></html>`,
    );
    // Keep a watcher active so adapter.getProjectSignature would cache a stale signature.
    unsubscribe = await editor.subscribe(created.id, () => {});

    const readLintCodes = async () => {
      const answer = await client.callTool({
        name: "project_lint",
        arguments: { projectId: created.id },
      });
      expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      return z
        .object({
          structuredContent: z.object({
            result: LintReportSchema,
          }),
        })
        .parse(answer)
        .structuredContent.result.findings.map(({ code }) => code);
    };

    expect(await readLintCodes()).toContain("video_missing_muted");

    const source = await (
      await project.app.request(`/api/cutroom/projects/${created.id}/source`)
    ).json();
    const edit = await project.app.request(
      `/api/cutroom/projects/${created.id}/source`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-cutroom-agent": "external",
        },
        body: JSON.stringify({
          path: "index.html",
          expectedVersion: source.version,
          content: (source.content as string).replace(
            'src="assets/broll.mp4">',
            'src="assets/broll.mp4" muted>',
          ),
        }),
      },
    );
    expect(edit.ok, await edit.clone().text()).toBe(true);

    // Immediately lint without waiting for the filesystem watcher.
    expect(await readLintCodes()).not.toContain("video_missing_muted");
  } finally {
    unsubscribe?.();
    await client.close();
    await server.close();
    await editor.dispose();
    await project.close();
  }
});

test("lint worker and MCP project_lint downgrade code-authoring lints on managed root timelines to info", async () => {
  const project = await projectFixture();
  const editor = createHyperframesApi(project.store, project.review);
  project.app.route("/api", editor);
  const server = createMcpServer({
    fetch: (url, init) => project.app.request(url, init),
  });
  const client = new Client({ name: "lint-managed-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const created = await project.store.create({ name: "Large managed root" });
    const clips = Array.from(
      { length: 420 },
      (_, index) =>
        `<div id="clip-${index}" class="clip" data-start="${index}" data-duration="1" data-track-index="0">Clip ${index}</div>`,
    ).join("\n");
    await writeFile(
      join(created.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-fps="30" data-width="1920" data-height="1080" data-duration="420" data-no-timeline>\n${clips}\n<section id="intro" class="clip" data-start="0" data-duration="3" data-track-index="1"><h1>Ship it on Friday</h1></section>\n</main></body></html>`,
    );

    const editorResponse = await project.app.request(
      `/api/projects/${created.id}/lint?composition=index.html`,
    );
    expect(editorResponse.ok).toBe(true);
    const editorReport = LintReportSchema.parse(await editorResponse.json());
    const downgraded = editorReport.findings.filter((f) =>
      [
        "composition_file_too_large",
        "timeline_track_too_dense",
        "missing_timeline_registry",
        "nested_structure_needs_subcomposition",
      ].includes(f.code),
    );
    expect(downgraded.map(({ code }) => code)).toContain(
      "nested_structure_needs_subcomposition",
    );
    expect(downgraded.every((f) => f.severity === "info")).toBe(true);

    const mcpAnswer = await client.callTool({
      name: "project_lint",
      arguments: { projectId: created.id },
    });
    expect(mcpAnswer.isError, JSON.stringify(mcpAnswer)).not.toBe(true);
    const mcpLint = z
      .object({
        structuredContent: z.object({
          result: z.object({
            errors: z.number(),
            warnings: z.number(),
            ...LintReportSchema.shape,
          }),
        }),
      })
      .parse(mcpAnswer).structuredContent.result;
    expect(mcpLint.errors).toBe(0);
    expect(mcpLint.warnings).toBe(0);
    expect(
      mcpLint.findings
        .filter((f) =>
          [
            "composition_file_too_large",
            "timeline_track_too_dense",
            "missing_timeline_registry",
          ].includes(f.code),
        )
        .every((f) => f.severity === "info"),
    ).toBe(true);
  } finally {
    await client.close();
    await server.close();
    await editor.dispose();
    await project.close();
  }
});
