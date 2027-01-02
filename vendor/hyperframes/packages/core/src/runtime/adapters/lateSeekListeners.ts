// Added by Cutroom so a canvas that sets itself up after a seek still shows that seek's time.
import { wallSetTimeout } from "../wallClock";
import { isSendingSeek, registerSeekCompletion, replaySeekTo } from "./seek-dispatch";

const LONGEST_GPU_SETUP_MS = 10_000;

type GpuAnswer = { requestDevice?: (...args: unknown[]) => Promise<unknown> } | null;
type Gpu = { requestAdapter: (...args: unknown[]) => Promise<GpuAnswer> };

let redrawOnceReady: () => Promise<void> | void = () => {};

/** Runs `redraw` when a scene has its GPU device, as part of the seek then under way. Returns its removal. */
export function onceGpuIsReady(redraw: () => Promise<void>): () => void {
  redrawOnceReady = redraw;
  return () => {
    if (redrawOnceReady === redraw) redrawOnceReady = () => {};
  };
}

/** Holds the seek until `answer` has come and the code awaiting it, then `next`, has run. */
function holdSeekFor(answer: Promise<unknown>, next?: () => Promise<void> | void): void {
  const after = (ms: number) => new Promise((resolve) => wallSetTimeout(() => resolve(null), ms));
  const handled = answer.then(
    () => after(0).then(next),
    () => null,
  );
  registerSeekCompletion(Promise.race([handled, after(LONGEST_GPU_SETUP_MS)]), "hf-seek");
}

/** Canvases add their `hf-seek` listener once textures, shaders or a WebGPU device are ready: often after the seek. */
export function installLateSeekListeners(): void {
  const add = window.addEventListener;
  const known = new WeakSet<object>();
  window.addEventListener = function (
    this: Window | undefined,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    add.call(this ?? window, type, listener as EventListener, options);
    if (type !== "hf-seek" || !listener || known.has(listener)) return;
    known.add(listener);
    // One that a redraw adds waits for the next seek, or it would add another without end.
    if (!isSendingSeek()) queueMicrotask(() => replaySeekTo(listener));
  } as typeof window.addEventListener;

  const gpu = (navigator as { gpu?: Gpu }).gpu;
  if (!gpu) return;
  const requestAdapter = gpu.requestAdapter;
  gpu.requestAdapter = function (...args) {
    const asked = requestAdapter.apply(gpu, args).then((adapter) => {
      const requestDevice = adapter?.requestDevice;
      if (!adapter || !requestDevice) return adapter;
      adapter.requestDevice = (...deviceArgs) => {
        const device = requestDevice.apply(adapter, deviceArgs);
        holdSeekFor(device, () => redrawOnceReady());
        return device;
      };
      return adapter;
    });
    holdSeekFor(asked);
    return asked;
  };
}
