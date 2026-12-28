import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";
import { MagnifyingGlass, Shapes } from "@phosphor-icons/react";
import { z } from "zod";
import {
  COMPONENT_SECONDS,
  LIBRARY_CATEGORIES,
  libraryTitle,
  librarySearch,
} from "../../shared/library";
import type { LibraryCategory, LibraryItem } from "../../shared/library";
import { subscribeProjectEvents } from "../api";
import {
  librarySource,
  loadLibrary,
  loadUsedLibrary,
  placeLibraryAtPlayhead,
  useLibrary,
} from "../edit/library";
import { openSource as showSource, useSource } from "../edit/source";
import { useTimeline } from "../edit/timeline";
import { durationLabel, listStep } from "../home";
import { focusByKeyboard, reachedByKeyboard } from "../keymap";
import { MEDIA_DRAG_TYPE, setMediaDrag } from "../timeline/mediaDrag";
import { openContextMenu } from "./ContextMenu";
import { SelectMenu } from "./SelectMenu";

const ROWS_PER_GROUP = 32;
const INITIAL_ROWS = 64;
type Filter = "all" | LibraryCategory | "project";
const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  ...LIBRARY_CATEGORIES.map(({ id, label }) => ({ value: id, label })),
  { value: "project", label: "In this project" },
];

const savedOn = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** Why an offline list cannot add an item it has not downloaded yet. */
export const offlineReason = (savedAt: string) =>
  `Showing the list saved on ${savedOn(savedAt)}. Items you haven't opened yet can't be added.`;

export function focusLibraryRow(element: HTMLElement | null | undefined) {
  focusByKeyboard(element);
  element?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * One observer for the whole list tells each row when it first comes into view, so opening 448
 * rows sets up one observer instead of one per row. A search with no matches removes the list, so
 * the next one gets an observer of its own.
 */
function posterObserver(list: RefObject<HTMLUListElement | null>) {
  const waiting = new Map<Element, () => void>();
  let observer: IntersectionObserver | null = null;
  return {
    observe(element: Element, seen: () => void) {
      if (!observer || observer.root !== list.current) {
        observer?.disconnect();
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              waiting.get(entry.target)?.();
              waiting.delete(entry.target);
              observer?.unobserve(entry.target);
            }
          },
          { root: list.current },
        );
      }
      waiting.set(element, seen);
      observer.observe(element);
      return () => {
        waiting.delete(element);
        observer?.unobserve(element);
      };
    },
    dispose() {
      observer?.disconnect();
      waiting.clear();
    },
  };
}
type Posters = ReturnType<typeof posterObserver>;

/** One item: its poster once the row has been on screen, its title, and a block's length. */
const LibraryRow = memo(function LibraryRow({
  item,
  open,
  otherSize,
  disabled,
  used,
  adding,
  tabbable,
  posters,
  onFocus,
}: {
  item: LibraryItem;
  open: boolean;
  otherSize: LibraryItem["dimensions"];
  disabled: string | undefined;
  used: boolean;
  adding: boolean;
  tabbable: boolean;
  posters: Posters;
  onFocus(name: string): void;
}) {
  const row = useRef<HTMLDivElement>(null);
  // Posters load only for rows that have been in the list's view.
  const [seen, setSeen] = useState(false);
  // A poster the registry no longer serves falls back to the glyph of an item without one.
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const element = row.current;
    if (!element || seen || !item.hasPoster) return;
    return posters.observe(element, () => setSeen(true));
  }, [seen, item.hasPoster, posters]);
  const title = libraryTitle(item.title);
  const tooltip = otherSize
    ? `${title} · ${otherSize.width} x ${otherSize.height}`
    : title;
  const placeable = !disabled && !adding;
  // The source viewer needs a timeline: its playhead counts the timeline's frames.
  const openSource = () => {
    if (disabled || !useTimeline.getState().view) return;
    showSource(librarySource(item));
    // The transport keys go to the source now, not to moving through the list.
    row.current?.blur();
  };
  return (
    <div
      role="listitem"
      ref={row}
      className="media-row"
      aria-label={title}
      aria-disabled={disabled ? true : undefined}
      title={disabled ?? tooltip}
      data-kind="composition"
      data-name={item.name}
      data-used={used || undefined}
      aria-current={open || undefined}
      tabIndex={tabbable ? 0 : -1}
      draggable={placeable}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocus(item.name);
      }}
      onDragStart={(event) => {
        if (!placeable) return event.preventDefault();
        event.dataTransfer.setData(MEDIA_DRAG_TYPE, item.name);
        event.dataTransfer.effectAllowed = "copy";
        setMediaDrag({
          kind: "composition",
          path: `compositions/${item.name}.html`,
          seconds: item.duration ?? COMPONENT_SECONDS,
          hasAudio: false,
          library: item,
        });
      }}
      onDragEnd={() => setMediaDrag(null)}
      onClick={openSource}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) {
          event.preventDefault();
          openSource();
        }
      }}
      onContextMenu={(event) => {
        const unplaceable = !placeable || !useTimeline.getState().view;
        openContextMenu(
          event,
          title,
          [
            {
              label: "Open in source viewer",
              disabled: !!disabled || !useTimeline.getState().view,
              run: openSource,
            },
            "separator",
            {
              label: "Place on top",
              disabled: unplaceable,
              run: () => void placeLibraryAtPlayhead(item, "top"),
            },
            {
              label: "Insert at playhead",
              disabled: unplaceable,
              run: () => void placeLibraryAtPlayhead(item, "insert"),
            },
            {
              label: "Overwrite at playhead",
              disabled: unplaceable,
              run: () => void placeLibraryAtPlayhead(item, "overwrite"),
            },
            "separator",
            {
              label: "Copy name",
              run: () => void navigator.clipboard.writeText(item.name),
            },
          ],
          event.currentTarget,
        );
      }}
    >
      <span className="media-thumb library-thumb" aria-hidden="true">
        {(!item.hasPoster || broken) && <Shapes size={14} />}
        {seen && !broken && (
          <img
            onError={() => setBroken(true)}
            src={`/api/cutroom/library/posters/${encodeURIComponent(item.name)}`}
            alt=""
            draggable={false}
          />
        )}
      </span>
      <span className="media-name">{title}</span>
      {adding ? (
        <span className="library-status">Adding</span>
      ) : (
        <>
          {item.category === "demos" && (
            <span className="library-status">Demo</span>
          )}
          {item.duration !== undefined && (
            <span className="media-duration mono">
              {durationLabel(item.duration)}
            </span>
          )}
        </>
      )}
    </div>
  );
});

/**
 * The HyperFrames library beside Media. It reads nothing until it is first shown, and while
 * hidden it runs no timers and makes no requests.
 */
export function LibraryList({
  projectId,
  hidden,
  search,
  focusRequest,
}: {
  projectId: string;
  hidden: boolean;
  search: RefObject<HTMLInputElement | null>;
  /** Changes each time the panel key asks for the list. */
  focusRequest: number;
}) {
  const openName = useSource((state) => state.file?.library?.name);
  const width = useTimeline((state) => state.view?.size?.width);
  const height = useTimeline((state) => state.view?.size?.height);
  const status = useLibrary((state) => state.status);
  const catalog = useLibrary((state) => state.catalog);
  const adding = useLibrary((state) => state.adding);
  const used = useLibrary((state) =>
    state.used.projectId === projectId && state.used.names.size
      ? state.used.names
      : null,
  );
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [focused, setFocused] = useState<string>();
  const list = useRef<HTMLUListElement>(null);
  const posters = useMemo(() => posterObserver(list), []);
  useEffect(() => () => posters.dispose(), [posters]);

  useEffect(() => {
    if (hidden) return;
    loadLibrary();
    let reading: AbortController | undefined;
    const refreshUsed = () => {
      reading?.abort();
      reading = new AbortController();
      loadUsedLibrary(projectId, reading.signal);
    };
    refreshUsed();
    // Undo, redo and agents change which items the project has; cutroom.json records them.
    const stop = subscribeProjectEvents(projectId, "message", (event) => {
      const changed = z
        .object({ changed: z.string() })
        .safeParse(JSON.parse(event.data)).data?.changed;
      if (changed === "cutroom.json") refreshUsed();
    });
    const stopReconnected = subscribeProjectEvents(
      projectId,
      "reconnected",
      refreshUsed,
    );
    return () => {
      reading?.abort();
      stop();
      stopReconnected();
    };
  }, [hidden, projectId]);

  const groups = useMemo(() => {
    if (!catalog) return [];
    const needle = query.trim();
    const matches = librarySearch(needle);
    const visible = (item: LibraryItem) => {
      // Too new or deprecated items show only to a search for their exact name.
      if (item.hidden && needle !== item.name) return false;
      if (
        filter === "project"
          ? !used?.has(item.name)
          : filter !== "all" && item.category !== filter
      )
        return false;
      return matches(item);
    };
    const groups = [];
    let count = 0;
    for (let start = 0; start < catalog.items.length; start += ROWS_PER_GROUP) {
      const rows = catalog.items
        .slice(start, start + ROWS_PER_GROUP)
        .filter(visible);
      if (!rows.length) continue;
      groups.push({ start, rows, initial: count < INITIAL_ROWS });
      count += rows.length;
    }
    return groups;
  }, [catalog, query, filter, used]);

  // Fill a 4K display and reserve the remaining height from the first paint.
  // Focus and search need the entire list immediately, including Home and End.
  const ready = useDeferredValue(!!catalog, false);
  const [scrolled, setScrolled] = useState(false);
  const pending =
    !ready &&
    !scrolled &&
    !focused &&
    !query &&
    filter === "all" &&
    !focusRequest &&
    groups.at(-1)?.initial === false;

  // The panel key lands on the list's current row, or the search, once they are drawn.
  const focusHandled = useRef(0);
  useEffect(() => {
    if (hidden || !catalog || focusRequest === focusHandled.current) return;
    focusHandled.current = focusRequest;
    focusLibraryRow(
      list.current?.querySelector<HTMLElement>('.media-row[tabindex="0"]') ??
        search.current,
    );
  }, [hidden, catalog, focusRequest, search]);

  const offline = catalog?.offline ? offlineReason(catalog.savedAt) : null;
  const tabbable = groups.some(({ rows }) =>
    rows.some((item) => item.name === focused),
  )
    ? focused
    : groups[0]?.rows[0]?.name;

  if (status === "unreachable")
    return (
      <div className="library-message" hidden={hidden}>
        <span>Can't reach the HyperFrames library.</span>
        <button className="text-button" onClick={() => loadLibrary(true)}>
          Try again
        </button>
      </div>
    );
  if (!catalog)
    return (
      <div className="library-message" role="status" hidden={hidden}>
        Loading library
      </div>
    );
  return (
    <div className="library-body" hidden={hidden}>
      <div className="library-filter">
        <div className="media-search">
          <MagnifyingGlass aria-hidden />
          <input
            ref={search}
            type="search"
            aria-label="Search library"
            placeholder="Search library"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
              if (event.key === "ArrowDown") {
                const first =
                  list.current?.querySelector<HTMLElement>(".media-row");
                if (!first) return;
                event.preventDefault();
                focusLibraryRow(first);
              }
            }}
          />
        </div>
        <SelectMenu<Filter>
          label="Category"
          value={filter}
          options={FILTERS}
          onChange={setFilter}
        />
      </div>
      {groups.length === 0 ? (
        <div className="media-empty" role="status">
          No matches
        </div>
      ) : (
        <ul
          className="media-list"
          aria-label="Library"
          aria-busy={pending}
          onScroll={
            pending ? () => flushSync(() => setScrolled(true)) : undefined
          }
          ref={list}
          onKeyDown={(event) => {
            if (
              !(event.target instanceof HTMLElement) ||
              !event.target.matches(".media-row") ||
              !reachedByKeyboard(event.target) ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey
            )
              return;
            const rows = [
              ...event.currentTarget.querySelectorAll<HTMLElement>(
                ".media-row",
              ),
            ];
            const next = listStep(
              event.key,
              rows.indexOf(event.target),
              rows.length,
            );
            if (next === null) return;
            event.preventDefault();
            focusLibraryRow(rows[next]);
          }}
        >
          {groups.map(({ start, rows, initial }) => (
            <li
              key={start}
              role="presentation"
              className="library-group"
              style={{ height: `calc(${rows.length} * var(--size-media-row))` }}
            >
              {(!pending || initial ? rows : []).map((item) => (
                <LibraryRow
                  key={item.name}
                  item={item}
                  open={openName === item.name}
                  otherSize={
                    width !== undefined &&
                    item.dimensions &&
                    (item.dimensions.width !== width ||
                      item.dimensions.height !== height)
                      ? item.dimensions
                      : undefined
                  }
                  disabled={
                    item.disabled ??
                    (offline && !item.cached ? offline : undefined)
                  }
                  used={used?.has(item.name) ?? false}
                  adding={adding.has(item.name)}
                  tabbable={item.name === tabbable}
                  posters={posters}
                  onFocus={setFocused}
                />
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
