import type { z } from "zod";

function formatField(path: readonly PropertyKey[]): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") out += `[${segment}]`;
    else if (typeof segment === "symbol")
      out += out ? `.${String(segment)}` : String(segment);
    else out += out ? `.${segment}` : segment;
  }
  return out;
}

function sentence(text: string): string {
  const trimmed = text.trim().replace(/\.+$/, "");
  if (!trimmed) return "";
  return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}.`;
}

/** Formats a Zod validation error as one plain sentence per issue, naming each field and what is wrong. */
export function formatZodError(error: z.ZodError): string {
  const parts = error.issues
    .map((issue) => {
      const detail = issue.message.trim().replace(/\.+$/, "");
      if (!detail) return "";
      const field = formatField(issue.path);
      if (!field) return sentence(detail);
      const lowered = `${detail[0]!.toLowerCase()}${detail.slice(1)}`;
      return `${field}: ${lowered}.`;
    })
    .filter(Boolean);
  return parts.join(" ") || "Validation failed.";
}
