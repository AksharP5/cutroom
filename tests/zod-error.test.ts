import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { formatZodError } from "../src/shared/zodError";

describe("formatZodError", () => {
  test("formats nested field issues as one plain sentence per issue", () => {
    const schema = z.object({
      sessions: z.array(
        z.object({
          id: z.string(),
          status: z.enum(["idle", "running", "waiting", "error"]),
        }),
      ),
    });
    const parsed = schema.safeParse({
      sessions: [{ id: 42, status: "bogus" }],
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const formatted = formatZodError(parsed.error);
    expect(formatted).not.toContain("{");
    expect(formatted).not.toContain("}");
    expect(formatted).toContain("sessions[0].id:");
    expect(formatted).toContain("sessions[0].status:");
    expect(formatted.endsWith(".")).toBe(true);
  });

  test("formats root-level validation issues without a leading colon", () => {
    const parsed = z.string().min(1).safeParse("");
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const formatted = formatZodError(parsed.error);
    expect(formatted.startsWith(":")).toBe(false);
    expect(formatted.endsWith(".")).toBe(true);
  });
});
