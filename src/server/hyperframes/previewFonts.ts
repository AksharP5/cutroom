/**
 * Asks Google Fonts for the preview, which draws the font from this computer when it gets no answer.
 * A network that drops packets leaves a request open for minutes, before the answer or partway
 * through a file, and the preview waits on it. After one goes quiet the next ones fail at once for a
 * while, so each edit does not wait again.
 */
export function createPreviewFontFetch({
  answerMs = 4000,
  stallMs = 4000,
  restMs = 60_000,
} = {}) {
  let restUntil = 0;
  const ask = async (...[url, init]: Parameters<typeof fetch>) => {
    if (performance.now() < restUntil)
      throw new Error("Google Fonts did not answer a moment ago.");
    const quiet = new AbortController();
    const giveUpAfter = (ms: number) =>
      setTimeout(() => {
        if (init?.signal?.aborted) return;
        restUntil = performance.now() + restMs;
        quiet.abort(new Error("Google Fonts did not answer."));
      }, ms);
    const waiting = giveUpAfter(answerMs);
    const response = await fetch(url, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, quiet.signal])
        : quiet.signal,
    }).finally(() => clearTimeout(waiting));
    if (!response.ok || !response.body) return response;
    const arriving = giveUpAfter(stallMs);
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            arriving.refresh();
            controller.enqueue(chunk);
          },
          flush: () => clearTimeout(arriving),
        }),
      ),
      response,
    );
  };
  return Object.assign(ask, { preconnect: fetch.preconnect });
}
