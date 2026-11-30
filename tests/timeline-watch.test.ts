import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileContentVersion } from "@hyperframes/studio-server";
import {
  captureTimelineWrite,
  timelineWriteStatus,
} from "../src/server/timeline/watch";

test("a replay publication identifies its tab before its response can replace a read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-timeline-watch-"));
  try {
    const path = join(dir, "index.html");
    const source = "<div>Title</div>";
    await writeFile(path, source);
    const confirm = captureTimelineWrite(
      path,
      () => fileContentVersion(source),
      "local-tab",
    );
    expect(confirm).toBeDefined();
    expect(await timelineWriteStatus(path, "local-tab")).toBe("unconfirmed");
    expect(await timelineWriteStatus(path, "other-tab")).toBeNull();

    confirm?.();
    expect(await timelineWriteStatus(path, "local-tab")).toBe("confirmed");

    const outside = join(dir, "outside.html");
    await writeFile(outside, source);
    await rename(outside, path);
    expect(await timelineWriteStatus(path, "local-tab")).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
