import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { LibraryAddSchema, LibrarySearchSchema } from "../../shared/library";

export function registerLibraryTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<CallToolResult>,
) {
  const projectId = z.string().describe("Project ID returned by projects_list");
  const library = (id: string) => `/projects/${encodeURIComponent(id)}/library`;
  server.registerTool(
    "library_search",
    {
      description:
        "Search the HyperFrames library: blocks (scenes with their own length, such as lower thirds, transitions, title cards and charts) and components (effects and text treatments, 3 seconds once added unless they have their own length), from the HyperFrames release Cutroom pins. Returns name, title, kind, duration in frames at the timeline's rate (the length library_add places), category, description, tags, variables with defaults, and inProject. A transitions item plays over a cut: it also returns cutAt, the frame of it the cut belongs under, so place it at the cut's frame minus cutAt. A demos item plays scenes of its own over the picture, or draws nothing until code drives it, so never place one over a cut. Reads HyperFrames' public registry; nothing from the project is sent.",
      inputSchema: { projectId, ...LibrarySearchSchema.shape },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    ({ projectId: id, query, category, limit, composition }) => {
      const search = new URLSearchParams({
        ...(query !== undefined && { query }),
        ...(category !== undefined && { category }),
        ...(limit !== undefined && { limit: String(limit) }),
        ...(composition !== undefined && { composition }),
      });
      return request(`${library(id)}?${search}`);
    },
  );
  server.registerTool(
    "library_add",
    {
      description:
        "Add a HyperFrames library item to a timeline as a scene clip, as one undo step: copies its files into the project (compositions/ and its assets; unchanged files already there are reused, an edited copy of its scene is kept and the new one goes in as name-2.html), records its license and source in cutroom.json, places the clip and sets its variables. A scene's plain words, such as a lower third's name and role, become string variables named after their element ids (lt-name, lt-role), so each placement keeps its own words: pass them in `variables`, or read and set them later with variables_instance_read and variables_instance_set. By default (mode top) the clip goes over the picture, on the first free video track above `track` and any video or image showing there, or a new one at the top, and under captions showing there, so a lower third or title never cuts the footage under it; pass insert or overwrite to put it on `track` itself. Returns the clip id and the files added. Prefer this to copying registry HTML with source_write, so the license record and the undo step stay right.",
      inputSchema: { projectId, ...LibraryAddSchema.shape },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    ({ projectId: id, ...input }) => request(library(id), "POST", input),
  );
}
