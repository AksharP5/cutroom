import { z } from "zod";

/** Work the server must finish before it stops. Caches such as editing proxies are left out: they build again. */
export const ActiveWorkSchema = z.object({
  exporting: z.boolean(),
  agentRunning: z.boolean(),
  transcribing: z.boolean().default(false),
  importing: z.boolean().default(false),
  removingBackground: z.boolean().default(false),
  duplicating: z.boolean().default(false),
  changing: z.boolean().default(false),
});
export type ActiveWork = z.infer<typeof ActiveWorkSchema>;

const names = {
  exporting: "an export",
  agentRunning: "an agent's turn",
  transcribing: "a transcription",
  importing: "a media import",
  removingBackground: "a background removal",
  duplicating: "a project copy",
  changing: "an edit",
} satisfies Record<keyof ActiveWork, string>;

export const workNames = (work: ActiveWork) =>
  ActiveWorkSchema.keyof().options.flatMap((kind) =>
    work[kind] ? [names[kind]] : [],
  );

/** Such as "an export and a transcription"; empty when nothing is running. */
export const describeWork = (work: ActiveWork) =>
  new Intl.ListFormat("en").format(workNames(work));
