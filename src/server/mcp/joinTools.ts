import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export function registerJoinTools(
  server: Pick<McpServer, "registerTool">,
  request: (path: string) => Promise<CallToolResult>,
) {
  server.registerTool(
    "timeline_joins",
    {
      description:
        "Measure how each join on the timeline sounds, without changing anything. A join is a cut between two heard clips on a track, or a clip's edge beside empty time; a razor point that plays straight on through its source counts as seamless and is not listed. For each join: frame, timecode, track, gapFrames (empty time between the clips), and for the clip ending (out) and the clip starting (in): levelDb, the source's peak in dBFS over the 40 ms of it nearest the edge, before clip volume and fades; word, the transcript word the edge passes through, with lostMs, how much of it that clip no longer plays; gapMs, the pause it keeps between the edge and its nearest word. silenceMs is the silence heard across the join. A source whose peaks are not built yet has levelDb null and says why in peaks; asking starts the build, so ask again shortly. Without a transcript, word and gapMs are null and the source is listed in untranscribed. The reply's summary counts every join in the range. joins lists only flagged ones (flags: word when an edge passes through a word, loud when a side is above -40 dBFS at the edge); all: true lists every join. Lists come 100 joins a page.",
      inputSchema: {
        projectId: z.string().describe("Project ID returned by projects_list"),
        composition: z
          .string()
          .default("index.html")
          .describe("Composition source path"),
        from: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("First frame of the range"),
        to: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Frame the range ends before"),
        all: z
          .boolean()
          .default(false)
          .describe("List every join, not only flagged ones"),
        page: z.number().int().min(1).default(1).describe("Page of the list"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, composition, from, to, all, page }) => {
      const query = new URLSearchParams({
        composition,
        all: String(all),
        page: String(page),
        ...(from !== undefined && { from: String(from) }),
        ...(to !== undefined && { to: String(to) }),
      });
      return request(
        `/projects/${encodeURIComponent(projectId)}/timeline/joins?${query}`,
      );
    },
  );
}
