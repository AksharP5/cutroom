import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { formatValidationError } from "../src/shared/validationError";

describe("formatValidationError", () => {
  test("formats field paths and preserves each message's own case", () => {
    const schema = z.object({
      text: z.string().min(1, "Text cannot be empty."),
      sessions: z.array(
        z.object({
          status: z.enum(["idle", "running"]),
        }),
      ),
    });
    const parsed = schema.safeParse({
      text: "",
      sessions: [{ status: "bogus" }],
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(formatValidationError(parsed.error)).toBe(
      'text: Text cannot be empty.; sessions.0.status: Invalid option: expected one of "idle"|"running"',
    );
  });

  test("falls back to input when the issue path is empty", () => {
    const parsed = z.string().min(1, "Text cannot be empty.").safeParse("");
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(formatValidationError(parsed.error)).toBe(
      "input: Text cannot be empty.",
    );
  });
});
