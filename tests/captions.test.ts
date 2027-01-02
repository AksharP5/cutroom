import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSourceDocument } from "@hyperframes/studio-server";
import { z } from "zod";
import { CaptionsViewSchema } from "../src/shared/captions";
import {
  TranscriptEditSchema,
  TranscriptImportedSchema,
  TranscriptListSchema,
  TranscriptSchema,
  TranscriptViewSchema,
} from "../src/shared/project";
import { LintReportSchema } from "../src/shared/lint";
import { AGENT_HEADER } from "../src/shared/review";
import { ReviewChangesSchema } from "../src/shared/timeline/reviewChanges";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import {
  groupWords,
  readCaptions,
  renderCaptions,
} from "../src/server/captions/captions";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createLinter } from "../src/server/hyperframes/lint";
import { lintCaptions } from "../src/server/captions/lint";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { NearbyCaptionsSchema } from "../src/shared/captionLines";
import type { NearbyCaptions } from "../src/shared/captionLines";
import { nearbyCaptions } from "../src/server/captions/nearby";
import { captionLinesAt } from "../src/client/edit/nearbyCaptions";
import { createProjectRoutes } from "../src/server/projects/routes";
import { projectFixture } from "./project-fixture";

const source = `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12"><video id="talk" class="clip" src="talk.mp4" data-start="0" data-duration="12" data-track-index="0"></video></main></body></html>`;
const words = [
  { id: "w1", text: "Make", start: 1, end: 1.4 },
  { id: "w2", text: "room", start: 1.5, end: 2 },
  { id: "w3", text: "now.", start: 2.1, end: 2.6 },
  { id: "w4", text: "Cut", start: 4, end: 4.5 },
  { id: "w5", text: "this", start: 4.6, end: 5 },
  { id: "w6", text: "Keep", start: 7, end: 7.4 },
  { id: "w7", text: "going", start: 7.5, end: 8 },
];

async function captionsFixture() {
  const fixture = await projectFixture();
  const timeline = createTimelineRoutes(fixture.store, fixture.review);
  fixture.app.route("/api/cutroom", timeline);
  fixture.app.route(
    "/api/cutroom",
    createCaptionRoutes(
      fixture.store,
      fixture.review,
      createTranscriptService(fixture.store, fixture.editInWindow),
      timeline.editInWindow,
    ),
  );
  const project = await fixture.store.create({ name: "Captions" });
  await writeFile(join(project.path, "index.html"), source);
  await writeFile(join(project.path, "talk.mp4"), "not decoded in this test");
  const json = async (path: string, method = "GET", body?: unknown) => {
    const response = await fixture.request(
      `/projects/${project.id}${path}`,
      method,
      body,
    );
    const text = await response.text();
    expect(response.ok, text).toBe(true);
    return JSON.parse(text) as unknown;
  };
  return { fixture, project, json };
}

const lines = (html: string) => {
  const template =
    parseSourceDocument(html).document.querySelector("template")!;
  const { document } = parseSourceDocument(template.innerHTML);
  return [...document.querySelectorAll(".caption-group")].map((group) => ({
    start: Number(group.getAttribute("data-start")),
    text: group.textContent,
  }));
};

test("captions placed after another clip use its exact end in the SRT", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const path = join(project.path, "index.html");
    await writeFile(
      path,
      (await readFile(path, "utf8"))
        .replace('data-start="1"', 'data-start="title + 0.125"')
        .replace(
          "</main>",
          '<div id="title" data-start="0" data-duration="2" data-track-index="2"></div></main>',
        ),
    );
    const { text } = z
      .object({ text: z.string() })
      .parse(await json(`/captions/${transcript.id}/export?format=srt`));
    expect(text).toStartWith(
      "1\n00:00:02,125 --> 00:00:04,325\nMake room now.",
    );
  } finally {
    await fixture.close();
  }
});

test("captions go in a scene whose content is inside a template", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    await writeFile(
      join(project.path, "scene.html"),
      `<template>${source.slice(source.indexOf("<main"), source.indexOf("</body>")).replace('data-width="1920" data-height="1080"', 'data-width="1080" data-height="1920" data-fps="24"')}</template>`,
    );
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        sourceFile: "scene.html",
        words,
      }),
    );
    const { file, cues, stale } = CaptionsViewSchema.parse(
      await json("/captions", "POST", { action: "generate", transcriptId }),
    );
    expect(cues.map(({ text }) => text)).toEqual([
      "Make room now.",
      "Cut this",
      "Keep going",
    ]);
    expect(stale).toBe(false);
    expect(await readFile(join(project.path, file), "utf8")).toContain(
      'data-width="1080"',
    );
  } finally {
    await fixture.close();
  }
});

test("adding captions is named for the step in Changes, not as a composition edit", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const { rows } = z
      .object({ rows: z.array(z.object({ label: z.string() })) })
      .parse(
        await json("/timeline/changes?composition=index.html", "POST", {
          view: "inspector",
        }),
      );
    expect(rows.map(({ label }) => label)).toEqual(["Add captions"]);
  } finally {
    await fixture.close();
  }
});

test("an agent's caption words, line breaks, markers and track settings wait in Review until accepted or undone", async () => {
  const { fixture, project, json } = await captionsFixture();
  const agent = async (path: string, body: unknown) => {
    const response = await fixture.app.request(
      `/api/cutroom/projects/${project.id}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [AGENT_HEADER]: "external",
        },
        body: JSON.stringify(body),
      },
    );
    expect(response.ok, await response.clone().text()).toBe(true);
  };
  const waiting = async () =>
    ReviewChangesSchema.parse(
      await json("/timeline/changes?composition=index.html", "POST", {
        view: "review",
      }),
    ).changes;
  const revision = async () =>
    TimelineViewSchema.parse(await json("/timeline")).revision;
  try {
    const { id } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", { action: "generate", transcriptId: id });
    await json("/captions", "POST", {
      action: "word",
      transcriptId: id,
      wordId: "w2",
      text: "Rooms",
    });
    expect(await waiting()).toEqual([]);

    const captions = TimelineViewSchema.parse(
      await json("/timeline"),
    ).timeline.clips.find(({ captions }) => captions)!.id;

    const word = {
      action: "word",
      transcriptId: id,
      wordId: "w1",
      text: "Made",
    };
    const layout = {
      action: "layout",
      transcriptId: id,
      lines: [["w1"], ["w2", "w3"], ["w4", "w5"], ["w6", "w7"]],
    };
    for (const [path, body, label] of [
      ["/captions", word, "Edit a caption word"],
      ["/captions", layout, "Change caption layout"],
    ] as const) {
      await agent(path, body);
      const changes = await waiting();
      expect(changes).toMatchObject([{ label, clipIds: [captions] }]);
      await json("/review/changes/accept", "POST");
      expect(await waiting()).toEqual([]);
    }

    for (const [command, label] of [
      [
        { type: "setMarker", id: "hook", frame: 45, name: "Hook" },
        "Set marker at 00:00:01:15",
      ],
      [{ type: "setTrack", index: 0, name: "Camera" }, "Camera"],
    ] as const) {
      await agent("/commands", {
        expectedRevision: await revision(),
        commands: [command],
      });
      const [change, ...rest] = await waiting();
      expect(rest).toEqual([]);
      expect(change!.label).toContain(label);
      await json("/history/undo", "POST", { entryId: change!.historyId });
      expect(await waiting()).toEqual([]);
    }

    // Put back by hand, a change leaves Review whatever else the owner has changed since.
    const own = async (command: unknown) =>
      json("/commands", "POST", {
        expectedRevision: await revision(),
        commands: [command],
      });
    await agent("/commands", {
      expectedRevision: await revision(),
      commands: [{ type: "setMarker", id: "beat", frame: 60, name: "Beat" }],
    });
    await agent("/captions", { ...word, wordId: "w4", text: "Then" });
    expect(await waiting()).toHaveLength(2);
    await own({ type: "setRange", in: 10, out: 60 });
    await own({ type: "removeMarker", id: "beat" });
    await json("/captions", "POST", { ...word, wordId: "w5", text: "Mine" });
    await json("/captions", "POST", {
      ...word,
      wordId: "w4",
      text: words[3]!.text,
    });
    expect(await waiting()).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("captions keep short words, sped up too, and leave out what a cut left of one", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: [
          { id: "w1", text: "It", start: 1, end: 1.045 },
          { id: "w2", text: "costs", start: 1.05, end: 1.4 },
          { id: "w3", text: "a", start: 1.4, end: 1.43 },
          { id: "w4", text: "lot.", start: 1.43, end: 2 },
          { id: "w5", text: "Gone.", start: 4, end: 4.6 },
        ],
      }),
    );
    const generate = async () =>
      CaptionsViewSchema.parse(
        await json("/captions", "POST", {
          action: "generate",
          transcriptId: transcript.id,
        }),
      ).cues.map(({ text }) => text);
    const path = join(project.path, "index.html");
    expect(await generate()).toEqual(["It costs a lot.", "Gone."]);
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace(
        'data-start="0" data-duration="12"',
        'data-start="0" data-duration="6" data-playback-rate="2"',
      ),
    );
    expect(await generate()).toEqual(["It costs a lot.", "Gone."]);
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace(
        'data-start="0" data-duration="6" data-playback-rate="2"',
        'data-start="0" data-duration="2" data-playback-rate="6"',
      ),
    );
    expect((await generate()).join(" ")).toBe("It costs a lot. Gone.");
    await writeFile(
      path,
      source
        .replace(
          'data-duration="12" data-track',
          'data-duration="3" data-track',
        )
        .replace(
          "</main>",
          '<video id="scrap" class="clip" src="talk.mp4" data-start="3" data-duration="0.033333" data-media-start="4.283333" data-track-index="0"></video></main>',
        ),
    );
    expect(await generate()).toEqual(["It costs a lot."]);
    // A video that opens on a frame of "Gone." captions it only in the talk.
    await writeFile(
      path,
      source.replace(
        /<video.*<\/video>/,
        '<video id="scrap" class="clip" src="talk.mp4" data-start="0" data-duration="0.033333" data-media-start="4.283333" data-track-index="0"></video><video id="talk" class="clip" src="talk.mp4" data-start="0.033333" data-duration="11.966667" data-track-index="0"></video>',
      ),
    );
    expect(await generate()).toEqual(["It costs a lot.", "Gone."]);
  } finally {
    await fixture.close();
  }
});

test("captions written before short words were kept still follow a script cut, and gain those words", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const path = join(project.path, "index.html");
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace(
        'data-start="0" data-duration="12"',
        'data-start="0" data-duration="6" data-playback-rate="2"',
      ),
    );
    const spoken = [
      { id: "w1", text: "It", start: 1, end: 1.4 },
      { id: "w2", text: "costs", start: 1.4, end: 1.9 },
      { id: "w4", text: "lot.", start: 1.96, end: 2.5 },
      { id: "w5", text: "Really.", start: 4, end: 4.6 },
    ];
    const { id } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: spoken,
      }),
    );
    await json("/captions", "POST", { action: "generate", transcriptId: id });
    // The earlier file never had the short word, which its transcript holds.
    const metadata = join(project.path, "cutroom.json");
    const saved = JSON.parse(await readFile(metadata, "utf8"));
    saved.transcripts[0].words.splice(2, 0, {
      id: "w3",
      text: "a",
      start: 1.9,
      end: 1.96,
    });
    await writeFile(metadata, JSON.stringify(saved));
    const read = async () =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json("/captions")).captions[0]!;
    expect((await read()).handEdits).toEqual([]);
    await json(`/transcripts/${id}/cuts`, "POST", {
      action: "cut",
      wordIds: ["w5"],
    });
    const { cues, stale } = await read();
    expect(cues.map(({ text }) => text)).toEqual(["It costs a lot."]);
    expect(stale).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("lint names captions that miss a word the timeline plays, until they are updated or their track is locked", async () => {
  const { fixture, project, json } = await captionsFixture();
  const editor = createHyperframesApi(fixture.store, fixture.review);
  fixture.app.route("/api", editor);
  try {
    const { id } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: words.filter((word) => word.id !== "w2"),
      }),
    );
    await json("/captions", "POST", { action: "generate", transcriptId: id });
    const found = async (scope = "") => {
      const response = await fixture.app.request(
        `/api/projects/${project.id}/lint${scope}`,
      );
      return LintReportSchema.parse(await response.json()).findings.filter(
        ({ code }) => code === "captions_out_of_date",
      );
    };
    expect(await found()).toEqual([]);
    const metadata = join(project.path, "cutroom.json");
    const saved = JSON.parse(await readFile(metadata, "utf8"));
    saved.transcripts[0].words.splice(1, 0, words[1]);
    await writeFile(metadata, JSON.stringify(saved));
    const missing = [
      expect.objectContaining({
        severity: "warning",
        file: "index.html",
        message:
          'The captions for talk.mp4 are out of date. "room", spoken at 00:00:01:15, is missing before "now.".',
        fixHint: expect.stringContaining(`transcriptId ${id}.`),
      }),
    ];
    expect(await found()).toEqual(missing);
    expect(await found("?composition=index.html")).toEqual(missing);

    const lock = async (locked: boolean) => {
      const { revision, timeline } = TimelineViewSchema.parse(
        await json("/timeline"),
      );
      const { track } = timeline.clips.find(
        ({ kind }) => kind === "composition",
      )!;
      await json("/commands", "POST", {
        expectedRevision: revision,
        commands: [{ type: "setTrack", index: track, locked }],
      });
    };
    await lock(true);
    expect(await found()).toEqual([]);
    await lock(false);
    expect(await found()).toEqual(missing);

    await json("/captions", "POST", { action: "generate", transcriptId: id });
    expect(await found()).toEqual([]);
  } finally {
    await editor.dispose();
    await fixture.close();
  }
});

test("captions follow script cuts in the same undo step, and keep a corrected word", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const added = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    expect(added).toMatchObject({
      file: "compositions/captions.html",
      style: "karaoke",
      stale: false,
    });
    // A sentence end and each pause start a line; lines hold after their last word.
    expect(added.cues).toEqual([
      { start: 1, end: 3.2, text: "Make room now." },
      { start: 4, end: 5.6, text: "Cut this" },
      { start: 7, end: 8.6, text: "Keep going" },
    ]);
    const index = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    const host = index.querySelector(`#${added.clipId}`)!;
    expect(host.getAttribute("data-track-kind")).toBe("captions");
    expect(host.getAttribute("data-track-index")).toBe("1");
    expect(host.getAttribute("data-composition-src")).toBe(
      "compositions/captions.html",
    );
    expect(host.getAttribute("data-start")).toBe("1");

    await json("/captions", "POST", {
      action: "word",
      transcriptId: transcript.id,
      wordId: "w6",
      text: "Keeps",
    });
    // Cutting "Cut this" ripples the footage 1 s earlier after 4 s; the captions follow.
    await json(`/transcripts/${transcript.id}/cuts`, "POST", {
      wordIds: ["w4", "w5"],
      action: "cut",
    });
    const cut = CaptionsViewSchema.parse(
      ((await json("/captions")) as { captions: unknown[] }).captions[0],
    );
    expect(cut.stale).toBe(false);
    expect(cut.edits).toEqual({ w6: "Keeps" });
    expect(cut.cues.map((cue) => [cue.start, cue.text])).toEqual([
      [1, "Make room now."],
      [6, "Keeps going"],
    ]);
    // One undo takes back the cut and the captions that followed it.
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(
      lines(
        await readFile(
          join(project.path, "compositions/captions.html"),
          "utf8",
        ),
      ).map((line) => line.text),
    ).toEqual(["Make room now.", "Cut this", "Keeps going"]);
    // Undoing the correction and then the captions leaves the project as it was.
    for (const _ of [1, 2])
      expect(
        (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
          .status,
      ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
    expect(
      await Bun.file(join(project.path, "compositions/captions.html")).exists(),
    ).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("a Script cut and its Undo answer with the caption line to show at the playhead", async () => {
  const { fixture, project, json } = await captionsFixture();
  fixture.app.route(
    "/history",
    createProjectRoutes(
      fixture.store,
      fixture.review,
      undefined,
      undefined,
      createTimelineRoutes(fixture.store, fixture.review).timelineSnapshot,
    ),
  );
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const cutWords = (ids: string[], captionTimes: number[]) =>
      json(`/transcripts/${transcript.id}/cuts`, "POST", {
        wordIds: ids,
        action: "cut",
        captionTimes,
      });
    const undo = async (captionTimes: number[]) => {
      const response = await fixture.app.request(
        `/history/projects/${project.id}/history/undo`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ composition: "index.html", captionTimes }),
        },
      );
      return z
        .object({ nearbyCaptions: NearbyCaptionsSchema })
        .parse(await response.json()).nearbyCaptions;
    };
    const at = async (captions: NearbyCaptions, seconds: number) => {
      const view = TimelineViewSchema.parse(await json("/timeline"));
      return captionLinesAt(captions, view, seconds * 30)?.map(
        ({ html, at }) => [
          html && parseSourceDocument(html).document.body.textContent,
          Number(at.toFixed(3)),
        ],
      );
    };

    const { nearbyCaptions } = TranscriptEditSchema.parse(
      await cutWords(["w1", "w2", "w3", "w4", "w5"], [5]),
    );
    const { cues } = CaptionsViewSchema.parse(
      ((await json("/captions")) as { captions: unknown[] }).captions[0],
    );
    expect(cues).toMatchObject([{ start: 3, text: "Keep going" }]);
    expect(await at(nearbyCaptions!, 4)).toEqual([["Keep going", 1]]);

    const back = await undo([4]);
    expect(await at(back, 4.5)).toEqual([["Cut this", 0.5]]);
    // Between two lines there is no caption, and the next words are there to go on to.
    expect(await at(back, 3.5)).toEqual([[null, 0]]);
    expect(await at(back, 7.5)).toEqual([["Keep going", 0.5]]);

    // Razored in two, each clip shows its own part of the file.
    await json("/commands", "POST", {
      expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
        .revision,
      commands: [{ type: "split", clipIds: [clipId], at: 150 }],
    });
    const split = TranscriptEditSchema.parse(await cutWords(["w6"], [4]));
    expect(await at(split.nearbyCaptions!, 4.5)).toEqual([["Cut this", 0.5]]);
    expect(await at(split.nearbyCaptions!, 5.5)).toEqual([["Cut this", 1.5]]);
    expect(await at(split.nearbyCaptions!, 7.5)).toEqual([["going", 0.4]]);
  } finally {
    await fixture.close();
  }
});

test("a quote the video opens on has captions there and in the talk, corrected together", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const clip = (id: string, start: number, length: number, from: number) =>
      `<video id="${id}" class="clip" src="talk.mp4" data-start="${start}" data-duration="${length}" data-media-start="${from}" data-track-index="0"></video>`;
    await writeFile(
      join(project.path, "index.html"),
      source.replace(
        /<video.*<\/video>/,
        clip("quote", 0, 1.5, 6.9) + clip("talk", 1.5, 10.5, 0),
      ),
    );
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const edit = async (body: object) => {
      const view = CaptionsViewSchema.parse(
        await json("/captions", "POST", { transcriptId, ...body }),
      );
      expect(view.stale).toBe(false);
      return view.cues.map(({ start, text }) => [start, text]);
    };
    expect(await edit({ action: "generate" })).toEqual([
      [0.1, "Keep going"],
      [2.5, "Make room now."],
      [5.5, "Cut this"],
      [8.5, "Keep going"],
    ]);
    const corrected = await edit({
      action: "word",
      wordId: "w6",
      text: "Keeps",
    });
    expect(corrected.map(([, text]) => text)).toEqual([
      "Keeps going",
      "Make room now.",
      "Cut this",
      "Keeps going",
    ]);
    // A line split or joined in one place changes in both.
    const rest = [
      ["w1", "w2", "w3"],
      ["w4", "w5"],
    ];
    const split = await edit({
      action: "layout",
      lines: [["w6"], ["w7"], ...rest, ["w6", "w7"]],
    });
    expect(split.filter(([, text]) => text === "going")).toHaveLength(2);
    const joined = await edit({
      action: "layout",
      lines: [["w6", "w7"], ...rest, ["w6"], ["w7"]],
    });
    expect(joined).toEqual(corrected);
  } finally {
    await fixture.close();
  }
});

test("a name heard as two words is corrected in the talk and in a quote that plays all or half of it", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const heard = [
      ["Now", 1, 1.4],
      ["and", 2, 2.4],
      ["later.", 2.5, 3],
      ["Cut", 7, 7.3],
      ["room", 7.4, 7.8],
      ["works.", 7.9, 8.3],
    ] as const;
    const clip = (id: string, start: number, length: number, from: number) =>
      `<video id="${id}" class="clip" src="talk.mp4" data-start="${start}" data-duration="${length}" data-media-start="${from}" data-track-index="0"></video>`;
    const page = join(project.path, "index.html");
    await writeFile(
      page,
      source.replace(
        /<video.*<\/video>/,
        clip("quote", 0, 1.5, 6.9) + clip("talk", 1.5, 10.5, 0),
      ),
    );
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: heard.map(([text, start, end], index) => ({
          id: `w${index + 1}`,
          text,
          start,
          end,
        })),
      }),
    );
    const edit = async (body: object) => {
      const view = CaptionsViewSchema.parse(
        await json("/captions", "POST", { transcriptId, ...body }),
      );
      expect(view).toMatchObject({ stale: false, handEdits: [] });
      return view.cues.map(({ text }) => text);
    };
    const correct = (text: string) =>
      edit({ action: "words", wordIds: [["w4", "w5"]], text });
    await edit({ action: "generate" });
    expect(await correct("Cutroom")).toEqual([
      "Cutroom works.",
      "Now",
      "and later.",
      "Cutroom works.",
    ]);

    // The quote now opens on "room", so nothing there says "Cutroom".
    await writeFile(
      page,
      (await readFile(page, "utf8")).replace(
        'data-media-start="6.9"',
        'data-media-start="7.35"',
      ),
    );
    const half = ["room works.", "Now", "and later.", "Cutroom works."];
    expect(await edit({ action: "generate" })).toEqual(half);
    expect(await correct("CutRoom")).toEqual(
      half.map((line) => line.replace("Cutroom", "CutRoom")),
    );
  } finally {
    await fixture.close();
  }
});

test("importing a script again makes its captions follow the new words and clears their corrections, in one undo step", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    await json("/captions", "POST", {
      action: "word",
      transcriptId: transcript.id,
      wordId: "w6",
      text: "Keeps",
    });
    await json("/captions", "POST", {
      action: "transform",
      transcriptId: transcript.id,
      wordIds: ["w4"],
      transform: { x: 24 },
    });
    const captions = async () =>
      CaptionsViewSchema.parse(
        ((await json("/captions")) as { captions: unknown[] }).captions[0],
      );
    const corrected = await captions();
    // A fresh transcription numbers its words from the start again, so "w6" names another word.
    const retranscribed = words.map((word) => ({
      ...word,
      text: word.text.toLowerCase(),
    }));
    const replaced = TranscriptImportedSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: retranscribed,
      }),
    );
    expect(replaced).toMatchObject({
      id: transcript.id,
      replaced: true,
      captionCorrectionsCleared: 2,
    });
    const followed = await captions();
    expect(followed).toMatchObject({ edits: {}, wordTransforms: {} });
    expect(followed.cues.map((cue) => cue.text)).toEqual([
      "make room now.",
      "cut this",
      "keep going",
    ]);
    const history = z
      .object({ entries: z.array(z.object({ label: z.string() })) })
      .parse(await json("/history")).entries;
    expect(history.at(-1)?.label).toBe(
      "Replace transcript, clearing 2 caption corrections",
    );
    // One undo brings back the words, the captions and their corrections.
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await captions()).toEqual(corrected);
  } finally {
    await fixture.close();
  }
});

const damages = {
  "a hand edit breaks their corrections": (html: string) =>
    html.replace(
      "data-caption-style=",
      'data-caption-word-edits="{broken" data-caption-style=',
    ),
  "their file is gone": () => null,
  "a hand edit removes their marker": (html: string) =>
    html.replace("data-cutroom-captions=", "data-other="),
};

test.each(Object.entries(damages))(
  "importing a script again is refused while its captions can't be read back, and changes nothing: %s",
  async (_, damage) => {
    const { fixture, project, json } = await captionsFixture();
    try {
      const transcript = TranscriptSchema.parse(
        await json("/transcripts/import", "POST", {
          mediaPath: "talk.mp4",
          words,
        }),
      );
      const placed = CaptionsViewSchema.parse(
        await json("/captions", "POST", {
          action: "generate",
          transcriptId: transcript.id,
        }),
      );
      const file = join(project.path, placed.file);
      const damaged = damage(await readFile(file, "utf8"));
      if (damaged === null) await rm(file);
      else await writeFile(file, damaged);
      const before = await Promise.all(
        ["index.html", "cutroom.json"].map((file) =>
          readFile(join(project.path, file), "utf8"),
        ),
      );
      const response = await fixture.request(
        `/projects/${project.id}/transcripts/import`,
        "POST",
        {
          mediaPath: "talk.mp4",
          words: words.map((word) => ({
            ...word,
            text: word.text.toLowerCase(),
          })),
        },
      );
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("cannot be read back");
      expect(
        await Promise.all(
          ["index.html", "cutroom.json"].map((file) =>
            readFile(join(project.path, file), "utf8"),
          ),
        ),
      ).toEqual(before);
    } finally {
      await fixture.close();
    }
  },
);

test("transcript text is written as text, never as markup", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const hostile =
      '</span><script>alert("x")</script><img src=x onerror=alert(1)>';
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: [{ id: 'a"b<c>', text: hostile, start: 1, end: 2 }],
      }),
    );
    const view = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const html = await readFile(join(project.path, view.file), "utf8");
    const template =
      parseSourceDocument(html).document.querySelector("template")!;
    const { document } = parseSourceDocument(template.innerHTML);
    expect(document.querySelectorAll("script, img")).toHaveLength(0);
    expect(document.querySelector(".caption-word")?.textContent).toBe(hostile);
    expect(
      document.querySelector(".caption-word")?.getAttribute("data-word-id"),
    ).toBe('a"b<c>');
    expect(view.cues[0]?.text).toBe(hostile);
  } finally {
    await fixture.close();
  }
});

test("lines break at sentences and pauses, into the fewest even lines, at a clause end when it costs little balance", () => {
  let at = 0;
  const spoken = (text: string, pause = 0) =>
    text.split(" ").map((word, index) => {
      at += index === 0 ? pause : 0.05;
      const start = at;
      at += 0.25;
      return { id: `${start}`, text: word, start, end: at };
    });
  const words = [
    ...spoken("And so my fellow Americans,"),
    ...spoken("ask not", 0.3),
    ...spoken("what your country can do for you,", 1),
    ...spoken("ask what you can do for your country."),
    ...spoken("Thank you."),
  ];
  const lines = (frame: { width: number; height: number }) =>
    groupWords(words, frame).map((line) =>
      line.words.map((word) => word.text).join(" "),
    );
  expect(lines({ width: 1920, height: 1080 })).toEqual([
    "And so my fellow Americans, ask not",
    "what your country can do for you,",
    "ask what you can do for your country.",
    "Thank you.",
  ]);
  // A vertical frame holds fewer characters a line; a long phrase splits into even lines.
  const narrow = [
    "And so my fellow",
    "Americans, ask not",
    "what your country can do",
    "for you, ask what you",
    "can do for your country.",
    "Thank you.",
  ];
  expect(lines({ width: 1080, height: 1920 })).toEqual(narrow);
  // A square frame's caption box is as narrow as a vertical frame's.
  expect(lines({ width: 1080, height: 1080 })).toEqual(narrow);
  // Between square and 16:9, a line holds as much as the frame's width allows.
  expect(lines({ width: 1620, height: 1080 })).toEqual([
    "And so my fellow Americans, ask not",
    "what your country can do",
    "for you, ask what you",
    "can do for your country.",
    "Thank you.",
  ]);
  // A clause end is the better break when it costs little balance.
  at = 0;
  const clause = spoken(
    "what your country you, ask what you can do for your country.",
  );
  expect(
    groupWords(clause, { width: 1920, height: 1080 }).map((line) =>
      line.words.map((word) => word.text).join(" "),
    ),
  ).toEqual([
    "what your country you,",
    "ask what you can do for your country.",
  ]);
});

test("Arabic captions read right to left, and Chinese ones have no spaces but those a subtitle file has", async () => {
  const { fixture, project, json } = await captionsFixture();
  const captioned = async (path: string, body: unknown) => {
    const { id } = z
      .object({ id: z.string() })
      .parse(await json(path, "POST", body));
    const { cues, file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", { action: "generate", transcriptId: id }),
    );
    const html = await readFile(join(project.path, file), "utf8");
    return { file, html, text: cues.map((cue) => cue.text) };
  };
  const spoken = (text: string) => ({
    mediaPath: "talk.mp4",
    replace: true,
    words: text.split(" ").map((word, at) => ({
      id: `w${at}`,
      text: word,
      start: at / 2,
      end: at / 2 + 0.4,
    })),
  });
  const subtitles = {
    mediaPath: "talk.mp4",
    format: "srt",
    text: "1\n00:00:00,000 --> 00:00:03,000\n你好 世界\n",
  };
  try {
    const fromFile = await captioned("/transcripts/subtitles", subtitles);
    expect(fromFile.text).toEqual(["你好 世界"]);

    const chinese = await captioned(
      "/transcripts/import",
      spoken("今 天 用 Cutroom 剪 辑 。 很 好 ！"),
    );
    expect(chinese.text).toEqual(["今天用 Cutroom 剪辑。", "很好！"]);
    expect(lines(chinese.html).map(({ text }) => text)).toEqual(chinese.text);
    // Captions from before 2027 had a space between all words. They are not hand edits.
    await writeFile(
      join(project.path, chinese.file),
      chinese.html
        .replaceAll(/;padding:[\d.em ]+"/g, '"')
        .replaceAll("</span><span", "</span> <span"),
    );
    const { captions } = z
      .object({ captions: z.array(CaptionsViewSchema) })
      .parse(await json("/captions"));
    expect(captions.map(({ handEdits }) => handEdits)).toEqual([[]]);

    const arabic = await captioned(
      "/transcripts/import",
      spoken("مرحبا بالعالم اليوم"),
    );
    expect(arabic.text).toEqual(["مرحبا بالعالم اليوم"]);
    expect(arabic.html).toContain('dir="auto"');
    const english = await captioned("/transcripts/import", spoken("Hello you"));
    expect(english.html).not.toContain("dir=");
  } finally {
    await fixture.close();
  }
});

test("imported subtitles keep their cues as caption lines, timed as written, in and out of Cutroom", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const srt =
      "1\n00:00:00,200 --> 00:00:03,000\n<i>And so,</i> my fellow Americans:\n\n" +
      "2\n00:00:03,300 --> 00:00:04,400\nask not\n";
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/subtitles", "POST", {
        mediaPath: "talk.mp4",
        format: "srt",
        text: srt,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    expect(await json(`/captions/${transcript.id}/export?format=vtt`)).toEqual({
      format: "vtt",
      filename: "talk.vtt",
      text: "WEBVTT\n\n00:00:00.200 --> 00:00:03.000\nAnd so, my fellow Americans:\n\n00:00:03.300 --> 00:00:04.400\nask not\n",
    });
    const refused = await fixture.request(
      `/projects/${project.id}/transcripts/subtitles`,
      "POST",
      {
        mediaPath: "talk.mp4",
        format: "vtt",
        text: "00:00.000 --> 00:01.000\nNo header\n",
      },
    );
    expect(refused.status).toBe(400);
  } finally {
    await fixture.close();
  }
});

test("a split captions clip exports every piece, one cue where its pieces meet and each part at its own time once moved apart", async () => {
  const { project, fixture, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/subtitles", "POST", {
        mediaPath: "talk.mp4",
        format: "srt",
        text: "1\n00:00:00,500 --> 00:00:02,000\nMake room\n\n2\n00:00:02,500 --> 00:00:04,000\nCut these words\n\n3\n00:00:04,500 --> 00:00:06,000\nKeep the ending\n",
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const edit = async (commands: unknown[]) =>
      json("/commands", "POST", {
        expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
          .revision,
        commands,
      });
    const srt = async () =>
      z
        .object({ text: z.string() })
        .parse(await json(`/captions/${transcript.id}/export?format=srt`)).text;
    const whole = await srt();
    await edit([{ type: "split", at: 90, clipIds: [clipId] }]);
    expect(await srt()).toBe(whole);
    const { timeline } = TimelineViewSchema.parse(await json("/timeline"));
    const later = timeline.clips.find(
      (clip) => clip.kind === "composition" && clip.id !== clipId,
    )!;
    await edit([
      { type: "move", clipIds: [later.id], by: 30 },
      { type: "trim", clipId, edge: "end", to: 84 },
    ]);
    expect(await srt()).toBe(
      [
        "1\n00:00:00,500 --> 00:00:02,000\nMake room\n",
        "2\n00:00:02,500 --> 00:00:02,800\nCut these words\n",
        "3\n00:00:04,000 --> 00:00:05,000\nCut these words\n",
        "4\n00:00:05,500 --> 00:00:07,000\nKeep the ending\n",
      ].join("\n"),
    );
    // An agent listing the captions reads the same lines.
    const { captions } = z
      .object({ captions: z.array(CaptionsViewSchema) })
      .parse(await json("/captions"));
    expect(captions[0]!.cues.map(({ text }) => text)).toEqual([
      "Make room",
      "Cut these words",
      "Cut these words",
      "Keep the ending",
    ]);
  } finally {
    await fixture.close();
  }
});

test("captions read for a stretch give its lines across a split clip, and sending some lines back leaves the others", async () => {
  const { fixture, json, project } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/subtitles", "POST", {
        mediaPath: "talk.mp4",
        format: "srt",
        text: "1\n00:00:00,500 --> 00:00:02,000\nMake room\n\n2\n00:00:02,500 --> 00:00:04,000\nCut these words\n\n3\n00:00:04,500 --> 00:00:06,000\nKeep the ending\n",
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const read = async (query = "") =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json(`/captions${query}`)).captions[0]!;
    const texts = async (query?: string) =>
      (await read(query)).cues.map(({ text }) => text);
    const layout = (lines: string[][]) => ({
      action: "layout",
      transcriptId: transcript.id,
      lines,
    });
    const whole = await read();
    const { lines } = whole.layout;

    await json("/captions", "POST", layout([lines[1]!.slice(0, 1)]));
    expect(await texts()).toEqual([
      "Make room",
      "Cut",
      "these words",
      "Keep the ending",
    ]);
    await json("/captions", "POST", layout([lines[1]!]));
    expect((await read()).layout).toEqual(whole.layout);
    const skipped = await fixture.request(
      `/projects/${project.id}/captions`,
      "POST",
      layout([lines[0]!, lines[2]!]),
    );
    expect(skipped.status).toBe(422);

    await json("/commands", "POST", {
      expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
        .revision,
      commands: [{ type: "split", at: 90, clipIds: [clipId] }],
    });
    expect(await texts()).toEqual(whole.cues.map(({ text }) => text));
    const ending = await read("?from=4.6&to=6");
    expect(ending.cues.map(({ text }) => text)).toEqual(["Keep the ending"]);
    expect(ending.layout.lines).toEqual([lines[2]!]);
    expect((await read("?from=2.2&to=2.4")).layout.lines).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("caption lines leave cut words out, and restoring a cut brings its words back between the chosen breaks", async () => {
  const { fixture, json, project } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/subtitles", "POST", {
        mediaPath: "talk.mp4",
        format: "srt",
        text: "1\n00:00:00,500 --> 00:00:04,000\nMake room and cut these words\n\n2\n00:00:04,500 --> 00:00:06,000\nKeep the ending\n",
      }),
    );
    const ids = transcript.words.map(({ id }) => id);
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const lines = async () =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json("/captions")).captions[0]!.layout.lines;
    const cut = (action: "cut" | "restore") =>
      json(`/transcripts/${transcript.id}/cuts`, "POST", {
        action,
        wordIds: [ids[2], ids[3]],
      });
    const layout = (sent: string[][]) =>
      fixture.request(`/projects/${project.id}/captions`, "POST", {
        action: "layout",
        transcriptId: transcript.id,
        lines: sent,
      });
    const [make, room, , , these, words, ...ending] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
      ...string[],
    ];

    await cut("cut");
    expect((await lines()).flat()).toEqual([
      make,
      room,
      these,
      words,
      ...ending,
    ]);
    const withCutWords = await layout([ids.slice(0, 5), ids.slice(5)]);
    expect(withCutWords.status).toBe(422);
    expect(await withCutWords.text()).toContain("Cut words are not in the");

    const chosen = [[make], [room, these, words], ending];
    expect((await layout(chosen)).status).toBe(200);
    expect(await lines()).toEqual(chosen);
    await cut("restore");
    const restored = await lines();
    expect(restored.flat()).toEqual(ids);
    expect(restored[0]).toEqual([make]);
  } finally {
    await fixture.close();
  }
});

test("the preview gives each piece of razored captions only the lines it shows", async () => {
  const { fixture, project, json } = await captionsFixture();
  const editor = createHyperframesApi(fixture.store, fixture.review);
  fixture.app.route("/editor", editor);
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId, file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const pieces = async () => {
      const response = await fixture.app.request(
        `/editor/projects/${project.id}/preview`,
      );
      const { document } = parseSourceDocument(await response.text());
      return [...document.querySelectorAll(".caption-stage")].map((stage) =>
        [...stage.querySelectorAll(".caption-group")].map(
          (line) => line.textContent,
        ),
      );
    };
    const all = ["Make room now.", "Cut this", "Keep going"];
    expect(await pieces()).toEqual([all]);

    // The razor lands inside the second line, which both of its pieces show.
    await json("/commands", "POST", {
      expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
        .revision,
      commands: [{ type: "split", clipIds: [clipId], at: 135 }],
    });
    expect(await pieces()).toEqual([
      ["Make room now.", "Cut this"],
      ["Cut this", "Keep going"],
    ]);

    // A stylesheet that counts the lines needs them all.
    const path = join(project.path, file);
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace(
        "</style>",
        ".caption-group:nth-child(2){color:red}</style>",
      ),
    );
    expect(await pieces()).toEqual([all, all]);
  } finally {
    await editor.dispose();
    await fixture.close();
  }
});

test("a razor alone leaves exported subtitles as they were, at 29.97 fps and between repeated lines", async () => {
  const { project, fixture, json } = await captionsFixture();
  try {
    const exports = async (transcriptId: string) => {
      const text = async (format: string) =>
        z
          .object({ text: z.string() })
          .parse(
            await json(`/captions/${transcriptId}/export?format=${format}`),
          ).text;
      return [await text("srt"), await text("vtt")];
    };
    const razor = async (at: number) => {
      const { revision, timeline } = TimelineViewSchema.parse(
        await json("/timeline"),
      );
      const piece = timeline.clips.find(
        (clip) =>
          clip.kind === "composition" &&
          clip.start < at &&
          at < clip.start + clip.duration,
      )!;
      await json("/commands", "POST", {
        expectedRevision: revision,
        commands: [{ type: "split", at, clipIds: [piece.id] }],
      });
    };
    const captioned = async (text: string) => {
      const transcript = TranscriptSchema.parse(
        await json("/transcripts/subtitles", "POST", {
          mediaPath: "talk.mp4",
          format: "srt",
          text,
        }),
      );
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      });
      return transcript.id;
    };

    // Two lines that read the same stay two cues when a razor lands where one hands over to the other.
    const repeated = await captioned(
      "1\n00:00:01,000 --> 00:00:02,000\nYeah\n\n2\n00:00:02,000 --> 00:00:03,000\nYeah\n\n3\n00:00:03,000 --> 00:00:04,000\nNo\n",
    );
    const whole = await exports(repeated);
    await razor(60);
    expect(await exports(repeated)).toEqual(whole);

    // At 30000/1001 a piece's end and the next piece's start can round a microsecond apart.
    const path = join(project.path, "index.html");
    await writeFile(
      path,
      source.replace(
        'data-duration="12"',
        'data-fps="30000/1001" data-duration="12"',
      ),
    );
    const ntsc = await captioned(
      "1\n00:00:02,500 --> 00:00:04,000\nCut these words\n",
    );
    const before = await exports(ntsc);
    for (let frame = 76; frame < 120; frame++) await razor(frame);
    expect(await exports(ntsc)).toEqual(before);
  } finally {
    await fixture.close();
  }
});

test("a name misheard throughout is corrected in one undo step, cut words and punctuation included", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const heard = ["Meet", "cutrum.", "Cutrum", "cuts", "“cutrum”", "now"];
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: words.slice(0, heard.length).map((word, index) => ({
          ...word,
          text: heard[index]!,
        })),
      }),
    );
    const ids = transcript.words.map(({ id }) => id);
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const shown = async () =>
      CaptionsViewSchema.parse(
        ((await json("/captions")) as { captions: unknown[] }).captions[0],
      )
        .cues.map(({ text }) => text)
        .join(" ");
    const cut = (action: "cut" | "restore") =>
      json(`/transcripts/${transcript.id}/cuts`, "POST", {
        action,
        wordIds: [ids[4]],
      });
    await cut("cut");
    await json("/captions", "POST", {
      action: "words",
      transcriptId: transcript.id,
      wordIds: [ids[1], ids[2], ids[4]],
      text: "Cutroom",
    });
    expect(await shown()).toBe("Meet Cutroom. Cutroom cuts now");
    await cut("restore");
    expect(await shown()).toBe("Meet Cutroom. Cutroom cuts “Cutroom” now");
    for (let step = 0; step < 2; step++)
      expect(
        (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
          .status,
      ).toBe(200);
    expect(await shown()).toBe("Meet cutrum. Cutrum cuts now");
  } finally {
    await fixture.close();
  }
});

test("a name heard as two words is corrected everywhere at once, and follows cuts as one word", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const heard = [
      ["Open", 1, 1.4],
      ["“Cut", 1.5, 1.8],
      ["Room”.", 1.9, 2.6],
      ["Cutroom", 4, 4.5],
      ["and", 4.6, 5],
      ["cut", 5.1, 5.4],
      ["room", 5.5, 6],
    ] as const;
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: heard.map(([text, start, end], index) => ({
          id: `w${index + 1}`,
          text,
          start,
          end,
        })),
      }),
    );
    const ids = transcript.words.map(({ id }) => id);
    const captions = async () =>
      CaptionsViewSchema.parse(
        ((await json("/captions")) as { captions: unknown[] }).captions[0],
      );
    const shown = async () => (await captions()).cues.map(({ text }) => text);
    const correct = (text: string) =>
      json("/captions", "POST", {
        action: "words",
        transcriptId: transcript.id,
        wordIds: [[ids[1], ids[2]], ids[3], [ids[5], ids[6]]],
        text,
      });
    const cut = (action: "cut" | "restore", ...at: number[]) =>
      json(`/transcripts/${transcript.id}/cuts`, "POST", {
        action,
        wordIds: at.map((index) => ids[index]),
      });
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const before = await captions();

    for (const wordIds of [[[ids[1], ids[3]]], [[ids[2], ids[1]]]]) {
      const refused = await fixture.request(
        `/projects/${project.id}/captions`,
        "POST",
        {
          action: "words",
          transcriptId: transcript.id,
          wordIds,
          text: "Kutroom",
        },
      );
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain(
        "must be one run of neighbouring transcript words, in order",
      );
    }
    expect(await captions()).toEqual(before);

    await correct("Kutroom");
    const after = await captions();
    expect(after.cues).toEqual([
      { ...before.cues[0]!, text: "Open “Kutroom”." },
      { ...before.cues[1]!, text: "Kutroom and Kutroom" },
    ]);
    expect(after).toMatchObject({ stale: false, handEdits: [] });

    await cut("cut", 0);
    expect(await shown()).toEqual(["“Kutroom”.", "Kutroom and Kutroom"]);
    await cut("cut", 5, 6);
    expect(await shown()).toEqual(["“Kutroom”.", "Kutroom and"]);
    // A half left playing shows what was said, since the word that spoke for it is gone.
    await cut("restore", 5, 6);
    await cut("cut", 1, 5);
    const halves = await captions();
    expect(halves.cues.map(({ text }) => text)).toEqual([
      "Room”.",
      "Kutroom and room",
    ]);
    expect(halves).toMatchObject({
      stale: false,
      handEdits: [],
      edits: { [ids[2]!]: "" },
    });
    await cut("restore", 0, 1, 5);
    expect(await captions()).toMatchObject({
      cues: after.cues,
      stale: false,
      handEdits: [],
    });
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    expect((await captions()).cues).toEqual(after.cues);

    const view = async () => TimelineViewSchema.parse(await json("/timeline"));
    const { timeline } = await view();
    const { track } = timeline.clips.find(({ id }) => id === before.clipId)!;
    for (const command of [
      { type: "setTrack", index: track, locked: true },
      { type: "removeRange", from: 90, to: 110, ripple: true },
    ])
      await json("/commands", "POST", {
        expectedRevision: (await view()).revision,
        commands: [command],
      });
    await json("/captions", "POST", {
      action: "word",
      transcriptId: transcript.id,
      wordId: ids[0],
      text: "Start",
    });
    expect(await captions()).toMatchObject({ stale: true, handEdits: [] });
    for (let step = 0; step < 3; step++)
      await fixture.request(`/projects/${project.id}/history/undo`, "POST");

    await correct("Cut Room");
    expect(await shown()).toEqual([
      "Open “Cut Room”.",
      "Cut Room and Cut Room",
    ]);
    await fixture.request(`/projects/${project.id}/history/undo`, "POST");
    expect((await captions()).cues).toEqual(after.cues);
  } finally {
    await fixture.close();
  }
});

test("restoring script words brings back their caption corrections", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    await json("/captions", "POST", {
      action: "word",
      transcriptId: transcript.id,
      wordId: "w4",
      text: "Remove",
    });
    // Older caption files stored the correction only in the rendered word.
    const file = join(project.path, "compositions/captions.html");
    const current = await readFile(file, "utf8");
    const legacy = current.replace(/ data-caption-word-edits="[^"]*"/, "");
    expect(legacy).not.toBe(current);
    await writeFile(file, legacy);
    const cuts = `/transcripts/${transcript.id}/cuts`;
    const edit = async (action: "cut" | "restore") =>
      json(cuts, "POST", { action, wordIds: ["w4", "w5"] });
    const read = async () =>
      CaptionsViewSchema.parse(
        ((await json("/captions")) as { captions: unknown[] }).captions[0],
      );
    await edit("cut");
    expect((await read()).cues.map(({ text }) => text)).toEqual([
      "Make room now.",
      "Keep going",
    ]);
    await edit("restore");
    const restored = await read();
    expect(restored.edits).toEqual({ w4: "Remove" });
    expect(restored.cues.map(({ text }) => text)).toEqual([
      "Make room now.",
      "Remove this",
      "Keep going",
    ]);
    // Restoring opens time inside the captions clip, which still plays them as one clip.
    expect(
      parseSourceDocument(
        await readFile(join(project.path, "index.html"), "utf8"),
      ).document.querySelectorAll('[data-track-kind="captions"]'),
    ).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("cutting every script word clears the captions and can be undone", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const before = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    await json(`/transcripts/${transcript.id}/cuts`, "POST", {
      action: "cut",
      wordIds: words.map(({ id }) => id),
    });
    const read = async () =>
      CaptionsViewSchema.parse(
        ((await json("/captions")) as { captions: unknown[] }).captions[0],
      );
    await expect(read()).resolves.toMatchObject({ stale: false, cues: [] });
    expect(
      lines(await readFile(join(project.path, before.file), "utf8")),
    ).toEqual([]);
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    await expect(read()).resolves.toEqual(before);
  } finally {
    await fixture.close();
  }
});

test("join still refuses a captions file with authored markup", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    await writeFile(
      join(project.path, "index.html"),
      source.replace('class="clip"', 'class="clip" style="position:absolute"'),
    );
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const { revision } = TimelineViewSchema.parse(await json("/timeline"));
    const cut = TimelineViewSchema.parse(
      await json("/commands", "POST", {
        expectedRevision: revision,
        commands: [{ type: "split", at: 90, clipIds: ["talk"] }],
      }),
    );
    const [left, right] = cut.timeline.clips.filter(
      ({ src }) => src === "talk.mp4",
    );
    const path = join(project.path, file);
    const withScript = (await readFile(path, "utf8")).replace(
      "</template>",
      '<script>document.querySelectorAll("video")[1].style.opacity = "0.5"</script></template>',
    );
    await writeFile(path, withScript);

    const joined = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        expectedRevision: cut.revision,
        commands: [{ type: "join", from: left!.id, to: right!.id }],
      },
    );
    expect(joined.status).toBe(422);
    expect(await joined.json()).toMatchObject({
      code: "unsupported",
      error: expect.stringContaining("the source uses a scene"),
    });
    expect(await readFile(path, "utf8")).toBe(withScript);
  } finally {
    await fixture.close();
  }
});

test("a captions split the owner made stays through Script cuts and restores, its pieces in step", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const { revision } = TimelineViewSchema.parse(await json("/timeline"));
    await json("/commands", "POST", {
      expectedRevision: revision,
      commands: [{ type: "split", at: 180, clipIds: [clipId] }],
    });
    // Each piece as [start, end, the captions time it starts at].
    const pieces = async () =>
      [
        ...parseSourceDocument(
          await readFile(join(project.path, "index.html"), "utf8"),
        ).document.querySelectorAll('[data-track-kind="captions"]'),
      ].map((piece) => {
        const start = Number(piece.getAttribute("data-start"));
        return [
          start,
          start + Number(piece.getAttribute("data-duration")),
          Number(piece.getAttribute("data-playback-start") ?? 0),
        ];
      });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      json(`/transcripts/${transcript.id}/cuts`, "POST", { action, wordIds });
    expect(await pieces()).toEqual([
      [1, 6, 0],
      [6, 8.6, 5],
    ]);
    // The cut takes 0.5 s before the second piece, which plays the captions from that much sooner.
    await edit("cut", "w2");
    expect(await pieces()).toEqual([
      [1, 5.5, 0],
      [5.5, 8.1, 4.5],
    ]);
    await edit("restore", "w2");
    expect(await pieces()).toEqual([
      [1, 6, 0],
      [6, 8.6, 5],
    ]);
    // A word in the second piece, cut and restored again and again, leaves it as long as it was.
    for (let round = 0; round < 3; round++) {
      await edit("cut", "w6");
      await edit("restore", "w6");
    }
    expect(await pieces()).toEqual([
      [1, 6, 0],
      [6, 8.6, 5],
    ]);
    // So does a word in each of three pieces.
    await json("/commands", "POST", {
      expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
        .revision,
      commands: [{ type: "split", at: 90, clipIds: [clipId] }],
    });
    const three = await pieces();
    expect(three).toEqual([
      [1, 3, 0],
      [3, 6, 2],
      [6, 8.6, 5],
    ]);
    await edit("cut", "w2", "w4", "w6");
    await edit("restore", "w2", "w4", "w6");
    expect(await pieces()).toEqual(three);
    // With every word of the first piece cut, the second shows the captions from their first line.
    const { words: left } = TranscriptViewSchema.parse(
      await edit("cut", "w1", "w2", "w3", "w4", "w5"),
    );
    const [only] = await pieces();
    expect(await pieces()).toHaveLength(1);
    expect(only![0]).toBe(left.find(({ id }) => id === "w6")!.timelineStart!);
    expect(only![2]).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("a Script cut takes a captions piece it covers alone, leaving its linked footage and other clips", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const view = async () => TimelineViewSchema.parse(await json("/timeline"));
    const edit = async (...commands: unknown[]) =>
      json("/commands", "POST", {
        expectedRevision: (await view()).revision,
        commands,
      });
    await edit(
      { type: "split", at: 180, clipIds: [clipId] },
      { type: "split", at: 90, clipIds: [clipId] },
    );
    // The middle piece, 3 s to 6 s, is linked to the 12 s talk.
    const { timeline } = await view();
    const track = timeline.clips.find((clip) => clip.id === clipId)!.track;
    const middle = timeline.clips.find(
      (clip) => clip.track === track && clip.start === 90,
    )!;
    await edit({ type: "link", clipIds: [middle.id, "talk"] });
    const cut = (...wordIds: string[]) =>
      fixture.request(
        `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
        "POST",
        {
          action: "cut",
          wordIds,
        },
      );

    // A hand-placed title on another track that only follows still refuses the cut.
    await edit(
      {
        type: "setTrack",
        index: 5,
        kind: "video",
        name: "Titles",
        autoSelect: false,
      },
      {
        type: "insert",
        track: 5,
        at: 100,
        clip: { kind: "title", id: "held", text: "Held", duration: 30 },
      },
    );
    const refused = await cut("w3", "w4", "w5", "w6");
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain(
      "Would also remove 1 clip on Titles",
    );
    await edit({ type: "remove", clipIds: ["held"] });

    // "now." to "Keep", 2.1 s to 7.4 s, covers the middle piece: it goes, and the talk only
    // loses the cut time.
    const response = await cut("w3", "w4", "w5", "w6");
    expect(response.status, await response.text()).toBe(200);
    const talk = (await view()).timeline.clips.filter(
      (clip) => clip.src === "talk.mp4",
    );
    expect(talk.map((clip) => [clip.start, clip.duration])).toEqual([
      [0, 63],
      [63, 360 - 63 - 159],
    ]);
  } finally {
    await fixture.close();
  }
});

test("caption word transforms merge by property and follow words through Cut, Restore and Undo", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const before = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const edit = async (wordIds: string[], transform: unknown) =>
      CaptionsViewSchema.parse(
        await json("/captions", "POST", {
          action: "transform",
          transcriptId: transcript.id,
          wordIds,
          transform,
        }),
      );
    await edit(["w4", "w5"], { x: 24, scale: 1.25 });
    const changed = await edit(["w4"], { y: -18, rotation: 12 });
    expect(changed.cues).toEqual(before.cues);
    expect(changed.wordTransforms).toEqual({
      w4: { x: 24, y: -18, scale: 1.25, rotation: 12 },
      w5: { x: 24, scale: 1.25 },
    });
    const saved = join(project.path, before.file);
    const html = await readFile(saved, "utf8");
    expect(html).toContain("translate:24px -18px;scale:1.25;rotate:12deg");
    for (const action of ["cut", "restore"])
      await json(`/transcripts/${transcript.id}/cuts`, "POST", {
        action,
        wordIds: ["w4", "w5"],
      });
    expect(await readFile(saved, "utf8")).toContain(
      "translate:24px -18px;scale:1.25;rotate:12deg",
    );
    expect((await edit(["w4", "w5"], null)).wordTransforms).toEqual({});
    expect(await readFile(saved, "utf8")).not.toContain("translate:24px");
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(saved, "utf8")).toContain("translate:24px -18px");
  } finally {
    await fixture.close();
  }
});

test("an agent's caption word is undone on its own after other words changed, but not after the same one did", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", { action: "generate", transcriptId }),
    );
    const saved = () => readFile(join(project.path, file), "utf8");
    const own = (change: object) =>
      json("/captions", "POST", { transcriptId, ...change });
    const agent = async (change: object) => {
      const response = await fixture.app.request(
        `/api/cutroom/projects/${project.id}/captions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [AGENT_HEADER]: "external",
          },
          body: JSON.stringify({ transcriptId, ...change }),
        },
      );
      expect(response.ok, await response.clone().text()).toBe(true);
      return (await fixture.store.history(project)).list().at(-1)!.id;
    };
    const undo = async (entryId: string) =>
      (
        await fixture.request(`/projects/${project.id}/history/undo`, "POST", {
          entryId,
        })
      ).status;
    const text = (wordId: string, text: string) => ({
      action: "word",
      wordId,
      text,
    });
    const place = (wordId: string, x: number) => ({
      action: "transform",
      wordIds: [wordId],
      transform: { x },
    });
    const mine = [text("w2", "a <b> &"), text("w4", "Trim"), place("w1", 12)];

    for (const change of mine) await own(change);
    const without = await saved();
    await json("/history/undo", "POST");
    await json("/history/undo", "POST");
    await json("/history/undo", "POST");

    const word = await agent(text("w1", "Made"));
    const placement = await agent(place("w5", 30));
    for (const change of mine) await own(change);
    const both = await saved();
    expect(await undo(placement)).toBe(200);
    expect(await undo(word)).toBe(200);
    expect(await saved()).toBe(without);
    await json("/history/redo", "POST");
    await json("/history/redo", "POST");
    expect(readCaptions(await saved())).toEqual(readCaptions(both));

    await own(text("w1", "Built"));
    const standing = await saved();
    expect(await undo(word)).toBe(409);
    expect(await saved()).toBe(standing);
  } finally {
    await fixture.close();
  }
});

test("captions follow a ripple delete on the timeline in the same undo step, unless their track is locked", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const read = async () =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json("/captions")).captions[0]!;
    const edit = async (...commands: unknown[]) =>
      json("/commands", "POST", {
        expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
          .revision,
        commands,
      });
    const before = await read();
    // Shift+X over 4 s to 5.5 s takes "Cut this" out; "Keep going" now plays 1.5 s sooner.
    await edit({ type: "removeRange", from: 120, to: 165, ripple: true });
    await expect(read()).resolves.toMatchObject({
      stale: false,
      cues: [
        { start: 1, end: 3.2, text: "Make room now." },
        { start: 5.5, end: 7.1, text: "Keep going" },
      ],
    });
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    await expect(read()).resolves.toEqual(before);

    // A locked captions track stays as it is, and says so.
    const { timeline } = TimelineViewSchema.parse(await json("/timeline"));
    const track = timeline.tracks.find(
      ({ index }) =>
        index === timeline.clips.find(({ id }) => id === clipId)!.track,
    )!;
    await edit({ type: "setTrack", index: track.index, locked: true });
    await edit({ type: "removeRange", from: 120, to: 165, ripple: true });
    await expect(read()).resolves.toMatchObject({
      stale: true,
      cues: before.cues,
    });
  } finally {
    await fixture.close();
  }
});

/** One take of a camera, a screen and a separate microphone, linked, in three pieces of 4 s. */
async function recordedTake(mediaPath: "cam.mp4" | "mic.wav") {
  const { fixture, project, json } = await captionsFixture();
  const sources = ["color=gray:s=64x36:r=30:d=12", "sine=frequency=440:d=12"];
  execFileSync("ffmpeg", [
    ...["-v", "error"],
    ...sources.flatMap((source) => ["-f", "lavfi", "-i", source]),
    join(project.path, "cam.mp4"),
    ...["-map", "1:a", join(project.path, "mic.wav")],
  ]);
  await Bun.write(
    join(project.path, "scr.mp4"),
    Bun.file(join(project.path, "cam.mp4")),
  );
  const timing = 'data-start="0" data-duration="12" data-link="take"';
  await writeFile(
    join(project.path, "index.html"),
    source.replace(
      /<video.*<\/video>/,
      `<video id="scr" src="scr.mp4" muted ${timing} data-track-index="0"></video><video id="cam" src="cam.mp4" muted ${timing} data-track-index="1"></video><audio id="cam-sound" src="cam.mp4" ${timing} data-track-index="2"></audio><audio id="mic" src="mic.wav" ${timing} data-track-index="3"></audio>`,
    ),
  );
  const { id: transcriptId } = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", { mediaPath, words }),
  );
  const timeline = async () =>
    TimelineViewSchema.parse(await json("/timeline"));
  const edit = async (...commands: unknown[]) =>
    json("/commands", "POST", {
      expectedRevision: (await timeline()).revision,
      commands,
    });
  const on = async (track: number) =>
    (await timeline()).timeline.clips
      .filter((clip) => clip.track === track)
      .toSorted((a, b) => a.start - b.start);
  const enable = async (track: number, ...enabled: boolean[]) =>
    edit(
      ...(await on(track)).map(({ id }, at) => ({
        type: "setClip",
        clipId: id,
        enabled: enabled[at],
      })),
    );
  await edit(
    { type: "setSource", src: "cam.mp4", role: "camera" },
    { type: "setSource", src: "scr.mp4", role: "screen" },
    { type: "split", at: 100 },
    { type: "split", at: 190 },
  );
  await json("/captions", "POST", { action: "generate", transcriptId });
  const heard = async () => {
    const { transcripts } = TranscriptListSchema.parse(
      await json("/transcripts"),
    );
    const { captions } = z
      .object({ captions: z.array(CaptionsViewSchema) })
      .parse(await json("/captions"));
    const { text } = z
      .object({ text: z.string() })
      .parse(await json(`/captions/${transcriptId}/export?format=srt`));
    const words = transcripts[0]!.words.filter(({ cut }) => !cut);
    const lines = captions[0]?.cues.map((cue) => cue.text) ?? [];
    expect(captions[0]?.stale ?? false).toBe(false);
    expect(lines.join(" ")).toBe(words.map(({ text }) => text).join(" "));
    expect(text.split("\n").filter((line) => /^[A-Z]/.test(line))).toEqual(
      lines,
    );
    return lines;
  };
  const cut = (action: "cut" | "restore", ...wordIds: string[]) =>
    json(`/transcripts/${transcriptId}/cuts`, "POST", { action, wordIds });
  return { fixture, edit, enable, on, heard, cut };
}

const ALL = ["Make room now.", "Cut this", "Keep going"];

test("a separate microphone keeps the camera's words heard, whichever picture a scene shows", async () => {
  const take = await recordedTake("cam.mp4");
  const { edit, enable, heard } = take;
  try {
    expect(await heard()).toEqual(ALL);
    for (const soundOff of [
      () => enable(2, false, false, false),
      () => edit({ type: "setTrack", index: 2, muted: true }),
    ]) {
      await soundOff();
      await edit({ type: "setScene", from: 100, to: 190, scene: "screen" });
      expect((await take.on(1)).map(({ enabled }) => enabled)).toEqual([
        true,
        false,
        true,
      ]);
      expect(await heard()).toEqual(ALL);
      await enable(2, true, true, true);
      await edit({ type: "setTrack", index: 2, muted: false });
      await edit({ type: "setScene", from: 100, to: 190, scene: "camera" });
    }

    // Each piece is judged alone: one camera sound left on, then its microphone off too.
    await edit({ type: "setScene", from: 100, to: 190, scene: "screen" });
    await enable(2, true, false, false);
    expect(await heard()).toEqual(ALL);
    await enable(3, true, false, true);
    expect(await heard()).toEqual(["Make room now.", "Keep going"]);
    await enable(3, true, true, true);
    expect(await heard()).toEqual(ALL);

    // Script cuts words under the hidden picture from every recording, and gives them back.
    const end = (await take.on(3)).at(-1);
    await take.cut("cut", "w4", "w5");
    expect(await heard()).toEqual(["Make room now.", "Keep going"]);
    const spans = async (track: number) =>
      (await take.on(track)).map(({ start, duration }) => [start, duration]);
    expect(await spans(3)).toEqual(await spans(1));
    await take.cut("restore", "w4", "w5");
    expect(await heard()).toEqual(ALL);
    expect((await take.on(3)).at(-1)).toEqual(end);

    // With no sound left anywhere, a scene still takes no words.
    await enable(2, false, false, false);
    await edit({ type: "setTrack", index: 3, muted: true });
    expect(await heard()).toEqual(ALL);
  } finally {
    await take.fixture.close();
  }
});

test("closing a gap under captions moves the captions with their words", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    await json("/captions", "POST", {
      action: "generate",
      transcriptId: transcript.id,
    });
    const edit = async (command: unknown) =>
      json("/commands", "POST", {
        expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
          .revision,
        commands: [command],
      });
    await edit({ type: "removeRange", from: 120, to: 165, ripple: false });
    for (const command of [
      { type: "closeGap", track: 0, at: 130 },
      { type: "closeGaps" },
    ]) {
      await edit(command);
      expect(
        z
          .object({ captions: z.array(CaptionsViewSchema) })
          .parse(await json("/captions")).captions[0],
      ).toMatchObject({
        stale: false,
        cues: [
          { start: 1, end: 3.2, text: "Make room now." },
          { start: 5.5, end: 7.1, text: "Keep going" },
        ],
      });
      expect(
        (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
          .status,
      ).toBe(200);
    }
  } finally {
    await fixture.close();
  }
});

test("a ripple leaves captions alone while any of their pieces sits on a locked track", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId, file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
    const view = async () => TimelineViewSchema.parse(await json("/timeline"));
    const edit = async (...commands: unknown[]) =>
      json("/commands", "POST", {
        expectedRevision: (await view()).revision,
        commands,
      });
    await edit({ type: "split", at: 180, clipIds: [clipId] });
    const { timeline } = await view();
    const track = timeline.clips.find((clip) => clip.id === clipId)!.track;
    const second = timeline.clips.find(
      (clip) => clip.track === track && clip.id !== clipId,
    )!;
    await edit(
      { type: "setTrack", index: track + 1, kind: "video", name: "Held" },
      { type: "move", clipIds: [second.id], trackBy: 1 },
      { type: "setTrack", index: track + 1, locked: true },
    );
    const captions = await readFile(join(project.path, file), "utf8");
    await edit({ type: "removeRange", from: 120, to: 165, ripple: true });
    expect(await readFile(join(project.path, file), "utf8")).toBe(captions);
  } finally {
    await fixture.close();
  }
});

test("captions take a declared font through Script cuts, ripples and regenerating, and with none use the project font or Inter, never the browser's serif", async () => {
  const { fixture, project, json } = await captionsFixture();
  const family = async () =>
    /\.caption-group\{[^}]*?font-family:([^;}]+)/.exec(
      await readFile(join(project.path, "compositions/captions.html"), "utf8"),
    )?.[1] ?? null;
  try {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const transcriptId = transcript.id;
    const added = CaptionsViewSchema.parse(
      await json("/captions", "POST", { action: "generate", transcriptId }),
    );
    // The page declares no fonts, so captions name Inter rather than inherit Times.
    expect(added.font).toBeNull();
    expect(await family()).toBe("Inter,system-ui,sans-serif");

    const undeclared = await fixture.request(
      `/projects/${project.id}/captions`,
      "POST",
      { action: "font", transcriptId, font: "Brand Sans" },
    );
    expect(undeclared.status).toBe(422);
    expect(await undeclared.text()).toContain(
      'No @font-face rule in this project declares \\"Brand Sans\\"',
    );

    const index = join(project.path, "index.html");
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "<head>",
        `<head><style>@font-face{font-family:"Brand Sans";src:url("brand.woff2")}</style>`,
      ),
    );
    const chosen = CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "font",
        transcriptId,
        font: "Brand Sans",
      }),
    );
    expect(chosen.font).toBe("Brand Sans");
    expect(chosen.cues).toEqual(added.cues);
    expect(await family()).toBe('"Brand Sans",sans-serif');

    await json(`/transcripts/${transcriptId}/cuts`, "POST", {
      wordIds: ["w4", "w5"],
      action: "cut",
    });
    await json("/captions", "POST", { action: "generate", transcriptId });
    const kept = CaptionsViewSchema.parse(
      ((await json("/captions")) as { captions: unknown[] }).captions[0],
    );
    expect(kept.font).toBe("Brand Sans");
    expect(await family()).toBe('"Brand Sans",sans-serif');

    // A ripple delete on the timeline moves the lines and keeps the font.
    await json("/commands", "POST", {
      expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
        .revision,
      commands: [{ type: "removeRange", from: 0, to: 15, ripple: true }],
    });
    const rippled = CaptionsViewSchema.parse(
      ((await json("/captions")) as { captions: unknown[] }).captions[0],
    );
    expect(rippled.stale).toBe(false);
    expect(rippled.cues.map((cue) => cue.start)).toEqual(
      kept.cues.map((cue) => cue.start - 0.5),
    );
    expect(rippled.font).toBe("Brand Sans");
    expect(await family()).toBe('"Brand Sans",sans-serif');

    // Cleared, captions use Inter even under a page font, since that page lacks the project font.
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</style>",
        "body{font-family:'Brand Sans',sans-serif}</style>",
      ),
    );
    await json("/captions", "POST", {
      action: "font",
      transcriptId,
      font: null,
    });
    expect(await family()).toBe("Inter,system-ui,sans-serif");

    // A page that declares the project font, as a Cutroom project's does, sets captions in it.
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</style>",
        `@font-face{font-family:"Instrument Sans";src:url("instrument.woff2")}</style>`,
      ),
    );
    await json("/captions", "POST", {
      action: "style",
      transcriptId,
      style: "plain",
    });
    expect(await family()).toBe('"Instrument Sans",sans-serif');

    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await family()).toBe("Inter,system-ui,sans-serif");
  } finally {
    await fixture.close();
  }
});

test("a format change lays captions out for the new picture in the same undo step, keeping words, style and moves", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const long = Array.from({ length: 9 }, (_, index) => ({
      id: `w${index + 1}`,
      text: "caption",
      start: 1 + index / 2,
      end: 1.4 + index / 2,
    }));
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words: long,
      }),
    );
    const caption = (edit: object) =>
      json("/captions", "POST", { ...edit, transcriptId });
    const { clipId, file } = CaptionsViewSchema.parse(
      await caption({ action: "generate" }),
    );
    await caption({ action: "style", style: "highlight" });
    await caption({ action: "word", wordId: "w2", text: "corrected" });
    await caption({
      action: "transform",
      wordIds: ["w1"],
      transform: { y: -20, scale: 1.5 },
    });
    const path = join(project.path, "index.html");
    const captionsPath = join(project.path, file);
    const saved = () =>
      Promise.all([readFile(path, "utf8"), readFile(captionsPath, "utf8")]);
    const read = async () =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json("/captions")).captions[0]!;
    const setFormat = async (width: number, height: number) => {
      const { revision, timeline } = TimelineViewSchema.parse(
        await json("/timeline"),
      );
      return TimelineViewSchema.parse(
        await json("/commands", "POST", {
          expectedRevision: revision,
          commands: [{ type: "setFormat", width, height, fps: timeline.fps }],
        }),
      );
    };
    const undo = async () =>
      expect(
        (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
          .status,
      ).toBe(200);
    const host = async () =>
      new RegExp(`<div id="${clipId}"[^>]*>`).exec(
        await readFile(path, "utf8"),
      )![0];
    const wide = await saved();

    await setFormat(1080, 1920);
    const [, vertical] = await saved();
    expect(await host()).toContain('data-width="1080" data-height="1920"');
    expect(vertical).toContain('data-width="1080" data-height="1920"');
    // Lines of up to 42 characters break again at 24, and sit 28% up.
    for (const { text } of lines(vertical))
      expect(text!.length).toBeLessThanOrEqual(24);
    expect(vertical).toContain("bottom:28%");
    await expect(read()).resolves.toMatchObject({
      stale: false,
      style: "highlight",
      edits: { w2: "corrected" },
      wordTransforms: { w1: { y: -20, scale: 1.5 } },
    });
    await undo();
    expect(await saved()).toEqual(wide);

    // Text doubles with the picture, and a moved word moves with it.
    await setFormat(3840, 2160);
    expect((await read()).wordTransforms).toEqual({
      w1: { y: -40, scale: 1.5 },
    });
    await undo();
    expect(await saved()).toEqual(wide);

    // Changes made to the file by hand stay until its owner asks for the new layout.
    const edited = wide[1].replace("color:#fff", "color:#0ff");
    expect(edited).not.toBe(wide[1]);
    await writeFile(captionsPath, edited);
    const { notices } = await setFormat(1080, 1920);
    expect(notices?.join(" ")).toContain("Update captions");
    expect(await readFile(captionsPath, "utf8")).toBe(edited);
    expect((await read()).stale).toBe(true);
    await caption({ action: "generate", replaceHandEdits: true });
    expect((await saved())[1]).toBe(vertical);
    expect(await host()).toContain('data-width="1080" data-height="1920"');
    expect((await read()).stale).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("locked captions keep their lines but fit a new format", async () => {
  const { fixture, project, json } = await captionsFixture();
  try {
    const { id: transcriptId } = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    );
    const { clipId, file } = CaptionsViewSchema.parse(
      await json("/captions", "POST", { action: "generate", transcriptId }),
    );
    const edit = async (command: unknown) =>
      json("/commands", "POST", {
        expectedRevision: TimelineViewSchema.parse(await json("/timeline"))
          .revision,
        commands: [command],
      });
    const { timeline } = TimelineViewSchema.parse(await json("/timeline"));
    const { track } = timeline.clips.find(({ id }) => id === clipId)!;
    await edit({ type: "setTrack", index: track, locked: true });
    const captions = () => readFile(join(project.path, file), "utf8");
    const before = lines(await captions());
    await edit({
      type: "setFormat",
      width: 1080,
      height: 1080,
      fps: timeline.fps,
    });
    expect(await captions()).toContain('data-width="1080" data-height="1080"');
    expect(lines(await captions())).toEqual(before);
  } finally {
    await fixture.close();
  }
});

/** Captions on a portrait picture, their file rewritten by hand as `change` says. */
async function handEditedCaptions(change: (html: string) => string) {
  const { fixture, project, json } = await captionsFixture();
  const page = join(project.path, "index.html");
  await writeFile(
    page,
    source
      .replace(
        'data-width="1920" data-height="1080"',
        'data-width="1080" data-height="1920"',
      )
      .replace(
        "</video>",
        '</video><audio id="bed" src="bed.mp3" data-start="0" data-duration="12" data-track-index="1"></audio>',
      ),
  );
  const { id: transcriptId } = TranscriptSchema.parse(
    await json("/transcripts/import", "POST", {
      mediaPath: "talk.mp4",
      words,
    }),
  );
  await writeFile(join(project.path, "bed.mp3"), "not decoded in this test");
  const { clipId, file } = CaptionsViewSchema.parse(
    await json("/captions", "POST", { action: "generate", transcriptId }),
  );
  const path = join(project.path, file);
  const edited = change(await readFile(path, "utf8"));
  await writeFile(path, edited);
  const timeline = async () =>
    TimelineViewSchema.parse(await json("/timeline"));
  return {
    fixture,
    project,
    json,
    transcriptId,
    clipId,
    edited,
    timeline,
    captions: () => readFile(path, "utf8"),
    page: () => readFile(page, "utf8"),
    read: async () =>
      z
        .object({ captions: z.array(CaptionsViewSchema) })
        .parse(await json("/captions")).captions[0]!,
    edit: async (...commands: unknown[]) =>
      TimelineViewSchema.parse(
        await json("/commands", "POST", {
          expectedRevision: (await timeline()).revision,
          commands,
        }),
      ).notices ?? [],
  };
}

/** One word to a line, in the bytes Cutroom would write for such lines. */
const wordPerLine = (html: string) => {
  const { captions, frame, fileDuration } = readCaptions(html)!;
  const groups = captions.groups.flatMap((group) =>
    group.words.map((word, index) => ({
      start: word.start,
      end: group.words[index + 1]?.start ?? group.end,
      words: [word],
    })),
  );
  return renderCaptions({ ...captions, groups }, frame, fileDuration, "");
};
const raised = (html: string) => html.replace("bottom:28%", "bottom:51.7%");

test("captions with the right words and times in the wrong order are stale", async () => {
  const f = await handEditedCaptions((html) =>
    html.replace(
      /(<span [^>]+>Make<\/span>) (<span [^>]+>room<\/span>)/,
      "$2 $1",
    ),
  );
  try {
    const view = await f.read();
    expect(view.cues[0]!.text).toStartWith("room Make");
    expect(view.stale).toBe(true);
  } finally {
    await f.fixture.close();
  }
});

test("a chosen caption layout follows cuts, restores, ripples and format changes without changing the words", async () => {
  const f = await handEditedCaptions((html) => html);
  const { transcriptId } = f;
  const chosen = {
    bottom: 51.7,
    fontSize: 72,
    hold: true,
    lines: [
      ["w1", "w2"],
      ["w3", "w4", "w5"],
      ["w6", "w7"],
    ],
  };
  const change = async (fields: object) =>
    CaptionsViewSchema.parse(
      await f.json("/captions", "POST", {
        transcriptId,
        action: "layout",
        ...fields,
      }),
    );
  try {
    const view = await change(chosen);
    expect(view).toMatchObject({ layout: chosen, stale: false, handEdits: [] });
    expect(view.cues).toEqual([
      { start: 1, end: 2.1, text: "Make room" },
      { start: 2.1, end: 7, text: "now. Cut this" },
      { start: 7, end: 8.6, text: "Keep going" },
    ]);
    const file = await f.captions();
    expect(file).toContain("bottom:51.7%");
    expect(file).toContain("font-size:72px");
    await f.json("/history/undo", "POST");
    expect(await f.captions()).toBe(f.edited);
    await f.json("/history/redo", "POST");
    expect(await f.captions()).toBe(file);
    const cut = (action: string) =>
      f.json(`/transcripts/${transcriptId}/cuts`, "POST", {
        action,
        wordIds: ["w3"],
      });
    await cut("cut");
    expect((await f.read()).cues.map((cue) => cue.text)).toEqual([
      "Make room",
      "Cut this",
      "Keep going",
    ]);
    await cut("restore");
    expect(await f.read()).toMatchObject({
      layout: chosen,
      stale: false,
      handEdits: [],
      cues: view.cues,
    });
    await f.edit({ type: "removeRange", from: 90, to: 105, ripple: true });
    await f.edit({
      type: "setFormat",
      width: 1280,
      height: 720,
      fps: (await f.timeline()).timeline.fps,
    });
    await f.json("/captions", "POST", { transcriptId, action: "generate" });
    expect(await f.read()).toMatchObject({
      layout: { ...chosen, fontSize: 48 },
      stale: false,
      handEdits: [],
    });
    expect(await f.captions()).toContain("font-size:48px");
    expect((await f.read()).cues.map((cue) => cue.text)).toEqual(
      view.cues.map((cue) => cue.text),
    );
    const rejected = await f.fixture.request(
      `/projects/${f.project.id}/captions`,
      "POST",
      {
        action: "layout",
        transcriptId,
        lines: [["w2", "w1"], ...chosen.lines.slice(1)],
      },
    );
    expect(rejected.status).toBe(422);
    expect(
      (await change({ lines: null, bottom: null, hold: false, fontSize: null }))
        .layout,
    ).toMatchObject({ bottom: 10, fontSize: 40, hold: false });
  } finally {
    await f.fixture.close();
  }
});

test("words per line reflows automatic captions but keeps manual breaks and colours through edits", async () => {
  const f = await handEditedCaptions((html) => html);
  const { transcriptId } = f;
  const layout = (change: object) =>
    f.json("/captions", "POST", { action: "layout", transcriptId, ...change });
  const phrases = async () => (await f.read()).cues.map(({ text }) => text);
  const chosen = {
    textColor: "#eabfff",
    highlightColor: "#013878",
    wordsPerLine: 1,
  };
  const expected = ["Make room", "now.", "Cut", "this", "Keep", "going"];
  try {
    const { lines } = (await f.read()).layout;
    await layout({ lines: [["w1", "w2"], ["w3"], ...lines.slice(1)] });
    const split = await f.captions();
    await layout(chosen);
    expect(await phrases()).toEqual(expected);
    await f.json("/history/undo", "POST");
    expect(await f.captions()).toBe(split);
    await f.json("/history/redo", "POST");
    for (const action of ["cut", "restore"]) {
      await f.json(`/transcripts/${transcriptId}/cuts`, "POST", {
        action,
        wordIds: ["w2", "w3"],
      });
      if (action === "cut")
        expect(await phrases()).toEqual(["Make", ...expected.slice(2)]);
    }
    await f.edit({
      type: "setFormat",
      width: 1280,
      height: 720,
      fps: (await f.timeline()).timeline.fps,
    });
    await f.json("/captions", "POST", { action: "generate", transcriptId });
    expect(await f.read()).toMatchObject({
      layout: chosen,
      stale: false,
      handEdits: [],
    });
    expect(await phrases()).toEqual(expected);
    await layout({ wordsPerLine: null });
    expect(await phrases()).toEqual([
      "Make room",
      "now.",
      "Cut this",
      "Keep going",
    ]);
    await f.json("/captions", "POST", {
      action: "word",
      transcriptId,
      wordId: "w4",
      text: "An exceptionally long correction to a caption word",
    });
    expect((await f.read()).handEdits).toEqual([]);
  } finally {
    await f.fixture.close();
  }
});

test("a legacy caption file can keep its own phrases, hold and raised baseline when updated", async () => {
  const f = await handEditedCaptions((html) => {
    const { captions, frame, fileDuration } = readCaptions(html)!;
    const all = captions.groups.flatMap((group) => group.words);
    const phrases = [all.slice(0, 2), all.slice(2, 5), all.slice(5)];
    const groups = phrases.map((words, index) => ({
      start: words[0]!.start,
      end: phrases[index + 1]?.[0]!.start ?? captions.groups.at(-1)!.end,
      words,
    }));
    return raised(
      renderCaptions(
        { ...captions, layout: undefined, groups },
        frame,
        fileDuration,
        "",
      ),
    );
  });
  try {
    const before = await f.read();
    expect(before).toMatchObject({
      handEdits: [],
      stale: false,
      layout: { bottom: 51.7, hold: true },
    });
    expect(await f.captions()).toBe(f.edited);
    await f.json("/captions", "POST", {
      action: "layout",
      transcriptId: f.transcriptId,
      bottom: 43,
    });
    const moved = await f.captions();
    expect(moved).toContain("bottom:43%");
    const layout = { ...before.layout, bottom: 43 };
    expect(await f.read()).toMatchObject({ layout, cues: before.cues });
    await f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
      action: "cut",
      wordIds: ["w2"],
    });
    const cut = await f.captions();
    expect((await f.read()).cues.map((cue) => cue.text)).toEqual([
      "Make",
      "now. Cut this",
      "Keep going",
    ]);
    await f.edit({
      type: "setFormat",
      width: 1280,
      height: 720,
      fps: (await f.timeline()).timeline.fps,
    });
    const resized = await f.read();
    expect(resized).toMatchObject({
      layout: { ...layout, fontSize: 40 },
      stale: false,
      handEdits: [],
    });
    expect(resized.cues.map((cue) => cue.text)).toEqual([
      "Make",
      "now. Cut this",
      "Keep going",
    ]);
    for (const content of [cut, moved, f.edited]) {
      await f.json("/history/undo", "POST");
      expect(await f.captions()).toBe(content);
    }
    await f.edit({ type: "move", clipIds: ["talk"], by: 15 });
    await f.json("/captions", "POST", {
      action: "generate",
      transcriptId: f.transcriptId,
    });
    const updated = await f.read();
    expect(updated).toMatchObject({
      layout: before.layout,
      handEdits: [],
      stale: false,
    });
    expect(updated.cues.map((cue) => cue.text)).toEqual([
      "Make room",
      "now. Cut this",
      "Keep going",
    ]);
    expect(await f.captions()).toContain("bottom:51.7%");
  } finally {
    await f.fixture.close();
  }
});

test("a legacy file with custom CSS stays protected rather than partly adopting its layout", async () => {
  const f = await handEditedCaptions((html) =>
    raised(wordPerLine(html))
      .replace(' data-caption-layout="{}"', "")
      .replace("#fff", "#abc"),
  );
  try {
    expect(await f.read()).toMatchObject({
      stale: false,
      handEdits: ["lines", "styling"],
    });
    const result = await f.fixture.request(
      `/projects/${f.project.id}/captions`,
      "POST",
      {
        action: "layout",
        transcriptId: f.transcriptId,
        hold: true,
      },
    );
    expect(result.status).toBe(409);
    expect(await f.captions()).toBe(f.edited);
  } finally {
    await f.fixture.close();
  }
});

/** Bold outlined words, as someone styles captions in their file. */
const outlined = (html: string) =>
  html.replace(
    "\n</style>",
    "\n.caption-word{-webkit-text-stroke:8px #000;paint-order:stroke;font-weight:700}\n</style>",
  );

const stylesheet = (html: string) => /<style>[^]*<\/style>/.exec(html)![0];

test.each([
  ["a rule added to the stylesheet", outlined],
  ["a raised baseline", raised],
] as const)(
  "captions with %s follow the speech and keep the stylesheet",
  async (_, change) => {
    const f = await handEditedCaptions(change);
    try {
      const before = [await f.page(), await f.captions()];
      const cues = async () =>
        (await f.read()).cues.map(({ start, text }) => ({ start, text }));
      const first = await cues();
      const styled = stylesheet(f.edited);
      for (const command of [
        { type: "trim", clipId: "talk", edge: "end", to: 200 },
        { type: "setTiming", clipId: "talk", playbackRate: 2 },
        { type: "removeRange", from: 45, to: 60, ripple: true },
      ]) {
        const said = JSON.stringify(command);
        expect(await f.edit(command), said).toEqual([]);
        expect(await f.read(), said).toMatchObject({
          stale: false,
          handEdits: ["styling"],
        });
        expect(stylesheet(await f.captions()), said).toBe(styled);
        expect(await cues(), said).not.toEqual(first);
        await f.json("/history/undo", "POST");
        expect([await f.page(), await f.captions()]).toEqual(before);
      }
      const cut = async (action: string) =>
        z.object({ notices: z.array(z.string()).optional() }).parse(
          await f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
            wordIds: ["w2"],
            action,
          }),
        ).notices ?? [];
      expect((await cut("cut")).join(" ")).not.toContain("captions");
      expect(await cues()).not.toEqual(first);
      expect(stylesheet(await f.captions())).toBe(styled);
      expect((await cut("restore")).join(" ")).not.toContain("captions");
      expect(await cues()).toEqual(first);
      expect(stylesheet(await f.captions())).toBe(styled);
      expect((await f.read()).stale).toBe(false);
    } finally {
      await f.fixture.close();
    }
  },
);

test("a line can show before its words, and one whose words moved with it says which and how far", async () => {
  const early = (html: string, words: number) =>
    html
      .replace(
        'data-start="3" data-duration="1.6"',
        'data-start="2.8" data-duration="1.8"',
      )
      .replace("--l:1.6s", "--l:1.8s")
      .replace(/(id="captions-line-2".*)/, (line) =>
        line.replace(
          /--a:([\d.]+)s/g,
          (_, at) => `--a:${(Number(at) + words).toFixed(1)}s`,
        ),
      );
  for (const [words, view] of [
    [0.2, { stale: false }],
    [
      0,
      {
        stale: true,
        staleReason: '"Cut" at 00:00:03:24 shows 200 ms before it is spoken.',
      },
    ],
  ] as const) {
    const f = await handEditedCaptions((html) => early(html, words));
    try {
      expect(f.edited).toContain('data-start="2.8"');
      expect(await f.read()).toMatchObject(view);
    } finally {
      await f.fixture.close();
    }
  }
});

test("a hand-timed word uses the active CSS delay, including milliseconds", async () => {
  const f = await handEditedCaptions((html) =>
    html.replace("--a:0.5s;", "/* --a:0s; */ --a: 500ms !important; --a:0s;"),
  );
  try {
    expect(await f.read()).toMatchObject({
      stale: false,
      handEdits: ["styling"],
    });
    const changed = f.edited.replace("500ms !important", ".5s");
    const word = readCaptions(changed)!.captions.groups[0]!.words[1]!;
    expect(word.start).toBe(0);
  } finally {
    await f.fixture.close();
  }
});

test("a broken word delay identifies the file and word and prevents duplicate captions", async () => {
  const f = await handEditedCaptions((html) =>
    html.replace("--a:0.5s;", "--a:0.5sec;"),
  );
  try {
    const base = `/projects/${f.project.id}`;
    const page = await f.page();
    const findings = await lintCaptions(
      f.fixture.store,
      f.project,
      "index.html",
    );
    const warning = findings.find(({ code }) => code === "caption_word_delay");
    expect(warning?.message).toContain("compositions/captions.html");
    expect(warning?.message).toContain('"room" (w2)');
    expect(warning?.message).toContain("--a");
    for (const response of [
      await f.fixture.request(
        `${base}/captions?transcriptId=${f.transcriptId}`,
      ),
      await f.fixture.request(
        `${base}/captions/${f.transcriptId}/export?format=srt`,
      ),
      await f.fixture.request(`${base}/captions`, "POST", {
        action: "generate",
        transcriptId: f.transcriptId,
      }),
    ]) {
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe(warning!.message);
    }
    expect(await f.page()).toBe(page);
    expect(await f.captions()).toBe(f.edited);
    const other = TranscriptSchema.parse(
      await f.json("/transcripts/import", "POST", {
        mediaPath: "bed.mp3",
        words,
      }),
    );
    await f.json("/captions", "POST", {
      action: "generate",
      transcriptId: other.id,
    });
    expect(
      await f.json(`/captions/${other.id}/export?format=srt`),
    ).toMatchObject({
      text: expect.stringContaining("Make room"),
    });
  } finally {
    await f.fixture.close();
  }
});

test("captions trimmed to end with the last word stay that short through edits and updates", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    const { clips } = (await f.timeline()).timeline;
    const { start, duration } = clips.find(({ id }) => id === f.clipId)!;
    const end = async () => {
      const clip = (await f.timeline()).timeline.clips.find(
        ({ id }) => id === f.clipId,
      )!;
      return clip.start + clip.duration;
    };
    const full = start + duration;
    await f.edit({
      type: "trim",
      clipId: f.clipId,
      edge: "end",
      to: full - 10,
    });
    expect(await end()).toBe(full - 10);
    const cut = (action: string) =>
      f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
        wordIds: ["w2"],
        action,
      });
    await cut("cut");
    expect(await end()).toBeLessThan(full - 10);
    await cut("restore");
    expect(await end()).toBe(full - 10);
    await f.json("/captions", "POST", {
      action: "generate",
      transcriptId: f.transcriptId,
    });
    expect(await end()).toBe(full - 10);
  } finally {
    await f.fixture.close();
  }
});

test("changing frame rate keeps the chosen end of the last caption", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    await f.edit({ type: "trim", clipId: f.clipId, edge: "end", to: 255 });
    for (const num of [24, 60]) {
      await f.edit({
        type: "setFormat",
        width: 1080,
        height: 1920,
        fps: { num, den: 1 },
      });
      const view = await f.read();
      expect(view.cues.at(-1)?.end).toBe(8.5);
      expect(view.stale).toBe(false);
    }
  } finally {
    await f.fixture.close();
  }
});

test("captions trimmed after the last word show a word the footage now ends in, and keep their fade", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    const clip = async () =>
      (await f.timeline()).timeline.clips.find(({ id }) => id === f.clipId)!;
    const { start, duration } = await clip();
    await f.edit(
      {
        type: "trim",
        clipId: f.clipId,
        edge: "end",
        to: start + duration - 10,
      },
      {
        type: "setKeyframes",
        clipId: f.clipId,
        property: "opacity",
        points: [
          { frame: duration - 20, value: 1 },
          { frame: duration - 11, value: 0 },
        ],
      },
    );
    const fade = async () => {
      const { duration, keyframes } = await clip();
      return keyframes?.opacity?.map(({ frame }) => frame - duration);
    };
    expect(await fade()).toEqual([-10, -1]);
    await f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
      wordIds: ["w2"],
      action: "cut",
    });
    expect((await clip()).duration).toBeLessThan(duration - 10);
    expect(await fade()).toEqual([-10, -1]);
    const talk = (await f.timeline()).timeline.clips
      .filter(({ kind }) => kind === "video")
      .toSorted((a, b) => a.start - b.start)
      .at(-1)!;
    const { captions } = readCaptions(await f.captions())!;
    const last = captions.groups.at(-1)!.words.at(-1)!;
    const to = (await clip()).start + Math.round(last.start * 30) + 12;
    await f.edit(
      { type: "trim", clipId: "bed", edge: "end", to },
      { type: "trim", clipId: talk.id, edge: "end", to, ripple: true },
    );
    const { start: from, duration: long } = await clip();
    expect(from + long).toBe(to);
    expect(await fade()).toEqual([-10, -1]);
    expect((await f.read()).stale).toBe(false);
  } finally {
    await f.fixture.close();
  }
});

test("a fade keyframed at the end of captions stays on the last words through a cut and its restore", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    const clip = async () =>
      (await f.timeline()).timeline.clips.find(({ id }) => id === f.clipId)!;
    const cut = (action: string) =>
      f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
        wordIds: ["w2"],
        action,
      });
    const fromEnd = async () => {
      const { duration, keyframes } = await clip();
      return keyframes?.opacity?.map(({ frame }) => frame - duration);
    };
    const whole = (await clip()).duration;
    await cut("cut");
    const { duration } = await clip();
    expect(duration).toBeLessThan(whole);
    await f.edit({
      type: "setKeyframes",
      clipId: f.clipId,
      property: "opacity",
      points: [
        { frame: 0, value: 0 },
        { frame: 6, value: 1 },
        { frame: duration - 15, value: 1 },
        { frame: duration - 1, value: 0 },
      ],
    });
    await cut("restore");
    expect((await clip()).duration).toBe(whole);
    expect((await fromEnd())?.slice(2)).toEqual([-15, -1]);
    expect(
      (await clip()).keyframes?.opacity?.slice(0, 2).map(({ frame }) => frame),
    ).toEqual([0, 6]);
    await cut("cut");
    expect((await clip()).duration).toBe(duration);
    expect((await fromEnd())?.slice(2)).toEqual([-15, -1]);
    await cut("restore");
    // The last line goes with its footage, and the one before it takes the fade.
    const talk = (await f.timeline()).timeline.clips
      .filter(({ kind }) => kind === "video")
      .toSorted((a, b) => a.start - b.start)
      .at(-1)!;
    await f.edit({ type: "trim", clipId: talk.id, edge: "end", to: 185 });
    expect((await clip()).duration).toBeLessThan(whole - 15);
    expect((await fromEnd())?.slice(2)).toEqual([-15, -1]);
  } finally {
    await f.fixture.close();
  }
});

test("fades on captions stay on their first and last words when the opening footage goes", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    const clip = async () =>
      (await f.timeline()).timeline.clips.find(({ id }) => id === f.clipId)!;
    const { duration } = await clip();
    await f.edit({
      type: "setKeyframes",
      clipId: f.clipId,
      property: "opacity",
      points: [
        { frame: 0, value: 0 },
        { frame: 6, value: 1 },
        { frame: duration - 15, value: 1 },
        { frame: duration - 1, value: 0 },
      ],
    });
    await f.edit({ type: "removeRange", from: 0, to: 90, ripple: true });
    const after = await clip();
    expect(after.duration).toBeLessThan(duration - 60);
    expect(after.keyframes?.opacity?.map(({ frame }) => frame)).toEqual([
      0,
      6,
      after.duration - 15,
      after.duration - 1,
    ]);
  } finally {
    await f.fixture.close();
  }
});

/** A style on one numbered line, which names another line once a cut numbers them again. */
const oneLineStyled = (html: string) =>
  html.replace("\n</style>", "\n#captions-line-2{color:red}\n</style>");

const edits = [
  ["line breaks", wordPerLine, ["lines"]],
  ["one line's colour", oneLineStyled, ["styling"]],
  ["a raised baseline", raised, ["styling"]],
  ["both", (html: string) => raised(wordPerLine(html)), ["lines", "styling"]],
] as const;

test.each(edits)(
  "captions with %s set by hand stay through edits that leave the speech alone, and nothing is said",
  async (_, change, handEdits) => {
    const f = await handEditedCaptions(change);
    try {
      const { track } = (await f.timeline()).timeline.clips.find(
        ({ id }) => id === f.clipId,
      )!;
      for (const commands of [
        [
          { type: "setTrack", index: 0, name: "Talk" },
          { type: "setTrack", index: 1, name: "Music", role: "music" },
          { type: "setTrack", index: track, name: "Words" },
        ],
        [{ type: "setTrack", index: 1, muted: true }],
        [{ type: "setTrack", index: 0, locked: true }],
        [{ type: "setTrack", index: 0, locked: false }],
        [{ type: "split", clipIds: ["talk"], at: 100 }],
      ])
        expect(await f.edit(...commands), JSON.stringify(commands)).toEqual([]);
      expect(await f.captions()).toBe(f.edited);
      expect(await f.read()).toMatchObject({ stale: false, handEdits });
    } finally {
      await f.fixture.close();
    }
  },
);

test.each(edits.filter(([, change]) => change !== raised))(
  "captions with %s set by hand stay when the speech moves, and the reply says they no longer match",
  async (_, change) => {
    const f = await handEditedCaptions(change);
    try {
      const before = [await f.page(), await f.captions()];
      const undo = async () => {
        await f.json("/history/undo", "POST");
        expect([await f.page(), await f.captions()]).toEqual(before);
        expect((await f.read()).stale).toBe(false);
      };
      for (const command of [
        { type: "move", clipIds: ["talk"], by: 20 },
        { type: "trim", clipId: "talk", edge: "end", to: 200 },
        { type: "setTiming", clipId: "talk", playbackRate: 2 },
        { type: "setTrack", index: 0, enabled: false },
        { type: "removeRange", from: 45, to: 60, ripple: true },
      ]) {
        const said = JSON.stringify(command);
        const [notice, ...rest] = await f.edit(command);
        expect(notice, said).toContain("compositions/captions.html");
        expect(notice, said).toContain("Update captions");
        expect(rest, said).toEqual([]);
        expect(await f.captions(), said).toBe(f.edited);
        expect((await f.read()).stale, said).toBe(true);
        await undo();
      }
      const cut = async (action: string) =>
        z.object({ notices: z.array(z.string()).optional() }).parse(
          await f.json(`/transcripts/${f.transcriptId}/cuts`, "POST", {
            wordIds: ["w2"],
            action,
          }),
        ).notices;
      expect((await cut("cut"))?.join(" ")).toContain("Update captions");
      expect(await f.captions()).toBe(f.edited);
      expect((await f.read()).stale).toBe(true);
      await cut("restore");
      expect(await f.captions()).toBe(f.edited);
    } finally {
      await f.fixture.close();
    }
  },
);

test.each(edits)(
  "updating captions with %s set by hand asks first, and one Undo brings the file back",
  async (_, change) => {
    const f = await handEditedCaptions(change);
    try {
      const before = [await f.page(), await f.captions()];
      const generate = {
        action: "generate",
        transcriptId: f.transcriptId,
      };
      const refused = await f.fixture.request(
        `/projects/${f.project.id}/captions`,
        "POST",
        generate,
      );
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("replaceHandEdits");
      expect([await f.page(), await f.captions()]).toEqual(before);
      await f.json("/captions", "POST", {
        ...generate,
        replaceHandEdits: true,
      });
      expect(await f.read()).toMatchObject({ stale: false, handEdits: [] });
      expect(await f.captions()).toContain("bottom:28%");
      await f.json("/history/undo", "POST");
      expect([await f.page(), await f.captions()]).toEqual(before);
    } finally {
      await f.fixture.close();
    }
  },
);

test("lines broken by hand keep their breaks in a new format", async () => {
  const f = await handEditedCaptions(wordPerLine);
  try {
    const { fps } = (await f.timeline()).timeline;
    const before = lines(f.edited);
    expect(
      await f.edit({ type: "setFormat", width: 1080, height: 1080, fps }),
    ).toEqual([]);
    expect(lines(await f.captions())).toEqual(before);
    expect(await f.read()).toMatchObject({
      stale: false,
      handEdits: ["lines"],
    });
  } finally {
    await f.fixture.close();
  }
});

test("captions opened again are not taken for hand edits after a word was moved up, then sideways", async () => {
  const f = await handEditedCaptions((html) => {
    const { captions, frame, fileDuration } = readCaptions(html)!;
    return renderCaptions(
      { ...captions, wordTransforms: { w1: { y: -8, x: 10 } } },
      frame,
      fileDuration,
      "",
    );
  });
  try {
    expect(f.edited).toContain("{&quot;y&quot;:-8,&quot;x&quot;:10}");
    expect((await f.read()).handEdits).toEqual([]);
  } finally {
    await f.fixture.close();
  }
});

test("a style, font, word or move changes captions edited by hand without losing the edits, or is refused", async () => {
  const f = await handEditedCaptions((html) => raised(wordPerLine(html)));
  const caption = (edit: object) =>
    f.json("/captions", "POST", { ...edit, transcriptId: f.transcriptId });
  try {
    await caption({ action: "style", style: "plain" });
    await caption({ action: "style", style: "highlight" });
    await caption({ action: "word", wordId: "w2", text: "space" });
    await caption({
      action: "transform",
      wordIds: ["w1"],
      transform: { y: -20 },
    });
    expect(await f.captions()).toContain("bottom:51.7%");
    expect(await f.read()).toMatchObject({
      style: "highlight",
      edits: { w2: "space" },
      wordTransforms: { w1: { y: -20 } },
      handEdits: ["lines", "styling"],
    });
    expect(lines(await f.captions()).map(({ text }) => text)).toEqual([
      "Make",
      "space",
      "now.",
      "Cut",
      "this",
      "Keep",
      "going",
    ]);

    const path = join(f.project.path, "compositions/captions.html");
    const own = (await f.captions()).replace(
      /font-weight:\d+/,
      "font-weight:900",
    );
    await writeFile(path, own);
    const refused = await f.fixture.request(
      `/projects/${f.project.id}/captions`,
      "POST",
      { action: "style", style: "plain", transcriptId: f.transcriptId },
    );
    expect(refused.status).toBe(409);
    expect(await f.captions()).toBe(own);
  } finally {
    await f.fixture.close();
  }
});

test("captions Cutroom laid out still follow every edit, after word corrections too", async () => {
  const f = await handEditedCaptions((html) => html);
  try {
    // Correcting a word keeps its line, though these would each break the lines elsewhere.
    for (const [wordId, text, command] of [
      [
        "w2",
        "considerably more room",
        { type: "move", clipIds: ["talk"], by: 20 },
      ],
      [
        "w3",
        "now, whatever the reason",
        { type: "removeRange", from: 60, to: 64, ripple: true },
      ],
      [
        "w4",
        "Stop.",
        { type: "setTiming", clipId: "talk", playbackRate: 1.25 },
      ],
      ["w6", "Keep.", { type: "setTrack", index: 0, name: "Talk" }],
    ] as const) {
      await f.json("/captions", "POST", {
        action: "word",
        transcriptId: f.transcriptId,
        wordId,
        text,
      });
      expect((await f.read()).handEdits, text).toEqual([]);
      expect(await f.edit(command), text).toEqual([]);
      expect(await f.read(), text).toMatchObject({
        stale: false,
        handEdits: [],
        edits: { [wordId]: text },
      });
    }
  } finally {
    await f.fixture.close();
  }
});

test("importing a script again says when it replaced captions edited by hand", async () => {
  const f = await handEditedCaptions(raised);
  const again = async () =>
    TranscriptImportedSchema.parse(
      await f.json("/transcripts/import", "POST", {
        mediaPath: "talk.mp4",
        words,
      }),
    ).captionHandEditsReplaced;
  try {
    expect(await again()).toEqual(["styling"]);
    await f.json("/history/undo", "POST");
    expect(await f.captions()).toBe(f.edited);
  } finally {
    await f.fixture.close();
  }
});

const secondTake = [
  { id: "s1", text: "Next", start: 0.2, end: 0.6 },
  { id: "s2", text: "take.", start: 0.7, end: 1.2 },
  { id: "s3", text: "Going", start: 3, end: 3.4 },
  { id: "s4", text: "home.", start: 3.5, end: 4 },
];

/** Two takes captioned one after the other, the second starting at `at` on `track`. */
async function twoTakes(at: number, track = 0) {
  const { fixture, project, json } = await captionsFixture();
  await writeFile(join(project.path, "next.mp4"), "not decoded in this test");
  await writeFile(
    join(project.path, "index.html"),
    source
      .replace('data-duration="12"><video', 'data-duration="20"><video')
      .replace('data-duration="12" data-track-index="0"', (window) =>
        track ? window : window.replace("12", String(at)),
      )
      .replace(
        "</main>",
        `<video id="next" class="clip" src="next.mp4" data-start="${at}" data-duration="5" data-track-index="${track}"></video></main>`,
      ),
  );
  const caption = async (mediaPath: string, spoken: typeof words) => {
    const transcript = TranscriptSchema.parse(
      await json("/transcripts/import", "POST", { mediaPath, words: spoken }),
    );
    return CaptionsViewSchema.parse(
      await json("/captions", "POST", {
        action: "generate",
        transcriptId: transcript.id,
      }),
    );
  };
  const first = await caption("talk.mp4", words);
  const second = await caption("next.mp4", secondTake);
  const view = async () => TimelineViewSchema.parse(await json("/timeline"));
  const placed = async () => {
    const { timeline } = await view();
    return [first, second].map(({ clipId }) => {
      const clip = timeline.clips.find(({ id }) => id === clipId)!;
      return {
        track: clip.track,
        start: clip.start,
        end: clip.start + clip.duration,
      };
    });
  };
  const edit = async (...commands: unknown[]) =>
    json("/commands", "POST", {
      expectedRevision: (await view()).revision,
      commands,
    });
  const captions = async () =>
    z
      .object({ captions: z.array(CaptionsViewSchema) })
      .parse(await json("/captions")).captions;
  const problems = async () => {
    const linter = createLinter();
    try {
      const { results } = await linter.project(project.path);
      return results.flatMap(({ result }) =>
        result.findings
          .filter(({ code }) => code === "multiple_caption_tracks")
          .map(({ message }) => message),
      );
    } finally {
      await linter.close();
    }
  };
  return { fixture, project, view, placed, edit, captions, problems };
}

test("a second take's captions join the first's track, one line on screen at the cut, through later edits", async () => {
  const { fixture, placed, edit, captions, problems } = await twoTakes(8);
  try {
    // The first take's last word ends at 8 s; its line would stay up until 8.6 s.
    expect(await placed()).toEqual([
      { track: 1, start: 30, end: 246 },
      { track: 1, start: 246, end: 378 },
    ]);
    expect(await problems()).toEqual([]);
    await edit({ type: "removeRange", from: 120, to: 165, ripple: true });
    expect(await placed()).toEqual([
      { track: 1, start: 30, end: 201 },
      { track: 1, start: 201, end: 333 },
    ]);
    expect((await captions()).map(({ stale }) => stale)).toEqual([
      false,
      false,
    ]);
  } finally {
    await fixture.close();
  }
});

test("a caption line sent with an edit stops where its take's captions end and the next take's begin", async () => {
  const { fixture, project, view } = await twoTakes(8);
  try {
    const cut = await view();
    const sent = await nearbyCaptions(
      project,
      cut.composition,
      cut.timeline,
      [8],
    );
    const shown = (frame: number) =>
      captionLinesAt(sent, cut, frame)?.map(
        ({ html }) =>
          html && parseSourceDocument(html).document.body.textContent,
      );
    expect(shown(245)).toEqual([expect.any(String), null]);
    expect(shown(246)).toEqual([null, expect.any(String)]);
  } finally {
    await fixture.close();
  }
});

test("captions added again after they were removed go back on the track they left", async () => {
  const { fixture, project, edit, view } = await twoTakes(8);
  try {
    const clipIds = (await view()).timeline.clips
      .filter(({ kind }) => kind === "composition")
      .map(({ id }) => id);
    await edit({ type: "remove", clipIds, ripple: false });
    const { transcripts } = await fixture.store.document(project);
    for (const { id } of transcripts)
      await fixture.request(`/projects/${project.id}/captions`, "POST", {
        action: "generate",
        transcriptId: id,
      });
    const { timeline } = await view();
    expect(
      timeline.clips
        .filter(({ kind }) => kind === "composition")
        .map(({ track }) => track),
    ).toEqual([1, 1]);
    expect(timeline.tracks.map(({ index }) => index)).not.toContain(2);
  } finally {
    await fixture.close();
  }
});

test("captions sharing a track move apart when an edit plays one take on both sides of the other", async () => {
  const { fixture, view, placed, edit, captions } = await twoTakes(8);
  try {
    await edit({ type: "split", at: 180, clipIds: ["talk"] });
    const tail = (await view()).timeline.clips.find(
      (clip) => clip.track === 0 && clip.start === 180,
    )!;
    await edit({ type: "move", clipIds: [tail.id], by: 240 });
    expect((await placed()).map(({ track }) => track)).toEqual([1, 2]);
    expect(
      (await view()).timeline.tracks.find(({ index }) => index === 2),
    ).toMatchObject({ kind: "video", name: "Captions", autoSelect: false });
    await edit({ type: "removeRange", from: 60, to: 75, ripple: true });
    expect((await captions()).map(({ stale }) => stale)).toEqual([
      false,
      false,
    ]);
  } finally {
    await fixture.close();
  }
});

test("a line ends where another take cuts in, and the captions still follow later edits", async () => {
  for (const { at, hold } of [
    { at: 156, hold: false },
    { at: 204, hold: true },
  ]) {
    const { fixture, project, view, edit, captions } = await twoTakes(8);
    try {
      const [first] = await captions();
      if (hold)
        await fixture.request(`/projects/${project.id}/captions`, "POST", {
          action: "layout",
          transcriptId: first!.transcriptId,
          hold,
        });
      await edit({ type: "split", at, clipIds: ["talk"] });
      const tail = (await view()).timeline.clips.find(
        (clip) => clip.track === 0 && clip.start === at,
      )!;
      await edit(
        { type: "move", clipIds: [tail.id], by: 400 },
        { type: "move", clipIds: ["next"], by: at - 240 },
        { type: "trim", clipId: "next", edge: "end", to: at + 123 },
        { type: "move", clipIds: [tail.id], by: 123 - 400 },
      );
      const overlaps = async () =>
        (await captions())
          .flatMap(({ cues }) => cues)
          .toSorted((a, b) => a.start - b.start)
          .filter(
            (cue, index, all) => cue.end > (all[index + 1]?.start ?? Infinity),
          );
      expect((await captions())[0]!.cues[1]!.end).toBe(at / 30);
      expect(await overlaps()).toEqual([]);
      await edit({ type: "removeRange", from: 60, to: 75, ripple: true });
      expect(await overlaps()).toEqual([]);
      expect(
        (await captions()).map(({ stale, handEdits }) => ({
          stale,
          handEdits,
        })),
      ).toEqual([
        { stale: false, handEdits: [] },
        { stale: false, handEdits: [] },
      ]);
    } finally {
      await fixture.close();
    }
  }
});

test("captions of takes that play over each other keep their own tracks and are not reported as a problem", async () => {
  const { fixture, placed, problems } = await twoTakes(3, 1);
  try {
    expect((await placed()).map(({ track }) => track)).toEqual([2, 3]);
    expect(await problems()).toEqual([]);
  } finally {
    await fixture.close();
  }
});
