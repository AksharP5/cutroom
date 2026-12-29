import { useWorkspace } from "../workspace";
import { useTimeline } from "../edit/timeline";
import { sourcePlayer, useSource } from "../edit/source";
import { transport as timeline, velocity } from "../edit/transport";
import type { Transport } from "../edit/transport";
import { chunksNear, createChunkCache, loadChunk } from "./chunks";
import { scrubPlan } from "./plan";
import { sourceId } from "./segment";
import type { Segment } from "./segment";
import type { FromWorklet, Probe, ToWorklet } from "./worklet";
import workletUrl from "./worklet.ts?worker&url";

const SAMPLE_RATE = 48_000;
/** Segments and chunks within this many samples of the playhead are held, on either side. */
const REACH = 20 * SAMPLE_RATE;
/** How far the playhead moves before the held window follows it. */
const REFRESH = 5 * SAMPLE_RATE;
const SUSPEND_MS = 5000;
/** After a pause this long in a drag, in samples of time, the pointer's speed is measured afresh. */
const PAUSE = 0.2 * SAMPLE_RATE;
/** A playhead moving faster than 16x jumped rather than dragged. */
const FASTEST_DRAG = 16;

/** What end-to-end tests read through `window.cutroomScrubAudio`. */
export type ScrubAudioProbe = {
  /** The AudioContext's state, or null before one exists. */
  context(): AudioContextState | null;
  /** The worklet's own counters, or null before it exists. */
  probe(): Promise<Probe | null>;
  /** Current monitor gain applied to the scrub audio output, or null before it exists. */
  gain(): number | null;
  /** When the latest shuttle, drag or step first sounded: page time the block was posted and heard. */
  sounded: { posted: number; heard: number; outputLatency: number } | null;
};

declare global {
  interface Window {
    cutroomScrubAudio?: ScrubAudioProbe;
  }
}

/**
 * Shuttle, drag and frame step sound. Silent until the first of them in the session, which
 * creates the AudioContext. In `playing` and `stopped` the preview runtime owns sound and this
 * stays quiet. A shuttle runs the worklet on the audio clock, re-anchored if it strays more than
 * a frame from the playhead; a drag reports each frame the pointer reaches and the worklet
 * follows it as tape; a step plays that frame's samples once. Drags and steps sound only while
 * Audio scrubbing is on. It follows the playhead the keys drive: the source viewer's while it
 * shows a file, whose sound plays straight from that file at unity gain, and otherwise the
 * timeline's.
 */
export function startScrubAudio(canScrubTimeline: () => boolean) {
  let audio: {
    context: AudioContext;
    node: AudioWorkletNode | null;
    gain: GainNode | null;
    cache: ReturnType<typeof createChunkCache>;
  } | null = null;
  /** The segments that can sound and what they were built from. */
  let plan: { from: readonly unknown[]; segments: Segment[] } | null = null;
  /** The held window's centre, in output samples. */
  let centre = Number.NaN;
  let anchor: { frame: number; position: number; velocity: number } | null =
    null;
  /** What sounds until told to stop. A frame step stops by itself. */
  let sounding: "shuttle" | "drag" | null = null;
  /** The pointer's last frame in a drag, in output samples, and its speed in samples per sample. */
  let drag: { position: number; at: number; velocity: number } | null = null;
  /** The latest step can be interrupted while the context starts or while the frame sounds. */
  let step: {
    command: number;
    sent: boolean;
    position: number;
    length: number;
    at: number;
  } | null = null;
  let suspend = 0;
  let resuming: Promise<void> | null = null;
  let parked = 0;
  const probes: ((probe: Probe) => void)[] = [];
  const hook: ScrubAudioProbe = {
    context: () => audio?.context.state ?? null,
    probe: () =>
      audio?.node
        ? new Promise((resolve) => {
            probes.push(resolve);
            post({ type: "probe" });
          })
        : Promise.resolve(null),
    gain: () => audio?.gain?.gain.value ?? null,
    sounded: null,
  };
  window.cutroomScrubAudio = hook;

  /** The playhead the keys drive, and the source file when that is the source viewer's. */
  function active() {
    const { file, shown } = useSource.getState();
    return file && shown
      ? { player: sourcePlayer, file }
      : { player: timeline, file: null };
  }

  function post(message: ToWorklet, transfer: Transferable[] = []) {
    audio?.node?.port.postMessage(message, transfer);
  }

  /**
   * The audio frame the device plays at page time `at`, or null until the output clock runs.
   * Just after the context starts or resumes, the clock still reports where it stopped.
   */
  function frameAt(context: AudioContext, at: number) {
    const { contextTime, performanceTime } = context.getOutputTimestamp();
    if (
      context.state !== "running" ||
      !contextTime ||
      !performanceTime ||
      at - performanceTime > 100
    )
      return null;
    return Math.round(
      (contextTime + (at - performanceTime) / 1000) * SAMPLE_RATE,
    );
  }

  function monitorGain() {
    const { muted, volume } = active().player.use.getState();
    return muted ? 0 : Math.max(0, Math.min(1, volume));
  }

  function create() {
    const context = new AudioContext({
      sampleRate: SAMPLE_RATE,
      latencyHint: "interactive",
    });
    const cache = createChunkCache({
      load: (chunk, signal) => {
        const { projectId } = useTimeline.getState();
        return projectId
          ? loadChunk(projectId, chunk, signal)
          : Promise.resolve({ kind: "pending" });
      },
      send: ({ source, index }, samples) =>
        post({ type: "chunk", source: sourceId(source), index, samples }, [
          samples.buffer,
        ]),
      drop: ({ source, index }) =>
        post({ type: "drop", source: sourceId(source), index }),
    });
    audio = { context, node: null, gain: null, cache };
    const created = audio;
    void context.audioWorklet
      .addModule(workletUrl)
      .then(() => {
        if (audio !== created) return;
        const node = new AudioWorkletNode(context, "cutroom-scrub-audio", {
          numberOfInputs: 0,
          outputChannelCount: [1],
        });
        node.port.onmessage = ({ data }: MessageEvent<FromWorklet>) => {
          if (data.type === "probe") return probes.shift()?.(data);
          hook.sounded = {
            posted: performance.now(),
            heard: pageTimeOf(context, data.frame),
            outputLatency: context.outputLatency ?? 0,
          };
        };
        const gain = context.createGain();
        gain.gain.value = monitorGain();
        node.connect(gain);
        gain.connect(context.destination);
        created.node = node;
        created.gain = gain;
        centre = Number.NaN;
        anchor = null;
        sync();
      })
      .catch((error: unknown) => {
        console.warn("Scrub audio could not start", error);
        if (audio === created) {
          audio = null;
          created.cache.close();
          void created.context.close().catch(() => {});
        }
      });
  }

  /**
   * The segments that can sound, rebuilt only when what they come from changed: the timeline and
   * the file listing, or the source file and its length.
   */
  function segments() {
    const { file } = active();
    const files = useWorkspace.getState().fileChanges;
    const { view } = useTimeline.getState();
    const { duration, fps } = sourcePlayer.use.getState();
    const from = file ? [file, files, duration, fps] : [view, files];
    if (plan?.from.every((value, index) => value === from[index]))
      return plan.segments;
    centre = Number.NaN;
    if (file) {
      const version = files[file.path];
      const samplesPerFrame = (SAMPLE_RATE * fps.den) / fps.num;
      plan = {
        from,
        // A source's frame 0 is its first picture, which can come after its sound begins.
        segments:
          file.hasAudio && version !== null
            ? [
                {
                  clipId: "source",
                  source: { path: file.path, version: version ?? "" },
                  samples: {
                    start: 0,
                    end: Math.ceil(duration * samplesPerFrame),
                  },
                  map: {
                    kind: "line",
                    offset: Math.round((file.start ?? 0) * SAMPLE_RATE),
                  },
                  gain: [{ at: 0, gain: 1 }],
                },
              ]
            : [],
      };
      return plan.segments;
    }
    plan = {
      from,
      segments: view
        ? scrubPlan(view.timeline, {
            composition: view.composition,
            versions: files,
          }).filter(({ gain }) => gain.some(({ gain }) => gain > 0))
        : [],
    };
    return plan.segments;
  }

  /** Holds the segments and chunks within reach of output sample `at`. */
  function hold(at: number) {
    const all = segments();
    if (Math.abs(at - centre) < REFRESH) return;
    centre = at;
    const near = all.filter(
      ({ samples }) => samples.start < at + REACH && samples.end > at - REACH,
    );
    post({ type: "segments", segments: near });
    audio?.cache.want(chunksNear(near, at - REACH, at + REACH, at));
  }

  /** Stops any sound, and lets the context sleep once nothing has sounded for a while. */
  function quiet() {
    if (sounding) post({ type: "stop" });
    sounding = null;
    anchor = null;
    drag = null;
    if (!audio || suspend || audio.context.state !== "running") return;
    const { context } = audio;
    suspend = window.setTimeout(() => {
      suspend = 0;
      void context.suspend().catch(() => {});
    }, SUSPEND_MS);
  }

  /** The running context once its worklet has loaded; null while it is made or resumed. */
  function ready() {
    if (!audio) {
      create();
      return null;
    }
    const { context, node } = audio;
    if (!node) return null;
    clearTimeout(suspend);
    suspend = 0;
    if (context.state === "running") return context;
    if (!resuming) {
      const attempt = context.resume().then(
        () => {
          if (resuming === attempt) resuming = null;
          if (audio?.context === context && context.state === "running") sync();
        },
        () => {
          if (resuming === attempt) resuming = null;
        },
      );
      resuming = attempt;
    }
    return null;
  }

  function cancelStep() {
    if (step?.sent) post({ type: "stop" });
    step = null;
  }

  function sync() {
    const { player: transport } = active();
    // A drag or step still moves the picture. Never replay its sound later.
    if (transport === timeline && !canScrubTimeline()) {
      cancelStep();
      return quiet();
    }
    const { state, frame, fps, muted, volume } = transport.use.getState();
    if (audio?.gain) {
      const targetGain = muted ? 0 : Math.max(0, Math.min(1, volume));
      if (audio.gain.gain.value !== targetGain)
        audio.gain.gain.value = targetGain;
    }
    const scrubbing = useWorkspace.getState().audioScrubbing && !muted;
    const samplesPerFrame = (SAMPLE_RATE * fps.den) / fps.num;
    const position = frame * samplesPerFrame;
    if (
      step &&
      (!scrubbing ||
        step.command !== transport.commandId ||
        (!step.sent && performance.now() - step.at > 250))
    )
      cancelStep();
    if (step && !step.sent && ready()) {
      hold(step.position);
      post({ type: "frame", position: step.position, length: step.length });
      step.sent = true;
    }
    const shuttle = state.kind === "shuttle" && !muted;
    const dragging = state.kind === "scrubbing" && scrubbing;
    if (!shuttle && !dragging) {
      quiet();
      // A parked playhead fetches what is under it, once the engine has been used.
      if (audio?.node && state.kind === "stopped") {
        clearTimeout(parked);
        parked = window.setTimeout(() => hold(position), 300);
      }
      return;
    }
    const context = ready();
    if (!context) return;
    hold(position);
    const now = performance.now();
    const heard = frameAt(context, now);
    // The next frame asks again.
    if (heard === null) return;
    if (dragging) {
      // A drag can take over from a shuttle without a stop between them.
      if (sounding === "shuttle") {
        post({ type: "stop" });
        sounding = null;
        anchor = null;
      }
      return chase(heard, position, samplesPerFrame, now);
    }
    const speed = velocity(state);
    const at = (transport.shuttlePosition(now) ?? frame) * samplesPerFrame;
    if (sounding === "shuttle" && anchor?.velocity === speed) {
      // The output clock jitters by a few milliseconds, and the picture moves once per display
      // refresh, which at 8x spans several frames: within a frame or a refresh of motion,
      // whichever is longer, the sound is in step with the picture.
      const tolerance = Math.max(
        samplesPerFrame,
        (Math.abs(speed) * SAMPLE_RATE) / 60,
      );
      const sound = anchor.position + (heard - anchor.frame) * speed;
      if (Math.abs(sound - at) <= tolerance) return;
    }
    anchor = { frame: heard, position: at, velocity: speed };
    sounding = "shuttle";
    drag = null;
    post({ type: "run", ...anchor });
  }

  /**
   * Reports the frame a drag reached. The pointer's speed is measured between frames: a press,
   * a move after a long pause, or a jump no hand drags at only marks where the pointer is.
   */
  function chase(
    heard: number,
    position: number,
    samplesPerFrame: number,
    now: number,
  ) {
    const last = drag;
    if (last?.position === position) return;
    const elapsed = last ? ((now - last.at) / 1000) * SAMPLE_RATE : Infinity;
    const measured = last ? (position - last.position) / elapsed : 0;
    const moving = elapsed <= PAUSE && Math.abs(measured) <= FASTEST_DRAG;
    const speed = !moving
      ? 0
      : sounding === "drag"
        ? (last!.velocity + measured) / 2
        : measured;
    drag = { position, at: now, velocity: speed };
    // A sounding drag crosses over to where a jump lands; otherwise wait for motion.
    if (!moving && sounding !== "drag") return;
    sounding = "drag";
    anchor = null;
    post({
      type: "chase",
      frame: heard,
      position,
      velocity: speed,
      // Silent within a frame of the pointer resting, but never between two display refreshes.
      rest: Math.max(samplesPerFrame, SAMPLE_RATE / 30),
    });
  }

  const follow = (transport: Transport) =>
    transport.use.subscribe((now, before) => {
      if (active().player !== transport) return;
      if (
        now.steps !== before.steps &&
        useWorkspace.getState().audioScrubbing
      ) {
        const samplesPerFrame = (SAMPLE_RATE * now.fps.den) / now.fps.num;
        const first = Math.round(now.frame * samplesPerFrame);
        step = {
          command: transport.commandId,
          sent: false,
          position: first,
          length: Math.round((now.frame + 1) * samplesPerFrame) - first,
          at: performance.now(),
        };
      } else if (
        now.state === before.state &&
        now.muted === before.muted &&
        now.volume === before.volume &&
        now.state.kind !== "shuttle" &&
        now.state.kind !== "scrubbing" &&
        !audio?.node
      )
        return;
      sync();
    });
  const unsubscribe = [
    follow(timeline),
    follow(sourcePlayer),
    // Showing or closing a source hands the sound to the other playhead, with nothing left playing.
    useSource.subscribe((now, before) => {
      if (now.file === before.file && now.shown === before.shown) return;
      quiet();
      cancelStep();
      sync();
    }),
  ];

  return () => {
    for (const stop of unsubscribe) stop();
    clearTimeout(suspend);
    clearTimeout(parked);
    resuming = null;
    if (window.cutroomScrubAudio === hook) delete window.cutroomScrubAudio;
    if (!audio) return;
    audio.cache.close();
    void audio.context.close().catch(() => {});
    audio = null;
  };
}

/** The page time an audio frame is heard, through the output clock. */
function pageTimeOf(context: AudioContext, frame: number) {
  const { contextTime = 0, performanceTime = 0 } = context.getOutputTimestamp();
  return performanceTime + (frame / SAMPLE_RATE - contextTime) * 1000;
}
