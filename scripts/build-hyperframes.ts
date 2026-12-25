import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { cacheRoot } from "../src/server/hyperframes/renderCache";
import core from "../vendor/hyperframes/packages/core/package.json";
import engine from "../vendor/hyperframes/packages/engine/package.json";
import lint from "../vendor/hyperframes/packages/lint/package.json";
import parsers from "../vendor/hyperframes/packages/parsers/package.json";
import producer from "../vendor/hyperframes/packages/producer/package.json";
import share from "../vendor/hyperframes/packages/share/package.json";
import studioServer from "../vendor/hyperframes/packages/studio-server/package.json";

// Producer packages the modular runtime from core's dist. Share typechecks
// against parsers, and core builds after share, lint, and studio-server.
const phases = [
  [parsers],
  [share, lint, studioServer],
  [core],
  [engine, producer],
];
const packages = phases.flat();
const root = resolve(import.meta.dir, "..");
const source = join(root, "vendor", "hyperframes");
const output = join(root, "vendor", "@hyperframes");
const scratch = join(root, ".cutroom-dev");
const markerPath = join(output, ".build-id");
const marker = Bun.file(markerPath);
const shared = join(cacheRoot(), "hyperframes-builds");
const SHARED_BUILDS = 8;
const generated = new Set([
  "dist",
  "docs",
  "schemas",
  "scripts",
  "src",
  "LICENSE",
  "README.md",
]);

async function isComplete(dir: string) {
  const entries = packages.flatMap(({ name }) => {
    const pkgDir = join(dir, basename(name));
    return name === "@hyperframes/share"
      ? [join(pkgDir, "src", "index.mjs"), join(pkgDir, "dist", "index.d.mts")]
      : [join(pkgDir, "dist", "index.js")];
  });
  const present = await Promise.all(
    entries.map((path) => Bun.file(path).exists()),
  );
  return present.every(Boolean);
}

/** Puts built packages in this checkout, keeping its workspace manifests and Bun's nested dependency links. */
async function install(built: string, id: string) {
  await rm(markerPath, { force: true });
  for (const { name } of packages) {
    const target = join(output, basename(name));
    for (const file of generated)
      await rm(join(target, file), { recursive: true, force: true });
    await cp(join(built, basename(name)), target, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
  }
  await Bun.write(marker, id);
}

/** Keeps a build for this computer's other checkouts of the same source, and drops the least recently used. */
async function keepBuild(built: string, id: string) {
  const entry = join(shared, id);
  if (await isComplete(entry)) return;
  await mkdir(shared, { recursive: true });
  const partial = await mkdtemp(join(shared, ".partial-"));
  try {
    await cp(built, partial, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
    await rm(entry, { recursive: true, force: true });
    await rename(partial, entry);
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
  const builds = await Promise.all(
    (await readdir(shared)).map(async (name) => {
      const path = join(shared, name);
      return { path, used: (await stat(path)).mtimeMs };
    }),
  );
  for (const { path } of builds
    .sort((a, b) => b.used - a.used)
    .slice(SHARED_BUILDS))
    await rm(path, { recursive: true, force: true });
}

const env = { ...process.env };
delete env.SANDBOX_RUNTIME_VARIANT;
delete env.HYPERFRAME_RUNTIME_BUILD_ID;
delete env.HYPERFRAME_RUNTIME_VERSION;

function run(args: string[], cwd: string) {
  const result = Bun.spawnSync(args, {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  if (result.exitCode !== 0)
    throw new Error(`${args.join(" ")} failed in ${cwd}`);
}

function sourceInput(path: string) {
  return !path
    .split(/[\\/]/)
    .some((part) => part === "node_modules" || part === "dist");
}

async function buildId() {
  const hash = createHash("sha256");
  hash.update(`${Bun.version}/${process.platform}/${process.arch}\0`);
  const paths = [
    import.meta.path,
    ...[...new Bun.Glob("**/*").scanSync({ cwd: source, dot: true })]
      .filter(sourceInput)
      .map((path) => join(source, path)),
    ...packages.map(({ name }) => join(output, basename(name), "package.json")),
  ];
  for (const path of paths.sort()) {
    hash.update(relative(root, path));
    hash.update("\0");
    hash.update(await Bun.file(path).bytes());
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function build() {
  const updateManifests = process.argv.includes("--update-manifests");
  const id = updateManifests ? undefined : await buildId();
  if (
    id &&
    (await marker.exists()) &&
    (await marker.text()) === id &&
    (await isComplete(output))
  ) {
    console.log("HyperFrames packages are up to date.");
    return;
  }

  if (id && (await isComplete(join(shared, id)))) {
    const now = new Date();
    await utimes(join(shared, id), now, now);
    await install(join(shared, id), id);
    console.log("Reused this computer's HyperFrames build of the same source.");
    return;
  }

  await mkdir(scratch, { recursive: true });
  const stage = await mkdtemp(join(scratch, "hyperframes-"));
  const workspace = join(stage, "source");
  const built = join(stage, "built");
  try {
    if (!updateManifests) {
      await cp(source, workspace, {
        recursive: true,
        filter: (path) => sourceInput(relative(source, path)),
      });
      run(
        [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"],
        workspace,
      );
      for (const phase of phases) {
        run(
          [
            process.execPath,
            "run",
            ...phase.flatMap(({ name }) => ["--filter", name]),
            "build",
          ],
          workspace,
        );
      }
      run(
        [
          process.execPath,
          join(workspace, "node_modules/typescript/bin/tsc"),
          "-p",
          "tsconfig.runtime.json",
        ],
        join(workspace, "packages/core"),
      );
    }

    for (const sourceManifest of packages) {
      const {
        publishConfig,
        dependencies,
        devDependencies,
        scripts,
        "x-cutroom-modified": changeNotice,
        ...manifest
      } = { "x-cutroom-modified": undefined, ...sourceManifest };
      const name = basename(manifest.name);
      const target = join(output, name, "package.json");
      const packageStage = join(stage, name, "package");
      const { access, registry, ...published } = {
        registry: undefined,
        ...publishConfig,
      };
      const runtimeManifest = {
        ...manifest,
        ...published,
        publishConfig: { access, registry },
        dependencies: Object.fromEntries(
          Object.entries(dependencies).map(([dependency, spec]) => [
            dependency,
            spec === "workspace:*"
              ? manifest.version
              : spec.replace("workspace:^", `^${manifest.version}`),
          ]),
        ),
      };
      if (updateManifests) {
        await mkdir(packageStage, { recursive: true });
      } else {
        const archive = join(stage, `${name}.tar`);
        run(
          [
            process.execPath,
            "pm",
            "pack",
            "--quiet",
            "--ignore-scripts",
            "--gzip-level",
            "0",
            "--filename",
            archive,
          ],
          join(workspace, "packages", name),
        );
        await new Bun.Archive(await Bun.file(archive).bytes()).extract(
          join(stage, name),
        );
        await cp(join(source, "LICENSE"), join(packageStage, "LICENSE"));
      }
      await Bun.write(
        join(packageStage, "package.json"),
        `${JSON.stringify(runtimeManifest, null, 2)}\n`,
      );
      const expected = Bun.file(join(packageStage, "package.json"));
      if (updateManifests) {
        await mkdir(dirname(target), { recursive: true });
        await Bun.write(target, expected);
      } else if ((await expected.text()) !== (await Bun.file(target).text())) {
        throw new Error(
          `${target} differs from the built manifest. Run bun run build:hyperframes --update-manifests.`,
        );
      }
      if (updateManifests) continue;
      const files = (await readdir(packageStage)).filter(
        (file) => file !== "package.json",
      );
      for (const file of files) {
        if (!generated.has(file))
          throw new Error(`Unexpected packaged file: ${name}/${file}`);
      }
      await mkdir(join(built, name), { recursive: true });
      for (const file of files)
        await rename(join(packageStage, file), join(built, name, file));
    }
    if (!id) return;

    await install(built, id);
    console.log("Built HyperFrames packages from vendored source.");
    await keepBuild(built, id).catch((error) =>
      console.warn("Could not keep this HyperFrames build for reuse:", error),
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

await build();
