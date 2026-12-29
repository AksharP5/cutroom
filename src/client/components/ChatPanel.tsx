import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowUp,
  ChatCircle,
  ListPlus,
  Paperclip,
  PencilSimple,
  X,
} from "@phosphor-icons/react";
import { z } from "zod";
import {
  AGENT_ATTACHMENT_LIMIT,
  agentPermissionsSchema,
  agentProviderSchema,
  agentCapabilitiesSchema,
  agentEventEnvelopeSchema,
  agentSessionSchema,
  agentSessionSummarySchema,
  type AgentCapabilities,
  type AgentEvent,
  type AgentProvider,
  type AgentResponse,
  type AgentTurn,
  type AgentSession,
  type AgentSessionSummary,
  type ConfigureAgentSession,
  type AgentSkill,
} from "../../shared/agent";
import type { Project } from "../../shared/project";
import type { ReviewItem } from "../../shared/review";
import { ApiError, api, json } from "../api";
import { EventStream } from "../eventStream";
import { sameValue } from "../edit/anchors";
import { useWorkspace } from "../workspace";
import { EditorToolsContext } from "../edit/editorTools";
import { keymap, runAction } from "../keymap";
import { ModelMenu, providerNames, selectedModel } from "./chat/ModelMenu";
import { ChatList, RecentChats, chatIsBusy } from "./chat/ChatList";
import { openNativeChat } from "./chat/SharedChats";
import { Attachments } from "./chat/Attachments";
import { FailureDetail } from "./chat/FailureDetail";
import { RequestCard } from "./chat/RequestCard";
import type { Transcript } from "./chat/Transcript";
import { chatClock } from "./chat/clock";
import { waitForNoteCaptures } from "../edit/noteStore";

const sessionListSchema = z.object({
  sessions: z.array(agentSessionSummarySchema),
});
const receiptSchema = agentSessionSchema
  .pick({ id: true })
  .extend({ queued: z.boolean().optional() });
const deletedSchema = z.object({ deleted: z.literal(true) });

function chatAction(
  path: string,
  method: "POST" | "DELETE",
  body?: AgentResponse | AgentTurn,
) {
  return api(path, receiptSchema, {
    ...json(method, body),
    headers: { Prefer: "return=minimal" },
  });
}

function lastChatKey(projectId: string) {
  return `cutroom:chat:${projectId}`;
}

function lastChat(projectId: string, chats: AgentSessionSummary[]) {
  try {
    const id = localStorage.getItem(lastChatKey(projectId));
    return chats.find((chat) => chat.id === id) ?? chats[0];
  } catch {
    return chats[0];
  }
}
const modelChoiceSchema = agentSessionSchema.pick({
  model: true,
  effort: true,
});
type ModelChoice = z.infer<typeof modelChoiceSchema>;

function modelChoiceKey(projectId: string, provider: AgentProvider) {
  return `cutroom:model:${projectId}:${provider}`;
}

function readModelChoice(
  projectId: string,
  provider: AgentProvider,
): ModelChoice {
  try {
    return (
      modelChoiceSchema.safeParse(
        JSON.parse(
          localStorage.getItem(modelChoiceKey(projectId, provider)) ?? "null",
        ),
      ).data ?? {}
    );
  } catch {
    return {};
  }
}

const draftSchema = z.object({
  version: z.literal(1),
  text: z.string(),
  attachments: z.array(z.string()),
  skillChoices: z
    .record(
      z.string(),
      z.object({ provider: agentProviderSchema, path: z.string() }),
    )
    .default({}),
});

type Draft = z.infer<typeof draftSchema>;
// A project can be reopened while its previous composer is still sending.
const restoredComposers = new Map<string, (sent: Draft) => void>();

const skillMentions = (text: string) =>
  new Set(text.match(/\$[\w:/.-]+/g)?.map((mention) => mention.slice(1)));

function readDraft(projectId: string) {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(`cutroom:draft:${projectId}`) ?? "null",
    );
    return draftSchema.safeParse(value).data;
  } catch {
    return undefined;
  }
}

function discardSavedDraft(projectId: string, expected: Draft | undefined) {
  if (!expected || !sameValue(readDraft(projectId), expected)) return;
  try {
    localStorage.removeItem(`cutroom:draft:${projectId}`);
  } catch {
    /* A successful send still clears the open composer without storage. */
  }
}

type ChatState =
  | { phase: "restoring" }
  | { phase: "new" }
  | { phase: "loading"; selected: AgentSessionSummary }
  | { phase: "ready"; session: AgentSession };
type TurnSubmission = {
  kind: "turn" | "follow-up";
  stopped: boolean;
  sessionId?: string;
};
type ChatOperation =
  | TurnSubmission
  | { kind: "model" }
  | { kind: "stop" }
  | { kind: "branch" }
  | { kind: "resume-follow-ups" }
  | { kind: "remove-follow-up" };

function applyChatEvents(
  state: ChatState,
  id: string,
  events: AgentEvent[],
): ChatState {
  if (state.phase === "new" || state.phase === "restoring") return state;
  if ((state.phase === "ready" ? state.session.id : state.selected.id) !== id)
    return state;
  let session = state.phase === "ready" ? state.session : null;
  for (const event of events) {
    if (event.type === "snapshot") {
      if (event.session.id !== id) continue;
      const next = event.session;
      if (!session) {
        session = next;
        continue;
      }
      // A reconnect can bring one new reply alongside hundreds of already formatted messages.
      const previous = session.messages;
      let changed = previous.length !== next.messages.length;
      const messages = next.messages.map((message, index) => {
        const shown = previous[index];
        if (shown && sameValue(shown, message)) return shown;
        changed = true;
        return message;
      });
      session = {
        ...next,
        messages: changed ? messages : previous,
        pendingRequest: sameValue(session.pendingRequest, next.pendingRequest)
          ? session.pendingRequest
          : next.pendingRequest,
      };
      continue;
    }
    if (!session) continue;
    if (event.type === "message" || event.type === "delta") {
      const messageId =
        event.type === "message" ? event.message.id : event.messageId;
      const index = session.messages.findIndex((item) => item.id === messageId);
      const items = [...session.messages];
      if (event.type === "message") {
        if (index < 0) items.push(event.message);
        else items[index] = event.message;
      } else {
        const message = items[index];
        if (!message) continue;
        items[index] = { ...message, text: message.text + event.text };
      }
      session = { ...session, messages: items };
    }
    if (event.type === "status") session = { ...session, status: event.status };
    if (event.type === "native-session")
      session = { ...session, nativeSessionId: event.nativeSessionId };
    if (event.type === "turn-queue")
      session = {
        ...session,
        queuedTurns: event.turns,
        runningFollowUpId: event.runningId,
      };
    if (event.type === "request")
      session = { ...session, pendingRequest: event.request };
    if (event.type === "request-resolved")
      session = { ...session, pendingRequest: undefined };
  }
  return session ? { phase: "ready", session } : state;
}

/** Elapsed agent time as a clock (m:ss), not timecode. Re-renders only itself. */
function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (!Number.isFinite(seconds)) return null;
  return <span className="presence-clock mono">{chatClock(seconds)}</span>;
}

/** Notes start on the picture, so drawing and commenting sit beside attach. */
const noteTools = [
  { mode: "draw", action: "cutroomDraw", icon: PencilSimple },
  { mode: "comment", action: "cutroomComment", icon: ChatCircle },
] as const;

export function ChatPanel({
  project,
  visible,
  getContext,
  onSent,
  prompt,
  onPromptConsumed,
  pickAttachment,
  workingNote,
  waitingNotes,
  onOpenNote,
}: {
  project: Pick<Project, "id" | "path">;
  visible: boolean;
  getContext: () => Promise<string>;
  onSent: () => void;
  prompt: string | null;
  onPromptConsumed: () => void;
  pickAttachment: () => Promise<string | null>;
  /** The number, as in Review, of the note the agent has claimed. */
  workingNote: number | null;
  waitingNotes: readonly ReviewItem[];
  onOpenNote: (note: ReviewItem) => void;
}) {
  const tools = useContext(EditorToolsContext);
  const projectId = project.id;
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void api(`/projects/${projectId}/agent-permissions`, agentPermissionsSchema)
      .then((value) => {
        if (!cancelled) setAlwaysAllow(value.alwaysAllowCutroomEdits);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);
  const [provider, setProvider] = useState<AgentProvider>("codex");
  const [preferences, setPreferences] = useState(() => ({
    codex: readModelChoice(projectId, "codex"),
    claude: readModelChoice(projectId, "claude"),
  }));
  const [catalog, setCatalog] = useState<
    Partial<Record<AgentProvider, AgentCapabilities>>
  >({});
  const capabilities = catalog[provider];
  const discovering = !capabilities;
  const [configurationRevision, setConfigurationRevision] = useState(0);
  const [sessions, setSessions] = useState<
    z.infer<typeof sessionListSchema>["sessions"]
  >([]);
  const listRequest = useRef(0);
  // An in-flight request can finish after a chat switch.
  const view = useRef(0);
  const [chat, setChat] = useState<ChatState>({
    phase: "restoring",
  });
  const session = chat.phase === "ready" ? chat.session : null;
  const savedChoice = preferences[provider];
  const savedModel = selectedModel(capabilities, savedChoice.model);
  const model = session ? session.model : savedModel && savedChoice.model;
  const effort = session
    ? session.effort
    : savedChoice.effort && savedModel?.efforts.includes(savedChoice.effort)
      ? savedChoice.effort
      : undefined;
  const sessionId =
    chat.phase === "ready"
      ? chat.session.id
      : chat.phase === "loading"
        ? chat.selected.id
        : null;
  const linkedThread =
    chat.phase === "loading" ? chat.selected.t3Thread : session?.t3Thread;
  const unavailable = !linkedThread && capabilities?.available === false;
  const opening = chat.phase === "restoring" || chat.phase === "loading";
  const [restoredDraft] = useState(() => readDraft(projectId));
  const [draft, setDraft] = useState(restoredDraft?.text ?? "");
  const [attachments, setAttachments] = useState<string[]>(
    () => restoredDraft?.attachments ?? [],
  );
  const draftFiles = useMemo(
    () => attachments.map((path) => ({ path })),
    [attachments],
  );
  const removeAttachment = useCallback((path: string) => {
    setAttachments((items) => items.filter((item) => item !== path));
    textarea.current?.focus({ preventScroll: true });
  }, []);
  const [skillChoices, setSkillChoices] = useState(
    () => restoredDraft?.skillChoices ?? {},
  );
  const [notice, setNotice] = useState<{
    message: string;
    kind: "error" | "conflict" | "queued";
  } | null>(null);
  const setError = useCallback((message: string) => {
    setNotice(message ? { message, kind: "error" } : null);
  }, []);
  const [operation, setOperation] = useState<ChatOperation | null>(null);
  const submitting = operation !== null;
  const [skillIndex, setSkillIndex] = useState(0);
  const [skillDismissed, setSkillDismissed] = useState(true);
  const skillPicker = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const skillCaret = useRef<number | null>(null);
  const messages = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [renderer, setRenderer] = useState<
    { Transcript: typeof Transcript } | Error
  >();
  useEffect(() => {
    if (!sessionId || renderer) return;
    void import("./chat/Transcript")
      .then(setRenderer)
      .catch((error: unknown) =>
        setRenderer(error instanceof Error ? error : new Error(String(error))),
      );
  }, [sessionId, renderer]);
  const savedDraft = useRef(restoredDraft);

  useEffect(() => {
    const named = Object.entries(skillChoices);
    const mentions = skillMentions(draft);
    const remaining = named.filter(([name]) => mentions.has(name));
    // An update that changes nothing still counts towards React's limit, and a fast burst of
    // typing that reaches it loses a letter.
    if (remaining.length !== named.length)
      setSkillChoices(Object.fromEntries(remaining));
  }, [draft, skillChoices]);

  const currentDraft =
    draft || attachments.length
      ? { version: 1 as const, text: draft, attachments, skillChoices }
      : undefined;
  const clearRestoredDraft = useEffectEvent((sent: Draft) => {
    if (!sameValue(sent, currentDraft)) return;
    setDraft("");
    setAttachments([]);
  });
  const saveDraft = useEffectEvent(() => {
    // A second window may have saved a newer draft while this one was open.
    if (sameValue(savedDraft.current, currentDraft)) return;
    try {
      if (currentDraft)
        localStorage.setItem(
          `cutroom:draft:${projectId}`,
          JSON.stringify(currentDraft),
        );
      else discardSavedDraft(projectId, savedDraft.current);
      savedDraft.current = currentDraft;
    } catch {
      /* Browser storage can be disabled; the open composer still works. */
    }
  });

  useEffect(() => {
    const timer = setTimeout(saveDraft, 250);
    return () => clearTimeout(timer);
  }, [draft, attachments, skillChoices]);

  useEffect(() => {
    window.addEventListener("pagehide", saveDraft);
    if (restoredDraft) restoredComposers.set(projectId, clearRestoredDraft);
    return () => {
      restoredComposers.delete(projectId);
      saveDraft();
      window.removeEventListener("pagehide", saveDraft);
    };
  }, [projectId, restoredDraft]);

  const loadSessions = useCallback(async () => {
    const request = ++listRequest.current;
    const result = await api(
      `/agents/sessions?projectId=${encodeURIComponent(projectId)}`,
      sessionListSchema,
    );
    if (request === listRequest.current) setSessions(result.sessions);
    return result.sessions;
  }, [projectId]);

  const selectChat = useCallback(
    (selected: AgentSessionSummary) => {
      view.current++;
      setOperation(null);
      setError("");
      setProvider(selected.provider);
      follow.current = true;
      setChat({ phase: "loading", selected });
      try {
        localStorage.setItem(lastChatKey(projectId), selected.id);
      } catch {
        /* Selection works without browser storage. */
      }
    },
    [projectId, setError],
  );

  const newChat = useCallback(() => {
    view.current++;
    setOperation(null);
    setChat({ phase: "new" });
    setError("");
    textarea.current?.focus();
  }, [setError]);

  useEffect(() => {
    let cancelled = false;
    void loadSessions()
      .then((items) => {
        if (cancelled) return;
        const recent = lastChat(projectId, items);
        if (recent) selectChat(recent);
        else setChat({ phase: "new" });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setChat({ phase: "new" });
          setError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadSessions, projectId, selectChat]);

  const hasMessages = Boolean(session?.messages.length);
  useEffect(() => {
    if (!sessionId || !hasMessages) return;
    try {
      localStorage.setItem(lastChatKey(projectId), sessionId);
    } catch {
      /* Selection works without browser storage. */
    }
  }, [sessionId, hasMessages, projectId]);

  const discover = chat.phase !== "restoring" && !linkedThread;
  useEffect(() => {
    if (!discover) return;
    let cancelled = false;
    setCatalog({});
    for (const provider of agentProviderSchema.options) {
      void api(
        `/agents/capabilities?provider=${provider}&projectId=${encodeURIComponent(projectId)}${configurationRevision ? "&refresh=true" : ""}`,
        agentCapabilitiesSchema,
      )
        .catch((error: unknown): AgentCapabilities => ({
          provider,
          available: false,
          models: [],
          skills: [],
          mcpServers: [],
          error: error instanceof Error ? error.message : String(error),
        }))
        .then((result) => {
          if (!cancelled)
            setCatalog((current) => ({ ...current, [provider]: result }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [discover, projectId, configurationRevision]);

  useEffect(() => {
    useWorkspace.setState({
      agent: linkedThread
        ? { name: "T3 Code", available: true }
        : capabilities
          ? {
              name: providerNames[provider],
              available: capabilities.available,
            }
          : null,
    });
  }, [capabilities, linkedThread, provider]);
  useEffect(() => () => useWorkspace.setState({ agent: null }), []);

  useEffect(() => {
    if (!sessionId) return;
    const openedView = view.current;
    const source = new EventStream(
      `/api/cutroom/agents/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    let pending: AgentEvent[] = [];
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const flush = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = undefined;
      timer = undefined;
      if (closed || view.current !== openedView || !pending.length) return;
      const events = pending;
      pending = [];
      setChat((current) => applyChatEvents(current, sessionId, events));
      for (const event of events)
        if (event.type === "error")
          setNotice({
            message: event.message,
            kind:
              event.code === "native_session_conflict" ? "conflict" : "error",
          });
      if (events.some((event) => event.type === "status"))
        void loadSessions().catch(() => {});
    };
    source.listen("message", (message) => {
      if (closed) return;
      let value: unknown;
      try {
        value = JSON.parse(message.data);
      } catch {
        return;
      }
      const parsed = agentEventEnvelopeSchema.safeParse(value);
      if (!parsed.success) return;
      const event = parsed.data.event;
      const previous = pending.at(-1);
      if (
        event.type === "delta" &&
        previous?.type === "delta" &&
        previous.messageId === event.messageId
      )
        pending[pending.length - 1] = {
          ...previous,
          text: previous.text + event.text,
        };
      else pending.push(event);
      if (frame !== undefined) return;
      frame = requestAnimationFrame(flush);
      // Background windows can suspend animation frames; still consume native output.
      timer = setTimeout(flush, 50);
    });
    return () => {
      closed = true;
      source.close();
      pending = [];
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [sessionId, loadSessions]);

  // A new question always comes into view; it is waiting on you.
  const pendingQuestion =
    !linkedThread && session?.pendingRequest?.kind === "question"
      ? session.pendingRequest.id
      : null;
  useLayoutEffect(() => {
    if (pendingQuestion) follow.current = true;
  }, [pendingQuestion]);
  const busy = session ? chatIsBusy(session) : false;
  useLayoutEffect(() => {
    if (visible && follow.current && messages.current)
      messages.current.scrollTop = messages.current.scrollHeight;
  }, [
    renderer,
    visible,
    session?.messages,
    session?.pendingRequest,
    session?.status,
  ]);

  useEffect(() => {
    if (prompt === null) return;
    if (prompt) setDraft((value) => (value ? `${value}\n\n${prompt}` : prompt));
    textarea.current?.focus();
    onPromptConsumed();
  }, [prompt, onPromptConsumed]);

  const skillQuery =
    linkedThread || skillDismissed
      ? null
      : /\$([\w:/.-]*)$/.exec(
          draft.slice(0, textarea.current?.selectionStart ?? draft.length),
        );
  const skillResults = useMemo(() => {
    if (!skillQuery || !capabilities) return [];
    const query = skillQuery[1]?.toLowerCase() ?? "";
    return capabilities.skills
      .filter(
        (skill) =>
          skill.enabled &&
          `${skill.name} ${skill.description}`.toLowerCase().includes(query),
      )
      .slice(0, 12);
  }, [capabilities, skillQuery?.[1], Boolean(skillQuery)]);
  useLayoutEffect(() => {
    const picker = skillPicker.current;
    if (!picker) return;
    if (!picker.matches(":popover-open")) picker.showPopover();
    picker.querySelector('[aria-selected="true"]')?.scrollIntoView({
      block: "nearest",
    });
  }, [skillResults, skillIndex, visible]);
  const requestId = session?.pendingRequest?.id;
  const respondToRequest = useCallback(
    async (
      decision: "allow" | "deny",
      answers?: Record<string, string | string[]>,
      alwaysAllowCutroomEdits?: boolean,
    ) => {
      if (!sessionId || !requestId)
        throw new Error("This request is no longer active.");
      await chatAction(`/agents/sessions/${sessionId}/responses`, "POST", {
        requestId,
        decision,
        answers,
        alwaysAllowCutroomEdits,
      });
      if (alwaysAllowCutroomEdits) setAlwaysAllow(true);
    },
    [sessionId, requestId],
  );
  const request = linkedThread ? undefined : session?.pendingRequest;
  const question = useMemo(
    () =>
      request?.kind === "question" && (
        <RequestCard
          key={request.id}
          request={request}
          onRespond={respondToRequest}
        />
      ),
    [request, respondToRequest],
  );
  const followUps = (session?.queuedTurns ?? []).filter(
    ({ id }) => id !== session?.runningFollowUpId,
  );
  const queuesMessage = !linkedThread && (busy || followUps.length > 0);
  const sendAvailable =
    !submitting &&
    !opening &&
    (Boolean(linkedThread) || (!discovering && capabilities?.available));
  const canSend = sendAvailable && Boolean(draft.trim() || attachments.length);
  const controlsLocked = busy || submitting || opening;
  const canStop =
    !linkedThread &&
    (busy || operation?.kind === "turn" || operation?.kind === "stop");
  const resuming = operation?.kind === "resume-follow-ups";
  const active = canStop || resuming || (linkedThread && (busy || submitting));
  const sendLabel = linkedThread
    ? "Send to T3 Code"
    : queuesMessage
      ? "Queue follow-up"
      : "Send message";
  // A turn starts with the latest user message.
  const turnStart = linkedThread
    ? undefined
    : session?.messages.findLast((message) => message.role === "user")
        ?.createdAt;

  async function stop() {
    const openedView = view.current;
    const pending = operation?.kind === "turn" ? operation : null;
    if (pending) pending.stopped = true;
    const id = pending?.sessionId ?? sessionId;
    if (!id) {
      setOperation((current) => (current === pending ? null : current));
      return;
    }
    const stopping: ChatOperation = { kind: "stop" };
    setOperation(stopping);
    try {
      await chatAction(`/agents/sessions/${id}/interrupt`, "POST");
    } catch (error) {
      if (view.current === openedView)
        setError(error instanceof Error ? error.message : String(error));
    } finally {
      setOperation((current) => (current === stopping ? null : current));
    }
  }

  useLayoutEffect(() => {
    const caret = skillCaret.current;
    if (caret === null) return;
    skillCaret.current = null;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(caret, caret);
  }, [draft]);

  function insertSkill(skill: AgentSkill) {
    const path = skill.path;
    if (path)
      setSkillChoices((previous) => ({
        ...previous,
        [skill.name]: { provider, path },
      }));
    const input = textarea.current;
    const caret = input?.selectionStart ?? draft.length;
    const before = draft
      .slice(0, caret)
      .replace(/\$[\w:/.-]*$/, `$${skill.name} `);
    skillCaret.current = before.length;
    setDraft(before + draft.slice(caret));
    setSkillDismissed(true);
  }

  async function send(sendNotes = false) {
    if (!sendAvailable || (!sendNotes && !canSend)) return;
    if (attachments.length > AGENT_ATTACHMENT_LIMIT) {
      setError(`Attach up to ${AGENT_ATTACHMENT_LIMIT} files per message.`);
      return;
    }
    const openedView = view.current;
    const text =
      sendNotes && !draft.trim() ? "Work through my review notes." : draft;
    const submittedAttachments = attachments;
    const skills = linkedThread
      ? []
      : [...skillMentions(text)].flatMap((name) => {
          const choice = skillChoices[name];
          if (choice?.provider === provider)
            return [{ name, path: choice.path }];
          const skill = capabilities?.skills.find(
            (candidate) => candidate.enabled && candidate.name === name,
          );
          return skill ? [{ name, path: skill.path }] : [];
        });
    const submission: TurnSubmission = {
      kind: queuesMessage ? "follow-up" : "turn",
      stopped: false,
      sessionId: session?.id,
    };
    setOperation(submission);
    setError("");
    let createdId: string | undefined;
    try {
      const context = await getContext();
      if (submission.stopped) return;
      await waitForNoteCaptures(projectId);
      if (submission.stopped) return;
      let active = session;
      if (!active || (!linkedThread && active.provider !== provider)) {
        active = await api(
          "/agents/sessions",
          agentSessionSchema,
          json("POST", { projectId, provider, model, effort }),
        );
        createdId = active.id;
        submission.sessionId = active.id;
        if (submission.stopped) return;
        if (view.current === openedView)
          setChat({ phase: "ready", session: active });
      }
      const sent = await chatAction(
        `/agents/sessions/${active.id}/${queuesMessage ? "follow-ups" : "turns"}`,
        "POST",
        {
          text,
          skills,
          attachments: draftFiles,
          context,
        },
      );
      createdId = undefined;
      if (submission.stopped) return;
      if (sent.queued && linkedThread && view.current === openedView)
        setNotice({ message: "Queued in T3 Code", kind: "queued" });
      discardSavedDraft(projectId, currentDraft);
      if (currentDraft) restoredComposers.get(projectId)?.(currentDraft);
      setDraft((current) => (current === draft ? "" : current));
      setAttachments((current) =>
        current.filter((path) => !submittedAttachments.includes(path)),
      );
      follow.current = true;
      onSent();
      void loadSessions().catch(() => {});
    } catch (error) {
      if (!submission.stopped && view.current === openedView)
        setNotice({
          message: error instanceof Error ? error.message : String(error),
          kind:
            error instanceof ApiError &&
            error.code === "native_session_conflict"
              ? "conflict"
              : "error",
        });
    } finally {
      if (createdId) {
        // A refused or cancelled first send can leave an empty server record.
        const id = createdId;
        const unused = await api(
          `/agents/sessions/${id}`,
          agentSessionSchema,
        ).catch(() => null);
        if (unused && !unused.messages.length && !chatIsBusy(unused)) {
          const deleted = await api(
            `/agents/sessions/${id}`,
            deletedSchema,
            json("DELETE"),
          ).catch(() => null);
          if (deleted && view.current === openedView)
            setChat((current) =>
              current.phase === "ready" && current.session.id === id
                ? { phase: "new" }
                : current,
            );
        }
        void loadSessions().catch(() => {});
      }
      setOperation((current) => (current === submission ? null : current));
    }
  }

  async function branchChat() {
    if (!session?.nativeSessionId || submitting) return;
    const openedView = view.current;
    const branching: ChatOperation = { kind: "branch" };
    setOperation(branching);
    try {
      const branched = await openNativeChat(
        projectId,
        "branch",
        session.provider,
        session.nativeSessionId,
      );
      void loadSessions().catch(() => {});
      if (view.current !== openedView) return;
      selectChat(branched);
      textarea.current?.focus();
    } catch (error) {
      if (view.current === openedView)
        setNotice({
          message: error instanceof Error ? error.message : String(error),
          kind: "conflict",
        });
    } finally {
      setOperation((current) => (current === branching ? null : current));
    }
  }

  function rememberChoice(provider: AgentProvider, choice: ModelChoice) {
    setPreferences((current) => ({ ...current, [provider]: choice }));
    try {
      localStorage.setItem(
        modelChoiceKey(projectId, provider),
        JSON.stringify(choice),
      );
    } catch {
      // The choice still applies in this window when storage is disabled.
    }
  }

  async function configureModel(
    change: Pick<ConfigureAgentSession, "model" | "effort">,
  ) {
    if (controlsLocked) return;
    setError("");
    if (!session) {
      const nextModel =
        change.model === undefined ? model : (change.model ?? undefined);
      const offered = selectedModel(capabilities, nextModel)?.efforts;
      const nextEffort =
        change.effort === undefined ? effort : (change.effort ?? undefined);
      rememberChoice(provider, {
        model: nextModel,
        effort:
          nextEffort && offered?.includes(nextEffort) ? nextEffort : undefined,
      });
      return;
    }

    const openedView = view.current;
    const changing: ChatOperation = { kind: "model" };
    setOperation(changing);
    try {
      const result = await api(
        `/agents/sessions/${session.id}`,
        agentSessionSchema,
        json("PATCH", change),
      );
      void loadSessions().catch(() => {});
      if (view.current !== openedView) return;
      setChat((current) => {
        if (
          current.phase !== "ready" ||
          current.session.updatedAt > result.updatedAt
        )
          return current;
        return {
          phase: "ready",
          session: {
            ...current.session,
            model: result.model,
            effort: result.effort,
            updatedAt: result.updatedAt,
          },
        };
      });
      rememberChoice(provider, {
        model: change.model === null ? undefined : result.model,
        effort: result.effort,
      });
    } catch (error) {
      if (view.current === openedView)
        setError(error instanceof Error ? error.message : String(error));
    } finally {
      setOperation((current) => (current === changing ? null : current));
    }
  }

  function chooseModel(selected: AgentProvider, model: string | null) {
    if (controlsLocked) return;
    if (selected === provider) {
      void configureModel({ model });
      return;
    }
    const remembered = preferences[selected].effort;
    const offered = selectedModel(
      catalog[selected],
      model ?? undefined,
    )?.efforts;
    rememberChoice(selected, {
      model: model ?? undefined,
      effort:
        remembered && offered?.includes(remembered) ? remembered : undefined,
    });
    setProvider(selected);
    newChat();
  }

  async function changeFollowUps(queuedId?: string) {
    if (!session || submitting) return;
    const openedView = view.current;
    const change: ChatOperation = queuedId
      ? { kind: "remove-follow-up" }
      : { kind: "resume-follow-ups" };
    setOperation(change);
    setError("");
    try {
      await chatAction(
        `/agents/sessions/${session.id}/follow-ups/${queuedId ?? "resume"}`,
        queuedId ? "DELETE" : "POST",
      );
    } catch (error) {
      if (view.current === openedView)
        setError(error instanceof Error ? error.message : String(error));
    } finally {
      setOperation((current) => (current === change ? null : current));
      void loadSessions().catch(() => {});
    }
  }

  const renameChat = useCallback(async (id: string, title: string) => {
    const renamed = await api(
      `/agents/sessions/${id}`,
      agentSessionSchema,
      json("PATCH", { title }),
    );
    listRequest.current++;
    setSessions((items) =>
      items
        .map((item) =>
          item.id === id
            ? { ...item, title: renamed.title, updatedAt: renamed.updatedAt }
            : item,
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    );
  }, []);

  const deleteChat = useCallback(
    async (id: string) => {
      const openedView = view.current;
      await api(`/agents/sessions/${id}`, deletedSchema, json("DELETE"));
      listRequest.current++;
      const remaining = sessions.filter((item) => item.id !== id);
      setSessions((items) => items.filter((item) => item.id !== id));
      try {
        if (localStorage.getItem(lastChatKey(projectId)) === id)
          localStorage.removeItem(lastChatKey(projectId));
      } catch {
        /* Selection works without browser storage. */
      }
      const latest = await loadSessions().catch(() => remaining);
      if (id !== sessionId || view.current !== openedView) return false;
      if (!latest[0]) return true;
      selectChat(latest[0]);
      return false;
    },
    [loadSessions, projectId, selectChat, sessionId, sessions],
  );

  const refreshAgents = useCallback(() => {
    setError("");
    setConfigurationRevision((value) => value + 1);
  }, [setError]);

  return (
    <aside className="chat-panel" aria-label="Agent chat" hidden={!visible}>
      <ChatList
        chats={sessions}
        projectId={projectId}
        selectedId={sessionId}
        title={
          (chat.phase === "loading" ? chat.selected.title : undefined) ??
          sessions.find((item) => item.id === sessionId)?.title ??
          session?.title ??
          "New chat"
        }
        visible={visible}
        restoring={chat.phase === "restoring"}
        refreshDisabled={Boolean(linkedThread) || controlsLocked || discovering}
        working={busy}
        loadChats={loadSessions}
        onSelect={selectChat}
        onNew={newChat}
        onRename={renameChat}
        onDelete={deleteChat}
        onRefresh={refreshAgents}
        onError={setError}
      />
      {!linkedThread && alwaysAllow && (
        <div className="agent-permissions">
          <span>Cutroom edits always allowed</span>
          <button
            className="text-button quiet"
            onClick={() => {
              void api(
                `/projects/${projectId}/agent-permissions`,
                agentPermissionsSchema,
                json("PATCH", { alwaysAllowCutroomEdits: false }),
              )
                .then(() => setAlwaysAllow(false))
                .catch((error: unknown) =>
                  setError(
                    error instanceof Error ? error.message : String(error),
                  ),
                );
            }}
          >
            Revoke
          </button>
        </div>
      )}
      {chat.phase === "new" && (
        <RecentChats chats={sessions} onSelect={selectChat} />
      )}
      <div
        className="chat-messages"
        ref={messages}
        aria-busy={hasMessages && !renderer}
        onScroll={({ currentTarget }) => {
          const { scrollHeight, scrollTop, clientHeight } = currentTarget;
          follow.current = scrollHeight - scrollTop - clientHeight < 72;
        }}
      >
        {!hasMessages && unavailable && (
          <div className="chat-empty">
            {capabilities.error ?? "Choose an installed agent to begin."}
            <FailureDetail detail={capabilities.detail} />
            <button
              type="button"
              className="text-button"
              onClick={refreshAgents}
            >
              Refresh agents
            </button>
          </div>
        )}
        {!!session?.nativeImport?.omittedMessages && (
          <p className="chat-import-count">
            Showing the latest {Math.min(session.messages.length, 200)} messages
          </p>
        )}
        {hasMessages && renderer instanceof Error && (
          <div className="chat-empty" role="alert">
            Couldn’t load messages. Reload Cutroom to try again.
            <FailureDetail detail={renderer.message} />
          </div>
        )}
        {session && renderer && !(renderer instanceof Error) && (
          <renderer.Transcript
            project={project}
            messages={session.messages}
            provider={session.provider}
            busy={busy}
          />
        )}
        {question}
      </div>
      {notice && (
        <div
          className="chat-error"
          data-notice={notice.kind === "queued" || undefined}
          role={notice.kind === "queued" ? "status" : "alert"}
        >
          <span>{notice.message}</span>
          <div className="chat-notice-actions">
            {notice.kind === "conflict" && session?.nativeSessionId && (
              <button
                className="text-button"
                disabled={submitting}
                onClick={() => void branchChat()}
              >
                Branch
              </button>
            )}
            <button
              className="icon-button"
              aria-label={
                notice.kind === "queued"
                  ? "Dismiss agent notice"
                  : "Dismiss agent error"
              }
              onClick={() => setError("")}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
      {active && (
        <div className="presence" data-state={session?.status}>
          <span role="status">
            <strong>
              {linkedThread && busy
                ? session?.status === "waiting"
                  ? "Answer in T3 Code"
                  : "Working in T3 Code"
                : operation?.kind === "stop"
                  ? "Stopping"
                  : session?.status === "waiting"
                    ? "Needs you"
                    : busy
                      ? "Working"
                      : resuming
                        ? "Resuming"
                        : "Sending"}
            </strong>
            {!linkedThread &&
              busy &&
              session?.status === "running" &&
              workingNote &&
              ` on note ${workingNote}`}
          </span>
          {busy && turnStart && <Elapsed since={turnStart} />}
        </div>
      )}
      {!linkedThread && session?.pendingRequest?.kind === "approval" && (
        <RequestCard
          key={session.pendingRequest.id}
          request={session.pendingRequest}
          onRespond={respondToRequest}
        />
      )}
      {!linkedThread && followUps.length > 0 && (
        <section className="chat-follow-ups" aria-label="Queued follow-ups">
          {!active && (
            <button
              className="text-button"
              disabled={submitting}
              onClick={() => void changeFollowUps()}
            >
              Resume queue
            </button>
          )}
          <ol role="list">
            {followUps.map(({ id, turn }) => (
              <li key={id}>
                <span title={turn.text}>
                  {turn.text.trim() || "Attached media"}
                </span>
                <button
                  className="icon-button"
                  aria-label="Remove queued follow-up"
                  data-tip="Remove follow-up"
                  disabled={submitting}
                  onClick={() => void changeFollowUps(id)}
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
      <div className="composer-area">
        {visible && skillResults.length > 0 && (
          <div
            ref={skillPicker}
            popover="manual"
            className="skill-picker"
            role="listbox"
            aria-label="Skills"
          >
            {skillResults.map((skill, index) => (
              <button
                key={`${skill.name}:${skill.path}`}
                role="option"
                aria-selected={index === skillIndex}
                className={index === skillIndex ? "selected" : ""}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insertSkill(skill)}
              >
                <span>${skill.name}</span>
                <small>{skill.description}</small>
                {skill.path &&
                  skillResults.some(
                    (other) =>
                      other.name === skill.name && other.path !== skill.path,
                  ) && (
                    <small className="skill-origin" title={skill.path}>
                      {skill.path}
                    </small>
                  )}
              </button>
            ))}
          </div>
        )}
        <div className="composer">
          {waitingNotes.length > 0 && (
            <div
              className="chat-review-notes"
              title="Sent with your next message"
            >
              <span className="chat-review-mark" aria-hidden="true" />
              <span>
                {waitingNotes.length}{" "}
                {waitingNotes.length === 1 ? "note" : "notes"}
              </span>
              <div className="chat-review-frames">
                {waitingNotes.slice(0, 3).map((note) => (
                  <button
                    key={note.id}
                    type="button"
                    className="chat-review-thumb"
                    aria-label={`Open review note ${note.body}`}
                    onClick={() => onOpenNote(note)}
                  >
                    {/* A note with no frame yet, or ever, shows what kind it is. */}
                    {note.framePath ? (
                      <img
                        src={`/api/cutroom/projects/${projectId}/attachments/${encodeURIComponent(note.framePath.split("/").at(-1) ?? "")}`}
                        alt=""
                        decoding="async"
                      />
                    ) : note.kind === "drawing" ? (
                      <PencilSimple aria-hidden="true" />
                    ) : (
                      <ChatCircle aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
              {waitingNotes.length > 3 && (
                <span className="chat-review-more mono">
                  +{waitingNotes.length - 3}
                </span>
              )}
              <button
                type="button"
                className="text-button quiet"
                disabled={!sendAvailable}
                onClick={() => void send(true)}
              >
                Send now
              </button>
            </div>
          )}
          {attachments.length > 0 && (
            <Attachments
              project={project}
              files={draftFiles}
              onRemove={removeAttachment}
            />
          )}
          <textarea
            ref={textarea}
            aria-label="Message your agent"
            placeholder="Ask for an edit…"
            title="Enter to send, Shift+Enter for a new line"
            disabled={unavailable}
            value={draft}
            rows={1}
            onFocus={() => setSkillDismissed(false)}
            onBlur={() => setSkillDismissed(true)}
            onChange={(event) => {
              setDraft(event.target.value);
              setSkillIndex(0);
              setSkillDismissed(false);
            }}
            onKeyDown={(event) => {
              if (skillResults.length > 0) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setSkillIndex(
                    (index) =>
                      (index +
                        (event.key === "ArrowDown"
                          ? 1
                          : skillResults.length - 1)) %
                      skillResults.length,
                  );
                  return;
                }
                if (
                  (event.key === "Enter" || event.key === "Tab") &&
                  skillResults[skillIndex]
                ) {
                  event.preventDefault();
                  insertSkill(skillResults[skillIndex]);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setSkillDismissed(true);
                  return;
                }
              }
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-footer">
            <div>
              <button
                className="icon-button"
                aria-label="Attach a file"
                data-tip={
                  attachments.length >= AGENT_ATTACHMENT_LIMIT
                    ? `Up to ${AGENT_ATTACHMENT_LIMIT} files per message`
                    : "Attach a file"
                }
                disabled={
                  unavailable || attachments.length >= AGENT_ATTACHMENT_LIMIT
                }
                onClick={() =>
                  void pickAttachment()
                    .then((path) => {
                      if (path)
                        setAttachments((items) => [
                          ...new Set([...items, path]),
                        ]);
                    })
                    .catch((error: unknown) =>
                      setError(
                        error instanceof Error ? error.message : String(error),
                      ),
                    )
                }
              >
                <Paperclip />
              </button>
              {tools &&
                noteTools.map((tool) => {
                  const armed = tools.mode === tool.mode;
                  return (
                    <button
                      key={tool.mode}
                      className="icon-button chat-note-tool"
                      aria-label={keymap[tool.action].label}
                      aria-keyshortcuts={keymap[tool.action].keys[0]}
                      aria-pressed={armed}
                      data-tip={keymap[tool.action].label}
                      data-tip-keys={keymap[tool.action].keys.join(", ")}
                      disabled={unavailable}
                      // Before the editor has loaded nothing handles the key's action, so
                      // the tool is set directly and the editor takes it up when it opens.
                      onClick={() => {
                        if (!runAction(armed ? "editPointer" : tool.action))
                          tools.setMode(armed ? "select" : tool.mode);
                      }}
                    >
                      <tool.icon weight={armed ? "fill" : "regular"} />
                    </button>
                  );
                })}
              {linkedThread ? (
                <span
                  className="chat-t3-label"
                  title="T3 Code runs this chat with its own model and approvals"
                >
                  T3 Code
                </span>
              ) : (
                <ModelMenu
                  catalog={catalog}
                  provider={provider}
                  model={model}
                  effort={effort}
                  hasMessages={hasMessages}
                  disabled={
                    !visible ||
                    discovering ||
                    busy ||
                    opening ||
                    (submitting && operation?.kind !== "model")
                  }
                  locked={busy}
                  pending={operation?.kind === "model"}
                  onModel={chooseModel}
                  onEffort={(nextEffort) =>
                    void configureModel({ effort: nextEffort })
                  }
                />
              )}
            </div>
            {canStop && (
              <button
                className="chat-stop"
                aria-label="Stop agent"
                data-tip="Stop agent"
                disabled={operation?.kind === "stop"}
                onClick={() => void stop()}
              >
                <span aria-hidden="true" />
              </button>
            )}
            <button
              className="send-button"
              aria-label={sendLabel}
              data-tip={sendLabel}
              disabled={!canSend}
              onClick={() => void send()}
            >
              {busy || queuesMessage ? (
                <ListPlus weight="bold" />
              ) : (
                <ArrowUp weight="bold" />
              )}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
