import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentEvent,
  AgentRequest,
  AgentStatus,
  AgentTurn,
  ConfigureAgentSession,
} from "../src/shared/agent";
import { z } from "zod";
import {
  agentEventEnvelopeSchema,
  agentSessionSummarySchema,
  agentSessionSchema,
  toolTarget,
} from "../src/shared/agent";
import { codexToolPermissions } from "../src/server/agents/tool-permissions";
import { CodexClient } from "../src/server/agents/codex-client";
import { CodexRuntime, codexCapabilities } from "../src/server/agents/codex";
import { createAgentRoutes } from "../src/server/agents/routes";
import { createAgentService } from "../src/server/agents/service";
import type { AgentService } from "../src/server/agents/service";
import type {
  RuntimeFactory,
  RuntimeOptions,
} from "../src/server/agents/runtime";
import { toolCalls } from "../src/server/agents/runtime";
import {
  adoptEnvironment,
  environmentVersion,
} from "../src/server/agents/environment";
import { createProjectStore } from "../src/server/projects/store";
import {
  addAnnotation,
  createReviewService,
} from "../src/server/projects/review";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function setup(runtimeFactory: RuntimeFactory) {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-agents-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const projects = await createProjectStore({
    dataDir: join(directory, "state"),
  });
  cleanup.push(() => projects.close());
  const project = await projects.create({ name: "Agent editing" });
  const dataDir = join(directory, "chat");
  const review = createReviewService(projects);
  const service = await createAgentService({
    projects,
    review,
    dataDir,
    runtimeFactory,
  });
  cleanup.push(() => service.dispose());
  return { directory, projects, project, service, dataDir, review };
}

function idle(service: AgentService, id: string, target: AgentStatus = "idle") {
  if (service.get(id).status === target) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Agent never reached ${target}`));
    }, 2_000);
    const unsubscribe = service.subscribe(id, ({ event }) => {
      if (
        (event.type === "status" && event.status === target) ||
        (event.type === "request" && target === "waiting")
      ) {
        clearTimeout(timeout);
        unsubscribe();
        resolve();
      }
    });
  });
}

function factory(
  run: (options: RuntimeOptions) => Promise<void>,
): RuntimeFactory {
  return {
    capabilities: async (provider) => ({
      provider,
      available: true,
      skills: [],
      models: [],
      mcpServers: [],
    }),
    create: (_provider, options) => ({
      send: () => run(options),
      interrupt: async () => {},
      dispose: () => {},
    }),
    dispose: () => {},
  };
}

async function withChatFileBlocked(file: string, check: () => Promise<void>) {
  await rename(file, file + ".saved");
  await mkdir(file);
  try {
    await check();
  } finally {
    await rmdir(file);
    await rename(file + ".saved", file);
  }
}

describe("agent conversations", () => {
  test("a failed chat save cannot leak a new conversation or rename into another project's save", async () => {
    const { service, projects, project, dataDir } = await setup(
      factory(async () => {}),
    );
    const other = await projects.create({ name: "Second video" });
    const chat = await service.create({
      projectId: project.id,
      provider: "codex",
      title: "Original",
    });
    const file = join(dataDir, "agents.json");
    const create = () =>
      service.create({
        projectId: other.id,
        provider: "codex",
        title: "Second",
      });
    await withChatFileBlocked(file, async () => {
      const failures = await Promise.allSettled([
        service.configure(chat.id, { title: "Rejected" }),
        create(),
      ]);
      expect(failures.map(({ status }) => status)).toEqual([
        "rejected",
        "rejected",
      ]);
    });
    expect(service.get(chat.id).title).toBe("Original");
    expect(service.list(other.id)).toHaveLength(0);

    await create();
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toMatchObject({
      sessions: [{ title: "Original" }, { title: "Second" }],
    });
  });

  test("a failed reply save leaves other projects' idle chats alone", async () => {
    const finish = Promise.withResolvers<void>();
    const { service, projects, project, dataDir } = await setup(
      factory(() => finish.promise),
    );
    const other = await projects.create({ name: "Another project" });
    const chat = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const untouched = await service.create({
      projectId: other.id,
      provider: "codex",
    });
    await service.send(chat.id, { text: "Notes", attachments: [], skills: [] });

    await withChatFileBlocked(join(dataDir, "agents.json"), async () => {
      finish.resolve();
      await idle(service, chat.id, "error");
      expect(service.get(untouched.id).status).toBe("idle");
    });
  });

  test("a normal turn keeps its attached files on the saved user message", async () => {
    const runtimeFactory = factory(async () => {});
    const { project, projects, review, service, dataDir } =
      await setup(runtimeFactory);
    const frame = join(project.path, "marked-frame.png");
    await writeFile(frame, "synthetic frame");
    const { value: note } = await addAnnotation(projects, project, {
      kind: "comment",
      body: "Lift the headline",
      time: 1,
      compositionPath: "index.html",
      strokes: [],
    });
    await review.attachFrame(project, note.id, frame);
    const { id } = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const file = { path: join(project.path, "index.html") };
    await service.send(id, {
      text: "Work through my review notes.",
      skills: [],
      attachments: [file],
    });
    await idle(service, id);
    await service.dispose();
    const reopened = await createAgentService({
      projects,
      review,
      dataDir,
      runtimeFactory,
    });
    cleanup.push(() => reopened.dispose());
    expect(reopened.get(id).messages).toMatchObject([
      {
        role: "user",
        text: "Work through my review notes.",
        attachments: [file, { path: frame, mimeType: "image/png" }],
      },
    ]);
  });

  test("a renamed chat keeps its title on reopening and after the first message", async () => {
    const runtimeFactory = factory(async () => {});
    const { project, projects, review, service, dataDir } =
      await setup(runtimeFactory);
    const { id } = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const path = `/agents/sessions/${id}`;
    const routes = createAgentRoutes(service);
    for (const title of ["  ", "X".repeat(161)]) {
      const result = await routes.request(path, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      });
      expect(result.status).toBe(400);
    }
    const renamed = await routes.request(path, {
      method: "PATCH",
      body: JSON.stringify({ title: "  New chat  " }),
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ title: "New chat" });
    await service.dispose();
    const reopened = await createAgentService({
      projects,
      review,
      dataDir,
      runtimeFactory,
    });
    cleanup.push(() => reopened.dispose());
    expect(reopened.get(id).title).toBe("New chat");
    await reopened.send(id, {
      text: "Make the intro shorter",
      attachments: [],
      skills: [],
    });
    await idle(reopened, id);
    expect(reopened.get(id).title).toBe("New chat");
  });

  test("a live chat can be renamed but cannot be deleted until it stops", async () => {
    const run = Promise.withResolvers<void>();
    const { project, service, dataDir } = await setup(
      factory(() => run.promise),
    );
    const { id } = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const path = `/agents/sessions/${id}`;
    const routes = createAgentRoutes(service);
    await service.send(id, {
      text: "Make the intro shorter",
      attachments: [],
      skills: [],
    });
    try {
      const refused = await routes.request(path, { method: "DELETE" });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: "Stop the run before deleting this chat.",
      });
      const other = await service.create({
        projectId: project.id,
        provider: "claude",
      });
      const busy = await routes.request(`/agents/sessions/${other.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "Mix the score" }),
      });
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({
        error:
          "Another chat in this project is already working. Stop it or wait for it to finish.",
      });
      await service.delete(other.id);
      const renamed = await routes.request(path, {
        method: "PATCH",
        body: JSON.stringify({ title: "Intro edits" }),
      });
      expect(renamed.status).toBe(200);
      expect(service.get(id).title).toBe("Intro edits");
    } finally {
      run.resolve();
    }
    await idle(service, id);
    const response = await routes.request(`${path}/events`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Expected an event stream");
    expect((await reader.read()).done).toBe(false);
    expect((await routes.request(path, { method: "DELETE" })).status).toBe(200);
    expect((await reader.read()).done).toBe(true);
    expect((await routes.request(path)).status).toBe(404);
    expect(service.list(project.id)).toEqual([]);
    expect(
      JSON.parse(await readFile(join(dataDir, "agents.json"), "utf8")),
    ).toMatchObject({ sessions: [] });
  });

  test("runs queued follow-ups in order with the latest unfinished notes", async () => {
    const observed: AgentTurn[] = [];
    const first = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    let token = "";
    const runtime: RuntimeFactory = {
      ...factory(async () => {}),
      create(_provider, options) {
        token = options.agentToken;
        return {
          async send(turn) {
            observed.push(turn);
            if (turn.text === "First") await first.promise;
            if (turn.text === "Third") last.resolve();
          },
          interrupt: async () => first.resolve(),
          dispose: () => first.resolve(),
        };
      },
    };
    const { project, projects, service, review } = await setup(runtime);
    const note = await review.add(
      project,
      { body: "Keep the blue card", time: 1, compositionPath: "index.html" },
      undefined,
    );
    const { id } = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const turn = (text: string): AgentTurn => ({
      text,
      attachments: [],
      skills: [],
    });
    const routes = createAgentRoutes(service);
    const path = `/agents/sessions/${id}`;
    const sent = await routes.request(`${path}/turns`, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(turn("First")),
    });
    expect(sent.status).toBe(202);
    expect(await sent.json()).toEqual({ id });
    await review.act(
      project,
      note.id,
      { type: "claim" },
      review.agent(project, token),
    );
    const attachment = join(project.path, "index.html");
    await service.queueFollowUp(id, {
      ...turn("Second"),
      attachments: [{ path: attachment }],
      context: "Selected at frame 25",
    });
    const queued = await routes.request(`${path}/follow-ups`, {
      method: "POST",
      body: JSON.stringify(turn("Remove this")),
    });
    const withRemoved = agentSessionSchema.parse(await queued.json());
    expect(withRemoved.messages.map(({ text }) => text)).toEqual(["First"]);
    const deleted = withRemoved.queuedTurns?.find(
      ({ turn }) => turn.text === "Remove this",
    );
    if (!deleted) throw new Error("The follow-up was not queued.");
    await service.removeFollowUp(id, deleted.id);
    await service.queueFollowUp(id, turn("Third"));
    expect(service.get(id).messages.map(({ text }) => text)).toEqual(["First"]);
    const frame = join(project.path, "new-note.png");
    await writeFile(frame, "synthetic frame");
    for (const file of ["gone.png", "new-note.png", "new-note.png"]) {
      const { value: added } = await addAnnotation(projects, project, {
        kind: "comment",
        body: "New note after sending",
        time: 2,
        compositionPath: "index.html",
        strokes: [],
      });
      await review.attachFrame(project, added.id, join(project.path, file));
    }
    first.resolve();
    await last.promise;
    await idle(service, id);
    expect(observed.map(({ text }) => text)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
    expect(observed[1]?.context).toContain(`[queued] ${note.id}`);
    expect(observed[1]?.context).toContain("New note after sending");
    expect(observed[1]?.context).toContain("Selected at frame 25");
    expect(observed[1]?.attachments).toEqual([
      { path: attachment },
      { path: frame, mimeType: "image/png" },
    ]);
    expect(observed[2]?.attachments).toEqual([]);
    expect(service.get(id).messages[1]?.attachments).toEqual(
      observed[1]?.attachments,
    );
    expect(service.get(id).queuedTurns).toEqual([]);
  });

  test("Resume rechecks queued screenshots after a failed send and restart", async () => {
    const observed: AgentTurn[] = [];
    const runtime: RuntimeFactory = {
      ...factory(async () => {}),
      create: () => ({
        async send(turn) {
          observed.push(turn);
          if (observed.length === 1) throw new Error("Native turn failed.");
        },
        interrupt: async () => {},
        dispose: () => {},
      }),
    };
    const { project, projects, service, dataDir, review } =
      await setup(runtime);
    const { id } = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const manual = join(project.path, "frame.png");
    const image = join(project.path, "notes", "frame.png");
    const removed = join(project.path, "notes", "withdrawn.png");
    await writeFile(manual, "Manually attached");
    const capture = async (path: string) => {
      const { value } = await addAnnotation(projects, project, {
        kind: "comment",
        body: "Check this shot",
        time: 1,
        compositionPath: "index.html",
        strokes: [],
      });
      await Bun.write(path, "Captured frame");
      await review.attachFrame(project, value.id, path);
      return value.id;
    };
    await capture(image);
    const withdrawn = await capture(removed);
    await service.queueFollowUp(id, {
      text: "Check the notes",
      skills: [],
      attachments: [{ path: manual }],
    });
    await service.resumeFollowUps(id);
    await idle(service, id, "error");
    await service.dispose();
    expect(observed[0]?.attachments.map(({ path }) => path)).toEqual([
      manual,
      image,
      removed,
    ]);

    await review.act(
      project,
      withdrawn,
      { type: "withdraw", reason: "Changed my mind" },
      { kind: "human" },
    );
    const reopened = await createAgentService({
      projects,
      dataDir,
      review: createReviewService(projects),
      runtimeFactory: runtime,
    });
    cleanup.push(() => reopened.dispose());
    await reopened.resumeFollowUps(id);
    await idle(reopened, id);
    expect(observed[1]?.attachments.map(({ path }) => path)).toEqual([
      manual,
      image,
    ]);
    const messages = reopened
      .get(id)
      .messages.filter(({ role }) => role === "user");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.attachments).toEqual(observed[1]?.attachments);
  });

  test("Stop during preparation preserves an unsent follow-up for explicit resume", async () => {
    const observed: string[] = [];
    const first = Promise.withResolvers<void>();
    const preparing = Promise.withResolvers<void>();
    const releaseProject = Promise.withResolvers<void>();
    const runtime: RuntimeFactory = {
      ...factory(async () => {}),
      create: () => ({
        async send(turn) {
          observed.push(turn.text);
          if (turn.text === "First") await first.promise;
        },
        interrupt: async () => first.resolve(),
        dispose: () => first.resolve(),
      }),
    };
    const { project, projects, service, dataDir } = await setup(runtime);
    const { id } = await service.create({
      projectId: project.id,
      provider: "claude",
    });
    await service.send(id, { text: "First", attachments: [], skills: [] });
    await service.queueFollowUp(id, {
      text: "Next",
      attachments: [],
      skills: [],
    });
    const getProject = projects.get.bind(projects);
    projects.get = async (projectId) => {
      preparing.resolve();
      await releaseProject.promise;
      return getProject(projectId);
    };
    first.resolve();
    await preparing.promise;
    expect(service.get(id).status).toBe("running");
    expect(service.get(id).runningFollowUpId).toBeDefined();
    expect(service.get(id).messages.map(({ text }) => text)).toEqual(["First"]);
    await service.interrupt(id);
    releaseProject.resolve();
    await idle(service, id);
    await service.dispose();
    const reopened = await createAgentService({
      projects,
      review: createReviewService(projects),
      dataDir,
      runtimeFactory: runtime,
    });
    cleanup.push(() => reopened.dispose());
    expect(reopened.get(id).queuedTurns?.map(({ turn }) => turn.text)).toEqual([
      "Next",
    ]);
    expect(observed).toEqual(["First"]);
    await reopened.resumeFollowUps(id);
    await idle(reopened, id);
    expect(observed).toEqual(["First", "Next"]);
  });

  test.each(["Stop", "Failure"] as const)(
    "a follow-up arriving after %s stays queued until the owner resumes it",
    async (reason) => {
      const observed: string[] = [];
      const running = Promise.withResolvers<void>();
      const runtime: RuntimeFactory = {
        ...factory(async () => {}),
        create: () => ({
          async send(turn) {
            observed.push(turn.text);
            if (turn.text === "First") await running.promise;
          },
          interrupt: async () => running.resolve(),
          dispose: () => running.resolve(),
        }),
      };
      const { project, service } = await setup(runtime);
      const { id } = await service.create({
        projectId: project.id,
        provider: "claude",
      });
      await service.send(id, { text: "First", skills: [], attachments: [] });
      if (reason === "Stop") {
        await service.interrupt(id);
        await idle(service, id);
      } else {
        running.reject(new Error("Native turn failed."));
        await idle(service, id, "error");
      }
      const queued = await service.queueFollowUp(id, {
        text: "Arrived late",
        skills: [],
        attachments: [],
      });
      expect(queued.queuedTurns?.map(({ turn }) => turn.text)).toEqual([
        "Arrived late",
      ]);
      expect(observed).toEqual(["First"]);
      await service.resumeFollowUps(id);
      await idle(service, id);
      expect(observed).toEqual(["First", "Arrived late"]);
    },
  );

  test("streams a native reply, persists it, and resumes the recorded native session", async () => {
    const observed: AgentEvent[] = [];
    const runtime = factory(async (options) => {
      options.emit({ type: "native-session", nativeSessionId: "native-42" });
      options.emit({
        type: "message",
        message: {
          id: "reply",
          role: "assistant",
          text: "",
          createdAt: new Date().toISOString(),
          status: "streaming",
        },
      });
      options.emit({ type: "delta", messageId: "reply", text: "Ready to " });
      options.emit({ type: "delta", messageId: "reply", text: "edit." });
    });
    const { service, project, projects, dataDir } = await setup(runtime);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const unsubscribe = service.subscribe(session.id, (envelope) => {
      agentEventEnvelopeSchema.parse(envelope);
      observed.push(envelope.event);
    });
    cleanup.push(unsubscribe);
    await service.send(session.id, {
      text: "Prepare the edit",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id);
    const reply = service.get(session.id);
    expect(reply.nativeSessionId).toBe("native-42");
    expect(reply.messages.find((message) => message.id === "reply")?.text).toBe(
      "Ready to edit.",
    );
    expect(
      reply.messages.find((message) => message.id === "reply")?.status,
    ).toBe("complete");
    expect(observed[0]?.type).toBe("snapshot");
    expect(observed.filter((event) => event.type === "delta")).toHaveLength(2);
    await service.dispose();
    let resumed: string | undefined;
    let resumedModel: string | undefined;
    const restored = await createAgentService({
      projects,
      review: createReviewService(projects),
      dataDir,
      runtimeFactory: factory(async (options) => {
        resumed = options.nativeSessionId;
        resumedModel = options.model;
      }),
    });
    cleanup.push(() => restored.dispose());
    expect(restored.get(session.id).messages).toHaveLength(2);
    expect(restored.get(session.id).effort).toBeUndefined();
    const updated = await restored.configure(session.id, {
      model: "chosen-model",
    });
    expect(updated.nativeSessionId).toBe("native-42");
    expect(updated.messages).toHaveLength(2);
    await restored.send(session.id, {
      text: "Continue",
      skills: [],
      attachments: [],
    });
    await idle(restored, session.id);
    expect(resumed).toBe("native-42");
    expect(resumedModel).toBe("chosen-model");
  });

  test("a tool call names its project file from start through result and reload", async () => {
    const { service, project, projects, dataDir } = await setup(
      factory(async (options) => {
        // Claude Code reports absolute paths; the row should say what a person would.
        const tools = toolCalls(options.cwd);
        options.emit({
          type: "message",
          message: tools.start("edit-1", "Edit", {
            file_path: join(options.cwd, "index.html"),
            old_string: "a",
            new_string: "b",
          }),
        });
        options.emit({
          type: "message",
          message: tools.finish("edit-1", "The file was updated.", false),
        });
      }),
    );
    const session = await service.create({
      projectId: project.id,
      provider: "claude",
    });
    await service.send(session.id, {
      text: "Edit the title",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id);
    const expected = {
      id: "edit-1",
      role: "tool",
      tool: "Edit",
      target: "index.html",
      text: "The file was updated.",
      status: "complete",
      completedAt: expect.any(String),
    };
    expect(service.get(session.id).messages).toContainEqual(
      expect.objectContaining(expected),
    );
    await service.dispose();
    const restored = await createAgentService({
      projects,
      review: createReviewService(projects),
      dataDir,
      runtimeFactory: factory(async () => {}),
    });
    cleanup.push(() => restored.dispose());
    expect(restored.get(session.id).messages).toContainEqual(
      expect.objectContaining(expected),
    );
  });

  test("waits for an approval and refuses stale answers", async () => {
    const { service, project } = await setup(
      factory(async (options) => {
        const response = await options.request({
          id: "permission-1",
          kind: "approval",
          title: "Edit this source?",
          tool: "Write",
          input: { file: "index.html" },
        });
        options.emit({
          type: "message",
          message: {
            id: "decision",
            role: "assistant",
            text:
              response.decision === "allow" ? "Edit approved" : "Edit declined",
            createdAt: new Date().toISOString(),
            status: "complete",
          },
        });
      }),
    );
    const session = await service.create({
      projectId: project.id,
      provider: "claude",
    });
    await service.send(session.id, {
      text: "Change the title",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id, "waiting");
    expect(service.working()).toBeDefined();
    expect(service.working(project.id)?.title).toBe(
      service.get(session.id).title,
    );
    expect(service.working("another-project")).toBeUndefined();
    expect(service.get(session.id).pendingRequest?.title).toBe(
      "Edit this source?",
    );
    await expect(
      service.configure(session.id, { model: "other" }),
    ).rejects.toThrow("Stop the current run");
    await expect(
      service.respond(session.id, { requestId: "old", decision: "allow" }),
    ).rejects.toThrow("already been answered");
    await service.respond(session.id, {
      requestId: "permission-1",
      decision: "deny",
    });
    await idle(service, session.id);
    expect(service.working()).toBeUndefined();
    expect(service.get(session.id).messages.at(-1)?.text).toBe("Edit declined");
    expect(service.get(session.id).pendingRequest).toBeUndefined();
  });

  test("admits only one turn while native skill validation is pending", async () => {
    let release: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const native = factory(async () => {});
    native.capabilities = async (provider) => {
      await waiting;
      return {
        provider,
        available: true,
        skills: [
          {
            name: "editing",
            path: "/native/editing/SKILL.md",
            description: "Editing",
            enabled: true,
          },
        ],
        models: [],
        mcpServers: [],
      };
    };
    const { service, project } = await setup(native);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const first = service.send(session.id, {
      text: "Use editing",
      skills: [{ name: "editing" }],
      attachments: [],
    });
    const second = service.send(session.id, {
      text: "Do not duplicate",
      skills: [],
      attachments: [],
    });
    await expect(second).rejects.toThrow("This agent is working");
    release?.();
    await first;
    await idle(service, session.id);
    expect(
      service
        .get(session.id)
        .messages.filter((message) => message.role === "user"),
    ).toHaveLength(1);
  });

  test("stopping a turn during skill discovery prevents it from starting", async () => {
    let release: (() => void) | undefined;
    let discovered: (() => void) | undefined;
    const discovery = new Promise<void>((resolve) => {
      discovered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finish: (() => void) | undefined;
    const replacement = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let starts = 0;
    const native = factory(async () => {
      starts++;
      await replacement;
    });
    native.capabilities = async (provider) => {
      discovered?.();
      await waiting;
      return {
        provider,
        available: true,
        skills: [
          {
            name: "editing",
            path: "/native/editing/SKILL.md",
            description: "Editing",
            enabled: true,
          },
        ],
        models: [],
        mcpServers: [],
      };
    };
    const { service, project } = await setup(native);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const pending = service.send(session.id, {
      text: "Use editing",
      skills: [{ name: "editing" }],
      attachments: [],
    });
    await discovery;
    try {
      expect(service.working(project.id)).toBeDefined();
      expect(service.working("another-project")).toBeUndefined();
      await service.interrupt(session.id);
      expect(service.working(project.id)).toBeUndefined();
      expect(
        await Promise.race([
          pending.then(() => true),
          Bun.sleep(200).then(() => false),
        ]),
      ).toBe(true);
      expect(starts).toBe(0);
      expect(service.get(session.id).messages).toHaveLength(0);
      await service.send(session.id, {
        text: "A replacement request",
        skills: [],
        attachments: [],
      });
      expect(service.get(session.id).status).toBe("running");
      release?.();
      await waiting;
      expect(service.get(session.id).status).toBe("running");
      expect(starts).toBe(1);
      finish?.();
      await idle(service, session.id);
    } finally {
      release?.();
      finish?.();
      await pending;
    }
  });

  test("shutdown cancels admission instead of starting a native process afterward", async () => {
    let release: (() => void) | undefined;
    let discovered: (() => void) | undefined;
    const discovery = new Promise<void>((resolve) => {
      discovered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let starts = 0;
    const native = factory(async () => {
      starts++;
    });
    native.capabilities = async (provider) => {
      discovered?.();
      await waiting;
      return {
        provider,
        available: true,
        skills: [
          {
            name: "editing",
            path: "/native/editing/SKILL.md",
            description: "Editing",
            enabled: true,
          },
        ],
        models: [],
        mcpServers: [],
      };
    };
    const { service, project } = await setup(native);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const pending = service.send(session.id, {
      text: "Use editing",
      skills: [{ name: "editing" }],
      attachments: [],
    });
    await discovery;
    await service.dispose();
    release?.();
    await pending;
    expect(starts).toBe(0);
    await expect(
      service.send(session.id, {
        text: "After shutdown",
        skills: [],
        attachments: [],
      }),
    ).rejects.toThrow("closed");
  });

  test("a chat's next turn starts again in the environment of a window that has since opened", async () => {
    const before = { ...process.env };
    cleanup.push(() =>
      adoptEnvironment(
        Object.fromEntries(
          Object.entries(before).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, value]],
          ),
        ),
      ),
    );
    const started: Array<string | undefined> = [];
    const { project, service } = await setup({
      ...factory(async () => {}),
      create: () => {
        started.push(process.env.CLAUDE_CONFIG_DIR);
        return {
          environment: environmentVersion,
          send: async () => {},
          interrupt: async () => {},
          dispose: () => {},
        };
      },
    });
    const { id } = await service.create({
      projectId: project.id,
      provider: "claude",
    });
    const turn = async () => {
      await service.send(id, { text: "Go on", skills: [], attachments: [] });
      await idle(service, id);
    };
    adoptEnvironment({ PATH: before.PATH ?? "", CLAUDE_CONFIG_DIR: "/first" });
    await turn();
    await turn();
    adoptEnvironment({ PATH: before.PATH ?? "", CLAUDE_CONFIG_DIR: "/second" });
    await turn();
    expect(started).toEqual(["/first", "/second"]);
  });

  test("disposed native runtimes cannot change or interrupt the next conversation turn", async () => {
    const connections: RuntimeOptions[] = [];
    let complete: (() => void) | undefined;
    let stops = 0;
    const native = factory(async () => {});
    native.create = (_provider, options) => {
      connections.push(options);
      return {
        send: () =>
          connections.length === 1
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                complete = resolve;
              }),
        interrupt: async () => {},
        dispose: () => {
          stops++;
          options.emit({ type: "error", message: "Old connection closed" });
        },
      };
    };
    const { service, project } = await setup(native);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    await service.send(session.id, {
      text: "First turn",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id);
    await service.configure(session.id, { model: "another-model" });
    await service.send(session.id, {
      text: "Second turn",
      skills: [],
      attachments: [],
    });
    connections[0]?.emit({ type: "error", message: "Late old error" });
    const oldQuestion = connections[0]?.request({
      id: "old-request",
      kind: "approval",
      title: "Old permission",
      tool: "Write",
      input: {},
    });
    expect(service.get(session.id).status).toBe("running");
    expect(service.get(session.id).pendingRequest).toBeUndefined();
    expect((await oldQuestion)?.decision).toBe("deny");
    expect(
      service.get(session.id).messages.map((message) => message.text),
    ).toEqual(["First turn", "Second turn"]);
    expect(stops).toBe(1);
    complete?.();
    await idle(service, session.id);
  });

  test("an approval save failure denies the native request instead of stranding it", async () => {
    let decision: string | undefined;
    const { service, project, dataDir } = await setup(
      factory(async (options) => {
        const answer = await options.request({
          id: "permission",
          kind: "approval",
          title: "Write source?",
          tool: "Write",
          input: {},
        });
        decision = answer.decision;
      }),
    );
    const session = await service.create({
      projectId: project.id,
      provider: "claude",
    });
    await service.send(session.id, {
      text: "Edit the source",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id, "waiting");
    const backup = `${dataDir}.saved`;
    await rename(dataDir, backup);
    await writeFile(dataDir, "Blocks the history directory");
    try {
      await expect(
        service.respond(session.id, {
          requestId: "permission",
          decision: "allow",
        }),
      ).rejects.toThrow();
      // The turn ends idle, then its own history save fails too, so the
      // session settles in error. Waiting for idle races that second failure.
      await idle(service, session.id, "error");
      expect(decision).toBe("deny");
      expect(service.get(session.id).pendingRequest).toBeUndefined();
    } finally {
      await rm(dataDir);
      await rename(backup, dataDir);
    }
  });

  test("validates effort on create and configure, clears it on model change, and refuses changes during a run", async () => {
    const running = Promise.withResolvers<void>();
    const runtime = factory(() => running.promise);
    const { project, service } = await setup({
      ...runtime,
      capabilities: async (provider) => ({
        ...(await runtime.capabilities(provider, project.path)),
        models: [
          { id: "sol", name: "Sol", isDefault: true, efforts: ["low", "high"] },
          { id: "terra", name: "Terra", efforts: ["low", "medium"] },
        ],
      }),
    });
    const routes = createAgentRoutes(service);
    const post = (effort: string) =>
      routes.request("/agents/sessions", {
        method: "POST",
        body: JSON.stringify({
          projectId: project.id,
          provider: "codex",
          effort,
        }),
      });
    const invalid = await post("ultra");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: "Sol does not offer the effort ultra.",
    });
    const created = await post("high");
    expect(created.status).toBe(201);
    const session = agentSessionSchema.parse(await created.json());
    expect(session.effort).toBe("high");
    const patch = (body: ConfigureAgentSession) =>
      routes.request(`/agents/sessions/${session.id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    const refused = await patch({ model: "terra", effort: "high" });
    expect(refused.status).toBe(400);
    expect(service.get(session.id).effort).toBe("high");

    await service.send(session.id, {
      text: "First",
      attachments: [],
      skills: [],
    });
    const busy = await patch({ effort: "low" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({
      error: "Stop the current run before changing the model or effort.",
    });
    running.resolve();
    await idle(service, session.id);

    expect(await (await patch({ model: "terra" })).json()).toMatchObject({
      model: "terra",
    });
    expect(service.get(session.id).effort).toBeUndefined();
    expect(await (await patch({ effort: "medium" })).json()).toMatchObject({
      effort: "medium",
    });
    expect((await patch({ effort: null })).status).toBe(200);
    expect(service.get(session.id).effort).toBeUndefined();
  });

  test("validates routes and project attachment boundaries", async () => {
    const { service, project, directory } = await setup(
      factory(async () => {}),
    );
    const routes = createAgentRoutes(service);
    const invalid = await routes.request("/agents/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: project.id, provider: "made-up" }),
    });
    expect(invalid.status).toBe(400);
    const session = await service.create({
      projectId: project.id,
      provider: "codex",
    });
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "not a project attachment");
    await expect(
      service.send(session.id, {
        text: "Read attachment",
        skills: [],
        attachments: [{ path: outside }],
      }),
    ).rejects.toThrow("outside the project");
    await expect(
      service.send(session.id, {
        text: "Use a skill",
        skills: [{ name: "not-installed", path: "/outside/SKILL.md" }],
        attachments: [],
      }),
    ).rejects.toThrow("unavailable");
    expect(service.get(session.id).messages).toHaveLength(0);
    const listResponse = await routes.request(
      `/agents/sessions?projectId=${project.id}`,
    );
    const list = z
      .object({ sessions: z.array(agentSessionSummarySchema) })
      .parse(await listResponse.json());
    expect(list.sessions[0]?.id).toBe(session.id);
    expect(Object.keys(list.sessions[0] ?? {})).not.toContain("messages");
  });
});

const nativeFixture = String.raw`
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const reply = value => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of createInterface({input:process.stdin})) {
  const input = JSON.parse(line);
  if (input.method === "initialize") reply({id:input.id,result:{}});
  if (input.method === "skills/list" || input.method === "mcpServerStatus/list") reply({id:input.id,result:{data:[]}});
  if (input.method === "model/list") reply({id:input.id,result:{data:[
    {id:"sol",model:"sol",displayName:"Sol",description:"Sol",isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"high"},{reasoningEffort:"low"}],defaultReasoningEffort:"low"},
    {id:"terra",model:"terra",displayName:"Terra",description:"Terra",supportedReasoningEfforts:[{reasoningEffort:"medium"}],defaultReasoningEffort:"medium"},
    {id:"plain",model:"plain",displayName:"Plain",description:"Plain"}
  ]}});
  if (input.method === "config/read") reply({id:input.id,result:{config:{}}});
  if (input.method === "thread/start" || input.method === "thread/resume") { appendFileSync(process.argv[2] + ".thread", JSON.stringify(input)+"\n"); reply({id:input.id,result:{thread:{id:"native-session"}}}); }
  if (input.method === "turn/start") {
    appendFileSync(process.argv[2],JSON.stringify(input.params)+"\n");
    reply({id:input.id,result:{turn:{id:"native-turn"}}});
    if (input.params.input[0].text.includes("Command check")) {
      const item={id:"shell-output",type:"commandExecution",command:"printf checked",cwd:process.cwd(),commandActions:[],status:"inProgress",aggregatedOutput:null,exitCode:null,durationMs:null,processId:null};
      reply({method:"item/started",params:{threadId:"native-session",turnId:"native-turn",item}});
      reply({method:"item/commandExecution/outputDelta",params:{threadId:"native-session",turnId:"native-turn",itemId:item.id,delta:"first "}});
      reply({method:"item/commandExecution/outputDelta",params:{threadId:"native-session",turnId:"native-turn",itemId:item.id,delta:"second"}});
      reply({method:"item/completed",params:{threadId:"native-session",turnId:"native-turn",item:{...item,status:"completed",aggregatedOutput:"first second",exitCode:0,durationMs:12}}});
      reply({method:"turn/completed",params:{threadId:"native-session",turn:{id:"native-turn",status:"completed",error:null}}});
      continue;
    }
    if (input.params.input[0].text.includes("Tool check")) {
      const event = (method, item) => reply({method,params:{threadId:"native-session",turnId:"native-turn",item}});
      const edit={id:"edit",type:"mcpToolCall",server:"cutroom_studio",tool:"timeline_edit",arguments:{projectId:"p",expectedRevision:"r",composition:"index.html",commands:[{type:"setClip",clipId:"lt-7f3a",fadeIn:9}]},status:"inProgress"};
      event("item/started",edit);
      event("item/completed",{...edit,status:"failed",error:{message:"The timeline changed since it was read."}});
      const list={id:"list",type:"mcpToolCall",server:"github",tool:"issues_list",arguments:{query:"open"},status:"inProgress"};
      event("item/started",list);
      event("item/completed",{...list,status:"completed",result:{content:[]}});
      const shell={id:"shell",type:"commandExecution",command:"/usr/bin/bash -lc 'cat '\\''my notes.txt'\\'''",status:"inProgress",aggregatedOutput:null};
      event("item/started",shell);
      event("item/completed",{...shell,status:"completed",aggregatedOutput:"ok"});
      for (const [id, status] of [["write","completed"],["refused","declined"]]) {
        const change={id,type:"fileChange",changes:[{path:"index.html"}],status:"inProgress"};
        event("item/started",change);
        event("item/completed",{...change,status});
      }
      reply({method:"turn/completed",params:{threadId:"native-session",turn:{id:"native-turn",status:"completed",error:null}}});
      continue;
    }
    if (input.params.input[0].text.includes("Question check")) {
      reply({id:"question",method:"item/tool/requestUserInput",params:{threadId:"native-session",questions:[{id:"formats",header:"Formats",question:"Output formats?",multiSelect:true,options:input.params.input[0].text.includes("free")?null:[{label:"MP4"},{label:"MOV"}]}]}});
    } else {
      reply({method:"item/started",params:{threadId:"native-session",item:{id:"answer",type:"agentMessage",text:""}}});
      reply({id:"approve",method:"item/commandExecution/requestApproval",params:{threadId:"native-session",command:"touch title.txt",reason:"Edit project"}});
    }
  }
  if (input.id === "approve") {
    reply({method:"item/agentMessage/delta",params:{threadId:"native-session",itemId:"answer",delta:input.result.decision === "accept"?"Approved.":"Declined."}});
    reply({method:"item/completed",params:{threadId:"native-session",item:{id:"answer",type:"agentMessage",text:input.result.decision === "accept"?"Approved.":"Declined."}}});
    reply({method:"turn/completed",params:{threadId:"native-session",turn:{id:"native-turn",status:"completed"}}});
  }
  if (input.id === "question") {
    appendFileSync(process.argv[2]+".answers",JSON.stringify(input.result));
    reply({method:"turn/completed",params:{threadId:"native-session",turn:{id:"native-turn",status:"completed"}}});
  }
  if (input.method === "fail") reply({id:input.id,error:{code:-32000,message:"Exact native failure"}});
}
`;

test("Codex protocol preserves explicit skill inputs, approvals, and native errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-protocol-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  const recording = join(directory, "turns.jsonl");
  await writeFile(script, nativeFixture);
  const client = new CodexClient({
    executable: process.execPath,
    args: [script, recording],
  });
  cleanup.push(() => client.dispose());
  const events: AgentEvent[] = [];
  const requests: AgentRequest[] = [];
  const runtime = new CodexRuntime(
    client,
    {
      cwd: directory,
      agentToken: "test-token",
      emit: (event) => events.push(event),
      request: async (request) => {
        requests.push(request);
        return request.kind === "question"
          ? {
              requestId: request.id,
              decision: "allow",
              answers: { formats: ["MP4", "MOV"] },
            }
          : { requestId: request.id, decision: "deny" };
      },
    },
    { "mcp_servers.cutroom_studio.env.CUTROOM_AGENT_TOKEN": "test-token" },
  );
  cleanup.push(() => runtime.dispose());
  await runtime.send({
    text: "$editing Refine this scene",
    skills: [{ name: "editing", path: "/native/skills/editing/SKILL.md" }],
    attachments: [],
  });
  expect(events.find((event) => event.type === "native-session")).toEqual({
    type: "native-session",
    nativeSessionId: "native-session",
  });
  expect(events.find((event) => event.type === "delta")).toEqual({
    type: "delta",
    messageId: "answer",
    text: "Declined.",
  });
  // Codex applies a thread's config overrides to the MCP servers it starts for that thread.
  expect(
    JSON.parse(await readFile(`${recording}.thread`, "utf8")).params.config,
  ).toEqual({
    ...codexToolPermissions(),
    "mcp_servers.cutroom_studio.env.CUTROOM_AGENT_TOKEN": "test-token",
  });
  const sent = JSON.parse((await readFile(recording, "utf8")).trim());
  expect(sent.input[0]).toEqual({
    type: "text",
    text: "$editing Refine this scene",
  });
  expect(sent.input).toContainEqual({
    type: "skill",
    name: "editing",
    path: "/native/skills/editing/SKILL.md",
  });
  // A command is asked about in plain words, with Codex's reason and the command in full.
  expect(requests[0]).toMatchObject({
    kind: "approval",
    title: "Run this command?",
    target: "touch title.txt",
    detail: "Edit project",
  });
  await runtime.send({ text: "Question check", skills: [], attachments: [] });
  expect(JSON.parse(await readFile(`${recording}.answers`, "utf8"))).toEqual({
    answers: { formats: { answers: ["MP4", "MOV"] } },
  });
  await runtime.send({
    text: "Question check free",
    skills: [],
    attachments: [],
  });
  expect(requests.at(-1)).toMatchObject({
    kind: "question",
    questions: [{ id: "formats", question: "Output formats?", options: [] }],
  });
  await expect(client.call("fail")).rejects.toThrow("Exact native failure");
});

test("Codex applies the same standing instructions when starting and resuming a thread", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-protocol-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  const recording = join(directory, "turns.jsonl");
  await writeFile(script, nativeFixture);
  const client = new CodexClient({
    executable: process.execPath,
    args: [script, recording],
  });
  cleanup.push(() => client.dispose());
  for (const nativeSessionId of [undefined, "native-session"]) {
    const runtime = new CodexRuntime(client, {
      cwd: directory,
      nativeSessionId,
      agentToken: "test-token",
      emit: () => {},
      request: async ({ id }) => ({ requestId: id, decision: "deny" }),
    });
    try {
      await runtime.send({
        text: "Animate the title.",
        context: "Playhead at 2 seconds",
        attachments: [{ path: "/projects/harbor/frame.png" }],
        skills: [],
      });
    } finally {
      runtime.dispose();
    }
  }
  const threads = (await readFile(`${recording}.thread`, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const instructions = threads[0]?.params.developerInstructions;
  expect(instructions).toContain(directory);
  expect(instructions).toContain("load relevant installed HyperFrames skills");
  expect(threads).toEqual([
    expect.objectContaining({
      method: "thread/start",
      params: expect.objectContaining({ developerInstructions: instructions }),
    }),
    expect.objectContaining({
      method: "thread/resume",
      params: expect.objectContaining({
        threadId: "native-session",
        developerInstructions: instructions,
      }),
    }),
  ]);
  for (const thread of threads)
    expect(thread.params).not.toHaveProperty("baseInstructions");

  const turns = (await readFile(recording, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(turns.map(({ input }) => input)).toEqual(
    Array.from({ length: 2 }, () => [
      {
        type: "text",
        text: "Animate the title.\n\n<cutroom-context>\nPlayhead at 2 seconds\n</cutroom-context>\n\nAttached local files:\n/projects/harbor/frame.png",
      },
      { type: "localImage", path: "/projects/harbor/frame.png" },
    ]),
  );
});

test("Codex advertises native efforts and updates the next turn on the same thread", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-effort-protocol-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  const recording = join(directory, "turns.jsonl");
  await writeFile(script, nativeFixture);
  const client = new CodexClient({
    executable: process.execPath,
    args: [script, recording],
  });
  cleanup.push(() => client.dispose());
  const { models } = await codexCapabilities(client, directory);
  expect(models).toMatchObject([
    { id: "sol", efforts: ["high", "low"], defaultEffort: "low" },
    { id: "terra", efforts: ["medium"], defaultEffort: "medium" },
    { id: "plain", efforts: [] },
  ]);

  const runtime = new CodexRuntime(client, {
    cwd: directory,
    model: "sol",
    effort: "high",
    agentToken: "test-token",
    emit: () => {},
    request: async ({ id }) => ({ requestId: id, decision: "deny" }),
  });
  cleanup.push(() => runtime.dispose());
  const turn = { text: "Command check", skills: [], attachments: [] };
  await runtime.send(turn);
  runtime.configureModel({ model: "sol" });
  await runtime.send(turn);
  runtime.configureModel({ model: "terra", effort: "medium" });
  await runtime.send(turn);

  const sent = (await readFile(recording, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(sent).toMatchObject([
    { threadId: "native-session", model: "sol", effort: "high" },
    { threadId: "native-session", model: "sol", effort: "low" },
    { threadId: "native-session", model: "terra", effort: "medium" },
  ]);
  const threads = await readFile(`${recording}.thread`, "utf8");
  expect(threads.match(/"model":"sol"/g)).toHaveLength(1);
  expect(threads).not.toContain('"model":"terra"');
});

test("Codex accepts nullable running command output and streams it before completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-command-protocol-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  await writeFile(script, nativeFixture);
  const client = new CodexClient({
    executable: process.execPath,
    args: [script, join(directory, "turns.jsonl")],
  });
  cleanup.push(() => client.dispose());
  const events: AgentEvent[] = [];
  const runtime = new CodexRuntime(client, {
    cwd: directory,
    agentToken: "test-token",
    emit: (event) => events.push(event),
    request: async (request) => ({ requestId: request.id, decision: "deny" }),
  });
  cleanup.push(() => runtime.dispose());
  await runtime.send({ text: "Command check", skills: [], attachments: [] });
  expect(events.filter((event) => event.type === "delta")).toEqual([
    { type: "delta", messageId: "shell-output", text: "first " },
    { type: "delta", messageId: "shell-output", text: "second" },
  ]);
  const messages = events
    .filter((event) => event.type === "message")
    .map((event) => event.message);
  expect(messages[0]).toMatchObject({
    id: "shell-output",
    role: "tool",
    text: "printf checked\n",
    status: "streaming",
  });
  expect(messages.at(-1)).toMatchObject({
    id: "shell-output",
    role: "tool",
    text: "printf checked\nfirst second",
    status: "complete",
    target: "printf checked",
  });
});

test("Codex emits tool rows and failures in order without waiting for late clip names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-tool-protocol-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  await writeFile(script, nativeFixture);
  const client = new CodexClient({
    executable: process.execPath,
    args: [script, join(directory, "turns.jsonl")],
  });
  cleanup.push(() => client.dispose());
  const events: AgentEvent[] = [];
  const runtime = new CodexRuntime(client, {
    cwd: directory,
    agentToken: "test-token",
    emit: (event) => events.push(event),
    request: async (request) => ({ requestId: request.id, decision: "deny" }),
    names: {
      note: async () => undefined,
      transcript: async () => undefined,
      // Slower than the turn: naming must not delay the result or completion.
      clips: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return new Map([
          [
            "lt-7f3a",
            { label: "Lower third", src: null, kind: "element" as const },
          ],
        ]);
      },
    },
  });
  cleanup.push(() => runtime.dispose());
  await runtime.send({ text: "Tool check", skills: [], attachments: [] });
  expect(
    events.flatMap((event) =>
      event.type === "message"
        ? [
            [
              event.message.id,
              event.message.status,
              event.message.tool,
              event.message.target,
            ],
          ]
        : [],
    ),
  ).toEqual([
    ["edit", "streaming", "cutroom_studio: timeline_edit", undefined],
    ["edit", "failed", "cutroom_studio: timeline_edit", undefined],
    ["list", "streaming", "github: issues_list", "open"],
    ["list", "complete", "github: issues_list", "open"],
    // The login shell Codex wraps every command in is not part of the row.
    ["shell", "streaming", "Shell", "cat 'my notes.txt'"],
    ["shell", "complete", "Shell", "cat 'my notes.txt'"],
    ["write", "streaming", "Files", "index.html"],
    ["write", "complete", "Files", "index.html"],
    ["refused", "streaming", "Files", "index.html"],
    ["refused", "failed", "Files", "index.html"],
  ]);
  expect(
    events.find(
      (event) => event.type === "message" && event.message.status === "failed",
    ),
  ).toMatchObject({
    message: { text: "The timeline changed since it was read." },
  });
});

test("tool targets read relative to the project", () => {
  const project = "/home/me/Cutroom/grain-3";
  expect(
    toolTarget({ file_path: `${project}/compositions/intro.html` }, project),
  ).toBe("compositions/intro.html");
  expect(toolTarget({ command: `ls ${project}/assets` }, project)).toBe(
    "ls assets",
  );
  // Paths outside the project stay absolute, so nothing is misattributed.
  expect(toolTarget({ file_path: "/etc/hosts" }, project)).toBe("/etc/hosts");
  expect(toolTarget({ projectId: "abc", frame: 12 }, project)).toBeUndefined();
});

test("Always allow is saved per project, rejects other tools, and revocation cancels a pending run", async () => {
  let allowed = false;
  const runtime = factory(async (options) => {
    await options.request({
      id: "edit",
      kind: "approval",
      tool: "mcp__cutroom_studio__timeline_edit",
      title: "Edit the timeline?",
      input: {},
      canAllowCutroomEdits: true,
    });
    allowed = options.allowCutroomEdits?.() ?? false;
    await options.request({
      id: "shell",
      kind: "approval",
      tool: "Shell",
      title: "Run a command?",
      input: {},
    });
  });
  const { service, projects, project, dataDir } = await setup(runtime);
  const other = await projects.create({ name: "Separate permissions" });
  const session = await service.create({
    projectId: project.id,
    provider: "codex",
  });
  await service.send(session.id, { text: "Edit", skills: [], attachments: [] });
  await idle(service, session.id, "waiting");
  await service.respond(session.id, {
    requestId: "edit",
    decision: "allow",
    alwaysAllowCutroomEdits: true,
  });
  await idle(service, session.id, "waiting");
  expect(allowed).toBe(true);
  expect(await service.permissions(other.id)).toEqual({
    alwaysAllowCutroomEdits: false,
  });
  await expect(
    service.respond(session.id, {
      requestId: "shell",
      decision: "allow",
      alwaysAllowCutroomEdits: true,
    }),
  ).rejects.toThrow("only to Cutroom");
  expect(service.get(session.id).pendingRequest?.id).toBe("shell");
  const restored = await createAgentService({
    projects,
    review: createReviewService(projects),
    dataDir,
    runtimeFactory: runtime,
  });
  cleanup.push(() => restored.dispose());
  expect(await restored.permissions(project.id)).toEqual({
    alwaysAllowCutroomEdits: true,
  });
  const routes = createAgentRoutes(service);
  const revoked = await routes.request(
    `/projects/${project.id}/agent-permissions`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alwaysAllowCutroomEdits: false }),
    },
  );
  expect(revoked.status).toBe(200);
  expect(service.get(session.id).pendingRequest).toBeUndefined();
  expect(service.get(session.id).status).toBe("idle");
  expect(await service.permissions(project.id)).toEqual({
    alwaysAllowCutroomEdits: false,
  });
  expect(
    JSON.parse(await readFile(join(dataDir, "agents.json"), "utf8"))
      .cutroomEdits[project.id],
  ).toBe(false);
});

test("Always allow chosen while the run fails leaves the chat stopped", async () => {
  const run = Promise.withResolvers<void>();
  const { service, project } = await setup(
    factory(async (options) => {
      void options.request({
        id: "edit",
        kind: "approval",
        tool: "mcp__cutroom_studio__timeline_edit",
        title: "Edit the timeline?",
        input: {},
        canAllowCutroomEdits: true,
      });
      await run.promise;
    }),
  );
  const { id } = await service.create({
    projectId: project.id,
    provider: "codex",
  });
  await service.send(id, { text: "Edit", skills: [], attachments: [] });
  await idle(service, id, "waiting");
  const save = service.setPermissions.bind(service);
  service.setPermissions = async (...permission) => {
    run.reject(new Error("Codex stopped."));
    await idle(service, id, "error");
    return save(...permission);
  };
  await expect(
    service.respond(id, {
      requestId: "edit",
      decision: "allow",
      alwaysAllowCutroomEdits: true,
    }),
  ).rejects.toThrow("cancelled");
  expect(service.get(id).status).toBe("error");
});

test("Codex uses privileged MCP approval metadata, honors explicit prompt rules, and never auto-answers server forms or other tools", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cutroom-mcp-permissions-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "provider.mjs");
  await writeFile(
    script,
    String.raw`
import {createInterface} from 'node:readline';
const reply = value => process.stdout.write(JSON.stringify(value)+'\n');
const requests = [
 ['cutroom_studio','timeline_edit',{projectId:'project',expectedRevision:'revision',commands:[{type:'setClip',clipId:'a',label:'A'},{type:'setClip',clipId:'b',label:'B'},{type:'setClip',clipId:'c',label:'C'}]}],
 ['cutroom_studio','source_write',{projectId:'project',path:'index.html',file_path:'harmless.txt',content:'changed',expectedVersion:'revision'}],
 ['cutroom_studio','project_create',{name:'New project'}],
 ['cutroom_studio','project_import',{path:'/tmp/project'}],
 ['other','timeline_edit',{}],
 ['cutroom_studio',null,{}],
 ['cutroom_studio','unknown',{}],
];
let at = 0;
const next = () => {
  const entry = requests[at++];
  if (!entry) {reply({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});return;}
  const [serverName,tool,args] = entry;
  reply({id:at,method:'mcpServer/elicitation/request',params:{threadId:'thread',serverName,mode:'form',message:'Allow the raw MCP name?',requestedSchema:{type:'object',properties:{}},...(tool && {_meta:{codex_approval_kind:'mcp_tool_call',tool_name:tool,tool_params:args}})}});
};
for await(const line of createInterface({input:process.stdin})) {
 const m=JSON.parse(line);
 if(m.method==='initialize')reply({id:m.id,result:{}});
 if(m.method==='config/read')reply({id:m.id,result:{config:{},layers:[{disabledReason:'Untrusted project',config:{mcp_servers:{cutroom_studio:{tools:process.argv[2]==='prompt'?{source_write:{approval_mode:'prompt'}}:{}}}}}]}});
 if(m.method==='thread/start')reply({id:m.id,result:{thread:{id:'thread'}}});
 if(m.method==='turn/start'){reply({id:m.id,result:{turn:{id:'turn'}}});next();}
 if(!m.method && m.result?.action)next();
}
`,
  );
  for (const prompt of [false, true]) {
    const client = new CodexClient({
      executable: process.execPath,
      args: [script, prompt ? "prompt" : "default"],
    });
    let always = false;
    const requests: AgentRequest[] = [];
    const runtime = new CodexRuntime(client, {
      cwd: directory,
      agentToken: "token",
      emit() {},
      allowCutroomEdits: () => always,
      request: async (request) => {
        requests.push(request);
        if (request.tool === "mcp__cutroom_studio__timeline_edit")
          always = true;
        return {
          requestId: request.id,
          decision: "allow",
          alwaysAllowCutroomEdits: request.canAllowCutroomEdits,
        };
      },
    });
    try {
      await runtime.send({ text: "Edit", skills: [], attachments: [] });
      // No project names are available here, so the edit is unnamed rather than shown by id.
      expect(requests[0]).toMatchObject({
        title: "Edit 3 clips?",
        detail: "3 changes",
      });
      expect(requests[0]?.canAllowCutroomEdits).toBe(true);
      if (prompt) {
        const source = requests.find(
          (request) => request.tool === "mcp__cutroom_studio__source_write",
        );
        expect(source?.title).toBe("Write index.html?");
        expect(source?.input).not.toHaveProperty("file_path");
      }
      for (const name of ["project_create", "project_import"])
        expect(
          requests.find(
            (request) => request.tool === `mcp__cutroom_studio__${name}`,
          )?.canAllowCutroomEdits,
        ).toBe(false);
      expect(
        requests.some(
          (request) => request.tool === "mcp__cutroom_studio__source_write",
        ),
      ).toBe(prompt);
      expect(
        requests.filter((request) => request.canAllowCutroomEdits),
      ).toHaveLength(1);
      expect(requests.map((request) => request.tool)).toContain(
        "mcp__other__timeline_edit",
      );
      expect(requests.map((request) => request.tool)).toContain(
        "mcpServer/elicitation/request",
      );
      expect(requests.map((request) => request.tool)).toContain(
        "mcp__cutroom_studio__unknown",
      );
    } finally {
      runtime.dispose();
      client.dispose();
    }
  }
});

test("revoke disposes every project session even if one native interrupt fails", async () => {
  const sessions: Array<{
    sends: number;
    disposed: boolean;
    release?: () => void;
  }> = [];
  const runtime: RuntimeFactory = {
    ...factory(async () => {}),
    create: () => {
      const state: (typeof sessions)[number] = { sends: 0, disposed: false };
      sessions.push(state);
      return {
        send: async () => {
          if (++state.sends === 1) return;
          await new Promise<void>((resolve) => {
            state.release = resolve;
          });
        },
        interrupt: async () => {
          throw new Error("Native interrupt failed");
        },
        dispose: () => {
          state.disposed = true;
          state.release?.();
        },
      };
    },
  };
  const { service, project, dataDir } = await setup(runtime);
  await service.setPermissions(project.id, true);
  const first = await service.create({
    projectId: project.id,
    provider: "codex",
  });
  const second = await service.create({
    projectId: project.id,
    provider: "claude",
  });
  for (const session of [first, second]) {
    await service.send(session.id, {
      text: "Prepare",
      skills: [],
      attachments: [],
    });
    await idle(service, session.id);
  }
  await service.send(first.id, {
    text: "Keep working",
    skills: [],
    attachments: [],
  });
  await idle(service, first.id, "running");
  expect(await service.setPermissions(project.id, false)).toEqual({
    alwaysAllowCutroomEdits: false,
  });
  expect(sessions.map((session) => session.disposed)).toEqual([true, true]);
  expect(service.get(first.id).status).toBe("idle");
  expect(
    JSON.parse(await readFile(join(dataDir, "agents.json"), "utf8"))
      .cutroomEdits[project.id],
  ).toBe(false);
});
