import { AGENT_HEADER } from "../../shared/review";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { formatValidationError } from "../../shared/validationError";
import {
  type AgentSession,
  agentPermissionsSchema,
  agentProviderSchema,
  agentResponseSchema,
  agentTurnSchema,
  configureAgentSessionSchema,
  createAgentSessionSchema,
  t3ThreadIdSchema,
} from "../../shared/agent";
import { HttpError } from "../../shared/errors";
import type { AgentService } from "./service";
import { nativeSessionInputSchema } from "./native-sessions";
import { NativeSessionConflict } from "./native-session-conflict";

// The editor already follows the transcript over its event stream.
function reply(
  c: Context,
  session: AgentSession & { queued?: boolean },
  status: 200 | 202 = 200,
) {
  if (c.req.header("Prefer") !== "return=minimal")
    return c.json(session, status);
  c.header("Preference-Applied", "return=minimal");
  return c.json({ id: session.id, queued: session.queued }, status);
}

export function createAgentRoutes(service: AgentService) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      c.req.header(AGENT_HEADER) !== undefined
    )
      throw new HttpError(
        409,
        "Only the owner can control agents and their permissions.",
      );
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof NativeSessionConflict)
      return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof HttpError) {
      const message = error.message.replace(
        "A conversation in this project is already working.",
        "Another chat in this project is already working.",
      );
      return c.json({ error: message }, error.status);
    }
    if (error instanceof z.ZodError)
      return c.json({ error: formatValidationError(error) }, 400);
    if (error instanceof SyntaxError)
      return c.json({ error: "The request body is not valid JSON." }, 400);
    console.error("Agent request failed:", error);
    return c.json({ error: error.message }, 500);
  });

  app.get("/projects/:id/agent-permissions", async (c) =>
    c.json(await service.permissions(c.req.param("id"))),
  );
  app.patch("/projects/:id/agent-permissions", async (c) => {
    const input = agentPermissionsSchema.parse(await c.req.json());
    return c.json(
      await service.setPermissions(
        c.req.param("id"),
        input.alwaysAllowCutroomEdits,
      ),
    );
  });
  app.get("/agents/capabilities", async (c) => {
    const provider = agentProviderSchema.parse(c.req.query("provider"));
    const projectId = z.string().min(1).parse(c.req.query("projectId"));
    return c.json(
      await service.capabilities(
        provider,
        projectId,
        c.req.query("refresh") === "true",
      ),
    );
  });
  app.get("/projects/:id/native-sessions", async (c) =>
    c.json(await service.listNativeSessions(c.req.param("id"))),
  );
  app.post("/projects/:id/native-sessions/:mode", async (c) => {
    const mode = z.enum(["continue", "branch"]).parse(c.req.param("mode"));
    const input = nativeSessionInputSchema.parse(await c.req.json());
    return c.json(
      await service.openNativeSession(c.req.param("id"), input, mode),
      201,
    );
  });
  app.get("/projects/:id/t3-threads", async (c) =>
    c.json(await service.listT3Threads(c.req.param("id"))),
  );
  app.post("/projects/:id/t3-threads/link", async (c) => {
    const { threadId } = z
      .object({ threadId: t3ThreadIdSchema })
      .parse(await c.req.json());
    return c.json(await service.linkT3Thread(c.req.param("id"), threadId), 201);
  });
  app.get("/agents/sessions", (c) =>
    c.json({ sessions: service.list(c.req.query("projectId")) }),
  );
  app.post("/agents/sessions", async (c) =>
    c.json(
      await service.create(createAgentSessionSchema.parse(await c.req.json())),
      201,
    ),
  );
  app.get("/agents/sessions/:id", (c) =>
    c.json(service.get(c.req.param("id"))),
  );
  app.patch("/agents/sessions/:id", async (c) =>
    c.json(
      await service.configure(
        c.req.param("id"),
        configureAgentSessionSchema.parse(await c.req.json()),
      ),
    ),
  );
  app.delete("/agents/sessions/:id", async (c) => {
    await service.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });
  app.post("/agents/sessions/:id/turns", async (c) =>
    reply(
      c,
      await service.send(
        c.req.param("id"),
        agentTurnSchema.parse(await c.req.json()),
      ),
      202,
    ),
  );
  app.post("/agents/sessions/:id/interrupt", async (c) =>
    reply(c, await service.interrupt(c.req.param("id"))),
  );
  app.post("/agents/sessions/:id/follow-ups", async (c) =>
    reply(
      c,
      await service.queueFollowUp(
        c.req.param("id"),
        agentTurnSchema.parse(await c.req.json()),
      ),
      202,
    ),
  );
  app.post("/agents/sessions/:id/follow-ups/resume", async (c) =>
    reply(c, await service.resumeFollowUps(c.req.param("id")), 202),
  );
  app.delete("/agents/sessions/:id/follow-ups/:followUpId", async (c) =>
    reply(
      c,
      await service.removeFollowUp(
        c.req.param("id"),
        c.req.param("followUpId"),
      ),
    ),
  );
  app.post("/agents/sessions/:id/responses", async (c) =>
    reply(
      c,
      await service.respond(
        c.req.param("id"),
        agentResponseSchema.parse(await c.req.json()),
      ),
    ),
  );
  app.get("/agents/sessions/:id/events", (c) => {
    const id = c.req.param("id");
    service.get(id);
    return streamSSE(c, async (stream) => {
      let writing = Promise.resolve();
      let stop: (() => void) | undefined;
      const ended = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const unsubscribe = service.subscribe(
        id,
        (envelope) => {
          const data = JSON.stringify(envelope);
          writing = writing
            .then(() => stream.writeSSE({ id: String(envelope.seq), data }))
            .catch(() => {
              stop?.();
            });
        },
        () => stop?.(),
      );
      const ping = setInterval(() => {
        writing = writing
          .then(() => stream.writeSSE({ event: "ping", data: "" }))
          .catch(() => {
            stop?.();
          });
      }, 20_000);
      stream.onAbort(() => stop?.());
      await ended;
      clearInterval(ping);
      unsubscribe();
      await writing;
    });
  });
  return app;
}
