import { posix } from "node:path";
import { sourceUrl } from "../../shared/media";
import pinned from "./npmFiles.json" with { type: "json" };

/**
 * `npmFiles.json` lists the files of published npm packages that Library items load from the web,
 * each with the SHA-256 of its bytes in the package. Cutroom downloads one when an item that loads
 * it is added or previewed, and refuses it unless the bytes match. An address that is not listed
 * stays refused. To add one, take the hash from the package `npm pack` gives, and list every file
 * it imports too.
 */
const HASHES: Readonly<Record<string, string>> = pinned;

const JSDELIVR = "https://cdn.jsdelivr.net/npm/";
const INTER =
  /^https:\/\/cdn\.jsdelivr\.net\/fontsource\/fonts\/inter@latest\/(latin-\d+-normal\.woff2)$/;
const THREE_R128 =
  "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js";

export const npmFileUrl = (path: string) => `${JSDELIVR}${path}`;
export const npmFileHash = (path: string) =>
  Object.hasOwn(HASHES, path) ? HASHES[path] : undefined;

/** The pinned file a web address stands for, when there is one. */
export function npmFile(address: string) {
  let path: string | undefined;
  const inter = INTER.exec(address);
  if (inter) path = `@fontsource/inter@5.2.8/files/inter-${inter[1]}`;
  else if (address === THREE_R128) path = "three@0.128.0/build/three.min.js";
  else if (address.startsWith(JSDELIVR))
    path = address
      .slice(JSDELIVR.length)
      // jsDelivr bundles a module again at `+esm`, which has no published bytes to check.
      .replace(/^(three@[\d.]+)\/\+esm$/, "$1/build/three.module.js")
      .replace(/\/\+esm$/, "");
  return path && npmFileHash(path) ? path : undefined;
}

const IMPORTS =
  /^((?:import|export)\b[^'"]*?|\}\s*from\s*)(['"])([^'"\n]+)\2/gm;

/**
 * A pinned module as a project keeps it, and the pinned files it imports. A page has no import map
 * for the name `three`, so it becomes the path to the same package's build.
 */
export function npmModule(path: string, code: string) {
  const imports: string[] = [];
  const [root] = /^(?:@[^/]+\/)?[^/]+/.exec(path)!;
  const local = code.replace(
    IMPORTS,
    (written, before: string, quote: string, name: string) => {
      const target =
        name === "three"
          ? `${root}/build/three.module.js`
          : posix.join(posix.dirname(path), name);
      if (!npmFileHash(target)) return written;
      imports.push(target);
      return name === "three"
        ? `${before}${quote}${sourceUrl(path, target)}${quote}`
        : written;
    },
  );
  return { code: local, imports };
}
