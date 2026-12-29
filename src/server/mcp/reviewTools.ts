import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ReviewAddSchema,
  ReviewReorderSchema,
  reviewActions,
} from "../../shared/review";

type LocalRequest = (
  path: string,
  method?: string,
  body?: unknown,
) => Promise<CallToolResult>;

const project = {
  projectId: z.string().describe("Project ID from the review digest"),
};
const note = { ...project, noteId: z.string().describe("Review note ID") };
const annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

/**
 * The review queue over MCP. Any client works the queue. An outside client may also act for
 * a user (recorded as an outside agent); Cutroom's own agent may not judge its own work.
 */
export function registerReviewTools(
  server: Pick<McpServer, "registerTool">,
  request: LocalRequest,
) {
  const id = encodeURIComponent;
  const act = (projectId: string, noteId: string, action: object) =>
    request(
      `/projects/${id(projectId)}/review/${id(noteId)}/agent`,
      "POST",
      action,
    );
  server.registerTool(
    "review_list",
    {
      description:
        "Read every review note in the owner's order with its status, the owner's added instructions, geometry, and current timeline time. If footageRemoved is true, time points to the join where the footage was cut.",
      inputSchema: project,
      annotations: { ...annotations, readOnlyHint: true },
    },
    (input) => request(`/projects/${id(input.projectId)}/review`),
  );
  server.registerTool(
    "review_add",
    {
      description:
        "Add a queued request, such as the replacement for a withdrawn note.",
      inputSchema: ReviewAddSchema.extend(project),
      annotations,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/review`, "POST", input),
  );
  server.registerTool(
    "review_claim",
    {
      description:
        "Claim a new or queued note. For a blocked note, pass the owner's answer to save it and resume. Only this session's edits attach to the claim. Other sessions cannot block or complete it. To take over a stopped session's claim, have the owner or an outside client release it first.",
      inputSchema: reviewActions.claim.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, ...input }) =>
      act(projectId, noteId, { type: "claim", ...input }),
  );
  server.registerTool(
    "review_complete",
    {
      description:
        "Mark a note done with a short explanation. Defaults to the latest active edit linked to this note, or the latest project entry for unlinked work. The owner then accepts or rejects it.",
      inputSchema: reviewActions.complete.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, ...input }) =>
      act(projectId, noteId, { type: "complete", ...input }),
  );
  server.registerTool(
    "review_block",
    {
      description:
        "Pause a note until the owner answers a question. Their reply returns it to the queue.",
      inputSchema: reviewActions.block.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, question }) =>
      act(projectId, noteId, { type: "block", question }),
  );
  server.registerTool(
    "review_withdraw",
    {
      description:
        "Withdraw a note, including a finished one, that the owner's newer message cancels or replaces, with the reason shown to them. The owner can restore it.",
      inputSchema: reviewActions.withdraw.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, ...input }) =>
      act(projectId, noteId, { type: "withdraw", ...input }),
  );
  server.registerTool(
    "review_reorder",
    {
      description:
        "Reorder an unfinished note before another, or at the end when beforeId is null. Only an outside client acting for the owner may reorder; Cutroom's own agent is refused.",
      inputSchema: ReviewReorderSchema.extend(project),
      annotations,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/review/order`, "PATCH", input),
  );
  const delegate =
    " For an outside client acting for the owner; Cutroom's own agent is refused.";
  server.registerTool(
    "review_accept",
    {
      description: `Accept a done note.${delegate}`,
      inputSchema: note,
      annotations,
    },
    ({ projectId, noteId }) => act(projectId, noteId, { type: "accept" }),
  );
  server.registerTool(
    "review_accept_all",
    {
      description: `Clear agent edit marks in a composition, or in the whole project when composition is omitted. The edits are already applied. Keeps review note statuses and undo history. Returns the number of marks cleared.${delegate}`,
      inputSchema: {
        ...project,
        composition: z
          .string()
          .min(1)
          .optional()
          .describe("HTML path. Omit for the whole project."),
      },
      annotations,
    },
    ({ projectId, composition }) =>
      request(
        `/projects/${id(projectId)}/review/changes/accept-all`,
        "POST",
        composition === undefined
          ? { scope: "project" }
          : { scope: "composition", composition },
      ),
  );
  server.registerTool(
    "review_send_back",
    {
      description: `Return a done note to the queue with what still needs to change.${delegate}`,
      inputSchema: reviewActions.reject.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, ...input }) =>
      act(projectId, noteId, { type: "reject", ...input }),
  );
  server.registerTool(
    "review_reply",
    {
      description: `Answer a blocked note's question and return it to the queue.${delegate}`,
      inputSchema: reviewActions.reply.omit({ type: true }).extend(note),
      annotations,
    },
    ({ projectId, noteId, ...input }) =>
      act(projectId, noteId, { type: "reply", ...input }),
  );
  server.registerTool(
    "review_restore",
    {
      description: `Return a withdrawn note to the queue. Its content must match what was sent.${delegate}`,
      inputSchema: note,
      annotations,
    },
    ({ projectId, noteId }) => act(projectId, noteId, { type: "restore" }),
  );
  server.registerTool(
    "review_release",
    {
      description:
        "Return your claim to the queue. An outside client can also release a stopped session's claim for the owner.",
      inputSchema: note,
      annotations,
    },
    ({ projectId, noteId }) => act(projectId, noteId, { type: "release" }),
  );
}
