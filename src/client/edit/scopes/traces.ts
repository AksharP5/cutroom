export type ScopeTraces = { parade: ImageData; vector: ImageData };

export const READ_WIDTH = 384;
export const READ_HEIGHT = 216;
export const SCOPE_WIDTH = 300;
export const SCOPE_HEIGHT = 150;
const COLUMN = SCOPE_WIDTH / 3;
/** The vectorscope's radius in pixels for a BT.709 chroma of 0.5, a fully saturated primary. */
export const VECTOR_RADIUS = 70;
const CHANNELS = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
] as const;

const rowOf = (value: number) =>
  Math.round(((255 - value) * (SCOPE_HEIGHT - 1)) / 255);
const strength = (count: number, full: number) =>
  Math.min(1, Math.log1p(count) / Math.log1p(full));

/** Bins an RGBA frame of READ_WIDTH by READ_HEIGHT into the parade and vectorscope traces. */
export function traceFrame(data: Uint8ClampedArray): ScopeTraces {
  const parade = new Uint32Array(SCOPE_WIDTH * SCOPE_HEIGHT);
  const vector = new Uint32Array(SCOPE_WIDTH * SCOPE_HEIGHT);
  for (let y = 0; y < READ_HEIGHT; y++)
    for (let x = 0; x < READ_WIDTH; x++) {
      const at = (y * READ_WIDTH + x) * 4;
      const r = data[at]!;
      const g = data[at + 1]!;
      const b = data[at + 2]!;
      const column = Math.floor((x * COLUMN) / READ_WIDTH);
      parade[rowOf(r) * SCOPE_WIDTH + column]!++;
      parade[rowOf(g) * SCOPE_WIDTH + COLUMN + column]!++;
      parade[rowOf(b) * SCOPE_WIDTH + 2 * COLUMN + column]!++;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const cb = (b - luma) / 1.8556 / 255;
      const cr = (r - luma) / 1.5748 / 255;
      const vx = Math.round(SCOPE_WIDTH / 2 + cb * 2 * VECTOR_RADIUS);
      const vy = Math.round(SCOPE_HEIGHT / 2 - cr * 2 * VECTOR_RADIUS);
      vector[vy * SCOPE_WIDTH + vx]!++;
    }
  const paradeImage = new ImageData(SCOPE_WIDTH, SCOPE_HEIGHT);
  const vectorImage = new ImageData(SCOPE_WIDTH, SCOPE_HEIGHT);
  for (let at = 0; at < parade.length; at++) {
    const [r, g, b] = CHANNELS[Math.floor((at % SCOPE_WIDTH) / COLUMN)]!;
    paradeImage.data.set(
      [r, g, b, Math.round(0.6 * 255 * strength(parade[at]!, 24))],
      at * 4,
    );
    vectorImage.data.set(
      [255, 255, 255, Math.round(255 * strength(vector[at]!, 16))],
      at * 4,
    );
  }
  return { parade: paradeImage, vector: vectorImage };
}
