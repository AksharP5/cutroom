import { create } from "zustand";
import { READ_HEIGHT, READ_WIDTH } from "./traces";
import type { ScopeTraces } from "./traces";
import { useWorkspace } from "../../workspace";

const SETTING = "cutroom.scopes";
/** While playing, the scopes read at most 12 frames a second. */
const PLAYING_INTERVAL = 1000 / 12;

export const useScopes = create(() => ({
  open: localStorage.getItem(SETTING) === "true",
  traces: null as ScopeTraces | null,
}));
useScopes.subscribe(({ open }, previous) => {
  if (open !== previous.open) {
    localStorage.setItem(SETTING, String(open));
    if (!open) {
      closeBitmaps(waiting);
      waiting = null;
    }
  }
});

export const scopesShown = () =>
  useScopes.getState().open && useWorkspace.getState().inspector;

let worker: Worker | undefined;
let reading = false;
let waiting: ImageBitmap[] | null = null;
let lastRead = -Infinity;

function closeBitmaps(layers: readonly ImageBitmap[] | null) {
  if (!layers) return;
  for (const layer of layers) layer.close();
}

function read(layers: ImageBitmap[]) {
  if (!scopesShown()) {
    closeBitmaps(layers);
    return;
  }
  if (reading) {
    closeBitmaps(waiting);
    waiting = layers;
    return;
  }
  if (!worker) {
    const nextWorker = new Worker(
      new URL("./scopesWorker.ts", import.meta.url),
      {
        type: "module",
      },
    );
    const resetWorker = () => {
      reading = false;
      closeBitmaps(waiting);
      waiting = null;
    };
    nextWorker.onmessage = ({ data }: MessageEvent<ScopeTraces>) => {
      reading = false;
      if (useScopes.getState().open) useScopes.setState({ traces: data });
      const next = waiting;
      waiting = null;
      if (!next) return;
      if (!scopesShown()) {
        closeBitmaps(next);
        return;
      }
      read(next);
    };
    nextWorker.onerror = resetWorker;
    nextWorker.onmessageerror = resetWorker;
    worker = nextWorker;
  }
  reading = true;
  try {
    worker.postMessage(layers, layers);
  } catch {
    reading = false;
    closeBitmaps(layers);
    closeBitmaps(waiting);
    waiting = null;
  }
}

/** Reads the graded footage the pipeline just drew on `canvases`, bottom first, into the open scopes. */
export function tapScopes(canvases: HTMLCanvasElement[], playing: boolean) {
  if (!scopesShown()) return;
  const now = performance.now();
  if (playing && now - lastRead < PLAYING_INTERVAL) return;
  lastRead = now;
  void Promise.allSettled(
    canvases.map((canvas) =>
      createImageBitmap(canvas, {
        resizeWidth: READ_WIDTH,
        resizeHeight: READ_HEIGHT,
        resizeQuality: "medium",
      }),
    ),
  ).then((results) => {
    const layers: ImageBitmap[] = [];
    let failed = false;
    for (const result of results) {
      if (result.status === "fulfilled") layers.push(result.value);
      else failed = true;
    }
    if (failed || !scopesShown()) {
      closeBitmaps(layers);
      return;
    }
    read(layers);
  });
}
