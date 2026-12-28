import { expect } from "bun:test";

export async function rgbAt(path: string, x: number, y: number) {
  const child = Bun.spawn(
    [
      "ffmpeg",
      "-nostdin",
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `crop=2:2:${x}:${y},format=rgb24`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const pixels = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  expect(await child.exited).toBe(0);
  return [pixels[0]!, pixels[1]!, pixels[2]!] as const;
}

// An untagged SD blue bar as displayed by Chromium, allowing for JPEG quantisation.
export function expectSdBlue(pixels: ArrayLike<number>, offset = 0) {
  for (const [channel, expected] of [26, 34, 254].entries())
    expect(Math.abs(pixels[offset + channel]! - expected)).toBeLessThanOrEqual(
      6,
    );
}
