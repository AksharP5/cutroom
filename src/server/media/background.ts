import { readFileSync, writeFileSync } from "node:fs";
import { getPriority, setPriority } from "node:os";

/** Below playback and the editor. FFmpeg children inherit it. */
const NICE = 10;

/** Lowers this worker for good: a process cannot raise its own priority again. */
export function yieldToEditor() {
  if (getPriority() < NICE) setPriority(NICE);
  if (process.platform !== "linux") return;
  // With autogroup scheduling the kernel shares the CPU between sessions before it reads nice
  // values, so a niced worker that leads its own session would still get a full session's share.
  // The value has to go on the session. Only a session leader writes it: in the server's session
  // it would lower the server too. Kernels without autogroup refuse the write.
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const session = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
    if (session === process.pid)
      writeFileSync("/proc/self/autogroup", String(NICE));
  } catch {}
}
