import { posix } from "node:path";
import { Hono } from "hono";
import type { FileMutationInput } from "@hyperframes/studio-server";
import { HttpError } from "../../shared/errors";
import {
  CAPTION_WORD_TRANSFORM_DEFAULTS,
  CaptionsEditSchema,
  CaptionsRangeSchema,
  SubtitleFormatSchema,
  SubtitleImportSchema,
  handEditsText,
  captionText,
  replaceBareWord,
} from "../../shared/captions";
import type {
  CaptionStyle,
  Captions,
  CaptionsEdit,
  CaptionsFiles,
  CaptionsRange,
  CaptionsView,
} from "../../shared/captions";
import { TranscriptImportSchema } from "../../shared/project";
import type { Project, Transcript } from "../../shared/project";
import { AGENT_HEADER } from "../../shared/review";
import { sourceUrl } from "../../shared/media";
import { toSeconds } from "../../shared/timeline/apply";
import { projectMutationGuard } from "../projects/authorization";
import { projectWritePath } from "../projects/path";
import type { ReviewService } from "../projects/review";
import { historyWho, parseInput } from "../projects/routes";
import { isMissing, readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { transcriptView } from "../transcript/cuts";
import { playedTranscript } from "../transcript/played";
import { compositionFonts, readTimeline } from "../timeline/read";
import { undeclaredFontReason } from "../timeline/titles";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import type { TranscriptService } from "../transcript/service";
import type { createTimelineRoutes } from "../timeline/routes";
import { setElementAttributes } from "../timeline/composition";
import { captionLayout, renderCaptions } from "./captions";
import {
  CAPTIONS_TRACK_KIND,
  captionEdits,
  captionsView,
  captionsChange,
  captionsFrame,
  followTranscript,
  layoutCaptions,
  lineStarts,
  placedCaptions,
  createCaptionsFile,
  endOfCaptions,
  transcriptCues,
} from "./project";
import type { PlacedCaptions } from "./project";
import { cueWords, formatSubtitles, parseSubtitles } from "./subtitles";

const LABELS: Record<CaptionsEdit["action"], string> = {
  generate: "Add captions",
  layout: "Change caption layout",
  style: "Restyle captions",
  font: "Change caption font",
  word: "Edit a caption word",
  words: "Edit caption words",
  transform: "Transform caption words",
};

function changedLayout(
  captions: Captions,
  input: Extract<CaptionsEdit, { action: "layout" }>,
) {
  const previous = captions.layout ?? {};
  const {
    bottom = previous.bottom,
    fontSize = previous.fontSize,
    hold = previous.hold,
    textColor = previous.textColor,
    highlightColor = previous.highlightColor,
    wordsPerLine = previous.wordsPerLine,
  } = input;
  let lines = previous.lines;
  if (input.lines === null) lines = undefined;
  else if (input.lines) {
    const chosen = new Set(lines?.flat());
    const current = new Set(
      captions.groups.map(({ words }) => words.map(({ id }) => id).join("\n")),
    );
    const changed = new Set(
      input.lines.filter((ids) => !current.has(ids.join("\n"))),
    );
    const moved = new Set([...changed].flat());
    const retained = new Set(input.lines.flat());
    const hidden =
      lines?.filter((ids) => ids.every((id) => !retained.has(id))) ?? [];
    // Words that play twice, as a quote the video opens on does, break where they last changed.
    lines = input.lines
      .filter(
        (ids) =>
          changed.has(ids) ||
          (chosen.has(ids[0]!) && !ids.some((id) => moved.has(id))),
      )
      .concat(hidden);
  }
  return {
    bottom: bottom ?? undefined,
    fontSize: fontSize ?? undefined,
    hold,
    lines,
    textColor: textColor ?? undefined,
    highlightColor: highlightColor ?? undefined,
    wordsPerLine: wordsPerLine ?? undefined,
  };
}

/** The captions' whole list of lines, with `sent` in place of the lines its words were on. */
function withLines(current: string[][], sent: string[][]) {
  const words = sent.flat();
  const all = current.flat();
  const from = all.indexOf(words[0]!);
  const to = from + words.length;
  if (from < 0 || !Bun.deepEquals(all.slice(from, to), words))
    throw new HttpError(
      422,
      "Keep every caption word in its original order: lines must hold each word ID between the first and the last you send, as captions_list gives them.",
    );
  const index = new Map(all.map((id, at) => [id, at]));
  const keep = (kept: (at: number) => boolean) =>
    current
      .map((line) => line.filter((id) => kept(index.get(id)!)))
      .filter((line) => line.length);
  return [...keep((at) => at < from), ...sent, ...keep((at) => at >= to)];
}

function requireWords(transcript: Transcript, wordIds: readonly string[]) {
  const known = new Set(transcript.words.map(({ id }) => id));
  const unknown = wordIds.find((id) => !known.has(id));
  if (unknown !== undefined)
    throw new HttpError(404, `No transcript word has ID ${unknown}.`);
}

/** The new caption text of each word an edit corrects, by word id. */
function correctedTexts(
  input: Extract<CaptionsEdit, { action: "word" | "words" }>,
  captions: Captions,
  transcript: Transcript,
) {
  const shown = captionEdits(captions, transcript);
  if (input.action === "word") {
    if (
      shown.get(input.wordId) !== "" &&
      !captions.groups.some(({ words }) =>
        words.some((word) => word.id === input.wordId),
      )
    )
      throw new HttpError(
        404,
        "That word is not in the captions. It may be cut.",
      );
    return new Map([[input.wordId, input.text]]);
  }
  requireWords(transcript, input.wordIds.flat());
  const spoken = new Map(
    transcript.words.map(({ id, text }, index) => [id, { text, index }]),
  );
  return new Map(
    input.wordIds.flatMap((entry) => {
      const ids = [entry].flat();
      const first = spoken.get(ids[0]!)!.index;
      if (ids.some((id, at) => spoken.get(id)!.index !== first + at))
        throw new HttpError(
          422,
          `The words in [${ids.join(", ")}] must be one run of neighbouring transcript words, in order.`,
        );
      const phrase = captionText(
        ids.map((id) => shown.get(id) ?? spoken.get(id)!.text).join(" "),
      );
      const words = replaceBareWord(phrase, input.text).split(" ");
      return ids.map(
        (id, index) =>
          [
            id,
            (index < ids.length - 1
              ? words.slice(index, index + 1)
              : words.slice(index)
            ).join(" "),
          ] as const,
      );
    }),
  );
}

export function createCaptionRoutes(
  store: ProjectStore,
  reviews: ReviewService,
  transcripts: TranscriptService,
  editInWindow: ReturnType<typeof createTimelineRoutes>["editInWindow"],
) {
  const transcriptOf = async (project: Project, id: string) => {
    const transcript = (await store.document(project)).transcripts.find(
      (item) => item.id === id,
    );
    if (!transcript) throw new HttpError(404, "Transcript not found.");
    return transcript;
  };

  /** A composition's track settings, so captions read its timeline as the editor does. */
  const trackSettings = async (project: Project, sourceFile: string) =>
    (await store.document(project)).timelines[sourceFile] ??
    emptyTimelineSettings();
  const played = async (project: Project, sourceFile: string, html: string) =>
    (
      await readTimeline(
        project,
        sourceFile,
        html,
        await trackSettings(project, sourceFile),
      )
    ).parsed;

  /** A transcript's captions as placed in its composition, or null when it has none. */
  const viewOf = async (
    project: Project,
    transcript: Transcript,
    range?: CaptionsRange,
  ) => {
    const { content } = await readSource(project, transcript.sourceFile);
    const parsed = await played(project, transcript.sourceFile, content);
    const [placed, ...pieces] = (
      await placedCaptions(project, transcript.sourceFile, parsed, false, [
        transcript,
      ])
    ).filter((item) => item.captions.transcriptId === transcript.id);
    if (!placed) return null;
    return captionsView(
      [placed, ...pieces],
      await playedTranscript(project, transcript, parsed.timeline.clips),
      transcript.sourceFile,
      parsed,
      range,
    );
  };

  /** New captions: a file, and a clip on the Captions track, or a new one above every other. */
  const add = async (
    project: Project,
    transcript: Transcript,
    html: string,
    style: CaptionStyle,
    agent: boolean,
  ) => {
    const { sourceFile } = transcript;
    const parsed = await played(project, sourceFile, html);
    const { timeline } = parsed;
    const composition = {
      fps: timeline.fps,
      ...captionsFrame(parsed, timeline),
    };
    const captioned = await placedCaptions(project, sourceFile, parsed);
    const layout = layoutCaptions(
      transcriptView(
        await playedTranscript(project, transcript, timeline.clips),
        timeline,
      ),
      style,
      new Map(),
      composition,
    );
    const placement = layout.placement;
    if (!placement)
      throw new HttpError(
        422,
        "None of this transcript's words are on the timeline.",
      );
    const duration = placement.durationFrames;
    const { file } = await createCaptionsFile(
      store,
      project,
      sourceFile,
      (id) =>
        renderCaptions(
          layout.captions,
          { id, width: composition.width, height: composition.height },
          toSeconds(duration, composition.fps),
          html,
        ),
    );
    const src = sourceUrl(sourceFile, file);
    const result = await editInWindow(
      project,
      sourceFile,
      (timeline) => {
        const insert = (track: number, end: number) =>
          ({
            type: "insert",
            track,
            at: placement.startFrame,
            clip: {
              kind: "composition",
              src,
              duration: end - placement.startFrame,
              label: "Captions",
            },
          }) as const;
        const span = { start: placement.startFrame, duration, mediaStart: 0 };
        const starts = lineStarts(span, layout.captions, timeline.fps);
        const others = captioned.flatMap((item) => {
          const clip = timeline.clips.find(({ id }) => id === item.clipId);
          return clip
            ? [
                {
                  clip,
                  item,
                  end: endOfCaptions(clip, item, starts, timeline.fps),
                },
              ]
            : [];
        });
        const end = endOfCaptions(
          span,
          layout,
          others.flatMap(({ clip, item }) =>
            lineStarts(clip, item.captions, timeline.fps),
          ),
          timeline.fps,
        );
        const open = timeline.tracks.filter(
          (track) =>
            !track.locked &&
            timeline.clips.every(
              (clip) =>
                clip.track !== track.index ||
                clip.start >= end ||
                (others.find((other) => other.clip === clip)?.end ??
                  clip.start + clip.duration) <= span.start,
            ),
        );
        const shared =
          open.find(({ index }) =>
            others.some(({ clip }) => clip.track === index),
          ) ??
          open.find(
            ({ index, name }) =>
              name === "Captions" &&
              timeline.clips.every((clip) => clip.track !== index),
          );
        const trims = others.flatMap(({ clip, end }) =>
          end < clip.start + clip.duration &&
          !timeline.tracks.find(({ index }) => index === clip.track)?.locked
            ? [
                {
                  type: "trim",
                  clipId: clip.id,
                  edge: "end",
                  to: end,
                } as const,
              ]
            : [],
        );
        if (shared) return [...trims, insert(shared.index, end)];
        const track =
          Math.max(
            -1,
            ...timeline.tracks.map((item) => item.index),
            ...timeline.clips.map((clip) => clip.track),
          ) + 1;
        return [
          ...trims,
          {
            type: "setTrack",
            index: track,
            kind: "video",
            name: "Captions",
            autoSelect: false,
          },
          insert(track, end),
        ];
      },
      agent,
    );
    const clip = result.timeline.clips.find(
      (item) => item.kind === "composition" && item.src === src,
    );
    const source = await readSource(project, sourceFile);
    // Studio and lint read the captions track from its host; the timeline keeps the attribute.
    const marked =
      clip &&
      setElementAttributes(source.content, clip.id, [
        ["data-track-kind", CAPTIONS_TRACK_KIND],
      ]);
    if (!marked) throw new HttpError(500, "The captions clip was not placed.");
    store.writeFiles(project, [
      {
        sourceFile,
        absPath: await projectWritePath(project, sourceFile),
        before: source.content,
        after: marked,
        expectedVersion: source.version,
      },
    ]);
  };

  /** What one edit does to a captions file's captions, with any `corrections` to its words. */
  const changeOf = async (
    project: Project,
    transcript: Transcript,
    input: Exclude<CaptionsEdit, { action: "generate" }>,
    corrections: ReadonlyMap<string, string>,
    page: string,
  ): Promise<(captions: Captions) => Captions> => {
    if (input.action === "layout")
      return (captions) => ({
        ...captions,
        layout: changedLayout(captions, input),
      });
    if (input.action === "style")
      return (captions) => ({ ...captions, style: input.style });
    if (input.action === "font") {
      if (input.font !== null) {
        const declared = await compositionFonts(
          project,
          transcript.sourceFile,
          page,
        );
        if (!declared.has(input.font))
          throw new HttpError(422, undeclaredFontReason(input.font, declared));
      }
      return (captions) => ({ ...captions, font: input.font });
    }
    if (input.action === "transform") {
      requireWords(transcript, input.wordIds);
      return (captions) => {
        const transforms = new Map(Object.entries(captions.wordTransforms));
        for (const id of input.wordIds) {
          const value = input.transform && {
            ...transforms.get(id),
            ...input.transform,
          };
          if (value) {
            for (const key of ["x", "y", "scale", "rotation"] as const)
              if (value[key] === CAPTION_WORD_TRANSFORM_DEFAULTS[key])
                delete value[key];
          }
          if (value && Object.keys(value).length) transforms.set(id, value);
          else transforms.delete(id);
        }
        return { ...captions, wordTransforms: Object.fromEntries(transforms) };
      };
    }
    return (captions) => {
      const changed = {
        ...captions,
        edits: { ...captions.edits, ...Object.fromEntries(corrections) },
        groups: captions.groups.map((group) => ({
          ...group,
          words: group.words.map((word) => ({
            ...word,
            text: corrections.get(word.id) || word.text,
          })),
        })),
      };
      return {
        ...changed,
        edits: Object.fromEntries(captionEdits(changed, transcript)),
      };
    };
  };

  const edit = async (
    project: Project,
    input: CaptionsEdit,
    agent: boolean,
  ) => {
    const transcript = await transcriptOf(project, input.transcriptId);
    const { sourceFile } = transcript;
    const source = await readSource(project, sourceFile);
    const pieces = (
      await placedCaptions(project, sourceFile, source.content, false, [
        transcript,
      ])
    ).filter((item) => item.captions.transcriptId === transcript.id);
    const placed = pieces[0];
    if (input.action === "generate" && !placed) {
      await add(
        project,
        transcript,
        source.content,
        input.style ?? "karaoke",
        agent,
      );
      return;
    }
    if (!placed)
      throw new HttpError(
        404,
        "This transcript has no captions. Add captions first.",
      );
    // A word that gains or loses a place of its own in the captions moves the lines around it.
    const corrections =
      input.action === "word" || input.action === "words"
        ? correctedTexts(input, placed.captions, transcript)
        : new Map<string, string>();
    const shown = captionEdits(placed.captions, transcript);
    const moves = [...corrections].some(
      ([id, text]) => (text === "") !== (shown.get(id) === ""),
    );
    let files: FileMutationInput[];
    if (
      moves ||
      input.action === "generate" ||
      (input.action === "layout" &&
        (input.lines !== undefined ||
          input.hold !== undefined ||
          input.wordsPerLine !== undefined))
    ) {
      const relaid =
        input.action === "layout" && input.lines
          ? {
              ...input,
              lines: withLines(
                captionLayout(placed.captions, placed.frame).lines,
                input.lines,
              ),
            }
          : input;
      const followed = await followTranscript(
        project,
        transcript,
        sourceFile,
        source.content,
        await trackSettings(project, sourceFile),
        relaid.action === "generate"
          ? { style: relaid.style }
          : relaid.action === "layout"
            ? { layout: changedLayout(placed.captions, relaid) }
            : { corrections },
      );
      if (
        followed!.handEdits.length &&
        !(input.action === "generate" && input.replaceHandEdits)
      )
        throw new HttpError(
          409,
          `${placed.file} was edited by hand, and updating it replaces its ${handEditsText(followed!.handEdits)}. To go ahead, send generate again with replaceHandEdits: true. One Undo brings the edited file back.`,
        );
      files = [
        ...followed!.files,
        {
          sourceFile,
          absPath: await projectWritePath(project, sourceFile),
          before: source.content,
          after: followed!.html,
          expectedVersion: source.version,
        },
      ];
    } else {
      const change = await changeOf(
        project,
        transcript,
        input,
        corrections,
        source.content,
      );
      // A duplicated timeline gives each piece of split captions its own file.
      files = await Promise.all(
        pieces
          .filter(
            (piece, index) =>
              pieces.findIndex(({ file }) => file === piece.file) === index,
          )
          .map((piece) =>
            captionsChange(
              project,
              piece,
              change(piece.captions),
              source.content,
            ),
          ),
      );
    }
    store.writeFiles(
      project,
      files.filter((file) => file.before !== file.after),
    );
  };

  const api = new Hono();
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  api.get("/projects/:id/captions", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { transcriptId, ...range } = parseInput(
      CaptionsRangeSchema,
      c.req.query(),
    );
    const views: CaptionsView[] = [];
    for (const transcript of (await store.document(project)).transcripts) {
      if (transcriptId && transcript.id !== transcriptId) continue;
      const view = await viewOf(project, transcript, range).catch(
        (error: unknown) => {
          // A composition that is gone or unreadable has no captions to show.
          if (
            isMissing(error) ||
            (error instanceof HttpError && error.status < 500)
          )
            return null;
          throw error;
        },
      );
      if (view) views.push(view);
    }
    return c.json({ captions: views });
  });
  api.get("/projects/:id/captions/files", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = c.req.query("composition") ?? "index.html";
    const { content } = await readSource(project, composition);
    const files = new Map<string, CaptionsFiles["files"][number]>();
    for (const placed of await placedCaptions(
      project,
      composition,
      await played(project, composition, content),
    ))
      if (!files.has(placed.file))
        files.set(placed.file, {
          file: placed.file,
          transcriptId: placed.captions.transcriptId,
          lines: placed.captions.groups.map((group) => ({
            start: group.start,
            end: group.end,
            text: group.words.map((word) => word.text).join(" "),
          })),
        });
    return c.json({ files: [...files.values()] } satisfies CaptionsFiles);
  });
  api.post("/projects/:id/captions", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(CaptionsEditSchema, await c.req.json());
    const transcript = await transcriptOf(project, input.transcriptId);
    const token = c.req.header(AGENT_HEADER);
    const label =
      input.action === "generate" && (await viewOf(project, transcript))
        ? "Regenerate captions"
        : LABELS[input.action];
    await reviews.editComposition(
      project,
      transcript.sourceFile,
      token,
      () =>
        store.mutateWithEntry(
          project,
          label,
          () => edit(project, input, token !== undefined),
          historyWho(reviews, c, project),
        ),
      input.noteId,
      { label },
    );
    return c.json(await viewOf(project, transcript));
  });
  api.get("/projects/:id/captions/:transcriptId/export", async (c) => {
    const project = await store.get(c.req.param("id"));
    const format = parseInput(SubtitleFormatSchema, c.req.query("format"));
    const transcript = await transcriptOf(project, c.req.param("transcriptId"));
    const { sourceFile } = transcript;
    const { content } = await readSource(project, sourceFile);
    const pieces = (
      await placedCaptions(
        project,
        sourceFile,
        await played(project, sourceFile, content),
      )
    ).filter((item) => item.captions.transcriptId === transcript.id);
    if (!pieces.length)
      throw new HttpError(
        404,
        "This transcript has no captions. Add captions first.",
      );
    const name =
      posix.basename(transcript.mediaPath).replace(/\.[^.]+$/, "") ||
      "captions";
    return c.json({
      format,
      filename: `${name}.${format}`,
      text: formatSubtitles(transcriptCues(pieces), format),
    });
  });
  api.post("/projects/:id/transcripts/subtitles", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { format, text, ...clip } = parseInput(
      SubtitleImportSchema,
      await c.req.json(),
    );
    const words = cueWords(parseSubtitles(text, format));
    return c.json(
      await transcripts.importTranscript(
        project,
        parseInput(TranscriptImportSchema, { ...clip, words }),
        { who: historyWho(reviews, c, project) },
      ),
      201,
    );
  });
  return api;
}
