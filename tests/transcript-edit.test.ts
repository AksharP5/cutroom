import { expect, test } from "bun:test";
import { chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { stampHfIdsInPlace } from "@hyperframes/parsers/hf-ids";
import { parseSourceDocument } from "@hyperframes/studio-server";
import { ProjectDocumentSchema, TranscriptSchema } from "../src/shared/project";
import { NotebookSchema } from "../src/shared/review";
import { createTranscriptService } from "../src/server/transcript/service";
import { transcriptsReply } from "../src/server/mcp/transcriptReply";
import { listMedia } from "../src/server/projects/media";
import {
  EDIT_SUMMARY_HEADER,
  emptyTimelineSettings,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import {
  parseComposition,
  refreshGeneratedStyles,
} from "../src/server/timeline/composition";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { projectFixture } from "./project-fixture";

const source = `<!doctype html><html><head><style>#footage{position:absolute;width:100%;height:100%;object-fit:cover}</style></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="14"><video id="footage" class="clip" src="footage.mp4" data-start="0" data-duration="10" data-track-index="0" data-media-start="2"></video><video id="following" class="clip" src="footage.mp4" data-start="10" data-duration="4" data-track-index="0" data-media-start="10"></video><div id="other-track" class="clip" data-start="8" data-duration="2" data-track-index="1">Overlay</div></main></body></html>`;
const words = [
  { id: "one", text: "Keep", start: 2, end: 3 },
  { id: "two", text: "this", start: 3, end: 4 },
  { id: "three", text: "remove", start: 4, end: 5 },
  { id: "four", text: "phrase", start: 5, end: 6 },
  { id: "five", text: "continue", start: 6, end: 7 },
];

test("script edits preserve legacy cuts and check only the original playable source", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Legacy overlap" });
    const index = join(project.path, "index.html");
    const clip =
      '<audio id="speech" class="clip" src="speech.wav" data-start="0" data-duration="3" data-media-start="2" data-playback-rate="2"></audio>';
    const html = `<html><body><main data-composition-id="main" data-duration="3">${clip}</main></body></html>`;
    await writeFile(index, html);
    await writeFile(join(project.path, "speech.wav"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      elementId: "speech",
      language: "en",
      words: [
        { id: "outside", text: "Outside", start: 0.5, end: 1.75 },
        { id: "legacy", text: "Legacy", start: 1.5, end: 4 },
        { id: "covered", text: "Covered", start: 2.5, end: 3 },
        { id: "nested", text: "Nested", start: 3.25, end: 3.75 },
        { id: "safe", text: "Safe", start: 4, end: 5 },
        { id: "touching", text: "Touching", start: 5, end: 6 },
      ],
    });
    // Before overlap protection, cutting "Legacy" removed playable source [2, 4].
    const anchor = `<template data-cutroom-anchor="${transcript.id}" data-cutroom-start="0" data-cutroom-track="0"></template>`;
    const piece = clip
      .replace(
        'id="speech"',
        `id="legacy-piece" data-cutroom-transcript="${transcript.id}"`,
      )
      .replace('data-duration="3"', 'data-duration="2"')
      .replace('data-media-start="2"', 'data-media-start="4"');
    const legacy = html
      .replace('data-duration="3"', 'data-duration="2"')
      .replace(clip, anchor + piece);
    const document = await fixture.store.document(project);
    document.transcripts[0]!.cutWordIds = ["legacy"];
    await fixture.store.writeDocument(project, document);
    await writeFile(index, legacy);

    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    expect((await edit("cut", "legacy")).entry).toBeNull();
    expect((await edit("restore", "covered")).entry).toBeNull();
    expect(await readFile(index, "utf8")).toBe(legacy);

    await edit("cut", "outside", "nested", "safe");
    const { value: partial } = await edit("restore", "safe");
    expect(partial.cutWordIds).toEqual(["legacy", "outside", "nested"]);
    expect(
      partial.words.find((word) => word.id === "touching")?.timelineStart,
    ).toBe(0.5);
    await expect(edit("restore", "legacy")).rejects.toThrow(
      'Restoring "Legacy" would leave some of its audio cut.',
    );
    const { value: restored } = await edit("restore", "legacy", "nested");
    expect(restored.cutWordIds).toEqual(["outside"]);
    expect(restored.duration).toBe(3);
    expect(
      restored.words.find((word) => word.id === "covered")?.timelineStart,
    ).toBe(0.25);
    expect((await edit("restore", "outside")).value.cutWordIds).toEqual([]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a kept word that touches a fractional source end does not block a cut", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Touching words" });
    await writeFile(
      join(project.path, "index.html"),
      '<html><body><main data-composition-id="main" data-duration="0.2"><audio id="speech" src="speech.wav" data-start="0" data-duration="0.2" data-media-start="0.1"></audio></main></body></html>',
    );
    await writeFile(join(project.path, "speech.wav"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      elementId: "speech",
      language: "en",
      words: [
        { id: "cut", text: "Cut", start: 0.1, end: 0.3 },
        { id: "keep", text: "Keep", start: 0.3, end: 0.4 },
      ],
    });
    const { value: edited } = await service.cutWords(project, transcript.id, {
      wordIds: ["cut"],
      action: "cut",
    });
    expect(edited.cutWordIds).toEqual(["cut"]);
    expect(edited.duration).toBe(0);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a transcript read is a 304 until the words or their place on the timeline change", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Script reads" });
    const index = join(project.path, "index.html");
    await writeFile(index, source);
    await writeFile(join(project.path, "footage.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "footage",
      language: "en",
      words,
    });
    const read = (etag?: string) =>
      fixture.app.request(`/api/cutroom/projects/${project.id}/transcripts`, {
        headers: etag ? { "if-none-match": etag } : {},
      });
    const first = await read();
    const etag = first.headers.get("etag")!;
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    // An edit that leaves the take's words where they were.
    await writeFile(index, source.replace(">Overlay<", ">Title<"));
    const unchanged = await read(etag);
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    // Cutting words moves the ones after them earlier on the timeline.
    await service.cutWords(project, transcript.id, {
      wordIds: ["three"],
      action: "cut",
    });
    const moved = await read(etag);
    expect(moved.status).toBe(200);
    expect(moved.headers.get("etag")).not.toBe(etag);
    expect(await moved.text()).toContain('"cut":true');
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts protect a kept word inside a gap the cut union merges", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Merged script cuts" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "footage",
      language: "en",
      words: [
        { id: "before", text: "Before", start: 3, end: 4 },
        { id: "kept", text: "Kept", start: 4, end: 4.0005 },
        { id: "after", text: "After", start: 4.0005, end: 5 },
      ],
    });
    await expect(
      service.cutWords(project, transcript.id, {
        wordIds: ["before", "after"],
        action: "cut",
      }),
    ).rejects.toThrow('Cut would remove audio from the kept word "Kept".');
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts alter real media offsets, ripple the tracks that follow, restore, and share undo", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Script cuts" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(
      join(project.path, "footage.mp4"),
      "source bytes stay unchanged",
    );
    const imported = await fixture.request(
      `/projects/${project.id}/transcripts/import`,
      "POST",
      { mediaPath: "footage.mp4", elementId: "footage", words },
    );
    expect(imported.status).toBe(201);
    const transcript = TranscriptSchema.parse(await imported.json());
    const cut = await fixture.request(
      `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
      "POST",
      { wordIds: ["three", "four"], action: "cut" },
    );
    expect(cut.status).toBe(200);
    const after = await readFile(join(project.path, "index.html"), "utf8");
    const document = parseSourceDocument(after).document;
    const clips = [
      ...document.querySelectorAll("video[data-cutroom-transcript]"),
    ];
    expect(clips).toHaveLength(2);
    expect(
      clips.map((clip) => [
        Number(clip.getAttribute("data-start")),
        Number(clip.getAttribute("data-duration")),
        Number(clip.getAttribute("data-media-start")),
      ]),
    ).toEqual([
      [0, 2, 2],
      [2, 6, 6],
    ]);
    expect(
      document.querySelector("#following")?.getAttribute("data-start"),
    ).toBe("8");
    // A clip on a sync-locked track moves with the cut, as it does for a ripple delete.
    expect(
      document.querySelector("#other-track")?.getAttribute("data-start"),
    ).toBe("6");
    expect(
      document
        .querySelector("[data-composition-id]")
        ?.getAttribute("data-duration"),
    ).toBe("12");
    expect(
      [...document.querySelectorAll("style")]
        .map((style) => style.textContent)
        .join(""),
    ).toContain(`#${clips[1]!.id}`);
    // The new piece's id is one no clip has had, and the project's id list keeps it spent.
    expect(clips[1]!.id).toMatch(/-cut-[a-z0-9]{6}$/);
    expect(
      JSON.parse(
        await readFile(join(project.path, ".cutroom/ids.json"), "utf8"),
      ).ids,
    ).toContain(clips[1]!.id);
    expect(await readFile(join(project.path, "footage.mp4"), "utf8")).toBe(
      "source bytes stay unchanged",
    );
    expect(
      (await listMedia(project)).find((clip) => clip.elementId === "footage")
        ?.duration,
    ).toBe(8);
    const list = await (
      await fixture.request(`/projects/${project.id}/transcripts`)
    ).json();
    expect(JSON.stringify(list)).toContain('"timelineStart":2');
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
    expect(
      (await fixture.store.document(project)).transcripts[0]?.cutWordIds,
    ).toEqual([]);
    expect(
      (await fixture.request(`/projects/${project.id}/history/redo`, "POST"))
        .status,
    ).toBe(200);
    expect(
      (await fixture.store.document(project)).transcripts[0]?.cutWordIds,
    ).toEqual(["three", "four"]);
    expect(
      (
        await fixture.request(
          `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
          "POST",
          { wordIds: ["three", "four"], action: "restore" },
        )
      ).status,
    ).toBe(200);
    const restored = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(
      restored.querySelectorAll("video[data-cutroom-transcript]"),
    ).toHaveLength(1);
    expect(
      restored.querySelector("#footage")?.getAttribute("data-duration"),
    ).toBe("10");
    expect(
      restored.querySelector("#footage")?.getAttribute("data-media-start"),
    ).toBe("2");
    expect(
      restored.querySelector("#following")?.getAttribute("data-start"),
    ).toBe("10");
    expect(
      restored
        .querySelector("[data-composition-id]")
        ?.getAttribute("data-duration"),
    ).toBe("14");
  } finally {
    await fixture.close();
  }
});

test("a script cut that removes the original piece spends its id, so restoring the word never duplicates it", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Spent ids" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "bytes");
    const transcript = TranscriptSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/transcripts/import`,
          "POST",
          { mediaPath: "footage.mp4", elementId: "footage", words },
        )
      ).json(),
    );
    const edit = (wordIds: string[], action: "cut" | "restore") =>
      fixture.request(
        `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
        "POST",
        { wordIds, action },
      );
    // Cutting the first word removes the piece that carries the id `footage`.
    expect((await edit(["one"], "cut")).status).toBe(200);
    const html = () => readFile(join(project.path, "index.html"), "utf8");
    expect(await html()).not.toContain('id="footage"');

    // A timeline cut cannot give that id to another clip.
    const { revision } = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    );
    const named = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      {
        expectedRevision: revision,
        commands: [
          {
            type: "split",
            at: 360,
            clipIds: ["following"],
            ids: { following: ["footage"] },
          },
        ],
      },
    );
    expect(named.status).toBe(422);

    // Restoring the word brings `footage` back, and it is the only clip with that id.
    expect((await edit(["one"], "restore")).status).toBe(200);
    expect((await html()).match(/id="footage"/g)).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("script edits reject unknown words, stale versions, and unsupported linked media", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Boundary checks" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "original");
    const imported = TranscriptSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/transcripts/import`,
          "POST",
          { mediaPath: "footage.mp4", elementId: "footage", words },
        )
      ).json(),
    );
    const path = `/projects/${project.id}/transcripts/${imported.id}/cuts`;
    expect(
      (
        await fixture.request(path, "POST", {
          wordIds: ["missing"],
          action: "cut",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fixture.request(path, "POST", {
          wordIds: ["three"],
          action: "cut",
          expectedVersion: "stale",
        })
      ).status,
    ).toBe(409);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
    const document = ProjectDocumentSchema.parse(
      await (await fixture.request(`/projects/${project.id}/document`)).json(),
    );
    expect(document.transcripts[0]?.cutWordIds).toEqual([]);
    const linked = await fixture.store.create({ name: "Linked clips" });
    await writeFile(join(linked.path, "footage.mp4"), "media");
    await writeFile(
      join(linked.path, "index.html"),
      source
        .replace('id="footage"', 'id="footage" data-link="pair"')
        .replace('id="following"', 'id="following" data-link="pair"'),
    );
    expect(
      (
        await fixture.request(
          `/projects/${linked.id}/transcripts/import`,
          "POST",
          { mediaPath: "footage.mp4", elementId: "footage", words },
        )
      ).status,
    ).toBe(422);
  } finally {
    await fixture.close();
  }
});

test("moving then fully cutting and restoring a clip preserves its lane, position, and word seeking", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Moved script" });
    const original =
      '<html><body><main data-composition-id="main" data-duration="14"><video id="speech" class="clip" src="speech.wav" data-start="0" data-duration="4" data-track-index="2"></video><video id="later" class="clip" src="speech.wav" data-start="10" data-duration="4" data-track-index="2" data-media-start="4"></video><div id="other" data-start="10" data-duration="4" data-track-index="0"></div></main></body></html>';
    await writeFile(join(project.path, "index.html"), original);
    await writeFile(join(project.path, "speech.wav"), "media");
    const service = createTranscriptService(fixture.store);
    const transcript = await service.importTranscript(project, {
      mediaPath: "speech.wav",
      sourceFile: "index.html",
      elementId: "speech",
      language: "en",
      words: [
        { id: "first", text: "First", start: 0, end: 2 },
        { id: "second", text: "second", start: 2, end: 4 },
      ],
    });
    await writeFile(
      join(project.path, "index.html"),
      original.replace('data-start="0"', 'data-start="5"'),
    );
    expect(
      (await service.list(project)).transcripts[0]?.words[1]?.timelineStart,
    ).toBe(7);
    const { value: partiallyCut } = await service.cutWords(
      project,
      transcript.id,
      {
        wordIds: ["first"],
        action: "cut",
      },
    );
    expect(partiallyCut.words[1]?.timelineStart).toBe(5);
    expect(
      (await fixture.store.document(project)).transcripts[0]?.original.start,
    ).toBe(5);
    await service.cutWords(project, transcript.id, {
      wordIds: ["second"],
      action: "cut",
    });
    const empty = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(
      empty.querySelectorAll("video[data-cutroom-transcript]"),
    ).toHaveLength(0);
    expect(empty.querySelector("#later")?.getAttribute("data-start")).toBe("6");
    expect(empty.querySelector("#other")?.getAttribute("data-start")).toBe("6");
    const { value: restored } = await service.cutWords(project, transcript.id, {
      wordIds: ["first", "second"],
      action: "restore",
    });
    expect(restored.words[0]?.timelineStart).toBe(5);
    expect(restored.words[1]?.timelineStart).toBe(7);
    const final = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(final.querySelector("#speech")?.getAttribute("data-start")).toBe(
      "5",
    );
    expect(
      final.querySelector("#speech")?.getAttribute("data-track-index"),
    ).toBe("2");
    expect(final.querySelector("#later")?.getAttribute("data-start")).toBe(
      "10",
    );
    expect(final.querySelector("#other")?.getAttribute("data-start")).toBe(
      "10",
    );
    await service.dispose();
  } finally {
    await fixture.close();
  }
});

const localMedia = process.env.CUTROOM_TRANSCRIBE_TEST_MEDIA;
test.skipIf(!localMedia)(
  "installed local Whisper produces a real word-timed transcript",
  async () => {
    const fixture = await projectFixture();
    try {
      const project = await fixture.store.create({
        name: "Local transcription",
      });
      await writeFile(
        join(project.path, "speech.wav"),
        await readFile(localMedia!),
      );
      await writeFile(
        join(project.path, "index.html"),
        '<html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12"><audio id="speech" class="clip" src="speech.wav" data-start="0" data-duration="12"></audio></main></body></html>',
      );
      const service = createTranscriptService(fixture.store);
      const job = await service.start(project, {
        mediaPath: "speech.wav",
        sourceFile: "index.html",
        elementId: "speech",
        language: "en",
      });
      const deadline = Date.now() + 120_000;
      while (job.status === "running" && Date.now() < deadline)
        await Bun.sleep(100);
      expect(job.status).toBe("complete");
      const transcripts = (await service.list(project)).transcripts;
      expect(transcripts[0]!.words.length).toBeGreaterThan(10);
      expect(
        transcripts[0]!.words.some((word) => /country/i.test(word.text)),
      ).toBe(true);
      await service.dispose();
    } finally {
      await fixture.close();
    }
  },
  150_000,
);

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}

const installedWhisper = {
  available: true,
  binary: "/test/whisper-cli",
  modelsDir: "/test/models",
  models: ["ggml-small.en.bin"],
  model: "small.en",
};

test("transcription admission is exclusive and shutdown prevents a late start", async () => {
  const fixture = await projectFixture();
  const discovery = gate();
  const service = createTranscriptService(fixture.store, {
    availability: async () => {
      await discovery.waiting;
      return installedWhisper;
    },
  });
  try {
    const project = await fixture.store.create({ name: "Admission" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const input = {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
    };
    const first = service.start(project, input);
    await expect(service.start(project, input)).rejects.toThrow(
      "already being transcribed",
    );
    await service.dispose();
    discovery.release();
    await expect(first).rejects.toThrow("shutting down");
    expect((await fixture.store.document(project)).transcripts).toEqual([]);
  } finally {
    discovery.release();
    await service.dispose();
    await fixture.close();
  }
});

test("a cancelled transcription cannot import a late successful engine result", async () => {
  const fixture = await projectFixture();
  const engine = gate();
  const entered = gate();
  const service = createTranscriptService(fixture.store, {
    availability: async () => installedWhisper,
    transcribe: async (options) => {
      if (!options.dir)
        throw new Error("The engine requires a scratch folder.");
      const transcriptPath = join(options.dir, "transcript.json");
      await writeFile(transcriptPath, JSON.stringify(words));
      entered.release();
      await engine.waiting;
      return {
        kind: "transcribed",
        engine: "whisper",
        model: "small.en",
        detectedLanguage: "en",
        wordCount: words.length,
        durationSeconds: 10,
        speechOnsetSeconds: 2,
        transcriptPath,
      };
    },
  });
  try {
    const project = await fixture.store.create({ name: "Late transcription" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const job = await service.start(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
    });
    await entered.waiting;
    service.cancel(job.id);
    engine.release();
    await service.dispose();
    expect(service.getJob(job.id).status).toBe("cancelled");
    expect((await fixture.store.document(project)).transcripts).toEqual([]);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      source,
    );
  } finally {
    engine.release();
    await service.dispose();
    await fixture.close();
  }
});

test("a cancelled transcript import waiting for a history transaction makes no edit", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  const blocker = gate();
  const entered = gate();
  try {
    const project = await fixture.store.create({ name: "Queued transcript" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const holding = fixture.store.mutate(
      project,
      "In-flight edit",
      async () => {
        entered.release();
        await blocker.waiting;
      },
    );
    await entered.waiting;
    const controller = new AbortController();
    const pending = service.importTranscript(
      project,
      {
        mediaPath: "footage.mp4",
        sourceFile: "index.html",
        elementId: "footage",
        language: "en",
        words,
      },
      { signal: controller.signal },
    );
    controller.abort();
    blocker.release();
    await holding;
    await expect(pending).rejects.toThrow();
    expect((await fixture.store.document(project)).transcripts).toEqual([]);
  } finally {
    blocker.release();
    await service.dispose();
    await fixture.close();
  }
});

test("notebook refreshes exclude transcript words and only revise when script data changes", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Compact notebook" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const service = createTranscriptService(fixture.store);
    const transcript = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
      words,
    });
    const before = NotebookSchema.strict().parse(
      await (await fixture.request(`/projects/${project.id}/notebook`)).json(),
    );
    expect(Object.keys(before).sort()).toEqual(["items", "transcriptVersion"]);
    await fixture.request(`/projects/${project.id}/annotations`, "POST", {
      kind: "comment",
      body: "A new note",
      time: 0,
    });
    const annotated = NotebookSchema.strict().parse(
      await (await fixture.request(`/projects/${project.id}/notebook`)).json(),
    );
    expect(annotated.items).toHaveLength(1);
    expect(annotated.transcriptVersion).toBe(before.transcriptVersion);
    await service.cutWords(project, transcript.id, {
      wordIds: ["three"],
      action: "cut",
    });
    const cut = NotebookSchema.strict().parse(
      await (await fixture.request(`/projects/${project.id}/notebook`)).json(),
    );
    expect(cut.transcriptVersion).not.toBe(before.transcriptVersion);
    expect(
      (await fixture.store.document(project)).transcripts[0]?.words,
    ).toHaveLength(words.length);
    await service.dispose();
  } finally {
    await fixture.close();
  }
});

test("transcript views share a current source snapshot and refresh after outside moves", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({
      name: "Fresh transcript views",
    });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const first = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
      words,
    });
    await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "following",
      language: "en",
      words: [{ id: "next", text: "Next", start: 12, end: 13 }],
    });
    expect(
      (await service.list(project)).transcripts.map(
        (item) => item.words[0]?.timelineStart,
      ),
    ).toEqual([0, 12]);
    await writeFile(
      join(project.path, "index.html"),
      source
        .replace('data-start="10"', 'data-start="12"')
        .replace('data-start="0"', 'data-start="3"'),
    );
    expect(
      (await service.list(project)).transcripts.map(
        (item) => item.words[0]?.timelineStart,
      ),
    ).toEqual([3, 14]);
    const { value: unchanged } = await service.cutWords(project, first.id, {
      wordIds: ["one"],
      action: "restore",
    });
    expect(unchanged.words[0]?.timelineStart).toBe(3);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts ripple implicit track zero without moving a nested scene's internal clips", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Nested lane timing" });
    const html =
      '<html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="15"><video id="speech" src="speech.mp4" class="clip" data-start="0" data-duration="4"></video><div id="later" class="clip" data-start="4" data-duration="1"></div><section id="scene" class="clip" data-start="10" data-duration="5"><div id="inside" class="clip" data-start="2" data-duration="2"></div></section></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      mediaPath: "speech.mp4",
      sourceFile: "index.html",
      elementId: "speech",
      language: "en",
      words: [{ id: "cut", text: "cut", start: 1, end: 2 }],
    });
    await service.cutWords(project, transcript.id, {
      wordIds: ["cut"],
      action: "cut",
    });
    const document = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(document.querySelector("#later")?.getAttribute("data-start")).toBe(
      "3",
    );
    expect(document.querySelector("#scene")?.getAttribute("data-start")).toBe(
      "9",
    );
    expect(document.querySelector("#inside")?.getAttribute("data-start")).toBe(
      "2",
    );
    await service.cutWords(project, transcript.id, {
      wordIds: ["cut"],
      action: "restore",
    });
    const restored = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(restored.querySelector("#scene")?.getAttribute("data-start")).toBe(
      "10",
    );
    expect(restored.querySelector("#inside")?.getAttribute("data-start")).toBe(
      "2",
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts keep the clip's fades on its first and last pieces, and a piece's own volume", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Script fades" });
    const faded = source.replace(
      'data-media-start="2"></video>',
      'data-media-start="2" data-fade-in="0.5" data-fade-out="0.75"></video>',
    );
    await writeFile(join(project.path, "index.html"), faded);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
      words,
    });
    const fades = async () =>
      [
        ...parseSourceDocument(
          await readFile(join(project.path, "index.html"), "utf8"),
        ).document.querySelectorAll("video[data-cutroom-transcript]"),
      ]
        .sort(
          (a, b) =>
            Number(a.getAttribute("data-start")) -
            Number(b.getAttribute("data-start")),
        )
        .map((piece) => [
          piece.getAttribute("data-fade-in"),
          piece.getAttribute("data-fade-out"),
        ]);
    const cut = (wordIds: string[], action: "cut" | "restore" = "cut") =>
      service.cutWords(project, transcript.id, { wordIds, action });

    await cut(["two", "four"]);
    expect(await fades()).toEqual([
      ["0.5", null],
      [null, null],
      [null, "0.75"],
    ]);
    // A later cut reads those pieces as one clip and keeps the fades on its edges.
    await cut(["three"]);
    expect(await fades()).toEqual([
      ["0.5", null],
      [null, "0.75"],
    ]);
    await cut(["two", "three", "four"], "restore");
    expect(await fades()).toEqual([["0.5", "0.75"]]);

    await cut(["three"]);
    const html = await readFile(join(project.path, "index.html"), "utf8");
    const louder = html.replace(
      'data-fade-out="0.75"',
      'data-fade-out="0.75" data-volume="0.5"',
    );
    expect(louder).not.toBe(html);
    await writeFile(join(project.path, "index.html"), louder);
    // A piece's own volume stays with it.
    await cut(["one"]);
    const volumes = [
      ...parseSourceDocument(
        await readFile(join(project.path, "index.html"), "utf8"),
      ).document.querySelectorAll("video[data-cutroom-transcript]"),
    ].map((piece) => piece.getAttribute("data-volume"));
    expect(volumes).toEqual([null, "0.5"]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script changes preserve outside source-offset and nested-source edits by refusing ambiguous cuts", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({
      name: "Preserve independent media edits",
    });
    const html = source
      .replace('src="footage.mp4" data-start="0"', 'data-start="0"')
      .replace(
        'data-media-start="2"></video>',
        'data-media-start="2"><source src="footage.mp4"></video>',
      );
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
      words,
    });
    const trimmed = html.replace(
      'data-media-start="2"',
      'data-media-start="3"',
    );
    await writeFile(join(project.path, "index.html"), trimmed);
    await expect(
      service.cutWords(project, transcript.id, {
        wordIds: ["three"],
        action: "cut",
      }),
    ).rejects.toThrow("timing changed outside Script");
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      trimmed,
    );
    const replaced = html.replace(
      '<source src="footage.mp4">',
      '<source src="replacement.mp4">',
    );
    await writeFile(join(project.path, "index.html"), replaced);
    await expect(
      service.cutWords(project, transcript.id, {
        wordIds: ["three"],
        action: "cut",
      }),
    ).rejects.toThrow("source or playback rate changed");
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      replaced,
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts recheck links and animation added after transcript import", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Late media links" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "footage",
      language: "en",
      words,
    });
    const linked = source
      .replace('id="footage"', 'id="footage" data-link="pair"')
      .replace('id="following"', 'id="following" data-link="pair"');
    await writeFile(join(project.path, "index.html"), linked);
    await expect(
      service.cutWords(project, transcript.id, {
        wordIds: ["three"],
        action: "cut",
      }),
    ).rejects.toThrow("covers a different part of the timeline");
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      linked,
    );
    const animated = source.replace(
      "</body>",
      '<script>gsap.to("#footage", {x: 10});</script></body>',
    );
    await writeFile(join(project.path, "index.html"), animated);
    await expect(
      service.cutWords(project, transcript.id, {
        wordIds: ["three"],
        action: "cut",
      }),
    ).rejects.toThrow("scripted animation");
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      animated,
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut ripples a linked picture and its sound together, and restoring a word restores both", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Linked talking head" });
    const index = join(project.path, "index.html");
    const pair = (id: string, start: number, duration: number, link: string) =>
      `<video id="${id}" class="clip" src="footage.mp4" muted data-start="${start}" data-duration="${duration}" data-track-index="0" data-media-start="${start + 2}" data-link="${link}"></video>` +
      `<audio id="${id}-sound" src="footage.mp4" data-start="${start}" data-duration="${duration}" data-track-index="1" data-media-start="${start + 2}" data-link="${link}"></audio>`;
    const linked = `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="14">${pair("talk", 0, 10, "lk-1")}${pair("next", 10, 4, "lk-2")}<div id="cutroom-look" data-cutroom-adjustment data-cutroom-look data-start="0" data-duration="14" data-track-index="2"></div></main></body></html>`;
    await writeFile(index, linked);
    await writeFile(join(project.path, "footage.mp4"), "media");
    // The sound names the transcript as well as the picture does.
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "talk-sound",
      language: "en",
      words,
    });
    const clips = async () => {
      const { document } = parseSourceDocument(await readFile(index, "utf8"));
      const timing = (selector: string) =>
        [...document.querySelectorAll(selector)].map((element) =>
          [
            "data-start",
            "data-duration",
            "data-media-start",
            "data-track-index",
            "data-link",
          ]
            .map((name) => element.getAttribute(name))
            .join(" "),
        );
      return {
        picture: timing("video"),
        sound: timing("audio"),
        root: document
          .querySelector("[data-composition-id]")
          ?.getAttribute("data-duration"),
        look: document
          .querySelector("#cutroom-look")
          ?.getAttribute("data-duration"),
      };
    };
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });

    const { value: cut } = await edit("cut", "three", "four");
    // The talk's 8 seconds and the next pair's 4: every piece of the file counts, picture and
    // sound at one place counting once.
    expect(cut.duration).toBe(12);
    expect(await clips()).toEqual({
      picture: ["0 2 2 0 lk-1", "2 6 6 0 lk-3", "8 4 12 0 lk-2"],
      sound: ["0 2 2 1 lk-1", "2 6 6 1 lk-3", "8 4 12 1 lk-2"],
      root: "12",
      look: "12",
    });
    // A later cut finds the sound's pieces again.
    await edit("cut", "one");
    expect((await clips()).sound).toEqual([
      "0 1 3 1 lk-1",
      "1 6 6 1 lk-3",
      "7 4 12 1 lk-2",
    ]);

    await edit("restore", "one", "three", "four");
    expect(await clips()).toEqual({
      picture: ["0 10 2 0 lk-1", "10 4 12 0 lk-2"],
      sound: ["0 10 2 1 lk-1", "10 4 12 1 lk-2"],
      root: "14",
      look: "14",
    });
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

// A 29.97 fps take whose sound starts a frame later in its source, with words at SRT-style times.
const offsetTake = (soundRate = 1) => {
  const duration = String((900 * 1001) / 30000);
  return `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30000/1001" data-duration="${duration}"><video id="take" class="clip" src="footage.mp4" muted data-start="0" data-duration="${duration}" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="0" data-duration="${duration}" data-track-index="1" data-media-start="0.033367" data-playback-rate="${soundRate}" data-link="lk-1"></audio></main></body></html>`;
};
const srtWords = Array.from({ length: 70 }, (_, index) => ({
  id: `w${index}`,
  text: index % 7 ? "word" : "um",
  start: 0.137 + index * 0.4123,
  end: 0.137 + index * 0.4123 + 0.3311,
}));

async function offsetProject(name: string, html = offsetTake()) {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  const service = createTranscriptService(fixture.store);
  const project = await fixture.store.create({ name });
  const index = join(project.path, "index.html");
  await writeFile(index, html);
  await writeFile(join(project.path, "footage.mp4"), "media");
  const lanes = async () => {
    const { document } = parseSourceDocument(await readFile(index, "utf8"));
    const lane = (selector: string) =>
      [...document.querySelectorAll(selector)].map((element) => ({
        id: element.id,
        start: Number(element.getAttribute("data-start")),
        duration: Number(element.getAttribute("data-duration")),
        mediaStart: Number(element.getAttribute("data-media-start")),
        link: element.getAttribute("data-link"),
      }));
    return { picture: lane("video"), sound: lane("audio") };
  };
  const commands = async (commands: unknown[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    );
    const response = await fixture.request(
      `/projects/${project.id}/commands`,
      "POST",
      { expectedRevision: revision, commands },
    );
    expect(response.status).toBe(200);
  };
  return { fixture, service, project, index, lanes, commands };
}

test("a sound a frame later in its source stays in sync with its picture through many script cuts", async () => {
  const { fixture, service, project, index, lanes } =
    await offsetProject("Offset sound");
  try {
    const original = await readFile(index, "utf8");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const order = srtWords
      .map((word, index) => ({ word, key: (index * 37) % 70 }))
      .sort((a, b) => a.key - b.key)
      .map(({ word }) => word.id);
    const expectInSync = async () => {
      const { picture, sound } = await lanes();
      expect(sound.length).toBe(picture.length);
      picture.forEach((piece, index) => {
        expect(sound[index]!.start).toBe(piece.start);
        expect(sound[index]!.duration).toBe(piece.duration);
        expect(sound[index]!.mediaStart - piece.mediaStart).toBeCloseTo(
          0.033367,
          6,
        );
        expect(sound[index]!.link).toBe(piece.link);
      });
      return picture;
    };
    for (const id of order.slice(0, 30)) {
      const before = new Set((await lanes()).picture.map((piece) => piece.id));
      await service.cutWords(project, transcript.id, {
        action: "cut",
        wordIds: [id],
      });
      const after = await expectInSync();
      // One word comes out of one piece: at most one new piece, and every other keeps its id.
      expect(
        after.filter((piece) => !before.has(piece.id)).length,
      ).toBeLessThanOrEqual(1);
    }
    await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: order.slice(30, 50),
    });
    const pieces = await expectInSync();
    // Twenty kept words remain, so footage runs to the end of the take.
    const last = pieces.at(-1)!;
    expect(last.mediaStart + last.duration).toBeCloseTo(30.03, 2);

    await service.cutWords(project, transcript.id, {
      action: "restore",
      wordIds: order.slice(0, 50),
    });
    const restored = parseSourceDocument(
      await readFile(index, "utf8"),
    ).document;
    const originalDocument = parseSourceDocument(original).document;
    for (const id of ["take", "take-sound"])
      for (const name of [
        "data-start",
        "data-duration",
        "data-media-start",
        "data-link",
      ])
        expect(restored.getElementById(id)?.getAttribute(name)).toBe(
          originalDocument.getElementById(id)!.getAttribute(name),
        );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut keeps each piece's own gain, zoom and grade, as a razor does", async () => {
  const { fixture, service, project, index, lanes, commands } =
    await offsetProject("Polished take");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    await edit("cut", "w7", "w21");
    const first = await lanes();
    expect(first.picture).toHaveLength(3);
    // The polish pass: loudness gives every sound piece its own gain, one shot is punched in and
    // another graded.
    await commands([
      ...first.sound.map(({ id }, piece) => ({
        type: "setClip",
        clipId: id,
        volume: [0.5, 0.8, 1.2][piece],
      })),
      {
        type: "setClip",
        clipId: first.picture[1]!.id,
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        },
      },
      {
        type: "setClip",
        clipId: first.picture[2]!.id,
        grade: { adjust: { contrast: 0.2 } },
      },
    ]);
    const pieces = async () => {
      const html = await readFile(index, "utf8");
      const { document } = parseSourceDocument(html);
      const zoom = (element: Element) => {
        const region = element.getAttribute("data-cutroom-region");
        if (!region) return "-";
        const { in: rampIn, out: rampOut } = JSON.parse(region);
        return `zoom ${rampIn > 0 ? "in" : "-"}/${rampOut > 0 ? "out" : "-"}`;
      };
      const piece = (
        selector: string,
        settings: (element: Element) => string,
      ) =>
        [...document.querySelectorAll(selector)]
          .sort(
            (a, b) =>
              Number(a.getAttribute("data-start")) -
              Number(b.getAttribute("data-start")),
          )
          .map((element) => settings(element));
      return {
        picture: piece(
          "video",
          (element) =>
            `${zoom(element)} ${element.hasAttribute("data-color-grading") ? "graded" : "-"}`,
        ),
        sound: piece("audio", (element) =>
          element.getAttribute("data-volume")!,
        ),
        html,
      };
    };
    const lined = async () => {
      const { picture, sound } = await lanes();
      expect(
        picture.map(({ start, duration, link }) => [start, duration, link]),
      ).toEqual(
        sound.map(({ start, duration, link }) => [start, duration, link]),
      );
    };

    // A word cut inside the zoomed shot splits it; each half keeps the zoom, ramping only at its
    // own outer edge, and its sound's gain.
    await edit("cut", "w10");
    let after = await pieces();
    expect(after.picture).toEqual([
      "- -",
      "zoom in/- -",
      "zoom -/out -",
      "- graded",
    ]);
    expect(after.sound).toEqual(["0.5", "0.8", "0.8", "1.2"]);
    await lined();
    // Each zoomed piece has its own rules in the zoom stylesheet, which reads as the editor writes it.
    const ids = (await lanes()).picture.map(({ id }) => id);
    for (const id of ids.slice(1, 3))
      expect(after.html).toContain(`[id="${id}"]{--cutroom-zoom:`);
    expect(
      refreshGeneratedStyles(
        parseComposition(after.html, emptyTimelineSettings()),
      ),
    ).toBeNull();

    // Restoring the word between the zoomed shot and the graded one keeps their edge as a cut,
    // and the restored speech plays as the shot before it.
    await edit("restore", "w21");
    after = await pieces();
    expect(after.picture).toEqual([
      "- -",
      "zoom in/- -",
      "zoom -/out -",
      "- graded",
    ]);
    expect(after.sound).toEqual(["0.5", "0.8", "0.8", "1.2"]);
    await lined();

    // A piece's keyframes cannot move with a cut through its first frame.
    const { picture } = await lanes();
    await commands([
      {
        type: "setKeyframe",
        clipId: picture[3]!.id,
        property: "opacity",
        frame: 0,
        value: 0.5,
      },
    ]);
    const before = await readFile(index, "utf8");
    await expect(edit("cut", "w22")).rejects.toThrow(
      "A piece of this clip has keyframes or automation, and this cut would move its first frame. Remove them, or make this cut on the timeline.",
    );
    expect(await readFile(index, "utf8")).toBe(before);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restored words take back the settings of the piece that held them, and pieces join back", async () => {
  const { fixture, service, project, index, lanes, commands } =
    await offsetProject("Restored polish");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    await edit("cut", "w7", "w21");
    const first = await lanes();
    await commands([
      ...first.sound.map(({ id }, piece) => ({
        type: "setClip",
        clipId: id,
        volume: [0.5, 0.8, 1.2][piece],
      })),
      {
        type: "setClip",
        clipId: first.picture[1]!.id,
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        },
      },
      {
        type: "setClip",
        clipId: first.picture[2]!.id,
        grade: { adjust: { contrast: 0.2 } },
      },
    ]);
    const pieces = async () => {
      const html = await readFile(index, "utf8");
      const { document } = parseSourceDocument(html);
      const lane = (selector: string, settings: string[]) =>
        [...document.querySelectorAll(selector)]
          .sort(
            (a, b) =>
              Number(a.getAttribute("data-start")) -
              Number(b.getAttribute("data-start")),
          )
          .map((element) =>
            ["data-media-start", "data-duration", ...settings]
              .map((name) => element.getAttribute(name) ?? "-")
              .join(" "),
          );
      return {
        picture: lane("video", ["data-cutroom-region", "data-color-grading"]),
        sound: lane("audio", ["data-volume"]),
        held: html.includes("data-cutroom-held"),
      };
    };
    const polished = await pieces();
    expect(polished.picture).toHaveLength(3);

    // A cut across the edge between the zoomed shot and the graded one, and its restore: the
    // graded words come back graded, at their own gain, not as the shot before them.
    const across = ["w18", "w19", "w20", "w22", "w23", "w24"];
    await edit("cut", ...across);
    await edit("restore", ...across);
    expect(await pieces()).toEqual(polished);

    // The same when every word of the zoomed shot was cut, so no piece of it was left.
    const zoomed = srtWords.slice(8, 21).map(({ id }) => id);
    await edit("cut", ...zoomed);
    expect((await pieces()).picture).toHaveLength(2);
    expect((await pieces()).held).toBe(true);
    await edit("restore", ...zoomed);
    expect(await pieces()).toEqual(polished);

    // A word cut inside the zoomed shot and restored leaves one piece again, zooming in and out.
    await edit("cut", "w14");
    expect((await pieces()).picture).toHaveLength(4);
    await edit("restore", "w14");
    expect(await pieces()).toEqual(polished);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

/** A take between an intro and an outro, with a dissolve from one and, unless `into` is false, into the other. */
async function edgesProject(name: string, into = true) {
  const frames = (count: number) => String((count * 1001) / 30000);
  const project = await offsetProject(
    name,
    `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30000/1001" data-duration="${frames(960)}"><video id="intro" class="clip" src="footage.mp4" muted data-start="0" data-duration="${frames(30)}" data-track-index="0" data-media-start="40"></video><video id="take" class="clip" src="footage.mp4" muted data-start="${frames(30)}" data-duration="${frames(900)}" data-track-index="0" data-media-start="0"></video><video id="outro" class="clip" src="footage.mp4" muted data-start="${frames(930)}" data-duration="${frames(30)}" data-track-index="0" data-media-start="40"></video></main></body></html>`,
  );
  const { service, index, commands } = project;
  const transcript = await service.importTranscript(project.project, {
    sourceFile: "index.html",
    mediaPath: "footage.mp4",
    elementId: "take",
    language: "en",
    // The first word starts on the clip's first frame and the last ends on its last.
    words: srtWords.map((word, index) =>
      index === 0
        ? { ...word, start: 0 }
        : index === srtWords.length - 1
          ? { ...word, end: (900 * 1001) / 30000 }
          : word,
    ),
  });
  const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
    service.cutWords(project.project, transcript.id, { action, wordIds });
  await commands([
    {
      type: "setTransition",
      from: "intro",
      to: "take",
      transition: { duration: 15, alignment: "start" },
    },
    ...(into
      ? [
          {
            type: "setTransition",
            from: "take",
            to: "outro",
            transition: { duration: 15, alignment: "end" },
          },
        ]
      : []),
  ]);
  const takePieces = async () => {
    const { document } = parseSourceDocument(await readFile(index, "utf8"));
    return [...document.querySelectorAll("video:not(#intro):not(#outro)")].sort(
      (a, b) =>
        Number(a.getAttribute("data-start")) -
        Number(b.getAttribute("data-start")),
    );
  };
  const edges = async () =>
    (await takePieces()).map((element) => {
      const { in: rampIn = 0, out: rampOut = 0 } = JSON.parse(
        element.getAttribute("data-cutroom-region") ?? "{}",
      );
      return [
        rampIn > 0 && "zoom in",
        element.hasAttribute("data-transition-in") && "dissolve in",
        rampOut > 0 && "zoom out",
        element.hasAttribute("data-transition-out") && "dissolve out",
      ]
        .filter(Boolean)
        .join(", ");
    });
  return { ...project, edit, takePieces, edges };
}

test("a clip keeps its transitions and zoom ramps on its outer edges through script cuts", async () => {
  const { fixture, service, index, commands, edit, edges } =
    await edgesProject("Edges");
  try {
    await commands([
      {
        type: "setClip",
        clipId: "take",
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        },
      },
    ]);
    const whole = "zoom in, dissolve in, zoom out, dissolve out";
    expect(await edges()).toEqual([whole]);
    // Cutting the first or last words trims the clip, which keeps its edges.
    await edit("cut", "w0");
    await edit("cut", "w69");
    expect(await edges()).toEqual([whole]);
    // A word cut inside it is a join in the speech, with no transition or ramp.
    await edit("cut", "w30");
    expect(await edges()).toEqual([
      "zoom in, dissolve in",
      "zoom out, dissolve out",
    ]);
    await edit("restore", "w0", "w30", "w69");
    expect(await edges()).toEqual([whole]);

    // Keyframes play from the clip's first frame, so a word restored after cutting everything
    // cannot start it.
    await commands([
      {
        type: "setKeyframe",
        clipId: "take",
        property: "opacity",
        frame: 0,
        value: 0.5,
      },
    ]);
    await edit("cut", ...srtWords.map(({ id }) => id));
    const cut = await readFile(index, "utf8");
    await expect(edit("restore", "w30")).rejects.toThrow(
      "A piece of this clip has keyframes or automation",
    );
    expect(await readFile(index, "utf8")).toBe(cut);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("cutting all of a clip's first piece gives the clip's dissolve to the piece that now begins it", async () => {
  const { fixture, service, index, commands, edit, edges, takePieces } =
    // A cut never moves a clip that a dissolve out of the take overlaps, so the next timeline
    // edit would drop that dissolve; this test leaves it out.
    await edgesProject("Edge piece", false);
  try {
    // The first piece gets a grade of its own, so it is kept apart from the rest.
    await edit("cut", "w10");
    await commands([
      {
        type: "setClip",
        clipId: "take",
        grade: { adjust: { contrast: 0.2 } },
      },
    ]);
    expect(await edges()).toEqual(["dissolve in", ""]);
    const first = srtWords.slice(0, 10).map(({ id }) => id);
    await edit("cut", ...first);
    expect(await edges()).toEqual(["dissolve in"]);
    // The timeline reads it as the same dissolve, so its next edit keeps it.
    const [piece] = await takePieces();
    await commands([
      {
        type: "setClip",
        clipId: piece!.id,
        grade: { adjust: { saturation: 0.3 } },
      },
    ]);
    expect(await edges()).toEqual(["dissolve in"]);
    await edit("restore", ...first);
    expect(await edges()).toEqual(["dissolve in", ""]);
    expect(
      (await takePieces()).map((element) =>
        element.hasAttribute("data-color-grading"),
      ),
    ).toEqual([true, true]);
    // With every word cut, the anchor keeps the dissolves for the words that come back.
    const all = srtWords.map(({ id }) => id);
    await edit("cut", ...all);
    await edit("restore", ...all);
    expect(await edges()).toEqual(["dissolve in", ""]);
    expect(await readFile(index, "utf8")).not.toContain("data-cutroom-held");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("words held through a move come back on the clip's track as it is now, with only their settings held", async () => {
  const { fixture, service, project, index, lanes, commands } =
    await offsetProject(
      "Held track",
      // As the app writes it, with a head and every element's id.
      stampHfIdsInPlace(
        offsetTake()
          .replace("<html><body>", "<html><head></head><body>")
          // A label whose text has an entity in it, `R&amp;D`, written escaped, and an attribute
          // name the held map does not keep.
          .replace(
            'data-link="lk-1"></video>',
            'data-link="lk-1" data-label="R&amp;amp;D" data-note_x="1"></video>',
          )
          .replace(
            "</main>",
            '<div id="v3" class="clip" data-start="40" data-duration="1" data-track-index="2">V3</div><audio id="a4" src="footage.mp4" data-start="40" data-duration="1" data-track-index="3"></audio></main>',
          ),
      ),
    );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    await edit("cut", "w7", "w21");
    const { sound } = await lanes();
    await commands(
      sound.map(({ id }, piece) => ({
        type: "setClip",
        clipId: id,
        volume: [0.5, 0.8, 1.2][piece],
      })),
    );
    const middle = srtWords.slice(8, 21).map(({ id }) => id);
    await edit("cut", ...middle);
    const { document: cut } = parseSourceDocument(
      await readFile(index, "utf8"),
    );
    const held = cut
      .querySelector("[data-cutroom-held]")!
      .getAttribute("data-cutroom-held")!;
    expect(held).toContain("data-volume");
    expect(held).not.toMatch(
      /"(id|data-start|data-duration|data-media-start|data-track-index|data-link)"/,
    );
    // Restored where it was, on V1 and A1, each piece names its track.
    await edit("restore", ...middle);
    const tracks = async () => {
      const { document } = parseSourceDocument(await readFile(index, "utf8"));
      return [...document.querySelectorAll("video, audio")]
        .filter(({ id }) => id !== "a4")
        .map((element) => element.getAttribute("data-track-index"));
    };
    expect(await tracks()).toEqual(["0", "0", "0", "1", "1", "1"]);
    await edit("cut", ...middle);
    // The clip moves to V3 and A4, and its old tracks are locked.
    const moved = await lanes();
    await commands([
      {
        type: "move",
        clipIds: [...moved.picture, ...moved.sound]
          .map(({ id }) => id)
          .filter((id) => id !== "v3" && id !== "a4"),
        trackBy: 2,
      },
      { type: "setTrack", index: 0, locked: true },
      { type: "setTrack", index: 1, locked: true },
    ]);
    await edit("restore", ...middle);
    const { document } = parseSourceDocument(await readFile(index, "utf8"));
    const pieces = (selector: string, name: string) =>
      [...document.querySelectorAll(selector)]
        .filter((element) => element.id !== "a4")
        .sort(
          (a, b) =>
            Number(a.getAttribute("data-start")) -
            Number(b.getAttribute("data-start")),
        )
        .map((element) => element.getAttribute(name));
    expect(pieces("video", "data-track-index")).toEqual(["2", "2", "2"]);
    expect(pieces("audio", "data-track-index")).toEqual(["3", "3", "3"]);
    expect(pieces("audio", "data-volume")).toEqual(["0.5", "0.8", "1.2"]);
    expect(pieces("video", "data-label")).toEqual([
      "R&amp;D",
      "R&amp;D",
      "R&amp;D",
    ]);
    await edit("cut", "w30");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut keeps a razor cut the owner made", async () => {
  const { fixture, service, project, lanes, commands } =
    await offsetProject("Razor");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action: "cut", wordIds });
    await edit("w20");
    await commands([{ type: "split", at: 60, clipIds: ["take"] }]);
    await edit("w50");
    const frames = (lane: { start: number }[]) =>
      lane.map(({ start }) => Math.round((start * 30000) / 1001));
    const { picture, sound } = await lanes();
    expect(frames(picture).slice(0, 2)).toEqual([0, 60]);
    expect(picture).toHaveLength(4);
    expect(frames(sound)).toEqual(frames(picture));
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("Script reads the words every piece of the take plays, and greys out what a timeline cut took", async () => {
  const { fixture, service, project, commands } =
    await offsetProject("Timeline cut");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const read = async () =>
      (await service.list(project)).transcripts.find(
        (item) => item.id === transcript.id,
      )!;
    const word = (view: Awaited<ReturnType<typeof read>>, id: string) =>
      view.words.find((item) => item.id === id)!;
    // The sound plays its file a frame earlier than the muted picture, so the words follow it.
    await commands([{ type: "split", at: 60, clipIds: ["take"] }]);
    const razored = await read();
    expect(razored.words.filter((item) => item.cut)).toEqual([]);
    expect(word(razored, "w69").timelineStart).toBe(28.552333);

    // Frames 90 to 150 are 3.003 s to 5.005 s, which hold w7 to w11 by their middles.
    await commands([{ type: "removeRange", from: 90, to: 150, ripple: true }]);
    const cut = await read();
    expect(cut.words.filter((item) => item.cut).map(({ id }) => id)).toEqual([
      "w7",
      "w8",
      "w9",
      "w10",
      "w11",
    ]);
    expect(word(cut, "w7").timelineStart).toBeNull();
    expect(word(cut, "w6").timelineStart).toBe(2.577433);
    expect(word(cut, "w12").timelineStart).toBe(3.049233);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a voiceover's words play beside a clip HyperFrames sizes from its file", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Voiceover" });
    // The bed names no length, so the timeline measures its file, as the editor does.
    const made = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=mono",
      "-t",
      "2",
      join(project.path, "bed.wav"),
    ]);
    expect(made.exitCode).toBe(0);
    await writeFile(join(project.path, "voice.wav"), "media");
    await writeFile(
      join(project.path, "index.html"),
      '<html><body><main data-composition-id="main" data-duration="20"><audio id="voice" class="clip" src="voice.wav" data-cutroom-kind="voiceover" data-start="4" data-duration="16" data-track-index="0"></audio><audio id="bed" class="clip" src="bed.wav" data-start="0" data-track-index="1"></audio></main></body></html>',
    );
    await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "voice.wav",
      elementId: "voice",
      language: "en",
      words: [
        { id: "a", text: "Hello", start: 1, end: 2 },
        { id: "b", text: "there", start: 15, end: 16 },
      ],
    });
    const [view] = (await service.list(project)).transcripts;
    expect(
      view!.words.map(({ cut, timelineStart }) => [cut, timelineStart]),
    ).toEqual([
      [false, 5],
      [false, 19],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a composition the editor can't read leaves out only its own script, and importing into it saves nothing", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Offline clip" });
    const scene = join(project.path, "scene.html");
    const sceneHtml = (extra = "") =>
      `<html><body><main data-composition-id="scene" data-duration="10"><audio id="b" class="clip" src="b.wav" data-start="0" data-duration="10" data-track-index="0"></audio><audio id="c" class="clip" src="c.wav" data-start="0" data-duration="10" data-track-index="2"></audio>${extra}</main></body></html>`;
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(scene, sceneHtml());
    for (const file of ["footage.mp4", "b.wav", "c.wav"])
      await writeFile(join(project.path, file), "media");
    const word = [{ id: "w", text: "Word", start: 2, end: 3 }];
    const take = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "footage",
      language: "en",
      words: word,
    });
    await service.importTranscript(project, {
      sourceFile: "scene.html",
      mediaPath: "b.wav",
      elementId: "b",
      language: "en",
      words: word,
    });
    // A clip on a negative track, so the editor can't open this timeline.
    const unplaced =
      '<div id="card" class="clip" data-start="0" data-duration="1" data-track-index="-1"></div>';
    await writeFile(scene, sceneHtml(unplaced));
    // Script says why the scene's script is missing, rather than offering to transcribe it again.
    const listed = await service.list(project);
    expect(listed.transcripts.map(({ id }) => id)).toEqual([take.id]);
    expect(listed.unreadable).toEqual([
      {
        sourceFile: "scene.html",
        reason: expect.stringContaining("card has a negative data-track-index"),
      },
    ]);
    const importC = () =>
      service.importTranscript(project, {
        sourceFile: "scene.html",
        mediaPath: "c.wav",
        elementId: "c",
        language: "en",
        words: word,
      });
    await expect(importC()).rejects.toThrow(
      "card has a negative data-track-index",
    );
    expect((await fixture.store.document(project)).transcripts).toHaveLength(2);
    // Once the clip is back in order, the same import goes through.
    await writeFile(scene, sceneHtml());
    await importC();
    const fixed = await service.list(project);
    expect(fixed.transcripts).toHaveLength(3);
    expect(fixed.unreadable).toEqual([]);
    // A missing file with no length shows offline, so it no longer hides the scene's script.
    await writeFile(
      scene,
      sceneHtml(
        '<audio id="music" class="clip" src="gone.wav" data-start="0" data-track-index="1"></audio>',
      ),
    );
    const offline = await service.list(project);
    expect(offline.transcripts).toHaveLength(3);
    expect(offline.unreadable).toEqual([]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a word a cold open repeats shows in the take, and refuses a Script cut only while the copy is heard", async () => {
  // The take's sound plays its file from 0; a copy plays 5 s to 7 s of it at the start.
  const { fixture, service, project, index, commands } = await offsetProject(
    "Silent copy",
    offsetTake().replace(
      "</main>",
      '<audio id="copy" src="footage.mp4" data-start="0" data-duration="2" data-track-index="2" data-media-start="5"></audio></main>',
    ),
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    // w13 is 5.497 s to 5.828 s of the file. The copy plays it at 0.5 s, before the words around
    // it, so the script shows it where the take plays it, after w12.
    const w13 = async () =>
      (await service.list(project)).transcripts[0]!.words.find(
        ({ id }) => id === "w13",
      )!.timelineStart;
    expect(await w13()).toBe(5.463533);
    const cut = (action: "cut" | "restore") =>
      service.cutWords(project, transcript.id, { action, wordIds: ["w13"] });
    const html = await readFile(index, "utf8");
    await expect(cut("cut")).rejects.toThrow(
      `"word" plays twice, at 00:00:00:15 and 00:00:05:14. Script can't cut a word that plays twice.`,
    );
    expect(await readFile(index, "utf8")).toBe(html);
    // Muted, disabled or soloed out, the copy is not heard, so w13 plays once and cuts.
    for (const [setting, back] of [
      [
        { index: 2, muted: true },
        { index: 2, muted: false },
      ],
      [
        { index: 2, enabled: false },
        { index: 2, enabled: true },
      ],
      [
        { index: 1, solo: true },
        { index: 1, solo: false },
      ],
    ] as const) {
      await commands([{ type: "setTrack", ...setting }]);
      await cut("cut");
      expect(await w13()).toBeNull();
      await cut("restore");
      await commands([{ type: "setTrack", ...back }]);
    }
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a J cut names the linked sound that starts early before a word heard twice, and unlinked lists the places in timeline order", async () => {
  // The picture is heard from 2 s and its sound from `sound` s, both in sync with the file.
  const take = (sound: number, link: string) =>
    `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12"><video id="take" class="clip" src="footage.mp4" style="position:absolute;inset:0" data-start="2" data-duration="10" data-track-index="0" data-media-start="2"${link}></video><audio id="take-sound" src="footage.mp4" data-start="${sound}" data-duration="${12 - sound}" data-track-index="1" data-media-start="${sound}"${link}></audio></main></body></html>`;
  const { fixture, service, project, index } = await offsetProject(
    "J cut",
    take(2, ' data-link="lk-1"'),
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      // Its middle plays in both pieces; its start is before the picture's first frame.
      words: [{ id: "j", text: "j", start: 1.95, end: 2.2 }],
    });
    const cut = () =>
      service.cutWords(project, transcript.id, {
        action: "cut",
        wordIds: ["j"],
      });
    // The sound is trimmed to start a second early.
    await writeFile(index, take(1, ' data-link="lk-1"'));
    await expect(cut()).rejects.toThrow(
      "This clip's linked picture or sound covers a different part of the timeline.",
    );
    await writeFile(index, take(1, ""));
    await expect(cut()).rejects.toThrow(
      `"j" plays twice, at 00:00:01:29 and 00:00:02:00.`,
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("an agent's lines read forward after pieces of the take swap places, with cut words after the word before them", async () => {
  const { fixture, service, project, commands } =
    await offsetProject("Swapped pieces");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords.slice(0, 24),
    });
    // Cutting w5 leaves two pieces, which then swap places: w6 onwards plays first.
    await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["w5"],
    });
    const { clips } = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    ).timeline;
    const [first, second] = clips
      .filter((clip) => clip.track === 0)
      .toSorted((a, b) => a.start - b.start);
    await commands([{ type: "swap", from: first!.id, to: second!.id }]);
    const read = (options: Parameters<typeof transcriptsReply>[1]) =>
      service
        .list(project)
        .then((list) => transcriptsReply(list, options).transcripts[0]!);
    const lines = await read({ detail: "lines" });
    expect("lines" in lines && lines.lines).toEqual([
      "27.60-29.58 w0..w5 um word word word word [word]",
      "0.04-4.91 w6..w17 word um word word word word word word um word word word",
      "4.99-7.38 w18..w23 word word word um word word",
    ]);
    // w0 to w4 play last, and w5, cut after them, sits with them rather than at w6.
    const stretch = await read({ detail: "words", from: 27 });
    expect("words" in stretch && stretch.words.map(({ id }) => id)).toEqual([
      "w0",
      "w1",
      "w2",
      "w3",
      "w4",
      "w5",
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut refuses a clip with a piece moved to another track", async () => {
  const { fixture, service, project, index, lanes, commands } =
    await offsetProject(
      "Moved piece",
      offsetTake().replace(
        "</main>",
        '<div id="caption" class="clip" data-start="28" data-duration="1" data-track-index="2">Caption</div></main>',
      ),
    );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action: "cut", wordIds });
    await edit("w10", "w30");
    const { picture } = await lanes();
    await commands([
      {
        type: "move",
        clipIds: [picture[1]!.id],
        trackBy: 2,
        linked: false,
      },
    ]);
    await commands([{ type: "setTrack", index: 2, locked: true }]);
    const moved = await readFile(index, "utf8");
    await expect(edit("w20")).rejects.toThrow(
      "Pieces of this clip are on different tracks. Move them back onto one track to edit the script.",
    );
    expect(await readFile(index, "utf8")).toBe(moved);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut moves B-roll, titles and the music bed on sync-locked tracks, as a ripple delete does", async () => {
  const duration = (900 * 1001) / 30000;
  const { fixture, service, project, index, commands } = await offsetProject(
    "Script with B-roll",
    offsetTake().replace(
      "</main>",
      `<video id="broll" class="clip" src="footage.mp4" muted data-start="10.010" data-duration="3.003" data-track-index="2" data-media-start="0"></video><div id="title" class="clip" data-start="12.012" data-duration="2.002" data-track-index="3">Title</div><audio id="bed" src="music.mp4" data-start="0" data-duration="${duration}" data-track-index="4" data-media-start="0"></audio><div id="note" class="clip" data-start="12.012" data-duration="2.002" data-track-index="5">Note</div></main>`,
    ),
  );
  try {
    // The bed is its own recording: the take's file would be the take heard twice.
    await writeFile(join(project.path, "music.mp4"), "music");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    await commands([{ type: "setTrack", index: 5, syncLock: false }]);
    const read = async () => {
      const { document } = parseSourceDocument(await readFile(index, "utf8"));
      const at = (selector: string) =>
        [...document.querySelectorAll(selector)].map((element) =>
          [
            Number(element.getAttribute("data-start")),
            Number(element.getAttribute("data-duration")),
            Number(element.getAttribute("data-media-start") ?? "0"),
          ].map((seconds) => Math.round((seconds * 30000) / 1001)),
        );
      return {
        take: at("#take, video[data-cutroom-transcript]"),
        broll: at("[id^=broll]"),
        title: at("[id^=title]"),
        bed: at("[id^=bed]"),
        note: at("#note"),
        root: at("[data-composition-id]")[0]![1],
      };
    };
    const before = await read();
    await edit("cut", "w10");
    const cut = await read();
    const [first, second] = cut.take;
    const removed = second![2]! - (first![2]! + first![1]!);
    expect(removed).toBeGreaterThan(0);
    expect(cut.broll).toEqual([[300 - removed, 90, 0]]);
    expect(cut.title).toEqual([[360 - removed, 60, 0]]);
    // The bed is cut where the words left, and plays on from the same place in the music.
    expect(cut.bed).toEqual([
      [0, second![0]!, 0],
      [second![0]!, 900 - removed - second![0]!, second![0]! + removed],
    ]);
    // Sync lock is off on the note's track, so it stays where it was.
    expect(cut.note).toEqual(before.note);
    expect(cut.root).toBe(900 - removed);

    await edit("restore", "w10");
    const restored = await read();
    expect(restored.broll).toEqual(before.broll);
    expect(restored.title).toEqual(before.title);
    // The bed's two pieces are one clip again, playing through the restored words.
    expect(restored.bed).toEqual(before.bed);

    // A clip that lies wholly inside the cut words is never taken off quietly.
    await commands([
      {
        type: "insert",
        track: 6,
        at: 377,
        clip: { kind: "title", id: "cutaway", text: "Cutaway", duration: 6 },
      },
    ]);
    const unchanged = await readFile(index, "utf8");
    await expect(edit("cut", "w30")).rejects.toThrow(
      "Would also remove 1 clip on V5.",
    );
    expect(await readFile(index, "utf8")).toBe(unchanged);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

/** A take of 30 one-second words on V1/A1, linked, with `extra` clips after it. */
async function wordsProject(name: string, extra = "") {
  const page = `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="30"><video id="take" src="footage.mp4" muted data-start="0" data-duration="30" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="0" data-duration="30" data-track-index="1" data-media-start="0" data-link="lk-1"></audio>${extra}</main></body></html>`;
  const { fixture, service, project, index, commands } = await offsetProject(
    name,
    page,
  );
  const view = async () =>
    TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    ).timeline;
  const transcript = await service.importTranscript(project, {
    sourceFile: "index.html",
    mediaPath: "footage.mp4",
    elementId: "take",
    language: "en",
    words: Array.from({ length: 30 }, (_, i) => ({
      id: `w${i}`,
      text: "word",
      start: i,
      end: i + 0.9,
    })),
  });
  const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
    service.cutWords(project, transcript.id, { action, wordIds });
  const track = async (index: number) =>
    (await view()).clips
      .filter((clip) => clip.track === index)
      .toSorted((a, b) => a.start - b.start)
      .map(({ start, duration, mediaStart }) => [
        start,
        duration,
        Math.round((mediaStart ?? 0) * 30),
      ]);
  return { fixture, service, project, index, commands, view, edit, track };
}

test("a script cut matches Shift+X on the selected clip, and restoring the words puts every other track back", async () => {
  // B-roll after the cut, B-roll and its linked sound across it, a title, a ducked bed, a clip on a
  // locked track and one on a track with sync lock off.
  const extra = `<video id="broll" src="footage.mp4" muted data-start="15" data-duration="3" data-track-index="2" data-media-start="2"></video><video id="span" src="footage.mp4" muted data-start="8" data-duration="6" data-track-index="3" data-media-start="1" data-link="lk-9"></video><audio id="span-sound" src="footage.mp4" data-start="8" data-duration="6" data-track-index="7" data-media-start="1" data-link="lk-9"></audio><div id="title" class="clip" data-start="20" data-duration="2" data-track-index="4">Title</div><audio id="bed" src="footage.mp4" data-start="0" data-duration="30" data-track-index="5" data-media-start="0"></audio><div id="locked" class="clip" data-start="18" data-duration="2" data-track-index="6">Locked</div><div id="free" class="clip" data-start="22" data-duration="2" data-track-index="8">Free</div>`;
  const script = await wordsProject("Script", extra);
  const shiftX = await wordsProject("Shift+X", extra);
  try {
    for (const { commands } of [script, shiftX])
      await commands([
        {
          type: "setClip",
          clipId: "bed",
          automation: {
            volume: [
              { frame: 0, gain: 1 },
              { frame: 290, gain: 1 },
              { frame: 300, gain: 0.3 },
              { frame: 600, gain: 0.3 },
              { frame: 610, gain: 1 },
            ],
          },
        },
        { type: "setTrack", index: 6, locked: true },
        { type: "setTrack", index: 8, syncLock: false },
      ]);
    const others = async (project: typeof script) =>
      (await project.view()).clips
        .filter((clip) => clip.track >= 2)
        .toSorted((a, b) => a.track - b.track || a.start - b.start);
    const original = await others(script);
    const cut = await script.edit("cut", "w10", "w11");
    expect(cut.label).toBe(
      "Cut script words, also cut V3 in 1 place, A2 in 1 place, A3 in 1 place",
    );
    // Undo names it the same way.
    const history = (await (
      await script.fixture.request(`/projects/${script.project.id}/history`)
    ).json()) as { entries: { label: string }[] };
    expect(history.entries.map(({ label }) => label)).toContain(cut.label);
    // Razor the take at the same frames and ripple delete the piece between.
    const from = 300;
    const to = (await script.track(0))[1]![0]! === from ? from + 57 : NaN;
    await shiftX.commands([
      { type: "split", at: from, clipIds: ["take", "take-sound"] },
    ]);
    const right = (await shiftX.view()).clips
      .filter((clip) => clip.track <= 1 && clip.start === from)
      .map((clip) => clip.id);
    await shiftX.commands([{ type: "split", at: to, clipIds: right }]);
    await shiftX.commands([{ type: "remove", clipIds: right, ripple: true }]);
    const shape = (clips: Awaited<ReturnType<typeof others>>) =>
      clips.map(({ id, link, ...clip }) => ({
        ...clip,
        piece: id.replace(/-[a-z0-9]{6}$/, ""),
        linked: link !== null,
      }));
    expect(shape(await others(script))).toEqual(shape(await others(shiftX)));
    // Review marks the clips the cut changed, not the B-roll and title it only moved.
    expect([...cut.review.shifted]).toEqual(
      expect.arrayContaining(["broll", "title"]),
    );
    expect(cut.review.shifted.has("bed")).toBe(false);

    const restored = await script.edit("restore", "w10", "w11");
    expect(restored.label).toBe("Restore script words");
    expect(await others(script)).toEqual(original);
  } finally {
    for (const { service, fixture } of [script, shiftX]) {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("a Script cut's Changes row says what its reply says, naming the other tracks it cut", async () => {
  const { service, fixture, project } = await wordsProject(
    "Changes row",
    `<audio id="bed" src="bed.m4a" data-start="0" data-duration="30" data-track-index="2" data-media-start="0"></audio>`,
  );
  try {
    const [transcript] = (await service.list(project)).transcripts;
    const response = await fixture.request(
      `/projects/${project.id}/transcripts/${transcript!.id}/cuts`,
      "POST",
      { action: "cut", wordIds: ["w10"] },
    );
    const summary = decodeURIComponent(
      response.headers.get(EDIT_SUMMARY_HEADER)!,
    );
    expect(summary).toStartWith("Cut script words, also cut");
    const { rows } = (await (
      await fixture.request(
        `/projects/${project.id}/timeline/changes?composition=index.html`,
        "POST",
        { view: "inspector" },
      )
    ).json()) as { rows: { label: string }[] };
    expect(rows.map(({ label }) => label)).toEqual([summary]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut between two earlier ones takes the bed's piece with it, and restores in any order leave one bed", async () => {
  const { service, fixture, edit, track } = await wordsProject(
    "Bed pieces",
    `<audio id="bed" src="bed.m4a" data-start="0" data-duration="30" data-track-index="2" data-media-start="0"></audio>`,
  );
  try {
    await edit("cut", "w5");
    await edit("cut", "w10");
    expect(await track(2)).toHaveLength(3);
    // The bed's middle piece lies wholly inside these words, as the two cuts left it.
    await edit("cut", "w6", "w7", "w8", "w9");
    expect(await track(2)).toEqual([
      [0, 150, 0],
      [150, 573, 327],
    ]);
    for (const word of ["w8", "w5", "w10", "w6", "w9", "w7"]) {
      const { label } = await edit("restore", word);
      expect(label).toBe("Restore script words");
    }
    expect(await track(2)).toEqual([[0, 900, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restored words play their own sound after it was unlinked from the picture", async () => {
  const { service, fixture, view, commands, edit, track } =
    await wordsProject("Unlinked sound");
  try {
    await edit("cut", "w3");
    await commands([
      {
        type: "unlink",
        clipIds: (await view()).clips
          .filter((clip) => clip.track === 0)
          .map((clip) => clip.id),
      },
    ]);
    await edit("cut", "w10");
    await edit("restore", "w10");
    expect(await track(1)).toEqual(await track(0));
    expect(await track(1)).toEqual([
      [0, 90, 0],
      [90, 783, 117],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring words cut before the bed was placed lengthens the bed, and a gap it opens is named", async () => {
  const { service, fixture, project, index, edit, track } =
    await wordsProject("Bed placed later");
  try {
    await edit("cut", "w10");
    // Placed after the cut: 30 s of music under all of it, and two shots that meet where the words
    // were.
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220"],
      ...["-t", "30", "-c:a", "aac", join(project.path, "bed.m4a")],
    ]);
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        `<audio id="bed" src="bed.m4a" data-start="0" data-duration="29.1" data-track-index="2" data-media-start="0"></audio><video id="before" src="a.mp4" muted data-start="8" data-duration="2" data-track-index="3" data-media-start="0"></video><video id="after" src="b.mp4" muted data-start="10" data-duration="2" data-track-index="3" data-media-start="0"></video></main>`,
      ),
    );
    const { label } = await edit("restore", "w10");
    expect(label).toBe("Restore script words, left a gap on V2 in 1 place");
    expect(await track(2)).toEqual([[0, 900, 0]]);
    expect(await track(3)).toEqual([
      [240, 60, 0],
      [327, 60, 0],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring words under an offline bed leaves it as long as it was, never past what's known of its file", async () => {
  const { service, fixture, index, edit, track } =
    await wordsProject("Offline bed");
  try {
    await edit("cut", "w10");
    // A bed whose file isn't there, so nobody knows how long it runs.
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        `<audio id="bed" src="offline.m4a" data-start="0" data-duration="29.1" data-track-index="2" data-media-start="0"></audio></main>`,
      ),
    );
    await edit("restore", "w10");
    expect(await track(2)).toEqual([[0, 873, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a restore never plays a moment of the bed twice, wherever its later pieces pick up", async () => {
  const { service, fixture, index, edit, track } =
    await wordsProject("No repeats");
  const bed = (pieces: [number, number, number][]) =>
    pieces
      .map(
        ([start, duration, from]) =>
          `<audio id="bed-${start}" src="bed.m4a" data-start="${start / 30}" data-duration="${duration / 30}" data-track-index="2" data-media-start="${from / 30}"></audio>`,
      )
      .join("");
  try {
    await edit("cut", "w10");
    const cut = await readFile(index, "utf8");
    // A bed laid under the cut and razored at 15 s plays across the restored point into the music
    // its second piece already plays, so that piece keeps it and moves later.
    await writeFile(
      index,
      cut.replace(
        "</main>",
        `${bed([
          [0, 450, 0],
          [450, 420, 450],
        ])}</main>`,
      ),
    );
    const { label } = await edit("restore", "w10");
    expect(await track(2)).toEqual([
      [0, 450, 0],
      [477, 420, 450],
    ]);
    expect(label).toBe("Restore script words, left a gap on A2 in 1 place");
    await edit("cut", "w10");
    // Pieces either side of the point rejoin, and the one clip plays on only as far as a later
    // piece's music, which here starts right after it.
    await writeFile(
      index,
      cut.replace(
        "</main>",
        `${bed([
          [0, 300, 0],
          [300, 150, 310],
          [450, 420, 460],
        ])}</main>`,
      ),
    );
    expect((await edit("restore", "w10")).label).toBe(label);
    expect(await track(2)).toEqual([
      [0, 460, 0],
      [477, 420, 460],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a restore names a gap only where it leaves empty frames the track played through", async () => {
  const pieces = await wordsProject("Bed in pieces");
  const later = await wordsProject("Later piece");
  const lay = async (index: string, beds: string) =>
    writeFile(
      index,
      (await readFile(index, "utf8")).replace("</main>", `${beds}</main>`),
    );
  try {
    // Later cuts leave the bed in three pieces, and the middle one plays across the point and
    // grows by all of it.
    await pieces.edit("cut", "w10");
    await lay(
      pieces.index,
      `<audio id="bed" src="bed.m4a" data-start="0" data-duration="29" data-track-index="2" data-media-start="0"></audio>`,
    );
    await pieces.edit("cut", "w5");
    await pieces.edit("cut", "w20", "w21");
    expect((await pieces.edit("restore", "w10")).label).toBe(
      "Restore script words",
    );
    // A bed playing across the point grows only to where its later piece's music starts, so the
    // hole before that piece widens by the rest.
    await later.edit("cut", "w10");
    await lay(
      later.index,
      `<audio id="bed" src="bed.m4a" data-start="0" data-duration="15" data-track-index="2" data-media-start="0"></audio><audio id="later" src="bed.m4a" data-start="20" data-duration="5" data-track-index="2" data-media-start="15.333333"></audio>`,
    );
    expect((await later.edit("restore", "w10")).label).toBe(
      "Restore script words, left a gap on A2 in 1 place",
    );
    expect(await later.track(2)).toEqual([
      [0, 460, 0],
      [627, 150, 460],
    ]);
  } finally {
    for (const { service, fixture } of [pieces, later]) {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("a restore that can lengthen a clip less than the time it puts back keeps the fade at its end", async () => {
  const { service, fixture, project, index, commands, view, edit } =
    await wordsProject("End fade");
  try {
    await edit("cut", "w10");
    // 12 s of sound, laid to its end, fading out over its last second.
    execFileSync("ffmpeg", [
      ...[
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=220:sample_rate=48000",
      ],
      ...["-t", "12", "-c:a", "aac", join(project.path, "bed.m4a")],
    ]);
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        `<audio id="bed" src="bed.m4a" data-start="0" data-duration="12" data-track-index="2" data-media-start="0"></audio></main>`,
      ),
    );
    await commands([
      {
        type: "setClip",
        clipId: "bed",
        automation: {
          volume: [
            { frame: 0, gain: 1 },
            { frame: 330, gain: 1 },
            { frame: 359, gain: 0 },
          ],
        },
      },
    ]);
    await edit("restore", "w10");
    const bed = (await view()).clips.find((clip) => clip.id === "bed")!;
    expect([bed.start, bed.duration]).toEqual([0, 360]);
    expect(
      JSON.parse(bed.automation!).lanes[0].points.map(
        ({ t, v }: { t: number; v: number }) => [Math.round(t * 30), v],
      ),
    ).toEqual([
      [0, 1],
      [330, 1],
      [359, 0],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a restore lengthens a bed only to the end of its file", async () => {
  const { service, fixture, project, index, edit, track } =
    await wordsProject("File end");
  try {
    await edit("cut", "w10");
    // 12 s of sound, laid to 11.7 s: 9 of the 27 restored frames are left in the file.
    execFileSync("ffmpeg", [
      ...[
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=220:sample_rate=48000",
      ],
      ...["-t", "12", "-c:a", "aac", join(project.path, "bed.m4a")],
    ]);
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        `<audio id="bed" src="bed.m4a" data-start="0" data-duration="11.7" data-track-index="2" data-media-start="0"></audio></main>`,
      ),
    );
    await edit("restore", "w10");
    expect(await track(2)).toEqual([[0, 360, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("script cuts refuse a partner on a locked track, release a sound unlinked from its picture, and name a speed mismatch", async () => {
  const { fixture, service, project, index, lanes, commands } =
    await offsetProject("Partner rules");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "take",
      language: "en",
      words: srtWords,
    });
    const edit = (...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action: "cut", wordIds });

    await commands([{ type: "setTrack", index: 1, locked: true }]);
    const locked = await readFile(index, "utf8");
    await expect(edit("w10")).rejects.toThrow(
      "Track A1 is locked. Unlock it to edit the script.",
    );
    expect(await readFile(index, "utf8")).toBe(locked);
    await commands([{ type: "setTrack", index: 1, locked: false }]);

    await edit("w10");
    const cut = await lanes();
    expect(cut.sound).toHaveLength(2);
    // Unlinking one stretch leaves the rest linked, which Script cannot cut as one take.
    await commands([{ type: "unlink", clipIds: [cut.picture[1]!.id] }]);
    await expect(edit("w20")).rejects.toThrow(
      "Only some of this clip's picture and sound are still linked.",
    );
    // Unlinking all of it releases the sound: Script cuts the picture alone and links nothing.
    // The sound, on a sync-locked track, loses the same time, as it would for a ripple delete.
    await commands([{ type: "unlink", clipIds: [cut.picture[0]!.id] }]);
    await edit("w20");
    const after = await lanes();
    expect(after.picture).toHaveLength(3);
    expect(after.picture.every((piece) => piece.link === null)).toBe(true);
    expect(after.sound.map(({ start }) => start)).toEqual(
      after.picture.map(({ start }) => start),
    );
    expect(after.sound.every((piece) => piece.link === null)).toBe(true);
  } finally {
    await service.dispose();
    await fixture.close();
  }

  const speed = await offsetProject("Partner speed", offsetTake(2));
  try {
    const transcript = await speed.service
      .importTranscript(speed.project, {
        sourceFile: "index.html",
        mediaPath: "footage.mp4",
        elementId: "take",
        language: "en",
        words: srtWords,
      })
      .catch((error: unknown) => error);
    expect(String(transcript)).toContain(
      "This clip's linked picture or sound plays at a different speed.",
    );
  } finally {
    await speed.service.dispose();
    await speed.fixture.close();
  }
});

test("word seeking follows outside trims and playback-rate changes", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({
      name: "Current media mapping",
    });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      elementId: "footage",
      language: "en",
      words,
    });
    const trimmed = source
      .replace(
        'data-start="0" data-duration="10"',
        'data-start="5" data-duration="3" data-playback-rate="2"',
      )
      .replace('data-media-start="2"', 'data-media-start="4"');
    await writeFile(join(project.path, "index.html"), trimmed);
    const current = (await service.list(project)).transcripts[0]!;
    // The trim takes the first two words off the clip.
    expect(current.words.map((word) => word.timelineStart)).toEqual([
      null,
      null,
      5,
      5.5,
      6,
    ]);
    expect(current.duration).toBe(7);
    const { value: noOp } = await service.cutWords(project, transcript.id, {
      wordIds: ["one"],
      action: "restore",
    });
    expect(noOp.words.map((word) => word.timelineStart)).toEqual([
      null,
      null,
      5,
      5.5,
      6,
    ]);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      trimmed,
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("transcript imports use canonical source and media identity instead of path or index aliases", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Transcript identity" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const first = await service.importTranscript(project, {
      sourceFile: "./index.html",
      mediaPath: "./footage.mp4",
      elementId: "media:0",
      language: "en",
      words,
    });
    expect(first.sourceFile).toBe("index.html");
    expect(first.mediaPath).toBe("footage.mp4");
    expect(first.elementId).toBe("footage");
    await expect(
      service.importTranscript(project, {
        sourceFile: "index.html",
        mediaPath: "footage.mp4",
        elementId: "footage",
        language: "en",
        words,
      }),
    ).rejects.toThrow("already has a transcript");
    await symlink("index.html", join(project.path, "alias.html"));
    await expect(
      service.importTranscript(project, {
        sourceFile: "alias.html",
        mediaPath: "footage.mp4",
        elementId: "footage",
        language: "en",
        words,
      }),
    ).rejects.toThrow("already has a transcript");
    await service.cutWords(project, first.id, {
      wordIds: ["three"],
      action: "cut",
    });
    const current = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    const splitId = current.querySelectorAll("[data-cutroom-transcript]")[1]!
      .id;
    await expect(
      service.importTranscript(project, {
        sourceFile: "index.html",
        mediaPath: "footage.mp4",
        elementId: splitId,
        language: "en",
        words,
      }),
    ).rejects.toThrow("already has a transcript");
    expect((await fixture.store.document(project)).transcripts).toHaveLength(1);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("anonymous media gains stable transcript identity before another clip is split", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Anonymous clips" });
    const html =
      '<html><body><main data-composition-id="main" data-duration="12"><audio src="speech.wav" class="clip" data-start="0" data-duration="4"></audio><audio src="speech.wav" class="clip" data-start="8" data-duration="4" data-media-start="4"></audio></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.wav"), "unchanged source");
    const first = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      elementId: "media:0",
      language: "en",
      words: [{ id: "a", text: "A", start: 1, end: 2 }],
    });
    const second = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      elementId: "media:1",
      language: "en",
      words: [{ id: "b", text: "B", start: 4, end: 5 }],
    });
    expect(first.elementId).not.toBe("media:0");
    expect(second.elementId).not.toBe("media:1");
    await service.cutWords(project, first.id, {
      wordIds: ["a"],
      action: "cut",
    });
    expect(
      (await service.list(project)).transcripts.find(
        (item) => item.id === second.id,
      )?.words[0]?.timelineStart,
    ).toBe(7);
    const { value: cut } = await service.cutWords(project, second.id, {
      wordIds: ["b"],
      action: "cut",
    });
    expect(cut.words[0]?.cut).toBe(true);
    const document = parseSourceDocument(
      await readFile(join(project.path, "index.html"), "utf8"),
    ).document;
    expect(
      document
        .querySelector(`[data-cutroom-transcript="${second.id}"]`)
        ?.getAttribute("data-start"),
    ).toBe("7");
    expect(
      document
        .querySelector(`[data-cutroom-transcript="${second.id}"]`)
        ?.getAttribute("data-duration"),
    ).toBe("3");
    expect(await readFile(join(project.path, "speech.wav"), "utf8")).toBe(
      "unchanged source",
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("the footage picker retains leading-cut and fully cut media so its script can be restored", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Restore all words" });
    const html =
      '<html><body><main data-composition-id="main" data-duration="4"><audio id="speech" class="clip" src="speech.wav" data-start="0" data-duration="4"></audio></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.wav"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      elementId: "speech",
      language: "en",
      words: [
        { id: "first", text: "First", start: 0, end: 2 },
        { id: "last", text: "last", start: 2, end: 4 },
      ],
    });
    await service.cutWords(project, transcript.id, {
      wordIds: ["first"],
      action: "cut",
    });
    expect(
      (await listMedia(project)).map((clip) => [clip.elementId, clip.duration]),
    ).toEqual([["speech", 2]]);
    await service.cutWords(project, transcript.id, {
      wordIds: ["last"],
      action: "cut",
    });
    expect(
      (await listMedia(project)).map((clip) => [clip.elementId, clip.duration]),
    ).toEqual([["speech", 0]]);
    await service.cutWords(project, transcript.id, {
      wordIds: ["first", "last"],
      action: "restore",
    });
    expect(
      (await listMedia(project)).map((clip) => [clip.elementId, clip.duration]),
    ).toEqual([["speech", 4]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("malformed media URLs do not hide valid footage or escape the import boundary", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store);
  try {
    const project = await fixture.store.create({ name: "Malformed media" });
    const html = source.replace(
      "</main>",
      '<video id="bad" src="bad%" data-start="0" data-duration="4"></video></main>',
    );
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    expect((await listMedia(project)).map((clip) => clip.elementId)).toEqual([
      "footage",
      "following",
    ]);
    await expect(
      service.importTranscript(project, {
        sourceFile: "index.html",
        mediaPath: "footage.mp4",
        elementId: "bad",
        language: "en",
        words,
      }),
    ).rejects.toThrow("valid local project media");
    expect((await fixture.store.document(project)).transcripts).toHaveLength(0);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a cancellation arriving after a transcript write commits still reports its successful import", async () => {
  const fixture = await projectFixture();
  const entered = gate();
  const engine = gate();
  const service = createTranscriptService(fixture.store, {
    availability: async () => installedWhisper,
    transcribe: async (options) => {
      if (!options.dir) throw new Error("Expected a scratch directory.");
      const transcriptPath = join(options.dir, "words.json");
      await writeFile(transcriptPath, JSON.stringify(words));
      entered.release();
      await engine.waiting;
      return {
        kind: "transcribed",
        engine: "whisper",
        model: "small.en",
        detectedLanguage: "en",
        wordCount: words.length,
        durationSeconds: 10,
        speechOnsetSeconds: 2,
        transcriptPath,
      };
    },
  });
  try {
    const project = await fixture.store.create({
      name: "Committed transcription",
    });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const job = await service.start(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      elementId: "footage",
      language: "en",
    });
    await entered.waiting;
    const writeDocument = fixture.store.writeDocument;
    fixture.store.writeDocument = async (...args) => {
      await writeDocument(...args);
      service.cancel(job.id);
    };
    engine.release();
    const deadline = performance.now() + 3000;
    while (job.status === "running") {
      if (performance.now() > deadline)
        throw new Error("The committed job did not settle.");
      await Bun.sleep(5);
    }
    expect((await fixture.store.document(project)).transcripts).toHaveLength(1);
    expect(job.status).toBe("complete");
    expect(job.progress).toBe(1);
    expect(job.transcriptId).toBeString();
  } finally {
    engine.release();
    await service.dispose();
    await fixture.close();
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "cancelled transcription reports failure when read-only scratch cannot be cleaned",
  async () => {
    const fixture = await projectFixture();
    const entered = gate();
    let scratch: string | undefined;
    const service = createTranscriptService(fixture.store, {
      availability: async () => installedWhisper,
      transcribe: async (options) => {
        if (!options.dir || !options.signal)
          throw new Error("Expected cancellable scratch work.");
        scratch = options.dir;
        await writeFile(join(scratch, "decoded.wav"), "partial decoded audio");
        await chmod(scratch, 0o500);
        const signal = options.signal;
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          entered.release();
        });
      },
    });
    try {
      const project = await fixture.store.create({
        name: "Read-only transcription scratch",
      });
      await writeFile(join(project.path, "index.html"), source);
      await writeFile(join(project.path, "footage.mp4"), "source");
      const job = await service.start(project, {
        mediaPath: "footage.mp4",
        sourceFile: "index.html",
        elementId: "footage",
        language: "en",
      });
      await entered.waiting;
      service.cancel(job.id);
      await service.dispose();
      expect(job.status).toBe("failed");
      expect(job.message).toBe("Transcription cleanup failed");
      expect(job.error).toMatch(/EACCES|EPERM/);
      expect(await readFile(join(scratch!, "decoded.wav"), "utf8")).toBe(
        "partial decoded audio",
      );
      expect((await fixture.store.document(project)).transcripts).toHaveLength(
        0,
      );
    } finally {
      await service.dispose();
      if (scratch) {
        await chmod(scratch, 0o700);
        await rm(scratch, { recursive: true, force: true });
      }
      await fixture.close();
    }
  },
);

test("an agent's script cut marks the pieces it changed and where footage left, not the clips it only moved", async () => {
  const fixture = await projectFixture();
  try {
    const project = await fixture.store.create({ name: "Agent script cut" });
    await writeFile(
      join(project.path, "index.html"),
      source.replace(/<style>.*?<\/style>/, ""),
    );
    await writeFile(join(project.path, "footage.mp4"), "source bytes");
    const transcript = TranscriptSchema.parse(
      await (
        await fixture.request(
          `/projects/${project.id}/transcripts/import`,
          "POST",
          { mediaPath: "footage.mp4", elementId: "footage", words },
        )
      ).json(),
    );
    const response = await fixture.app.request(
      `/api/cutroom/projects/${project.id}/transcripts/${transcript.id}/cuts`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cutroom-agent": "external",
        },
        body: JSON.stringify({ wordIds: ["three", "four"], action: "cut" }),
      },
    );
    expect(response.status).toBe(200);
    // The sentence an agent's reply ends with, which names any other track the cut reached.
    expect(decodeURIComponent(response.headers.get(EDIT_SUMMARY_HEADER)!)).toBe(
      "Cut script words",
    );
    const { agentChanges: changes, clipEdits } =
      await fixture.review.clipChanges(project, "index.html");
    expect(changes).toHaveLength(2);
    expect(changes).toContain("footage");
    // The ripple only moved the next clip and the overlay on the track above; review marks the
    // frame the cut closed instead.
    expect(changes).not.toContain("following");
    expect(changes).not.toContain("other-track");
    expect(new Set(clipEdits.map((edit) => edit.frame))).toEqual(new Set([60]));
    // The undo history credits the cut to the agent, not to the person.
    const history = (await (
      await fixture.request(`/projects/${project.id}/history`)
    ).json()) as { entries: { label: string; who: { kind: string } }[] };
    expect(
      history.entries.find((entry) => entry.label === "Cut script words")?.who
        .kind,
    ).toBe("agent");
  } finally {
    await fixture.close();
  }
});
