import type { Page } from "@playwright/test";

/**
 * From here on, the editor gives up on a stalled preview in a third of the time, so a test that
 * stalls one on purpose does not sit through every limit. Shorter timers keep their length.
 * Returns a function that puts the real limits back.
 */
export async function hurryDeadlines(page: Page) {
  const real = await page.evaluateHandle(() => {
    const real = window.setTimeout;
    window.setTimeout = Object.assign(
      (handler: TimerHandler, ms = 0, ...args: unknown[]) =>
        real(handler, ms >= 9_000 ? ms / 3 : ms, ...args),
      real,
    );
    return real;
  });
  return () => real.evaluate((real) => void (window.setTimeout = real));
}
