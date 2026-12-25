/** Aborts a Node worker told to stop, or left behind by a server that is gone. */
export function workerAbort() {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("disconnect", () => {
    stop();
    // Nobody is left to force an end on work that does not stop.
    setTimeout(() => process.exit(1), 10_000).unref();
  });
  process.channel?.unref();
  // Progress sent to a server that is gone fails; the worker must still stop its programs.
  process.stdout.on("error", stop);
  return abort;
}
