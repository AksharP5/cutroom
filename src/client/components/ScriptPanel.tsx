import { decodeScript, transcriptPayload } from "../../shared/transcriptInput";
import {
  Fragment,
  type ChangeEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ChatText,
  Eye,
  EyeSlash,
  Scissors,
  CaretDown,
  CaretUp,
  ClosedCaptioning,
  FileArrowUp,
  MagnifyingGlass,
  Waveform,
  X,
} from "@phosphor-icons/react";
import { z } from "zod";
import {
  MediaListSchema,
  RunningWorkSchema,
  SCRIPT_REVISION_HEADER,
  transcriptChangesSchema,
  TranscriptFillSchema,
  TranscriptImportedSchema,
  TranscriptJobSchema,
  TranscriptListSchema,
  TIGHTEN_LEAVE,
  tightenFrames,
  type MediaClip,
  type TightenEdges,
  type TranscriptJob,
  type TranscriptFill,
  type TranscriptList,
  type TranscriptView,
} from "../../shared/project";
import {
  captionPaint,
  captionText,
  captionedWords,
  bareWord,
  handEditsText,
  MAX_CORRECTED_WORDS,
} from "../../shared/captions";
import type { CaptionLayout, CaptionsView } from "../../shared/captions";
import type { CutWords } from "../../shared/project";
import { EDIT_HISTORY_HEADER } from "../../shared/timeline/schema";
import { SelectMenu } from "./SelectMenu";
import { ListenToCut } from "./ListenToCut";
import { useHiddenCuts } from "./hiddenCuts";
import { MenuButton } from "./MenuButton";
import { openMenu, refreshMenu } from "./ContextMenu";
import {
  CaptionControls,
  CaptionTransformFields,
  CaptionsListSchema,
  editCaptions,
} from "./CaptionControls";
import {
  ApiError,
  api,
  json,
  rememberRead,
  subscribeFileChanges,
  subscribeProjectEvents,
  timecode,
} from "../api";
import type { ReadCache } from "../api";
import { fetchMediaReady, mediaAssetUrl } from "../mediaAsset";
import { sameValue } from "../edit/anchors";
import { openComposition } from "../edit/compositions";
import { queueNoteChange, savingScript, scriptEdits } from "../edit/noteStore";
import { previewCaption } from "../edit/preview";
import {
  compositionName,
  ROOT_COMPOSITION,
  showEditNote,
  useTimeline,
} from "../edit/timeline";
import { transport, velocity } from "../edit/transport";
import { comboOf, isTyping, reachedByKeyboard, runAction } from "../keymap";
import {
  findShortcut,
  isScriptKey,
  scriptButton,
  scriptKeys,
  SCRIPT_WORD_MENU,
  scriptWordMenu,
} from "./scriptKeys";
import { keepCaptionLines } from "../edit/nearbyCaptions";
import { frameTime } from "../../shared/timeline/time";
import { durationLabel } from "../home";
import { followWordDrag } from "./scriptDrag";
import { DRAG_THRESHOLD } from "../timeline/gesture";
import { clickSelection } from "../timeline/selection";
import {
  keepWordRows,
  sameSourceWord,
  scriptLines,
  visibleScript,
  wordRuns,
  type ScriptLine,
  type ScriptWord,
} from "./scriptLines";
import { ValueCell } from "../edit/inspector/ValueField";
import { useFps, useWorkspace } from "../workspace";
import { scriptSearch, timesSaid } from "./scriptFind";
import { findRepeats } from "../../shared/repeats";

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

/** Footage lists each file a timeline plays once; it has at most one script there. */
type Footage = Pick<MediaClip, "sourceFile" | "mediaPath" | "label">;
const clipKey = (clip: Pick<Footage, "sourceFile" | "mediaPath">) =>
  `${clip.sourceFile}:${clip.mediaPath}`;

export type TranscriptWord = TranscriptView["words"][number];

function wordRange(words: ScriptWord[], from: number, to: number) {
  const range = words.slice(Math.min(from, to), Math.max(from, to) + 1);
  return [...new Map(range.map((word) => [word.id, word])).values()];
}

/** The timeline skips cut words. In the recording, split at hidden words and gaps between matches. */
function selectedPassages(
  words: readonly ScriptWord[],
  sourceOrder?: ReadonlyMap<string, number>,
) {
  const passages: { start: number; end: number }[] = [];
  let current: (typeof passages)[number] | undefined;
  let previous = -1;
  for (const word of words) {
    const index = sourceOrder?.get(word.id) ?? word.index;
    if (index !== previous + 1) current = undefined;
    previous = index;
    if (!sourceOrder && word.cut) continue;
    const start = sourceOrder ? word.start : (word.timelineStart ?? word.start);
    const end = sourceOrder ? word.end : (word.timelineEnd ?? word.end);
    if (!current) {
      current = { start, end };
      passages.push(current);
      continue;
    }
    current.start = Math.min(current.start, start);
    current.end = Math.max(current.end, end);
  }
  return passages;
}

function lineTime(line: ScriptLine, index: number, lines: ScriptLine[]) {
  if (!line.clip) return line.start === null ? "" : durationLabel(line.start);
  const { timecode } = line.clip;
  const second = timecode.slice(0, timecode.lastIndexOf(":") + 1);
  const shared =
    lines[index - 1]?.clip?.timecode.startsWith(second) ||
    lines[index + 1]?.clip?.timecode.startsWith(second);
  return (shared ? timecode : second.slice(0, -1))
    .replace(/^00:/, "")
    .replace(/^0/, "");
}

function sameTranscript(a: TranscriptView, b: TranscriptView) {
  return a.id === b.id && a.wordsVersion === b.wordsVersion;
}

type ScriptPause = { left: ScriptWord; right: ScriptWord; gap: number };
type PauseMarker = {
  label: string;
  pressed: boolean;
  compact?: boolean;
  cut?: boolean;
};
type PauseMarkers = ReadonlyMap<string, PauseMarker>;
const noWords: ScriptWord[] = [];

function scriptPauses(words: ScriptWord[], rate: number) {
  const placed = words.filter((word) => !word.cut);
  return placed.flatMap((word, index) => {
    const next = placed[index + 1];
    if (
      !next ||
      next.afterInsert ||
      next.soundBefore ||
      word.replay ||
      next.replay ||
      next.start < word.start
    )
      return [];
    const gap = next.timelineStart! - word.timelineEnd!;
    return tightenFrames(gap, TIGHTEN_LEAVE.min, rate) > 0
      ? [{ left: word, right: next, gap }]
      : [];
  });
}

const WordRun = memo(
  function WordRun({
    words,
    markers,
  }: {
    words: ScriptWord[];
    markers: PauseMarkers;
  }) {
    return (
      <span
        className="script-run"
        style={{
          "--characters": words.reduce(
            (sum, word) => sum + word.text.length + 1,
            0,
          ),
        }}
      >
        {/* The space between words is text, outside the buttons, so copying keeps it. */}
        {words.map((word) => {
          const marker = word.replay ? undefined : markers.get(word.id);
          return (
            <Fragment key={`${word.index}:${word.id}`}>
              <button
                className={word.cut ? "word-cut" : ""}
                aria-description={
                  word.cut ? "Cut from the timeline" : undefined
                }
                aria-pressed={false}
                aria-label={word.replay ? `${word.text} (repeated)` : undefined}
                data-word-id={word.id}
                data-word-index={word.index}
              >
                {word.text}
              </button>
              {!marker?.compact && " "}
              {marker && (
                <button
                  className="script-pause"
                  data-compact={marker.compact || undefined}
                  disabled={marker.cut}
                  aria-hidden={marker.cut}
                  data-pause-after={word.index}
                  data-duration={marker.label}
                  aria-label={`Pause ${marker.label}`}
                  aria-pressed={marker.pressed}
                  data-tip={
                    marker.compact
                      ? `Pause ${marker.label}. Select to shorten it`
                      : "Select this pause to shorten it"
                  }
                />
              )}
              {marker?.compact && " "}
            </Fragment>
          );
        })}
      </span>
    );
  },
  (before, after) =>
    before.words.length === after.words.length &&
    before.words.every((word, index) => {
      const next = after.words[index]!;
      return (
        word.index === next.index &&
        sameValue(before.markers.get(word.id), after.markers.get(next.id)) &&
        word.id === next.id &&
        word.text === next.text &&
        word.cut === next.cut &&
        word.replay === next.replay
      );
    }),
);

const TranscriptLine = memo(function TranscriptLine({
  line,
  time,
  hidden,
  markers,
  onTimeClick,
}: {
  line: ScriptLine;
  time: string;
  hidden: ReadonlySet<string>;
  markers: PauseMarkers;
  onTimeClick: (line: ScriptLine) => void;
}) {
  const shown = (word: ScriptWord) => !hidden.has(word.id);
  return (
    <div
      className="transcript-sentence"
      data-time={time}
      style={{
        "--characters": line.words.reduce(
          (sum, word) => (shown(word) ? sum + word.text.length + 1 : sum),
          0,
        ),
      }}
    >
      {line.clip ? (
        <button
          className="script-time"
          data-time={time}
          aria-label={`Select clip at ${line.clip.timecode}`}
          data-tip={line.clip.timecode}
          onClick={() => onTimeClick(line)}
        />
      ) : (
        <span className="script-time" data-time={time} />
      )}
      <p>
        {line.words.length ? (
          wordRuns(line.words).map((run, at) => {
            const words = hidden.size ? run.filter(shown) : run;
            return words.length ? (
              <WordRun key={at} words={words} markers={markers} />
            ) : null;
          })
        ) : (
          <span className="script-no-words">No words</span>
        )}
      </p>
    </div>
  );
});

/** Tightens the pauses between the selected words, or the whole script's, to one length. */
function TightenPauses({
  words,
  script,
  pauses,
  selectedPause,
  selectedIds,
  busy,
  onTighten,
}: {
  words: ScriptWord[];
  script: TranscriptView;
  pauses: ScriptPause[];
  selectedPause?: ScriptPause;
  selectedIds: ReadonlySet<string> | null;
  busy: boolean;
  onTighten: (leave: number, edges: TightenEdges) => void;
}) {
  const saved = useWorkspace((state) => state.tightenLeave);
  const [draft, setDraft] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const leave = draft ?? saved;
  const rate = useFps();
  const [included, setIncluded] = useState({ opening: false, ending: false });
  const ends = useMemo(() => {
    let first = Infinity;
    let last = -Infinity;
    for (const word of words) {
      if (word.timelineStart === null || word.timelineEnd === null) continue;
      first = Math.min(first, word.timelineStart);
      last = Math.max(last, word.timelineEnd);
    }
    if (!Number.isFinite(first) || script.start === null || script.end == null)
      return [];
    return [
      { edge: "opening" as const, label: "Opening", gap: first - script.start },
      { edge: "ending" as const, label: "Ending", gap: script.end - last },
    ].filter(({ gap }) => tightenFrames(gap, TIGHTEN_LEAVE.min, rate) > 0);
  }, [words, script, rate]);
  const offered = selectedIds || selectedPause ? [] : ends;
  const edges = offered
    .filter(
      ({ edge, gap }) => included[edge] && tightenFrames(gap, leave, rate) > 0,
    )
    .map(({ edge }) => edge);
  const gaps = selectedPause
    ? [selectedPause]
    : selectedIds
      ? pauses.filter(
          ({ left, right }) =>
            selectedIds.has(left.id) && selectedIds.has(right.id),
        )
      : pauses;
  const count =
    gaps.filter(({ gap }) => tightenFrames(gap, leave, rate) > 0).length +
    edges.length;
  const round = (value: number) => Math.round(value * 100) / 100;
  if (!gaps.length && !offered.length) return null;
  // With words selected, the bar holds only what acts on them, unless the length is being set.
  if (selectedIds && !count && draft === null && !focused) return null;
  const pauseCount = (n: number) => `${n} ${n === 1 ? "pause" : "pauses"}`;
  return (
    <>
      {offered.length > 0 && (
        <div className="script-ends">
          {offered.map(({ edge, gap, label }) => (
            <label key={edge} data-tip={`${label} ${gap.toFixed(1)} s`}>
              <input
                aria-label={`${label} ${gap.toFixed(1)} s`}
                type="checkbox"
                checked={included[edge]}
                disabled={busy || tightenFrames(gap, leave, rate) <= 0}
                onChange={(event) =>
                  setIncluded({ ...included, [edge]: event.target.checked })
                }
              />
              <span>
                {label} {gap.toFixed(1)} s
              </span>
              <span className="script-edge-short" aria-hidden>
                {edge === "opening" ? "Start" : "End"}
              </span>
            </label>
          ))}
        </div>
      )}
      <div
        className="script-tighten"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      >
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
        {count > 0 || selectedIds ? (
          <button
            className="text-button"
            disabled={busy || !count}
            data-longest={
              selectedIds ? `Tighten ${pauseCount(gaps.length)}` : undefined
            }
            {...((selectedIds || selectedPause) && {
              "data-tip": count
                ? `Tighten ${pauseCount(count)}`
                : "No pauses to tighten",
              ...scriptKeys("tighten"),
            })}
            onClick={() => {
              onTighten(leave, edges);
              setIncluded({ opening: false, ending: false });
            }}
          >
            <span>
              Tighten
              {count > 0 && (
                <span className="script-pause-count">{` ${pauseCount(count)}`}</span>
              )}
            </span>
          </button>
        ) : (
          <span>No pauses to tighten</span>
        )}
      </div>
    </>
  );
}

export const ScriptPanel = memo(function ScriptPanel({
  projectId,
  transcriptVersion,
  visible,
  onChange,
  onSeek,
  onAsk,
}: {
  projectId: string;
  transcriptVersion: string;
  visible: boolean;
  onChange: () => Promise<void>;
  onSeek: (
    time: number,
    compositionPath?: string,
    word?: TranscriptWord,
  ) => Promise<void>;
  onAsk: (prompt: string) => void;
}) {
  const [media, setMedia] = useState<MediaClip[] | null>(null);
  const [views, setViews] = useState<TranscriptView[]>([]);
  const [revisions, setRevisions] = useState<
    Record<string, string | undefined>
  >({});
  const [notice, setNotice] = useState("");
  const [lastCut, setLastCut] = useState<{
    at: string[];
    wordIds: string[];
  } | null>(null);
  const [unreadable, setUnreadable] = useState<TranscriptList["unreadable"]>(
    [],
  );
  const [captions, setCaptions] = useState<CaptionsView[]>([]);
  const [captionEdit, setCaptionEdit] = useState<
    | { kind: "text"; wordIds: string[][]; text: string }
    | { kind: "transform" }
    | null
  >(null);
  const [selectedClipKey, setSelectedClipKey] = useState("");
  const [selection, setSelected] = useState<ScriptWord[] | ScriptPause>([]);
  const selected = Array.isArray(selection) ? selection : noWords;
  const [job, setJob] = useState<TranscriptJob | null>(() =>
    readJob(projectId),
  );
  const [missing, setMissing] = useState<Extract<
    TranscriptFill,
    { status: "unavailable" }
  > | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const [panelBusy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pendingLayout, setPendingLayout] = useState<{
    transcriptId: string;
    change: CaptionLayout;
  }>();
  const [saves, setSaves] = useState<
    {
      script: TranscriptView;
      selection: typeof selection;
      actionWords: ScriptWord[];
      action: CutWords["action"];
      wordIds: string[];
    }[]
  >([]);
  const locked = panelBusy || !!pendingLayout;
  const busy = locked || saves.length > 0;
  const [error, setError] = useState<
    string | { message: string; below: boolean }
  >("");
  const [pollError, setPollError] = useState("");
  const [readError, setReadError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const anchor = useRef<ScriptWord | null>(null);
  // Only a plain click to seek yields its selection to playback.
  const seekSelection = useRef<ScriptWord[] | null>(null);
  useLayoutEffect(() => {
    if (captionEdit || selection !== seekSelection.current)
      seekSelection.current = null;
  }, [captionEdit, selection]);
  /** The moving end of the selection, opposite the anchor. */
  const focus = useRef<ScriptWord | null>(null);
  const focusedButton = useRef<HTMLElement | null>(null);
  const ignoreClick = useRef(false);
  const drag = useRef<{
    words: ScriptWord[];
    followsSave: boolean;
    stop: () => void;
  } | null>(null);
  const [stroke, setStroke] = useState<{
    action: "cut" | "restore";
    words: ScriptWord[];
  }>();
  const pendingTranscript = useRef<string | null>(null);

  const refreshRequest = useRef<AbortController | null>(null);
  const replies = useRef({ transcripts: 0, captions: 0 });
  const recordJob = useCallback(
    (value: TranscriptJob | null) => {
      if (value?.status === "running") pendingTranscript.current = null;
      if (value?.status === "complete" && value.filling)
        setNotice(value.message);
      if (
        value?.status === "complete" &&
        value.transcriptId &&
        !value.filling
      ) {
        pendingTranscript.current = value.transcriptId;
        setNotice(value.message);
      }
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

  // A transcription goes on when its window closes, and only the server remembers it then.
  useEffect(() => {
    if (readJob(projectId)) return;
    const request = new AbortController();
    void api(`/projects/${projectId}/running`, RunningWorkSchema, {
      signal: request.signal,
    })
      .then(({ transcription }) => {
        if (transcription && !request.signal.aborted) recordJob(transcription);
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted)
          setPollError(error instanceof Error ? error.message : String(error));
      });
    return () => request.abort();
  }, [projectId, recordJob]);

  // Each part reads again once its own read in flight lands, instead of cancelling it, so a change
  // that arrives mid-read still shows that read first and a slow media list holds back only itself.
  const lanes = useRef(
    new Map<string, { last: Promise<void>; queued: Promise<void> | null }>(),
  );
  const lastScripts = useRef<ReadCache<TranscriptList>>({});
  const refresh = useCallback(
    (afterSave?: Promise<unknown> | null) => {
      const read = <T,>(
        path: string,
        schema: z.ZodType<T>,
        show: (
          value: T,
          started: typeof replies.current,
          revision?: string,
        ) => void,
        reuse?: ReadCache<T>,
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
            // Another tab can undo a cut before our reply arrives. Read once after
            // the reply draws so it can't overwrite the newer state on disk.
            if (path === "/transcripts" && afterSave)
              await afterSave.catch(() => {});
            lane.queued = null;
            const signal = refreshRequest.current?.signal;
            const started = { ...replies.current };
            let revision: string | undefined;
            const value = await api(
              `/projects/${projectId}${path}`,
              schema,
              {
                signal,
                reuse,
              },
              (headers) => {
                revision = headers.get(SCRIPT_REVISION_HEADER) ?? undefined;
              },
            ).catch((error: unknown) => {
              if (!signal?.aborted) throw error;
              return null;
            });
            if (value !== null && !signal?.aborted)
              show(value, started, revision);
          });
        lane.queued = next;
        lane.last = next;
        return next;
      };
      // Each part shows as it arrives, so a struck word clears without waiting for the media list.
      return Promise.all([
        read("/media", MediaListSchema, (clips) => setMedia(clips.media)),
        read(
          "/transcripts",
          TranscriptListSchema,
          (scripts, started, revision) => {
            if (started.transcripts === replies.current.transcripts) {
              const versions = new URLSearchParams(revision);
              const seen = Object.fromEntries(
                scripts.transcripts.map(({ id, sourceFile }) => [
                  id,
                  versions.get(sourceFile) ?? scripts.revisions?.[sourceFile],
                ]),
              );
              setRevisions((current) =>
                sameValue(current, seen) ? current : seen,
              );
              // The save reply already showed the edit. Leave the words and their DOM alone
              // when the follow-up read brings back the same transcript.
              setViews((current) =>
                sameValue(current, scripts.transcripts)
                  ? current
                  : scripts.transcripts,
              );
              setUnreadable(scripts.unreadable);
            }
            const completed = scripts.transcripts.find(
              (transcript) => transcript.id === pendingTranscript.current,
            );
            if (completed) {
              setSelectedClipKey(clipKey(completed));
              pendingTranscript.current = null;
            }
          },
          lastScripts.current,
        ),
        read("/captions", CaptionsListSchema, (placed, started) => {
          if (started.captions === replies.current.captions)
            setCaptions(placed.captions);
        }),
      ]).then(
        () => setReadError(""),
        (error: unknown) =>
          setReadError(error instanceof Error ? error.message : String(error)),
      );
    },
    [projectId],
  );

  // An explicit refresh starts its reads over, so one that never answers can't hold it back.
  const reread = useCallback(() => {
    refreshRequest.current?.abort();
    refreshRequest.current = new AbortController();
    return refresh();
  }, [refresh]);

  useEffect(() => {
    if (!visible) return;
    refreshRequest.current = new AbortController();
    const changed = () => void refresh(savingScript.get(projectId));
    // A recording can belong to a composition other than the one in the viewer.
    const stop = subscribeFileChanges(projectId, ({ path }) => {
      if (/\.html?$/i.test(path)) changed();
    });
    const reconnect = subscribeProjectEvents(projectId, "reconnected", changed);
    return () => {
      stop();
      reconnect();
      refreshRequest.current?.abort();
    };
  }, [visible, projectId, refresh]);
  useEffect(() => {
    if (!visible) return;
    void refresh();
  }, [visible, refresh, transcriptVersion]);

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
  const choose = useCallback((key: string) => {
    setSelectedClipKey(key);
    setSelected([]);
    setError("");
    setNotice("");
    setLastCut(null);
  }, []);
  const asked = useWorkspace((state) => state.scriptTranscript);
  const askedTranscript = views.find(({ id }) => id === asked);
  useEffect(() => {
    if (!askedTranscript) return;
    choose(clipKey(askedTranscript));
    useWorkspace.setState({ scriptTranscript: null });
  }, [askedTranscript, choose]);
  const selectedIds = useMemo(
    () => new Set(selected.map((word) => word.id)),
    [selected],
  );
  const scripts = useMemo(
    () => new Map(views.map((view) => [clipKey(view), view])),
    [views],
  );
  const preferred =
    views.find((view) => view.audible) ??
    views.find((view) => view.start !== null) ??
    views[0];
  const selectedClip =
    clips.find((clip) => clipKey(clip) === selectedClipKey) ??
    (preferred && clips.find((clip) => clipKey(clip) === clipKey(preferred))) ??
    clips[0];
  // Media can arrive first. Keep the first script chosen, not the first file to load.
  if (!selectedClipKey && selectedClip && preferred)
    setSelectedClipKey(clipKey(selectedClip));
  const active = selectedClip && scripts.get(clipKey(selectedClip));
  const checking = active?.checkingPauses ? active.mediaPath : undefined;
  useEffect(() => {
    if (!visible || !checking) return;
    const request = new AbortController();
    const url = mediaAssetUrl(projectId, "peaks", checking);
    void fetchMediaReady(url, request.signal, 250, "HEAD", 1500)
      .then(() => {
        if (!request.signal.aborted) void refresh();
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted)
          setReadError(error instanceof Error ? error.message : String(error));
      });
    return () => request.abort();
  }, [visible, checking, projectId, refresh]);
  // Its scripts are left out while its timeline can't be read, so transcribing it again would fail.
  const offline = unreadable.find(
    ({ sourceFile }) => sourceFile === selectedClip?.sourceFile,
  );
  const stillCut = useMemo(() => {
    if (!active || !lastCut) return false;
    const ids = new Set(lastCut.wordIds);
    for (const word of active.words) if (word.cut) ids.delete(word.id);
    return ids.size === 0;
  }, [active, lastCut]);
  const shownNotice =
    stillCut && lastCut?.at.length
      ? `Also cut at ${lastCut.at.join(", ")}. ${notice}`.trim()
      : notice ||
        (active?.firstPassOnly ? "Some loops show only their first pass." : "");
  const activeCaptions = captions.find(
    (item) => item.transcriptId === active?.id,
  );
  const pendingChange =
    pendingLayout?.transcriptId === active?.id
      ? pendingLayout?.change
      : undefined;
  const layout = useWorkspace((state) => state.scriptLayout);
  const showCutWords = useWorkspace((state) => state.showCutWords);
  const showCutsInput = useRef<HTMLInputElement>(null);
  const hidden = useHiddenCuts(projectId, active);
  const rate = useFps();
  const leave = useWorkspace((state) => state.tightenLeave);
  const readingLayout = useRef<{
    view: TranscriptView;
    layout: typeof layout;
    script: ReturnType<typeof scriptLines>;
    originalPauses: ScriptPause[];
    keepPauses: boolean;
  } | null>(null);
  const page = useMemo(() => {
    if (!active || !hidden.ready) return null;
    const next = scriptLines(active, layout, showCutWords);
    const before = readingLayout.current;
    const script =
      showCutWords &&
      before &&
      sameTranscript(before.view, active) &&
      before.layout === layout
        ? keepWordRows(
            before.script,
            next,
            layout,
            before.view.clips.length !== active.clips.length,
          )
        : next;
    const pauses = checking ? [] : scriptPauses(script.words, rate);
    const originalPauses =
      before?.keepPauses && script !== next ? before.originalPauses : pauses;
    return { view: active, layout, script, pauses, originalPauses };
  }, [active, hidden.ready, layout, showCutWords, rate, checking]);
  // Once someone starts editing, late waveform results belong between the words.
  const keepPauses =
    !checking || !!stroke || saves.length > 0 || selected.length > 0;
  useLayoutEffect(() => {
    if (showCutWords && page) readingLayout.current = { ...page, keepPauses };
    else if (
      !page ||
      readingLayout.current?.view !== page.view ||
      readingLayout.current.layout !== page.layout
    )
      readingLayout.current = null;
  }, [page, showCutWords, keepPauses]);
  const { lines, words, playing, pauses, positions } = useMemo(() => {
    if (!page)
      return { lines: [], words: [], playing: 0, pauses: [], positions: null };
    if (!hidden.ids.size)
      return { ...page.script, pauses: page.pauses, positions: null };
    const visible = visibleScript(page.script, hidden.ids);
    return {
      ...visible,
      pauses: checking ? [] : scriptPauses(visible.words, rate),
    };
  }, [page, hidden.ids, rate, checking]);
  const visibleIndex = (index: number) =>
    positions ? positions[index] : index;
  const wordAt = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return null;
    const index =
      target.closest<HTMLElement>("[data-word-index]")?.dataset.wordIndex;
    return index === undefined ? null : (visibleIndex(Number(index)) ?? null);
  };
  const originalPauses = page?.originalPauses;
  const originalGaps = useMemo(() => {
    if (!originalPauses || originalPauses === pauses) return null;
    return new Map(
      originalPauses
        .filter(({ gap }) => tightenFrames(gap, leave, rate) > 0)
        .map(({ left, gap }) => [left.id, gap]),
    );
  }, [originalPauses, pauses, rate, leave]);
  const selectedPause = Array.isArray(selection)
    ? undefined
    : pauses.find(
        ({ left, right }) =>
          sameSourceWord(left, selection.left) &&
          sameSourceWord(right, selection.right),
      );
  if (!Array.isArray(selection) && !selectedPause) setSelected([]);
  const hasSelection = selected.length > 0 || selectedPause !== undefined;
  // New material can now overlap the selected words even if the words did not move.
  // Only our own queued Script saves may advance a selection's timeline.
  const picked = useRef<{
    selection: typeof selection;
    script: TranscriptView;
    revision?: string;
  } | null>(null);
  const seen = active && revisions[active.id];
  useLayoutEffect(() => {
    if (!active || !hasSelection) picked.current = null;
    else if (picked.current?.selection !== selection)
      picked.current = { selection, script: active, revision: seen };
  }, [active, hasSelection, selection, seen]);
  const markers = useMemo(() => {
    const result = new Map<string, PauseMarker>();
    for (const pause of pauses) {
      const pressed = pause === selectedPause;
      if (pressed || tightenFrames(pause.gap, leave, rate) > 0) {
        result.set(pause.left.id, {
          label: `${Number(pause.gap.toFixed(2))} s`,
          pressed,
          compact: !!originalGaps && !originalGaps.has(pause.left.id),
        });
      }
    }
    // Existing pause labels keep their place like cut words. New joins get a pause
    // mark in the space between words so the following text never wraps around it.
    if (originalGaps) {
      for (const word of words) {
        if (word.replay || result.has(word.id)) continue;
        const gap = originalGaps.get(word.id);
        if (gap !== undefined)
          result.set(word.id, {
            label: `${Number(gap.toFixed(2))} s`,
            pressed: false,
            cut: true,
          });
      }
    }
    return result;
  }, [pauses, selectedPause, leave, rate, originalGaps, words]);
  const captioned = useMemo(
    () => (active ? captionedWords(active) : []),
    [active],
  );
  const byId = useMemo(() => {
    const groups = new Map<string, ScriptWord[]>();
    for (const word of words) {
      const group = groups.get(word.id);
      if (group) group.push(word);
      else groups.set(word.id, [word]);
    }
    return groups;
  }, [words]);
  const locate = useCallback(
    (point: ScriptWord) => {
      const plays = byId.get(point.id);
      if (!plays || !sameSourceWord(plays[0]!, point)) return;
      if (plays.length === 1) return plays[0];
      return (
        plays.find(
          (word) =>
            word.clipId === point.clipId &&
            word.timelineStart === point.timelineStart,
        ) ??
        plays.find((word) => word.clipId === point.clipId) ??
        plays[0]
      );
    },
    [byId],
  );
  const selectedWords = useMemo(
    () => selected.flatMap((word) => locate(word) ?? []),
    [locate, selected],
  );
  if (selectedWords.length !== selected.length) setSelected(selectedWords);
  const sourceOrder = useMemo(
    () => new Map(active?.words.map(({ id }, index) => [id, index])),
    [active],
  );
  const captionToEdit = useMemo(() => {
    const [first] = selectedWords;
    if (!activeCaptions || !first) return null;
    if (selectedWords.length === 1)
      return first.cut
        ? null
        : {
            kind: "text" as const,
            wordIds: [[first.id]],
            text: activeCaptions.edits[first.id] || first.text,
          };
    const times = timesSaid(
      selectedWords.map(({ id, text }) => ({
        id,
        text: activeCaptions.edits[id] ?? text,
      })),
      MAX_CORRECTED_WORDS,
    );
    if (!active || !times) return null;
    // A name said around a cut "um" takes the "um" with it, so its words stay one run.
    const chosen = new Set(selectedWords.map(({ id }) => id));
    const runs = times.map((words) =>
      active.words.slice(
        sourceOrder.get(words[0]!.id),
        sourceOrder.get(words.at(-1)!.id)! + 1,
      ),
    );
    if (
      runs.some(
        (run, at) =>
          run.length < times[at]!.length ||
          run.length > MAX_CORRECTED_WORDS ||
          run.some(({ id, cut }) => !cut && !chosen.has(id)),
      )
    )
      return null;
    return {
      kind: "text" as const,
      wordIds: runs.map((run) => run.map(({ id }) => id)),
      text: bareWord(captionText(times[0]!.map(({ text }) => text).join(" "))),
    };
  }, [active, activeCaptions, selectedWords, sourceOrder]);
  // The last gesture on a word is what the reader sees, even before the first save lands.
  const pending = useMemo(() => {
    const result = new Map<string, "cut" | "restore">();
    for (const { script, action, wordIds } of saves) {
      if (!active || action === "tighten" || !sameTranscript(script, active))
        continue;
      for (const id of wordIds) result.set(id, action);
    }
    return result;
  }, [active, saves]);
  const canEditWords = !locked && (!saves.length || pending.size > 0);
  const lastSave = saves.at(-1);
  const savingSelection = lastSave?.selection === selection ? lastSave : null;
  const canEditSelection = canEditWords && !savingSelection;
  const isCut = useCallback(
    (word: ScriptWord) => {
      const action = pending.get(word.id);
      return action ? action === "cut" : word.cut;
    },
    [pending],
  );
  // A new selection sees the same cuts as the text under the pointer. The bar
  // that started the save keeps its controls until the edit is confirmed.
  const actionWords = useMemo(() => {
    if (!pending.size) return selectedWords;
    if (savingSelection) return savingSelection.actionWords;
    return selectedWords.map((word) => ({ ...word, cut: isCut(word) }));
  }, [pending, savingSelection, selectedWords, isCut]);
  const kept = actionWords.filter((word) => !word.cut).length;
  const removed = selectedWords.length - kept;
  const passages = useMemo(
    () => (removed ? selectedPassages(actionWords, sourceOrder) : []),
    [removed, actionWords, sourceOrder],
  );
  const count = selectedWords.length || playing;
  const cutsInView = hasSelection ? 0 : words.length - playing;
  const timed = kept ? selectedPassages(actionWords) : passages;
  const length = timed.reduce((sum, { start, end }) => sum + (end - start), 0);
  const selectionTime = selected.length
    ? `${length.toFixed(1)} s${kept > 0 && removed > 0 ? " kept" : ""}`
    : undefined;
  const onTimeClick = useCallback(
    (line: ScriptLine) => {
      if (!active || !line.clip) return;
      setSelected([]);
      anchor.current = focus.current = null;
      onSeek(line.clip.start, active.sourceFile);
      const { view, composition, selection, linkedSelection } =
        useTimeline.getState();
      if (view && composition === active.sourceFile)
        useTimeline.setState({
          selection: clickSelection(
            view.timeline,
            [],
            selection,
            line.clip.id,
            { toggle: false, range: false, alone: false },
            linkedSelection,
          ),
        });
    },
    [active, onSeek],
  );
  const { rows, timeWidth } = useMemo(() => {
    // Reserve the frame digits before a second cut lands in the same second.
    const duration = active?.words.at(-1)?.end ?? 0;
    let timeWidth =
      durationLabel(duration).length + (layout === "Cuts" ? 3 : 0);
    const rows = lines.map((line, index) => {
      const time = lineTime(line, index, lines);
      timeWidth = Math.max(timeWidth, time.length);
      return (
        <TranscriptLine
          key={line.words[0]?.index ?? line.clip?.id}
          line={line}
          time={time}
          hidden={hidden.ids}
          markers={markers}
          onTimeClick={onTimeClick}
        />
      );
    });
    return { rows, timeWidth };
  }, [lines, onTimeClick, markers, layout, active, hidden.ids]);
  const wordList = useRef<HTMLDivElement>(null);
  // A right-click can select the next word before the last cut finishes saving.
  useLayoutEffect(() => {
    refreshMenu(SCRIPT_WORD_MENU, () => {
      const panel = wordList.current?.closest(".script-panel");
      return visible && panel ? scriptWordMenu(panel) : [];
    });
  }, [busy, selectedWords, visible]);
  // Native focus and scrollIntoView must stop before the sticky controls, including Find.
  useLayoutEffect(() => {
    const list = wordList.current;
    const pane = list?.closest<HTMLElement>(".notebook-content");
    if (!visible || !list || !pane) return;
    const header = list.previousElementSibling;
    const footer = list.nextElementSibling;
    if (!(header instanceof HTMLElement && footer instanceof HTMLElement))
      return;
    const observer = new ResizeObserver(() => {
      const top = header.getBoundingClientRect().height;
      const bottom = footer.getBoundingClientRect().height;
      pane.style.scrollPaddingBlock = `${top}px ${bottom}px`;
      header.style.setProperty("--pinned-height", `${top}px`);
      footer.style.setProperty("--pinned-height", `${bottom}px`);
    });
    observer.observe(header);
    observer.observe(footer);
    return () => {
      observer.disconnect();
      pane.style.removeProperty("scroll-padding-block");
    };
  }, [visible, active?.id]);
  const buttons = useRef<NodeListOf<HTMLElement> | undefined>(undefined);
  const [query, setQuery] = useState<string | null>(null);
  const finding = query !== null;
  type ReadingPosition = { word: ScriptWord; top: number };
  const reading = useRef<
    (ReadingPosition & { inside?: ReadingPosition }) | null
  >(null);
  const folded = useRef<(ReadingPosition & { scroll: number }) | null>(null);
  const showPassage = useRef<readonly TranscriptWord[] | null>(null);
  const rememberPosition = (
    disappears?: (word: ScriptWord) => boolean,
    point = focus.current,
  ) => {
    const list = wordList.current;
    const pane = list?.closest(".notebook-content");
    const nodes = buttons.current;
    if (!list || !pane || !nodes || nodes.length !== words.length) return;
    if (folded.current && folded.current.scroll !== pane.scrollTop)
      folded.current = null;
    if (!pane.scrollTop) {
      reading.current = folded.current;
      return;
    }
    const header = list.previousElementSibling!.getBoundingClientRect();
    const footer = list.nextElementSibling!.getBoundingClientRect();
    const button = point && nodes[point.index];
    if (point && button && !disappears?.(point)) {
      const { top, bottom } = button.getBoundingClientRect();
      if (top >= header.bottom && bottom <= footer.top) {
        reading.current = { word: point, top };
        return;
      }
    }
    let low = 0;
    let high = words.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (nodes[mid]!.getBoundingClientRect().top < header.bottom)
        low = mid + 1;
      else high = mid;
    }
    if (!words[low]) return;
    const first = low;
    while (words[low] && disappears?.(words[low]!)) low++;
    const next = nodes[low]?.getBoundingClientRect();
    if (next && (first === low || next.bottom <= footer.top)) {
      reading.current = { word: words[low]!, top: next.top };
      return;
    }
    // The passage fills the screen. Centre the join and keep the reader's
    // place inside it in case they show it again without scrolling away.
    const inside = {
      word: words[first]!,
      top: nodes[first]!.getBoundingClientRect().top,
    };
    reading.current = {
      word: words[low] ?? inside.word,
      top: next ? (header.bottom + footer.top - next.height) / 2 : inside.top,
      inside,
    };
  };
  useLayoutEffect(() => {
    const list = wordList.current;
    buttons.current = list?.querySelectorAll<HTMLElement>("[data-word-id]");
    // A preceding cut can move the times under a Shift-drag. Its target is the
    // source words, which must still be in exactly the same order.
    const gesture = drag.current;
    const before = gesture?.words;
    if (
      before &&
      (before.length !== words.length ||
        before.some((word, i) => {
          const next = words[i]!;
          return (
            !sameSourceWord(word, next) ||
            (!gesture.followsSave &&
              (word.cut !== next.cut ||
                word.clipId !== next.clipId ||
                word.timelineStart !== next.timelineStart ||
                word.timelineEnd !== next.timelineEnd ||
                word.cutAt !== next.cutAt))
          );
        }))
    )
      drag.current?.stop();
  }, [words]);
  useLayoutEffect(() => {
    let frame: number | undefined;
    if (reading.current) {
      const { inside, word } = reading.current;
      const previous = folded.current;
      const revealed = previous && locate(previous.word);
      const found = revealed ?? locate(word);
      const top = previous && revealed ? previous.top : reading.current.top;
      folded.current = null;
      const pane = wordList.current?.closest(".notebook-content");
      const button = found && buttons.current?.[found.index];
      if (pane) {
        const align = () => {
          if (button)
            pane.scrollTop += button.getBoundingClientRect().top - top;
          if (inside) folded.current = { ...inside, scroll: pane.scrollTop };
        };
        align();
        frame = requestAnimationFrame(align);
      }
      reading.current = null;
    }
    const passage = showPassage.current;
    showPassage.current = null;
    const list = wordList.current;
    const shown: HTMLElement[] = [];
    if (passage && list && buttons.current) {
      for (const { id } of passage) {
        const word = byId.get(id)?.[0];
        const button = word && buttons.current[word.index];
        if (!button) continue;
        button.dataset.shown = "";
        shown.push(button);
      }
      const start = shown[0];
      const end = shown.at(-1);
      if (start && end) {
        const top = list.previousElementSibling!.getBoundingClientRect().bottom;
        const bottom = list.nextElementSibling!.getBoundingClientRect().top;
        const box = start.getBoundingClientRect();
        // Keep a nearby join or the reader's place inside a long cut.
        const offscreen =
          box.bottom > bottom || end.getBoundingClientRect().top < top;
        if (offscreen) {
          if (frame !== undefined) cancelAnimationFrame(frame);
          start.scrollIntoView({ block: "center" });
        }
        if (offscreen || box.top >= top)
          start.focus({ preventScroll: true, focusVisible: true });
      }
    }
    if (!selectedWords.length) {
      anchor.current = focus.current = null;
    } else if (anchor.current && focus.current) {
      const reverse = anchor.current.index > focus.current.index;
      anchor.current =
        locate(anchor.current) ?? selectedWords.at(reverse ? -1 : 0)!;
      focus.current =
        locate(focus.current) ?? selectedWords.at(reverse ? 0 : -1)!;
    }
    const last = focusedButton.current;
    if (last && !last.isConnected && document.activeElement === document.body) {
      if (focus.current)
        buttons.current?.[focus.current.index]?.focus({ preventScroll: true });
      else if (
        positions &&
        last.dataset.wordId &&
        hidden.ids.has(last.dataset.wordId)
      ) {
        // Hide removes the focused word. Keep the keyboard in Script without seeking.
        let at = Number(last.dataset.wordIndex) + 1;
        while (at < positions.length && positions[at] === undefined) at++;
        const next =
          buttons.current?.[positions[at] ?? words.length - 1] ??
          wordList.current?.parentElement?.querySelector<HTMLElement>(
            ".script-hidden",
          );
        next?.focus({ preventScroll: true });
      }
    }
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      for (const button of shown) delete button.dataset.shown;
    };
  }, [
    locate,
    selectedWords,
    positions,
    hidden.ids,
    words.length,
    finding,
    byId,
  ]);
  const pressed = useRef(new Set<HTMLElement>());
  const marked = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    // A word can play more than once. Mark every copy, but leave the shared part of a drag alone.
    function buttonsFor(ids: Iterable<string>) {
      const result = new Set<HTMLElement>();
      for (const id of ids) {
        for (const word of byId.get(id) ?? []) {
          const button = buttons.current?.[word.index];
          if (button) result.add(button);
        }
      }
      return result;
    }
    const next = buttonsFor((stroke?.words ?? selected).map(({ id }) => id));
    for (const button of pressed.current) {
      if (!next.has(button)) button.ariaPressed = "false";
    }
    for (const button of next) {
      if (!pressed.current.has(button)) button.ariaPressed = "true";
    }
    pressed.current = next;

    // Keep the strike preview on the edited words while saving, even if the selection moves.
    if (!stroke && !pending.size && !marked.current.size) return;
    const editing = buttonsFor(pending.keys());
    if (stroke) for (const button of next) editing.add(button);
    for (const button of marked.current) {
      if (!editing.has(button)) delete button.dataset.stroke;
    }
    for (const button of editing) {
      const action =
        stroke && next.has(button)
          ? stroke.action
          : pending.get(button.dataset.wordId!);
      if (action && button.dataset.stroke !== action)
        button.dataset.stroke = action;
    }
    marked.current = editing;
  }, [selected, byId, stroke, pending]);
  useLayoutEffect(
    () => () => drag.current?.stop(),
    [active?.id, active?.wordsVersion, layout, visible, locked],
  );
  const findInput = useRef<HTMLInputElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const lastFound = useRef<ScriptWord | null>(null);
  const [showRepeats, setShowRepeats] = useState(false);
  const repeats = useMemo(
    () => (query === "" ? findRepeats(words.filter((word) => !word.cut)) : []),
    [words, query],
  );
  const lookup = useMemo(
    () => (finding ? scriptSearch(words) : null),
    [words, finding],
  );
  const matches = useMemo(() => {
    if (!lookup || query === null) return [];
    return showRepeats ? repeats : lookup(query);
  }, [lookup, query, showRepeats, repeats]);
  const foundAt = matches.findIndex(
    (match) =>
      match.length === selectedWords.length &&
      match.every((word, at) => word.index === selectedWords[at]!.index),
  );
  const showWord = (word: ScriptWord) =>
    buttons.current?.[word.index]?.scrollIntoView({ block: "center" });
  const revealFirst = useRef(false);
  function find(text: string) {
    setQuery(text);
    setShowRepeats(false);
    lastFound.current = null;
    revealFirst.current = true;
  }
  function setShowCutWords(show: boolean) {
    rememberPosition(show ? undefined : (word) => word.cut);
    useWorkspace.setState({ showCutWords: show });
  }
  function openFind() {
    rememberPosition();
    setQuery("");
  }
  function closeFind() {
    rememberPosition();
    flushSync(() => {
      setQuery(null);
      setShowRepeats(false);
    });
    findButton.current?.focus({ preventScroll: true });
  }
  function stepFound(step: 1 | -1) {
    const last = lastFound.current;
    const after = (word: ScriptWord) =>
      !last ||
      word.index > last.index ||
      (word.index === last.index && word.id !== last.id);
    const next =
      step > 0
        ? (matches.find(([word]) => after(word!)) ?? matches[0])
        : (matches.findLast(([word]) => last && word!.index < last.index) ??
          matches.at(-1));
    if (!next) return;
    const word = next[0]!;
    lastFound.current = anchor.current = word;
    focus.current = next.at(-1)!;
    setSelected(next);
    showWord(word);
    seekTo(word);
  }
  function selectFound() {
    const found = matches.flat();
    anchor.current = found[0]!;
    focus.current = found.at(-1)!;
    setSelected([...new Map(found.map((word) => [word.id, word])).values()]);
  }
  useEffect(() => {
    if (finding) findInput.current?.focus({ preventScroll: true });
  }, [finding]);
  const highlighted = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    const next = new Set<HTMLElement>();
    for (const match of matches) {
      for (const word of match) {
        const button = buttons.current?.[word.index];
        if (button) next.add(button);
      }
    }
    for (const button of highlighted.current) {
      if (!next.has(button)) button.classList.remove("word-found");
    }
    for (const button of next) {
      if (!button.classList.contains("word-found"))
        button.classList.add("word-found");
    }
    highlighted.current = next;
    if (revealFirst.current) {
      revealFirst.current = false;
      const first = matches[0]?.[0];
      if (first) showWord(first);
    }
  }, [matches]);
  // A click in the text already shows where the reader wants to be. Opening
  // its timeline can move the clock more than once before it reaches the word.
  const positioning = useRef(0);
  const fromScript = useCallback(async (move: () => Promise<void> | void) => {
    positioning.current++;
    try {
      await move();
    } finally {
      positioning.current--;
    }
  }, []);
  /** Where the playhead was when Script last showed it. */
  const followed = useRef<{ script: string; frame: number } | null>(null);
  // The word under the playhead is marked on the page directly: the playhead moves every frame
  // of playback, and only a change of word touches the page. The page keeps that word in view,
  // unless someone scrolled away from it to read while the video plays.
  useEffect(() => {
    const list = wordList.current;
    if (!visible || !active || !list || !words.length) return;
    const onScreen = (word: Element | undefined) => {
      const box = word?.getBoundingClientRect();
      return (
        !!box &&
        box.bottom >
          list.previousElementSibling!.getBoundingClientRect().bottom &&
        box.top < list.nextElementSibling!.getBoundingClientRect().top
      );
    };
    const placed = words
      .flatMap(({ index, timelineStart: start, timelineEnd: end }) =>
        start === null || end === null ? [] : [{ index, start, end }],
      )
      .sort((a, b) => a.start - b.start);
    let marked: Element | null = null;
    let markedId: number | undefined;
    let near: Element | undefined;
    const mark = (moved: boolean) => {
      const { frame, fps, held } = transport.use.getState();
      const time = Math.round(frameTime(frame, fps) * 1_000_000) / 1_000_000;
      let low = 0;
      let high = placed.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (placed[middle]!.start <= time) low = middle + 1;
        else high = middle;
      }
      const found = placed[low - 1];
      const open = useTimeline.getState().composition === active.sourceFile;
      const word = open && found && time < found.end ? found : undefined;
      if (open) {
        followed.current = { script: active.id, frame };
        const nearest = buttons.current?.[(found ?? placed[0])?.index ?? -1];
        if (nearest !== near) {
          if (
            !held &&
            !positioning.current &&
            !drag.current &&
            (moved || onScreen(near)) &&
            !onScreen(nearest)
          )
            nearest?.scrollIntoView({ block: "center" });
          near = nearest;
        }
      }
      if (word?.index === markedId && (!marked || marked.isConnected)) return;
      markedId = word?.index;
      const current = word ? (buttons.current?.[word.index] ?? null) : null;
      marked?.removeAttribute("data-current");
      current?.setAttribute("data-current", "");
      marked = current;
    };
    mark(
      followed.current?.script !== active.id ||
        followed.current.frame !== transport.use.getState().frame,
    );
    const showPlayback = (running: boolean) => {
      list.toggleAttribute("data-playing", running);
      if (
        running &&
        seekSelection.current &&
        !drag.current &&
        useTimeline.getState().composition === active.sourceFile
      )
        setSelected([]);
    };
    showPlayback(velocity(transport.use.getState().state) !== 0);
    const stopFrames = transport.use.subscribe((state, previous) => {
      if (state.state !== previous.state)
        showPlayback(velocity(state.state) !== 0);
      if (state.frame === previous.frame && state.fps === previous.fps) return;
      const { num, den } = state.fps;
      const played =
        velocity(previous.state) !== 0 &&
        Math.abs(state.frame - previous.frame) * den <= num;
      mark(!played && state.corrections === previous.corrections);
    });
    const stopTimeline = useTimeline.subscribe((state, previous) => {
      if (state.composition !== previous.composition) mark(true);
    });
    return () => {
      stopFrames();
      stopTimeline();
      list.removeAttribute("data-playing");
      marked?.removeAttribute("data-current");
    };
  }, [visible, active, words]);
  /** Selects from the anchor through `to`, which becomes the moving end. */
  const extendTo = useCallback(
    (to: number) => {
      const from = anchor.current?.index;
      if (from === undefined || !words[from] || !words[to]) return;
      focus.current = words[to];
      setSelected(wordRange(words, from, to));
    },
    [words],
  );
  const seekTo = useCallback(
    (word: TranscriptWord | undefined, source: "text" | "caption" = "text") => {
      const time = word?.timelineStart ?? word?.cutAt;
      if (!active || time === undefined) return;
      const move = () => onSeek(time, active.sourceFile, word);
      if (source === "text") void fromScript(move);
      else void move();
    },
    [active, onSeek, fromScript],
  );
  const onWordClick = useCallback(
    (word: ScriptWord, extend: boolean, toggle: boolean) => {
      if (toggle && selectedWords.length === 1 && selectedWords[0] === word) {
        setSelected([]);
        return;
      }
      seekTo(word);
      if (extend && anchor.current !== null) {
        extendTo(word.index);
        return;
      }
      anchor.current = focus.current = word;
      const next = [word];
      seekSelection.current = toggle && !word.cut ? next : null;
      setSelected(next);
    },
    [seekTo, extendTo, selectedWords],
  );

  useLayoutEffect(() => {
    setSelected([]);
    anchor.current = null;
    focus.current = null;
  }, [active?.id, active?.wordsVersion]);
  useEffect(() => {
    if (!active?.id) return;
    setError("");
    setPollError("");
  }, [active?.id]);
  useEffect(() => setCaptionEdit(null), [selection]);
  function focusSelection() {
    if (focus.current)
      buttons.current?.[focus.current.index]?.focus({ preventScroll: true });
  }
  /** Goes back to the edited word, unless the person has moved on while the edit saved. */
  function closeCaptionEdit() {
    setCaptionEdit(null);
    const at = document.activeElement;
    if (at !== document.body && !at?.closest(".script-selection-bar")) return;
    focusSelection();
  }

  function saveLayout(change: CaptionLayout) {
    if (!activeCaptions) return;
    const { transcriptId, layout, style } = activeCaptions;
    const draft = { transcriptId, change: { ...pendingChange, ...change } };
    const next = { ...layout, ...draft.change };
    const paint =
      change.textColor || change.highlightColor
        ? captionPaint(style, next)
        : undefined;
    const settle =
      change.bottom !== undefined || change.fontSize !== undefined || paint
        ? previewCaption(transcriptId, next.bottom, next.fontSize, paint)
        : undefined;
    setPendingLayout(draft);
    setError("");
    void queueNoteChange(projectId, () =>
      editCaptions(projectId, { action: "layout", transcriptId, ...change }),
    )
      .then((saved) => {
        settle?.(true);
        replies.current.captions++;
        setCaptions((current) =>
          current.map((item) =>
            item.transcriptId === transcriptId ? saved : item,
          ),
        );
      })
      .catch((error: unknown) => {
        settle?.(false);
        setError(error instanceof Error ? error.message : String(error));
      })
      .finally(() =>
        setPendingLayout((current) =>
          current === draft ? undefined : current,
        ),
      );
  }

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

  const activeId = active?.id;
  useEffect(() => {
    setMissing(null);
    setSearch(null);
  }, [activeId, transcriptVersion]);
  useEffect(() => {
    if (
      !visible ||
      !activeId ||
      search !== activeId ||
      job?.status === "running"
    )
      return;
    let stale = false;
    const check = async () => {
      try {
        const result = await api(
          `/projects/${projectId}/transcripts/${activeId}/fill`,
          TranscriptFillSchema,
          json("POST"),
        );
        if (stale) return;
        if (result.status === "checking") {
          timer = setTimeout(check, 1500);
          return;
        }
        setSearch(null);
        if (result.status === "done") setNotice("No more words to check.");
        if (result.status === "started") recordJob(result.job);
        if (result.status === "unavailable") setMissing(result);
      } catch (error) {
        if (!stale) {
          setSearch(null);
          setError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    let timer = setTimeout(check, 0);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [visible, activeId, projectId, search, job?.status, recordJob]);

  async function transcribe() {
    if (!selectedClip || busy || job?.status === "running") return;
    setBusy(true);
    setStarting(true);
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
      setStarting(false);
    }
  }

  async function cut(
    input:
      | { action: "cut" | "restore" }
      | { action: "tighten"; leave: number; edges: TightenEdges },
    direct?: ScriptWord[],
    previous = savingScript.get(projectId),
  ) {
    const target = direct ?? selectedWords;
    const pause = input.action === "tighten" ? selectedPause : undefined;
    const changing = target.filter(
      (word) => isCut(word) === (input.action === "restore"),
    );
    const wordIds = pause
      ? [pause.left.id, pause.right.id]
      : changing.map((word) => word.id);
    const ready =
      input.action === "tighten"
        ? !busy
        : direct
          ? canEditWords
          : canEditSelection;
    if (
      !active ||
      !ready ||
      (!wordIds.length && (input.action !== "tighten" || hasSelection))
    )
      return;
    const choice = direct ? null : picked.current;
    const change = {
      action: input.action,
      wordIds,
      script: active,
      selection,
      actionWords,
    };
    setSaves((current) => [...current, change]);
    setError("");
    setNotice("");
    setLastCut(null);
    const first = input.action === "cut" ? changing[0] : undefined;
    // Join the history queue at release, so an immediate Undo follows every click.
    const edit = queueNoteChange(projectId, async () => {
      // A later gesture used the previous preview. Stop if it failed, and use
      // the saved times when deciding which splice the playhead should follow.
      const prior = await previous;
      const follows = prior && sameTranscript(prior.view, active);
      const word =
        follows && first
          ? prior.view.words.find((item) => item.id === first.id)
          : first;
      const expectedRevision = follows
        ? prior.revision
        : choice
          ? choice.revision
          : seen;
      if (
        !expectedRevision ||
        (choice && !sameTranscript(choice.script, active))
      )
        throw new Error("The script changed. Select the words again.");
      let entry: string | null = null;
      const { fps, frame } = transport.use.getState();
      const {
        removed,
        revision,
        notices,
        nearbyCaptions,
        left: _left,
        transcriptsTag,
        ...view
      } = await api(
        `/projects/${projectId}/transcripts/${active.id}/cuts`,
        transcriptChangesSchema(active),
        json("POST", {
          ...input,
          ...(wordIds.length && { wordIds }),
          expectedRevision,
          expectedWordsVersion: active.wordsVersion,
          positionsOnly: "runs",
          captionTimes: [
            frameTime(frame, fps),
            word?.timelineStart ?? [],
          ].flat(),
        }),
        (headers) => {
          entry = headers.get(EDIT_HISTORY_HEADER);
        },
      );
      if (transcriptsTag) {
        rememberRead(
          lastScripts.current,
          `/projects/${projectId}/transcripts`,
          transcriptsTag,
          { transcripts: [view], unreadable: [] },
        );
      }
      if (nearbyCaptions) keepCaptionLines(revision, nearbyCaptions);
      const middle =
        word && word.timelineStart !== null && word.timelineEnd !== null
          ? (word.timelineStart + word.timelineEnd) / 2
          : null;
      // Ranges are in the old timeline. Each splice moves by the cuts before it,
      // including copies the script doesn't show, such as a cold open.
      let closed = 0;
      let splice = pause ? removed[0]?.start : undefined;
      const also: string[] = [];
      for (const range of removed) {
        const at = range.start - closed;
        closed += range.end - range.start;
        if (range.also) also.push(timecode(at));
        if (middle !== null && range.start <= middle && middle < range.end)
          splice = at;
      }
      if (input.action === "restore") {
        const restored = view.words.find((item) => item.id === wordIds[0]);
        splice = restored?.timelineStart ?? undefined;
      }
      const saved =
        splice !== undefined && entry
          ? { splice, entry, revision }
          : input.action === "restore" || removed.length > 0;
      return { view, also, saved, notices, revision, expectedRevision };
    });
    savingScript.set(projectId, edit);
    try {
      const follow = () =>
        scriptEdits.setState({
          projectId,
          composition: active.sourceFile,
          cutAt:
            input.action === "restore" || pause || (first && target.length > 1)
              ? "selection"
              : direct
                ? "word"
                : first?.timelineStart,
          saved: edit.then(
            ({ saved }) => saved,
            (error: unknown) =>
              !previous &&
              error instanceof ApiError &&
              error.status >= 400 &&
              error.status < 500
                ? false
                : null,
          ),
        });
      if (direct && useTimeline.getState().composition !== active.sourceFile) {
        // The playhead must belong to this timeline before it can follow the saved splice.
        const first = direct[0]!;
        void fromScript(() =>
          openComposition(
            projectId,
            active.sourceFile,
            first.timelineStart ?? first.cutAt ?? 0,
            () => {
              // If Play is queued, let the viewer register the save before playback starts.
              if (transport.use.getState().starting) flushSync(follow);
              else follow();
            },
          ),
        );
      } else follow();
      const { view, also, saved, notices, revision, expectedRevision } =
        await edit;
      // The reply is the script after the cut, so it shows now rather than after the refresh
      // the edit starts, which waits behind the timeline and preview reloads.
      if (target.length) {
        const removed =
          !showCutWords && input.action === "cut" ? new Set(wordIds) : null;
        rememberPosition(
          removed ? (word) => removed.has(word.id) : undefined,
          direct?.[0] ?? focus.current,
        );
      }
      replies.current.transcripts++;
      if (
        picked.current?.revision === expectedRevision &&
        sameTranscript(picked.current.script, view)
      )
        picked.current.revision = revision;
      setRevisions((current) => ({ ...current, [view.id]: revision }));
      setViews((current) =>
        current.map((item) => (item.id === view.id ? view : item)),
      );
      setSelected((current) => (current === selection ? [] : current));
      if (input.action === "cut") setLastCut({ at: also, wordIds });
      if (input.action === "tighten" && !saved && !notices?.length)
        setNotice(`No pause is longer than ${input.leave} s.`);
      else if (notices?.length) {
        const message = notices.join(" ");
        if (input.action === "restore")
          showEditNote(active.sourceFile, `Words restored. ${message}`);
        else setNotice(message);
      }
    } catch (error) {
      if (savingScript.get(projectId) !== edit) return;
      if (drag.current?.followsSave) drag.current.stop();
      // A dropped reply can still mean the edit reached disk.
      void refresh();
      const word = direct?.[0] ?? focus.current ?? target[0];
      const button = word && buttons.current?.[word.index];
      const pane = button
        ?.closest(".notebook-content")
        ?.getBoundingClientRect();
      const message = error instanceof Error ? error.message : String(error);
      setError({
        message:
          error instanceof TypeError && message === "Failed to fetch"
            ? "Couldn't confirm the edit. Check before retrying."
            : message,
        below:
          !!button &&
          !!pane &&
          button.getBoundingClientRect().top < pane.top + pane.height / 2,
      });
    } finally {
      if (savingScript.get(projectId) === edit) savingScript.delete(projectId);
      setSaves((current) => current.filter((item) => item !== change));
    }
  }

  function askAboutSelection() {
    const first = selectedWords[0];
    if (!active || !first) return;
    const time = first.timelineStart ?? first.cutAt;
    const position =
      time === undefined
        ? "off the timeline"
        : first.cut
          ? `cut at ${timecode(time)}`
          : timecode(time);
    onAsk(
      `About this passage in ${active.sourceFile} (${position}), starting at ${timecode(first.start)} in ${active.mediaPath}:\n\n"${selectedWords.map((word) => word.text).join(" ")}"\n\n`,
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
        .bytes()
        .then(async (bytes) => {
          const text = decodeScript(bytes);
          const imported = await api(
            `/projects/${projectId}/transcripts/${format ? "subtitles" : "import"}`,
            TranscriptImportedSchema,
            json(
              "POST",
              format
                ? { ...selectedClip, format, text }
                : {
                    ...selectedClip,
                    ...transcriptPayload(JSON.parse(text)),
                    replace: !!active,
                  },
            ),
          );
          choose(clipKey(imported));
          const cleared = imported.captionCorrectionsCleared;
          const edited = imported.captionHandEditsReplaced;
          if (imported.replaced || imported.skippedWords)
            setNotice(
              [
                imported.replaced && "Replaced the script.",
                imported.skippedWords &&
                  `Skipped ${imported.skippedWords} words without usable times.`,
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
    [selectedClip, active, busy, projectId, onChange, choose],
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

  const hintedWord = useRef<HTMLElement | null>(null);
  const problem =
    (typeof error === "string" ? error : error.message) ||
    readError ||
    pollError;
  const below = typeof error !== "string" && error.below;
  const feedback = problem && (
    <div className="inline-error script-error" role="alert">
      <span>{problem}</span>
      {error && (
        <button
          className="icon-button"
          aria-label="Dismiss Script error"
          data-tip="Dismiss"
          onClick={() => {
            setError("");
            focusSelection();
          }}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
  const showTime = (target: EventTarget) => {
    const index = wordAt(target);
    if (index === null || !(target instanceof HTMLElement)) return;
    hintedWord.current = target;
    const word = words[index]!;
    const time = word.timelineStart;
    const where = pending.has(word.id)
      ? "Saving"
      : time === null
        ? "Cut from the timeline"
        : timecode(time);
    target.title = `${where} · Right-click for actions · Shift-click to ${isCut(word) ? "restore" : "cut"}`;
  };
  useLayoutEffect(() => {
    const target = hintedWord.current;
    if (target?.isConnected) showTime(target);
    else hintedWord.current = null;
  }, [pending, words]);
  return (
    <section
      className="script-panel"
      data-finding={(!!active && finding) || undefined}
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
          wordAt(event.target) !== null
        ) {
          event.preventDefault();
          if (focus.current === null) return;
          const word = words[focus.current.index + step];
          if (!word) return;
          extendTo(word.index);
          seekTo(word);
          buttons.current?.[word.index]?.focus();
          return;
        }
        const combo = comboOf(event);
        const onScript =
          event.target instanceof Element &&
          !!event.target.closest("[data-word-id], [data-pause-after]");
        if (
          // A cut clears the selection. Another X must not go on to lift a timeline clip.
          (hasSelection || (combo === "X" && onScript)) &&
          isScriptKey(combo) &&
          event.target instanceof Element &&
          event.currentTarget.contains(event.target) &&
          !isTyping(event.target) &&
          !event.target.closest("[role=menu]")
        ) {
          // A key whose button isn't offered does nothing, rather than edit the timeline.
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) scriptButton(event.currentTarget, combo)?.click();
          return;
        }
        if (
          !(event.key === "Delete" || event.key === "Backspace") ||
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLTextAreaElement
        )
          return;
        // After playback clears a word, Delete must not fall through to a selected timeline clip.
        if (!hasSelection && !onScript) return;
        event.preventDefault();
        event.stopPropagation();
        if (selectedPause) {
          if (
            !event.repeat &&
            tightenFrames(selectedPause.gap, leave, rate) > 0
          )
            void cut({ action: "tighten", leave, edges: [] });
          return;
        }
        if (kept) void cut({ action: "cut" });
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
                    hint: scripts.has(clipKey(clip)) ? "Transcript" : undefined,
                  }))
                : [{ value: "", label: "No audio or video clips" }]
            }
          />
          {active && (
            <>
              <button
                className="icon-button"
                aria-label="Find missing words"
                data-tip="Find missing words and add them to Script"
                disabled={busy || !!search || job?.status === "running"}
                onClick={() => {
                  setError("");
                  setMissing(null);
                  setNotice("");
                  setSearch(active.id);
                }}
              >
                <Waveform size={14} />
              </button>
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
                onClick={() => void reread()}
              >
                <ArrowClockwise size={14} />
              </button>
            </>
          )}
        </div>
        {!active && !offline && (
          <p className="script-empty">
            No transcript attached to this footage. Import the full recording’s
            transcript or transcribe it here.
          </p>
        )}
        {!active && !offline && (
          <button
            className="primary-button"
            disabled={!selectedClip || busy || job?.status === "running"}
            onClick={() => void transcribe()}
          >
            <Waveform />
            {starting || job?.status === "running"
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
          <progress aria-label={job.message} max={1} value={job.progress} />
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
      {!active && feedback}
      {offline && <p className="script-empty">{offline.reason}</p>}
      {missing && activeId && (
        <div className="script-notice script-gaps">
          <details>
            <summary>
              Audio without words at{" "}
              {durationLabel(Math.floor(missing.gaps[0]!.start))}
              {missing.gaps.length > 1
                ? ` and ${missing.gaps.length - 1} more ${missing.gaps.length === 2 ? "spot" : "spots"}`
                : ""}
            </summary>
            <p>{missing.reason}</p>
            <p>
              In the recording:{" "}
              {missing.gaps
                .map(
                  ({ start, end }) =>
                    `${timecode(start)}\u2060–\u2060${timecode(end)}`,
                )
                .join(", ")}
            </p>
          </details>
          <button
            className="icon-button"
            aria-label="Dismiss audio without words"
            title="Dismiss until the recording or script changes"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api(
                  `/projects/${projectId}/transcripts/${activeId}/fill?dismiss=${missing.check}`,
                  TranscriptFillSchema,
                  json("POST"),
                );
                setMissing((current) => (current === missing ? null : current));
              }, false)
            }
          >
            <X size={14} />
          </button>
        </div>
      )}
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
            words={captioned}
            onSeek={(word) => seekTo(word, "caption")}
            visible={visible}
            captions={activeCaptions}
            busy={busy}
            pendingLayout={pendingChange}
            onLayout={saveLayout}
            run={run}
          />
          <div className="script-layout" data-tip-above="">
            {query === null ? (
              <>
                <div
                  className="panel-views"
                  role="group"
                  aria-label="Script layout"
                >
                  {(["Cuts", "Paragraphs"] as const).map((choice) => (
                    <button
                      key={choice}
                      className="panel-view"
                      aria-pressed={layout === choice}
                      onClick={() => {
                        if (layout === choice) return;
                        rememberPosition();
                        useWorkspace.setState({ scriptLayout: choice });
                      }}
                    >
                      {choice}
                    </button>
                  ))}
                </div>
                <label className="script-full">
                  <input
                    ref={showCutsInput}
                    type="checkbox"
                    aria-label="Show cut words"
                    checked={showCutWords}
                    onChange={(event) => setShowCutWords(event.target.checked)}
                  />
                  <span className="script-full-detail">Show cut words</span>
                  <span className="script-full-short">Show cuts</span>
                </label>
                <button
                  ref={findButton}
                  className="icon-button"
                  aria-label="Find in script"
                  aria-keyshortcuts={findShortcut}
                  data-tip="Find in script"
                  data-tip-keys={findShortcut.replace("Control", "Ctrl")}
                  onClick={openFind}
                >
                  <MagnifyingGlass />
                </button>
              </>
            ) : (
              <div
                className="script-find"
                role="search"
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  event.stopPropagation();
                  closeFind();
                }}
              >
                <div className="media-search">
                  <MagnifyingGlass aria-hidden />
                  <input
                    ref={findInput}
                    type="search"
                    aria-label="Find in script"
                    aria-keyshortcuts={findShortcut}
                    placeholder="Find in script"
                    spellCheck={false}
                    autoComplete="off"
                    value={query}
                    onChange={(event) => find(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== "Enter" ||
                        event.nativeEvent.isComposing
                      )
                        return;
                      event.preventDefault();
                      event.stopPropagation();
                      stepFound(event.shiftKey ? -1 : 1);
                    }}
                  />
                </div>
                <button
                  className="text-button"
                  aria-keyshortcuts="Escape"
                  onClick={closeFind}
                >
                  Done
                </button>
                <div className="script-find-actions">
                  {(repeats.length > 0 || showRepeats) && (
                    <button
                      className="text-button"
                      aria-pressed={showRepeats}
                      data-tip="Words said twice in a row"
                      onClick={() => {
                        setShowRepeats(!showRepeats);
                        lastFound.current = null;
                        revealFirst.current = !showRepeats;
                      }}
                    >
                      Repeats
                    </button>
                  )}
                  {(query.trim() || showRepeats) && (
                    <span role="status">
                      {foundAt >= 0
                        ? `${foundAt + 1} of ${matches.length}`
                        : matches.length || "None"}
                    </span>
                  )}
                  <button
                    className="icon-button script-find-previous"
                    aria-label="Previous match"
                    data-tip="Previous match"
                    data-tip-keys="Shift+Enter"
                    disabled={!matches.length}
                    onClick={() => stepFound(-1)}
                  >
                    <CaretUp size={14} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label="Next match"
                    data-tip="Next match"
                    data-tip-keys="Enter"
                    disabled={!matches.length}
                    onClick={() => stepFound(1)}
                  >
                    <CaretDown size={14} />
                  </button>
                  <button
                    className="text-button"
                    disabled={!matches.length}
                    onClick={selectFound}
                  >
                    Select all
                  </button>
                </div>
              </div>
            )}
            {!below && feedback}
          </div>
          <div
            ref={wordList}
            className="transcript-words"
            style={{ "--time-width": `${timeWidth}ch` }}
            aria-label="Transcript words"
            data-selecting={hasSelection || !!stroke || undefined}
            aria-busy={busy}
            onMouseOver={(event) => showTime(event.target)}
            onFocus={(event) => {
              focusedButton.current = event.target;
              showTime(event.target);
            }}
            onBlur={(event) => {
              if (event.relatedTarget) focusedButton.current = null;
            }}
            onClick={(event) => {
              // Space can also send a keyboard click while the mouse button is held.
              if (drag.current || (event.detail && ignoreClick.current)) return;
              if (
                event.target instanceof HTMLElement &&
                event.target.hasAttribute("data-pause-after")
              ) {
                const index = visibleIndex(
                  Number(event.target.dataset.pauseAfter),
                );
                if (index === undefined) return;
                const pause = pauses.find((item) => item.left.index === index);
                if (!pause) return;
                setSelected(pause === selectedPause ? [] : pause);
                if (pause !== selectedPause) seekTo(words[index]);
                return;
              }
              const index = wordAt(event.target);
              if (index !== null)
                onWordClick(
                  words[index]!,
                  event.ctrlKey || event.metaKey,
                  event.detail > 0 &&
                    !event.shiftKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey,
                );
            }}
            onKeyDown={(event) => {
              // Tab then Space selects a word or pause. After a click, Space controls the viewer.
              if (
                !event.defaultPrevented &&
                comboOf(event) === "Space" &&
                event.target instanceof HTMLElement &&
                (event.target.hasAttribute("data-word-id") ||
                  event.target.hasAttribute("data-pause-after")) &&
                (event.target.ariaPressed === "true" ||
                  !reachedByKeyboard(event.target))
              ) {
                event.preventDefault();
                if (!event.repeat) runAction("controlPlayToggle");
                return;
              }
              if (
                selected.length &&
                (event.ctrlKey || event.metaKey) &&
                event.key.toLowerCase() === "c"
              )
                event.stopPropagation();
            }}
            onCopy={(event) => {
              if (!selected.length || !window.getSelection()?.isCollapsed)
                return;
              event.preventDefault();
              event.clipboardData.setData(
                "text/plain",
                words
                  .filter((word) => selectedIds.has(word.id))
                  .map((word) => word.text)
                  .join(" "),
              );
            }}
            onContextMenu={(event) => {
              const index = wordAt(event.target);
              if (index === null || !(event.target instanceof HTMLElement))
                return;
              event.preventDefault();
              if (drag.current || (busy && !savingScript.has(projectId)))
                return;
              const word = words[index]!;
              event.target.focus({ preventScroll: true });
              const inSelection = selectedIds.has(word.id);
              if (!inSelection) anchor.current = focus.current = word;
              // The menu reads the bar's buttons. Renew a selection made during a save
              // so the completion of the old edit cannot clear it.
              if (!inSelection || busy)
                flushSync(() =>
                  setSelected(inSelection ? [...selectedWords] : [word]),
                );
              let selection;
              if (inSelection && selectedWords.length > 1 && buttons.current) {
                const first = buttons.current[selectedWords[0]!.index]!;
                const last = buttons.current[selectedWords.at(-1)!.index]!;
                selection = {
                  top: first.getBoundingClientRect().top,
                  bottom: last.getBoundingClientRect().bottom,
                };
              }
              openMenu(
                event.target,
                SCRIPT_WORD_MENU,
                scriptWordMenu(event.currentTarget.closest(".script-panel")!),
                event.button < 0,
                false,
                event.target,
                { localKeys: true, selection },
              );
            }}
            onMouseDown={(event) => {
              const start = wordAt(event.target);
              if (event.button !== 0) return;
              if (start === null) {
                ignoreClick.current = false;
                return;
              }
              // Keep native selection out of the drag, but preserve keyboard focus.
              event.preventDefault();
              if (event.target instanceof Element)
                event.target.closest("button")?.focus({ preventScroll: true });
              const list = event.currentTarget;
              const extend = event.ctrlKey || event.metaKey;
              const direct = event.shiftKey && !extend && !event.altKey;
              drag.current?.stop();
              ignoreClick.current = direct;
              if (direct && !canEditWords) return;
              // A save can finish between press and release. Keep the word times
              // for the new splice relative to that edit even on a long press.
              const previous = savingScript.get(projectId);
              const first = words[start]!;
              const from = { x: event.clientX, y: event.clientY };
              const restore = isCut(first);
              const action = restore ? "restore" : "cut";
              let over: number | null = null;
              let target = [first];
              const onText = (node: EventTarget | null) =>
                node instanceof Element &&
                list.contains(node) &&
                !!node.closest(".transcript-sentence");
              let inside = true;
              if (direct) {
                useWorkspace.setState({ gesture: true });
                setStroke({ action, words: target });
              }
              const pointAt = (node: EventTarget | null) => {
                if (direct && !onText(node)) {
                  if (inside) setStroke(undefined);
                  inside = false;
                  return false;
                }
                const word = wordAt(node) ?? over ?? start;
                if (word === over && inside) return true;
                inside = true;
                if (direct) {
                  // The first word sets the intent for the entire stroke, in either direction.
                  target = wordRange(words, start, word).filter(
                    (w) => isCut(w) === restore,
                  );
                  setStroke({ action, words: target });
                } else {
                  if (over === null && (!extend || !anchor.current))
                    anchor.current = first;
                  extendTo(word);
                }
                over = word;
                return true;
              };
              const scroll = followWordDrag(list, from.y, pointAt);
              const dragging = (at: MouseEvent) =>
                over !== null ||
                Math.hypot(at.clientX - from.x, at.clientY - from.y) >=
                  DRAG_THRESHOLD;
              const move = (moved: MouseEvent) => {
                if (!(moved.buttons & 1)) return stop();
                if (dragging(moved)) scroll.move(moved);
              };
              const release = (up: MouseEvent) => {
                if (up.button !== 0) return;
                const onScript = onText(up.target);
                if (onScript && dragging(up)) scroll.move(up);
                stop();
                if (direct) {
                  if (onScript) {
                    if (hasSelection) setSelected([]);
                    void cut({ action }, target, previous);
                  }
                } else if (over !== null) {
                  ignoreClick.current = true;
                  seekTo(words[over]);
                }
              };
              const escape = (key: KeyboardEvent) => {
                if (key.key !== "Escape") return;
                stop();
                if (!direct) return;
                key.preventDefault();
                key.stopImmediatePropagation();
              };
              const stop = () => {
                drag.current = null;
                scroll.stop();
                if (direct) {
                  useWorkspace.setState({ gesture: false });
                  setStroke(undefined);
                }
                window.removeEventListener("mousemove", move);
                window.removeEventListener("mouseup", release);
                window.removeEventListener("blur", stop);
                window.removeEventListener("keydown", escape, true);
              };
              drag.current = { words, followsSave: direct && !!previous, stop };
              window.addEventListener("mousemove", move);
              window.addEventListener("mouseup", release);
              window.addEventListener("blur", stop);
              window.addEventListener("keydown", escape, true);
            }}
          >
            {rows}
          </div>
        </>
      )}
      {active && (
        <div className="script-selection-bar">
          {below && feedback}
          <div className="script-summary">
            {selectedPause ? (
              <span className="script-count">
                Pause {markers.get(selectedPause.left.id)?.label}
              </span>
            ) : (
              <span
                className="script-count"
                data-tip={
                  cutsInView > 0 && hidden.ids.size
                    ? `${cutsInView} cut ${cutsInView === 1 ? "word" : "words"} shown · ${hidden.ids.size} hidden`
                    : selectionTime
                }
              >
                {count} {count === 1 ? "word" : "words"}
                {selectionTime && <span>, {selectionTime}</span>}
                {cutsInView > 0 && <span>, {cutsInView} cut</span>}
              </span>
            )}
            {showCutWords && !hasSelection && hidden.ids.size > 0 && (
              <MenuButton
                label="Hidden cut words"
                name={`${hidden.ids.size} hidden`}
                end
                search={
                  hidden.runs.length > 6
                    ? "Search hidden words or time"
                    : undefined
                }
                className="text-button script-hidden"
                tip="Show hidden words, most recently hidden first"
                items={() => [
                  ...hidden.runs.map((run) => {
                    const first = run[0]!;
                    const at = sourceOrder.get(first.id)!;
                    const words = run.length === 1 ? active.words : undefined;
                    return {
                      label: run.map((word) => word.text).join(" "),
                      passage: {
                        timecode: timecode(first.start),
                        before: words?.[at - 1]?.text,
                        after: words?.[at + 1]?.text,
                      },
                      run: () => {
                        showPassage.current = run;
                        rememberPosition();
                        hidden.show(run);
                      },
                    };
                  }),
                  "separator",
                  {
                    label: "Show all hidden words",
                    searchable: false,
                    run: () => {
                      rememberPosition();
                      hidden.show();
                    },
                  },
                ]}
              >
                <EyeSlash aria-hidden size={14} />
                {hidden.ids.size} <span>hidden</span>
                <CaretDown aria-hidden size={11} />
              </MenuButton>
            )}
            {!showCutWords && !hasSelection && stillCut && (
              <>
                <span className="sr-only" role="status">
                  Undo or turn on Show cut words to restore.
                </span>
                <button
                  className="text-button"
                  data-tip="Show cut words to restore them"
                  onClick={() => {
                    showCutsInput.current?.focus({ preventScroll: true });
                    setShowCutWords(true);
                  }}
                >
                  <Eye aria-hidden size={14} />
                  Show cuts
                </button>
              </>
            )}
            {selectedWords.length > 0 && (
              <>
                <button
                  className="text-button script-ask"
                  data-tip="Ask agent about the selection"
                  aria-label="Ask agent"
                  onClick={askAboutSelection}
                >
                  <ChatText size={15} aria-hidden />
                  <span>Ask agent</span>
                </button>
                {activeCaptions && (
                  <MenuButton
                    className="icon-button"
                    label="Caption"
                    name="Caption"
                    tip="Caption"
                    end
                    items={() => [
                      ...(captionToEdit
                        ? [
                            {
                              label:
                                captionToEdit.wordIds.length > 1
                                  ? `Edit ${captionToEdit.wordIds.length} captions`
                                  : "Edit caption",
                              disabled: busy,
                              run: () => setCaptionEdit(captionToEdit),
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
            {hasSelection && (
              <button
                className="icon-button"
                aria-label="Clear"
                data-tip="Clear selection"
                {...scriptKeys("clear")}
                onClick={() => setSelected([])}
              >
                <X size={14} />
              </button>
            )}
          </div>
          {selectedWords.length > 0 && (
            <div
              className="script-word-actions"
              onClickCapture={(event) => {
                // Return pointer actions to the words, so X cannot lift a selected clip.
                // Keyboard activation leaves Listen focused for a second press to stop.
                if (event.detail && event.target !== event.currentTarget)
                  focusSelection();
              }}
              data-mixed={!!(kept && removed) || undefined}
              data-long={count >= 1_000 || undefined}
            >
              {kept > 0 && (
                <button
                  className="text-button"
                  disabled={!canEditSelection}
                  data-tip="Cut selected words"
                  aria-label={removed > 0 ? `Cut ${kept}` : "Cut"}
                  {...scriptKeys("cut")}
                  onClick={() => void cut({ action: "cut" })}
                >
                  <Scissors aria-hidden size={15} />
                  <span>
                    Cut
                    {removed > 0 && (
                      <span className="script-action-count">{` ${kept}`}</span>
                    )}
                  </span>
                </button>
              )}
              {removed > 0 && visible && (
                <ListenToCut
                  disabled={busy}
                  key={JSON.stringify([
                    active.id,
                    active.mediaPath,
                    count,
                    passages,
                  ])}
                  projectId={projectId}
                  path={active.mediaPath}
                  passages={passages}
                  hidden={hidden.runs}
                  single={count === 1}
                  onError={setError}
                />
              )}
              {removed > 0 && (
                <button
                  className="text-button"
                  disabled={busy}
                  data-tip="Hide selected cut words in Script"
                  {...scriptKeys("hide")}
                  onClick={() => {
                    rememberPosition(
                      (word) => word.cut && selectedIds.has(word.id),
                    );
                    hidden.hide(selectedWords);
                    setSelected([]);
                  }}
                >
                  <EyeSlash aria-hidden size={15} />
                  <span>
                    Hide
                    {kept > 0 && (
                      <span className="script-action-count">{` ${removed}`}</span>
                    )}
                  </span>
                </button>
              )}
              {removed > 0 && (
                <button
                  className="text-button"
                  disabled={!canEditSelection}
                  data-tip="Restore selected cut words"
                  {...scriptKeys("restore")}
                  onClick={() => void cut({ action: "restore" })}
                >
                  <ArrowCounterClockwise aria-hidden size={15} />
                  <span>
                    Restore
                    {kept > 0 && (
                      <span className="script-action-count">{` ${removed}`}</span>
                    )}
                  </span>
                </button>
              )}
            </div>
          )}
          <TightenPauses
            key={active.id}
            script={active}
            words={words}
            pauses={pauses}
            selectedPause={selectedPause}
            selectedIds={selected.length ? selectedIds : null}
            busy={busy || !!checking}
            onTighten={(leave, edges) =>
              void cut({ action: "tighten", leave, edges })
            }
          />
          {captionEdit?.kind === "text" && active && (
            <form
              className="script-caption-edit"
              onSubmit={(event) => {
                event.preventDefault();
                const edit = captionEdit;
                const words = edit.wordIds.flat();
                run(() =>
                  editCaptions(projectId, {
                    transcriptId: active.id,
                    text: edit.text,
                    ...(words.length > 1
                      ? { action: "words", wordIds: edit.wordIds }
                      : { action: "word", wordId: words[0]! }),
                  }).then(closeCaptionEdit),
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
                  closeCaptionEdit();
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
              wordIds={[...selectedIds]}
              busy={busy}
              onCancel={closeCaptionEdit}
              onApply={(transform) =>
                run(() =>
                  editCaptions(projectId, {
                    action: "transform",
                    transcriptId: active.id,
                    wordIds: [...selectedIds],
                    transform,
                  }).then(closeCaptionEdit),
                )
              }
            />
          )}
          {stroke && (
            <div className="script-stroke">
              <strong>
                Release to {stroke.action} {stroke.words.length}{" "}
                {stroke.words.length === 1 ? "word" : "words"}
              </strong>
              Esc to cancel
            </div>
          )}
        </div>
      )}
    </section>
  );
});
