import { z } from "zod";

export const WebMediaSchema = z.object({
  files: z.array(
    z.object({
      url: z.string(),
      uses: z.int().positive(),
      inScript: z.boolean().optional(),
      problem: z.string().optional(),
      blocked: z.literal(true).optional(),
    }),
  ),
  scripts: z.array(z.string()),
  download: z
    .object({
      done: z.int().nonnegative(),
      total: z.int().nonnegative(),
      bytes: z.int().nonnegative(),
    })
    .nullable(),
  error: z.string().optional(),
});
export type WebMedia = z.infer<typeof WebMediaSchema>;

export const WebMediaDownloadSchema = z.object({
  urls: z
    .array(z.string().min(1).max(8192))
    .min(1)
    .max(1000)
    .describe("Addresses to download, exactly as web_media_list gives them"),
});
