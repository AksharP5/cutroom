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
  if (open !== previous.open) localStorage.setItem(SETTING, String(open));
});

export const scopesShown = () =>
  useScopes.getState().open && useWorkspace.getState().inspector;

let worker: Worker | undefined;
let reading = false;
let waiting: ImageBitmap[] | null = null;
let lastRead = -Infinity;

function read(layers: ImageBitmap[]) {
  if (reading) {
    for (const layer of waiting ?? []) layer.close();
    waiting = layers;
    return;
  }
  reading = true;
  if (!worker) {
    worker = new Worker(new URL("./scopesWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({ data }: MessageEvent<ScopeTraces>) => {
      reading = false;
      if (useScopes.getState().open) useScopes.setState({ traces: data });
      const next = waiting;
      waiting = null;
      if (next) read(next);
    };
  }
  worker.postMessage(layers, layers);
}

/** Reads the graded footage the pipeline just drew on `canvases`, bottom first, into the open scopes. */
export function tapScopes(canvases: HTMLCanvasElement[], playing: boolean) {
  if (!scopesShown()) return;
  const now = performance.now();
  if (playing && now - lastRead < PLAYING_INTERVAL) return;
  lastRead = now;
  void Promise.all(
    canvases.map((canvas) =>
      createImageBitmap(canvas, {
        resizeWidth: READ_WIDTH,
        resizeHeight: READ_HEIGHT,
        resizeQuality: "medium",
      }),
    ),
  ).then(read);
}
