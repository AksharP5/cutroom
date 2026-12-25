import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, posix } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { bakeHfColorGradingCube } from "@hyperframes/core";
import { CubeLutParseError, parseCubeLut } from "@hyperframes/core/color-luts";
import type { CubeLut3D } from "@hyperframes/core/color-luts";
import { HttpError } from "../../shared/errors.ts";
import type { Project } from "../../shared/project.ts";
import type { HistoryWho } from "../history/historyLog.ts";
import type { ProjectStore } from "../projects/store.ts";
import { LUT_DIRECTORY, LutPathSchema } from "../../shared/timeline/grade.ts";
import type { Grade, LutInfo } from "../../shared/timeline/grade.ts";
import {
  isMissing,
  projectPath,
  projectWritePath,
  resolveProjectPath,
} from "../projects/path.ts";

/** A 65-point cube written out is about 7 MB; anything past this is not a colour LUT. */
export const LUT_FILE_BYTES = 16 * 1024 * 1024;
/** Points per axis HyperFrames' runtime reads. */
export const LUT_MAX_SIZE = 65;
/** Domain and output values a colour LUT can sensibly hold; log and wide-range LUTs stay inside. */
const LUT_VALUE_LIMIT = 4;
/** The sizes Cutroom bakes. */
export const BAKE_SIZES = [33, 65] as const;

/**
 * A `.cube` file read as untrusted input: bounded in bytes, strict UTF-8, one 3D table of at most
 * 65 points per axis with every value finite and within ±4. Errors name the line, never echo it.
 */
export function readCube(bytes: Uint8Array): CubeLut3D {
  if (bytes.byteLength > LUT_FILE_BYTES)
    throw new HttpError(413, "A .cube LUT must be smaller than 16 MB.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "That .cube file is not text.");
  }
  let lut: CubeLut3D;
  try {
    lut = parseCubeLut(text, { maxSize: LUT_MAX_SIZE });
  } catch (error) {
    if (!(error instanceof CubeLutParseError)) throw error;
    const at = error.lineNumber ? ` (line ${error.lineNumber})` : "";
    const reason = error.message
      .replace(/ at line \d+$/, "")
      .replace(/"[^"]*"/g, "a value");
    throw new HttpError(400, `That .cube file cannot be read${at}: ${reason}.`);
  }
  const values = [...lut.domainMin, ...lut.domainMax, ...lut.data];
  if (values.some((value) => Math.abs(value) > LUT_VALUE_LIMIT))
    throw new HttpError(
      400,
      `That .cube file has values beyond ±${LUT_VALUE_LIMIT}, which no colour LUT needs.`,
    );
  return lut;
}

/** One canonical form, so the project holds exactly what was checked and nothing else. */
export function writeCube(lut: CubeLut3D, title: string) {
  const vector = (values: readonly number[]) =>
    values.map((value) => value.toFixed(6)).join(" ");
  const lines = [
    `TITLE "${title}"`,
    `LUT_3D_SIZE ${lut.size}`,
    `DOMAIN_MIN ${vector(lut.domainMin)}`,
    `DOMAIN_MAX ${vector(lut.domainMax)}`,
  ];
  for (let index = 0; index < lut.data.length; index += 3)
    lines.push(vector(Array.from(lut.data.subarray(index, index + 3))));
  return `${lines.join("\n")}\n`;
}

/** A title and file stem from a name a person or agent gave: words, digits, spaces and dashes. */
function lutName(name: string) {
  const title =
    name
      .replace(/\.cube$/i, "")
      .replace(/[^\p{L}\p{N} _-]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60) || "LUT";
  const stem =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "lut";
  return { title, stem };
}

export async function chooseLutPath(
  project: Pick<Project, "path">,
  name: string,
  accept: (absolute: string) => Promise<boolean>,
) {
  const { title, stem } = lutName(name);
  const directory = await projectWritePath(project, LUT_DIRECTORY, {
    allowMissing: true,
    sourceOnly: false,
  });
  await mkdirWithinProjectAsync(project.path, directory);
  for (let copy = 1; copy < 1000; copy++) {
    const path = `${LUT_DIRECTORY}/${stem}${copy === 1 ? "" : `-${copy}`}.cube`;
    const absolute = await projectWritePath(project, path, {
      allowMissing: true,
      sourceOnly: false,
    });
    if (await accept(absolute)) return path;
  }
  throw new HttpError(
    409,
    `The project already has too many LUTs named ${title}.`,
  );
}

/** Writes a checked LUT into the project's luts folder under a fresh name; returns its path. */
export async function saveLut(
  project: Pick<Project, "path">,
  name: string,
  lut: CubeLut3D,
  capture?: (absolute: string, content: string) => void,
): Promise<LutInfo> {
  const { title } = lutName(name);
  const content = writeCube(lut, title);
  const path = await chooseLutPath(project, name, (absolute) =>
    writeFile(absolute, content, { flag: "wx" }).then(
      () => {
        capture?.(absolute, content);
        return true;
      },
      (error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        )
          return false;
        throw error;
      },
    ),
  );
  return { path, title, size: lut.size };
}

/** Saves a LUT as `who`'s import in history, so Undo leaves it on disk like imported media. */
export async function addLut(
  store: ProjectStore,
  project: Project,
  who: HistoryWho,
  label: string,
  name: string,
  lut: CubeLut3D,
) {
  const { value } = await store.mutateWithEntry(
    project,
    label,
    (pinned) => saveLut(pinned, name, lut, store.captureHistoryCreation),
    who,
    { category: "import" },
  );
  return value;
}

/** A LUT from a file on this computer, which only an owner-approved call may read. */
export async function readLutFile(path: string) {
  if (!isAbsolute(path) || !/\.cube$/i.test(path))
    throw new HttpError(400, "Name a .cube file by its full path.");
  const info = await stat(path).catch((error: unknown) => {
    if (isMissing(error))
      throw new HttpError(404, "That .cube file does not exist.");
    throw error;
  });
  if (!info.isFile()) throw new HttpError(400, "That path is not a file.");
  if (info.size > LUT_FILE_BYTES)
    throw new HttpError(413, "A .cube LUT must be smaller than 16 MB.");
  return readCube(await readFile(path));
}

/** A project LUT, named relative to the composition file as its grade names it. */
export async function readProjectLutBytes(
  project: Pick<Project, "path">,
  composition: string,
  src: string,
) {
  const path = posix.join(posix.dirname(composition), src);
  const resolved = await resolveProjectPath(project, path).catch(() => {
    throw new HttpError(404, `The LUT ${src} is not in the project.`);
  });
  if (!LutPathSchema.safeParse(resolved.path).success)
    throw new HttpError(404, `The LUT ${src} is not in the project.`);
  const info = await stat(resolved.absolute);
  if (!info.isFile() || info.size > LUT_FILE_BYTES)
    throw new HttpError(
      400,
      `The LUT ${src} is not a .cube file Cutroom reads.`,
    );
  return readFile(resolved.absolute);
}

export async function readProjectLut(
  project: Pick<Project, "path">,
  composition: string,
  src: string,
) {
  return readCube(await readProjectLutBytes(project, composition, src));
}

/** The project's LUTs: every readable `.cube` in its luts folder. */
export async function listLuts(project: Pick<Project, "path">) {
  const directory = await projectPath(project, LUT_DIRECTORY).catch(() => null);
  if (!directory) return [];
  const names = (await readdir(directory).catch(() => [])).filter(
    (name) => !name.startsWith(".") && /\.cube$/i.test(name),
  );
  const luts: LutInfo[] = [];
  for (const name of names.sort()) {
    const path = `${LUT_DIRECTORY}/${name}`;
    try {
      const lut = readCube(await readFile(await projectPath(project, path)));
      luts.push({ path, title: lut.title, size: lut.size });
    } catch {
      // A broken or foreign file is left alone; importing it would say why.
    }
  }
  return luts;
}

/**
 * The grade as a `.cube` that matches HyperFrames' shader, for FFmpeg's lut3d and other editors.
 * The grade's own LUT is read from the project, relative to its composition.
 */
export async function bakeGrade(
  project: Pick<Project, "path">,
  composition: string,
  grade: Grade,
  size: (typeof BAKE_SIZES)[number],
) {
  const lut = grade.lut
    ? await readProjectLut(project, composition, grade.lut.src)
    : null;
  return bakeHfColorGradingCube(grade, { size, lut });
}

/**
 * One LUT that maps a colour through each of `luts` in turn, at the first one's points: each later
 * LUT is sampled trilinearly, as FFmpeg's lut3d samples it, so the result matches drawing them one
 * after another at every point and differs between points only by interpolation.
 */
export function composeCubes([first, ...rest]: [CubeLut3D, ...CubeLut3D[]]) {
  const data = Float32Array.from(first.data);
  for (const { size, data: table, domainMin, domainMax } of rest) {
    const step = (value: number, axis: number) => {
      const span = domainMax[axis] - domainMin[axis];
      const at = ((value - domainMin[axis]) / span) * (size - 1);
      const clamped = Math.min(Math.max(at, 0), size - 1);
      const low = Math.min(Math.floor(clamped), size - 2);
      return { low, t: clamped - low };
    };
    for (let index = 0; index < data.length; index += 3) {
      const r = step(data[index], 0);
      const g = step(data[index + 1], 1);
      const b = step(data[index + 2], 2);
      const mixed = [0, 0, 0];
      for (let corner = 0; corner < 8; corner++) {
        const dr = corner & 1;
        const dg = (corner >> 1) & 1;
        const db = corner >> 2;
        const weight =
          (dr ? r.t : 1 - r.t) * (dg ? g.t : 1 - g.t) * (db ? b.t : 1 - b.t);
        if (weight === 0) continue;
        const at = 3 * (r.low + dr + size * (g.low + dg + size * (b.low + db)));
        for (let channel = 0; channel < 3; channel++)
          mixed[channel] += weight * table[at + channel];
      }
      data.set(mixed, index);
    }
  }
  return { ...first, data };
}

/**
 * How far one lattice step can move an output channel, in lattice steps: 1 for the identity.
 * Past about 3, one step of a cube spans several of the next one's, whose curve between its
 * points a folded cube only interpolates.
 */
export function steepness({ size, data }: CubeLut3D) {
  let steepest = 0;
  for (const stride of [1, size, size * size])
    for (let point = 0; point < size ** 3; point++) {
      if (Math.floor(point / stride) % size === size - 1) continue;
      for (let channel = 0; channel < 3; channel++)
        steepest = Math.max(
          steepest,
          Math.abs(
            data[3 * (point + stride) + channel] - data[3 * point + channel],
          ),
        );
    }
  return steepest * (size - 1);
}

/**
 * FFmpeg looks colours up at 16 bits over three times faster than at 8, but its 16-bit RGB holds
 * white as 65283, not 65535, and turns back into 8 bits by dividing by 256. So a cube written for
 * it answers in those units, and its lattice is stretched to meet white exactly.
 */
const WHITE_IN = 65283 / 65535;
const WHITE_OUT = (255 * 256) / 65535;

/**
 * The cube in FFmpeg's 16-bit units, read and written digit by digit: as numbers, a 65-point cube
 * takes three times as long. lut3d ignores a domain narrower than 0 to 1, so the stretch comes from
 * one more point on each axis, a repeat of the last, and a domain widened to suit.
 */
function sixteenBit(cube: string) {
  const text = Buffer.from(cube, "latin1");
  const size = Number(/^LUT_3D_SIZE (\d+)$/m.exec(cube)![1]);
  const domain = ((WHITE_IN * size) / (size - 1)).toFixed(6);
  const header = `LUT_3D_SIZE ${size + 1}\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX ${domain} ${domain} ${domain}\n`;
  const out = Buffer.allocUnsafe(
    header.length + Math.ceil(text.length * 2 * (1 + 1 / size) ** 3),
  );
  let at = out.write(header, 0, "latin1");
  let points = 0;
  let point = at;
  let row = at;
  let plane = at;
  const digit = (index: number) => text[index]! >= 48 && text[index]! <= 57;
  for (let i = 0; i < text.length;) {
    const first = text[i]!;
    if (first >= 65) {
      const line = text.indexOf(10, i);
      i = line < 0 ? text.length : line + 1;
      continue;
    }
    if (first === 10) {
      i++;
      if (at === point) continue;
      out[at++] = 10;
      points++;
      if (points % size === 0) {
        at += out.copy(out, at, point, at);
        if (points % size ** 2 === 0) {
          at += out.copy(out, at, row, at);
          if (points === size ** 3) at += out.copy(out, at, plane, at);
          plane = at;
        }
        row = at;
      }
      point = at;
      continue;
    }
    if (first !== 45 && !digit(i)) {
      out[at++] = first;
      i++;
      continue;
    }
    const sign = first === 45 ? -1 : 1;
    if (sign < 0) i++;
    let value = 0;
    let scale = 1e6;
    while (digit(i)) value = value * 10 + text[i++]! - 48;
    if (text[i] === 46)
      for (i++; digit(i); i++) {
        value = value * 10 + text[i]! - 48;
        scale /= 10;
      }
    const millionths = Math.round(value * scale * WHITE_OUT);
    if (sign < 0 && millionths) out[at++] = 45;
    const whole = Math.floor(millionths / 1e6);
    let fraction = millionths - whole * 1e6;
    // A colour's whole part is one digit; writing it as a string costs more than the rest.
    if (whole < 10) out[at++] = 48 + whole;
    else at += out.write(String(whole), at, "latin1");
    out[at++] = 46;
    for (let place = at + 5; place >= at; place--) {
      out[place] = 48 + (fraction % 10);
      fraction = (fraction - (fraction % 10)) / 10;
    }
    at += 6;
  }
  return out.subarray(0, at);
}

/** Writes a cube where FFmpeg's lut3d reads it during an export, on 16-bit pictures. */
export async function writeBakedGrade(path: string, cube: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, sixteenBit(cube));
}

/** A cube writeBakedGrade wrote, as it was given: what a fold composes. */
export async function readBakedGrade(path: string): Promise<CubeLut3D> {
  const lut = parseCubeLut(await readFile(path, "utf8"), {
    maxSize: Math.max(...BAKE_SIZES) + 1,
  });
  const size = lut.size - 1;
  const data = new Float32Array(3 * size ** 3);
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++) {
      const row = 3 * lut.size * (g + lut.size * b);
      data.set(
        lut.data.subarray(row, row + 3 * size),
        3 * size * (g + size * b),
      );
    }
  return {
    ...lut,
    size,
    data: data.map((value) => value / WHITE_OUT),
    domainMax: [1, 1, 1],
  };
}
