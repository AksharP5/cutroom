import {
  Fragment,
  type ChangeEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowClockwise,
  ClosedCaptioning,
  FileArrowUp,
  Waveform,
  X,
} from "@phosphor-icons/react";
import { z } from "zod";
import {
  MediaListSchema,
  SourceSchema,
  TranscriptEditSchema,
  TranscriptImportedSchema,
  TranscriptJobSchema,
  TranscriptListSchema,
  TIGHTEN_LEAVE,
  WordSchema,
  tightenFrames,
  type MediaClip,
  type TranscriptJob,
  type TranscriptList,
  type TranscriptView,
} from "../../shared/project";
import { handEditsText } from "../../shared/captions";
import type { CaptionsView } from "../../shared/captions";
import { EDIT_HISTORY_HEADER } from "../../shared/timeline/schema";
import { SelectMenu } from "./SelectMenu";
import { MenuButton } from "./MenuButton";
import {
  CaptionControls,
  CaptionTransformFields,
  CaptionsListSchema,
  editCaptions,
} from "./CaptionControls";
import { ApiError, api, json, timecode } from "../api";
import { queueNoteChange, scriptEdits } from "../edit/noteStore";
import {
  compositionName,
  ROOT_COMPOSITION,
  useTimeline,
} from "../edit/timeline";
import { transport } from "../edit/transport";
import { frameTime } from "../../shared/timeline/time";
import { durationLabel } from "../home";
import { DRAG_THRESHOLD } from "../timeline/gesture";
import { ValueCell } from "../edit/inspector/ValueField";
import { useFps, useWorkspace } from "../workspace";

function readJob(projectId: string) {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(`cutroom:transcription:${projectId}`) ?? "null",
    );
    const parsed = TranscriptJobSchema.safeParse(value);
    return parsed.success &&
      parsed.data.projectId === projectId &&
      parsed.data.status === "running"
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

/** A words file: the words, or an object holding them. */
const WordsFileSchema = z
  .union([z.array(WordSchema), z.object({ words: z.array(WordSchema) })])
  .transform((file) => (Array.isArray(file) ? file : file.words));

/** Footage lists each file a timeline plays once; it has at most one script there. */
type Footage = Pick<MediaClip, "sourceFile" | "mediaPath" | "label">;
const clipKey = (clip: Pick<Footage, "sourceFile" | "mediaPath">) =>
  `${clip.sourceFile}:${clip.mediaPath}`;

type TranscriptWord = TranscriptView["words"][number];

const wordIdAt = (target: EventTarget | null) =>
  target instanceof Element
    ? (target.closest<HTMLElement>("[data-word-id]")?.dataset.wordId ?? null)
    : null;

const SENTENCE_END = /[.!?…。！？]["'”’)\]]*$/;
/** A run without sentence ends breaks here, so each group stays small enough to skip off screen. */
const GROUP_LIMIT = 80;

const TranscriptSentence = memo(
  function TranscriptSentence({
    words,
    selectedIds,
    onWordClick,
  }: {
    words: TranscriptWord[];
    selectedIds: ReadonlySet<string>;
    onWordClick: (word: TranscriptWord, extend: boolean) => void;
  }) {
    const start =
      words.find((word) => word.timelineStart !== null)?.timelineStart ?? null;
    return (
      <div
        className="transcript-sentence"
        data-time={start === null ? undefined : durationLabel(start)}
        style={{
          "--characters": words.reduce(
            (sum, word) => sum + word.text.length + 1,
            0,
          ),
        }}
      >
        <p>
          {/* The space between words is text, outside the buttons, so copying keeps it. */}
          {words.map((word) => (
            <Fragment key={word.id}>
              <button
                className={`${selectedIds.has(word.id) ? "word-selected" : ""} ${word.cut ? "word-cut" : ""}`}
                title={
                  word.timelineStart === null
                    ? "Cut from the timeline"
                    : timecode(word.timelineStart)
                }
                aria-pressed={selectedIds.has(word.id)}
                data-word-id={word.id}
                onClick={(event) => onWordClick(word, event.shiftKey)}
              >
                {word.text}
              </button>{" "}
            </Fragment>
          ))}
        </p>
      </div>
    );
  },
  (before, after) =>
    before.words === after.words &&
    before.onWordClick === after.onWordClick &&
    before.words.every(
      (word) =>
        before.selectedIds.has(word.id) === after.selectedIds.has(word.id),
    ),
);

/** Tightens the pauses between the selected words, or the whole script's, to one length. */
function TightenPauses({
  words,
  selectedIds,
  busy,
  onTighten,
}: {
  words: TranscriptWord[];
  selectedIds: ReadonlySet<string> | null;
  busy: boolean;
  onTighten: (leave: number) => void;
}) {
  const saved = useWorkspace((state) => state.tightenLeave);
  const [draft, setDraft] = useState<number | null>(null);
  const leave = draft ?? saved;
  const rate = useFps();
  // Neighbours on the timeline, as the server pairs them. A word replayed inside a pause, as a
  // cold open is, keeps the server from tightening it, so this count can run over.
  const placed = useMemo(
    () =>
      words.flatMap(({ id, timelineStart: start, timelineEnd: end }) =>
        start === null || end === null ? [] : [{ id, start, end }],
      ),
    [words],
  );
  const gaps = placed.flatMap((word, index) => {
    const next = placed[index + 1];
    return next &&
      (!selectedIds || (selectedIds.has(word.id) && selectedIds.has(next.id)))
      ? [next.start - word.end]
      : [];
  });
  const count = gaps.filter(
    (gap) => tightenFrames(gap, leave, rate) > 0,
  ).length;
  const round = (value: number) => Math.round(value * 100) / 100;
  // A selection with no pause that any length could tighten leaves the bar to its actions.
  if (
    selectedIds &&
    !gaps.some((gap) => tightenFrames(gap, TIGHTEN_LEAVE.min, rate) > 0)
  )
    return null;
  return (
    <div className="script-tighten">
      <ValueCell
        axis="Leave"
        label="Pause length"
        value={saved}
        unit="seconds"
        fps={{ num: Math.round(rate), den: 1 }}
        min={TIGHTEN_LEAVE.min}
        max={TIGHTEN_LEAVE.max}
        disabled={busy}
        onPreview={(value) => setDraft(round(value))}
        onCancel={() => setDraft(null)}
        onCommit={(value) => {
          setDraft(null);
          if (value !== null)
            useWorkspace.setState({ tightenLeave: round(value) });
        }}
      />
      <button
        className="text-button"
        disabled={busy || !count}
        onClick={() => onTighten(leave)}
      >
        Tighten {count} {count === 1 ? "pause" : "pauses"}
      </button>
    </div>
  );
}

export const ScriptPanel = memo(function ScriptPanel({
  projectId,
  revision,
  visible,
  onChange,
  onSeek,
  onAsk,
}: {
  projectId: string;
  revision: string;
  visible: boolean;
  onChange: () => Promise<void>;
  onSeek: (time: number, compositionPath?: string) => void;
  onAsk: (prompt: string) => void;
}) {
  const [media, setMedia] = useState<MediaClip[] | null>(null);
  const [views, setViews] = useState<TranscriptView[]>([]);
  const [notice, setNotice] = useState("");
  /** Where else a cut took its words, shown while those words stay cut, so an undo clears it. */
  const [alsoCut, setAlsoCut] = useState<{
    at: string[];
    wordIds: string[];
  } | null>(null);
  const [unreadable, setUnreadable] = useState<TranscriptList["unreadable"]>(
    [],
  );
  const [captions, setCaptions] = useState<CaptionsView[]>([]);
  const [captionEdit, setCaptionEdit] = useState<
    | { kind: "text"; wordId: string; text: string }
    | { kind: "transform" }
    | null
  >(null);
  const [selectedClipKey, setSelectedClipKey] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [job, setJob] = useState<TranscriptJob | null>(() =>
    readJob(projectId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const anchor = useRef<string | null>(null);
  /** The end of the selection that Shift-click, a drag, and Shift+Left/Right move. */
  const focus = useRef<string | null>(null);
  /** Set as a drag ends, so the click the browser sends after it changes nothing. */
  const dragged = useRef(false);
  const pendingTranscript = useRef<string | null>(null);

  const refreshRequest = useRef<AbortController | null>(null);
  // Counts transcripts taken from a cut's reply. A refresh that began before one may carry the
  // script from before the cut, so it leaves the scripts alone.
  const cutReplies = useRef(0);
  const recordJob = useCallback(
    (value: TranscriptJob | null) => {
      if (value?.status === "running") pendingTranscript.current = null;
      if (value?.status === "complete" && value.transcriptId)
        pendingTranscript.current = value.transcriptId;
      try {
        const key = `cutroom:transcription:${projectId}`;
        if (value?.status === "running")
          sessionStorage.setItem(key, JSON.stringify(value));
        else sessionStorage.removeItem(key);
      } catch {
        /* The current job still works when browser storage is disabled. */
      }
      setJob(value);
    },
    [projectId],
  );

  // Each part reads again once its own read in flight lands, instead of cancelling it, so a change
  // that arrives mid-read still shows that read first and a slow media list holds back only itself.
  const lanes = useRef(
    new Map<string, { last: Promise<void>; queued: Promise<void> | null }>(),
  );
  const refresh = useCallback(() => {
    const read = <T,>(
      path: string,
      schema: z.ZodType<T>,
      show: (value: T, replies: number) => void,
    ) => {
      const lane = lanes.current.get(path) ?? {
        last: Promise.resolve(),
        queued: null,
      };
      lanes.current.set(path, lane);
      if (lane.queued) return lane.queued;
      const next = lane.last
        .catch(() => {})
        .then(async () => {
          lane.queued = null;
          const signal = refreshRequest.current?.signal;
          const replies = cutReplies.current;
          const value = await api(`/projects/${projectId}${path}`, schema, {
            signal,
          }).catch((error: unknown) => {
            if (!signal?.aborted) throw error;
            return null;
          });
          if (value !== null && !signal?.aborted) show(value, replies);
        });
      lane.queued = next;
      lane.last = next;
      return next;
    };
    // Each part shows as it arrives, so a struck word clears without waiting for the media list.
    return Promise.all([
      read("/media", MediaListSchema, (clips) => setMedia(clips.media)),
      read("/transcripts", TranscriptListSchema, (scripts, replies) => {
        if (replies === cutReplies.current) {
          setViews(scripts.transcripts);
          setUnreadable(scripts.unreadable);
        }
        const completed = scripts.transcripts.find(
          (transcript) => transcript.id === pendingTranscript.current,
        );
        if (completed) {
          setSelectedClipKey(clipKey(completed));
          pendingTranscript.current = null;
        }
      }),
      read("/captions", CaptionsListSchema, (placed) =>
        setCaptions(placed.captions),
      ),
    ]).then(() => {});
  }, [projectId]);

  // An explicit refresh starts its reads over, so one that never answers can't hold it back.
  const reread = useCallback(() => {
    refreshRequest.current?.abort();
    refreshRequest.current = new AbortController();
    return refresh();
  }, [refresh]);

  useEffect(() => {
    if (!visible) return;
    refreshRequest.current = new AbortController();
    return () => refreshRequest.current?.abort();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    void refresh().catch((error: unknown) =>
      setError(error instanceof Error ? error.message : String(error)),
    );
  }, [visible, refresh, revision]);

  const clips = useMemo(() => {
    const all = new Map<string, Footage>(
      (media ?? []).map((clip) => [clipKey(clip), clip]),
    );
    // A script stays reachable after every clip of its file leaves the timeline.
    for (const transcript of views) {
      const key = clipKey(transcript);
      if (!all.has(key))
        all.set(key, {
          sourceFile: transcript.sourceFile,
          mediaPath: transcript.mediaPath,
          label: transcript.mediaPath.split("/").at(-1) ?? transcript.mediaPath,
        });
    }
    // A file plays in several timelines with one script each, so the label names the timeline.
    return [...all.values()].map((clip) =>
      clip.sourceFile === ROOT_COMPOSITION
        ? clip
        : {
            ...clip,
            label: `${clip.label} (${compositionName(clip.sourceFile)})`,
          },
    );
  }, [media, views]);
  const choose = (key: string) => {
    setSelectedClipKey(key);
    setSelected([]);
    setError("");
    setNotice("");
    setAlsoCut(null);
  };
  const asked = useWorkspace((state) => state.scriptTranscript);
  const askedTranscript = views.find(({ id }) => id === asked);
  useEffect(() => {
    if (!askedTranscript) return;
    choose(clipKey(askedTranscript));
    useWorkspace.setState({ scriptTranscript: null });
  }, [askedTranscript]);
  const selectedIds = useMemo(() => new Set(selected), [selected]);
  const selectedClip =
    clips.find((clip) => clipKey(clip) === selectedClipKey) ?? clips[0];
  // Showing the first clip chooses it, so the picker stays on it when an edit moves it down
  // the list, as cutting a take's first word does.
  if (!selectedClipKey && selectedClip)
    setSelectedClipKey(clipKey(selectedClip));
  const active = views.find(
    (transcript) =>
      selectedClip && clipKey(transcript) === clipKey(selectedClip),
  );
  // Its scripts are left out while its timeline can't be read, so transcribing it again would fail.
  const offline = unreadable.find(
    ({ sourceFile }) => sourceFile === selectedClip?.sourceFile,
  );
  const stillCut =
    alsoCut &&
    active &&
    alsoCut.wordIds.every(
      (id) => active.words.find((word) => word.id === id)?.cut,
    );
  const shownNotice = stillCut
    ? `Also cut at ${alsoCut.at.join(", ")}.`
    : notice;
  const activeCaptions = captions.find(
    (item) => item.transcriptId === active?.id,
  );
  const selectedWords = useMemo(
    () => active?.words.filter((word) => selectedIds.has(word.id)) ?? [],
    [active, selectedIds],
  );
  const sentences = useMemo(() => {
    const all: TranscriptWord[][] = [];
    let current: TranscriptWord[] = [];
    for (const word of active?.words ?? []) {
      current.push(word);
      if (current.length < GROUP_LIMIT && !SENTENCE_END.test(word.text))
        continue;
      all.push(current);
      current = [];
    }
    if (current.length) all.push(current);
    return all;
  }, [active?.words]);
  const timeWidth = useMemo(
    () =>
      Math.max(
        0,
        ...(active?.words ?? []).map(({ timelineStart }) =>
          timelineStart === null ? 0 : durationLabel(timelineStart).length,
        ),
      ),
    [active?.words],
  );
  const wordList = useRef<HTMLDivElement>(null);
  // The word under the playhead is marked on the page directly: the playhead moves every frame
  // of playback, and only a change of word touches the page.
  useEffect(() => {
    const list = wordList.current;
    if (!visible || !active || !list) return;
    const placed = active.words
      .flatMap(({ id, timelineStart: start, timelineEnd: end }) =>
        start === null || end === null ? [] : [{ id, start, end }],
      )
      .sort((a, b) => a.start - b.start);
    let marked: Element | null = null;
    let markedId: string | undefined;
    const mark = () => {
      const { frame, fps } = transport.use.getState();
      const time = frameTime(frame, fps);
      let low = 0;
      let high = placed.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (placed[middle]!.start <= time) low = middle + 1;
        else high = middle;
      }
      const found = placed[low - 1];
      const word =
        found &&
        time < found.end &&
        useTimeline.getState().composition === active.sourceFile
          ? found
          : undefined;
      if (word?.id === markedId && (!marked || marked.isConnected)) return;
      markedId = word?.id;
      const current = word
        ? list.querySelector(`[data-word-id="${CSS.escape(word.id)}"]`)
        : null;
      marked?.removeAttribute("data-current");
      current?.setAttribute("data-current", "");
      marked = current;
    };
    mark();
    const stopFrames = transport.use.subscribe((state, previous) => {
      if (state.frame !== previous.frame || state.fps !== previous.fps) mark();
    });
    const stopTimeline = useTimeline.subscribe((state, previous) => {
      if (state.composition !== previous.composition) mark();
    });
    return () => {
      stopFrames();
      stopTimeline();
      marked?.removeAttribute("data-current");
    };
  }, [visible, active]);
  /** Selects from the anchor through `to`, which becomes the moving end. */
  const extendTo = useCallback(
    (to: string) => {
      if (!active) return;
      const from = active.words.findIndex((item) => item.id === anchor.current);
      const index = active.words.findIndex((item) => item.id === to);
      if (from < 0 || index < 0) return;
      focus.current = to;
      setSelected(
        active.words
          .slice(Math.min(from, index), Math.max(from, index) + 1)
          .map((item) => item.id),
      );
    },
    [active],
  );
  const seekTo = useCallback(
    (word: TranscriptWord | undefined) => {
      if (active && word && word.timelineStart !== null)
        onSeek(word.timelineStart, active.sourceFile);
    },
    [active, onSeek],
  );
  const onWordClick = useCallback(
    (word: TranscriptWord, extend: boolean) => {
      if (dragged.current) return;
      seekTo(word);
      if (extend && anchor.current) {
        extendTo(word.id);
        return;
      }
      anchor.current = word.id;
      focus.current = word.id;
      setSelected([word.id]);
    },
    [seekTo, extendTo],
  );

  useEffect(() => {
    setSelected([]);
    anchor.current = null;
    focus.current = null;
  }, [active?.id]);
  useEffect(() => setCaptionEdit(null), [selected]);

  /** Runs one captions action with the panel's busy state; edits refresh the project. */
  const run = useCallback(
    (action: () => Promise<unknown>, changesProject = true) => {
      setBusy(true);
      setError("");
      void action()
        .then(async () => {
          if (!changesProject) return;
          await onChange();
          await reread();
        })
        .catch((error: unknown) =>
          setError(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => setBusy(false));
    },
    [onChange, reread],
  );
  useEffect(() => {
    if (!job || job.status !== "running") return;
    const id = job.id;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 750;
      let again = true;
      try {
        const result = await api(
          `/transcription-jobs/${id}`,
          TranscriptJobSchema,
          { signal: request.signal },
        );
        if (request.signal.aborted) return;
        recordJob(result);
        setPollError("");
        again = result.status === "running";
        if (result.status === "complete") await onChange();
        if (result.status === "failed")
          setError(result.error ?? result.message);
      } catch (error) {
        if (request.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          recordJob(null);
          again = false;
        }
        setPollError(error instanceof Error ? error.message : String(error));
        delay = 2000;
      }
      if (again && !request.signal.aborted)
        timer = setTimeout(() => void poll(), delay);
    }
    timer = setTimeout(() => void poll(), 500);
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [job?.id, job?.status, onChange, recordJob]);

  async function transcribe() {
    if (!selectedClip || busy || job?.status === "running") return;
    setBusy(true);
    setError("");
    setPollError("");
    try {
      recordJob(
        await api(
          `/projects/${projectId}/transcribe`,
          TranscriptJobSchema,
          json("POST", selectedClip),
        ),
      );
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function cut(
    input: { action: "cut" | "restore" } | { action: "tighten"; leave: number },
  ) {
    if (!active || busy || (input.action !== "tighten" && !selected.length))
      return;
    setBusy(true);
    setError("");
    setNotice("");
    setAlsoCut(null);
    try {
      const word =
        input.action === "cut"
          ? selectedWords.find((item) => item.timelineStart !== null)
          : undefined;
      // An Undo pressed before the reply waits for it, so it takes back this cut.
      const edit = queueNoteChange(projectId, async () => {
        const source = await api(
          `/projects/${projectId}/source?path=${encodeURIComponent(active.sourceFile)}`,
          SourceSchema,
        );
        let entry: string | null = null;
        const { removed, revision, notices, ...view } = await api(
          `/projects/${projectId}/transcripts/${active.id}/cuts`,
          TranscriptEditSchema,
          json("POST", {
            ...input,
            ...(selected.length && { wordIds: selected }),
            expectedVersion: source.version,
          }),
          (headers) => {
            entry = headers.get(EDIT_HISTORY_HEADER);
          },
        );
        const middle =
          word && word.timelineStart !== null && word.timelineEnd !== null
            ? (word.timelineStart + word.timelineEnd) / 2
            : null;
        // Ranges are in the old timeline. Each splice moves by the cuts before it,
        // including copies the script doesn't show, such as a cold open.
        let closed = 0;
        let splice: number | undefined;
        const also: string[] = [];
        for (const range of removed) {
          const at = range.start - closed;
          closed += range.end - range.start;
          if (range.also) also.push(timecode(at));
          else if (
            middle !== null &&
            range.start <= middle &&
            middle < range.end
          )
            splice = at;
        }
        const saved =
          splice !== undefined && entry
            ? { splice, entry, revision }
            : input.action === "restore" || removed.length > 0;
        return { view, also, saved, notices };
      });
      scriptEdits.setState({
        projectId,
        composition: active.sourceFile,
        cutAt: word?.timelineStart,
        saved: edit.then(
          ({ saved }) => saved,
          (error: unknown) =>
            error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500
              ? false
              : null,
        ),
      });
      const { view, also, saved, notices } = await edit;
      // The reply is the script after the cut, so it shows now rather than after the refresh
      // the edit starts, which waits behind the timeline and preview reloads.
      cutReplies.current++;
      setViews((current) =>
        current.map((item) => (item.id === view.id ? view : item)),
      );
      const wordIds = selected;
      setSelected((current) => (current === selected ? [] : current));
      if (input.action === "tighten" && !saved)
        setNotice(`No pause is longer than ${input.leave} s.`);
      else if (notices) setNotice(notices.join(" "));
      if (also.length) setAlsoCut({ at: also, wordIds });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function askAboutSelection() {
    if (!active || !selectedWords.length) return;
    const time =
      selectedWords.find((word) => word.timelineStart !== null)
        ?.timelineStart ??
      active.start ??
      0;
    onAsk(
      `At ${timecode(time)}, about this passage from ${active.mediaPath} in ${active.sourceFile}:\n\n"${selectedWords.map((word) => word.text).join(" ")}"\n\n`,
    );
  }

  const importScript = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file || !selectedClip || busy) return;
      setBusy(true);
      setError("");
      setNotice("");
      const format = /\.(srt|vtt)$/i.exec(file.name)?.[1]?.toLowerCase();
      void file
        .text()
        .then(async (text) => {
          const imported = await api(
            `/projects/${projectId}/transcripts/${format ? "subtitles" : "import"}`,
            TranscriptImportedSchema,
            json(
              "POST",
              format
                ? { ...selectedClip, format, text }
                : {
                    ...selectedClip,
                    words: WordsFileSchema.parse(JSON.parse(text)),
                  },
            ),
          );
          setSelectedClipKey(clipKey(imported));
          const cleared = imported.captionCorrectionsCleared;
          const edited = imported.captionHandEditsReplaced;
          if (imported.replaced)
            setNotice(
              [
                "Replaced the script.",
                cleared &&
                  `${cleared} caption ${cleared === 1 ? "correction was" : "corrections were"} cleared.`,
                edited.length &&
                  `The captions edited by hand were laid out again, replacing their ${handEditsText(edited)}. Undo brings both back.`,
              ]
                .filter(Boolean)
                .join(" "),
            );
          await onChange();
        })
        .catch((error: unknown) =>
          setError(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => setBusy(false));
      event.target.value = "";
    },
    [selectedClip, busy, projectId, onChange],
  );
  // React rewrites an input's type and name on every render that makes a new element, about a
  // millisecond for this one, so a drag's renders reuse it.
  const importInput = useMemo(
    () => (
      <input
        ref={fileInput}
        type="file"
        accept=".json,.srt,.vtt"
        hidden
        onChange={importScript}
      />
    ),
    [importScript],
  );

  return (
    <section
      className="script-panel"
      aria-label="Script editor"
      onKeyDown={(event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (
          step &&
          event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          active &&
          selected.length &&
          wordIdAt(event.target)
        ) {
          event.preventDefault();
          const index = active.words.findIndex(
            (word) => word.id === focus.current,
          );
          const word = active.words[index + step];
          if (index < 0 || !word) return;
          extendTo(word.id);
          seekTo(word);
          event.currentTarget
            .querySelector<HTMLElement>(
              `[data-word-id="${CSS.escape(word.id)}"]`,
            )
            ?.focus();
          return;
        }
        if (
          !selected.length ||
          !(event.key === "Delete" || event.key === "Backspace") ||
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLTextAreaElement
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        void cut({ action: "cut" });
      }}
    >
      <div className="script-controls" hidden={!selectedClip}>
        <div className="script-source">
          <SelectMenu
            label="Footage"
            value={selectedClip ? clipKey(selectedClip) : ""}
            disabled={busy || !clips.length}
            onChange={choose}
            options={
              clips.length
                ? clips.map((clip) => ({
                    value: clipKey(clip),
                    label: clip.label,
                  }))
                : [{ value: "", label: "No audio or video clips" }]
            }
          />
          {active && (
            <>
              <button
                className="icon-button"
                aria-label="Replace transcript"
                data-tip="Replace transcript"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
              >
                <FileArrowUp size={14} />
              </button>
              <button
                className="icon-button"
                aria-label="Refresh media clips"
                data-tip="Refresh media clips"
                disabled={busy}
                onClick={() =>
                  void reread().catch((error: unknown) =>
                    setError(
                      error instanceof Error ? error.message : String(error),
                    ),
                  )
                }
              >
                <ArrowClockwise size={14} />
              </button>
            </>
          )}
        </div>
        {!active && !offline && (
          <button
            className="primary-button"
            disabled={!selectedClip || busy || job?.status === "running"}
            onClick={() => void transcribe()}
          >
            <Waveform />
            {busy || job?.status === "running"
              ? "Transcribing…"
              : "Transcribe locally"}
          </button>
        )}
        {!active && (
          <button
            className="text-button script-import"
            disabled={!selectedClip || busy}
            onClick={() => fileInput.current?.click()}
          >
            <FileArrowUp size={14} />
            Import transcript
          </button>
        )}
        {importInput}
      </div>
      {job?.status === "running" && (
        <div className="transcription-status">
          <span>{job.message}</span>
          <progress max={1} value={job.progress} />
          <button
            className="text-button"
            disabled={busy}
            onClick={() =>
              void api(
                `/transcription-jobs/${job.id}`,
                TranscriptJobSchema,
                json("DELETE"),
              )
                .then(recordJob)
                .catch((error: unknown) =>
                  setError(
                    error instanceof Error ? error.message : String(error),
                  ),
                )
            }
          >
            <X size={13} />
            Cancel
          </button>
        </div>
      )}
      {(error || pollError) && (
        <div className="inline-error" role="alert">
          <p>{error || pollError}</p>
          {selectedWords.length > 0 && (
            <button className="text-button" onClick={askAboutSelection}>
              Ask agent about this edit
            </button>
          )}
        </div>
      )}
      {offline && <p className="script-empty">{offline.reason}</p>}
      {shownNotice && (
        <p className="script-notice" role="status">
          {shownNotice}
        </p>
      )}
      {media !== null && !selectedClip && (
        <p className="script-empty">
          Add a clip to the timeline to transcribe it.
        </p>
      )}
      {active && (
        <>
          <CaptionControls
            projectId={projectId}
            transcriptId={active.id}
            captions={activeCaptions}
            busy={busy}
            run={run}
          />
          <div
            ref={wordList}
            className="transcript-words"
            style={{ "--time-width": `${timeWidth}ch` }}
            aria-label="Transcript words"
            onMouseDown={(event) => {
              const start = wordIdAt(event.target);
              if (event.button !== 0 || !start) return;
              // A press on a word selects words, so the browser starts no text selection, and
              // the word takes focus itself so Shift+Left/Right can extend from it.
              event.preventDefault();
              if (event.target instanceof Element)
                event.target.closest("button")?.focus({ preventScroll: true });
              const extend = event.shiftKey && anchor.current !== null;
              const from = { x: event.clientX, y: event.clientY };
              let over: string | null = null;
              const move = (moved: MouseEvent) => {
                // A release outside the window, such as after switching apps, never reaches it.
                if (!(moved.buttons & 1)) return stop();
                if (
                  over === null &&
                  Math.hypot(moved.clientX - from.x, moved.clientY - from.y) <
                    DRAG_THRESHOLD
                )
                  return;
                const word = wordIdAt(moved.target) ?? over ?? start;
                if (word === over) return;
                if (over === null && !extend) anchor.current = start;
                over = word;
                extendTo(word);
              };
              const release = () => {
                stop();
                if (over === null) return;
                // The browser sends that click in this same task.
                dragged.current = true;
                setTimeout(() => (dragged.current = false));
                seekTo(active.words.find((word) => word.id === over));
              };
              const stop = () => {
                window.removeEventListener("mousemove", move);
                window.removeEventListener("mouseup", release);
                window.removeEventListener("blur", stop);
              };
              window.addEventListener("mousemove", move);
              window.addEventListener("mouseup", release);
              window.addEventListener("blur", stop);
            }}
          >
            {sentences.map((words) => (
              <TranscriptSentence
                key={words[0]?.id}
                words={words}
                selectedIds={selectedIds}
                onWordClick={onWordClick}
              />
            ))}
          </div>
        </>
      )}
      {active && (
        <div className="script-selection-bar">
          <span>
            {selectedWords.length || active.words.length}{" "}
            {(selectedWords.length || active.words.length) === 1
              ? "word"
              : "words"}
          </span>
          {selectedWords.length > 0 && (
            <>
              <button
                className="icon-button"
                aria-label="Clear"
                data-tip="Clear selection"
                onClick={() => setSelected([])}
              >
                <X size={14} />
              </button>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => void cut({ action: "cut" })}
              >
                Cut
              </button>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => void cut({ action: "restore" })}
              >
                Restore
              </button>
              <button className="text-button" onClick={askAboutSelection}>
                Ask agent
              </button>
              {activeCaptions && (
                <MenuButton
                  className="icon-button"
                  label="Caption"
                  name="Caption"
                  tip="Caption"
                  end
                  items={() => [
                    ...(selectedWords.length === 1 && !selectedWords[0]!.cut
                      ? [
                          {
                            label: "Edit caption",
                            disabled: busy,
                            run: () =>
                              setCaptionEdit({
                                kind: "text",
                                wordId: selectedWords[0]!.id,
                                text:
                                  activeCaptions.edits[selectedWords[0]!.id] ??
                                  selectedWords[0]!.text,
                              }),
                          },
                        ]
                      : []),
                    {
                      label: "Transform words",
                      disabled: busy,
                      run: () => setCaptionEdit({ kind: "transform" }),
                    },
                  ]}
                >
                  <ClosedCaptioning size={14} />
                </MenuButton>
              )}
            </>
          )}
          <TightenPauses
            words={active.words}
            selectedIds={selected.length ? selectedIds : null}
            busy={busy}
            onTighten={(leave) => void cut({ action: "tighten", leave })}
          />
          {captionEdit?.kind === "text" && active && (
            <form
              className="script-caption-edit"
              onSubmit={(event) => {
                event.preventDefault();
                const edit = captionEdit;
                run(() =>
                  editCaptions(projectId, {
                    action: "word",
                    transcriptId: active.id,
                    wordId: edit.wordId,
                    text: edit.text,
                  }).then(() => setCaptionEdit(null)),
                );
              }}
            >
              <input
                aria-label="Caption text"
                autoFocus
                maxLength={200}
                value={captionEdit.text}
                onChange={(event) =>
                  setCaptionEdit({ ...captionEdit, text: event.target.value })
                }
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.stopPropagation();
                  setCaptionEdit(null);
                }}
              />
              <button
                className="text-button"
                type="submit"
                disabled={busy || !captionEdit.text.trim()}
              >
                Save
              </button>
            </form>
          )}
          {captionEdit?.kind === "transform" && active && activeCaptions && (
            <CaptionTransformFields
              captions={activeCaptions}
              wordIds={selected}
              busy={busy}
              onCancel={() => {
                setCaptionEdit(null);
                wordList.current
                  ?.querySelector<HTMLElement>(
                    `[data-word-id="${CSS.escape(focus.current ?? "")}"]`,
                  )
                  ?.focus();
              }}
              onApply={(transform) =>
                run(() =>
                  editCaptions(projectId, {
                    action: "transform",
                    transcriptId: active.id,
                    wordIds: selected,
                    transform,
                  }).then(() => setCaptionEdit(null)),
                )
              }
            />
          )}
        </div>
      )}
    </section>
  );
});
