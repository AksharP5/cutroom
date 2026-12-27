import { useMemo, useState } from "react";
import { z } from "zod";
import type { TranscriptView } from "../../shared/project";

type Word = TranscriptView["words"][number];

// A replacement transcript can reuse the earlier word IDs.
const keyOf = ({ id, start, end }: Word) => JSON.stringify([id, start, end]);

function read(key: string) {
  try {
    const saved = localStorage.getItem(key);
    if (saved) return new Set(z.array(z.string()).parse(JSON.parse(saved)));
  } catch {
    // Ignore an unreadable view preference.
  }
  return new Set<string>();
}

export function useHiddenCuts(
  projectId: string,
  active: TranscriptView | undefined,
) {
  const key = active ? `cutroom.hiddenCuts:${projectId}:${active.id}` : "";
  const [preference, setPreference] = useState(() => ({
    key,
    saved: read(key),
  }));
  if (key !== preference.key) setPreference({ key, saved: read(key) });
  const { saved } = preference;
  const hidden = useMemo(() => {
    const ids = new Set<string>();
    // The saved Set preserves hide order, even after a reload. An adjacent hide moves
    // the whole passage up, without reversing the words within it.
    const order = new Map([...saved].map((key, index) => [key, index]));
    const runs: { words: Word[]; latest: number }[] = [];
    let run: (typeof runs)[number] | undefined;
    if (active && saved.size)
      for (const word of active.words) {
        const at = word.cut ? order.get(keyOf(word)) : undefined;
        if (at === undefined) {
          run = undefined;
          continue;
        }
        if (!run) {
          run = { words: [], latest: at };
          runs.push(run);
        }
        run.words.push(word);
        run.latest = Math.max(run.latest, at);
        ids.add(word.id);
      }
    runs.sort((a, b) => b.latest - a.latest);
    return { ids, runs: runs.map(({ words }) => words) };
  }, [active, saved]);
  function save(next: Set<string>) {
    setPreference({ key, saved: next });
    try {
      if (next.size) localStorage.setItem(key, JSON.stringify([...next]));
      else localStorage.removeItem(key);
    } catch {
      // The current view still works without persistent browser storage.
    }
  }
  return {
    ...hidden,
    hide(words: readonly Word[]) {
      const next = new Set(saved);
      for (const word of words) {
        if (!word.cut) continue;
        const id = keyOf(word);
        next.delete(id);
        next.add(id);
      }
      save(next);
    },
    show(run?: readonly Word[]) {
      if (!run) return save(new Set());
      const next = new Set(saved);
      for (const word of run) next.delete(keyOf(word));
      save(next);
    },
  };
}
