import {
  vignetteParameters,
  type Vignette,
} from "../../shared/timeline/grade.ts";

export function vignetteMask(width: number, height: number, details: Vignette) {
  const [amount, midpoint, power, feather] = vignetteParameters(details);
  const size = Math.min(width, height);
  const axis = (length: number) =>
    Float64Array.from({ length }, (_, i) =>
      Math.pow(Math.abs(2 * i + 1 - length) / size, power),
    );
  const x = axis(width);
  const y = axis(height);
  const luma = width * height;
  const mask = Buffer.alloc(luma * 1.5);
  for (let row = 0; row < height / 2; row++) {
    for (let col = 0; col < width / 2; col++) {
      const distance = Math.pow(x[col]! + y[row]!, 1 / power);
      const t = Math.min(1, Math.max(0, (distance - midpoint) / feather));
      const value = Math.round(255 * amount * t * t * (3 - 2 * t));
      mask[row * width + col] = mask[(row + 1) * width - 1 - col] = value;
    }
    mask.copy(mask, (height - 1 - row) * width, row * width, (row + 1) * width);
  }
  fillChroma(mask, width, height);
  return mask;
}

/** Averages a mask's luma plane into the two chroma planes after it. */
export function fillChroma(mask: Buffer, width: number, height: number) {
  const luma = width * height;
  let chroma = luma;
  for (let row = 0; row < height; row += 2)
    for (let col = 0; col < width; col += 2) {
      const i = row * width + col;
      mask[chroma++] =
        (mask[i]! +
          mask[i + 1]! +
          mask[i + width]! +
          mask[i + width + 1]! +
          2) >>
        2;
    }
  mask.copy(mask, chroma, luma, chroma);
}
