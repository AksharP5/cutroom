import { expect, test } from "bun:test";
import { responseBody } from "@hyperframes/core/failed-response";
import { createReadStream } from "node:fs";

test("a media request the browser cancels ends its file read without an uncaught error", async () => {
  const file = createReadStream(import.meta.path);
  const ended = new Promise<unknown>((resolve) => file.once("error", resolve));
  await responseBody(file).cancel(
    new DOMException("The connection was closed.", "AbortError"),
  );
  expect(await ended).toMatchObject({ name: "AbortError" });
  expect(file.destroyed).toBe(true);
});
