import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { transcriptImported } from "./transcriptReply";
import { captionsEdited, captionsReply } from "./captionReply";
import {
  CaptionsEditSchema,
  CaptionsRangeSchema,
  SubtitleFormatSchema,
  SubtitleImportSchema,
} from "../../shared/captions";

export function registerCaptionTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
    options?: { reply?: (result: unknown) => unknown },
  ) => Promise<CallToolResult>,
) {
  const projectId = z.string().describe("Project ID returned by projects_list");
  const project = (id: string) => `/projects/${encodeURIComponent(id)}`;
  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
  const edit = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
  server.registerTool(
    "captions_list",
    {
      description:
        "List each transcript's captions: clip and file, style, font (null for the default), available fonts, cues in composition seconds, layout (bottom percentage, fontSize in pixels, textColor, highlightColor, wordsPerLine, hold and lines of word IDs), word corrections and transforms by ID. Without from or to, captions with more than 16 KB of lines, about seven minutes of speech, leave out cues and layout.lines and give lineCount and linesLeftOut instead; pass from and to for the lines of a stretch. stale means the captions no longer show the words in order where they play, or fit another picture size. handEdits lists what regenerating would replace: lines (breaks and timing) or styling. A layout you choose is not stale.",
      inputSchema: CaptionsRangeSchema.extend({ projectId }),
      annotations: readOnly,
    },
    ({ projectId: id, ...range }) => {
      const query = new URLSearchParams(
        Object.entries(range).map(([key, value]) => [key, String(value)]),
      );
      return request(`${project(id)}/captions?${query}`, "GET", undefined, {
        reply: (result) => captionsReply(result, range),
      });
    },
  );
  server.registerTool(
    "captions_edit",
    {
      description:
        "Edit a transcript's captions in one undo step. Every action takes transcriptId, from transcripts_list, and noteId, the claimed review note the edit addresses, required when several notes are claimed. generate writes compositions/captions.html and places one clip on the Captions track, or on a new one if it has no room. layout sets bottom (%), fontSize (px), textColor and highlightColor (#rrggbb), wordsPerLine (maximum for automatic lines only), hold until the next line, or splits and joins lines: send only the ones you change from layout.lines in captions_list, with their word IDs in order; null restores a field's automatic value. The layout follows cuts and timeline edits. font takes a family from fonts_list, or null for the default: Instrument Sans where the timeline declares it, otherwise Inter. transform moves, scales or rotates selected words; null resets them. Style, font and word changes keep timing and protect hand edits; correcting a name to fewer words than it was heard as lays the lines out again. Regenerating resets the clip's start and length to the speech but keeps the layout, corrections, style, font and look. If handEdits is not empty, generate requires replaceHandEdits: true to replace those edits.",
      inputSchema: { projectId, edit: CaptionsEditSchema },
      annotations: edit,
    },
    (input) =>
      request(`${project(input.projectId)}/captions`, "POST", input.edit, {
        reply: captionsEdited,
      }),
  );
  server.registerTool(
    "captions_export",
    {
      description:
        "Export a transcript's captions as SRT or WebVTT text, one cue per caption line, timed in the seconds of the composition the captions play in. Returns {format, filename, text}; save the text where the owner asks.",
      inputSchema: {
        projectId,
        transcriptId: z
          .string()
          .describe("Transcript ID from transcripts_list"),
        format: SubtitleFormatSchema,
      },
      annotations: readOnly,
    },
    (input) =>
      request(
        `${project(input.projectId)}/captions/${encodeURIComponent(input.transcriptId)}/export?format=${input.format}`,
      ),
  );
  server.registerTool(
    "subtitles_import",
    {
      description:
        "Attach an SRT or WebVTT file to a media file a timeline plays as its transcript, as transcript_import does for word timings, replacing the file's words when it has a script. Cue times are seconds into the media file. Each cue's words share its time by length, so script cuts and captions work at word level. Styling tags are dropped. Files are limited to 2 MB, 20,000 cues and 24 hours. Returns the transcript's id, word count and duration, `replaced`, `captionCorrectionsCleared`, and `captionHandEditsReplaced` when captions edited by hand were laid out again; read its words with transcripts_list.",
      inputSchema: SubtitleImportSchema.extend({ projectId }),
      annotations: edit,
    },
    ({ projectId: id, ...input }) =>
      request(
        `${project(id)}/transcripts/subtitles?detail=summary`,
        "POST",
        input,
        {
          reply: transcriptImported,
        },
      ),
  );
}
