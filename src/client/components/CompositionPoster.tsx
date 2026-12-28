import { memo, useCallback } from "react";

// All windows share six HTTP connections. Three reads and the server's one
// render leave room for editor actions, even on a slow disk.
let nextRead = 0;
async function loadPoster(url: string, signal: AbortSignal) {
  const read = async (path: string) => {
    const response = await fetch(path, { signal, priority: "low" });
    if (!response.ok) throw new Error(response.statusText);
    return response.status === 204 ? null : response.blob();
  };
  const saved = await navigator.locks.request(
    `cutroom:poster-read:${nextRead++ % 3}`,
    { signal },
    () => read(`${url}&cached=1`),
  );
  return (
    saved ??
    navigator.locks.request("cutroom:poster-render", { signal }, () =>
      read(url),
    )
  );
}

export const CompositionPoster = memo(function CompositionPoster({
  url,
  onState,
}: {
  url: string;
  onState?: (state: "ready" | "missing") => void;
}) {
  const loadImage = useCallback(
    (image: HTMLImageElement) => {
      const closing = new AbortController();
      let src: string | undefined;
      void loadPoster(url, closing.signal)
        .then((blob) => {
          if (closing.signal.aborted) return;
          if (!blob) return onState?.("missing");
          src = URL.createObjectURL(blob);
          image.src = src;
        })
        .catch(() => {
          if (!closing.signal.aborted) onState?.("missing");
        });
      return () => {
        closing.abort();
        if (src) URL.revokeObjectURL(src);
      };
    },
    [url, onState],
  );
  return (
    <img
      ref={loadImage}
      alt=""
      draggable={false}
      onLoad={() => onState?.("ready")}
      onError={() => onState?.("missing")}
    />
  );
});
