import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinter } from "../src/server/hyperframes/lint";
import { timelinePage } from "../src/server/projects/store";
import {
  parseComposition,
  patchComposition,
} from "../src/server/timeline/composition";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { countingIds } from "./clip-ids";

function edit(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  return patchComposition(parsed, timeline, origins);
}

test("a graded adjustment layer raises no media-only grading error, in one piece or several", async () => {
  const page = timelinePage({
    name: "Adjustment lint",
    width: 1920,
    height: 1080,
    fps: { num: 30, den: 1 },
    duration: 12,
  }).replace(
    "</main>",
    `<video id="a" src="talk.mp4" muted data-start="0" data-duration="6" data-media-start="0" data-track-index="0"></video>
<div id="wrapper" data-start="0" data-duration="6" data-track-index="2" data-color-grading='{"adjust":{"contrast":0.1}}'>Words</div>
</main>`,
  );
  const graded = edit(page, [
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: { kind: "adjustment", duration: 180 },
    },
    {
      type: "setClip",
      clipId: "adjustment",
      grade: { adjust: { temperature: 0.12, contrast: 0.1 } },
    },
    { type: "split", at: 90, clipIds: ["adjustment"] },
  ]);
  const pieces = parseComposition(
    graded,
    emptyTimelineSettings(),
  ).timeline.clips.filter((clip) => clip.adjustment && clip.grade);
  expect(pieces).toHaveLength(2);
  const dir = await mkdtemp(join(tmpdir(), "cutroom-adjustment-lint-"));
  const linter = createLinter();
  try {
    await writeFile(join(dir, "index.html"), graded);
    const { results } = await linter.project(dir);
    const nonMedia = results
      .flatMap(({ result }) => result.findings)
      .filter(({ code }) => code === "color_grading_non_media");
    // A grade on any other element still does nothing, and lint still says so.
    expect(nonMedia.map(({ elementId }) => elementId)).toEqual(["wrapper"]);
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
});
