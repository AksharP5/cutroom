import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toolApproval } from "../src/server/agents/tool-approval";
import { cutroomToolRegistry } from "../src/server/agents/tool-permissions";
import { toolCalls } from "../src/server/agents/runtime";
import {
  projectNames,
  quoteNote,
  toolSubject,
} from "../src/server/agents/tool-subject";
import type { ToolNames } from "../src/server/agents/tool-subject";
import { addAnnotation } from "../src/server/projects/review";
import type { Project } from "../src/shared/project";
import { agentMessageSchema } from "../src/shared/agent";
import {
  describedCutroomTools,
  describeTool,
  summarizeSteps,
} from "../src/shared/toolRow";
import { projectFixture } from "./project-fixture";

const tool = (name: string) => `mcp__cutroom_studio__${name}`;
let fixture: Awaited<ReturnType<typeof projectFixture>>;
let project: Project;
let names: ToolNames;
let noteId: string;

beforeAll(async () => {
  fixture = await projectFixture();
  project = await fixture.store.create({ name: "Launch cut" });
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="12">
<div id="lt-7f3a" class="clip" data-start="0" data-duration="5" data-track-index="1" data-label="Lower third"></div>
<div id="kicker-9c1e" class="clip" data-start="5" data-duration="3" data-track-index="2" data-label="Kicker"></div>
<video id="take-5e1f" class="clip" src="assets/My%20take.mp4" data-start="8" data-duration="4" data-track-index="0" muted></video>
<video id="broll-2b8d" class="clip" src="assets/broll.mp4" data-start="0" data-duration="8" data-track-index="0" muted></video>
<div id="9833c4fb-2f39-49af-bab0-30d39bfda8ed" class="clip" data-start="0" data-duration="5" data-track-index="3">Hello</div>
<div id="text-2" class="clip" data-start="5" data-duration="3" data-track-index="3">World</div>
<div id="text-3" class="clip" data-start="8" data-duration="3" data-track-index="3">Again</div>
</main></body></html>`,
  );
  noteId = (
    await addAnnotation(fixture.store, project, {
      kind: "comment",
      compositionPath: "index.html",
      body: "Speed up the lower third's slide-in and hold it for a second longer, please.",
      time: 2,
      strokes: [],
    })
  ).value.id;
  names = projectNames(fixture.store, fixture.review, project);
});
afterAll(() => fixture.close());

test("an approval names the note, clips, or file, and never an id or tool identifier", async () => {
  const claim = await toolApproval(
    tool("review_claim"),
    { projectId: project.id, noteId },
    project.path,
    names,
  );
  expect(claim.title).toBe(
    "Start “Speed up the lower third's slide-in and hold it…”?",
  );
  const withdraw = await toolApproval(
    tool("review_withdraw"),
    { projectId: project.id, noteId, reason: "The owner dropped this." },
    project.path,
    names,
  );
  expect(withdraw).toMatchObject({
    title: "Withdraw “Speed up the lower third's slide-in and hold it…”?",
    detail: "The owner dropped this.",
  });
  const edit = await toolApproval(
    tool("timeline_edit"),
    {
      projectId: project.id,
      expectedRevision: "revision",
      noteId,
      commands: [
        { type: "trim", clipId: "lt-7f3a", edge: "end", to: 180 },
        { type: "setClip", clipId: "lt-7f3a", fadeIn: 9 },
        { type: "move", clipIds: ["kicker-9c1e"], by: 30 },
      ],
    },
    project.path,
    names,
  );
  expect(edit).toMatchObject({
    title: "Edit Lower third and Kicker?",
    detail: "3 changes",
  });
  // Media is named by its file, and a clip the timeline cannot name is only counted.
  expect(
    (
      await toolApproval(
        tool("timeline_edit"),
        {
          projectId: project.id,
          expectedRevision: "revision",
          commands: [
            {
              type: "remove",
              clipIds: ["broll-2b8d", "lt-7f3a", "kicker-9c1e", "gone-1"],
            },
          ],
        },
        project.path,
        names,
      )
    ).title,
  ).toBe("Edit broll.mp4 and 3 more clips?");
  const whole = await toolApproval(
    tool("timeline_edit"),
    {
      projectId: project.id,
      expectedRevision: "revision",
      commands: [{ type: "split", at: 90 }],
    },
    project.path,
    names,
  );
  expect(whole.title).toBe("Edit the timeline?");
  expect(whole.detail).toBeUndefined();
  const exported = await toolApproval(
    tool("export_start"),
    {
      projectId: project.id,
      filename: "Final.mp4",
      directory: "/home/me/Videos",
    },
    project.path,
    names,
  );
  expect(exported).toMatchObject({
    title: "Start an export?",
    detail: "Final.mp4 in /home/me/Videos",
  });
  for (const approval of [claim, withdraw, edit, whole, exported]) {
    const shown = `${approval.title} ${approval.detail ?? ""}`;
    expect(shown).not.toContain(noteId);
    expect(shown).not.toContain(project.id);
    expect(shown).not.toMatch(/mcp__|cutroom_studio|lt-7f3a|kicker-9c1e/);
  }
});

test("approvals name every clip an edit changes, by its name on the timeline", async () => {
  const cut = { from: "lt-7f3a", to: "kicker-9c1e" };
  const edits: [string, Record<string, unknown>, string][] = [
    ...[
      { type: "setSpeed", clipId: "lt-7f3a", speed: 2 },
      {
        type: "removeKeyframe",
        clipId: "lt-7f3a",
        property: "scale",
        frame: 0,
      },
      { type: "pasteGrade", clipIds: ["lt-7f3a"], grade: null },
    ].map((command): [string, Record<string, unknown>, string] => [
      "timeline_edit",
      { expectedRevision: "r", commands: [command] },
      "Edit Lower third?",
    ]),
    [
      "timeline_edit",
      {
        expectedRevision: "r",
        commands: [
          {
            type: "setTransitions",
            cuts: [
              {
                ...cut,
                transition: {
                  kind: "dissolve",
                  duration: 6,
                  alignment: "center",
                },
              },
            ],
          },
        ],
      },
      "Edit Lower third and Kicker?",
    ],
    [
      "timeline_edit",
      {
        expectedRevision: "r",
        commands: [{ type: "remove", clipIds: ["take-5e1f"] }],
      },
      "Edit My take.mp4?",
    ],
    [
      "motion_add_fade",
      {
        composition: "index.html",
        clipId: "lt-7f3a",
        expectedVersion: "v",
        frame: 0,
      },
      "Add a fade in for Lower third?",
    ],
    [
      "motion_update",
      {
        composition: "index.html",
        clipId: "lt-7f3a",
        expectedVersion: "v",
        animationId: "a",
        change: { kind: "duration", value: 1 },
      },
      "Edit the motion of Lower third?",
    ],
    [
      "layer_text_update",
      {
        clipId: "lt-7f3a",
        layerId: "layer-91c2",
        expectedVersion: "v",
        text: "Ada",
      },
      "Edit a part of Lower third?",
    ],
  ];
  for (const [name, input, title] of edits)
    expect(
      (
        await toolApproval(
          tool(name),
          { projectId: project.id, ...input },
          project.path,
          names,
        )
      ).title,
    ).toBe(title);
});

test("loudness checks read as measurements and only gain changes stay visible as edits", async () => {
  const calls = toolCalls(project.path);
  const rows = [];
  for (const [args, question, done] of [
    [{}, "Measure mix loudness?", "Measured mix loudness"],
    [
      { jobId: "recent" },
      "Measure export loudness?",
      "Measured export loudness",
    ],
    [
      { path: "/renders/Review.wav" },
      "Measure export loudness?",
      "Measured export loudness",
    ],
    [
      { clipIds: ["voice"] },
      "Normalize clip loudness?",
      "Normalized clip loudness",
    ],
    [
      { clipIds: ["voice"], mode: "even" },
      "Even out clip levels?",
      "Evened out clip levels",
    ],
  ] as const) {
    const input = { projectId: project.id, ...args };
    const approval = await toolApproval(
      tool("audio_loudness"),
      input,
      project.path,
    );
    expect(approval.title).toBe(question);
    const started = calls.start("a", "cutroom_studio: audio_loudness", input);
    const row = agentMessageSchema.parse(calls.finish(started.id, "{}", false));
    const { verb, object } = describeTool(row);
    expect(`${verb} ${object}`).toBe(done);
    rows.push(row);
  }
  expect(summarizeSteps(rows).shown).toEqual(rows.slice(3));
});

test("tightening pauses never reads as cutting words", async () => {
  const detail = async (wordIds?: string[]) =>
    (
      await toolApproval(
        tool("transcript_edit"),
        {
          projectId: project.id,
          transcriptId: "t",
          action: "tighten",
          leave: 0.25,
          ...(wordIds && { wordIds }),
        },
        project.path,
        names,
      )
    ).detail;
  expect(await detail(["w1", "w2"])).toBe(
    "Shorten pauses to 0.25 s across 2 words",
  );
  expect(await detail()).toBe("Shorten pauses to 0.25 s");
});

test("native and outside tools ask in plain words", async () => {
  expect(
    await toolApproval(
      "Bash",
      { command: `ls ${project.path}/assets && rm -rf /tmp/scratch` },
      project.path,
    ),
  ).toMatchObject({
    title: "Run this command?",
    target: `ls ${project.path}/assets && rm -rf /tmp/scratch`,
  });
  expect(
    (
      await toolApproval(
        "Edit",
        { file_path: `${project.path}/compositions/intro.html` },
        project.path,
      )
    ).title,
  ).toBe("Edit compositions/intro.html?");
  // A file outside the project keeps its whole path, so nothing is misattributed.
  expect(
    (await toolApproval("Write", { file_path: "/etc/hosts" }, project.path))
      .title,
  ).toBe("Write /etc/hosts?");
  // Another server's tool is named with its server and never reads as Cutroom's own.
  expect(
    (await toolApproval("mcp__other__timeline_edit", {}, project.path)).title,
  ).toBe("Edit timeline from other?");
  expect(
    (await toolApproval("mcp__github__create_issue", {}, project.path)).title,
  ).toBe("Use create issue from github?");
});

test("a transcript row and its approval name the same thing, from the project as it is", async () => {
  const input = {
    projectId: project.id,
    expectedRevision: "revision",
    composition: "index.html",
    // A stray path-like key must never become the name of a Cutroom call.
    file_path: "/etc/passwd",
    commands: [{ type: "setClip", clipId: "lt-7f3a", fadeIn: 9 }],
  };
  const subject = await toolSubject(
    "cutroom_studio: timeline_edit",
    input,
    names,
  );
  expect(subject).toBe("Lower third");
  const calls = toolCalls(project.path);
  expect(calls.start("a", tool("timeline_edit"), input, subject).target).toBe(
    "Lower third",
  );
  expect(calls.finish("a", "{}", false).target).toBe("Lower third");
  expect(calls.start("b", tool("timeline_edit"), input).target).toBeUndefined();
  // Without a project to read, the call still describes itself without ids.
  expect(await toolSubject(tool("timeline_edit"), input)).toBe("a clip");
  expect(
    await toolSubject(tool("review_claim"), { noteId: "missing" }, names),
  ).toBeUndefined();
  expect(
    await toolSubject("mcp__other__review_claim", { noteId }, names),
  ).toBeUndefined();
  expect(quoteNote("  Fix   the\ncolor ")).toBe("“Fix the color”");
  expect(quoteNote("")).toBeUndefined();
});

test("unnamed text clips use their kind or count, keeping raw ids inside Details", async () => {
  const id = "9833c4fb-2f39-49af-bab0-30d39bfda8ed";
  for (const [ids, target] of [
    [[id], "a text clip"],
    [[id, "text-2", "text-3"], "3 clips"],
    [[id, "lt-7f3a"], "Lower third and 1 more clip"],
  ] as const) {
    const input = {
      projectId: project.id,
      expectedRevision: "r",
      commands: [{ type: "remove", clipIds: [...ids] }],
    };
    const approval = await toolApproval(
      tool("timeline_edit"),
      input,
      project.path,
      names,
    );
    expect(approval.title).toBe(`Edit ${target}?`);
    expect(approval.target).toBe(target);
    expect(await toolSubject(tool("timeline_edit"), input, names)).toBe(target);
    expect(approval.input).toMatchObject({
      ...input,
      composition: "index.html",
    });
  }
});

test("a stuck name lookup falls back within a bounded approval wait and aborts immediately", async () => {
  const stuck: ToolNames = { ...names, clips: () => new Promise(() => {}) };
  const input = {
    projectId: project.id,
    expectedRevision: "r",
    commands: [{ type: "remove", clipIds: ["text-2", "text-3"] }],
  };
  const started = performance.now();
  expect(
    (await toolApproval(tool("timeline_edit"), input, project.path, stuck))
      .title,
  ).toBe("Edit 2 clips?");
  expect(performance.now() - started).toBeLessThan(1000);
  const abort = new AbortController();
  const pending = toolApproval(
    tool("timeline_edit"),
    input,
    project.path,
    stuck,
    abort.signal,
  );
  abort.abort();
  expect((await pending).title).toBe("Edit 2 clips?");
});

test("every Cutroom tool has its own wording", () => {
  expect(describedCutroomTools.toSorted()).toEqual(
    [...cutroomToolRegistry.keys()].toSorted(),
  );
});

test("media import approvals show the requested source folders", async () => {
  const approve = (paths: string[]) =>
    toolApproval(
      tool("media_import"),
      { projectId: project.id, paths },
      project.path,
    );
  expect(await approve(["/recordings/clip.mp4"])).toMatchObject({
    title: "Import clip.mp4?",
    detail: "From /recordings",
  });
  expect(
    await approve([
      "/recordings/clip.mp4",
      "/recordings/other.mp4",
      "/external/take.wav",
    ]),
  ).toMatchObject({
    title: "Import 3 media files?",
    detail: "From /recordings, /external",
  });
  const longFolder = `/recordings/${"x".repeat(240)}`;
  expect(
    await approve([`${longFolder}/clip.mp4`, "/external/\u202e/take.wav"]),
  ).toMatchObject({
    detail: `From ${longFolder}, /external/\\u{202e}`,
  });
});

test("a web download approval names the sites the files come from", async () => {
  expect(
    await toolApproval(
      tool("web_media_download"),
      {
        projectId: project.id,
        urls: [
          "https://media.example.com/a.mp4",
          "https://media.example.com/b.png",
          "https://fonts.example.org/face.woff2",
        ],
      },
      project.path,
    ),
  ).toMatchObject({
    title: "Download 3 files from the web?",
    detail: "From media.example.com, fonts.example.org",
  });
});
