import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ElementStyleEditSchema } from "../../shared/timeline/elementStyle";
import {
  LayerTextQuerySchema,
  LayerTextSnapshotSchema,
  LayerTextUpdateSchema,
} from "../../shared/layerText";

/**
 * The look as a client is shown it: its fields by name. In full they take the tool's input past the
 * 5,000 bytes at which Codex drops nested fields.
 */
const styleInput = ElementStyleEditSchema.meta({
  type: "object",
  properties: undefined,
  additionalProperties: undefined,
  description: `The part's look, with the fields of setClip.style, which timeline_commands gives for setClip: ${Object.keys(ElementStyleEditSchema.shape).join(", ")}. null puts a field back to the composition's styles`,
});

export function registerLayerTextTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<CallToolResult>,
) {
  const projectId = z.string().describe("Project ID returned by projects_list");
  const path = (id: string) => `/projects/${encodeURIComponent(id)}/layer-text`;
  const outputSchema = { result: LayerTextSnapshotSchema };
  server.registerTool(
    "layer_text_list",
    {
      description:
        "List what is inside one timed graphic, or, without clipId, the elements of a scene or timeline outside its clips, and the exact version required by layer_text_update. parts holds every element in source order with its words and look, and layers only the text ones with an authored ID. reason says why words can only change in Source, and scripted names the look fields a script sets. Use the HTML composition that holds them.",
      inputSchema: LayerTextQuerySchema.extend({ projectId }),
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, composition, clipId }) =>
      request(
        `${path(projectId)}?${new URLSearchParams({ composition, ...(clipId && { clipId }) })}`,
      ),
  );
  server.registerTool(
    "layer_text_update",
    {
      description:
        "Change one part of a timed graphic, or of a scene outside its clips, as one editor Undo step: its words (text), its look (style) or its opacity. Use a part's or layer's id as layerId, and expectedVersion, from layer_text_list, with the same clipId or none. The parent clip must be unlocked. Newlines become line breaks. Read again after a conflict.",
      inputSchema: LayerTextUpdateSchema.extend({
        projectId,
        style: styleInput.optional(),
      }),
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, ...input }) => request(path(projectId), "POST", input),
  );
}
