import { expect, test } from "bun:test";
import { selfContained } from "../src/server/hyperframes/selfContained";

const timeline = (body: string) =>
  `{ const tl = gsap.timeline({ paused: true });
  ${body}
  window.__timelines ??= {};
  window.__timelines["card"] = tl; }`;

test.each([
  `tl.fromTo("#ink", { opacity: 0.3 }, { opacity: 1, duration: 3 / 60 }, 0);`,
  `const at = (frame) => frame / 60;
   document.querySelectorAll(".word").forEach((word, i) => tl.to(word, { y: Math.sin(i) }, at(i)));`,
  `const dot = document.createElement("div");
   dot.style.background = "#f00";
   document.getElementById("field").appendChild(dot);
   tl.to(gsap.utils.toArray(".dot"), { x: 10, stagger: 0.1, onUpdate: () => tl.time() });`,
])(
  "a scene that only builds its timeline from its own page is self-contained: %s",
  (body) => {
    expect(selfContained(timeline(body))).toBe(true);
  },
);

test.each([
  // The page's clock.
  `window.addEventListener("hf-seek", (e) => draw(e.detail.time));`,
  `requestAnimationFrame(draw);`,
  `tl.to("#a", { x: Date.now() });`,
  `tl.to("#a", { x: tl.parent.time() });`,
  `tl.to("#a", { x: tl.globalTime(0) });`,
  `gsap.to("#a", { x: 10 });`,
  `gsap.ticker.add(draw);`,
  `const live = gsap.timeline(); live.to("#a", { x: 1 });`,
  // Where the scene sits on the timeline.
  `tl.to("#a", { x: +document.querySelector("main > div").dataset.start });`,
  `tl.to("#a", { x: +document.querySelector("#a").closest("main").id });`,
  `const root = document.querySelector("#a")["parent" + "Element"];`,
  // Other files.
  `fetch("words.json");`,
  `document.getElementById("a").src = "/card" + ".png";`,
  `tl.set("#a", { backgroundImage: "url(card.png)" });`,
  `const picture = document.createElement("img");`,
  `import("./words.js");`,
  // Anything else, by way of a name this check does not follow.
  `const w = window; w.fetch("a");`,
  `window["fe" + "tch"]("a");`,
  `const { body } = document;`,
  `tl.to("#a", { x: "random(0, 5)" });`,
  `tl.to("#a", { x: Math.random() });`,
  `tl.to("#a", { x: [].constructor.constructor("return Date.now()")() });`,
  `not a script (`,
])("a scene that can see past its own page is not: %s", (body) => {
  expect(selfContained(timeline(body))).toBe(false);
});
