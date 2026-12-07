import type { z } from "zod";

/** Formats Zod validation issues as `path: message` pairs joined with `; `. */
export function formatValidationError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
    .join("; ");
}
