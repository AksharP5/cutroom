import { expect, test } from "bun:test";
import {
  queueHistoryStep,
  queueNoteChange,
  trackNoteCapture,
  waitForNoteCaptures,
} from "../src/client/edit/noteStore";

test("chat waits for every capture in its own project and a failed capture releases the wait", async () => {
  const project = crypto.randomUUID();
  const otherProject = crypto.randomUUID();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  trackNoteCapture(project, first.promise);
  trackNoteCapture(project, second.promise);
  trackNoteCapture(otherProject, other.promise);
  let finished = false;
  const waiting = waitForNoteCaptures(project).then(() => {
    finished = true;
  });
  try {
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    second.reject(new Error("Capture failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(true);
    await waiting;
  } finally {
    first.resolve();
    second.resolve();
    other.resolve();
  }
});

test("a capture timeout lets chat continue without forgetting a capture still running", async () => {
  const project = crypto.randomUUID();
  const capture = Promise.withResolvers<void>();
  trackNoteCapture(project, capture.promise);
  await waitForNoteCaptures(project, 1);
  let finished = false;
  const waiting = waitForNoteCaptures(project).then(() => {
    finished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(finished).toBe(false);
  capture.resolve();
  await waiting;
  expect(finished).toBe(true);
});

test("a failed save reaches its caller, allows the next note, and never holds another project", async () => {
  const project = crypto.randomUUID();
  const otherProject = crypto.randomUUID();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const first = queueNoteChange(project, async () => {
    calls.push("first");
    await held;
    throw new Error("Not saved");
  });
  const next = queueNoteChange(project, async () => {
    calls.push("next");
    return "next-id";
  });
  const other = queueNoteChange(otherProject, async () => {
    calls.push("other");
    return "other-id";
  });
  expect(await other).toBe("other-id");
  expect(calls).toEqual(["first", "other"]);
  release();
  await expect(first).rejects.toThrow("Not saved");
  expect(await next).toBe("next-id");
  expect(calls).toEqual(["first", "other", "next"]);
});

test("history waits for a pending note post and the next note waits for history", async () => {
  const project = crypto.randomUUID();
  const posted = Promise.withResolvers<void>();
  const undone = Promise.withResolvers<void>();
  const calls: string[] = [];
  const save = queueNoteChange(project, async () => {
    calls.push("save");
    await posted.promise;
  });
  const undo = queueNoteChange(project, async () => {
    calls.push("undo");
    await undone.promise;
  });
  const next = queueNoteChange(project, async () => {
    calls.push("next note");
  });
  try {
    await Promise.resolve();
    expect(calls).toEqual(["save"]);
    posted.resolve();
    await save;
    await Promise.resolve();
    expect(calls).toEqual(["save", "undo"]);
    undone.resolve();
    await Promise.all([undo, next]);
    expect(calls).toEqual(["save", "undo", "next note"]);
  } finally {
    posted.resolve();
    undone.resolve();
  }
});

test("a history step joins at its keypress, runs after a pending note post and holds the next note", async () => {
  const project = crypto.randomUUID();
  const posted = Promise.withResolvers<void>();
  const undone = Promise.withResolvers<void>();
  const calls: string[] = [];
  const save = queueNoteChange(project, async () => {
    calls.push("save");
    await posted.promise;
  });
  const undo = queueHistoryStep(project, async (noteChanges) => {
    calls.push("undo joins");
    await noteChanges;
    calls.push("undo runs");
    await undone.promise;
  });
  const next = queueNoteChange(project, async () => {
    calls.push("next note");
  });
  try {
    await new Promise((resolve) => setTimeout(resolve));
    // An edit pressed now joins behind the Undo, so it cannot run before it.
    expect(calls).toEqual(["undo joins", "save"]);
    posted.resolve();
    await save;
    await new Promise((resolve) => setTimeout(resolve));
    expect(calls).toEqual(["undo joins", "save", "undo runs"]);
    undone.resolve();
    await Promise.all([undo, next]);
    expect(calls).toEqual(["undo joins", "save", "undo runs", "next note"]);
  } finally {
    posted.resolve();
    undone.resolve();
  }
});

test("a history step joins the timeline queue without waiting for the step before it", async () => {
  const project = crypto.randomUUID();
  const first = Promise.withResolvers<void>();
  const joined: string[] = [];
  const undo = queueHistoryStep(project, async () => {
    joined.push("first");
    await first.promise;
  });
  const again = queueHistoryStep(project, async () => {
    joined.push("second");
  });
  expect(joined).toEqual(["first", "second"]);
  first.resolve();
  await Promise.all([undo, again]);
});
