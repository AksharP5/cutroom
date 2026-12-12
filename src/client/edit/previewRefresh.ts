let cut: { ready: Promise<void>; resume(): void } | undefined;

/** A full preview compile can block the timeline and footage reads that draw a stopped cut. */
export function prioritizeScriptPicture() {
  cut?.resume();
  const { promise, resolve } = Promise.withResolvers<void>();
  const resume = () => {
    if (cut?.ready !== promise) return;
    cut = undefined;
    clearTimeout(limit);
    resolve();
  };
  // A watcher can miss a write, or Undo can restore the old revision before the read.
  const limit = setTimeout(resume, 500);
  cut = { ready: promise, resume };
}

export function followFootagePlan(plan: Promise<void>) {
  if (cut) void plan.then(cut.resume, cut.resume);
}

/** One refresh in flight and one replaceable destination. Saves and history stay in their
 * existing queues; only preview invalidations coalesce. A superseded snapshot is discarded.
 */
export function previewRefresh<T>(
  refresh: (value: T, latest: () => boolean) => Promise<void>,
  failed: (error: unknown) => void,
) {
  type Entry = { value: T; picture: typeof cut };
  let pending: Entry | null = null;
  let current: Entry | null = null;
  let running = false;
  let disposed = false;
  let idle: (() => void)[] = [];
  const settle = () => {
    for (const resolve of idle) resolve();
    idle = [];
  };
  const drain = async () => {
    running = true;
    try {
      while (pending && !disposed) {
        const entry = pending;
        pending = null;
        if (entry.picture) {
          await entry.picture.ready;
          if (current !== entry || disposed) continue;
        }
        await refresh(entry.value, () => current === entry && !disposed);
      }
    } catch (error) {
      if (!disposed) failed(error);
    } finally {
      running = false;
      if (pending && !disposed) void drain();
      else settle();
    }
  };
  return {
    push(value: T) {
      current?.picture?.resume();
      current = pending = { value, picture: cut };
      if (!running && !disposed) void drain();
    },
    invalidate() {
      current?.picture?.resume();
      current = pending = null;
    },
    dispose() {
      cut?.resume();
      disposed = true;
      current = pending = null;
      settle();
    },
    /** Resolves once every refresh pushed so far has run; null when none is waiting or running. */
    idle() {
      cut?.resume();
      if (!running && !pending) return null;
      return new Promise<void>((resolve) => idle.push(resolve));
    },
  };
}
