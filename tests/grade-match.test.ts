import { expect, test } from "bun:test";
import { matchCube } from "../src/server/grade/match";

test("a missing skin sample uses one monotone fit even with repeated lightness anchors", () => {
  const grey = (values: number[]) =>
    Uint8Array.from(values.flatMap((v) => [v, v, v]));
  const { cube, anchors } = matchCube(
    grey([64, 64, 64, 128, 192]),
    grey([80, 80, 100, 150, 224]),
  );
  expect(anchors.whole).toBeDefined();
  expect(cube.size).toBe(33);
  const ramp = Array.from(
    { length: cube.size },
    (_, i) => cube.data[3 * i * (1 + 33 + 33 * 33)] * 255,
  );
  expect(ramp).toEqual(ramp.toSorted((a, b) => a - b));
  expect(ramp[8]).toBeCloseTo(90, -1);
  expect(ramp[24]).toBeCloseTo(224, -1);
});

test("skin needs at least two percent of both pictures to get its own anchors", () => {
  const frame = (count: number) =>
    Uint8Array.from(
      Array.from({ length: 100 }, (_, i) =>
        i < count ? [200, 130, 90] : [125, 125, 125],
      ).flat(),
    );
  expect(matchCube(frame(2), frame(1)).anchors.whole).toBeDefined();
  const { anchors } = matchCube(frame(2), frame(5));
  expect(anchors.skin?.before.a).toBeGreaterThan(10);
  expect(anchors.rest?.after.a).toBeCloseTo(0);
});
