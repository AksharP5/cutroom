import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { stampHfIdsInPlace } from "@hyperframes/parsers/hf-ids";
import { parseSourceDocument } from "@hyperframes/studio-server";
import {
  MediaListSchema,
  transcriptChangesSchema,
  TranscriptListSchema,
  TranscriptSchema,
  TranscriptViewSchema,
} from "../src/shared/project";
import { NotebookSchema } from "../src/shared/review";
import {
  createTranscriptService,
  transcriptionAvailability,
} from "../src/server/transcript/service";
import { createMediaService } from "../src/server/media/service";
import { encodePeaks, peakSampleRate } from "../src/server/media/peaks";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { transcriptsReply } from "../src/server/mcp/transcriptReply";
import { cutMarks } from "../src/server/transcript/cuts";
import { speechInput } from "../src/server/transcript/audio";
import { missingWords } from "../src/server/transcript/gaps";
import { volumePoints } from "../src/shared/timeline/mix";
import { listMedia } from "../src/server/projects/media";
import { readSource } from "../src/server/projects/store";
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
import { outsideChanges } from "../src/client/edit/feedback";

const source = `<!doctype html><html><head><style>.clip{position:absolute;width:100%;height:100%;object-fit:cover}</style></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="14"><video id="footage" class="clip" src="footage.mp4" data-start="0" data-duration="10" data-track-index="0" data-media-start="2"></video><video id="following" class="clip" src="footage.mp4" data-start="10" data-duration="4" data-track-index="0" data-media-start="10"></video><div id="other-track" class="clip" data-start="8" data-duration="2" data-track-index="1">Overlay</div></main></body></html>`;
const words = [
  { id: "one", text: "Keep", start: 2, end: 3 },
  { id: "two", text: "this", start: 3, end: 4 },
  { id: "three", text: "remove", start: 4, end: 5 },
  { id: "four", text: "phrase", start: 5, end: 6 },
  { id: "five", text: "continue", start: 6, end: 7 },
];

test("a kept word that touches a fractional source end does not block a cut", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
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
    // "Keep" lies past the clip's end, so the cut takes the whole clip.
    expect(edited.words.map(({ cut }) => cut)).toEqual([true, true]);
    expect(edited.duration).toBe(0);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a transcript read is a 304 until the words or their place on the timeline change", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Script reads" });
    const index = join(project.path, "index.html");
    await writeFile(index, source);
    await writeFile(join(project.path, "footage.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words,
    });
    // Another cut of the same interview has an independent timeline.
    await writeFile(join(project.path, "other.html"), source);
    await service.importTranscript(project, {
      sourceFile: "other.html",
      mediaPath: "footage.mp4",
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Merged script cuts" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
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

test("restoring a word refuses to bring back part of an overlapping word that stays cut", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Overlapping restore" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "media");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: [
        { id: "yes", text: "Yes", start: 3, end: 4.2 },
        { id: "um", text: "um", start: 4, end: 4.8 },
        { id: "go", text: "go", start: 5, end: 6 },
      ],
    });
    const edit = (action: "cut" | "restore", wordIds: string[]) =>
      service.cutWords(project, transcript.id, { wordIds, action });
    await edit("cut", ["yes", "um"]);
    const cut = await readFile(join(project.path, "index.html"), "utf8");
    await expect(edit("restore", ["yes"])).rejects.toThrow(
      'Restoring "Yes" would bring back part of "um", which stays cut.',
    );
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(cut);
    const restored = await edit("restore", ["yes", "um"]);
    expect(restored.value.words.filter((word) => word.cut)).toEqual([]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script cut is a ripple delete of the words' frames, one undo step, and restoring them makes one clip again", async () => {
  const fixture = await projectFixture();
  fixture.app.route(
    "/api/cutroom",
    createTimelineRoutes(fixture.store, fixture.review),
  );
  try {
    const project = await fixture.store.create({ name: "Script cuts" });
    const index = join(project.path, "index.html");
    // Placed as Cutroom places footage, so Join Clips can rejoin its pieces.
    const html = source
      .replace(/<style>.*<\/style>/, "")
      .replace(
        'id="footage" class="clip"',
        'id="footage" class="clip" style="position:absolute;inset:0"',
      );
    await writeFile(index, html);
    await writeFile(
      join(project.path, "footage.mp4"),
      "source bytes stay unchanged",
    );
    const imported = await fixture.request(
      `/projects/${project.id}/transcripts/import`,
      "POST",
      { mediaPath: "footage.mp4", words },
    );
    expect(imported.status).toBe(201);
    const transcript = TranscriptViewSchema.parse(await imported.json());
    const readScript = async () => {
      const response = await fixture.request(
        `/projects/${project.id}/transcripts`,
      );
      return TranscriptListSchema.parse(await response.json()).transcripts[0]!;
    };
    const edit = async (action: "cut" | "restore") => {
      const before = await readScript();
      const response = await fixture.request(
        `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
        "POST",
        {
          wordIds: ["three", "four"],
          action,
          expectedWordsVersion: before.wordsVersion,
          positionsOnly: action === "cut" ? "runs" : true,
        },
      );
      expect(response.status).toBe(200);
      const changes = transcriptChangesSchema(before).parse(
        await response.json(),
      );
      const current = await readScript();
      expect(changes.words).toEqual(current.words);
      expect(changes.clips).toEqual(current.clips);
    };
    const timeline = async () =>
      TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      ).timeline;
    const clips = async () =>
      (await timeline()).clips.map(
        ({ id, track, start, duration, mediaStart }) => [
          id,
          track,
          start / 30,
          duration / 30,
          mediaStart,
        ],
      );
    const cutIds = async () =>
      (await readScript()).words
        .filter((word) => word.cut)
        .map((word) => word.id);

    // "three" and "four" play 2 s to 4 s: those frames go, and every track after them moves up.
    await edit("cut");
    const [, piece] = await clips();
    expect(piece![0]).toMatch(/^footage-[a-z0-9]{6}$/);
    expect(await clips()).toEqual([
      ["footage", 0, 0, 2, 2],
      [piece![0], 0, 2, 6, 6],
      ["following", 0, 8, 4, 10],
      ["other-track", 1, 6, 2, null],
    ]);
    expect((await timeline()).duration / 30).toBe(12);
    expect(await cutIds()).toEqual(["three", "four"]);
    // The new piece's id is one no clip has had, and the project's id list keeps it spent.
    expect(
      JSON.parse(
        await readFile(join(project.path, ".cutroom/ids.json"), "utf8"),
      ).ids,
    ).toContain(piece![0]);
    expect(await readFile(join(project.path, "footage.mp4"), "utf8")).toBe(
      "source bytes stay unchanged",
    );

    // One undo step takes the whole cut back.
    expect(
      (await fixture.request(`/projects/${project.id}/history/undo`, "POST"))
        .status,
    ).toBe(200);
    expect(await readFile(index, "utf8")).toBe(html);
    expect(await cutIds()).toEqual([]);
    expect(
      (await fixture.request(`/projects/${project.id}/history/redo`, "POST"))
        .status,
    ).toBe(200);
    expect(await cutIds()).toEqual(["three", "four"]);

    // Restoring lengthens the piece before the words, which joins the piece after it again.
    await edit("restore");
    expect(await clips()).toEqual([
      ["footage", 0, 0, 10, 2],
      ["following", 0, 10, 4, 10],
      ["other-track", 1, 8, 2, null],
    ]);
    expect(await cutIds()).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("script edits reject unknown words and stale versions", async () => {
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
          { mediaPath: "footage.mp4", words },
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
  } finally {
    await fixture.close();
  }
});

test("a clip that slips while a script cut is prepared cannot make it cut the next word over", async () => {
  const fixture = await projectFixture();
  const project = await fixture.store.create({ name: "Slip during a cut" });
  const index = join(project.path, "index.html");
  const slipped = source.replace(
    'data-media-start="2"',
    'data-media-start="1"',
  );
  const service = createTranscriptService(fixture.store, async (...args) => {
    // At the same timeline frames the slipped clip now plays "this", not "remove".
    await writeFile(index, slipped);
    return fixture.editInWindow(...args);
  });
  try {
    await writeFile(index, source);
    await writeFile(join(project.path, "footage.mp4"), "original");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words,
    });
    const cut = async () =>
      service.cutWords(project, transcript.id, {
        wordIds: ["three"],
        action: "cut",
        expectedVersion: (await readSource(project, "index.html")).version,
      });
    await expect(cut()).rejects.toMatchObject({ status: 409 });
    expect(await readFile(index, "utf8")).toBe(slipped);
    const { value } = await cut();
    expect(
      value.words.filter((word) => word.cut).map((word) => word.text),
    ).toEqual(["remove"]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("words a cut took with their whole clip come back before the next piece of the file", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Moved script" });
    const index = join(project.path, "index.html");
    const original =
      '<html><body><main data-composition-id="main" data-duration="14"><video id="speech" class="clip" src="speech.wav" data-start="0" data-duration="4" data-track-index="2"></video><video id="later" class="clip" src="speech.wav" data-start="10" data-duration="4" data-track-index="2" data-media-start="4"></video><div id="other" data-start="10" data-duration="4" data-track-index="0"></div></main></body></html>';
    await writeFile(index, original);
    await writeFile(join(project.path, "speech.wav"), "media");
    const transcript = await service.importTranscript(project, {
      mediaPath: "speech.wav",
      sourceFile: "index.html",
      language: "en",
      words: [
        { id: "first", text: "First", start: 0, end: 2 },
        { id: "second", text: "second", start: 2, end: 4 },
      ],
    });
    // Moved on the timeline, the words play where the clip is now.
    await writeFile(
      index,
      original.replace('data-start="0"', 'data-start="5"'),
    );
    expect(
      (await service.list(project)).transcripts[0]?.words[1]?.timelineStart,
    ).toBe(7);
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    expect((await edit("cut", "first")).value.words[1]?.timelineStart).toBe(5);
    await edit("cut", "second");
    const at = async () => {
      const { document } = parseSourceDocument(await readFile(index, "utf8"));
      return ["speech", "later", "other"].map((id) => {
        const element = document.getElementById(id);
        return (
          element &&
          ["data-start", "data-duration", "data-media-start"].map((name) =>
            Number(element.getAttribute(name) ?? 0),
          )
        );
      });
    };
    // Each cut ripples every track after it, as a ripple delete does.
    expect(await at()).toEqual([null, [6, 4, 4], [6, 4, 0]]);
    // Nothing of the file plays before the words now, so the piece after them plays on from earlier.
    const { value: restored } = await edit("restore", "first", "second");
    expect(restored.words.map(({ timelineStart }) => timelineStart)).toEqual([
      6, 8,
    ]);
    expect(await at()).toEqual([null, [6, 8, 0], [10, 4, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "Whisper and Find missing words hear the same gap on the recording's clock",
  async () => {
    const fixture = await projectFixture();
    try {
      const path = join(fixture.directory, "talk.mkv");
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-itsoffset",
        "0.5",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.25:s=48000:d=2",
        "-af",
        "asetnsamples=n=480,aselect='not(between(n,100,101))'",
        "-c:a",
        "pcm_s24le",
        path,
      ]);
      const signal = new AbortController().signal;
      const samples = async (window?: { start: number; end: number }) => {
        const { file } = await speechInput(
          path,
          fixture.directory,
          signal,
          window,
        );
        return execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          file,
          "-f",
          "s16le",
          "-",
        ]);
      };
      const full = await samples();
      const bytesPerSecond = 16000 * 2;
      const at = (seconds: number) =>
        full.readInt16LE(Math.round(seconds * bytesPerSecond));
      expect(full.byteLength).toBe(2 * bytesPerSecond);
      expect(at(0.99)).toBe(8192);
      expect(at(1.01)).toBe(0);
      expect(at(1.03)).toBe(8192);
      expect(await samples({ start: 1, end: 2 })).toEqual(
        full.subarray(0.5 * bytesPerSecond, 1.5 * bytesPerSecond),
      );
      const added = await missingWords(
        path,
        fixture.directory,
        [{ start: 0, end: 1.2 }],
        signal,
        async () => [{ id: "one", text: "First", start: 0, end: 0.3 }],
      );
      expect(added[0]).toMatchObject({ text: "First", start: 0.5, end: 0.8 });
    } finally {
      await fixture.close();
    }
  },
);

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
      const service = createTranscriptService(
        fixture.store,
        fixture.editInWindow,
      );
      const job = await service.start(project, {
        mediaPath: "speech.wav",
        sourceFile: "index.html",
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

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a transcription keeps the opening words at a late microphone's first sample",
  async () => {
    const fixture = await projectFixture();
    const service = createTranscriptService(
      fixture.store,
      fixture.editInWindow,
      {
        availability: async () => installedWhisper,
        workerUrl: new URL("./fixtures/transcript-worker.ts", import.meta.url),
      },
    );
    try {
      const project = await fixture.store.create({ name: "Late microphone" });
      execFileSync("ffmpeg", [
        ...["-v", "error", "-itsoffset", "1", "-f", "lavfi", "-i", "sine=d=3"],
        "-c:a",
        "pcm_s16le",
        join(project.path, "voice.mov"),
      ]);
      await writeFile(
        join(project.path, "index.html"),
        '<main data-composition-id="main" data-duration="3"><audio id="voice" src="voice.mov" data-start="0" data-duration="3" data-media-start="1"></audio></main>',
      );
      await writeFile(
        join(project.path, "heard.json"),
        JSON.stringify([{ id: "one", text: "Keep", start: 0.2, end: 0.6 }]),
      );
      const job = await service.start(project, {
        mediaPath: "voice.mov",
        sourceFile: "index.html",
        language: "en",
      });
      const deadline = Date.now() + 10_000;
      while (job.status === "running" && Date.now() < deadline)
        await Bun.sleep(10);
      expect(job.status).toBe("complete");
      const [script] = (await service.list(project)).transcripts;
      expect(script?.words[0]).toMatchObject({
        timelineStart: 0.2,
        start: 1.2,
        end: 1.6,
        cut: false,
      });
    } finally {
      await service.dispose();
      await fixture.close();
    }
  },
);

for (const finish of [
  "fill",
  "cancel",
  "none",
  "invalid times",
  "dismiss",
  "replace",
  "swap media",
] as const) {
  test(`missing speech in a partial script: ${finish} while the local engine runs`, async () => {
    const fixture = await projectFixture();
    const media = createMediaService();
    const peaks = join(fixture.directory, "peaks.bin");
    const levels = new Int16Array(peakSampleRate * 10);
    levels.fill(8000, peakSampleRate * 7);
    await writeFile(peaks, await encodePeaks(new Response(levels).body!));
    let available = false;
    const open = () =>
      createTranscriptService(fixture.store, fixture.editInWindow, {
        media: {
          ...media,
          request: async () => ({
            key: "voice",
            artifact: peaks,
            state: { status: "done", progress: 1 },
          }),
        },
        availability: async () => ({ ...installedWhisper, available }),
        workerUrl: new URL("./fixtures/transcript-worker.ts", import.meta.url),
      });
    let service = open();
    try {
      const project = await fixture.store.create({ name: "Missing words" });
      const path = join(project.path, "index.html");
      await writeFile(
        path,
        `<main data-composition-id="main" data-duration="3" data-fps="30" data-width="1920" data-height="1080"><audio id="a" class="clip" src="voice.wav" data-media-start="6" data-duration="1" data-start="0"></audio><audio id="b" class="clip" src="voice.wav" data-media-start="8" data-duration="2" data-start="1"></audio></main>`,
      );
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono",
        "-t",
        "10",
        join(project.path, "voice.wav"),
      ]);
      const input = {
        mediaPath: "voice.wav",
        sourceFile: "index.html",
        language: "en",
        words: [
          { id: "one", text: "Come", start: 6, end: 6.9 },
          { id: "two", text: "here", start: 7.8, end: 9 },
          { id: "three", text: "please.", start: 9.5, end: 10 },
        ],
      };
      const { id } = await service.importTranscript(project, input);
      const notice = await service.fill(project, id);
      expect(notice).toMatchObject({
        status: "unavailable",
        gaps: [
          { start: 6.9, end: 7.8 },
          { start: 9, end: 9.5 },
        ],
      });
      if (finish === "dismiss") {
        if (notice.status !== "unavailable")
          throw new Error("Expected a notice");
        await service.fill(project, id, undefined, notice.check);
        await service.dispose();
        service = open();
        expect(await service.fill(project, id)).toEqual({ status: "done" });
        await service.importTranscript(project, {
          ...input,
          words: [{ ...input.words[0]!, text: "New" }],
        });
        expect((await service.fill(project, id)).status).toBe("unavailable");
        await expect(
          service.fill(project, id, undefined, notice.check),
        ).rejects.toThrow("changed");
        return;
      }
      const captions = join(project.path, "compositions/captions.html");
      if (finish === "fill") {
        fixture.app.route(
          "/api/cutroom",
          createCaptionRoutes(
            fixture.store,
            fixture.review,
            service,
            fixture.editInWindow,
          ),
        );
        for (const change of [
          { action: "generate" },
          { action: "word", wordId: "two", text: "HERE" },
        ])
          expect(
            (
              await fixture.request(
                `/projects/${project.id}/captions`,
                "POST",
                { transcriptId: id, ...change },
              )
            ).ok,
          ).toBe(true);
        await writeFile(
          captions,
          `${await readFile(captions, "utf8")}\n<!-- keep me -->`,
        );
      }
      const before = await readFile(path, "utf8");
      const edited = finish === "fill" ? await readFile(captions, "utf8") : "";
      available = true;
      const task = await service.fill(project, id);
      if (task.status !== "started")
        throw new Error("Missing words never started");
      const listening = Bun.file(join(project.path, "listening"));
      const readyBy = Date.now() + 3000;
      while (
        !(await listening.exists()) &&
        task.job.status === "running" &&
        Date.now() < readyBy
      )
        await Bun.sleep(10);
      expect(task.job.status, task.job.error).toBe("running");
      expect(await listening.exists()).toBe(true);
      expect(await service.fill(project, id)).toMatchObject({
        status: "started",
        job: { id: task.job.id },
      });
      if (finish === "cancel") service.cancel(task.job.id);
      if (finish === "replace")
        await service.importTranscript(project, {
          ...input,
          words: [{ ...input.words[0]!, text: "New" }],
        });
      if (finish === "swap media")
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=48000:cl=mono:d=10",
          join(project.path, "voice.wav"),
        ]);
      const mistimed = [
        { id: "zero", text: "so", start: 1.4, end: 1.4 },
        { id: "backwards", text: "then", start: 1.5, end: 1.49 },
      ];
      const heard = [
        { id: "one", text: "wrong", start: 0, end: 1.05 },
        { id: "before", text: "COME,", start: 0.92, end: 1.2 },
        { id: "two", text: "um", start: 0.95, end: 1.9 },
        ...(finish === "fill" ? mistimed : []),
        { id: "after", text: "Here", start: 1.6, end: 1.99 },
        { id: "three", text: "overlap", start: 1.85, end: 2.4 },
        { id: "repeat", text: "here", start: 3.1, end: 3.35 },
        { id: "four", text: "now", start: 3.35, end: 3.65 },
      ];
      const result =
        finish === "none" ? [] : finish === "invalid times" ? mistimed : heard;
      await writeFile(join(project.path, "heard.tmp"), JSON.stringify(result));
      await rename(
        join(project.path, "heard.tmp"),
        join(project.path, "heard.json"),
      );
      const deadline = Date.now() + 2000;
      while (task.job.status === "running" && Date.now() < deadline)
        await Bun.sleep(10);
      const view = (await service.list(project)).transcripts[0]!;
      if (finish === "replace") {
        expect(task.job.status).toBe("failed");
        expect(view.words.map((word) => word.text)).toEqual(["New"]);
        return;
      }
      if (finish === "swap media") {
        expect(task.job.status).toBe("failed");
        expect(task.job.error).toContain("recording or transcript changed");
        expect(
          (await fixture.store.document(project)).transcripts[0]!.words,
        ).toEqual(input.words);
        return;
      }
      if (finish === "fill") {
        expect(task.job.status, task.job.error).toBe("complete");
        expect(view.words.map(({ text, cut }) => [text, cut])).toEqual([
          ["Come", false],
          ["um", true],
          ["here", false],
          ["here", false],
          ["now", false],
          ["please.", false],
        ]);
        expect(new Set(view.words.map((word) => word.id)).size).toBe(6);
        expect(view.words[1]).toMatchObject({ start: 6.9, end: 7.8 });
        expect(view.words[3]).toMatchObject({ start: 9, end: 9.25 });
        expect(view.words[4]).toMatchObject({ start: 9.25, end: 9.5 });
        expect(await readFile(captions, "utf8")).toBe(edited);
        expect(await readFile(path, "utf8")).toBe(before);
        await service.dispose();
        service = open();
        expect(await service.fill(project, id)).toEqual({ status: "done" });
        expect(
          (
            await fixture.request(
              `/projects/${project.id}/history/undo`,
              "POST",
            )
          ).ok,
        ).toBe(true);
      } else if (finish === "none" || finish === "invalid times") {
        expect(task.job.status, task.job.error).toBe("complete");
        expect(task.job.message).toBe("No more words found");
      } else expect(task.job.status).toBe("cancelled");
      await service.dispose();
      service = open();
      expect(
        (await fixture.store.document(project)).transcripts[0]!.words,
      ).toEqual(input.words);
      expect(await service.fill(project, id)).toEqual({ status: "done" });
    } finally {
      await service.dispose();
      await media.dispose();
      await fixture.close();
    }
  });
}

test("a large Whisper model on its own is enough to transcribe", async () => {
  const fixture = await projectFixture();
  const { HYPERFRAMES_CACHE_DIR, HYPERFRAMES_WHISPER_PATH } = process.env;
  try {
    process.env.HYPERFRAMES_CACHE_DIR = fixture.directory;
    process.env.HYPERFRAMES_WHISPER_PATH = process.execPath;
    const { modelsDir } = await transcriptionAvailability();
    await mkdir(modelsDir, { recursive: true });
    const model = join(modelsDir, "ggml-large-v3-turbo.bin");
    await writeFile(model, "");
    expect(await transcriptionAvailability()).toMatchObject({
      available: false,
    });
    await truncate(model, 1_624_555_275);
    expect(await transcriptionAvailability()).toMatchObject({
      available: true,
      model: "large-v3-turbo",
    });
  } finally {
    for (const [name, value] of Object.entries({
      HYPERFRAMES_CACHE_DIR,
      HYPERFRAMES_WHISPER_PATH,
    }))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await fixture.close();
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "Find missing words skips a neighbour shifted across a pause and keeps a repeat inside it",
  async () => {
    const fixture = await projectFixture();
    try {
      const path = join(fixture.directory, "voice.wav");
      execFileSync("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i", "sine=d=4", path],
      ]);
      const added = await missingWords(
        path,
        fixture.directory,
        [
          { start: 1, end: 2.1, before: "not", after: "what" },
          { start: 2.3, end: 3.1, before: "what", after: "now" },
        ],
        new AbortController().signal,
        async () => [
          { id: "one", text: "not", start: 0.7, end: 0.99 },
          { id: "two", text: "What,", start: 0.99, end: 1.8 },
          { id: "three", text: "what", start: 2.4, end: 2.7 },
        ],
      );
      expect(added).toMatchObject([{ text: "what", start: 2.4, end: 2.7 }]);
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "the search for missing words never reports more than the whole",
  async () => {
    const fixture = await projectFixture();
    try {
      const recording = join(fixture.directory, "recording.wav");
      execFileSync("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i", "sine=d=22", recording],
      ]);
      const reported: number[] = [];
      await missingWords(
        recording,
        fixture.directory,
        [
          { start: 2, end: 2.01 },
          { start: 20, end: 20.1 },
        ],
        new AbortController().signal,
        async (_file, progress) => {
          reported.push(progress(Infinity));
          return [];
        },
      );
      expect(reported).toHaveLength(2);
      expect(reported[1]).toBe(1);
    } finally {
      await fixture.close();
    }
  },
);

test("transcription admission is exclusive and shutdown prevents a late start", async () => {
  const fixture = await projectFixture();
  const discovery = gate();
  const service = createTranscriptService(fixture.store, fixture.editInWindow, {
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

const spokenSource =
  '<main data-composition-id="main" data-duration="10"><audio id="speech" src="speech.wav" data-start="0" data-duration="10"></audio></main>';

async function prepareSpeech(path: string) {
  await writeFile(join(path, "index.html"), spokenSource);
  await writeFile(join(path, "speech.wav"), "fixture audio");
  return { mediaPath: "speech.wav", sourceFile: "index.html", language: "en" };
}

test("a local transcription keeps timed words around a cluster of invalid spans and never replaces a script with an empty result", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow, {
    availability: async () => installedWhisper,
    workerUrl: new URL("./fixtures/transcript-worker.ts", import.meta.url),
  });
  try {
    const project = await fixture.store.create({ name: "Heard" });
    const input = await prepareSpeech(project.path);
    const transcribe = async (heard: typeof words) => {
      await writeFile(join(project.path, "heard.json"), JSON.stringify(heard));
      const job = await service.start(project, input);
      const deadline = Date.now() + 10_000;
      while (job.status === "running" && Date.now() < deadline)
        await Bun.sleep(10);
      return job;
    };
    const at = words[0]!.end;
    const cluster = Array.from({ length: 20 }, (_, index) => ({
      id: `bad-${index}`,
      text: "untimed",
      start: at,
      end: index === 0 ? at - 0.01 : at,
    }));
    const saved = await transcribe([words[0]!, ...cluster, ...words.slice(1)]);
    expect(saved.status).toBe("complete");
    expect(saved.message).toContain("Skipped 20 words");
    expect(saved.message).toContain(`${at} s`);
    const failed = await transcribe(cluster);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("Import a transcript");
    expect(
      (await fixture.store.document(project)).transcripts[0]!.words,
    ).toEqual(words);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a cancelled transcription cannot import a late successful engine result", async () => {
  const fixture = await projectFixture();
  const engine = gate();
  const entered = gate();
  const service = createTranscriptService(fixture.store, fixture.editInWindow, {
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
        captionFiles: { filled: [], skipped: [] },
        durationSeconds: 10,
        speechOnsetSeconds: 2,
        transcriptPath,
      };
    },
  });
  try {
    const project = await fixture.store.create({ name: "Late transcription" });
    const input = await prepareSpeech(project.path);
    const job = await service.start(project, input);
    await entered.waiting;
    service.cancel(job.id);
    engine.release();
    await service.dispose();
    expect(service.getJob(job.id).status).toBe("cancelled");
    expect((await fixture.store.document(project)).transcripts).toEqual([]);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(
      spokenSource,
    );
  } finally {
    engine.release();
    await service.dispose();
    await fixture.close();
  }
});

test("a cancelled transcript import waiting for a history transaction makes no edit", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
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
    const service = createTranscriptService(
      fixture.store,
      fixture.editInWindow,
    );
    const transcript = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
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
    // A cut is a timeline edit; the script data stays as imported, and the editor refreshes
    // Script from the composition's own revision.
    expect(cut.transcriptVersion).toBe(before.transcriptVersion);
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({
      name: "Fresh transcript views",
    });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    // The first word plays in the first clip and the last in the one after it.
    const first = await service.importTranscript(project, {
      mediaPath: "footage.mp4",
      sourceFile: "index.html",
      language: "en",
      words: [...words, { id: "next", text: "Next", start: 12, end: 13 }],
    });
    const ends = async () =>
      (await service.list(project)).transcripts.flatMap(({ words }) => [
        words[0]?.timelineStart,
        words.at(-1)?.timelineStart,
      ]);
    expect(await ends()).toEqual([0, 12]);
    await writeFile(
      join(project.path, "index.html"),
      source
        .replace('data-start="10"', 'data-start="12"')
        .replace('data-start="0"', 'data-start="3"'),
    );
    expect(await ends()).toEqual([3, 14]);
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Nested lane timing" });
    const html =
      '<html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="15"><video id="speech" src="speech.mp4" class="clip" data-start="0" data-duration="4"></video><div id="later" class="clip" data-start="4" data-duration="1"></div><section id="scene" class="clip" data-composition-id="scene" data-start="10" data-duration="5"><div id="inside" class="clip" data-start="2" data-duration="2"></div></section></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      mediaPath: "speech.mp4",
      sourceFile: "index.html",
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

// A 29.97 fps take whose sound starts a frame later in its source, with words at SRT-style times.
const offsetTake = (soundRate = 1) => {
  const duration = String((900 * 1001) / 30000);
  return `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30000/1001" data-duration="${duration}"><video id="take" class="clip" src="footage.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="${duration}" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="0" data-duration="${duration}" data-track-index="1" data-media-start="0.033367" data-playback-rate="${soundRate}" data-link="lk-1"></audio></main></body></html>`;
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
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
        // The engine writes source times to the microsecond, as a razor does.
        expect(sound[index]!.mediaStart - piece.mediaStart).toBeCloseTo(
          0.033367,
          5,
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

test("a script cut keeps a razor cut the owner made", async () => {
  const { fixture, service, project, lanes, commands } =
    await offsetProject("Razor");
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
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
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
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
      language: "en",
      words: word,
    });
    await service.importTranscript(project, {
      sourceFile: "scene.html",
      mediaPath: "b.wav",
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
    expect(await service.list(project, take.id)).toEqual(listed);
    const importC = () =>
      service.importTranscript(project, {
        sourceFile: "scene.html",
        mediaPath: "c.wav",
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
    const selected = await service.list(project, take.id);
    expect(selected.transcripts.map(({ id }) => id)).toEqual([take.id]);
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

test("a Script cut of a word a cold open repeats takes it from both, and restoring brings it back once, in the take", async () => {
  // The take plays from 2 s; before it, a cold open copies 5 s to 7 s of the file. Both sit on
  // the 30 fps frame grid of the file, as a copy pasted from the take does.
  const { fixture, service, project, commands, lanes } = await offsetProject(
    "Cold open",
    '<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="32"><video id="take" class="clip" src="footage.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="2" data-duration="30" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="2" data-duration="30" data-track-index="1" data-media-start="0" data-link="lk-1"></audio><audio id="copy" src="footage.mp4" data-start="0" data-duration="2" data-track-index="2" data-media-start="5"></audio></main></body></html>',
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: srtWords,
    });
    // w13 is 5.497 s to 5.828 s of the file. The copy plays it at 0.5 s, before the words around
    // it, so the script shows it where the take plays it, after w12.
    const w13 = async () =>
      (await service.list(project)).transcripts[0]!.words.find(
        ({ id }) => id === "w13",
      )!.timelineStart;
    expect(await w13()).toBe(7.4969);
    const cut = async (action: "cut" | "restore") =>
      (
        await service.cutWords(project, transcript.id, {
          action,
          wordIds: ["w13"],
        })
      ).value.removed;
    const copy = async () =>
      (await lanes()).sound
        .filter(({ id }) => id.startsWith("copy"))
        .map(({ start, duration }) => [start, duration] as const);
    // Muted, disabled or soloed out, the copy is not heard, so only the take loses w13.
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
      expect((await cut("cut")).map(({ also }) => also)).toEqual([false]);
      expect(await w13()).toBeNull();
      expect(await copy()).toHaveLength(1);
      await cut("restore");
      expect(await w13()).toBe(7.4969);
      await commands([{ type: "setTrack", ...back }]);
    }
    // Heard, the copy loses it too, as one ripple delete each, and says where else it went.
    const heard = await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["w13"],
    });
    const removed = heard.value.removed;
    expect(removed.map(({ start, also }) => [start, also])).toEqual([
      [0.5, true],
      [7.5, false],
    ]);
    // Each cut's mark names the word it took, the copy's as well as the take's.
    expect(heard.review.marks?.map(({ words }) => words)).toEqual([
      "word",
      "word",
    ]);
    expect(await w13()).toBeNull();
    const [taken] = removed;
    const length = taken!.end - taken!.start;
    // Restore brings it back once, in the take beside w12; the copy keeps its cut.
    await cut("restore");
    expect(await w13()).toBeCloseTo(7.4969 - length, 5);
    expect((await copy()).map(([start]) => start)).toEqual([0, taken!.start]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a word a J cut's picture and sound both play is one ripple delete, with no other place to name", async () => {
  // The picture is heard from 2 s and its linked sound from 1 s, both in sync with the file.
  const { fixture, service, project, lanes } = await offsetProject(
    "J cut",
    '<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12"><video id="take" class="clip" src="footage.mp4" style="position:absolute;inset:0" data-start="2" data-duration="10" data-track-index="0" data-media-start="2" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="1" data-duration="11" data-track-index="1" data-media-start="1" data-link="lk-1"></audio></main></body></html>',
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      // Its middle plays in both pieces; its start is before the picture's first frame.
      words: [{ id: "j", text: "j", start: 1.95, end: 2.2 }],
    });
    const { value } = await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["j"],
    });
    expect(value.removed).toEqual([{ start: 1.966667, end: 2.2, also: false }]);
    // Picture and sound pick up together after the word, as one ripple delete leaves them.
    const { picture, sound } = await lanes();
    expect(
      [...picture, ...sound].map(({ start, mediaStart }) => [
        start,
        mediaStart,
      ]),
    ).toEqual([
      [1.966667, 2.2],
      [1, 1],
      [1.966667, 2.2],
    ]);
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
      "27.63-29.61 w0..w5 um word word word word [word]",
      "0.07-4.94 w6..w17 word um word word word word word word um word word word",
      "5.02-7.42 w18..w23 word word word um word word",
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

test("an agent's lines read a false start apart from its retake, cut or not", async () => {
  const { fixture, service, project } = await offsetProject("Retake");
  try {
    const spoken = (text: string, first: number, from: number) =>
      text.split(" ").map((word, index) => ({
        id: `w${first + index}`,
        text: word,
        start: from + index * 0.3,
        end: from + index * 0.3 + 0.25,
      }));
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: [
        ...spoken("A sync copies your", 1, 1),
        ...spoken("A sync copies your mistakes.", 5, 3),
      ],
    });
    const lines = async () => {
      const [read] = transcriptsReply(await service.list(project), {
        detail: "lines",
      }).transcripts;
      return "lines" in read! ? read.lines : [];
    };
    expect(await lines()).toEqual([
      "0.97-2.12 w1..w4 A sync copies your",
      "2.97-4.42 w5..w9 A sync copies your mistakes.",
    ]);
    await service.cutWords(project, transcript.id, {
      action: "cut",
      wordIds: ["w1", "w2", "w3", "w4"],
    });
    expect((await lines())[0]).toBe("cut w1..w4 [A sync copies your]");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("word seeking follows outside trims and playback-rate changes, and restoring a word a trim took lengthens the clip", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({
      name: "Current media mapping",
    });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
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
    // The clip plays on from earlier at its own rate; "two" stays cut, and the rest ripple later.
    const response = await fixture.request(
      `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
      "POST",
      {
        wordIds: ["one"],
        action: "restore",
        expectedWordsVersion: current.wordsVersion,
        positionsOnly: "runs",
      },
    );
    const restored = transcriptChangesSchema(current).parse(
      await response.json(),
    );
    expect(restored.words).toEqual(
      (await service.list(project)).transcripts[0]!.words,
    );
    expect(restored.words.map((word) => word.timelineStart)).toEqual([
      5,
      null,
      5.5,
      6,
      6.5,
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a file has one script per timeline: importing it again, under any name, replaces its words and keeps its id", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Transcript identity" });
    await writeFile(join(project.path, "index.html"), source);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    const first = await service.importTranscript(project, {
      sourceFile: "./index.html",
      mediaPath: "./footage.mp4",
      language: "en",
      words,
    });
    expect(first).toMatchObject({
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      replaced: false,
    });
    await service.cutWords(project, first.id, {
      wordIds: ["three"],
      action: "cut",
    });
    // A timeline aliased by a link is the same timeline, so this replaces the first import.
    await symlink("index.html", join(project.path, "alias.html"));
    const again = await service.importTranscript(project, {
      sourceFile: "alias.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: words.map((word) => ({ ...word, text: word.text.toUpperCase() })),
    });
    expect(again).toMatchObject({ id: first.id, replaced: true });
    // The cut is on the timeline, so the new words read it as the old ones did.
    expect(again.words.map(({ text, cut }) => [text, cut])).toEqual([
      ["KEEP", false],
      ["THIS", false],
      ["REMOVE", true],
      ["PHRASE", false],
      ["CONTINUE", false],
    ]);
    expect((await fixture.store.document(project)).transcripts).toHaveLength(1);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a clip that plays the file through a link plays its words, and the file lists once", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Linked take" });
    await writeFile(
      join(project.path, "index.html"),
      '<html><body><main data-composition-id="main" data-duration="8"><audio src="media/speech.wav" class="clip" data-start="0" data-duration="4"></audio><audio src="footage/speech.wav" class="clip" data-start="4" data-duration="4" data-media-start="4"></audio></main></body></html>',
    );
    await mkdir(join(project.path, "media"));
    await writeFile(join(project.path, "media/speech.wav"), "unchanged source");
    await symlink("media", join(project.path, "footage"));
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "media/speech.wav",
      language: "en",
      words: [
        { id: "a", text: "A", start: 1, end: 2 },
        { id: "b", text: "B", start: 5, end: 6 },
      ],
    });
    expect(
      transcript.words.map(({ cut, timelineStart }) => [cut, timelineStart]),
    ).toEqual([
      [false, 1],
      [false, 5],
    ]);
    const { media } = MediaListSchema.parse(
      await (await fixture.request(`/projects/${project.id}/media`)).json(),
    );
    expect(media).toEqual([
      {
        sourceFile: "index.html",
        mediaPath: "media/speech.wav",
        label: "speech.wav",
        kind: "audio",
        uses: 2,
      },
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a script maps through every clip of its file, and importing it leaves the composition as written", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Anonymous clips" });
    const html =
      '<html><body><main data-composition-id="main" data-duration="12"><audio src="speech.wav" class="clip" data-start="0" data-duration="4"></audio><audio src="speech.wav" class="clip" data-start="8" data-duration="4" data-media-start="4"></audio></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.wav"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      language: "en",
      words: [
        { id: "a", text: "A", start: 1, end: 2 },
        { id: "b", text: "B", start: 4, end: 5 },
      ],
    });
    expect(transcript.words.map((word) => word.timelineStart)).toEqual([1, 8]);
    expect(transcript.start).toBe(0);
    expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(html);
    expect(
      (await listMedia(project)).map(({ mediaPath, uses }) => [
        mediaPath,
        uses,
      ]),
    ).toEqual([["speech.wav", 2]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a fully cut take's script stays listed and Restore brings the take back, while one taken off the timeline asks for its file", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Restore all words" });
    const html =
      '<html><body><main data-composition-id="main" data-duration="4"><audio id="speech" class="clip" src="speech.wav" data-start="0" data-duration="4"></audio></main></body></html>';
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "speech.wav"), "unchanged source");
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "speech.wav",
      language: "en",
      words: [
        { id: "first", text: "First", start: 0, end: 2 },
        { id: "last", text: "last", start: 2, end: 4 },
      ],
    });
    const restoreAll = () =>
      service.cutWords(project, transcript.id, {
        wordIds: ["first", "last"],
        action: "restore",
      });
    // Script never cut this take, so it has no clips of it to put back.
    const index = join(project.path, "index.html");
    await writeFile(index, html.replace(/<audio.*<\/audio>/, ""));
    await expect(restoreAll()).rejects.toThrow(
      "Place the file again to restore them.",
    );
    await writeFile(index, html);
    await service.cutWords(project, transcript.id, {
      wordIds: ["first"],
      action: "cut",
    });
    expect(
      (await listMedia(project)).map(({ mediaPath, uses }) => [
        mediaPath,
        uses,
      ]),
    ).toEqual([["speech.wav", 1]]);
    await service.cutWords(project, transcript.id, {
      wordIds: ["last"],
      action: "cut",
    });
    // The take is gone from the timeline; Script lists its script, every word cut.
    expect(await listMedia(project)).toEqual([]);
    expect(
      (await service.list(project)).transcripts[0]!.words.map(({ cut }) => cut),
    ).toEqual([true, true]);
    const { value } = await restoreAll();
    expect(value.words.map(({ cut }) => cut)).toEqual([false, false]);
    expect(value.clips).toMatchObject([{ start: 0 }]);
    expect((await listMedia(project)).map(({ uses }) => uses)).toEqual([1]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("malformed media URLs do not hide valid footage or escape the import boundary", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Malformed media" });
    const html = source.replace(
      "</main>",
      '<video id="bad" src="bad%" data-start="0" data-duration="4"></video></main>',
    );
    await writeFile(join(project.path, "index.html"), html);
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    expect(
      (await listMedia(project)).map(({ mediaPath, uses }) => [
        mediaPath,
        uses,
      ]),
    ).toEqual([["footage.mp4", 2]]);
    await expect(
      service.importTranscript(project, {
        sourceFile: "index.html",
        mediaPath: "bad%",
        language: "en",
        words,
      }),
    ).rejects.toThrow("bad% is not a project file.");
    await expect(
      service.importTranscript(project, {
        sourceFile: "index.html",
        mediaPath: "../footage.mp4",
        language: "en",
        words,
      }),
    ).rejects.toThrow();
    expect((await fixture.store.document(project)).transcripts).toHaveLength(0);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("other clips' unusable media paths do not block importing a script", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  const project = await fixture.store.create({ name: "Unusable clips" });
  const locked = join(project.path, "locked");
  try {
    // A null byte, a path under a file, a symlink loop, a name too long, and an unreadable folder.
    const unusable = [
      "bad%00.wav",
      "footage.mp4/missing.wav",
      "loop.wav",
      `${"x".repeat(300)}.wav`,
      "locked/take.wav",
    ];
    await writeFile(
      join(project.path, "index.html"),
      source.replace(
        "</main>",
        `${unusable
          .map(
            (src, index) =>
              `<audio id="other-${index}" src="${src}" data-start="${index}" data-duration="1" data-track-index="1"></audio>`,
          )
          .join("")}</main>`,
      ),
    );
    await writeFile(join(project.path, "footage.mp4"), "unchanged source");
    await symlink("loop.wav", join(project.path, "loop.wav"));
    await mkdir(locked);
    await writeFile(join(locked, "take.wav"), "take");
    await chmod(locked, 0o000);
    const imported = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words,
    });
    expect(imported.mediaPath).toBe("footage.mp4");
  } finally {
    await chmod(locked, 0o755).catch(() => undefined);
    await service.dispose();
    await fixture.close();
  }
});

test("a script attaches to the file its path names, even where a URL would decode the name", async () => {
  const fixture = await projectFixture();
  const service = createTranscriptService(fixture.store, fixture.editInWindow);
  try {
    const project = await fixture.store.create({ name: "Escaped names" });
    // "a%2520b.wav" plays the file named "a%20b.wav"; "a%20b.wav" plays "a b.wav".
    await writeFile(
      join(project.path, "index.html"),
      '<html><body><main data-composition-id="main" data-duration="8"><audio id="spaced" src="a%20b.wav" data-start="0" data-duration="4" data-track-index="0"></audio><audio id="escaped" src="a%2520b.wav" data-start="4" data-duration="4" data-track-index="0"></audio></main></body></html>',
    );
    for (const name of ["a b.wav", "a%20b.wav"])
      await writeFile(join(project.path, name), name);
    const imported = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "a%20b.wav",
      language: "en",
      words: [{ id: "w0", text: "Hi", start: 1, end: 2 }],
    });
    expect(imported.mediaPath).toBe("a%20b.wav");
    expect(imported.words[0]?.timelineStart).toBe(5);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a cancellation arriving after a transcript write commits still reports its successful import", async () => {
  const fixture = await projectFixture();
  const entered = gate();
  const engine = gate();
  const service = createTranscriptService(fixture.store, fixture.editInWindow, {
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
        captionFiles: { filled: [], skipped: [] },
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
    const input = await prepareSpeech(project.path);
    const job = await service.start(project, input);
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
    const service = createTranscriptService(
      fixture.store,
      fixture.editInWindow,
      {
        availability: async () => installedWhisper,
        transcribe: async (options) => {
          if (!options.dir || !options.signal)
            throw new Error("Expected cancellable scratch work.");
          scratch = options.dir;
          await writeFile(
            join(scratch, "decoded.wav"),
            "partial decoded audio",
          );
          await chmod(scratch, 0o500);
          const signal = options.signal;
          return new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
            entered.release();
          });
        },
      },
    );
    try {
      const project = await fixture.store.create({
        name: "Read-only transcription scratch",
      });
      const input = await prepareSpeech(project.path);
      const job = await service.start(project, input);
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
          { mediaPath: "footage.mp4", words },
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
    const { agentChanges: changes, clipEdits } =
      await fixture.review.clipChanges(project, "index.html");
    // The take's two pieces either side of the cut; the ripple only moved the clips after it,
    // so review marks the frame the cut closed instead.
    expect(changes).toHaveLength(2);
    expect(changes).toContain("footage");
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

test("a cut mark leaves out words on a locked track the ripple does not touch", async () => {
  const { fixture, service, project, commands } = await offsetProject(
    "Locked narration",
    '<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="10"><video id="broll" class="clip" src="broll.mp4" muted data-start="0" data-duration="10" data-track-index="0" data-media-start="0"></video><audio id="narration" src="footage.mp4" data-start="0" data-duration="10" data-track-index="1" data-media-start="0"></audio></main></body></html>',
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: [{ id: "said", text: "said", start: 1, end: 1.6 }],
    });
    const marks = async () => {
      const { timeline } = TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      );
      return cutMarks([{ from: 30, to: 60 }], timeline, [
        { ...transcript, files: new Map() },
      ]);
    };
    expect(await marks()).toEqual([{ frame: 30, length: 30, words: "said" }]);
    await commands([{ type: "setTrack", index: 1, locked: true }]);
    expect(await marks()).toEqual([{ frame: 30, length: 30 }]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring 501 scattered fillers rejoins linked clips in one Undo step", async () => {
  const { fixture, service, project, index, lanes } = await offsetProject(
    "Repeated fillers",
    '<html><body><main data-composition-id="main" data-fps="30" data-duration="502"><video id="take" src="footage.mp4" muted style="position:absolute;inset:0" data-start="0" data-duration="502" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="speech" src="footage.mp4" data-start="0" data-duration="502" data-track-index="1" data-media-start="0" data-link="lk-1"></audio></main></body></html>',
  );
  try {
    const words = Array.from({ length: 1_003 }, (_, i) => ({
      id: `w${i}`,
      text: i % 2 ? "um" : "keep",
      start: i / 2,
      end: i / 2 + 0.4,
    }));
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words,
    });
    const wordIds = words
      .filter(({ text }) => text === "um")
      .map(({ id }) => id);
    const edit = (action: "cut" | "restore") =>
      service.cutWords(project, transcript.id, { action, wordIds });
    const original = await lanes();
    const { value: trimmed } = await edit("cut");
    expect(trimmed.clips).toHaveLength(502);
    const cut = await readFile(index, "utf8");
    const { value } = await edit("restore");
    expect(value.words.some((word) => word.cut)).toBe(false);
    expect(await lanes()).toEqual(original);
    const undo = await fixture.request(
      `/projects/${project.id}/history/undo`,
      "POST",
    );
    expect(undo.status).toBe(200);
    expect(await readFile(index, "utf8")).toBe(cut);
  } finally {
    await service.dispose();
    await fixture.close();
  }
}, 15_000);

/** A take of 30 one-second words on V1/A1, linked and placed as Cutroom places footage, with `extra` clips after it. */
async function wordsProject(
  name: string,
  extra = "",
  words = Array.from({ length: 30 }, (_, i) => ({
    id: `w${i}`,
    text: "word",
    start: i,
    end: i + 0.9,
  })),
  /** Seconds the take starts at, leaving room for `extra` before it. */
  takeStart = 0,
) {
  const page = `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="${30 + takeStart}"><video id="take" src="footage.mp4" muted style="position:absolute;inset:0" data-start="${takeStart}" data-duration="30" data-track-index="0" data-media-start="0" data-link="lk-1"></video><audio id="take-sound" src="footage.mp4" data-start="${takeStart}" data-duration="30" data-track-index="1" data-media-start="0" data-link="lk-1"></audio>${extra}</main></body></html>`;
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
    language: "en",
    words,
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

function makeCutaway(path: string) {
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=32x32:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=373",
    "-t",
    "31",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    path,
  ]);
}

test("a Script cut ripples the take like the editor, shortens spanning followers, and undoes in one step", async () => {
  // B-roll after the cut, B-roll and its sound across it, a title, a music bed, a cutaway inside the
  // words, a clip on a locked track and one on a track with auto-select and sync lock off.
  const extra = `<video id="broll" src="broll.mp4" muted data-start="15" data-duration="3" data-track-index="2" data-media-start="2"></video><video id="span" src="broll.mp4" muted data-start="8" data-duration="6" data-track-index="3" data-media-start="1" data-link="lk-9"></video><audio id="span-sound" src="broll.mp4" data-start="8" data-duration="6" data-track-index="7" data-media-start="1" data-link="lk-9"></audio><div id="title" class="clip" data-start="20" data-duration="2" data-track-index="4">Title</div><audio id="bed" src="bed.m4a" data-start="0" data-duration="30" data-track-index="5" data-media-start="0"></audio><div id="locked" class="clip" data-start="18" data-duration="2" data-track-index="6">Locked</div><div id="free" class="clip" data-start="22" data-duration="2" data-track-index="8">Free</div><div id="cutaway" class="clip" data-start="10.2" data-duration="0.5" data-track-index="9">Cutaway</div>`;
  const script = await wordsProject("Script", extra);
  const range = await wordsProject("Range", extra);
  try {
    for (const { commands, project } of [script, range]) {
      for (const file of ["broll.mp4", "bed.m4a"])
        await writeFile(join(project.path, file), "media");
      await commands([
        { type: "setTrack", index: 6, locked: true },
        { type: "setTrack", index: 8, autoSelect: false, syncLock: false },
      ]);
    }
    const original = await readFile(script.index, "utf8");
    const { value } = await script.edit("cut", "w10", "w11", "w20");
    const frames = value.removed.map(({ start, end }) => [
      Math.round(start * 30),
      Math.round(end * 30),
    ]);
    expect(frames).toEqual([
      [300, 357],
      [600, 627],
    ]);
    // The editor's own range delete of the same frames, latest first, as Shift+X does with In and Out.
    for (const [from, to] of frames.toReversed())
      await range.commands([{ type: "removeRange", from, to, ripple: true }]);
    const shape = async ({ view }: typeof script) =>
      (await view()).clips
        .map(({ id, link, track, start, duration, mediaStart }) => ({
          piece: id.replace(/-[a-z0-9]{6}$/, ""),
          linked: link !== null,
          track,
          start,
          duration,
          mediaStart,
        }))
        .toSorted((a, b) => a.track - b.track || a.start - b.start);
    const scriptClips = await shape(script);
    const rangeClips = await shape(range);
    const spans = (piece: string) =>
      ["span", "span-sound", "bed"].includes(piece);
    expect(scriptClips.filter(({ piece }) => !spans(piece))).toEqual(
      rangeClips.filter(({ piece }) => !spans(piece)),
    );
    expect(await script.track(3)).toEqual([[240, 123, 30]]);
    expect(await script.track(7)).toEqual(await script.track(3));
    expect(await script.track(5)).toEqual([[0, 816, 0]]);
    expect(rangeClips.filter(({ piece }) => piece === "bed")).toHaveLength(3);
    // Locked tracks, and ones with auto-select and sync lock off, stay put; the cutaway inside the words goes with them.
    const placed = (await shape(script)).map(({ piece, start }) => [
      piece,
      start,
    ]);
    expect(placed).toContainEqual(["locked", 540]);
    expect(placed).toContainEqual(["free", 660]);
    expect(placed.map(([piece]) => piece)).not.toContain("cutaway");
    // Both stretches are one undo step.
    expect(
      (
        await script.fixture.request(
          `/projects/${script.project.id}/history/undo`,
          "POST",
        )
      ).status,
    ).toBe(200);
    expect(await readFile(script.index, "utf8")).toBe(original);
  } finally {
    for (const { service, fixture } of [script, range]) {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("Script restores words a timeline range delete took, and words cut at the head of the take", async () => {
  const { service, fixture, commands, edit, track } = await wordsProject(
    "Restore",
    `<video id="broll" src="footage.mp4" muted data-start="15" data-duration="3" data-track-index="2" data-media-start="2"></video>`,
  );
  try {
    await commands([{ type: "removeRange", from: 300, to: 357, ripple: true }]);
    const { value: cut } = await edit("restore");
    expect(cut.words.filter((word) => word.cut).map(({ id }) => id)).toEqual([
      "w10",
      "w11",
    ]);
    const { value: restored } = await edit("restore", "w10", "w11");
    expect(restored.words.every((word) => !word.cut)).toBe(true);
    // The take is one clip again, picture and sound, and the B-roll is back where it was.
    expect(await track(0)).toEqual([[0, 900, 0]]);
    expect(await track(1)).toEqual([[0, 900, 0]]);
    expect(await track(2)).toEqual([[450, 90, 60]]);
    // The first word comes back by playing the take on from earlier, before frame 0 of the clip.
    await edit("cut", "w0");
    expect(await track(0)).toEqual([[0, 873, 27]]);
    await edit("restore", "w0");
    expect(await track(0)).toEqual([[0, 900, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring several words names the split clip once when joining would risk its layout", async () => {
  const { service, fixture, edit, index, track } =
    await wordsProject("Restore dialogue");
  try {
    const html = await readFile(index, "utf8");
    await writeFile(
      index,
      html.replace(' style="position:absolute;inset:0"', ""),
    );
    await edit("cut", "w3", "w7", "w11");
    const { value } = await edit("restore", "w3", "w7", "w11");
    expect(value.words.some((word) => word.cut)).toBe(false);
    expect(await track(0)).toHaveLength(4);
    expect(value.notices).toEqual([
      "footage.mp4 stays split to preserve the layout.",
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring a Script cut gives back the long pauses it took between two earlier cuts", async () => {
  const { fixture, service, edit, track } = await wordsProject("Break", "", [
    { id: "intro", text: "Intro", start: 0.1, end: 0.5 },
    { id: "one", text: "One", start: 1, end: 2 },
    { id: "two", text: "Two", start: 12, end: 13 },
    { id: "three", text: "Three", start: 26, end: 27 },
    { id: "end", text: "End", start: 28, end: 29 },
  ]);
  try {
    await edit("cut", "one", "three");
    const before = await track(0);
    await edit("cut", "two");
    expect(await track(0)).toHaveLength(2);
    await edit("restore", "two");
    expect(await track(0)).toEqual(before);
    expect(await track(1)).toEqual(before);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("cutting a word a razor splits takes all of it, whichever side holds its midpoint", async () => {
  // w5 plays 5.0 s to 5.9 s, frames 150 to 177; its midpoint is 5.45 s. A razor after the
  // midpoint, at 5.467 s, and one before it, at 5.167 s.
  for (const razor of [164, 155]) {
    const { service, fixture, commands, edit, track } = await wordsProject(
      `Razor ${razor}`,
    );
    try {
      await commands([{ type: "split", at: razor, clipIds: ["take"] }]);
      const { value } = await edit("cut", "w5");
      expect(
        value.removed.map(({ start, end }) => [start * 30, end * 30]),
      ).toEqual([[150, 177]]);
      for (const index of [0, 1])
        expect(await track(index)).toEqual([
          [0, 150, 0],
          [150, 723, 177],
        ]);
      await edit("restore", "w5");
      expect(await track(0)).toEqual([[0, 900, 0]]);
    } finally {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("cutting two words with a razor in the pause between them takes the pause too", async () => {
  // w5 ends at 5.9 s, frame 177, and w6 starts at 6 s, frame 180. Cut together with no razor,
  // they take frames 150 to 207.
  for (const razor of [178, 179]) {
    const { service, fixture, commands, edit, track } = await wordsProject(
      `Pause razor ${razor}`,
    );
    try {
      await commands([{ type: "split", at: razor, clipIds: ["take"] }]);
      const { value } = await edit("cut", "w5", "w6");
      expect(
        value.removed.map(({ start, end }) => [start * 30, end * 30]),
      ).toEqual([[150, 207]]);
      expect(await track(0)).toEqual([
        [0, 150, 0],
        [150, 693, 207],
      ]);
    } finally {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("cutting a word a cold open starts partway through takes that part from the cold open too", async () => {
  // The take plays from 2 s. Before it, a cold open plays 5.6 s to 7.6 s of the file: the end of
  // w5, whose midpoint is 5.45 s, then w6 and w7.
  const { service, fixture, edit, track } = await wordsProject(
    "Cold open",
    `<audio id="open" src="footage.mp4" data-start="0" data-duration="2" data-track-index="2" data-media-start="5.6"></audio>`,
    undefined,
    2,
  );
  try {
    const { value } = await edit("cut", "w5");
    expect(
      value.removed.map(({ start, end, also }) => [start * 30, end * 30, also]),
    ).toEqual([
      [0, 9, true],
      [210, 237, false],
    ]);
    expect(await track(2)).toEqual([[0, 51, 177]]);
    expect(await track(0)).toEqual([
      [51, 150, 0],
      [201, 723, 177],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring the take's first word gives a music bed that started with it its head back", async () => {
  const { service, fixture, project, edit, track } = await wordsProject(
    "Head",
    `<audio id="bed" src="bed.m4a" data-start="0" data-duration="30" data-track-index="2" data-media-start="0"></audio>`,
  );
  try {
    await writeFile(join(project.path, "bed.m4a"), "media");
    await edit("cut", "w0");
    expect(await track(2)).toEqual([[0, 873, 27]]);
    await edit("restore", "w0");
    expect(await track(0)).toEqual([[0, 900, 0]]);
    expect(await track(2)).toEqual([[0, 900, 0]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("Script cuts keep splitting an unlinked screen recording that plays alongside the take", async () => {
  const { service, fixture, project, edit, track } = await wordsProject(
    "Screen",
    `<video id="screen" src="screen.mp4" muted data-start="1" data-duration="17" data-track-index="2" data-media-start="0"></video><audio id="screen-sound" src="./screen.mp4" data-start="1" data-duration="17" data-track-index="3" data-media-start="0"></audio>`,
  );
  try {
    await writeFile(join(project.path, "screen.mp4"), "media");
    await edit("cut", "w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12");
    // Most of the screen recording is cut now, but what the cut took out of both still counts.
    await edit("cut", "w14");
    expect(await track(2)).toEqual([
      [30, 120, 0],
      [150, 33, 357],
      [183, 93, 417],
    ]);
    expect(await track(3)).toEqual(await track(2));
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a screen recording played partly through a link still plays alongside the take", async () => {
  const { service, fixture, project, edit, track } = await wordsProject(
    "Linked screen",
    `<video id="screen" src="screen.mp4" muted data-start="1" data-duration="8" data-track-index="2" data-media-start="0"></video><video id="screen-rest" src="link.mp4" muted data-start="9" data-duration="9" data-track-index="2" data-media-start="8"></video>`,
  );
  try {
    await writeFile(join(project.path, "screen.mp4"), "media");
    await symlink("screen.mp4", join(project.path, "link.mp4"));
    await edit("cut", "w12");
    // The cut takes w12 out of the screen too, so what follows still lines up with the take.
    expect(await track(2)).toEqual([
      [30, 240, 0],
      [270, 90, 240],
      [360, 153, 357],
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("restoring the take's first two words gives the bed its head back in any order", async () => {
  for (const order of [["w0", "w1"], ["w1", "w0"], ["w0 w1"]]) {
    const { service, fixture, project, edit, track } = await wordsProject(
      `Head ${order.join(" then ")}`,
      `<audio id="bed" src="bed.m4a" data-start="0" data-duration="30" data-track-index="2" data-media-start="0"></audio>`,
    );
    try {
      await writeFile(join(project.path, "bed.m4a"), "media");
      await edit("cut", "w0", "w1");
      expect(await track(2)).toEqual([[0, 843, 57]]);
      for (const words of order) await edit("restore", ...words.split(" "));
      expect(await track(0)).toEqual([[0, 900, 0]]);
      expect(await track(2)).toEqual([[0, 900, 0]]);
    } finally {
      await service.dispose();
      await fixture.close();
    }
  }
});

test("words that come back apart from their piece play a copy of it, with its settings", async () => {
  const { service, fixture, commands, view, edit } = await wordsProject("Copy");
  try {
    await commands([{ type: "setClip", clipId: "take-sound", volume: 0.5 }]);
    await edit("cut", "w4", "w5", "w6");
    // w4 and w6 stay cut, so w5 comes back as its own piece of the take after the one that plays w3,
    // with the pauses a cut of w4 and of w6 alone would leave.
    const { value } = await edit("restore", "w5");
    expect(value.words.map(({ cut }) => cut).slice(3, 8)).toEqual([
      false,
      true,
      false,
      true,
      false,
    ]);
    const sound = (await view()).clips
      .filter((clip) => clip.track === 1)
      .toSorted((a, b) => a.start - b.start);
    expect(
      sound.map(({ start, duration, mediaStart }) => [
        start,
        duration,
        mediaStart,
      ]),
    ).toEqual([
      [0, 120, 0],
      [120, 33, 4.9],
      [153, 693, 6.9],
    ]);
    expect(sound.map(({ volume }) => volume)).toEqual([0.5, 0.5, 0.5]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("Script refuses a locked track, a clip styled by its place, and a ramp it would lengthen", async () => {
  const { service, fixture, index, commands, edit } =
    await wordsProject("Refusals");
  try {
    await commands([{ type: "setTrack", index: 0, locked: true }]);
    await expect(edit("cut", "w3")).rejects.toThrow(
      "is locked, or has auto-select and sync lock off",
    );
    await commands([{ type: "setTrack", index: 0, locked: false }]);
    // A rule for the take's place beside other elements would not reach a piece split off it.
    const html = await readFile(index, "utf8");
    const styled = html.replace(
      "<head>",
      "<head><style>#take:first-child{opacity:0.9}</style>",
    );
    await writeFile(index, styled);
    await expect(edit("cut", "w3")).rejects.toThrow(/footage\.mp4/);
    expect(await readFile(index, "utf8")).toBe(styled);
    await writeFile(index, html);
    // w4 stays cut, so w3 can only come back from the piece before it.
    await edit("cut", "w3", "w4");
    // A ramp that slows the piece before the cut, so it still stops short of w3.
    await commands([
      {
        type: "setSpeed",
        clipId: "take",
        points: [
          { frame: 0, speed: 1 },
          { frame: 60, speed: 0.5 },
        ],
      },
    ]);
    await expect(edit("restore", "w3")).rejects.toThrow("has a speed ramp");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a clip styled by its place takes a Script cut at its head, and one inside it once only its id is styled", async () => {
  const { service, fixture, index, edit, track } =
    await wordsProject("Styled head");
  try {
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "<head>",
        "<head><style>#take:first-child{opacity:0.9}</style>",
      ),
    );
    await edit("cut", "w0");
    expect(await track(0)).toEqual([[0, 873, 27]]);
    await expect(edit("cut", "w5")).rejects.toThrow(/footage\.mp4/);
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(":first-child", ""),
    );
    await edit("cut", "w5");
    expect(await track(0)).toHaveLength(2);
    expect(await readFile(index, "utf8")).toMatch(
      /#take,\s*#take-[\w-]+\{opacity:0\.9\}/,
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a word whose midpoint sits a hair before a razor plays in the piece before it, by exact source time", async () => {
  // The midpoint reads 0.03333333333333333 s, short of the razor at 1/30 s, though the two are one float.
  const { service, fixture, commands, edit, track } = await wordsProject(
    "Midpoint at razor",
    "",
    [
      { id: "w0", text: "edge", start: 0, end: 2 / 30 },
      { id: "w1", text: "kept", start: 1, end: 1.9 },
    ],
  );
  try {
    await commands([{ type: "split", at: 1, clipIds: ["take"] }]);
    const { value } = await edit("restore");
    expect(value.words[0]!.timelineStart).toBe(0);
    // The cut takes the frame after the razor too, so none of the word plays.
    await edit("cut", "w0");
    expect(await track(0)).toEqual([[0, 898, 2]]);
    expect(await track(1)).toEqual([[0, 898, 2]]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a repeated word that plays exactly when the word before it does shows there, though floats put it a hair before", async () => {
  // The copy plays 0.19 s of the file at 0.1 s, so wB's midpoint (0.205 s) plays at 0.115 s, where
  // the take plays wA's. Worked in floats, the copy's time reads 0.11499999999999999.
  const { service, fixture, project } = await wordsProject(
    "Tie",
    '<audio id="copy" src="footage.mp4" data-start="0.1" data-duration="1" data-track-index="2" data-media-start="0.19"></audio>',
    [
      { id: "wA", text: "first", start: 0.114, end: 0.116 },
      { id: "wB", text: "second", start: 0.204, end: 0.206 },
    ],
  );
  try {
    const [, wB] = (await service.list(project)).transcripts[0]!.words;
    expect(wB!.timelineStart).toBe(0.114);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a Script cut of a thousand separate stretches is one edit, and one past the range limit is refused", async () => {
  const words = Array.from({ length: 20_002 }, (_, i) => ({
    id: `w${i}`,
    text: "word",
    start: i / 2,
    end: i / 2 + 0.4,
  }));
  const { fixture, service, project, index, lanes } = await offsetProject(
    "Every other word",
    `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="10001"><audio id="take" src="footage.mp4" data-start="0" data-duration="10001" data-track-index="0" data-media-start="0"></audio></main></body></html>`,
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words,
    });
    const before = await readFile(index, "utf8");
    const odd = words.filter((_, i) => i % 2).map(({ id }) => id);
    await expect(
      service.cutWords(project, transcript.id, {
        action: "cut",
        wordIds: odd,
      }),
    ).rejects.toThrow(
      "Cutting these words takes 10001 separate cuts, and one Script edit makes at most 10000. Select fewer words at once.",
    );
    expect(await readFile(index, "utf8")).toBe(before);

    const reply = await fixture.request(
      `/projects/${project.id}/transcripts/${transcript.id}/cuts`,
      "POST",
      {
        action: "cut",
        wordIds: odd.slice(0, 1001),
        expectedWordsVersion: transcript.wordsVersion,
        positionsOnly: "runs",
      },
    );
    const edited = transcriptChangesSchema(transcript).parse(
      await reply.json(),
    );
    const current = (await service.list(project)).transcripts[0]!;
    expect(edited.words).toEqual(current.words);
    expect(edited.clips).toEqual(current.clips);
    const cut = await readFile(index, "utf8");
    expect((await lanes()).sound).toHaveLength(1002);
    const history = (step: "undo" | "redo") =>
      fixture.request(`/projects/${project.id}/history/${step}`, "POST");
    expect((await history("undo")).status).toBe(200);
    expect(await readFile(index, "utf8")).toBe(before);
    expect((await history("redo")).status).toBe(200);
    expect(await readFile(index, "utf8")).toBe(cut);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a project Script cut before cuts went through the timeline still lists and cuts", async () => {
  const { service, fixture, project, index, edit } =
    await wordsProject("Older project");
  try {
    // An older Script cut left a stored list of cut words, the clip it was of, and an empty
    // marker of the take.
    const path = join(project.path, "cutroom.json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    Object.assign(stored.transcripts[0], {
      cutWordIds: ["w2"],
      elementId: "take",
      original: {
        html: '<video id="take" src="take.mp4"></video>',
        start: 0,
        duration: 30,
        mediaStart: 0,
        playbackRate: 1,
        partners: [{ id: "take-sound" }],
      },
    });
    await writeFile(path, JSON.stringify(stored));
    await writeFile(
      index,
      (await readFile(index, "utf8")).replace(
        "</main>",
        '<template data-cutroom-anchor="old"></template></main>',
      ),
    );
    const [view] = (await service.list(project)).transcripts;
    expect(view!.words.filter(({ cut }) => cut)).toEqual([]);
    const { value } = await edit("cut", "w2");
    expect(value.words.filter(({ cut }) => cut).map(({ id }) => id)).toEqual([
      "w2",
    ]);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a Script cut moves B-roll and titles on sync-locked tracks and shortens a spanning bed", async () => {
  const duration = (900 * 1001) / 30000;
  const { fixture, service, project, index, commands } = await offsetProject(
    "Script with B-roll",
    offsetTake().replace(
      "</main>",
      `<video id="broll" class="clip" src="footage.mp4" muted data-start="10.010" data-duration="3.003" data-track-index="2" data-media-start="0"></video><div id="title" class="clip" data-start="12.012" data-duration="2.002" data-track-index="3">Title</div><audio id="bed" src="music.mp4" data-start="0" data-duration="${duration}" data-track-index="4" data-media-start="0"></audio><div id="note" class="clip" data-start="12.012" data-duration="2.002" data-track-index="5">Note</div></main>`,
    ),
  );
  try {
    makeCutaway(join(project.path, "music.mp4"));
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: srtWords,
    });
    const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
      service.cutWords(project, transcript.id, { action, wordIds });
    await commands([
      { type: "setTrack", index: 5, autoSelect: false, syncLock: false },
    ]);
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
        take: at("[id^=take]"),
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
    expect(cut.bed).toEqual([[0, 900 - removed, 0]]);
    // A range delete leaves the note's track alone, so it stays where it was.
    expect(cut.note).toEqual(before.note);
    expect(cut.root).toBe(900 - removed);

    await edit("restore", "w10");
    const restored = await read();
    expect(restored.broll).toEqual(before.broll);
    expect(restored.title).toEqual(before.title);
    expect(restored.bed).toEqual(before.bed);

    // A clip that lies wholly inside the cut words goes with them, as in a range delete, and the
    // cut says so.
    await commands([
      {
        type: "insert",
        track: 6,
        at: 377,
        clip: { kind: "title", id: "cutaway", text: "Cutaway", duration: 6 },
      },
    ]);
    const { label } = await edit("cut", "w30");
    expect(label).toContain("V5 in 1 place");
    expect(await readFile(index, "utf8")).not.toContain("Cutaway");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a Script cut keeps a ducked bed continuous and moves its volume points with the words", async () => {
  // B-roll after the cut, B-roll and its linked sound across it, a title, a ducked bed, a clip on a
  // locked track and one on a track with sync lock off.
  const extra = `<video id="broll" src="broll.mp4" muted data-start="15" data-duration="3" data-track-index="2" data-media-start="2"></video><video id="span" src="broll.mp4" muted data-start="8" data-duration="6" data-track-index="3" data-media-start="1" data-link="lk-9"></video><audio id="span-sound" src="broll.mp4" data-start="8" data-duration="6" data-track-index="7" data-media-start="1" data-link="lk-9"></audio><div id="title" class="clip" data-start="20" data-duration="2" data-track-index="4">Title</div><audio id="bed" src="broll.mp4" data-start="0" data-duration="30" data-track-index="5" data-media-start="0"></audio><div id="locked" class="clip" data-start="18" data-duration="2" data-track-index="6">Locked</div><div id="free" class="clip" data-start="22" data-duration="2" data-track-index="8">Free</div>`;
  const script = await wordsProject("Script", extra);
  const shiftX = await wordsProject("Shift+X", extra);
  try {
    makeCutaway(join(script.project.path, "broll.mp4"));
    for (const { commands } of [script, shiftX])
      await commands([
        {
          type: "setClip",
          clipId: "bed",
          automation: {
            volume: [
              { frame: 0, gain: 1 },
              { frame: 290, gain: 0.3 },
              { frame: 600, gain: 0.3 },
              { frame: 610, gain: 1 },
            ],
          },
        },
        { type: "setTrack", index: 6, locked: true },
        { type: "setTrack", index: 8, autoSelect: false, syncLock: false },
      ]);
    const others = async (project: typeof script) =>
      (await project.view()).clips
        .filter((clip) => clip.track >= 2)
        .toSorted((a, b) => a.track - b.track || a.start - b.start);
    const original = await others(script);
    const cut = await script.edit("cut", "w10", "w11");
    expect(cut.label).toBe(
      "Cut script words, also shortened 1 clip on V3, 1 clip on A2, 1 clip on A3",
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
    expect(await script.track(0)).toEqual(await shiftX.track(0));
    expect(await script.track(5)).toEqual([[0, 843, 0]]);
    expect(await shiftX.track(5)).toHaveLength(2);
    const bed = (await others(script)).find(({ id }) => id === "bed")!;
    expect(
      volumePoints(bed.automation, { num: 30, den: 1 })?.map(
        ({ frame }) => frame,
      ),
    ).toEqual([0, 290, 543, 553]);
    // Review marks the clips the cut changed, not the B-roll and title it only moved.
    expect([...(cut.review.shifted?.keys() ?? [])]).toEqual(
      expect.arrayContaining(["broll", "title"]),
    );
    expect(cut.review.shifted?.has("bed")).toBe(false);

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

test("a Script cut reports only outside changes, even if track settings changed between reads", async () => {
  const { service, fixture, project, index, commands } = await wordsProject(
    "Ripple attribution",
    '<div id="fixed" class="clip" data-start="20" data-duration="2" data-track-index="2">Fixed</div>' +
      '<div id="title" class="clip" data-start="22" data-duration="2" data-track-index="3">Title</div>',
  );
  const base = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await fixture.request(`${base}/timeline`)).json(),
    );
  try {
    const before = await read();
    await commands([
      { type: "setTrack", index: 2, autoSelect: false, syncLock: false },
    ]);
    const [transcript] = (await service.list(project)).transcripts;
    const response = await fixture.request(
      `${base}/transcripts/${transcript!.id}/cuts`,
      "POST",
      {
        action: "cut",
        wordIds: ["w5"],
      },
    );
    expect(response.ok).toBe(true);
    const cut = await read();
    const details = await fixture.review.entryChanges(
      project,
      cut.composition,
      new Set(cut.reviewEntries),
      true,
    );
    expect(outsideChanges(before, { ...cut, ...details }).timelineChanged).toBe(
      false,
    );
    const html = await readFile(index, "utf8");
    await writeFile(
      index,
      html
        .replace(">Title<", ">Credits<")
        .replace('data-start="20"', 'data-start="19.1"'),
    );
    const change = outsideChanges(before, { ...(await read()), ...details });
    expect(change.changes).toEqual(
      new Map([
        ["title", "updated"],
        ["fixed", "moved"],
      ]),
    );
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("a Script restore reports only outside changes, not the clips it moves along", async () => {
  const { service, fixture, project, index } = await wordsProject(
    "Restore attribution",
    '<div id="title" class="clip" data-start="22" data-duration="2" data-track-index="2">Title</div>',
  );
  const base = `/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await fixture.request(`${base}/timeline`)).json(),
    );
  const [transcript] = (await service.list(project)).transcripts;
  const script = async (action: "cut" | "restore", ...wordIds: string[]) => {
    const response = await fixture.request(
      `${base}/transcripts/${transcript!.id}/cuts`,
      "POST",
      { action, wordIds },
    );
    expect(response.ok).toBe(true);
  };
  try {
    await script("cut", "w3");
    await script("cut", "w5");
    const before = await read();
    await script("restore", "w3");
    await script("restore", "w5");
    const restored = await read();
    const start = ({ timeline }: typeof before) =>
      timeline.clips.find(({ id }) => id === "title")!.start;
    expect(start(restored)).toBeGreaterThan(start(before));
    const added = restored.reviewEntries!.filter(
      (id) => !before.reviewEntries!.includes(id),
    );
    const details = await fixture.review.entryChanges(
      project,
      restored.composition,
      new Set(added),
      true,
    );
    expect(
      outsideChanges(before, { ...restored, ...details }).timelineChanged,
    ).toBe(false);
    // A long history drops the owner's older entries and keeps an agent's unreviewed ones.
    expect(
      outsideChanges(
        {
          ...before,
          reviewEntries: ["agent", "dropped", ...before.reviewEntries!],
        },
        {
          ...restored,
          ...details,
          reviewEntries: ["agent", ...restored.reviewEntries!],
        },
      ).timelineChanged,
    ).toBe(false);
    const html = await readFile(index, "utf8");
    await writeFile(index, html.replace('data-start="22"', 'data-start="21"'));
    const change = outsideChanges(before, { ...(await read()), ...details });
    expect(change.changes).toEqual(new Map([["title", "moved"]]));
  } finally {
    await service.dispose();
    await fixture.close();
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
    expect(summary).toBe("Cut script words, also shortened 1 clip on A2");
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

test("Script cuts shorten a spanning shot and bed without splicing them, and Restore gives their tails back", async () => {
  const { service, fixture, project, edit, track, view } = await wordsProject(
    "Continuous cutaways",
    `<audio id="bed" src="cutaway.mp4" data-start="0" data-duration="30" data-track-index="2" data-media-start="0" data-fade-out="0.5"></audio><video id="shot" src="cutaway.mp4" muted data-start="4" data-duration="10" data-track-index="3" data-media-start="1"></video>`,
  );
  try {
    makeCutaway(join(project.path, "cutaway.mp4"));
    const before = await view();
    await edit("cut", "w5");
    const { label } = await edit("cut", "w10");
    expect(await track(2)).toEqual([[0, 846, 0]]);
    expect(await track(3)).toEqual([[120, 246, 30]]);
    expect((await view()).clips.find(({ id }) => id === "bed")?.fadeOut).toBe(
      15,
    );
    expect(label).toContain("also shortened");
    await edit("restore", "w5");
    await edit("restore", "w10");
    expect(await track(2)).toEqual([[0, 900, 0]]);
    expect(await track(3)).toEqual([[120, 300, 30]]);
    expect((await view()).clips).toEqual(before.clips);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

// Three linked pieces of one take, each 3.125 s with 0.625 s of the file left out between them,
// words every 0.5431 s, and a bed, B-roll and a title the cuts move. The title starts inside w16
// and ends inside w18.
async function piecesProject(name: string) {
  const pieces = [0, 1, 2]
    .map(
      (k) =>
        `<video id="v${k}" src="footage.mp4" muted style="position:absolute;inset:0" data-start="${k * 3.125}" data-duration="3.125" data-track-index="0" data-media-start="${k * 3.75}" data-link="lk-${k}"></video><audio id="a${k}" src="footage.mp4" data-start="${k * 3.125}" data-duration="3.125" data-track-index="1" data-media-start="${k * 3.75}" data-link="lk-${k}"></audio>`,
    )
    .join("");
  const { fixture, service, project, index } = await offsetProject(
    name,
    `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="9.375">${pieces}<video id="broll" src="broll.mp4" muted style="position:absolute;inset:0" data-start="8" data-duration="1" data-track-index="2" data-media-start="0"></video><div id="title" class="clip" data-start="7.7" data-duration="1.1" data-track-index="3">Title</div><audio id="bed" src="broll.mp4" data-start="0" data-duration="9.375" data-track-index="4" data-media-start="0"></audio></main></body></html>`,
  );
  makeCutaway(join(project.path, "broll.mp4"));
  const transcript = await service.importTranscript(project, {
    sourceFile: "index.html",
    mediaPath: "footage.mp4",
    language: "en",
    words: Array.from({ length: 20 }, (_, i) => ({
      id: `w${i}`,
      text: "word",
      start: Number((0.137 + i * 0.5431).toFixed(3)),
      end: Number((0.467 + i * 0.5431).toFixed(3)),
    })),
  });
  const edit = (action: "cut" | "restore", ...wordIds: string[]) =>
    service.cutWords(project, transcript.id, { action, wordIds });
  const timeline = async () => {
    const { clips, duration } = TimelineViewSchema.parse(
      await (await fixture.request(`/projects/${project.id}/timeline`)).json(),
    ).timeline;
    return { clips, duration };
  };
  return { fixture, service, project, index, edit, timeline };
}

test("cutting and restoring a word gives back the timeline exactly, beside the editor's cuts and Script's own", async () => {
  const { fixture, service, project, index, edit, timeline } =
    await piecesProject("Round trip");
  try {
    const html = await readFile(index, "utf8");
    const original = await timeline();
    // w9 is mid-piece; w7 and w14 each start a piece, with the editor's lead-in before them; the
    // editor's cuts run through w5 and w19, and w19 ends the timeline, so its cut trims the bed's
    // tail; cutting w16 trims the title's head.
    for (const words of [["w9"], ["w7"], ["w14"], ["w5"], ["w19"], ["w16"]]) {
      await writeFile(index, html);
      await edit("cut", ...words);
      await edit("restore", ...words);
      expect(await timeline(), words.join()).toEqual(original);
    }
    // Undoing the restore of a word the editor's cut ran through, it restores exactly again.
    await writeFile(index, html);
    await edit("cut", "w5");
    const cut = await timeline();
    await edit("restore", "w5");
    const undo = await fixture.request(
      `/projects/${project.id}/history/undo`,
      "POST",
    );
    expect(undo.status).toBe(200);
    expect(await timeline()).toEqual(cut);
    await edit("restore", "w5");
    expect(await timeline()).toEqual(original);
    // One cut through both of the title's edges notes both.
    await writeFile(index, html);
    await edit("cut", "w16", "w18");
    await edit("restore", "w16", "w18");
    expect(await timeline()).toEqual(original);
    // A clip changed since the cut comes back by the timeline alone.
    const commands = async (list: unknown[]) => {
      const { revision } = TimelineViewSchema.parse(
        await (
          await fixture.request(`/projects/${project.id}/timeline`)
        ).json(),
      );
      const response = await fixture.request(
        `/projects/${project.id}/commands`,
        "POST",
        { expectedRevision: revision, commands: list },
      );
      expect(response.status).toBe(200);
    };
    await writeFile(index, html);
    await edit("cut", "w16");
    await commands([{ type: "trim", clipId: "title", edge: "end", to: 260 }]);
    const { value } = await edit("restore", "w16");
    expect(value.words.find(({ id }) => id === "w16")?.cut).toBe(false);
    expect((await timeline()).duration).toBe(original.duration);
    // So does a piece slowed since, even when it is trimmed back to the length the cut left. The
    // third piece starts inside w14 here, so cutting w14 notes that piece's head.
    await writeFile(index, html);
    const third = (await timeline()).clips.find(({ id }) => id === "a2")!;
    await commands([
      { type: "trim", clipId: "a2", edge: "start", to: third.start + 8 },
    ]);
    await edit("cut", "w14");
    const piece = (await timeline()).clips.find(({ id }) => id === "a2")!;
    await commands([{ type: "setSpeed", clipId: "a2", speed: 0.5 }]);
    await commands([
      {
        type: "trim",
        clipId: "a2",
        edge: "end",
        to: piece.start + piece.duration,
      },
    ]);
    const slowed = await edit("restore", "w14");
    expect(slowed.value.words.find(({ id }) => id === "w14")?.cut).toBe(false);
    // Cut one at a time, the second cut takes the pause between them, and restoring it puts it back.
    await writeFile(index, html);
    await edit("cut", "w9");
    const one = await timeline();
    await edit("cut", "w10");
    await edit("restore", "w10");
    expect(await timeline()).toEqual(one);
    await edit("restore", "w9");
    expect(await timeline()).toEqual(original);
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

test("words cut over several goes until none of the take is left come back where they were, with no gap in the music or B-roll", async () => {
  // The take plays from 4 s to 34 s between two other shots, under music, with B-roll across it.
  const { service, fixture, project, commands, view, edit } =
    await wordsProject(
      "Emptied take",
      '<video id="opening" src="broll.mp4" muted data-start="0" data-duration="4" data-track-index="0" data-media-start="1"></video><video id="closing" src="broll.mp4" muted data-start="34" data-duration="4" data-track-index="0" data-media-start="9"></video><audio id="bed" src="bed.m4a" data-start="0" data-duration="38" data-track-index="5" data-media-start="0"></audio><video id="broll" src="broll.mp4" muted data-start="2" data-duration="34" data-track-index="2" data-media-start="0"></video>',
      Array.from({ length: 30 }, (_, i) => ({
        id: `w${i}`,
        text: "word",
        start: i,
        end: i < 29 ? i + 0.9 : 30,
      })),
      4,
    );
  try {
    for (const file of ["broll.mp4", "bed.m4a"])
      execFileSync("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=30"],
        ...["-f", "lavfi", "-i", "sine", "-t", "60"],
        ...(file === "bed.m4a" ? ["-vn"] : ["-c:v", "libx264"]),
        join(project.path, file),
      ]);
    await commands([
      { type: "setClip", clipId: "take", scale: 1.2, opacity: 0.9 },
      { type: "setClip", clipId: "take-sound", volume: 0.5 },
    ]);
    const settled = async () =>
      (await view()).clips
        .map(({ id: _, link, ...clip }) => ({ ...clip, linked: !!link }))
        .toSorted((a, b) => a.track - b.track || a.start - b.start);
    const original = await settled();
    const all = Array.from({ length: 30 }, (_, i) => `w${i}`);
    await edit("cut", ...all.slice(10, 20));
    await edit("cut", ...all.slice(0, 10));
    await edit("cut", ...all.slice(20));
    const played = (await view()).clips.map(({ src }) => src);
    expect(played).not.toContain("footage.mp4");

    const some = await edit("restore", "w12", "w13");
    expect(
      some.value.words.flatMap(({ id, cut }) => (cut ? [] : [id])),
    ).toEqual(["w12", "w13"]);
    const lane = async (track: number) =>
      (await view()).clips
        .filter((clip) => clip.track === track)
        .toSorted((a, b) => a.start - b.start);
    const [opening, ...rest] = await lane(0);
    const closing = rest.pop()!;
    expect([opening!.src, closing.src]).toEqual(["broll.mp4", "broll.mp4"]);
    expect(rest.map(({ src }) => src)).toEqual(["footage.mp4"]);
    expect(rest[0]!.start).toBe(opening!.duration);
    expect(closing.start).toBe(rest[0]!.start + rest[0]!.duration);
    expect(rest[0]).toMatchObject({ scaleX: 1.2, opacity: 0.9 });
    const sound = (await lane(1))[0]!;
    expect(sound).toMatchObject({
      start: rest[0]!.start,
      duration: rest[0]!.duration,
      mediaStart: rest[0]!.mediaStart,
      link: rest[0]!.link,
      volume: 0.5,
    });
    expect(await lane(5)).toHaveLength(1);
    const broll = await lane(2);
    broll.slice(1).forEach((clip, index) => {
      const before = broll[index]!;
      expect(clip.start).toBe(before.start + before.duration);
    });

    await edit("restore", ...all);
    expect(await settled()).toEqual(original);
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

test("words cut in Script stay cut when B-roll over them gets longer, until Script restores them", async () => {
  const { service, fixture, project, commands, view, edit, track } =
    await wordsProject(
      "B-roll over a cut",
      `<video id="roll" src="broll.mp4" muted data-start="8" data-duration="2" data-track-index="2" data-media-start="2"></video>`,
    );
  const end = (to: number) =>
    commands([{ type: "trim", clipId: "roll", edge: "end", to, ripple: true }]);
  try {
    await writeFile(join(project.path, "broll.mp4"), "media");
    await edit("cut", "w10", "w11");
    const cut = [
      [0, 300, 0],
      [300, 543, 357],
    ];
    expect(await track(0)).toEqual(cut);
    expect((await view()).cutWords).toEqual({ "footage.mp4": [[10, 11.9]] });

    // What a trim takes is saved with the project, so a later one can give it back.
    await end(270);
    expect((await view()).takenByRipple).toEqual({ "footage.mp4": [[9, 10]] });
    await end(300);
    expect(await track(0)).toEqual(cut);
    expect((await view()).takenByRipple).toBeUndefined();

    await end(345);
    expect(await track(1)).toEqual([
      [0, 300, 0],
      [345, 543, 357],
    ]);
    await edit("restore", "w10", "w11");
    expect((await track(1))[0]).toEqual([0, 357, 0]);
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

test("tighten reaches every pause when a passage plays before the words ahead of it", async () => {
  const piece = (id: string, start: number, mediaStart: number) =>
    `<video id="${id}" src="footage.mp4" muted data-start="${start}" data-duration="15" data-track-index="0" data-media-start="${mediaStart}" data-link="lk-${id}"></video><audio id="${id}-sound" src="footage.mp4" data-start="${start}" data-duration="15" data-track-index="1" data-media-start="${mediaStart}" data-link="lk-${id}"></audio>`;
  // The take's second half plays first, so its words come later in the script than they play.
  const { fixture, service, project } = await offsetProject(
    "Moved passage",
    `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="30">${piece("late", 0, 15)}${piece("early", 15, 0)}</main></body></html>`,
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: Array.from({ length: 20 }, (_, i) => ({
        id: `w${i}`,
        text: "word",
        start: i * 1.5,
        end: i * 1.5 + 0.9,
      })),
    });
    const tighten = () =>
      service.cutWords(project, transcript.id, {
        action: "tighten",
        leave: 0.25,
        wordIds: undefined,
      });
    // Nine pauses in each half; the two halves meet with no pause between w9 and w10.
    expect((await tighten()).value.removed).toHaveLength(18);
    expect((await tighten()).value.removed).toHaveLength(0);
  } finally {
    await service.dispose();
    await fixture.close();
  }
});

test("tighten refuses a take on a locked track rather than cutting only the music under it", async () => {
  const { fixture, service, project, commands } = await offsetProject(
    "Locked voice",
    '<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="10"><audio id="voice" src="footage.mp4" data-start="0" data-duration="10" data-track-index="0" data-media-start="0"></audio><audio id="bed" src="bed.m4a" data-start="0" data-duration="10" data-track-index="1" data-media-start="0"></audio></main></body></html>',
  );
  try {
    const transcript = await service.importTranscript(project, {
      sourceFile: "index.html",
      mediaPath: "footage.mp4",
      language: "en",
      words: [
        { id: "a", text: "a", start: 0, end: 1 },
        { id: "b", text: "b", start: 2, end: 3 },
      ],
    });
    await writeFile(join(project.path, "bed.m4a"), "media");
    await commands([{ type: "setTrack", index: 0, locked: true }]);
    await expect(
      service.cutWords(project, transcript.id, {
        action: "tighten",
        leave: 0.25,
        wordIds: undefined,
      }),
    ).rejects.toThrow("is locked, or has auto-select and sync lock off");
  } finally {
    await service.dispose();
    await fixture.close();
  }
});
