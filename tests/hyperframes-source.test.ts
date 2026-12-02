import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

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
