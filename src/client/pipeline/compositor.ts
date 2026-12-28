import { GRADE_CACHE_SIZE } from "./grades";
import type { GradeTexture } from "./grades";
import type { vignetteParameters } from "../../shared/timeline/grade";
import {
  smpte170mFilter,
  smpte170mToSrgb,
  usesPreviewColourMatrix,
} from "../../shared/videoColour";
import { BLEND_NAMES } from "../../shared/timeline/elementStyle";
import type { BlendMode } from "../../shared/timeline/elementStyle";
import { maskPixels } from "../../shared/timeline/mask";
import type { Mask } from "../../shared/timeline/mask";
import { PIXEL_DECIMALS, SCALE_DECIMALS } from "../../shared/timeline/scene";
import type { PicturePlane } from "../../shared/preview";

/** One picture as Cutroom places it: the clip's box fills the composition, then CSS moves it. */
export interface Layer {
  frame: VideoFrame;
  /** The source's picture size as shown, which object-fit uses even when a proxy frame is drawn. */
  intrinsic: { width: number; height: number };
  /** Clockwise quarter turns from the frame's stored picture to the one shown, as a phone's matrix asks. */
  turn: 0 | 90 | 180 | 270;
  fit: "fill" | "contain" | "cover";
  boxWidth?: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  /** Degrees, clockwise. */
  rotation: number;
  crop: { top: number; right: number; bottom: number; left: number };
  /** A region zoom over the placed picture: a scale about the frame's top left, then a move. */
  zoom: { scale: number; x: number; y: number } | null;
  opacity: number;
  /** How the picture mixes with what is drawn beneath it; null draws it over. */
  blend: BlendMode | null;
  /** The part of the clip's box that shows; null shows it all. */
  mask: Mask | null;
  /** A dip's `brightness()` filter. */
  brightness: number;
  grade: DrawGrade | null;
  /** A removed background: the matte frame and its edge refine, in source pixels. */
  matte: Matte | null;
}

export interface Matte {
  /** The model's mask, limited-range luma, stored upright at its own size. */
  frame: VideoFrame;
  shrink: number;
  soften: number;
  /** Draws the refined matte itself, white where the clip shows. */
  show: boolean;
}

interface MattePlane {
  width: number;
  height: number;
  stride: number;
  bytes: Uint8Array;
}

export interface DrawGrade {
  cube: GradeTexture | null;
  vignette?: ReturnType<typeof vignetteParameters>;
}

export interface Adjustment {
  /** The number of pictures below this adjustment. */
  after: number;
  grade: DrawGrade;
}

type Geometry = Pick<
  Layer,
  | "boxWidth"
  | "intrinsic"
  | "fit"
  | "x"
  | "y"
  | "scaleX"
  | "scaleY"
  | "rotation"
  | "crop"
  | "zoom"
>;
function placement(layer: Geometry, viewWidth: number, height: number) {
  const width = layer.boxWidth ?? viewWidth;
  const { width: iw, height: ih } = layer.intrinsic;
  // object-fit, centred as object-position's default.
  const scale =
    layer.fit === "contain"
      ? Math.min(width / iw, height / ih)
      : layer.fit === "cover"
        ? Math.max(width / iw, height / ih)
        : null;
  const cw = scale === null ? width : iw * scale;
  const ch = scale === null ? height : ih * scale;
  // clip-path: inset() on the box, which also bounds a covering picture.
  const { top, right, bottom, left } = layer.crop;
  // translate, rotate, then scale, about the box's centre.
  const angle = (layer.rotation * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const ox = width / 2;
  const oy = height / 2;
  const a = cos * layer.scaleX;
  const b2 = sin * layer.scaleX;
  const c = -sin * layer.scaleY;
  const d = cos * layer.scaleY;
  const tx = ox + layer.x - (a * ox + c * oy);
  const ty = oy + layer.y - (b2 * ox + d * oy);
  // A zoom then scales the placed picture about the frame's top left and moves it.
  const zoom = layer.zoom ?? { scale: 1, x: 0, y: 0 };
  const z = zoom.scale;
  return {
    width,
    height,
    fit: [(width - cw) / 2, (height - ch) / 2, cw, ch] as const,
    inset: [left, top, width - right, height - bottom] as const,
    matrix: [
      z * a,
      z * b2,
      0,
      z * c,
      z * d,
      0,
      z * tx + zoom.x,
      z * ty + zoom.y,
      1,
    ] as const,
  };
}

type Range = [from: number, to: number];
/** Where an edge meets other pictures: the stretch along it, and the line it is drawn to there. */
type Meet = { from: number; to: number; at: number; reach: number };

const SCALE_SLACK = 0.5 * 10 ** -SCALE_DECIMALS;
const PIXEL_SLACK = 0.5 * 10 ** -PIXEL_DECIMALS;

/**
 * For each layer, where each edge (left, top, right, bottom) meets the facing edge of another
 * upright layer, in the layer's own coordinates. Edges meet when they overlap by less than a
 * screen pixel (`pixelX` by `pixelY` composition pixels), or leave a gap no wider than the
 * rounding of saved scale, position and crop can open. Partial coverage on both sides would let
 * what lies beneath show through such a join, so each pixel there goes whole to a picture holding
 * its centre: pictures that touch or overlap keep their own edges, and across a rounding gap both
 * reach its middle. An edge meeting several pictures is drawn to the farthest of those lines.
 */
function meetingEdges(
  layers: readonly Layer[],
  width: number,
  height: number,
  pixelX: number,
  pixelY: number,
) {
  const edges = layers.flatMap((layer, index) => {
    if (layer.rotation !== 0 || layer.opacity <= 0 || layer.mask) return [];
    const {
      fit,
      inset,
      matrix,
      width: boxWidth,
    } = placement(layer, width, height);
    const low = [Math.max(inset[0], fit[0]), Math.max(inset[1], fit[1])];
    const high = [
      Math.min(inset[2], fit[0] + fit[2]),
      Math.min(inset[3], fit[1] + fit[3]),
    ];
    if (high[0]! <= low[0]! || high[1]! <= low[1]!) return [];
    const scale = [matrix[0], matrix[4]];
    const move = [matrix[6], matrix[7]];
    const centre = [boxWidth / 2, height / 2];
    const zoom = layer.zoom?.scale ?? 1;
    return [0, 1].flatMap((axis) =>
      [0, 1].map((end) => {
        const along = 1 - axis;
        const [from, to] = [low[along]!, high[along]!].map(
          (value) => value * scale[along]! + move[along]!,
        ) as Range;
        const local = (end ? high : low)[axis]!;
        return {
          index,
          axis,
          // Left, top, right, bottom.
          slot: end * 2 + axis,
          at: local * scale[axis]! + move[axis]!,
          outward: (end ? 1 : -1) * Math.sign(scale[axis]!),
          from: Math.min(from, to),
          to: Math.max(from, to),
          // How far saved rounding can move this edge, in composition pixels.
          slack:
            zoom *
              (SCALE_SLACK * Math.abs(local - centre[axis]!) + PIXEL_SLACK) +
            Math.abs(scale[axis]!) * PIXEL_SLACK,
          scale,
          move,
        };
      }),
    );
  });
  const meets = layers.map((): (Meet | null)[] => [null, null, null, null]);
  for (const edge of edges)
    for (const other of edges) {
      if (
        other.index <= edge.index ||
        other.axis !== edge.axis ||
        other.outward !== -edge.outward
      )
        continue;
      const overlap = (edge.at - other.at) * edge.outward;
      if (
        overlap < -(edge.slack + other.slack) ||
        overlap >= (edge.axis ? pixelY : pixelX)
      )
        continue;
      const from = Math.max(edge.from, other.from);
      const to = Math.min(edge.to, other.to);
      if (to <= from) continue;
      const split = overlap < 0 ? (edge.at + other.at) / 2 : null;
      for (const side of [edge, other]) {
        const along = 1 - side.axis;
        const local = (value: number, axis: number) =>
          (value - side.move[axis]!) / side.scale[axis]!;
        const ends = [local(from, along), local(to, along)];
        const meet = meets[side.index]![side.slot];
        const at = local(split ?? side.at, side.axis);
        const outward = side.slot < 2 ? -1 : 1;
        meets[side.index]![side.slot] = {
          from: Math.min(meet?.from ?? Infinity, ...ends),
          to: Math.max(meet?.to ?? -Infinity, ...ends),
          at: meet && meet.at * outward > at * outward ? meet.at : at,
          // How far past the edge the line lies, which the picture's quad must reach.
          reach: Math.max(
            meet?.reach ?? 0,
            Math.abs(at - local(side.at, side.axis)),
          ),
        };
      }
    }
  return meets;
}

/**
 * Its handles surround the picture inside its box, without the bars of another shape, and ignore
 * its inset.
 */
export function pictureLayer(
  clipId: string,
  layer: Geometry,
  viewWidth: number,
  viewHeight: number,
) {
  const placed = placement(layer, viewWidth, viewHeight);
  const { width, height } = placed;
  const [a, b, , c, d, , e, f] = placed.matrix;
  const [left, top, right, bottom] = placed.inset;
  const bars: [number, number] = [
    Math.max(0, placed.fit[0]),
    Math.max(0, placed.fit[1]),
  ];
  const wide = width - 2 * bars[0];
  const tall = height - 2 * bars[1];
  const across = Math.abs(a) * wide + Math.abs(c) * tall;
  const down = Math.abs(b) * wide + Math.abs(d) * tall;
  const x = e + (a * width + c * height) / 2;
  const y = f + (b * width + d * height) / 2;
  const box = {
    x: x - across / 2,
    y: y - down / 2,
    width: across,
    height: down,
    plane: {
      x,
      y,
      matrix: [a, b, c, d] satisfies PicturePlane["matrix"],
      width,
      height,
      bars,
    },
    ...(!layer.zoom && { offset: { x: layer.x, y: layer.y } }),
  };
  return {
    clipId,
    box,
    placed,
    hit(px: number, py: number) {
      const size = a * d - b * c;
      const u = (d * (px - e) - c * (py - f)) / size;
      const v = (a * (py - f) - b * (px - e)) / size;
      if (
        u < Math.max(left, bars[0]) ||
        v < Math.max(top, bars[1]) ||
        u >= Math.min(right, width - bars[0]) ||
        v >= Math.min(bottom, height - bars[1])
      )
        return null;
      return { clipId, box, painted: true };
    },
  };
}

const VERTEX = `#version 300 es
layout(location = 0) in vec2 local;
uniform mat3 place;
uniform vec2 view;
uniform vec2 pixel;
uniform vec2 reach;
out vec2 at;
void main() {
  at = local + sign(local - view * 0.5) * (pixel * 0.5 + reach);
  vec2 p = (place * vec3(at, 1.0)).xy / view;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

/** The shader's number for a blend mode; 0 is none. */
const blendIndex = (mode: BlendMode | null) =>
  mode ? BLEND_NAMES.indexOf(mode) + 1 : 0;
/** Each mode's mix of one backdrop channel `b` with one picture channel `s`, as CSS defines it. */
const BLEND_CHANNEL: Record<Exclude<BlendMode, "add">, string> = {
  screen: "b + s - b * s",
  lighten: "max(b, s)",
  "color-dodge": "b <= 0.0 ? 0.0 : s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s))",
  multiply: "b * s",
  darken: "min(b, s)",
  "color-burn":
    "b >= 1.0 ? 1.0 : s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s)",
  overlay: "hardLight(s, b)",
  "soft-light": "softLight(b, s)",
  "hard-light": "hardLight(b, s)",
  difference: "abs(b - s)",
};
const BLEND = `
float hardLight(float b, float s) {
  return s <= 0.5 ? 2.0 * b * s : 1.0 - 2.0 * (1.0 - b) * (1.0 - s);
}
float softLight(float b, float s) {
  if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
  float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
  return b + (2.0 * s - 1.0) * (d - b);
}
float mixChannel(float b, float s) {
${Object.entries(BLEND_CHANNEL)
  .map(
    ([mode, mixed]) =>
      `  if (blend == ${blendIndex(mode as BlendMode)}) return ${mixed};`,
  )
  .join("\n")}
  return s;
}
/** The premultiplied picture mixed with the premultiplied pixel beneath it. */
vec4 blended(vec4 below, vec4 above) {
  if (blend == ${blendIndex("add")}) return min(below + above, 1.0);
  vec3 b = below.rgb / max(below.a, 0.00001);
  vec3 s = above.rgb / max(above.a, 0.00001);
  vec3 mixed = vec3(mixChannel(b.r, s.r), mixChannel(b.g, s.g), mixChannel(b.b, s.b));
  return vec4(
    above.rgb * (1.0 - below.a) + below.rgb * (1.0 - above.a) + mixed * above.a * below.a,
    above.a + below.a * (1.0 - above.a)
  );
}`;

const VIGNETTE = `
vec3 darkenEdges(vec3 rgb, vec2 point, vec2 size) {
  if (vignette.x == 0.0) return rgb;
  vec2 xy = abs(2.0 * point - size) / min(size.x, size.y);
  float distance = pow(pow(xy.x, vignette.z) + pow(xy.y, vignette.z), 1.0 / vignette.z);
  return rgb * (1.0 - vignette.x * smoothstep(vignette.y, vignette.y + vignette.w, distance));
}`;

const FEATURES = `
uniform vec4 vignette;
uniform vec2 pixel;
uniform vec4 meetsX;
uniform vec4 meetsY;
uniform bool matted;
uniform bool showMatte;
uniform vec4 maskBox;
uniform vec3 maskFade;
uniform int blend;`;
/** The same names for a picture with none of these, so the compiler drops their code. */
const NO_FEATURES = `
const vec4 vignette = vec4(0.0);
const vec2 pixel = vec2(0.0);
const vec4 meetsX = vec4(1.0, 0.0, 1.0, 0.0);
const vec4 meetsY = vec4(1.0, 0.0, 1.0, 0.0);
const bool matted = false;
const bool showMatte = false;
const vec4 maskBox = vec4(0.0);
const vec3 maskFade = vec3(0.0);
const int blend = 0;`;

// Without `planes` it draws an RGBA picture. With them it converts the Y, U and V planes at
// the picture's own size, each chroma sample covering its 2x2 block of luma, and then filters
// the RGB to the screen, as the browser draws a <video>.
const fragment = (features: string) => `#version 300 es
precision highp float;
in vec2 at;
uniform vec2 view;
${features}
${VIGNETTE}
uniform sampler2D luma;
uniform sampler2D cb;
uniform sampler2D cr;
uniform bool planes;
uniform bool smpte170m;
uniform mat3 toRgb;
uniform vec3 offset;
uniform vec4 content;
uniform mat3 orient;
uniform vec4 shown;
uniform vec4 meetAt;
uniform float opacity;
uniform float brightness;
uniform highp sampler3D grade;
uniform vec2 gradeGrid;
uniform sampler2D matte;
uniform sampler2D backdrop;
out vec4 colour;
${BLEND}
// Canvas and exported video use sRGB's transfer curve. Convert primaries in linear light.
vec3 toSrgb(vec3 rgb) {
  vec3 linear = mix(rgb / 12.92, pow((rgb + 0.055) / 1.055, vec3(2.4)), step(0.04045, rgb));
  // The matrix rows are GLSL columns, so multiply from the left.
  linear = clamp(linear * mat3(${smpte170mToSrgb.flat().join(", ")}), 0.0, 1.0);
  return mix(linear * 12.92, 1.055 * pow(linear, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, linear));
}
vec3 rgbAt(ivec2 texel) {
  texel = clamp(texel, ivec2(0), textureSize(luma, 0) - 1);
  vec3 ycbcr = vec3(
    texelFetch(luma, texel, 0).r,
    texelFetch(cb, texel / 2, 0).r,
    texelFetch(cr, texel / 2, 0).r
  );
  return clamp(toRgb * (ycbcr - offset), 0.0, 1.0);
}
/** The clip's mask. maskFade is 1 and a rectangle's fades across and down, or 2 and an ellipse's. */
float maskAlpha() {
  if (maskFade.x == 0.0) return 1.0;
  if (maskFade.x == 2.0) {
    vec2 radius = (maskBox.zw - maskBox.xy) * 0.5;
    float edge = 1.0 - length((at - maskBox.xy - radius) / radius);
    return clamp(edge / maskFade.y, 0.0, 1.0);
  }
  if (maskFade.y == 0.0)
    return all(greaterThanEqual(at, maskBox.xy)) && all(lessThan(at, maskBox.zw)) ? 1.0 : 0.0;
  vec2 inside = min(at - maskBox.xy, maskBox.zw - at);
  vec2 ramp = clamp(inside / maskFade.yz, 0.0, 1.0);
  return ramp.x * ramp.y;
}
float boxCoverage(vec2 lo, vec2 hi) {
  vec2 halfPixel = pixel * 0.5;
  vec2 overlap = min(hi, at + halfPixel) - max(lo, at - halfPixel);
  vec2 weight = clamp(overlap / pixel, 0.0, 1.0);
  return weight.x * weight.y;
}
bool within(float value, vec2 range) {
  return value >= range.x && value <= range.y;
}
void main() {
  vec2 low = max(shown.xy, content.xy);
  vec2 high = min(shown.zw, content.xy + content.zw);
  // Where another picture's edge meets this one, both split each pixel whole at one line by its
  // centre, as two hard-cut pictures share it, so nothing beneath shows through the join.
  bvec4 meets = bvec4(
    within(at.y, meetsX.xy),
    within(at.x, meetsY.xy),
    within(at.y, meetsX.zw),
    within(at.x, meetsY.zw)
  );
  vec4 edges = vec4(
    meets.x ? meetAt.x : low.x,
    meets.y ? meetAt.y : low.y,
    meets.z ? meetAt.z : high.x,
    meets.w ? meetAt.w : high.y
  );
  vec2 uv = (clamp(at, low, high) - content.xy) / content.zw;
  float coverage = 1.0;
  if (pixel.x > 0.0) {
    if ((meets.x && at.x < edges.x) || (meets.y && at.y < edges.y) ||
        (meets.z && at.x > edges.z) || (meets.w && at.y > edges.w)) discard;
    vec4 inside = vec4(at - pixel, at + pixel);
    vec4 box = vec4(shown.xy, shown.zw);
    vec4 frame = vec4(content.xy, content.xy + content.zw);
    if (meets.x) box.x = frame.x = inside.x;
    if (meets.y) box.y = frame.y = inside.y;
    if (meets.z) box.z = frame.z = inside.z;
    if (meets.w) box.w = frame.w = inside.w;
    coverage = boxCoverage(box.xy, box.zw) * boxCoverage(frame.xy, frame.zw);
    if (coverage == 0.0) discard;
    // Filter only texels that lie at least partly inside the crop.
    vec2 texels = vec2(textureSize(luma, 0));
    if (orient[0][0] == 0.0) texels = texels.yx;
    vec2 from = floor((low - content.xy) / content.zw * texels) + 0.5;
    vec2 to = ceil((high - content.xy) / content.zw * texels) - 0.5;
    uv = clamp(uv * texels, from, max(from, to)) / texels;
  } else if (any(lessThan(at, edges.xy)) || any(greaterThan(at, edges.zw))) discard;
  // The refined matte is upright at the shown picture's size.
  float alpha = matted ? texture(matte, uv).r : 1.0;
  float masked = maskAlpha();
  uv = (orient * vec3(uv, 1.0)).xy;
  vec3 rgb;
  if (!planes) rgb = texture(luma, uv).rgb;
  else {
    vec2 p = uv * vec2(textureSize(luma, 0)) - 0.5;
    ivec2 i = ivec2(floor(p));
    vec2 f = fract(p);
    rgb = mix(
      mix(rgbAt(i), rgbAt(i + ivec2(1, 0)), f.x),
      mix(rgbAt(i + ivec2(0, 1)), rgbAt(i + ivec2(1, 1)), f.x),
      f.y
    );
  }
  if (smpte170m) rgb = toSrgb(rgb);
  if (gradeGrid.x > 0.0) rgb = texture(grade, rgb * gradeGrid.x + gradeGrid.y).rgb;
  rgb = darkenEdges(rgb, at, view);
  if (showMatte) {
    colour = vec4(vec3(alpha), 1.0);
    return;
  }
  colour = vec4(rgb * brightness * opacity * alpha, opacity * alpha) * coverage * masked;
  if (blend > 0) colour = blended(texelFetch(backdrop, ivec2(gl_FragCoord.xy), 0), colour);
}`;

const REFINE_VERTEX = `#version 300 es
void main() {
  float x = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  float y = (gl_VertexID & 2) == 0 ? -1.0 : 1.0;
  gl_Position = vec4(x, y, 0.0, 1.0);
}`;

// One pass of the matte's refine at the shown picture's size, as export's FFmpeg runs it: the
// mask scaled up bilinearly with its limited range expanded, eroded by a square of 2r + 1 pixels
// (3x3 erosion, r times), then a box blur of the same width, each split into across and down.
// Texel row r holds picture row r, as an uploaded picture does.
const REFINE_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform bool fromMask;
uniform bool erode;
uniform ivec2 step;
uniform int radius;
uniform vec2 size;
out vec4 colour;
float at(ivec2 pixel) {
  pixel = clamp(pixel, ivec2(0), ivec2(size) - 1);
  if (!fromMask) return texelFetch(source, pixel, 0).r;
  vec2 uv = (vec2(pixel) + 0.5) / size;
  return clamp((texture(source, uv).r * 255.0 - 16.0) / 219.0, 0.0, 1.0);
}
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy);
  float value = erode ? 1.0 : 0.0;
  for (int offset = -radius; offset <= radius; offset++) {
    float taken = at(here + step * offset);
    value = erode ? min(value, taken) : value + taken;
  }
  if (!erode) value /= float(2 * radius + 1);
  colour = vec4(value, 0.0, 0.0, 1.0);
}`;

const COMPOSITE_VERTEX = `#version 300 es
void main() {
  float x = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  float y = (gl_VertexID & 2) == 0 ? -1.0 : 1.0;
  gl_Position = vec4(x, y, 0.0, 1.0);
}`;

const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D backdrop;
uniform sampler3D grade;
uniform vec2 gradeGrid;
uniform vec4 pageColour;
uniform vec4 vignette;
${VIGNETTE}
out vec4 colour;
void main() {
  if (pageColour.a > 0.0) {
    colour = pageColour;
    return;
  }
  vec4 below = texelFetch(backdrop, ivec2(gl_FragCoord.xy), 0);
  vec3 rgb = below.rgb / max(below.a, 0.00001);
  if (gradeGrid.x > 0.0) rgb = texture(grade, rgb * gradeGrid.x + gradeGrid.y).rgb;
  rgb = darkenEdges(rgb, gl_FragCoord.xy, vec2(textureSize(backdrop, 0)));
  colour = vec4(rgb * below.a, below.a);
}`;

/**
 * Where a point of the shown picture lies in the stored one, column-major: shown (u, v) is stored
 * (v, 1 - u) after a clockwise quarter turn.
 */
const ORIENT: Record<Layer["turn"], number[]> = {
  0: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  90: [0, -1, 0, 1, 0, 0, 0, 1, 1],
  180: [-1, 0, 0, 0, -1, 0, 1, 1, 1],
  270: [0, 1, 0, -1, 0, 0, 1, 0, 1],
};

/** Luma weights of the YCbCr matrices Cutroom's footage uses. */
const WEIGHTS: Partial<Record<VideoMatrixCoefficients, [number, number]>> = {
  bt709: [0.2126, 0.0722],
  bt470bg: [0.299, 0.114],
  smpte170m: [0.299, 0.114],
};

/**
 * The column-major matrix and offset that turn 8-bit YCbCr samples, read as 0 to 1, into RGB.
 * Null for a matrix or gamut this does not draw as Chrome does, which then draws through the
 * browser's own conversion.
 */
function conversion(space: VideoColorSpace) {
  if (!usesPreviewColourMatrix(space.primaries ?? "", space.transfer ?? ""))
    return null;
  const weights = WEIGHTS[space.matrix ?? "bt709"];
  if (!weights) return null;
  const [kr, kb] = weights;
  const kg = 1 - kr - kb;
  const [lumaScale, chromaScale] = space.fullRange
    ? [1, 1]
    : [255 / 219, 255 / 224];
  const red = 2 * (1 - kr) * chromaScale;
  const blue = 2 * (1 - kb) * chromaScale;
  return {
    // Columns: what Y, Cb and Cr each add to red, green and blue.
    matrix: [
      ...[lumaScale, lumaScale, lumaScale],
      ...[0, (-blue * kb) / kg, blue],
      ...[red, (-red * kr) / kg, 0],
    ],
    offset: [space.fullRange ? 0 : 16 / 255, 128 / 255, 128 / 255],
  };
}

/** Plane sizes of 8-bit 4:2:0 pictures, as a fraction of the picture. */
const I420 = [1, 0.5, 0.5];

/**
 * Draws pipeline layers on a WebGL2 canvas in composition pixels scaled to its backing store.
 * Shader sources are constants; only numbers reach the GPU.
 *
 * Decoded pictures go up as their own Y, U and V planes. Handing a software-decoded VideoFrame to
 * `texImage2D` converts it through a canvas whose image cache keeps every converted picture, which
 * after one drag across a long timeline held about 500 MB. Other layouts still take that path.
 */
export function createCompositor(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error("WebGL2 is unavailable.");
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  const link = (vertex: string, fragment: string) => {
    const program = gl.createProgram()!;
    const attach = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    };
    attach(gl.VERTEX_SHADER, vertex);
    attach(gl.FRAGMENT_SHADER, fragment);
    gl.linkProgram(program);
    return program;
  };
  const check = (program: WebGLProgram) => {
    if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
    const errors = gl
      .getAttachedShaders(program)
      ?.map((shader) => gl.getShaderInfoLog(shader))
      .filter(Boolean);
    throw new Error(
      errors?.join("\n") ||
        gl.getProgramInfoLog(program) ||
        "The program failed.",
    );
  };
  const makePass = (program: WebGLProgram) => {
    check(program);
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    gl.useProgram(program);
    for (const [unit, name] of [
      "luma",
      "cb",
      "cr",
      "grade",
      "matte",
      "backdrop",
    ].entries())
      gl.uniform1i(uniform(name), unit);
    return {
      program,
      place: uniform("place"),
      view: uniform("view"),
      content: uniform("content"),
      orient: uniform("orient"),
      shown: uniform("shown"),
      pixel: uniform("pixel"),
      meetsX: uniform("meetsX"),
      meetsY: uniform("meetsY"),
      meetAt: uniform("meetAt"),
      reach: uniform("reach"),
      opacity: uniform("opacity"),
      brightness: uniform("brightness"),
      planes: uniform("planes"),
      smpte170m: uniform("smpte170m"),
      toRgb: uniform("toRgb"),
      offset: uniform("offset"),
      gradeGrid: uniform("gradeGrid"),
      vignette: uniform("vignette"),
      blend: uniform("blend"),
      maskBox: uniform("maskBox"),
      maskFade: uniform("maskFade"),
      matted: uniform("matted"),
      showMatte: uniform("showMatte"),
    };
  };
  // Without a GPU a picture costs every line of its shader, used or not, so ordinary pictures
  // have a shader of their own.
  const plainProgram = link(VERTEX, fragment(NO_FEATURES));
  const fullProgram = link(VERTEX, fragment(FEATURES));
  gl.flush();
  // Status, uniforms and even the renderer name can block on the GPU's startup queue.
  // Let it build both programs while the editor loads the first picture.
  let plain: ReturnType<typeof makePass>;
  let full: ReturnType<typeof makePass>;
  let software: boolean | undefined;
  const compiling = () =>
    parallel &&
    !full &&
    (!gl.getProgramParameter(plainProgram, parallel.COMPLETION_STATUS_KHR) ||
      !gl.getProgramParameter(fullProgram, parallel.COMPLETION_STATUS_KHR));
  const corners = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, corners);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  // One texture per plane; an RGBA picture uses the first.
  const textures = [0, 1, 2].map((unit) => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { texture, unit, shape: "" };
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const gradeUnit = gl.TEXTURE0 + textures.length;
  const off = [0, 0, 0, 0] as const;
  const matteUnit = textures.length + 1;
  const backdropUnit = matteUnit + 1;
  const grades = new Map<number, WebGLTexture>();
  const ungraded = gl.createTexture();
  gl.activeTexture(gradeUnit);
  gl.bindTexture(gl.TEXTURE_3D, ungraded);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 1, 1, 1);
  const bindCube = (lut: GradeTexture) => {
    let texture = grades.get(lut.key);
    if (texture) {
      grades.delete(lut.key);
      gl.bindTexture(gl.TEXTURE_3D, texture);
    } else {
      if (grades.size >= GRADE_CACHE_SIZE) {
        const oldest = grades.keys().next().value!;
        gl.deleteTexture(grades.get(oldest)!);
        grades.delete(oldest);
      }
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, texture);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA8,
        lut.size,
        lut.size,
        lut.size,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        lut.data,
      );
    }
    grades.set(lut.key, texture);
  };
  let boundGrade: number | null = null;
  const bindGrade = (
    lut: GradeTexture | null,
    grid: WebGLUniformLocation | null,
  ) => {
    const key = lut?.key ?? null;
    if (key !== boundGrade) {
      boundGrade = key;
      gl.activeTexture(gradeUnit);
      if (lut) bindCube(lut);
      else gl.bindTexture(gl.TEXTURE_3D, ungraded);
    }
    // The cube's first and last values live at the centres of the edge texels.
    if (lut) gl.uniform2f(grid, (lut.size - 1) / lut.size, 0.5 / lut.size);
    else gl.uniform2f(grid, 0, 0);
  };

  const makeBackdrop = () => {
    const texture = gl.createTexture();
    let shape = "";
    gl.activeTexture(gl.TEXTURE0 + backdropUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return {
      /** Copies what is drawn so far, on the GPU, for a shader to read. */
      copy() {
        gl.activeTexture(gl.TEXTURE0 + backdropUnit);
        const { width, height } = canvas;
        if (shape === `${width}x${height}`)
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
        else
          gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, width, height, 0);
        shape = `${width}x${height}`;
      },
      dispose: () => gl.deleteTexture(texture),
    };
  };
  let backdrop: ReturnType<typeof makeBackdrop> | undefined;

  const makeComposite = () => {
    const stage = check(link(COMPOSITE_VERTEX, COMPOSITE_FRAGMENT));
    const grid = gl.getUniformLocation(stage, "gradeGrid");
    const edge = gl.getUniformLocation(stage, "vignette");
    const page = gl.getUniformLocation(stage, "pageColour");
    gl.useProgram(stage);
    gl.uniform1i(gl.getUniformLocation(stage, "grade"), textures.length);
    gl.uniform1i(gl.getUniformLocation(stage, "backdrop"), backdropUnit);
    return {
      grade({ cube: lut, vignette }: DrawGrade) {
        // The lower tracks stay on the GPU. Their premultiplied alpha survives the LUT.
        (backdrop ??= makeBackdrop()).copy();
        gl.useProgram(stage);
        bindGrade(lut, grid);
        gl.uniform4f(edge, ...(vignette ?? off));
        gl.disable(gl.BLEND);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.enable(gl.BLEND);
      },
      background(r: number, g: number, b: number) {
        // Page colour is beneath the tracks and outside the grade.
        gl.useProgram(stage);
        gl.uniform4f(page, r, g, b, 1);
        gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ONE);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.uniform4f(page, 0, 0, 0, 0);
      },
      dispose() {
        gl.deleteProgram(stage);
      },
    };
  };
  let composite: ReturnType<typeof makeComposite> | undefined;

  /** The matte's refine passes, made on first use: the mask, then two pictures it alternates. */
  const makeRefiner = () => {
    const stage = check(link(REFINE_VERTEX, REFINE_FRAGMENT));
    const at = (name: string) => gl.getUniformLocation(stage, name);
    const fromMask = at("fromMask");
    const erode = at("erode");
    const step = at("step");
    const radius = at("radius");
    const size = at("size");
    gl.useProgram(stage);
    gl.uniform1i(at("source"), matteUnit);
    const texture = (filter: number) => {
      const made = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0 + matteUnit);
      gl.bindTexture(gl.TEXTURE_2D, made);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return made;
    };
    const mask = texture(gl.LINEAR);
    let maskShape = "";
    const targets = [0, 1].map(() => ({
      texture: texture(gl.LINEAR),
      buffer: gl.createFramebuffer()!,
    }));
    let targetShape = "";
    return {
      /** The refined matte at the picture's size, on the matte unit. */
      run(matte: Matte, plane: MattePlane, width: number, height: number) {
        gl.activeTexture(gl.TEXTURE0 + matteUnit);
        gl.bindTexture(gl.TEXTURE_2D, mask);
        const shape = `${plane.width}x${plane.height}`;
        if (shape !== maskShape) {
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.R8,
            plane.width,
            plane.height,
            0,
            gl.RED,
            gl.UNSIGNED_BYTE,
            null,
          );
          maskShape = shape;
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, plane.stride);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          plane.width,
          plane.height,
          gl.RED,
          gl.UNSIGNED_BYTE,
          plane.bytes,
        );
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        if (`${width}x${height}` !== targetShape) {
          for (const target of targets) {
            gl.bindTexture(gl.TEXTURE_2D, target.texture);
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.R8,
              width,
              height,
              0,
              gl.RED,
              gl.UNSIGNED_BYTE,
              null,
            );
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.buffer);
            gl.framebufferTexture2D(
              gl.FRAMEBUFFER,
              gl.COLOR_ATTACHMENT0,
              gl.TEXTURE_2D,
              target.texture,
              0,
            );
          }
          targetShape = `${width}x${height}`;
        }
        gl.useProgram(stage);
        gl.disable(gl.BLEND);
        gl.viewport(0, 0, width, height);
        gl.uniform2f(size, width, height);
        const passes = [
          { erode: true, across: true, radius: matte.shrink, mask: true },
          { erode: true, across: false, radius: matte.shrink, mask: false },
          { erode: false, across: true, radius: matte.soften, mask: false },
          { erode: false, across: false, radius: matte.soften, mask: false },
        ].filter((pass) => pass.mask || pass.radius > 0);
        let input = mask;
        for (const [index, pass] of passes.entries()) {
          const target = targets[index % 2]!;
          gl.bindFramebuffer(gl.FRAMEBUFFER, target.buffer);
          gl.bindTexture(gl.TEXTURE_2D, input);
          gl.uniform1i(fromMask, pass.mask ? 1 : 0);
          gl.uniform1i(erode, pass.erode ? 1 : 0);
          gl.uniform2i(step, pass.across ? 1 : 0, pass.across ? 0 : 1);
          gl.uniform1i(radius, pass.radius);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          input = target.texture;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, input);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.enable(gl.BLEND);
      },
      dispose() {
        gl.deleteTexture(mask);
        for (const { texture, buffer } of targets) {
          gl.deleteTexture(texture);
          gl.deleteFramebuffer(buffer);
        }
        gl.deleteProgram(stage);
      },
    };
  };
  let refiner: ReturnType<typeof makeRefiner> | undefined;

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  /** Each layer's plane bytes, reused from draw to draw. */
  const buffers: Uint8Array[] = [];
  let pixels: ImageData | undefined;
  let rgbaSupported = true;
  let disposed = false;
  const isAvailable = () => !disposed && !gl.isContextLost();
  // The canvas is hidden before its first draw. Track its parent so playback can size the
  // backing store without forcing layout on every frame.
  const picture = canvas.parentElement ?? canvas;
  let size: DOMRectReadOnly = picture.getBoundingClientRect();
  const resize = new ResizeObserver(([entry]) => {
    if (entry) size = entry.contentRect;
  });
  resize.observe(picture);
  const backing = () =>
    [size.width, size.height].map((side) =>
      Math.max(1, Math.round(side * devicePixelRatio)),
    ) as [number, number];
  /** What the canvas shows, as the caller identified it, while no other draw has replaced it. */
  let onScreen: string | undefined;

  /** Allocates a texture only when its size or format changes; each draw replaces its pixels. */
  const upload = (
    plane: (typeof textures)[number],
    width: number,
    height: number,
    format: number,
    internal: number,
    pixels: Uint8Array | VideoFrame,
    stride = 0,
  ) => {
    gl.activeTexture(gl.TEXTURE0 + plane.unit);
    const shape = `${width}x${height}:${internal}`;
    if (plane.shape !== shape) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        internal,
        width,
        height,
        0,
        format,
        gl.UNSIGNED_BYTE,
        null,
      );
      plane.shape = shape;
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride);
    if (pixels instanceof VideoFrame)
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        format,
        gl.UNSIGNED_BYTE,
        pixels,
      );
    else
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        width,
        height,
        format,
        gl.UNSIGNED_BYTE,
        pixels,
      );
  };

  /** Copies a layer's planes out of its frame, or null when the browser must convert it. */
  const copy = async (frame: VideoFrame, slot: number) => {
    const convert = conversion(frame.colorSpace);
    if (frame.format !== "I420" || !convert) return null;
    const length = frame.allocationSize();
    if ((buffers[slot]?.byteLength ?? 0) < length)
      buffers[slot] = new Uint8Array(length);
    const bytes = buffers[slot]!;
    const layout = await frame.copyTo(bytes);
    const { width, height } = frame.visibleRect!;
    return {
      convert,
      planes: layout.map(({ offset, stride }, index) => ({
        width: Math.ceil(width * I420[index]!),
        height: Math.ceil(height * I420[index]!),
        stride,
        bytes: bytes.subarray(offset),
      })),
    };
  };

  /** Each matte's mask bytes, reused from draw to draw. */
  const matteBuffers: Uint8Array[] = [];
  const copyMatte = async (
    frame: VideoFrame,
    slot: number,
  ): Promise<MattePlane> => {
    const length = frame.allocationSize();
    if ((matteBuffers[slot]?.byteLength ?? 0) < length)
      matteBuffers[slot] = new Uint8Array(length);
    const bytes = matteBuffers[slot]!;
    const [luma] = await frame.copyTo(bytes);
    const { width, height } = frame.visibleRect!;
    return {
      width,
      height,
      stride: luma!.stride,
      bytes: bytes.subarray(luma!.offset),
    };
  };

  const drawPicture = (
    layer: Layer,
    width: number,
    height: number,
    copied: Awaited<ReturnType<typeof copy>>,
    plane: MattePlane | null,
    meets: readonly (Meet | null)[],
  ) => {
    if (layer.opacity <= 0) return;
    const matte = plane ? layer.matte : null;
    if (matte && plane)
      (refiner ??= makeRefiner()).run(
        matte,
        plane,
        layer.intrinsic.width,
        layer.intrinsic.height,
      );
    const { fit, inset, matrix } = placement(layer, width, height);
    const vignette = layer.grade?.vignette;
    // A crop through part of a pixel covers that pixel partly, as the browser draws it.
    const cutsPixels =
      layer.rotation === 0 &&
      !Object.values(layer.crop).every(Number.isInteger);
    const pass =
      matte ||
      vignette ||
      layer.blend ||
      layer.mask ||
      layer.boxWidth ||
      cutsPixels ||
      meets.some(Boolean)
        ? full
        : plain;
    gl.useProgram(pass.program);
    gl.uniform2f(pass.view, width, height);
    gl.uniform1i(pass.matted, matte ? 1 : 0);
    gl.uniform1i(pass.showMatte, matte?.show ? 1 : 0);
    gl.uniform4f(pass.content, ...fit);
    gl.uniformMatrix3fv(pass.orient, false, ORIENT[layer.turn]);
    gl.uniform4f(pass.shown, ...inset);
    gl.uniformMatrix3fv(pass.place, false, matrix);
    if (layer.boxWidth)
      gl.uniform2f(
        pass.pixel,
        width / (canvas.width * layer.scaleX),
        height / (canvas.height * layer.scaleY),
      );
    else if (cutsPixels)
      gl.uniform2f(
        pass.pixel,
        width / (canvas.width * matrix[0]),
        height / (canvas.height * matrix[4]),
      );
    else gl.uniform2f(pass.pixel, 0, 0);
    const [left, top, right, bottom] = meets;
    const range = (meet: Meet | null | undefined): Range =>
      meet ? [meet.from, meet.to] : [1, 0];
    gl.uniform4f(pass.meetsX, ...range(left), ...range(right));
    gl.uniform4f(pass.meetsY, ...range(top), ...range(bottom));
    gl.uniform2f(
      pass.reach,
      Math.max(left?.reach ?? 0, right?.reach ?? 0),
      Math.max(top?.reach ?? 0, bottom?.reach ?? 0),
    );
    gl.uniform4f(
      pass.meetAt,
      left?.at ?? 0,
      top?.at ?? 0,
      right?.at ?? 0,
      bottom?.at ?? 0,
    );
    if (pass === full) {
      const mask =
        layer.mask &&
        maskPixels(layer.mask, {
          width: layer.boxWidth ?? width,
          height,
        });
      if (mask)
        gl.uniform4f(
          pass.maskBox,
          mask.left,
          mask.top,
          mask.right,
          mask.bottom,
        );
      if (!mask) gl.uniform3f(pass.maskFade, 0, 0, 0);
      else if (mask.shape === "ellipse")
        gl.uniform3f(pass.maskFade, 2, mask.fade, 0);
      else gl.uniform3f(pass.maskFade, 1, mask.across, mask.down);
    }
    gl.uniform1f(pass.opacity, layer.opacity);
    gl.uniform1f(pass.brightness, layer.brightness);
    // ProRes cutouts retain their source primaries through the alpha merge.
    gl.uniform1i(
      pass.smpte170m,
      !matte && layer.frame.colorSpace.primaries === "smpte170m" ? 1 : 0,
    );
    if (copied) {
      gl.uniform1i(pass.planes, 1);
      gl.uniformMatrix3fv(pass.toRgb, false, copied.convert.matrix);
      gl.uniform3fv(pass.offset, copied.convert.offset);
      for (const [at, plane] of copied.planes.entries())
        upload(
          textures[at]!,
          plane.width,
          plane.height,
          gl.RED,
          gl.R8,
          plane.bytes,
          plane.stride,
        );
    } else {
      gl.uniform1i(pass.planes, 0);
      const { displayWidth: fw, displayHeight: fh } = layer.frame;
      upload(textures[0]!, fw, fh, gl.RGBA, gl.RGBA, layer.frame);
    }
    bindGrade(layer.grade?.cube ?? null, pass.gradeGrid);
    gl.uniform4f(pass.vignette, ...(vignette ?? off));
    gl.uniform1i(pass.blend, blendIndex(layer.blend));
    if (!layer.blend) {
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }
    // The shader reads the pixel beneath and writes the finished mix.
    (backdrop ??= makeBackdrop()).copy();
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.BLEND);
  };

  return {
    /**
     * A software WebGL canvas makes Chromium wait for a pixel readback on every
     * display frame. An unaltered opaque video can go straight to the screen.
     */
    async drawDirect(
      target: HTMLCanvasElement,
      layer: Layer,
      width: number,
      height: number,
      canPaint: () => boolean,
    ) {
      if (
        !rgbaSupported ||
        layer.frame.format !== "I420" ||
        layer.turn ||
        layer.rotation ||
        layer.x ||
        layer.y ||
        layer.scaleX !== 1 ||
        layer.scaleY !== 1 ||
        layer.opacity !== 1 ||
        layer.brightness !== 1 ||
        layer.zoom ||
        layer.grade ||
        layer.blend ||
        layer.mask ||
        layer.matte ||
        (layer.boxWidth !== undefined && layer.boxWidth !== width) ||
        Object.values(layer.crop).some(Boolean)
      )
        return false;
      const [x, y, w, h] = placement(layer, width, height).fit;
      if (x !== 0 || y !== 0 || w !== width || h !== height) return false;
      const context = target.getContext("2d", {
        alpha: false,
        willReadFrequently: true,
      });
      if (!context || context.isContextLost()) return false;
      // drawImage(VideoFrame) lets Chromium cache hundreds of megabytes of
      // converted pictures. Keep one conversion buffer and let CSS scale it.
      const { width: columns, height: rows } = layer.frame.visibleRect!;
      if (!pixels || pixels.width !== columns || pixels.height !== rows)
        pixels = new ImageData(columns, rows);
      // Older browsers can reject the format or ignore it and return I420.
      try {
        const planes = await layer.frame.copyTo(pixels.data, {
          format: "RGBA",
        });
        rgbaSupported = planes.length === 1;
      } catch (error) {
        if (!(
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === "NotSupportedError")
        ))
          throw error;
        rgbaSupported = false;
      }
      if (!rgbaSupported || !canPaint() || context.isContextLost())
        return false;
      if (target.width !== columns || target.height !== rows)
        [target.width, target.height] = [columns, rows];
      context.putImageData(pixels, 0, 0);
      // Apply this to the pixels so the scopes read the colours on screen.
      if (layer.frame.colorSpace.primaries === "smpte170m") {
        context.filter = smpte170mFilter;
        context.drawImage(target, 0, 0);
      }
      return true;
    },
    /**
     * Draws the layers bottom first over the page colour, or over nothing when it is null, in a
     * `width` x `height` composition. The frames stay open until the draw settles. A `picture`
     * that names what the canvas already shows at its current size is not drawn again.
     */
    async draw(
      layers: readonly Layer[],
      background: string | null,
      width: number,
      height: number,
      adjustments?: readonly Adjustment[],
      picture?: string,
    ) {
      const [backingWidth, backingHeight] = backing();
      if (
        picture !== undefined &&
        picture === onScreen &&
        canvas.width === backingWidth &&
        canvas.height === backingHeight
      )
        return;
      onScreen = undefined;
      const pictures = layers.map((layer, slot) => copy(layer.frame, slot));
      const mattes = layers.map((layer, slot) =>
        layer.matte ? copyMatte(layer.matte.frame, slot) : null,
      );
      const [copies, planes] = await Promise.all([
        Promise.all(pictures),
        Promise.all(mattes),
      ]).catch(async (error: unknown) => {
        // A failed copy cannot release frames or shared buffers held by sibling copies.
        await Promise.allSettled([...pictures, ...mattes]);
        throw error;
      });
      if (!isAvailable()) return;
      if (!full) {
        // If a driver never reports completion, fall back to its normal link check.
        const deadline = performance.now() + 5000;
        while (compiling() && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 8));
          if (!isAvailable()) return;
        }
        plain = makePass(plainProgram);
        full = makePass(fullProgram);
      }
      // Sized after the copies, since resizing clears the picture still on screen.
      const [drawWidth, drawHeight] = backing();
      if (canvas.width !== drawWidth || canvas.height !== drawHeight)
        [canvas.width, canvas.height] = [drawWidth, drawHeight];
      gl.viewport(0, 0, canvas.width, canvas.height);
      const [r, g, b] = background
        ? [1, 3, 5].map(
            (at) => parseInt(background.slice(at, at + 2), 16) / 255,
          )
        : [0, 0, 0];
      if (adjustments?.length) gl.clearColor(0, 0, 0, 0);
      else gl.clearColor(r!, g!, b!, background ? 1 : 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([0, 0, width, 0, 0, height, width, height]),
        gl.STREAM_DRAW,
      );
      const meets = meetingEdges(
        layers,
        width,
        height,
        width / canvas.width,
        height / canvas.height,
      );
      if (!adjustments?.length) {
        for (const [index, layer] of layers.entries())
          drawPicture(
            layer,
            width,
            height,
            copies[index],
            planes[index]!,
            meets[index]!,
          );
        onScreen = picture;
        return;
      }
      const stage = (composite ??= makeComposite());
      let adjustment = 0;
      for (const [index, layer] of layers.entries()) {
        while (adjustments[adjustment]?.after === index)
          stage.grade(adjustments[adjustment++]!.grade);
        drawPicture(
          layer,
          width,
          height,
          copies[index],
          planes[index]!,
          meets[index]!,
        );
      }
      while (adjustment < adjustments.length)
        stage.grade(adjustments[adjustment++]!.grade);
      if (background) stage.background(r!, g!, b!);
      onScreen = picture;
    },
    isAvailable,
    /** Whether this machine draws without a GPU, where one picture can take several frames. */
    get software() {
      if (software !== undefined) return software;
      if (compiling()) return false;
      const named = gl.getExtension("WEBGL_debug_renderer_info");
      software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(
        String(gl.getParameter(named?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)),
      );
      return software;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      resize.disconnect();
      for (const { texture } of textures) gl.deleteTexture(texture);
      for (const texture of grades.values()) gl.deleteTexture(texture);
      grades.clear();
      gl.deleteTexture(ungraded);
      composite?.dispose();
      backdrop?.dispose();
      refiner?.dispose();
      gl.deleteBuffer(corners);
      gl.deleteProgram(plainProgram);
      gl.deleteProgram(fullProgram);
      buffers.length = 0;
      pixels = undefined;
    },
  };
}
