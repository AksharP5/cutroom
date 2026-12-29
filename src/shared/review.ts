import { z } from "zod";
import { AnnotationSchema } from "./project";
import type { Annotation } from "./project";
import { HttpError } from "./errors";
export { AGENT_HEADER, AGENT_NAME_HEADER, AgentNameSchema } from "./agent";

const text = z.string().trim().min(1).max(4_000);
const updatedAt = z.string();
/** A person in Review, an agent in a Cutroom run, or an outside MCP client. */
const by = z.enum(["human", "agent", "external"]);

/** Outside project history and the preview watcher, so status changes are never undone. */
export const REVIEW_STATE_PATH = ".cutroom/review.json";
/** Which clips agent edits changed, kept apart so builds that predate it still read review.json. */
export const REVIEW_LEDGER_PATH = ".cutroom/review-ledger.json";

export const reviewReplyGuidance =
  "Mention review notes when this turn changed one, when the user explicitly asks about review notes, or when needed to explain a blocker. Describe changes briefly. Otherwise do not recap untouched notes or say that they remain queued.";

/**
 * One review note's lifecycle. A note stays in the queue until an explicit
 * transition finishes it; nothing moves it implicitly.
 */
export const ReviewSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("open"), updatedAt }),
  z.object({ status: z.literal("queued"), updatedAt }),
  z.object({ status: z.literal("working"), updatedAt, turnId: z.string() }),
  z.object({
    status: z.literal("done"),
    updatedAt,
    note: text,
    revision: z.string().nullable(),
  }),
  z.object({
    status: z.literal("accepted"),
    updatedAt,
    note: text.optional(),
    by,
  }),
  z.object({ status: z.literal("blocked"), updatedAt, question: text }),
  z.object({
    status: z.literal("withdrawn"),
    updatedAt,
    reason: text,
    by,
    messageId: z.string().optional(),
    replacedBy: z.string().optional(),
  }),
]);
export type Review = z.infer<typeof ReviewSchema>;
export type ReviewStatus = Review["status"];

/**
 * What the reviewer requested after the note was written: a reply or send-back in Review,
 * or a chat answer the agent recorded when it resumed a blocked note. Kept through every
 * status change.
 */
export const InstructionSchema = z.object({
  text,
  at: z.string(),
  source: z.enum(["review", "chat"]),
  by,
  messageId: z.string().optional(),
});
export const ReviewStateSchema = z.object({
  review: ReviewSchema,
  instructions: z.array(InstructionSchema),
});
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/**
 * The run an agent acts in: a message sent in Cutroom, identified by the token its
 * conversation's MCP bridge carries, or an outside MCP client.
 */
export type ReviewTurn =
  | { kind: "message"; id: string; token: string; name?: string }
  | { kind: "external"; id: string; name?: string };
export type ReviewActor =
  { kind: "human" } | { kind: "agent"; turn: ReviewTurn };

export const reviewActions = {
  send: z.object({ type: z.literal("send") }),
  claim: z.object({
    type: z.literal("claim"),
    answer: text
      .optional()
      .describe(
        "Required for a blocked note: the owner's answer from their message, as you read it",
      ),
  }),
  complete: z.object({
    type: z.literal("complete"),
    note: text.describe("What changed, in one or two sentences"),
    revision: z
      .string()
      .optional()
      .describe(
        "History entry ID for the change. Defaults to the latest active edit linked to this note, or the latest project entry for unlinked work.",
      ),
  }),
  block: z.object({
    type: z.literal("block"),
    question: text.describe("What the owner must answer before you continue"),
  }),
  release: z.object({ type: z.literal("release") }),
  withdraw: z.object({
    type: z.literal("withdraw"),
    reason: text.describe("Why this request no longer applies"),
    replacedBy: z
      .string()
      .optional()
      .describe("ID of the note that replaces this one"),
  }),
  accept: z.object({ type: z.literal("accept") }),
  reject: z.object({ type: z.literal("reject"), note: text }),
  reply: z.object({ type: z.literal("reply"), note: text }),
  restore: z.object({ type: z.literal("restore") }),
};
export const ReviewActionSchema = z.discriminatedUnion("type", [
  reviewActions.send,
  reviewActions.claim,
  reviewActions.complete,
  reviewActions.block,
  reviewActions.release,
  reviewActions.withdraw,
  reviewActions.accept,
  reviewActions.reject,
  reviewActions.reply,
  reviewActions.restore,
]);
export const HumanReviewActionSchema = z
  .discriminatedUnion("type", [
    reviewActions.accept,
    reviewActions.reject,
    reviewActions.reply,
    reviewActions.restore,
    reviewActions.release,
    reviewActions.withdraw.omit({ replacedBy: true }),
  ])
  .and(z.object({ expectedReview: ReviewSchema.optional() }));
/** Everything an MCP client may ask for; the transition table decides what its role allows. */
export const AgentReviewActionSchema = z.discriminatedUnion("type", [
  reviewActions.claim,
  reviewActions.complete,
  reviewActions.block,
  reviewActions.withdraw,
  reviewActions.accept,
  reviewActions.reject,
  reviewActions.reply,
  reviewActions.restore,
  reviewActions.release,
]);
export type ReviewAction = z.infer<typeof ReviewActionSchema>;

/** Statuses the agent still has to act on or that still need review. */
export const unfinishedStatuses = [
  "open",
  "queued",
  "working",
  "blocked",
  "done",
] as const satisfies readonly ReviewStatus[];

/**
 * While its note is in one of these, a pass the agent made for the note waits as that note. Once
 * the note is withdrawn, rejected or accepted, a pass still pending is listed on its own.
 */
export const passHoldingStatuses = [
  "queued",
  "working",
  "blocked",
  "done",
] as const satisfies readonly ReviewStatus[];

type Role = z.infer<typeof by>;
type Rule = { readonly [R in Role]?: readonly ReviewStatus[] };
const claimable = ["open", "queued", "blocked"] as const;
const completable = ["open", "queued", "working", "blocked"] as const;
const blockable = ["queued", "working"] as const;

/**
 * Which states each role may leave through each action. Anything absent is refused.
 * An outside MCP client works the queue and may also review work; Cutroom's own
 * agent may not accept, send back, answer, or restore its own work.
 */
const transitions = {
  send: { human: ["open"] },
  claim: { agent: claimable, external: claimable },
  complete: { agent: completable, external: completable },
  block: { agent: blockable, external: blockable },
  release: { human: ["working"], agent: ["working"], external: ["working"] },
  withdraw: {
    human: unfinishedStatuses,
    agent: ["queued", "working", "blocked", "done"],
    external: unfinishedStatuses,
  },
  accept: { human: ["done"], external: ["done"] },
  reject: { human: ["done"], external: ["done"] },
  reply: { human: ["blocked"], external: ["blocked"] },
  restore: { human: ["withdrawn"], external: ["withdrawn"] },
} as const satisfies Record<ReviewAction["type"], Rule>;

export function transition(
  { review, instructions }: ReviewState,
  next: ReviewAction,
  actor: ReviewActor,
  now = new Date().toISOString(),
): ReviewState {
  const turn = actor.kind === "agent" ? actor.turn : undefined;
  const role: Role = !turn
    ? "human"
    : turn.kind === "external"
      ? "external"
      : "agent";
  const rule: Rule = transitions[next.type];
  if (!rule[role]?.includes(review.status))
    throw new HttpError(
      409,
      `The ${role === "external" ? "outside agent" : role} cannot ${next.type} a note that is ${review.status}.`,
    );
  if (
    review.status === "working" &&
    turn &&
    review.turnId !== turn.id &&
    (next.type === "complete" ||
      next.type === "block" ||
      (next.type === "release" && turn.kind === "message"))
  )
    throw new HttpError(
      409,
      "Another session is working on this note. Wait for it to finish or have the owner return it to the queue.",
    );
  const messageId = turn?.kind === "message" ? turn.id : undefined;
  const to = (review: Review): ReviewState => ({ review, instructions });
  switch (next.type) {
    case "send":
    case "release":
    case "restore":
      return to({ status: "queued", updatedAt: now });
    case "reject":
    case "reply":
      return {
        review: { status: "queued", updatedAt: now },
        instructions: [
          ...instructions,
          { text: next.note, at: now, source: "review", by: role },
        ],
      };
    case "claim": {
      if (!turn) throw new HttpError(409, "Only an agent can claim a note.");
      const working: Review = {
        status: "working",
        updatedAt: now,
        turnId: turn.id,
      };
      if (review.status !== "blocked") return to(working);
      // The user answered in chat; keep that answer with the note so it is never lost.
      if (!next.answer)
        throw new HttpError(
          409,
          "Pass the owner's answer to claim a blocked note.",
        );
      return {
        review: working,
        instructions: [
          ...instructions,
          {
            text: next.answer,
            at: now,
            source: "chat",
            by: role,
            ...(messageId && { messageId }),
          },
        ],
      };
    }
    case "complete":
      return to({
        status: "done",
        updatedAt: now,
        note: next.note,
        revision: next.revision ?? null,
      });
    case "block":
      return to({ status: "blocked", updatedAt: now, question: next.question });
    case "accept":
      return to({
        status: "accepted",
        updatedAt: now,
        by: role,
        ...(review.status === "done" && { note: review.note }),
      });
    case "withdraw":
      return to({
        status: "withdrawn",
        updatedAt: now,
        reason: next.reason,
        by: role,
        ...(messageId && { messageId }),
        ...(next.replacedBy && { replacedBy: next.replacedBy }),
      });
  }
}

/** Notes saved before review state moved out of `cutroom.json` keep their meaning. */
export function migrateLegacyStatus(
  status: Annotation["status"],
  updatedAt: string,
): Review {
  if (status === "sent") return { status: "queued", updatedAt };
  if (status === "resolved")
    return { status: "accepted", updatedAt, by: "human" };
  return { status: "open", updatedAt };
}

export const NoteContentSchema = AnnotationSchema.omit({
  status: true,
  position: true,
});
export const ReviewItemSchema = NoteContentSchema.extend({
  ...ReviewStateSchema.shape,
  footageRemoved: z.literal(true).optional(),
});
export type ReviewItem = z.infer<typeof ReviewItemSchema>;

export const ReviewReorderSchema = z.object({
  noteId: z.string().min(1),
  beforeId: z.string().min(1).nullable(),
});

export const ReviewAddSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  time: z.number().finite().nonnegative().default(0),
  compositionPath: z.string().default("index.html"),
  elementId: z.string().max(200).optional(),
});
export const NotebookSchema = z.object({
  items: z.array(ReviewItemSchema),
  /** Set when `.cutroom/review.json` cannot be read; transcripts still load. */
  reviewError: z.string().optional(),
  transcriptVersion: z.string(),
});
export type Notebook = z.infer<typeof NotebookSchema>;

export const ReviewAcceptAllSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("project") }),
  z.object({ scope: z.literal("composition"), composition: z.string().min(1) }),
]);
