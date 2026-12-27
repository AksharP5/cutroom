import {
  captureFrame,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "@hyperframes/engine";
import { createFileServer } from "@hyperframes/producer";

const fps = { num: 30, den: 1 };
const server = await createFileServer({
  projectDir: process.argv[2]!,
  port: 0,
  fps,
});
const session = await createCaptureSession(server.url, process.argv[3]!, {
  width: 320,
  height: 180,
  fps,
  format: "jpeg",
});
let failure = "";
try {
  await initializeSession(session);
  const client = await session.page.createCDPSession();
  // The call itself never answers: its page is gone.
  void client.send("Page.crash").catch(() => {});
  await captureFrame(session, 0, 0);
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
} finally {
  await closeCaptureSession(session);
  server.close();
}
console.log(JSON.stringify(failure));
