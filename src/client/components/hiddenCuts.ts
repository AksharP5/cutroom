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
    const runs: Word[][] = [];
    let run: Word[] | undefined;
    if (active && saved.size)
      for (const word of active.words) {
        if (!word.cut || !saved.has(keyOf(word))) {
          run = undefined;
          continue;
        }
        if (!run) runs.push((run = []));
        run.push(word);
        ids.add(word.id);
      }
    return { ids, runs };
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
      for (const word of words) if (word.cut) next.add(keyOf(word));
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
