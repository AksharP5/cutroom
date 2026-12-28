import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hasCode } from "../../local/mediaImport";
import { tied, tiedBun } from "../tied";
import { frameCommand } from "./thumbnail";
import { MediaEventSchema } from "./protocol";
import type { MediaTask, TranscribeTask } from "./protocol";
import type { z } from "zod";

export function startMediaWorker(
  task: MediaTask | TranscribeTask,
  workerUrl: URL | undefined,
  stopTimeoutMs: number,
  /** Progress, each piece of an editing proxy as it is made, and a filmstrip sheet's tiles. */
  onEvent: (
    event: Exclude<
      z.infer<typeof MediaEventSchema>,
      { type: "started" | "done" | "error" }
    >,
  ) => void = () => {},
) {
  // A single JPEG has no progress or intermediate tasks. Keep the same process
  // group and parent-death handling, without loading the whole media worker.
  const still =
    !workerUrl &&
    "kind" in task &&
    (task.kind === "frame" || task.kind === "thumbnail");
  const command = still
    ? tied(frameCommand(task))
    : [
        ...tiedBun,
        fileURLToPath(workerUrl ?? new URL("./worker.ts", import.meta.url)),
      ];
  const child = Bun.spawn(command, {
    cwd: still ? task.directory : undefined,
    // Bun owns a Blob's write, so a worker stopped before it reads a long proxy plan cannot fail the server.
    stdin: still ? "ignore" : new Blob([JSON.stringify(task)]),
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
  });
  let stopTimeout: ReturnType<typeof setTimeout> | undefined;
  const signal = (signal: NodeJS.Signals, pid = -child.pid) => {
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(pid, signal);
    } catch (error) {
      if (!hasCode(error, "ESRCH")) throw error;
    }
  };
  // SIGSTOP before Bun starts its --no-orphans watcher can strand a stopped
  // worker after a crash. Remember playback's latest request until startup.
  let status: "starting" | "started" | "exited" = "starting";
  let pause: symbol | undefined;
  // The group remains addressable after the worker dies, including an FFmpeg child it orphaned.
  const exited = child.exited.finally(() => {
    status = "exited";
    pause = undefined;
    signal("SIGKILL");
  });
  const stop = async (request: symbol) => {
    try {
      if (process.platform === "linux") {
        // During vfork, a group stop can freeze the new child before Bun
        // arms its parent-death signal. The worker can only stop once the
        // spawn finishes. A resume or cancel invalidates the pending stop.
        signal("SIGSTOP", child.pid);
        while (pause === request) {
          const stat = await readFile(`/proc/${child.pid}/stat`, "utf8");
          const state = stat[stat.lastIndexOf(")") + 2];
          if (state === "T") break;
          if (state === "Z" || state === "X") return;
          await Bun.sleep(5);
        }
      }
      if (pause === request) signal("SIGSTOP");
    } catch (error) {
      if (hasCode(error, "ENOENT", "ESRCH")) return;
      console.warn("Could not pause the media worker.", error);
    }
  };
  // One JSON event per line: progress while it works, then done or error.
  const output = (async () => {
    let raw = "";
    let outcome: z.infer<typeof MediaEventSchema> | undefined;
    let line = "";
    const read = (text: string) => {
      if (!text.trim()) return;
      const event = MediaEventSchema.parse(JSON.parse(text));
      if (event.type === "started") {
        if (status !== "starting") return;
        status = "started";
        if (pause) void stop(pause);
        return;
      }
      raw = (raw + text + "\n").slice(-8000);
      if (event.type !== "done" && event.type !== "error") onEvent(event);
      else outcome = event;
    };
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      const text = decoder.decode(chunk, { stream: true });
      const lines = (line + text).split("\n");
      line = lines.pop()!;
      for (const complete of lines) read(complete);
    }
    read(line);
    return { raw, outcome };
  })();
  const errors = (async () => {
    let tail = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr)
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8000);
    return tail;
  })();
  return {
    pause(value: boolean) {
      if (
        process.platform === "win32" ||
        status === "exited" ||
        stopTimeout ||
        !!pause === value
      )
        return;
      pause = value ? Symbol() : undefined;
      if (status === "starting") return;
      if (pause) void stop(pause);
      else signal("SIGCONT");
    },
    cancel() {
      if (status === "exited") return;
      if (status === "started" && pause) signal("SIGCONT");
      pause = undefined;
      signal("SIGTERM");
      stopTimeout ??= setTimeout(() => signal("SIGKILL"), stopTimeoutMs);
    },
    done: (async () => {
      try {
        const code = await exited;
        const [{ raw, outcome }, error] = await Promise.all([output, errors]);
        if (code !== 0)
          throw new Error(
            error.trim() ||
              raw.trim() ||
              `Media worker exited with code ${code}.`,
          );
        if (still) return;
        if (!outcome) throw new Error("The media worker reported no outcome.");
        if (outcome.type === "error") throw new Error(outcome.error);
      } finally {
        signal("SIGKILL");
        clearTimeout(stopTimeout);
        await exited;
      }
    })(),
  };
}
