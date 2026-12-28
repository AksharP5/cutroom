/** Each render sizes its workers to the whole machine. One turn covers all
 * angles or Resolve layers of an export, including worker cleanup. */
export class ExportQueue {
  private readonly turns = new Set<() => void>();

  constructor(
    private readonly revision?: (
      projectId: string,
      composition: string,
    ) => Promise<string>,
  ) {}

  reserve(projectId: string, composition: string) {
    const ready = Promise.withResolvers<void>();
    const wake = () => ready.resolve();
    let waiting = this.turns.size > 0;
    this.turns.add(wake);
    const wait = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", wake, { once: true });
      try {
        const requested = await this.revision?.(projectId, composition);
        await ready.promise;
        signal.throwIfAborted();
        if (
          this.revision &&
          requested !== (await this.revision(projectId, composition))
        )
          throw new Error(
            "This project changed while its export was queued. Start a new export to use the latest edit.",
          );
        waiting = false;
      } finally {
        signal.removeEventListener("abort", wake);
      }
    };
    // A later camera angle must also fail if the requested edit changed.
    let admission: Promise<void> | undefined;
    return {
      get waiting() {
        return waiting;
      },
      wait: (signal: AbortSignal) => (admission ??= wait(signal)),
      release: () => {
        this.turns.delete(wake);
        this.turns.values().next().value?.();
      },
    };
  }
}
