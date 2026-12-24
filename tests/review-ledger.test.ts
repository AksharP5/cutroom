import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  acceptMembers,
  appendEdit,
  projectedMarks,
  memberId,
  members,
  pending,
} from "../src/server/projects/reviewLedger";
import type { Entry, Ledger } from "../src/server/projects/reviewLedger";

const signature = (...parts: unknown[]) =>
  `v3:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

test("accepting every agent ripple keeps the ledger the size of one edit, not of every edit", () => {
  const clips = Array.from({ length: 1000 }, (_, index) => `clip-${index}`);
  const ledger: Ledger = { targets: [], edits: [] };
  const sizes: number[] = [];
  for (let cycle = 0; cycle < 250; cycle++) {
    // An agent ripple moves every clip; the editor then accepts all of it.
    appendEdit(
      ledger,
      {
        historyId: `history-${cycle}`,
        label: "Ripple delete",
        at: new Date(cycle * 1000).toISOString(),
        by: "agent",
        agentName: "Agent",
        noteIds: [],
      },
      clips.map((clipId) => ({
        composition: "index.html",
        clipId,
        before: signature(cycle, clipId),
        after: signature(cycle + 1, clipId),
        accepted: false,
      })),
    );
    const selections = new Map<Entry, Set<number>>();
    for (const entry of ledger.edits)
      for (const member of members(ledger, entry))
        if (pending(member))
          selections.set(
            entry,
            (selections.get(entry) ?? new Set()).add(member.ordinal),
          );
    acceptMembers(ledger, selections);
    sizes.push(JSON.stringify(ledger).length);
  }
  expect(
    ledger.edits
      .flatMap((entry) => [...members(ledger, entry)])
      .filter(pending),
  ).toEqual([]);
  // One ripple's rows and baselines, plus the 200 settled rows kept for Changes.
  const settled = Math.max(...sizes.slice(0, 10));
  expect(sizes.at(-1)!).toBeLessThan(settled * 3);
  expect(Math.max(...sizes)).toBeLessThan(settled * 3);
});

test("the owner's edits store no baseline for review", () => {
  const ledger: Ledger = { targets: [], edits: [] };
  appendEdit(
    ledger,
    { label: "Ripple delete", at: "", by: "human", noteIds: [] },
    Array.from({ length: 1000 }, (_, index) => ({
      composition: "index.html",
      clipId: `clip-${index}`,
      accepted: true,
    })),
  );
  expect(ledger.edits[0]!.before).toBeUndefined();
  expect(ledger.targets.every((target) => !target.baselines.length)).toBe(true);
});

test("a pending cut outlives 200 later rows without losing the ripples that moved it", () => {
  const ledger: Ledger = { targets: [], edits: [] };
  const target = { composition: "index.html", clipId: "shot" };
  const edit = { label: "Cut", at: "", noteIds: [] };
  appendEdit(ledger, { ...edit, by: "agent", marks: [{ frame: 80 }] }, [
    { ...target, accepted: false },
  ]);
  appendEdit(
    ledger,
    { ...edit, by: "human", historyId: "head" },
    [{ ...target, accepted: true }],
    undefined,
    {
      composition: target.composition,
      ripples: [{ at: 0, change: -30 }],
      removed: [],
      splits: [],
    },
  );
  appendEdit(
    ledger,
    { ...edit, by: "human" },
    Array.from({ length: 201 }, (_, n) => ({
      ...target,
      clipId: `card-${n}`,
      accepted: true,
    })),
  );
  expect(ledger.edits.some((row) => row.historyId === "head")).toBe(false);
  expect(ledger.movements?.[0]?.historyId).toBe("head");
  expect(
    projectedMarks(ledger.edits, ledger.movements!).get(ledger.edits[0]!),
  ).toEqual([{ frame: 50 }]);
  acceptMembers(ledger, new Map([[ledger.edits[0]!, new Set([0])]]));
  expect(ledger.movements).toBeUndefined();
});

test("a mark follows only later ranges and disappears inside a later cut", () => {
  const ledger: Ledger = { targets: [], edits: [] };
  const add = (frames: number[], ripples: { at: number; change: number }[]) => {
    appendEdit(
      ledger,
      {
        by: "agent",
        label: "Cut",
        at: "",
        noteIds: [],
        marks: frames.map((frame) => ({ frame })),
      },
      [{ composition: "index.html", clipId: "video", accepted: false }],
      undefined,
      { composition: "index.html", ripples, removed: [], splits: [] },
    );
  };
  add([4, 5, 9, 10, 14, 15, 16, 20], []);
  add(
    [5, 8, 12],
    [
      { at: 15, change: -1 },
      { at: 5, change: -5 },
    ],
  );
  add(
    [4],
    [
      { at: 5, change: 3 },
      { at: 9, change: -2 },
    ],
  );
  const projected = projectedMarks(ledger.edits, ledger.movements!);
  const first = ledger.edits[0]!;
  const second = ledger.edits[1]!;
  expect(projected.get(first)?.map(({ frame }) => frame)).toEqual([
    4, 8, 10, 11, 15,
  ]);
  expect(projected.get(second)?.map(({ frame }) => frame)).toEqual([8, 9, 13]);
  expect(first.marks?.map(({ frame }) => frame)).toEqual([
    4, 5, 9, 10, 14, 15, 16, 20,
  ]);
});

test("a pending row keeps its id when compaction renumbers the clips before it", () => {
  const ledger: Ledger = { targets: [], edits: [] };
  const ripple = (by: "agent" | "human", prefix: string, accepted: boolean) =>
    appendEdit(
      ledger,
      { label: "Ripple delete", at: "", by, noteIds: [] },
      Array.from({ length: 1000 }, (_, index) => ({
        composition: "index.html",
        clipId: `${prefix}-${index}`,
        ...(by === "agent" && {
          before: signature(prefix, index),
          after: signature(prefix, index, "after"),
        }),
        accepted,
      })),
    );
  ripple("agent", "early", true);
  appendEdit(
    ledger,
    { label: "Set opacity", at: "", by: "agent", noteIds: [] },
    [
      {
        composition: "index.html",
        clipId: "title",
        before: signature("title"),
        after: signature("title", "after"),
        accepted: false,
      },
    ],
  );
  const waiting = () =>
    ledger.edits
      .flatMap((entry) => [...members(ledger, entry)])
      .filter(pending);
  const [before] = waiting();
  // Later direct edits push the early rows out, so their targets are dropped.
  for (const prefix of ["later-1", "later-2", "later-3"])
    ripple("human", prefix, true);
  const [after] = waiting();
  expect(after!.index).not.toBe(before!.index);
  expect(memberId(after!)).toBe(memberId(before!));
});

test("a clip a ripple only cut and a later edit in the same turn named stays marked", () => {
  const ledger: Ledger = { targets: [], edits: [] };
  const turn = (cut: string[] | undefined, clipIds: string[], step: number) =>
    appendEdit(
      ledger,
      {
        historyId: "turn",
        label: "Edit",
        at: "",
        by: "agent",
        agentName: "Agent",
        noteIds: [],
        cut,
      },
      clipIds.map((clipId) => ({
        composition: "index.html",
        clipId,
        before: signature(clipId),
        after: signature(clipId, step),
        accepted: false,
      })),
    );
  // The ripple cuts the bed, then the turn's next edit turns the bed down.
  turn(["bed"], ["shot", "bed"], 1);
  turn(undefined, ["bed"], 2);
  expect(ledger.edits.flatMap((entry) => entry.cut ?? [])).toEqual([]);
});
