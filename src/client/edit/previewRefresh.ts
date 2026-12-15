/** One refresh in flight and one replaceable destination. Saves and history stay in their
 * existing queues; only preview invalidations coalesce. A superseded snapshot is discarded.
 */
export function previewRefresh<T>(
  refresh: (value: T, latest: () => boolean) => Promise<void>,
  failed: (error: unknown) => void,
) {
  let pending: { value: T } | null = null;
  let current: { value: T } | null = null;
  let running = false;
  let disposed = false;
  let idle: (() => void)[] = [];
  const busy = () => running || pending !== null;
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
    busy,
    push(value: T) {
      current = pending = { value };
      if (!running && !disposed) void drain();
    },
    invalidate() {
      current = pending = null;
    },
    dispose() {
      disposed = true;
      current = pending = null;
      settle();
    },
    /** Resolves once every refresh pushed so far has run; null when none is waiting or running. */
    idle() {
      if (!busy()) return null;
      return new Promise<void>((resolve) => idle.push(resolve));
    },
  };
}
