import { expect, test } from "bun:test";
import { readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type {
  CommandInput,
  Timeline,
  TimelineView,
} from "../src/shared/timeline/schema";
import { versionShortReason } from "../src/shared/timeline/versions";
import {
  agentEditReply,
  agentTimeline,
  boundedEditReply,
  editReply,
} from "../src/server/mcp/timelineReply";
import {
  clipVersions,
  compositionVersions,
  sourceClipVersions,
} from "../src/server/projects/changes";
import {
  LEDGER_PATH,
  recordClipIds,
  usedClipIds,
} from "../src/server/projects/ids";
import { parseComposition } from "../src/server/timeline/composition";
import { projectFixture } from "./project-fixture";

/** Reference implementation matching the original full-projection + JSON.stringify diff. */
function referenceDiff<T extends object, K extends keyof T>(
  before: readonly T[],
  after: readonly T[],
  key: K,
) {
  const previous = new Map(before.map((item) => [item[key], item]));
  const next = new Set(after.map((item) => item[key]));
  const added: T[] = [];
  const changed: Record<string, unknown>[] = [];
  for (const item of after) {
    const old = previous.get(item[key]);
    if (!old) {
      added.push(item);
      continue;
    }
    if (JSON.stringify(old) === JSON.stringify(item)) continue;
    const was = new Map<string, unknown>(Object.entries(old));
    const now = new Map<string, unknown>(Object.entries(item));
    const fields = Object.fromEntries(
      [...new Set([...was.keys(), ...now.keys()])].flatMap((field) =>
        JSON.stringify(was.get(field)) === JSON.stringify(now.get(field))
          ? []
          : [[field, now.get(field) ?? null]],
      ),
    );
    if (Object.keys(fields).length)
      changed.push({ [key]: item[key], ...fields });
  }
  const removed = before.flatMap((item) =>
    next.has(item[key]) ? [] : [item[key]],
  );
  if (!added.length && !changed.length && !removed.length) return undefined;
  return {
    ...(added.length && { added }),
    ...(changed.length && { changed }),
    ...(removed.length && { removed }),
  };
}

function referenceEditReply(
  before: TimelineView,
  after: TimelineView,
  fullTimeline: boolean,
  format: "auto" | "compact" | "legacy" = "legacy",
) {
  const timeline = agentTimeline(after.timeline);
  const old = agentTimeline(before.timeline);
  const tracks = referenceDiff(old.tracks, timeline.tracks, "index");
  const changedTracks = new Set([
    ...(tracks?.added ?? []).map((track) => track.index),
    ...(tracks?.changed ?? []).map((track) => track.index),
  ]);
  const warnings = timeline.clips.flatMap(({ id, track, trackGainWarning }) =>
    trackGainWarning && changedTracks.has(track)
      ? [{ clipId: id, warning: trackGainWarning }]
      : [],
  );
  const clips = referenceDiff(old.clips, timeline.clips, "id");
  const changes = {
    clips,
    tracks,
    markers: referenceDiff(old.markers, timeline.markers, "id"),
    authoredAudioGroups: referenceDiff(
      old.authoredAudioGroups ?? [],
      timeline.authoredAudioGroups ?? [],
      "id",
    ),
    ...(JSON.stringify(old.range) !== JSON.stringify(timeline.range) && {
      range: timeline.range,
    }),
    ...(JSON.stringify(old.main) !== JSON.stringify(timeline.main) && {
      main: timeline.main ?? null,
    }),
    ...(JSON.stringify(old.look) !== JSON.stringify(timeline.look) && {
      look: timeline.look ?? null,
    }),
    ...(JSON.stringify(old.sourceGrades) !==
      JSON.stringify(timeline.sourceGrades) && {
      sourceGrades: timeline.sourceGrades ?? {},
    }),
    ...(JSON.stringify(old.fps) !== JSON.stringify(timeline.fps) && {
      fps: timeline.fps,
    }),
    ...(JSON.stringify(before.size) !== JSON.stringify(after.size) && {
      size: after.size,
    }),
    ...(old.duration !== timeline.duration && { duration: timeline.duration }),
  };
  const previous = new Map(
    before.timeline.clips.map(({ id, versions }) => [id, versions]),
  );
  for (const clip of after.timeline.clips)
    for (const [index, version] of (clip.versions ?? []).entries()) {
      const was = previous.get(clip.id)?.[index];
      if (
        !version.offline &&
        version.fits === false &&
        !(was?.src === version.src && was.fits === false)
      )
        warnings.push({
          clipId: clip.id,
          warning: versionShortReason(version, timeline.fps),
        });
    }
  const result = {
    revision: after.revision,
    composition: after.composition,
    changes,
    ...(after.skippedClips?.length && { skippedClips: after.skippedClips }),
    ...(after.rippleCuts?.length && { rippleCuts: after.rippleCuts }),
    ...(warnings.length && { warnings }),
    ...(after.notices?.length && { notices: after.notices }),
    ...(fullTimeline && {
      timeline,
      size: after.size,
      agentChanges: after.agentChanges,
      agentMarks: after.agentMarks,
    }),
  };
  if (format === "legacy") return result;
  return result;
}

function buildRichHtml(pairs = 260, titles = 20) {
  const pieces = Array.from({ length: pairs }, (_, i) => {
    const start = i * 2.5;
    const timing = `data-start="${start}" data-duration="2.5" data-media-start="${i * 3}"`;
    const fx =
      i % 5 === 0
        ? ` data-fx-chain='{"version":1,"nodes":[{"id":"n1","type":"lowshelf","params":{"frequency":120,"gain":2}}]}'`
        : "";
    const auto =
      i % 7 === 0
        ? ` data-audio-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},{"t":1,"v":0.8}]}]}'`
        : "";
    const src = `media-${i % 4}.mp4`;
    return `  <video id="talk-${i}" src="${src}" muted data-link="lk-${i}" ${timing} data-track-index="0"></video>
  <audio id="voice-${i}" src="${src}" data-link="lk-${i}" ${timing} data-track-index="1"${fx}${auto}></audio>`;
  });
  const titleEls = Array.from(
    { length: titles },
    (_, i) =>
      `  <div id="title-${i}" class="clip title" data-start="${i * 20 + 1}" data-duration="3" data-track-index="2"><h1>Chapter ${i + 1}</h1></div>`,
  );
  return `<!doctype html>
<html><head><style>.title{position:absolute;inset:0}</style></head>
<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="1200" data-fps="30">
<hf-audio-group id="cutroom-bus-voices" data-label="Voices" data-volume="0.9"></hf-audio-group>
${[...pieces, ...titleEls].join("\n")}
</main></body></html>
`;
}

const asView = (timeline: Timeline, revision: string): TimelineView => ({
  composition: "index.html",
  revision,
  timeline,
  size: { width: 1920, height: 1080 },
});

function apply(timeline: Timeline, inputs: CommandInput[]) {
  return applyAll(
    timeline,
    inputs.map((input) => CommandSchema.parse(input)),
  );
}

test("editReply and agentEditReply match reference byte-for-byte across edit types", () => {
  const html = buildRichHtml(260, 20);
  const base = parseComposition(html, emptyTimelineSettings()).timeline;
  const before = asView(base, "rev-0");

  const scenarios: {
    name: string;
    after: TimelineView;
    before?: TimelineView;
    fullTimeline?: boolean;
    formatChanged?: boolean;
  }[] = [
    {
      name: "rename",
      after: asView(
        apply(base, [{ type: "setClip", clipId: "talk-10", label: "Intro" }]),
        "rev-rename",
      ),
    },
    {
      name: "trim",
      after: asView(
        apply(base, [
          { type: "trim", clipId: "talk-10", edge: "end", to: 790 },
        ]),
        "rev-trim",
      ),
    },
    {
      name: "ripple delete 500+ clips",
      after: asView(
        apply(base, [{ type: "remove", clipIds: ["talk-5"], ripple: true }]),
        "rev-ripple",
      ),
    },
    {
      name: "split",
      after: asView(
        apply(base, [
          {
            type: "split",
            at: 30,
            clipIds: ["talk-0"],
            ids: { "talk-0": ["talk-0-tail"], "voice-0": ["voice-0-tail"] },
          },
        ]),
        "rev-split",
      ),
    },
    {
      name: "insert",
      after: asView(
        apply(base, [
          {
            type: "insert",
            track: 2,
            at: 200,
            clip: {
              kind: "title",
              id: "inserted-title",
              text: "Hello",
              duration: 45,
            },
          },
        ]),
        "rev-insert",
      ),
    },
    {
      name: "track volume, mute, FX",
      after: asView(
        apply(base, [
          {
            type: "setTrack",
            index: 1,
            volume: 0.5,
            muted: true,
            fx: [{ type: "lowshelf", params: { frequency: 120, gain: -3 } }],
          },
        ]),
        "rev-track",
      ),
    },
    {
      name: "sync offset on untouched linked partner",
      after: asView(
        apply(base, [
          {
            type: "move",
            clipIds: ["talk-259"],
            by: 12,
            linked: false,
            mode: "place",
          },
        ]),
        "rev-sync",
      ),
    },
    {
      name: "speed ramp set and shifted",
      after: asView(
        apply(base, [
          {
            type: "setSpeed",
            clipId: "talk-4",
            points: [
              { frame: 0, speed: 1, ease: "ease-in" },
              { frame: 30, speed: 2 },
            ],
          },
        ]),
        "rev-speed-add",
      ),
    },
    {
      name: "color grade and look",
      after: asView(
        apply(base, [
          {
            type: "setClip",
            clipId: "talk-3",
            grade: { adjust: { exposure: 0.5, contrast: 0.2 } },
          },
          { type: "setLook", grade: { adjust: { saturation: -0.2 } } },
        ]),
        "rev-grade",
      ),
    },
    {
      name: "keyframes set",
      after: asView(
        apply(base, [
          {
            type: "setKeyframe",
            clipId: "title-0",
            property: "opacity",
            frame: 0,
            value: 0,
            ease: "linear",
          },
          {
            type: "setKeyframe",
            clipId: "title-0",
            property: "opacity",
            frame: 20,
            value: 1,
            ease: "ease-out",
          },
        ]),
        "rev-kf",
      ),
    },
    {
      name: "route authored audio group + track gain warning",
      after: asView(
        apply(base, [
          {
            type: "routeAudioGroup",
            clipIds: ["voice-0", "voice-1"],
            group: "cutroom-bus-voices",
          },
          { type: "setTrack", index: 1, volume: 0.7 },
        ]),
        "rev-group",
      ),
    },
    {
      name: "fullTimeline legacy",
      after: asView(
        apply(base, [{ type: "setClip", clipId: "talk-1", label: "Full" }]),
        "rev-full",
      ),
      fullTimeline: true,
    },
    {
      name: "fps format change",
      after: asView(
        {
          ...base,
          fps: { num: 60, den: 1 },
        },
        "rev-fps",
      ),
      formatChanged: true,
    },
  ];

  // Also test shifting an already speed-ramped clip and removing its ramp.
  const rampedTimeline = apply(base, [
    {
      type: "setSpeed",
      clipId: "talk-4",
      points: [
        { frame: 0, speed: 1, ease: "ease-in" },
        { frame: 30, speed: 2 },
      ],
    },
  ]);
  scenarios.push({
    name: "shift speed-ramped clip",
    before: asView(rampedTimeline, "rev-ramped-0"),
    after: asView(
      apply(rampedTimeline, [
        { type: "remove", clipIds: ["talk-0"], ripple: true },
      ]),
      "rev-ramped-1",
    ),
  });
  scenarios.push({
    name: "clear speed ramp",
    before: asView(rampedTimeline, "rev-ramped-0"),
    after: asView(
      apply(rampedTimeline, [{ type: "setSpeed", clipId: "talk-4", speed: 1 }]),
      "rev-ramped-2",
    ),
  });
  const driftedTimeline = apply(base, [
    {
      type: "move",
      clipIds: ["talk-259"],
      by: 12,
      linked: false,
      mode: "place",
    },
  ]);
  scenarios.push({
    name: "rename already out-of-sync clip (unchanged drift)",
    before: asView(driftedTimeline, "rev-drift-0"),
    after: asView(
      apply(driftedTimeline, [
        { type: "setClip", clipId: "talk-259", label: "Drifted" },
      ]),
      "rev-drift-1",
    ),
  });
  scenarios.push({
    name: "unlink already out-of-sync pair (clears syncOffset)",
    before: asView(driftedTimeline, "rev-drift-0"),
    after: asView(
      apply(driftedTimeline, [
        { type: "unlink", clipIds: ["talk-259", "voice-259"] },
      ]),
      "rev-drift-2",
    ),
  });
  const multiAudioBase = apply(
    parseComposition(
      `<!doctype html>
<html><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="30" data-fps="30">
  <video id="talk-track" src="media-0.mp4" muted data-link="lk-multi" data-start="0" data-duration="4" data-media-start="0" data-track-index="0"></video>
  <audio id="voice-a1" src="media-0.mp4" data-link="lk-multi" data-start="0" data-duration="4" data-media-start="0" data-track-index="1"></audio>
  <audio id="voice-a2" src="media-0.mp4" data-link="lk-multi" data-start="1" data-duration="4" data-media-start="0" data-track-index="2"></audio>
</main></body></html>`,
      emptyTimelineSettings(),
    ).timeline,
    [{ type: "setTrack", index: 3, kind: "audio" }],
  );
  scenarios.push({
    name: "track-only audio move changes linked video syncOffset",
    before: asView(multiAudioBase, "rev-track-0"),
    after: asView(
      apply(multiAudioBase, [
        {
          type: "move",
          clipIds: ["voice-a1"],
          by: 0,
          trackBy: 2,
          linked: false,
          mode: "place",
        },
      ]),
      "rev-track-1",
    ),
  });

  for (const scenario of scenarios) {
    const b = scenario.before ?? before;
    const actualLegacy = editReply(
      b,
      scenario.after,
      scenario.fullTimeline ?? false,
      "legacy",
    );
    const expectedLegacy = referenceEditReply(
      b,
      scenario.after,
      scenario.fullTimeline ?? false,
      "legacy",
    );
    expect(JSON.stringify(actualLegacy), scenario.name).toBe(
      JSON.stringify(expectedLegacy),
    );

    // Verify sync offset specifically shows up on untouched partner voice-259.
    if (scenario.name === "sync offset on untouched linked partner") {
      const changed = actualLegacy.changes.clips?.changed ?? [];
      expect(changed.find((c) => c.id === "voice-259")).toMatchObject({
        id: "voice-259",
        syncOffset: -12,
      });
    }

    if (
      scenario.name === "track-only audio move changes linked video syncOffset"
    ) {
      const changed = actualLegacy.changes.clips?.changed ?? [];
      expect(changed.find((c) => c.id === "talk-track")).toMatchObject({
        id: "talk-track",
        syncOffset: -30,
      });
    }

    // Verify ripple compression in compact and auto formats produces valid uniform shift.
    if (scenario.name === "ripple delete 500+ clips") {
      const autoReply = agentEditReply(b, scenario.after, "auto", false, false);
      const compactReply = editReply(b, scenario.after, false, "compact");
      const bounded = boundedEditReply(compactReply);
      expect(JSON.stringify(autoReply)).toBe(JSON.stringify(bounded));
      expect(
        "changes" in compactReply &&
          compactReply.changes.clips &&
          "shifted" in compactReply.changes.clips &&
          compactReply.changes.clips.shifted?.length,
      ).toBeGreaterThan(0);
    }

    if (scenario.formatChanged) {
      const reply = agentEditReply(b, scenario.after, "auto", false, true);
      expect(JSON.stringify(reply)).toBe(
        JSON.stringify(referenceEditReply(b, scenario.after, true, "legacy")),
      );
    }
  }
});

test("sourceClipVersions incremental and cached paths match cold full parse identically", () => {
  const html = buildRichHtml(120, 15);
  const warmKey = "test-warm-composition";
  const initial = sourceClipVersions(html, "index.html", warmKey);
  const coldInitial = sourceClipVersions(html, "index.html", "cold-0");
  expect([...initial.entries()]).toEqual([...coldInitial.entries()]);

  const mutations: [string, string][] = [
    [
      "single-clip rename label",
      html.replace('id="talk-10"', 'id="talk-10" data-label="Edited"'),
    ],
    [
      "single-clip text edit",
      html.replace("<h1>Chapter 3</h1>", "<h1>Chapter Three Updated</h1>"),
    ],
    [
      "single-clip trim duration",
      html.replace(
        'id="title-2" class="clip title" data-start="41" data-duration="3"',
        'id="title-2" class="clip title" data-start="41" data-duration="4.5"',
      ),
    ],
    [
      "single-clip unlinked media URL edit",
      html.replace(
        'id="title-4" class="clip title"',
        'id="title-4" class="clip title" style="background:url(bg.png)"',
      ),
    ],
    [
      "linked audio src edit (must propagate to linked video)",
      html.replace(
        'id="voice-10" src="media-2.mp4"',
        'id="voice-10" src="replacement.wav"',
      ),
    ],
    ["clip id removed (becomes anonymous)", html.replace('id="title-0"', "")],
    [
      "nested timed clip added inside clip",
      html.replace(
        "<h1>Chapter 2</h1>",
        '<span data-start="1" data-duration="1">Nested</span>',
      ),
    ],
    [
      "style tag added inside clip",
      html.replace(
        "<h1>Chapter 5</h1>",
        "<style>.x{background:url(a.png)}</style><h1>Chapter 5</h1>",
      ),
    ],
    [
      "unclosed comment breaks HTML structure",
      html.replace("<h1>Chapter 6</h1>", "<!-- broken"),
    ],
    [
      "data-duration set near zero",
      html.replace(
        'id="title-7" class="clip title" data-start="141" data-duration="3"',
        'id="title-7" class="clip title" data-start="141" data-duration="0.001"',
      ),
    ],
    [
      "multi-clip ripple shift",
      html.replaceAll('data-track-index="0"', 'data-track-index="4"'),
    ],
  ];

  for (const [index, [name, mutated]] of mutations.entries()) {
    // Re-prime warmKey with base html before each mutation so incremental path is tested cleanly.
    sourceClipVersions(html, "index.html", warmKey);
    const warm = sourceClipVersions(mutated, "index.html", warmKey);
    const cold = sourceClipVersions(
      mutated,
      "index.html",
      `cold-mutation-${index}`,
    );
    expect([...warm.entries()], name).toEqual([...cold.entries()]);
  }

  // Removing a nested timing target inside a clip must invalidate incremental updates
  // when a sibling clip resolves its start against that anchor id.
  const anchorHtml = `<!doctype html><html><body>
<div data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="20">
  <div id="parent" class="clip title" data-start="0" data-duration="10"><span id="anchor" data-duration="5">Anchor</span></div>
  <div id="later" class="clip title" data-start="anchor" data-duration="4">Later</div>
</div></body></html>`;
  const anchorRemoved = anchorHtml.replace(
    '<span id="anchor" data-duration="5">Anchor</span>',
    "Plain",
  );
  sourceClipVersions(anchorHtml, "index.html", "warm-anchor");
  const warmAnchor = sourceClipVersions(
    anchorRemoved,
    "index.html",
    "warm-anchor",
  );
  const coldAnchor = sourceClipVersions(
    anchorRemoved,
    "index.html",
    "cold-anchor",
  );
  expect([...warmAnchor.entries()]).toEqual([...coldAnchor.entries()]);

  // An inert <template data-composition-id data-fps="240"> before the active 30 fps root
  // must not hijack rootFps during incremental single-clip updates.
  const templateFpsHtml = `<!doctype html><html><body>
<template data-composition-id="inert" data-fps="240"></template>
<div data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="10">
  <div id="short" class="clip title" data-start="0.01" data-duration="1">Short</div>
  <div id="other" class="clip title" data-start="2" data-duration="2">Other</div>
</div></body></html>`;
  const shortened = templateFpsHtml.replace(
    'id="short" class="clip title" data-start="0.01" data-duration="1"',
    'id="short" class="clip title" data-start="0.01" data-duration="0.01"',
  );
  sourceClipVersions(templateFpsHtml, "index.html", "warm-template-fps");
  const warmTemplate = sourceClipVersions(
    shortened,
    "index.html",
    "warm-template-fps",
  );
  const coldTemplate = sourceClipVersions(
    shortened,
    "index.html",
    "cold-template-fps",
  );
  expect([...warmTemplate.entries()]).toEqual([...coldTemplate.entries()]);
});

test("clipVersions and review.editComposition detect external index.html and media edits accurately", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Review fast" });
    const html = buildRichHtml(40, 5);
    const indexPath = join(project.path, "index.html");
    await writeFile(indexPath, html);
    for (let i = 0; i < 4; i++)
      await writeFile(join(project.path, `media-${i}.mp4`), `media-bytes-${i}`);

    const v0 = await clipVersions(project, "index.html");
    // Second read hits compositionCache and returns identical signatures.
    const v0Hit = await clipVersions(project, "index.html");
    expect([...v0Hit.entries()]).toEqual([...v0.entries()]);

    // External edit to index.html is detected immediately.
    const renamed = html.replace("<h1>Chapter 1</h1>", "<h1>External</h1>");
    await writeFile(indexPath, renamed);
    const v1 = await clipVersions(project, "index.html");
    expect(v1.get("title-0")).not.toBe(v0.get("title-0"));
    expect(v1.get("title-1")).toBe(v0.get("title-1"));
    expect(v1.get(null)).toBe(v0.get(null));

    // External edit to a referenced media file (including same-size with updated mtime)
    // updates only clips referencing that file and leaves others untouched.
    const media0 = join(project.path, "media-0.mp4");
    await writeFile(media0, "MEDIA-BYTES-0");
    await utimes(media0, 10, 20);
    const v2 = await clipVersions(project, "index.html");
    expect(v2.get("talk-0")).not.toBe(v1.get("talk-0"));
    expect(v2.get("voice-0")).not.toBe(v1.get("voice-0"));
    expect(v2.get("talk-1")).toBe(v1.get("talk-1"));
    expect(v2.get("title-0")).toBe(v1.get("title-0"));

    // review.editComposition attributes single-clip edit and respects shiftedClipIds.
    const edited = renamed.replace(
      'id="talk-1"',
      'id="talk-1" data-label="Lead"',
    );
    await fixture.review.editComposition(
      project,
      "index.html",
      "external",
      async () => {
        await writeFile(indexPath, edited);
        return { value: "ok", entry: null };
      },
      undefined,
      { label: "Rename talk-1" },
    );
    const changes = await fixture.review.clipChanges(project, "index.html");
    expect(changes.agentChanges).toEqual(["talk-1"]);
    const afterSig = (await compositionVersions(project, "index.html"))
      .versions;
    expect(changes.clipEdits[0]).toMatchObject({
      clipId: "talk-1",
      composition: "index.html",
      by: "agent",
      accepted: false,
    });
    const ledgerRaw = JSON.parse(
      await readFile(join(project.path, ".cutroom/review-ledger.json"), "utf8"),
    ) as {
      ledger: {
        targets: {
          composition: string;
          clipId: string | null;
          baselines: string[];
        }[];
        edits: { after?: string }[];
      };
    };
    const talkTarget = ledgerRaw.ledger.targets.find(
      (target) => target.clipId === "talk-1",
    );
    expect(talkTarget?.baselines).toEqual([v2.get("talk-1")!]);
    expect(ledgerRaw.ledger.edits[0]?.after).toBe(
      Buffer.from(afterSig.get("talk-1")!.slice(3), "hex").toString("base64"),
    );
  } finally {
    await fixture.close();
  }
});

test("usedClipIds and recordClipIds cache safely, protect immutability, and detect external edits", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Ids cache" });
    const ledgerPath = join(project.path, LEDGER_PATH);

    // Missing file returns empty set.
    expect([...(await usedClipIds(project))]).toEqual([]);

    // Record IDs from a single-pass generator iterable.
    function* gen(values: string[]) {
      for (const value of values) yield value;
    }
    await recordClipIds(project, gen(["b", "a"]));
    const first = await usedClipIds(project);
    expect([...first].sort()).toEqual(["a", "b"]);

    // Mutating returned Set cannot poison the cache.
    first.add("poison");
    first.delete("a");
    expect([...(await usedClipIds(project))].sort()).toEqual(["a", "b"]);

    // No-op recordClipIds with single-pass generator preserves file and cache.
    await recordClipIds(project, gen(["a", "b"]));
    expect([...(await usedClipIds(project))].sort()).toEqual(["a", "b"]);

    // Same-millisecond, same-size external overwrite invalidates cache immediately.
    const sameSize = `${JSON.stringify({ ids: ["c", "d"] }, null, 2)}\n`;
    await writeFile(ledgerPath, sameSize);
    expect([...(await usedClipIds(project))].sort()).toEqual(["c", "d"]);

    // Past-RACY_MS stat hit works, and external edit invalidates it.
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(ledgerPath, oldTime, oldTime);
    expect([...(await usedClipIds(project))].sort()).toEqual(["c", "d"]);
    expect([...(await usedClipIds(project))].sort()).toEqual(["c", "d"]);
    await writeFile(
      ledgerPath,
      `${JSON.stringify({ ids: ["c", "d", "e"] }, null, 2)}\n`,
    );
    expect([...(await usedClipIds(project))].sort()).toEqual(["c", "d", "e"]);

    // External corruption throws 500 instead of returning stale cache.
    await writeFile(ledgerPath, "{corrupt json");
    await expect(usedClipIds(project)).rejects.toThrow("unreadable");

    // External deletion clears cache and returns empty set.
    await rm(ledgerPath);
    expect([...(await usedClipIds(project))]).toEqual([]);

    // Immediate external replacement right after recordClipIds is observed cleanly.
    await recordClipIds(project, ["x", "y"]);
    await writeFile(
      ledgerPath,
      `${JSON.stringify({ ids: ["x", "z"] }, null, 2)}\n`,
    );
    expect([...(await usedClipIds(project))].sort()).toEqual(["x", "z"]);
  } finally {
    await fixture.close();
  }
});
