import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("export opens a file whose accents the disk spells another way, within the project only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-accents-"));
  const project = join(dir, "project");
  const onDisk = (name: string) => join(project, name.normalize("NFD"));
  try {
    await mkdir(project);
    await writeFile(join(project, "index.html"), "<main></main>");
    await writeFile(join(dir, "outside.txt"), "outside");
    await writeFile(onDisk("Café.txt"), "still");
    await symlink(join(dir, "outside.txt"), onDisk("Lié.txt"));
    const script = join(dir, "serve.mjs");
    await writeFile(
      script,
      `import { registerRenderIsolation } from ${JSON.stringify(join(import.meta.dir, "../src/server/hyperframes/renderIsolation.ts"))};
const [projectDir, ...names] = process.argv.slice(2);
registerRenderIsolation({ dir: projectDir });
const { createFileServer } = await import(${JSON.stringify(import.meta.resolve("@hyperframes/producer"))});
const server = await createFileServer({ projectDir, port: 0, fps: { num: 30, den: 1 } });
const answers = [];
for (const name of names) {
  const response = await fetch(server.url + "/" + encodeURIComponent(name));
  answers.push([response.status, await response.text()]);
}
server.close();
console.log(JSON.stringify(answers));
`,
    );
    const names = ["Café.txt", "Lié.txt", "Thé.txt"];
    const child = Bun.spawn(
      ["node", "--experimental-strip-types", script, project].concat(
        names.map((name) => name.normalize("NFC")),
      ),
      { cwd: import.meta.dir, stdout: "pipe", stderr: "ignore" },
    );
    const lines = (await new Response(child.stdout).text()).trim().split("\n");
    await child.exited;
    expect(JSON.parse(lines.at(-1)!)).toEqual([
      [200, "still"],
      [403, "Links outside the project cannot be accessed."],
      [404, "Not found"],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
