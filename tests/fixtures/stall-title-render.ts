export {};

// Preloaded into the render worker, which passes its flags on to each title render it starts, so
// this runs there too. A title's render reports its browsers starting, then never progresses.
if (process.env.CUTROOM_TEST_STALL === "worker")
  process.env.CUTROOM_TEST_STALL = "title";
else if (process.env.CUTROOM_TEST_STALL === "title") {
  const stage = { code: "start_browsers", done: 0, total: 1 };
  console.log(
    `CUTROOM_RENDER:${JSON.stringify({ type: "progress", stage: "Starting browsers (0/1 ready)", stageProgress: stage })}`,
  );
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
