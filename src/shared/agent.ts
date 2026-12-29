import { z } from "zod";

/**
 * Header Cutroom's MCP bridge adds to every request it forwards. A native agent's bridge
 * sends the server's agent token. Outside clients send a per-session credential.
 * Older bridges send `external`. The Review panel sends no header.
 */
export const AGENT_HEADER = "x-cutroom-agent";
export const AGENT_NAME_HEADER = "x-cutroom-agent-name";
export const AgentNameSchema = z.string().trim().min(1).max(200);

export const agentProviderSchema = z.enum(["codex", "claude"]);
export type AgentProvider = z.infer<typeof agentProviderSchema>;

export const agentSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string().optional(),
  scope: z.string().optional(),
  enabled: z.boolean().default(true),
});
export type AgentSkill = z.infer<typeof agentSkillSchema>;

export const agentModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  efforts: z.array(z.string()).default([]),
  defaultEffort: z.string().optional(),
});
export type AgentModel = z.infer<typeof agentModelSchema>;

export const agentCapabilitiesSchema = z.object({
  provider: agentProviderSchema,
  available: z.boolean(),
  version: z.string().optional(),
  skills: z.array(agentSkillSchema),
  models: z.array(agentModelSchema),
  mcpServers: z
    .array(z.object({ name: z.string(), status: z.string() }))
    .default([]),
  error: z.string().optional(),
  /** The agent's own output about `error`, shown only when asked for. */
  detail: z.string().optional(),
});
export type AgentCapabilities = z.infer<typeof agentCapabilitiesSchema>;

export const agentAttachmentSchema = z.object({
  path: z.string().min(1),
  mimeType: z.string().optional(),
});
export type AgentAttachment = z.infer<typeof agentAttachmentSchema>;

export const agentMessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant", "tool", "system"]),
  text: z.string(),
  createdAt: z.string(),
  /** When a message that streamed or a step that ran ended. */
  completedAt: z.string().optional(),
  status: z.enum(["streaming", "complete", "failed"]).default("complete"),
  attachments: z.array(agentAttachmentSchema).optional(),
  tool: z.string().optional(),
  /** The result replaces the input, so keep whether audio_loudness measured or changed levels. */
  loudnessAction: z.enum(["mix", "export", "normalize", "even"]).optional(),
  /** What a tool call acted on, such as a file path or command, kept after its result arrives. */
  target: z.string().optional(),
  /** What a finished edit did, in the editor's words; it replaces the verb and target. */
  summary: z.string().optional(),
  /** An agent's own output about a failure, shown only when asked for. */
  detail: z.string().optional(),
});
export type AgentMessage = z.infer<typeof agentMessageSchema>;

const targetKeys = [
  "file_path",
  "notebook_path",
  "path",
  "mediaPath",
  "sourceFile",
  "composition",
  "compositionPath",
  "elementId",
  "transcriptId",
  "annotationId",
  "command",
  "pattern",
  "url",
  "query",
  "description",
] as const;

/**
 * The first line of the input field that names what a tool call acts on, with paths inside
 * the project written relative to it: `/home/me/cut/index.html` reads as `index.html`.
 */
export function toolTarget(
  input: unknown,
  project: string,
): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const root = project.replace(/\/+$/, "");
  for (const key of targetKeys) {
    const value: unknown = Reflect.get(input, key);
    if (typeof value !== "string" || !value.trim()) continue;
    const line = value.trim().split("\n", 1)[0] ?? "";
    return line === root ? "." : line.replaceAll(`${root}/`, "");
  }
  return undefined;
}

export const agentQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  options: z.array(z.string()).default([]),
  multiple: z.boolean().default(false),
});
export type AgentQuestion = z.infer<typeof agentQuestionSchema>;

export const agentRequestSchema = z.object({
  id: z.string(),
  kind: z.enum(["approval", "question"]),
  /** The request as a short question, naming what it acts on the way the editor does. */
  title: z.string(),
  /** Extra detail for the approval prompt, such as how many changes an edit makes. */
  detail: z.string().optional(),
  /** The tool's own identifier. Shown only with the raw request, never in the question. */
  tool: z.string(),
  input: z.record(z.string(), z.unknown()),
  /** What the tool would act on, relative to the project, as on tool rows. */
  target: z.string().optional(),
  questions: z.array(agentQuestionSchema).optional(),
  canAllowCutroomEdits: z.boolean().optional(),
});
export type AgentRequest = z.infer<typeof agentRequestSchema>;

export const agentStatusSchema = z.enum([
  "idle",
  "running",
  "waiting",
  "error",
]);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const AGENT_CONTEXT_LIMIT = 100_000;
export const AGENT_ATTACHMENT_LIMIT = 30;

export const agentTurnSchema = z
  .object({
    text: z.string().max(200_000),
    skills: z
      .array(z.object({ name: z.string().min(1), path: z.string().optional() }))
      .max(30)
      .default([]),
    attachments: z
      .array(agentAttachmentSchema)
      .max(AGENT_ATTACHMENT_LIMIT)
      .default([]),
    context: z.string().max(AGENT_CONTEXT_LIMIT).optional(),
  })
  .refine(
    (value) => value.text.trim().length > 0 || value.attachments.length > 0,
    "Write a message or attach a file.",
  );
export type AgentTurn = z.infer<typeof agentTurnSchema>;

const queuedTurnsSchema = z.array(
  z.object({
    id: z.string(),
    turn: agentTurnSchema,
    /** Resolve the same notes again after Stop or a failed run, using their current frames. */
    reviewNoteIds: z.array(z.string()).optional(),
  }),
);

export const t3ThreadIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/, "Paste a T3 Code thread ID.");

export const agentSessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  provider: agentProviderSchema,
  title: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  nativeSessionId: z.string().optional(),
  nativeImport: z
    .object({
      mode: z.enum(["continue", "branch"]),
      omittedMessages: z.number().int().nonnegative(),
      lastOwnWrite: z.number().optional(),
    })
    .optional(),
  t3Thread: z.object({ threadId: t3ThreadIdSchema }).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  status: agentStatusSchema,
  messages: z.array(agentMessageSchema),
  pendingRequest: agentRequestSchema.optional(),
  queuedTurns: queuedTurnsSchema.optional(),
  runningFollowUpId: z.string().optional(),
});
export type AgentSession = z.infer<typeof agentSessionSchema>;
export const agentSessionSummarySchema = agentSessionSchema.omit({
  messages: true,
  pendingRequest: true,
  queuedTurns: true,
  runningFollowUpId: true,
});
export type AgentSessionSummary = z.infer<typeof agentSessionSummarySchema>;

export const agentChatTitleLimit = 160;
const agentChatTitleSchema = z.string().trim().min(1).max(agentChatTitleLimit);

export const createAgentSessionSchema = z.object({
  projectId: z.string().min(1),
  provider: agentProviderSchema,
  model: z.string().min(1).nullable().optional(),
  effort: z.string().min(1).nullable().optional(),
  title: agentChatTitleSchema.optional(),
});
export type CreateAgentSession = z.infer<typeof createAgentSessionSchema>;

export const configureAgentSessionSchema = z.object({
  title: agentChatTitleSchema.optional(),
  model: z.string().trim().min(1).nullable().optional(),
  effort: z.string().min(1).nullable().optional(),
});
export type ConfigureAgentSession = z.infer<typeof configureAgentSessionSchema>;

export const agentPermissionsSchema = z.object({
  alwaysAllowCutroomEdits: z.boolean(),
});

export const agentResponseSchema = z.object({
  requestId: z.string().min(1),
  decision: z.enum(["allow", "deny"]),
  alwaysAllowCutroomEdits: z.boolean().optional(),
  answers: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
});
export type AgentResponse = z.infer<typeof agentResponseSchema>;

export const agentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), session: agentSessionSchema }),
  z.object({ type: z.literal("message"), message: agentMessageSchema }),
  z.object({
    type: z.literal("delta"),
    messageId: z.string(),
    text: z.string(),
  }),
  z.object({ type: z.literal("status"), status: agentStatusSchema }),
  z.object({
    type: z.literal("turn-queue"),
    turns: queuedTurnsSchema,
    runningId: z.string().optional(),
  }),
  z.object({ type: z.literal("request"), request: agentRequestSchema }),
  z.object({ type: z.literal("request-resolved"), requestId: z.string() }),
  z.object({ type: z.literal("native-session"), nativeSessionId: z.string() }),
  z.object({
    type: z.literal("capabilities"),
    capabilities: agentCapabilitiesSchema,
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    detail: z.string().optional(),
    code: z.literal("native_session_conflict").optional(),
  }),
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;
export const agentEventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  event: agentEventSchema,
});
export type AgentEventEnvelope = z.infer<typeof agentEventEnvelopeSchema>;
