import {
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
const fetched: string[] = [];
session.page.on("request", (request) => {
  if (request.url().endsWith(".m4a")) fetched.push(request.url());
});
try {
  await initializeSession(session);
} finally {
  await closeCaptureSession(session);
  server.close();
}
console.log(JSON.stringify(fetched));
