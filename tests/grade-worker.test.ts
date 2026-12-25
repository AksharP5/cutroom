import { expect, test } from "bun:test";
import type {
  GradeReply,
  GradeRequest,
} from "../src/client/pipeline/gradeWorker";

test("a look whose file failed to load once is read again", async () => {
  let down = true;
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      down
        ? new Response("Restarting", { status: 503 })
        : new Response(
            "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n",
          ),
  });
  const worker = new Worker(
    new URL("../src/client/pipeline/gradeWorker.ts", import.meta.url),
  );
  const ask = (key: number) =>
    new Promise<GradeReply>((resolve) => {
      worker.onmessage = ({ data }: MessageEvent<GradeReply>) => resolve(data);
      worker.postMessage({
        key,
        grade: { lut: { src: "look.cube", intensity: 1 } },
        size: 2,
        lutUrl: `${server.url}look.cube`,
      } satisfies GradeRequest);
    });
  try {
    expect(await ask(1)).toEqual({
      key: 1,
      error: "The clip's look LUT could not be read.",
    });
    down = false;
    expect(await ask(2)).toHaveProperty("data");
  } finally {
    worker.terminate();
    await server.stop(true);
  }
});
