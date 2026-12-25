import { expect, test } from "bun:test";
import { z } from "zod";
import { browserExecutable } from "../src/server/hyperframes/render";
import { frameCaptureUrl } from "../src/client/review";
import { captureFixture } from "./frame-capture-fixture";

test.skipIf(!browserExecutable())(
  "a readiness timeout names the composition and the 20-second limit",
  async () => {
    const fixture = await captureFixture({ neverReady: true });
    try {
      const response = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
          time: 1.5,
          compositionPath: "index.html",
        })}`,
      );
      expect(response.status).toBe(500);
      const { error } = z
        .object({ error: z.string() })
        .parse(await response.json());
      expect(error).toContain(
        'HyperFrames readiness for "index.html" did not complete within 20 s.',
      );
    } finally {
      await fixture.close();
    }
  },
  30_000,
);

test.skipIf(!browserExecutable())(
  "a thumbnail of a timeline renamed away fails at once instead of holding the capture queue",
  async () => {
    const fixture = await captureFixture();
    const thumbnail = (file: string, time: number) =>
      fetch(
        `${fixture.baseUrl}/api/projects/${fixture.project.id}/thumbnail/${file}?t=${time}&format=png&output=source`,
      );
    try {
      const started = performance.now();
      const missing = await thumbnail("Cut.html", 0);
      expect(missing.ok).toBe(false);
      // Not the 20 s readiness wait, which held every capture queued behind it.
      expect(performance.now() - started).toBeLessThan(10_000);
      // The failed capture leaves the renderer working.
      expect((await thumbnail("index.html", 0)).status).toBe(200);
    } finally {
      await fixture.close();
    }
  },
  60_000,
);
