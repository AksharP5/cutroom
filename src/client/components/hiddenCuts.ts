import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import type { TranscriptView } from "../../shared/project";

type Word = TranscriptView["words"][number];

// A replacement transcript can reuse the earlier word IDs.
const keyOf = ({ id, start, end }: Word) => JSON.stringify([id, start, end]);

const keys = z.array(z.string());
const empty = new Set<string>();
let database: Promise<IDBDatabase> | undefined;

function legacy(key: string) {
  try {
    const saved = localStorage.getItem(key);
    if (saved) return new Set(keys.parse(JSON.parse(saved)));
  } catch {
    // Ignore an unreadable view preference.
  }
  return new Set<string>();
}

// Other windows can edit the same transcript between Hide and Show. Read
// the latest list and apply only the selected words in one transaction.
async function passages(key: string, update?: (words: Set<string>) => void) {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("cutroom.hiddenCuts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("passages");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const db = await database.catch(() => null);
  if (!db) {
    const saved = legacy(key);
    if (update) {
      update(saved);
      localStorage.setItem(key, JSON.stringify([...saved]));
    }
    return saved;
  }
  return new Promise<Set<string>>((resolve, reject) => {
    const transaction = db.transaction(
      "passages",
      update ? "readwrite" : "readonly",
    );
    const store = transaction.objectStore("passages");
    const request = store.get(key);
    let saved: Set<string>;
    request.onsuccess = () => {
      const current = keys.safeParse(request.result);
      saved = current.success ? new Set(current.data) : legacy(key);
      if (!update) return;
      update(saved);
      // An empty list also supersedes any hidden words from an older build.
      store.put([...saved], key);
    };
    transaction.oncomplete = () => resolve(saved);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function useHiddenCuts(
  projectId: string,
  active: TranscriptView | undefined,
) {
  const key = active ? `cutroom.hiddenCuts:${projectId}:${active.id}` : "";
  const [preference, setPreference] = useState<{
    key: string;
    saved: Set<string>;
  }>();
  useEffect(() => {
    setPreference(undefined);
    if (!key) return;
    let current = true;
    void passages(key)
      .catch(() => legacy(key))
      .then((saved) => {
        if (current) setPreference({ key, saved });
      });
    return () => {
      current = false;
    };
  }, [key]);
  const ready = !key || preference?.key === key;
  const saved = preference?.key === key ? preference.saved : empty;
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
  function change(
    action: "hide" | "show",
    ids: ReadonlySet<string> | readonly string[],
  ) {
    const apply = (items: Set<string>) => {
      for (const id of ids) {
        items.delete(id);
        if (action === "hide") items.add(id);
      }
      return items;
    };
    setPreference({ key, saved: apply(new Set(saved)) });
    void passages(key, apply).catch(() => {
      // The current view still works without persistent browser storage.
    });
  }
  return {
    ...hidden,
    ready,
    hide(words: readonly Word[]) {
      change("hide", words.filter((word) => word.cut).map(keyOf));
    },
    show(run?: readonly Word[]) {
      change("show", run ? run.map(keyOf) : saved);
    },
  };
}
