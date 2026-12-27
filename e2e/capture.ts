import type { CDPSession, Locator, Page } from "@playwright/test";

const sessions = new WeakMap<Page, Promise<CDPSession>>();

/**
 * A settled element's pixels as a PNG, in about a third of the time `screenshot()` takes. That
 * method also scrolls to the element, waits for it to stop moving and compresses harder.
 */
export async function capture(element: Locator) {
  const page = element.page();
  let session = sessions.get(page);
  if (!session) {
    session = page.context().newCDPSession(page);
    sessions.set(page, session);
  }
  const box = await element.boundingBox();
  if (!box) throw new Error(`Nothing to capture: ${element}`);
  const x = Math.floor(box.x + 1e-3);
  const y = Math.floor(box.y + 1e-3);
  const { data } = await (
    await session
  ).send("Page.captureScreenshot", {
    clip: {
      x,
      y,
      width: Math.ceil(box.x + box.width - 1e-3) - x,
      height: Math.ceil(box.y + box.height - 1e-3) - y,
      scale: 1,
    },
    optimizeForSpeed: true,
  });
  return Buffer.from(data, "base64");
}
