import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BeatsEditSchema } from "../../shared/timeline/beats";

export function registerBeatTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<CallToolResult>,
) {
  const input = {
    projectId: z.string().describe("Project ID returned by projects_list"),
    composition: z
      .string()
      .default("index.html")
      .describe("The timeline's path in the project"),
  };
  const path = (projectId: string, composition: string, clipId?: string) =>
    `/projects/${encodeURIComponent(projectId)}/beats${clipId === undefined ? "" : `/${encodeURIComponent(clipId)}`}?composition=${encodeURIComponent(composition)}`;
  server.registerTool(
    "beats_read",
    {
      description:
        "Read the beats of the music a clip plays, as the timeline frames nearest them, for cutting and placing clips on the beat. Follows the clip's trim, position and speed. frames is empty until beats_edit finds or adds some; count is the beats in the whole file.",
      inputSchema: { ...input, clipId: BeatsEditSchema.shape.clipId },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, composition, clipId }) =>
      request(path(projectId, composition, clipId)),
  );
  server.registerTool(
    "beats_edit",
    {
      description:
        "Find the beats in the music a clip plays, or add, remove or clear them, as one undo step. find listens to the whole file, up to 30 minutes, and replaces the beats it had; bpm is its tempo, and steady false means the tempo is a guess to check. It is refused when the sound has no steady beat. add and remove take timeline frames inside the clip. Beats are kept with the media file in HyperFrames' beats/<media path>.json, so every clip playing that file shows them and clips snap to them. Returns the clip's beats as timeline frames.",
      inputSchema: { ...input, ...BeatsEditSchema.shape },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, composition, ...body }) =>
      request(path(projectId, composition), "POST", body),
  );
}
