import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { join } from "node:path";
import {
  ExportStartSchema,
  StillFrameRequestSchema,
} from "../../shared/export";

const DefaultsSchema = z.object({
  result: z.object({ directory: z.string(), filename: z.string() }),
});

export function registerExportTools(
  server: Pick<McpServer, "registerTool">,
  request: (
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<CallToolResult>,
) {
  const job = {
    jobId: z.string().describe("Job ID returned by export_start or the editor"),
  };
  const edit = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
  server.registerTool(
    "export_start",
    {
      description:
        'Start an MP4, MOV, WebM, GIF, WAV or DaVinci Resolve export and return a jobId to poll with export_status. With no range, exports use In to Out when both are marked, otherwise the whole timeline. On a timeline with scenes, set scene to "camera", "screen", "side" or "inset" for this video only. Omit it to keep the edit as cut. Instead of scene, pass angles: ["cut", "camera", "screen"] or any two of those to render in order from one snapshot. The filename sets the base name. For camera or screen, set includeOverlays: false for that recording alone with the original mix. WAV writes 48 kHz 24-bit stereo after Main. Set stems: true to also save separate dialogue, music and effects WAVs before Main and loudness. Resolve only exports the whole timeline: pass range: "timeline" when In and Out are both marked. It writes FCPXML, rendered ProRes layers, marker EDL, and Summary.txt. Set copyMedia to include copies. For Resolve, filename names the folder. For other formats the defaults are Standard quality, composition size and rate, and the next free project name in renders; maxBitrate caps an MP4 picture in Mbps; loudness -16 or -14 delivers the sound at that LUFS, and omitting it skips normalization regardless of the Export dialog setting. AAC exports can still lower peaks to prevent clipping. Set chapters: true or captions: "srt" to write files beside the video, timed from the start of the export. The reply and export_status list requested files in files, main output first. Explicit frame ranges are half-open. Choose an absolute existing directory. One active export per project. Other projects queue with their own job IDs (stage "Queued"). If the queued project changes, check it before starting a new export.',
      inputSchema: ExportStartSchema.safeExtend({ projectId: z.string() }),
      annotations: edit,
    },
    async ({ projectId, ...input }) => {
      const project = encodeURIComponent(projectId);
      if (
        input.filename &&
        !input.angles &&
        input.format !== "resolve" &&
        input.format !== "wav" &&
        !input.chapters &&
        !input.captions
      ) {
        // A taken name otherwise starts a job that only fails when it publishes.
        const query = new URLSearchParams({
          filename: input.filename,
          ...(input.directory && { directory: input.directory }),
        });
        const checked = await request(
          `/cutroom/projects/${project}/export-defaults?${query}`,
        );
        if (checked.isError) return checked;
        const { directory, filename } = DefaultsSchema.parse(
          checked.structuredContent,
        ).result;
        if (filename !== input.filename)
          return {
            content: [
              {
                type: "text",
                text: `${join(directory, input.filename)} already exists. Exports never overwrite a file; choose another filename, such as "${filename}".`,
              },
            ],
            isError: true,
          };
      }
      const path = `/projects/${project}/export`;
      return request(
        input.format === "resolve" ? `${path}?background=1` : path,
        "POST",
        input,
      );
    },
  );
  server.registerTool(
    "export_frame",
    {
      description:
        "Save a zero-based composition frame as a full-size PNG in .cutroom/renders using the editor's Save Frame capture. Omit composition for index.html. Returns the absolute path and filename. Captures saved source and declared defaults. Existing files are kept. A clip with its background removed shows its cutout, and the frame is refused until matte_status says the clip is ready.",
      inputSchema: StillFrameRequestSchema.extend({ projectId: z.string() }),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(
        `/projects/${encodeURIComponent(projectId)}/still`,
        "POST",
        input,
      ),
  );
  server.registerTool(
    "export_status",
    {
      description:
        "Poll the jobId from export_start for status, stage, progress from 0 to 100, failure cause, and final outputPath. Finished jobs are kept for five minutes; after that, find the file with export_list. Pass projectId instead for that project's latest export, running or finished in the last five minutes. For multiple angles, inspect angles for each status, outputPath, checks and any error. The job is complete if at least one angle succeeded, failed if none did. A completed Resolve job also returns result with its package files and notes. Video jobs include byte size and estimated time for stages with enough frames measured. A complete MP4, MOV or WebM is ready to open. While checks.status is checking, poll for file codec, dimensions, fps, frames vs expectedFrames, picture and sound start times in seconds and possible single-frame flashes at zero-based export frames including the range offset. A failed check leaves the export complete. For layered MP4 exports, notes count rendered and reused overlays, not cutouts composited directly. captureNotes lists stretches that need whole-frame capture. A finished export started with loudness returns loudness {lufs, truePeak, gainDb, limitedDb}: lufs and truePeak (dBTP) measured from the file, the gain applied to reach the target, and the most the -1.5 dBTP limiter lowered a peak, in dB.",
      inputSchema: {
        jobId: job.jobId.optional(),
        projectId: z.string().optional(),
      },
      annotations: { ...edit, readOnlyHint: true },
    },
    async ({ jobId, projectId }) => {
      if (jobId) return request(`/render/${encodeURIComponent(jobId)}`);
      if (projectId)
        return request(`/projects/${encodeURIComponent(projectId)}/export`);
      return {
        content: [{ type: "text", text: "Pass jobId or projectId." }],
        isError: true,
      };
    },
  );
  server.registerTool(
    "export_list",
    {
      description:
        "List the project's finished renders, newest first, including exports saved to other folders. Each has its absolute path, format, byte size and modified time in milliseconds. Pass a path to audio_loudness to measure its sound. Timeline packages are listed by folder, without separate entries for their layers.",
      inputSchema: { projectId: z.string() },
      annotations: { ...edit, readOnlyHint: true },
    },
    ({ projectId }) =>
      request(`/projects/${encodeURIComponent(projectId)}/exports`),
  );
  server.registerTool(
    "export_cancel",
    {
      description:
        "Cancel a queued or running export by its job ID and wait for worker and partial-file cleanup. A file already published stays complete. Cleanup failures are reported, never hidden as successful cancellation. Once cleanup finishes, another export can start.",
      inputSchema: job,
      annotations: edit,
    },
    ({ jobId }) =>
      request(`/render/${encodeURIComponent(jobId)}/cancel`, "POST"),
  );
}
