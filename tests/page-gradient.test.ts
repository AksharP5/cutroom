import { expect, test } from "bun:test";
import { readPageGradient } from "../src/client/edit/inspector/pageGradient";

const read = (background: string) => readPageGradient(background, 400, 300);
const two = [
  { color: "#ff0000", position: 0 },
  { color: "#0000ff", position: 100 },
];
const rgb = "rgb(255, 0, 0), rgb(0, 0, 255)";

test("a gradient the page draws reads as a fill that draws the same", () => {
  expect(read(`linear-gradient(${rgb})`)).toEqual({
    type: "linear",
    angle: 180,
    repeat: false,
    stops: two,
  });
  expect(read(`linear-gradient(to left, ${rgb})`)).toMatchObject({
    angle: 270,
  });
  expect(read(`linear-gradient(to right bottom, ${rgb})`)).toMatchObject({
    angle: 143.13,
  });
  expect(read(`linear-gradient(-45deg, ${rgb})`)).toMatchObject({ angle: 315 });
  // Colours without a place share the space around them, and two places draw a flat band.
  expect(
    read(
      "linear-gradient(90deg, rgb(0, 0, 0) 20%, rgba(255, 255, 255, 0.5), rgb(255, 0, 0) 40% 60%)",
    ),
  ).toMatchObject({
    stops: [
      { color: "#000000", position: 20 },
      { color: "#ffffff80", position: 30 },
      { color: "#ff0000", position: 40 },
      { color: "#ff0000", position: 60 },
    ],
  });
  expect(read(`radial-gradient(${rgb})`)).toEqual({
    type: "radial",
    shape: "ellipse",
    size: "farthest-corner",
    x: 50,
    y: 50,
    repeat: false,
    stops: two,
  });
  expect(
    read(`repeating-radial-gradient(circle closest-side at 25% 75%, ${rgb})`),
  ).toMatchObject({
    shape: "circle",
    size: "closest-side",
    x: 25,
    y: 75,
    repeat: true,
  });
  expect(
    read(
      "conic-gradient(from 45deg at 10% 20%, rgb(255, 0, 0) 0deg, rgb(0, 0, 255) 360deg)",
    ),
  ).toEqual({
    type: "conic",
    angle: 45,
    x: 10,
    y: 20,
    repeat: false,
    stops: two,
  });
});

test("a background a fill has no settings for is left as it is", () => {
  for (const background of [
    "none",
    'url("photo.png")',
    `linear-gradient(${rgb}), url("photo.png")`,
    `linear-gradient(${rgb}), linear-gradient(${rgb})`,
    "linear-gradient(rgb(255, 0, 0) 10px, rgb(0, 0, 255) 40px)",
    `radial-gradient(30px at 50% 50%, ${rgb})`,
    `radial-gradient(circle at 30px 20px, ${rgb})`,
    `linear-gradient(in oklab, ${rgb})`,
    "linear-gradient(rgb(255, 0, 0), 30%, rgb(0, 0, 255))",
  ])
    expect(read(background), background).toBeUndefined();
});
