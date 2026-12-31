import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMediaService } from "../../src/server/media/service";
import { projectFixture } from "../project-fixture";

// A background editing proxy gives way after its piece to a pass waiting for the shared worker a
// scrub proxy does not hold. Run in its own process: a scheduler that never yields starves the
// event loop, which no in-process deadline can catch.
const fixture = await projectFixture();
const release = join(fixture.directory, "release");
const workerPath = join(fixture.directory, "worker.ts");
await writeFile(
  workerPath,
  `
import {join} from "node:path";
const task = await Bun.stdin.json();
const write = (name, body) => Bun.write(join(task.directory, name), body);
// A worker whose server was stopped stops too.
const parent = process.ppid;
const wait = async (name) => {
  let cancelled = false;
  process.on("SIGTERM", () => (cancelled = true));
  while (!cancelled && !(await Bun.file(${JSON.stringify(release)} + "-" + name).exists())) {
    if (process.ppid !== parent) process.exit(1);
    await Bun.sleep(5);
  }
  if (cancelled) {
    console.log(JSON.stringify({ type: "error", error: "cancelled" }));
    process.exit(0);
  }
};
if (task.kind === "probe") {
  const codec = task.source.endsWith("plain.mp4") ? "h264" : "hevc";
  await write("probe.json", JSON.stringify({ duration: 12, video: { width: 160, height: 90, pixelAspect: 1, fps: 30, duration: 12, codec, browserPlays: codec === "h264", alpha: false, hdr: false } }));
} else if (task.kind === "pieces") {
  await write("pieces.json", JSON.stringify({ timeBase: "1/30", start: 0, audio: null, videoStart: 0, cuts: [4, 8], starts: [4, 8], end: 12 }));
  await write("samples.f64", new Float64Array([0, 1, 2, 3, 0, 4, 8]));
} else if (task.kind === "proxy" && task.proxy.step === "encode") {
  await wait("piece");
  for (let index = task.proxy.first; index < task.proxy.end; index++) {
    if (index > task.proxy.first) await wait("rest");
    await write("pieces/" + index + ".mp4", "fixture");
    console.log(JSON.stringify({ type: "piece", index }));
  }
} else if (task.kind === "proxy") {
  if (task.source.endsWith("third.mp4")) {
    await wait("join");
    throw new Error("Could not join the pieces.");
  }
  await write("proxy.mp4", "fixture");
} else if (task.kind === "scrub") {
  await wait("scrub");
  await write("scrub.mp4", "fixture");
} else {
  await write("copy.mp4", "fixture");
}
console.log(JSON.stringify({ type: "done" }));
`,
);
const media = createMediaService({
  workerUrl: new URL(`file://${workerPath}`),
  nvenc: async () => false,
});
const project = await fixture.store.create({ name: "Proxy gives way" });
const until = async (
  name: string,
  kind: "probe" | "proxy" | "scrub" | "copy",
  done: (result: Awaited<ReturnType<typeof media.request>>) => boolean,
) => {
  for (;;) {
    const result = await media.request(project, name, kind);
    if (done(result)) return result;
    await Bun.sleep(5);
  }
};
try {
  for (const name of ["long.mp4", "other.mp4", "plain.mp4"]) {
    await writeFile(join(project.path, name), "source");
    await until(name, "probe", (r) => !!r.artifact);
  }
  // Nobody waits on this proxy, so it runs in the background.
  await until(
    "long.mp4",
    "proxy",
    (r) => !!r.pieces && r.state.status === "running",
  );
  await until("other.mp4", "scrub", (r) => r.state.status === "running");
  const copy = await media.request(project, "plain.mp4", "copy");
  assert.equal(copy.state.status, "queued");
  await writeFile(`${release}-piece`, "go");
  // The copy takes the shared worker the proxy gave up.
  assert.ok((await until("plain.mp4", "copy", (r) => !!r.artifact)).artifact);
  assert.equal(
    (await media.request(project, "long.mp4", "proxy")).state.status,
    "running",
  );
  // Once the scrub is made, the proxy finishes too.
  await writeFile(`${release}-scrub`, "go");
  await writeFile(`${release}-rest`, "go");
  assert.ok((await until("long.mp4", "proxy", (r) => !!r.artifact)).artifact);
  // A recent playlist read must not hold the encoder once its requested piece is ready.
  await rm(`${release}-rest`);
  const first = async (name: string) => {
    await until(name, "proxy", (r) => !!r.pieces);
    await media.proxyPoll(project, name);
    const piece = await media.proxyPiece(
      project,
      name,
      0,
      AbortSignal.timeout(5000),
    );
    assert.equal(await piece?.text(), "fixture");
  };
  await writeFile(join(project.path, "third.mp4"), "source");
  await first("other.mp4");
  await first("third.mp4");
  assert.equal((await media.proxySamples(project, "third.mp4", 0))?.made, true);
  await writeFile(`${release}-rest`, "go");
  // While the second recording joins its pieces, the first can finish encoding.
  await until("other.mp4", "proxy", (r) => !!r.artifact);
  await writeFile(`${release}-join`, "go");
  await until("third.mp4", "proxy", (r) => r.state.status === "failed");
  assert.equal(
    (await media.proxySamples(project, "third.mp4", 0))?.made,
    false,
  );
  console.log("passed");
} finally {
  await media.dispose();
  await fixture.close();
}
