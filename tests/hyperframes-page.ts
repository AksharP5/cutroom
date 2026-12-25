/** The grade Studio saves with one adjustment moved: every other setting is written out at rest. */
const studioGrade = {
  preset: "warm-daylight",
  intensity: 1,
  adjust: {
    exposure: 0.06,
    contrast: 0.07,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    temperature: 0.18,
    tint: 0,
    vibrance: 0,
    saturation: 0.08,
  },
  details: { vignette: 0, vignetteMidpoint: 0.5, grain: 0, grainSize: 0.25 },
  effects: { blur: 0, tapeNoise: 1, tapeSpeed: 0.5, bloom: 0, bloomRadius: 8 },
  lut: null,
  colorSpace: "rec709",
};

/**
 * A 30 fps footage edit as HyperFrames and its Studio write one: two cuts the page's stylesheet
 * places, the second graded, under b-roll dropped in Studio. The b-roll comes first in the page,
 * sits on top by its z-index and starts and ends between frames.
 */
export const hyperframesPage = (width: number, height: number, sound = "") =>
  `<!DOCTYPE html>
<html lang="en"><head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=${width}, height=${height}">
    <style>
      html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #000; }
      #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
      video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    </style>
  </head>
  <body>
    <div data-hf-id="hf-5xbh" id="root" data-composition-id="main" data-no-timeline="" data-start="0" data-width="${width}" data-height="${height}" data-duration="2">
      <video id="broll" data-hf-id="hf-0123" class="clip" src="a.mp4" data-start="0.75" data-duration="0.6" data-track-index="2" data-media-start="3" muted playsinline style="position: absolute; left: 0px; top: 0px; width: ${width}px; height: ${height}px; object-fit: contain; z-index: 3"></video>
      <video data-hf-id="hf-ttsv" id="shot-1" class="clip" src="a.mp4" muted playsinline data-start="0" data-duration="1" data-track-index="0" data-media-start="0.5"></video>
      <video data-hf-id="hf-3ru0" id="shot-2" class="clip" src="a.mp4" muted playsinline data-start="1" data-duration="1" data-track-index="0" data-media-start="2" data-color-grading="${JSON.stringify(studioGrade).replaceAll('"', "&quot;")}"></video>
      ${sound}
    </div>
  </body></html>
`;
