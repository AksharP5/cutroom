/** A waiter can leave immediately. Once admitted, only the worker can
 * release its turn, after any files and processes have been cleaned up. */
export class SerialQueue {
  private readonly turns = new Set<() => void>();

  reserve() {
    const ready = Promise.withResolvers<void>();
    const wake = () => ready.resolve();
    const waiting = this.turns.size > 0;
    this.turns.add(wake);
    return {
      waiting,
      async wait(signal?: AbortSignal) {
        signal?.throwIfAborted();
        if (!waiting) return;
        signal?.addEventListener("abort", wake, { once: true });
        await ready.promise;
        signal?.removeEventListener("abort", wake);
        signal?.throwIfAborted();
      },
      release: () => {
        const active = this.turns.values().next().value === wake;
        this.turns.delete(wake);
        if (active) this.turns.values().next().value?.();
      },
    };
  }
}
