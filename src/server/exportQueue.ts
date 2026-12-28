import { SerialQueue } from "./serialQueue";

/** Each render sizes its workers to the whole machine. One turn covers all
 * angles or Resolve layers of an export, including worker cleanup. */
export class ExportQueue {
  private readonly queue = new SerialQueue();
  private readonly scans = new Map<string, Promise<void>>();

  constructor(
    private readonly revision?: (
      projectId: string,
      composition: string,
    ) => Promise<string>,
  ) {}

  // The caller can edit as soon as it has a job ID. Wait for the initial file
  // scan before replying, without making it wait for the renderer.
  captured(projectId: string) {
    return this.scans.get(projectId);
  }

  reserve(projectId: string, composition: string) {
    const turn = this.queue.reserve();
    let waiting = turn.waiting;
    const wait = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const scan = this.revision?.(projectId, composition);
      if (scan) {
        const clear = () => {
          this.scans.delete(projectId);
        };
        // The job itself reports scan errors.
        this.scans.set(projectId, scan.then(clear, clear));
      }
      const requested = await scan;
      await turn.wait(signal);
      if (
        this.revision &&
        requested !== (await this.revision(projectId, composition))
      )
        throw new Error(
          "This project changed while its export was queued. Start a new export to use the latest edit.",
        );
      waiting = false;
    };
    // A later camera angle must also fail if the requested edit changed.
    let admission: Promise<void> | undefined;
    return {
      get waiting() {
        return waiting;
      },
      wait: (signal: AbortSignal) => (admission ??= wait(signal)),
      release: turn.release,
    };
  }
}
