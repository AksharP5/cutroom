import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { MagnifyingGlass } from "@phosphor-icons/react";
import type { Marker, Fps } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { markerColor } from "../../timeline/MarkerEditor";
import { showSource } from "../source";
import { transport } from "../transport";

const rows = 8;

function seek(marker: Marker) {
  showSource(false);
  transport.seek(marker.frame);
}

export function MarkerList({
  markers,
  fps,
  visible,
}: {
  markers: readonly Marker[];
  fps: Fps;
  visible: boolean;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLOListElement>(null);
  const scroll = useRef(0);
  const [offset, setOffset] = useState(0);
  const ordered = useMemo(
    () => (visible ? markers.toSorted((a, b) => a.frame - b.frame) : []),
    [markers, visible],
  );
  const term = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      term
        ? ordered.filter(
            (marker) =>
              (marker.name || "Marker").toLowerCase().includes(term) ||
              marker.note.toLowerCase().includes(term) ||
              markerColor(marker.color)[1].toLowerCase().includes(term) ||
              formatTimecode(marker.frame, fps).includes(term),
          )
        : ordered,
    [ordered, term, fps],
  );

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = scroll.current;
  }, [visible]);

  if (!visible) return null;
  function find(next: string) {
    setQuery(next);
    setOffset(0);
    scroll.current = 0;
    if (list.current) list.current.scrollTop = 0;
  }

  // Keep a screen of rows on either side for smooth wheel and keyboard scrolling.
  const start = Math.max(0, Math.min(offset, matches.length - rows) - rows);
  const end = Math.min(matches.length, start + 3 * rows);
  return (
    <section
      className="inspector-section"
      onKeyDown={(event) => {
        if (
          event.nativeEvent.isComposing ||
          event.shiftKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
          !(event.target instanceof HTMLElement)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const row = event.target.closest("li");
        const next =
          event.key === "ArrowDown"
            ? row
              ? row.nextElementSibling
              : list.current?.children[offset - start]
            : row?.previousElementSibling;
        if (next) next.querySelector("button")?.focus();
        else if (event.key === "ArrowUp")
          event.currentTarget.querySelector("input")?.focus();
      }}
    >
      <h3>
        Markers{" "}
        <span className="inspector-count" aria-live="polite">
          {term ? `${matches.length} of ${markers.length}` : markers.length}
        </span>
      </h3>
      {(markers.length > rows || query) && (
        <div className="media-search">
          <MagnifyingGlass aria-hidden />
          <input
            type="search"
            aria-label="Search markers"
            placeholder="Search markers"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => find(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (query) find("");
                else event.currentTarget.blur();
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (matches[0]) seek(matches[0]);
              }
            }}
          />
        </div>
      )}
      <ol
        className="inspector-markers inspector-cues"
        aria-label="Markers"
        ref={list}
        style={{
          "--marker-rows": Math.min(rows, markers.length),
          "--marker-before": start,
          "--marker-after": matches.length - end,
        }}
        onScroll={({ currentTarget }) => {
          const { scrollTop, scrollHeight } = currentTarget;
          scroll.current = scrollTop;
          if (scrollHeight)
            setOffset(Math.floor((scrollTop * matches.length) / scrollHeight));
        }}
      >
        {!matches.length && (
          <li className="inspector-empty">No matching markers</li>
        )}
        {matches.slice(start, end).map((marker, i) => (
          <li
            key={marker.id}
            aria-posinset={start + i + 1}
            aria-setsize={matches.length}
          >
            <button
              type="button"
              data-color={marker.color}
              title={
                [marker.name, marker.note].filter(Boolean).join("\n") ||
                undefined
              }
              onClick={() => seek(marker)}
            >
              <span>
                {marker.name || "Marker"}
                {term && marker.note.toLowerCase().includes(term) && (
                  <span className="inspector-cue-note"> · {marker.note}</span>
                )}
              </span>
              <time>
                <TimecodeText timecode={formatTimecode(marker.frame, fps)} />
              </time>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
