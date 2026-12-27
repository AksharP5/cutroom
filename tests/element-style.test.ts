import { expect, test } from "bun:test";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  rebaseClipboard,
  refreshGeneratedStyles,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { planDirectExport } from "../src/server/hyperframes/directPlan";
import { editLabel } from "../src/shared/timeline/labels";
import type { ElementStyle } from "../src/shared/timeline/elementStyle";
import { countingIds } from "./clip-ids";

const page = (body: string) =>
  `<!doctype html>\n<html><head><style>@font-face{font-family:"Display";src:url(display.woff2)}#headline{font-size:96px;color:#fff}</style></head>\n<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="10" data-fps="30">\n${body}\n</main></body></html>\n`;
const headline = `<h1 id="headline" class="clip" style="position: absolute; top: 80px" data-start="0" data-duration="5" data-track-index="1">Spring launch</h1>`;
const shape = `<div id="badge" class="clip" data-start="0" data-duration="5" data-track-index="2"></div>`;
const shot = `<video id="shot" src="shot.mp4" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="10" data-track-index="0"></video>`;

const parse = (html: string) =>
  parseComposition(html, emptyTimelineSettings(), { scope: "document" });
const clip = (html: string, id: string) =>
  parse(html).timeline.clips.find((clip) => clip.id === id)!;
const tag = (html: string, id: string) =>
  new RegExp(`<[a-z0-9]+ id="${id}"[^>]*>`).exec(html)![0];

/** Edits through the engine and the writer, and checks the file reads back as the engine's timeline. */
function edit(html: string, commands: CommandInput[]) {
  const parsed = parse(html);
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { onCreate: (id, origin) => origins.set(id, origin), newId: countingIds },
    ),
  );
  const output = patchComposition(parsed, timeline, origins);
  expect(
    timelineContent(
      parseComposition(output, settingsOf(timeline), { scope: "document" })
        .timeline,
    ),
  ).toEqual(timelineContent(timeline));
  return output;
}

test("restyles an authored headline and shape as inline CSS, keeping authored declarations", () => {
  const html = page(`${headline}\n${shape}`);
  const output = edit(html, [
    {
      type: "setClip",
      clipId: "headline",
      style: {
        fontFamily: "Display",
        fontSize: 120,
        fontWeight: 800,
        letterSpacing: -0.02,
        lineHeight: 1.1,
        color: "#FFCC00",
        textAlign: "center",
        textTransform: "uppercase",
        shadow: { x: 0, y: 4, blur: 12, color: "#000000b3" },
      },
    },
    {
      type: "setClip",
      clipId: "badge",
      style: {
        fill: { from: "#ff0000", to: "#0000ff", angle: 90 },
        borderRadius: 24,
        width: 400,
        height: 120,
        blur: 2,
      },
    },
  ]);
  expect(tag(output, "headline")).toContain(
    `style="position: absolute; top: 80px; font-family: &quot;Display&quot;, sans-serif; font-size: 120px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.1; color: #ffcc00; text-align: center; text-transform: uppercase; filter: drop-shadow(0px 4px 12px #000000b3)"`,
  );
  expect(tag(output, "badge")).toContain(
    `style="background: linear-gradient(90deg, #ff0000, #0000ff); border-radius: 24px; filter: blur(2px); width: 400px; height: 120px"`,
  );
  expect(clip(output, "badge").style).toEqual({
    fill: { from: "#ff0000", to: "#0000ff", angle: 90 },
    borderRadius: 24,
    blur: 2,
    width: 400,
    height: 120,
  });
  // Text outside the clip's own element is untouched.
  expect(output.replace(/ style="[^"]*"/g, "")).toBe(
    html.replace(/ style="[^"]*"/g, ""),
  );

  const cleared = edit(output, [
    {
      type: "setClip",
      clipId: "headline",
      style: { fontSize: null, shadow: null, color: null },
    },
  ]);
  expect(clip(cleared, "headline").style).toEqual({
    fontFamily: "Display",
    fontWeight: 800,
    letterSpacing: -0.02,
    lineHeight: 1.1,
    textAlign: "center",
    textTransform: "uppercase",
  });
  expect(tag(cleared, "headline")).not.toMatch(/font-size|filter|color:/);
});

test("refuses values that could carry markup, a url or an expression", () => {
  for (const style of [
    { color: "red; background: url(https://example.com/x.png)" },
    { color: '#fff" onload="alert(1)' },
    { fontFamily: 'Inter", sans-serif; background: url(x)' },
    { fontFamily: "Inter</style><script>alert(1)</script>" },
    { fill: "url(javascript:alert(1))" },
    { fill: "expression(alert(1))" },
    { fill: { from: "#000000", to: "var(--x)", angle: 0 } },
    { fontSize: "12px; position: fixed" },
    { textAlign: "center; color: red" },
    { shadow: { x: 0, y: 0, blur: 4, color: "#000;x:y" } },
    { width: Number.POSITIVE_INFINITY },
    { fontWeight: 450 },
  ])
    expect(() =>
      CommandSchema.parse({ type: "setClip", clipId: "headline", style }),
    ).toThrow();
});

test("keeps an authored inline value Cutroom cannot read until that field is set", () => {
  const html = page(
    `<h1 id="headline" class="clip" style="color: var(--accent); font-size: 4rem" data-start="0" data-duration="5" data-track-index="1">Hi</h1>`,
  );
  expect(clip(html, "headline").style).toEqual({});
  const weighted = edit(html, [
    { type: "setClip", clipId: "headline", style: { fontWeight: 700 } },
  ]);
  expect(tag(weighted, "headline")).toContain(
    `style="color: var(--accent); font-size: 4rem; font-weight: 700"`,
  );
  const sized = edit(weighted, [
    { type: "setClip", clipId: "headline", style: { fontSize: 72 } },
  ]);
  expect(tag(sized, "headline")).toContain(
    `style="color: var(--accent); font-weight: 700; font-size: 72px"`,
  );
});

test("refuses style a clip cannot take", () => {
  const html = page(
    `${headline}\n${shot}\n<audio id="music" src="music.mp3" data-start="0" data-duration="5" data-track-index="3"></audio>\n<div id="lower" class="clip" data-cutroom-title="1" data-start="0" data-duration="5" data-track-index="4">Name</div>`,
  );
  const refusal = (command: CommandInput) => {
    try {
      edit(html, [command]);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  };
  expect(
    refusal({ type: "setClip", clipId: "shot", style: { fontSize: 40 } }),
  ).toContain("no words to style");
  expect(
    refusal({
      type: "setClip",
      clipId: "headline",
      style: { objectFit: "cover" },
    }),
  ).toContain("not a video or image");
  expect(
    refusal({ type: "setClip", clipId: "music", style: { blur: 2 } }),
  ).toContain("Audio clips have no style.");
  expect(
    refusal({ type: "setClip", clipId: "lower", style: { blur: 2 } }),
  ).toContain("is a Cutroom title. Change its look with setClip.title.");
});

test("a video's fit, corners, shadow and blur keep the direct export", () => {
  const html = page(shot).replace(/<style>[^<]*<\/style>/, "");
  const fps = { num: 30, den: 1 };
  const covered = edit(html, [
    { type: "setClip", clipId: "shot", style: { objectFit: "cover" } },
  ]);
  expect(tag(covered, "shot")).toContain(
    `style="position:absolute; inset:0; width:100%; height:100%; object-fit: cover"`,
  );
  expect(planDirectExport(covered, fps, null)).toMatchObject({
    segments: [{ kind: "source", src: "shot.mp4" }],
  });
  const shadow = { x: 0, y: 12, blur: 30, color: "#00000099" };
  const paged = covered.replace(
    "</head>",
    "<style>body { margin: 0; background: #101010; }</style></head>",
  );
  const styled = (style: Record<string, unknown>) =>
    planDirectExport(
      edit(paged, [{ type: "setClip", clipId: "shot", style }]),
      fps,
      null,
    );
  expect(styled({ borderRadius: 40, shadow })).toMatchObject({
    segments: [{ kind: "source", placement: { radius: 40, shadow } }],
  });
  const crop = { top: 10, right: 20, bottom: 0, left: 40 };
  expect(
    planDirectExport(
      edit(paged, [
        { type: "setClip", clipId: "shot", crop, style: { shadow } },
      ]),
      fps,
      null,
    ),
  ).toMatchObject({
    segments: [{ kind: "source", placement: { crop, shadow } }],
  });
  expect(styled({ borderRadius: 40, blur: 4 })).toMatchObject({
    segments: [{ kind: "source", placement: { radius: 40, blur: 4 } }],
  });
});

test("a stroke, a border, italic and corners read back as set, and clear without a trace", () => {
  const html = page(`${headline}\n${shape}`);
  const letters = { stroke: { color: "#112233", width: 2.5 }, italic: true };
  const box = {
    border: { color: "#ffcc00", width: 6 },
    borderRadius: [24, 0, 12, 0] as [number, number, number, number],
  };
  const output = edit(html, [
    { type: "setClip", clipId: "headline", style: letters },
    { type: "setClip", clipId: "badge", style: box },
  ]);
  // Twice the stroke's width under the letters leaves its outer half showing.
  expect(tag(output, "headline")).toContain(
    "font-style: italic; -webkit-text-stroke: 5px #112233; paint-order: stroke fill",
  );
  // The border takes no room, and hides one the page draws there.
  expect(tag(output, "badge")).toContain(
    "border-color: transparent; outline: 6px solid #ffcc00; outline-offset: -6px; border-radius: 24px 0px 12px 0px",
  );
  expect(clip(output, "headline").style).toEqual(letters);
  expect(clip(output, "badge").style).toEqual(box);

  const even = edit(output, [
    {
      type: "setClip",
      clipId: "badge",
      style: { borderRadius: [8, 8, 8, 8], border: null },
    },
    {
      type: "setClip",
      clipId: "headline",
      style: { stroke: null, italic: false },
    },
  ]);
  expect(clip(even, "badge").style).toEqual({ borderRadius: 8 });
  expect(tag(even, "badge")).not.toMatch(/outline|border-color/);
  expect(clip(even, "headline").style).toEqual({ italic: false });
  expect(tag(even, "headline")).not.toMatch(/stroke/);
  // An outline someone wrote by hand is not Cutroom's border.
  expect(
    clip(
      page(
        `<div id="badge" class="clip" style="outline: 6px solid #ffcc00" data-start="0" data-duration="5" data-track-index="1"></div>`,
      ),
      "badge",
    ).style,
  ).toEqual({});
});

test("a gradient of several colours reads back as set, and one of two from end to end keeps its short form", () => {
  const html = page(shape);
  const three = [
    { color: "#ffffff80", position: 100 },
    { color: "#ff0000", position: 0 },
    { color: "#00ff00", position: 33.33 },
  ];
  const sorted = [three[1]!, three[2]!, three[0]!];
  const filled = (fill: unknown) =>
    edit(html, [
      { type: "setClip", clipId: "badge", style: { fill } } as CommandInput,
    ]);
  const colours = "#ff0000 0%, #00ff00 33.33%, #ffffff80 100%";
  for (const [fill, css, read] of [
    [
      { type: "linear", angle: 45, stops: three },
      `linear-gradient(45deg, ${colours})`,
      { type: "linear", angle: 45, repeat: false, stops: sorted },
    ],
    [
      { type: "radial", shape: "circle", x: 20, repeat: true, stops: three },
      `repeating-radial-gradient(circle farthest-corner at 20% 50%, ${colours})`,
      {
        type: "radial",
        shape: "circle",
        size: "farthest-corner",
        x: 20,
        y: 50,
        repeat: true,
        stops: sorted,
      },
    ],
    [
      { type: "conic", angle: 90, y: 0, stops: three },
      `conic-gradient(from 90deg at 50% 0%, ${colours})`,
      { type: "conic", angle: 90, x: 50, y: 0, repeat: false, stops: sorted },
    ],
    [
      { type: "linear", angle: 90, stops: [three[0], three[1]] },
      "linear-gradient(90deg, #ff0000, #ffffff80)",
      { angle: 90, from: "#ff0000", to: "#ffffff80" },
    ],
  ] as const) {
    const output = filled(fill);
    expect(tag(output, "badge")).toContain(`style="background: ${css}"`);
    expect(clip(output, "badge").style).toEqual({ fill: read } as ElementStyle);
  }
  for (const fill of [
    { type: "linear", stops: [three[0]] },
    { type: "radial", from: "#000000", to: "#ffffff", angle: 0 },
    { type: "linear", stops: [three[0], { color: "red", position: 5 }] },
    { type: "conic", stops: [three[0], { color: "#000000", position: 101 }] },
  ])
    expect(() => filled(fill)).toThrow();
});

test("an image fill reads back as set, keeps its path when pasted into another folder, and takes only project images", () => {
  const html = page(shape);
  const filled = (fill: unknown) =>
    edit(html, [
      { type: "setClip", clipId: "badge", style: { fill } } as CommandInput,
    ]);
  for (const [fill, css, read] of [
    [
      { src: "assets/paper (1).png" },
      'url("assets/paper%20%281%29.png") 50% 50% / cover no-repeat',
      { fit: "cover", x: 50, y: 50, repeat: false },
    ],
    [
      { src: "assets/paper%20%281%29.png", fit: "fill", x: 0 },
      'url("assets/paper%20%281%29.png") 0% 50% / 100% 100% no-repeat',
      { fit: "fill", x: 0, y: 50, repeat: false },
    ],
    [
      { src: "assets/paper (1).png", fit: "none", y: 12.5, repeat: true },
      'url("assets/paper%20%281%29.png") 50% 12.5% / auto repeat',
      { fit: "none", x: 50, y: 12.5, repeat: true },
    ],
  ] as const) {
    const output = filled(fill);
    expect(tag(output, "badge")).toContain(css.replaceAll('"', "&quot;"));
    expect(clip(output, "badge").style).toEqual({
      fill: { src: "assets/paper%20%281%29.png", ...read },
    });
    const pasted = rebaseClipboard(
      parse(output),
      "index.html",
      "compositions/card.html",
    ).timeline.clips.find(({ id }) => id === "badge")!;
    expect(pasted.style).toEqual({
      fill: { src: "../assets/paper%20%281%29.png", ...read },
    });
  }
  for (const src of [
    "https://example.com/paper.png",
    "//example.com/paper.png",
    "/etc/paper.png",
    "data:image/png;base64,AAAA",
    "assets/talk.mp4",
    "assets/paper.png?x.png",
    "",
  ])
    expect(() => filled({ src })).toThrow();
  expect(() => filled({ src: "assets/paper.png", angle: 90 })).toThrow();
});

test("a video's four corners keep the direct export, and a border hands it to the browser", () => {
  const html = page(shot).replace(
    /<style>[^<]*<\/style>/,
    "<style>body { margin: 0; background: #101010; }</style>",
  );
  const planned = (style: Record<string, unknown>) =>
    planDirectExport(
      edit(html, [
        {
          type: "setClip",
          clipId: "shot",
          style: { objectFit: "cover", ...style },
        },
      ]),
      { num: 30, den: 1 },
      null,
    );
  expect(planned({ borderRadius: [40, 0, 40, 0] })).toMatchObject({
    segments: [{ kind: "source", placement: { radius: [40, 0, 40, 0] } }],
  });
  expect(
    JSON.stringify(planned({ border: { color: "#ffffff", width: 8 } })),
  ).not.toContain('"source"');
});

test("history names each style change in the inspector's words", () => {
  const { timeline } = parse(page(`${headline}\n${shape}`));
  const label = (style: Record<string, unknown>) =>
    editLabel(
      [CommandSchema.parse({ type: "setClip", clipId: "headline", style })],
      timeline,
      "Edit",
    );
  expect(label({ fontSize: 140, color: "#FFCC00", letterSpacing: 0.08 })).toBe(
    "Set font size to 140px; Set tracking to 0.08em; Set text colour to #ffcc00",
  );
  expect(label({ shadow: null })).toBe("Reset shadow");
  expect(
    label({ fill: null, borderRadius: null, blur: null, width: null }),
  ).toBe("Reset style");
});

test("a blend mode is one line of CSS on any picture, title included, and leaves with null", () => {
  const html = page(
    `${shot}\n<div id="lower" class="clip" data-cutroom-title="1" data-start="0" data-duration="5" data-track-index="4">Name</div>`,
  );
  const blended = edit(html, [
    { type: "setClip", clipId: "shot", style: { blend: "add" } },
    { type: "setClip", clipId: "lower", style: { blend: "soft-light" } },
  ]);
  expect(tag(blended, "shot")).toContain("; mix-blend-mode: plus-lighter");
  expect(tag(blended, "lower")).toContain(`style="mix-blend-mode: soft-light"`);
  expect(clip(blended, "shot").style).toMatchObject({ blend: "add" });
  const command = CommandSchema.parse({
    type: "setClip",
    clipId: "shot",
    style: { blend: "add" },
  });
  expect(editLabel([command], parse(html).timeline, "Edit")).toBe(
    "Set blend mode to Add",
  );
  const normal = edit(blended, [
    { type: "setClip", clipId: "shot", style: { blend: null } },
    { type: "setClip", clipId: "lower", style: { blend: null } },
  ]);
  expect(normal).not.toContain("mix-blend-mode");
});

const shadowed =
  "position:absolute; inset:0; width:100%; height:100%; object-fit:contain";
const cast = "drop-shadow(0px 4px 12px #000000b3)";

test("a crop goes ahead of the shadow it would cut off, and each leaves on its own", () => {
  const crop = { top: 10, right: 20.5, bottom: 0, left: 40 };
  const both = edit(page(shot), [
    { type: "setClip", clipId: "shot", crop },
    {
      type: "setClip",
      clipId: "shot",
      style: { shadow: { x: 0, y: 4, blur: 12, color: "#000000b3" } },
    },
  ]);
  expect(tag(both, "shot")).toMatch(
    /filter: url\(data:image\/svg\+xml,[^)]+#crop\) drop-shadow\(0px 4px 12px #000000b3\)"/,
  );
  expect(tag(both, "shot")).not.toContain("clip-path");
  expect(clip(both, "shot")).toMatchObject({ crop });

  const uncropped = edit(both, [
    { type: "setClip", clipId: "shot", crop: null },
  ]);
  expect(tag(uncropped, "shot")).toContain(
    `style="${shadowed}; filter: ${cast}"`,
  );
  const unshadowed = edit(both, [
    { type: "setClip", clipId: "shot", style: { shadow: null } },
  ]);
  expect(tag(unshadowed, "shot")).toContain(
    `style="${shadowed}; clip-path: inset(10px 20.5px 0px 40px)"`,
  );
  const pieces = parse(edit(both, [{ type: "split", at: 90 }])).timeline.clips;
  expect(pieces).toHaveLength(2);
  for (const piece of pieces)
    expect(piece).toMatchObject({ crop, style: { shadow: { blur: 12 } } });
});

test("a project saved with the shadow cut off gets it back, changing only that clip", () => {
  const cut = shot.replace(
    "object-fit:contain",
    `object-fit:contain; clip-path: inset(10px 20px 0px 40px); filter: ${cast}`,
  );
  const html = page(`${headline}\n${cut}\n${shape}`);
  const opened = refreshGeneratedStyles(parse(html))!;
  expect(opened.split("\n").filter((line) => !html.includes(line))).toEqual([
    expect.stringContaining('id="shot"'),
  ]);
  expect(clip(opened, "shot")).toEqual(clip(html, "shot"));
  expect(tag(opened, "shot")).toMatch(/filter: url\([^)]+\) drop-shadow\(/);
  expect(tag(opened, "shot")).not.toContain("clip-path");
  expect(refreshGeneratedStyles(parse(opened))).toBeNull();
});

test("a mask is one line of CSS that reads back as it was set, and titles refuse it", () => {
  const html = page(
    `${shot}\n<div id="lower" class="clip" data-cutroom-title="1" data-start="0" data-duration="5" data-track-index="4">Name</div>`,
  );
  const box = { x: 0.123457, y: 0.1, width: 0.333333, height: 0.8 };
  for (const mask of [
    { shape: "ellipse", box, feather: 54 },
    { shape: "ellipse", box, feather: 0 },
    { shape: "rectangle", box, feather: 20 },
    {
      shape: "rectangle",
      box: { x: 0, y: 0, width: 1, height: 1 },
      feather: 0,
    },
  ] as const) {
    const masked = edit(html, [
      { type: "setClip", clipId: "shot", style: { mask } },
    ]);
    expect(clip(masked, "shot").style.mask).toEqual(mask);
    expect(tag(masked, "shot").match(/; mask: /g)).toHaveLength(1);
    const whole = edit(masked, [
      { type: "setClip", clipId: "shot", style: { mask: null } },
    ]);
    expect(whole).not.toContain("mask");
    expect(clip(whole, "shot").style.mask).toBeUndefined();
  }
  const mask = { shape: "ellipse", box, feather: 54 } as const;
  const command = CommandSchema.parse({
    type: "setClip",
    clipId: "shot",
    style: { mask },
  });
  expect(editLabel([command], parse(html).timeline, "Edit")).toBe(
    "Set mask to ellipse",
  );
  expect(() =>
    edit(html, [{ type: "setClip", clipId: "lower", style: { mask } }]),
  ).toThrow("is a Cutroom title");
  expect(
    CommandSchema.safeParse({
      type: "setClip",
      clipId: "shot",
      style: { mask: { ...mask, box: { ...box, x: 0.9 } } },
    }).success,
  ).toBe(false);
});
