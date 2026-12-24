import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import manifest from "../package.json";
import { LIBRARY_RELEASE } from "../src/server/library/registry";
import posters from "../src/server/library/posters/frames.json";
import { COMMIT, REF } from "./library-fixture";

const root = resolve(import.meta.dir, "..");

test("HyperFrames changes live in source and the two Puppeteer launch rewrites stay isolated", async () => {
  const browserLaunch = "src/server/hyperframes/puppeteerLaunch.ts";
  const replacements: string[] = [];
  const otherLoaderHooks: string[] = [];
  const sourceFiles = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
  for (const dir of ["src", "scripts", "vendor/hyperframes"]) {
    const vendored = dir === "vendor/hyperframes";
    for (const file of sourceFiles.scanSync({
      cwd: join(root, dir),
      dot: true,
    })) {
      if (
        file
          .split("/")
          .some(
            (part) => part === "node_modules" || (vendored && part === "dist"),
          )
      )
        continue;
      const path = `${dir}/${file}`;
      const source = await Bun.file(join(root, path)).text();
      if (
        !vendored &&
        path !== browserLaunch &&
        /\b(?:registerHooks|module\s*\.\s*register)\s*\(/.test(source)
      )
        otherLoaderHooks.push(path);
      for (const _ of source.matchAll(/(?<!function )\breplaceOnce\s*\(/g))
        replacements.push(path);
    }
  }

  expect(replacements).toEqual([browserLaunch, browserLaunch]);
  expect(otherLoaderHooks).toEqual([]);
  const launch = await Bun.file(join(root, browserLaunch)).text();
  expect(launch).toContain(
    'url.endsWith("/@puppeteer/browsers/lib/launch.js")',
  );
  expect(launch).toContain("opts.detached ??= process.platform !== 'win32';");
  expect(launch).toContain('TMPDIR: "/proc/self/cwd"');
});

test("patches contains no HyperFrames package entries", async () => {
  const patches = await readdir(join(root, "patches"), {
    recursive: true,
  }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  });
  expect(patches.filter((path) => path.includes("@hyperframes"))).toEqual([]);
});

const vendor = join(root, "vendor/hyperframes");
const vendorFiles = [
  ...new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json}").scanSync({
    cwd: vendor,
    dot: true,
  }),
].filter(
  (file) =>
    !file.split("/").some((part) => part === "node_modules" || part === "dist"),
);

test("vendored HyperFrames never imports Cutroom; the engine reaches Cutroom through RenderHost", async () => {
  const specifier =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(["'`])([^"'`]+)\1/gm;
  const outside: string[] = [];
  for (const file of vendorFiles.filter((file) => !file.endsWith(".json"))) {
    const source = await Bun.file(join(vendor, file)).text();
    for (const [, , path] of source.matchAll(specifier)) {
      const local = path.startsWith(".") || isAbsolute(path);
      if (
        /^cutroom\b/i.test(path) ||
        (local &&
          relative(
            vendor,
            resolve(dirname(join(vendor, file)), path),
          ).startsWith(".."))
      )
        outside.push(`vendor/hyperframes/${file} imports ${path}`);
    }
  }
  expect(outside).toEqual([]);
});

const upstreamBlobs = new Map(
  (await Bun.file(join(root, "tests/fixtures/hyperframes-upstream.txt")).text())
    .trim()
    .split("\n")
    .map((line) => {
      const [blob, path] = line.split(" ");
      return [path, blob];
    }),
);

const gitBlobId = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");

test("every vendored file Cutroom changed says so at its top, and changed manifests carry x-cutroom-modified", async () => {
  const unmarked: string[] = [];
  for (const file of vendorFiles) {
    const bytes = await Bun.file(join(vendor, file)).bytes();
    if (upstreamBlobs.get(file) === gitBlobId(bytes)) continue;
    const source = new TextDecoder().decode(bytes);
    const marked = file.endsWith(".json")
      ? !file.endsWith("package.json") || source.includes("x-cutroom-modified")
      : /(?:\/\/|\/\*|^\s*\*).*cutroom/im.test(
          source.split("\n").slice(0, 3).join("\n"),
        );
    if (!marked) unmarked.push(`vendor/hyperframes/${file}`);
  }
  expect(
    unmarked,
    "These files differ from upstream HyperFrames. After importing a new release, run bun scripts/record-hyperframes-source.ts <HyperFrames checkout>.",
  ).toEqual([]);
});

test("everything that names the HyperFrames release Cutroom uses names the same one", async () => {
  const { version, commit } = LIBRARY_RELEASE;
  const packages: Record<string, string> = {};
  for (const file of new Bun.Glob("packages/*/package.json").scanSync(vendor))
    packages[file] = (await Bun.file(join(vendor, file)).json()).version;
  expect(packages).toEqual(
    Object.fromEntries(Object.keys(packages).map((file) => [file, version])),
  );
  expect({
    cli: manifest.dependencies.hyperframes,
    posters: posters.release,
    libraryFixture: [REF, COMMIT],
  }).toEqual({
    cli: version,
    posters: version,
    libraryFixture: [`v${version}`, commit],
  });

  const docs = await Bun.file(join(root, "docs/hyperframes.md")).text();
  expect(docs).toContain(
    `[HyperFrames v${version}](https://github.com/heygen-com/hyperframes/tree/${commit})`,
  );
  const notices = await Bun.file(join(root, "THIRD_PARTY_NOTICES.md")).text();
  const named = notices.matchAll(
    /seven packages from \[HyperFrames v([\d.]+)\]\(\S+\/tree\/v([\d.]+)\)|`@hyperframes\/[\w-]+` (\d+\.\d+\.\d+)/g,
  );
  const versions = [...named].flatMap(([, ...found]) => found.filter(Boolean));
  expect(versions).toEqual([version, version, version, version]);
});
