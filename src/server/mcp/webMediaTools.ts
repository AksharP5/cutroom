import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { WebMediaDownloadSchema } from "../../shared/webMedia";

export function registerWebMediaTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<CallToolResult>,
) {
  const projectId = z.string().describe("Project ID returned by projects_list");
  const path = (id: string) => `/projects/${encodeURIComponent(id)}/media/web`;
  server.registerTool(
    "web_media_list",
    {
      description:
        "List the video, audio, images, fonts and stylesheets a project loads from web addresses, which the preview and timeline_view never fetch and so leave out. Google Fonts text families are not listed, because Cutroom embeds them itself. Each file has its url, how many times the project uses it, inScript when a script names it, and problem: why its last download failed, or, with blocked true, why Cutroom never downloads it. scripts lists code from the web, which stays blocked. While a download runs, download counts files done and total and the bytes so far; error says why the last download changed nothing.",
      inputSchema: { projectId },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId: id }) => request(path(id)),
  );
  server.registerTool(
    "web_media_download",
    {
      description:
        "Download web files the project uses into assets/ and point every use at the local copies, in HTML, CSS, clip versions and addresses written whole in scripts, as one undo step. Files a stylesheet names come with it. Preview, timeline, sound and export then use the local files. Undo puts the web addresses back and leaves the files in Media. It fetches from the internet, so it always asks. Returns at once: poll web_media_list until download is null, and stay in the turn until then. Addresses that failed stay as they were and list their problem.",
      inputSchema: { projectId, ...WebMediaDownloadSchema.shape },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    ({ projectId: id, urls }) => request(path(id), "POST", { urls }),
  );
  server.registerTool(
    "web_media_cancel",
    {
      description:
        "Stop a running web_media_download. The project stays as it was.",
      inputSchema: { projectId },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId: id }) => request(path(id), "DELETE"),
  );
}
