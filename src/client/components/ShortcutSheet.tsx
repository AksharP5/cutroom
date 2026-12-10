import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { canRun, keymap, keymapAreas, runAction } from "../keymap";
import type { Action, Binding } from "../keymap";
import { Modal } from "./Modal";
import "./shortcuts.css";

/** A run of keys is shown by its ends, as one entry. */
function shownKeys(action: Action) {
  const binding: Binding = keymap[action];
  return binding.series
    ? [`${binding.keys[0]} to ${binding.keys.at(-1)}`]
    : binding.keys;
}

/**
 * Every shortcut in the keymap, by area, with a search over names and keys. An action something on
 * screen handles also runs from here, on the panel that had focus before the sheet opened.
 */
export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Action | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  // The dialog opens in the modal's effect, which runs before this one.
  useEffect(() => search.current?.focus(), []);
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const areas = keymapAreas()
    .map(({ area, actions }) => ({
      area,
      actions: actions.filter((action) => {
        const { label, keys } = keymap[action];
        const text = `${area} ${label} ${keys.join(" ")}`.toLocaleLowerCase();
        return words.every((word) => text.includes(word));
      }),
    }))
    .filter(({ actions }) => actions.length);
  const runnable = areas.flatMap(({ actions }) => actions.filter(canRun));
  const highlighted =
    picked && runnable.includes(picked) ? picked : runnable[0];
  const optionId = (action: Action) => `${id}-${action}`;
  useEffect(() => {
    if (highlighted)
      list.current
        ?.querySelector(`[id="${optionId(highlighted)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  });

  /** Closes the sheet first, so focus is back where the action expects it. */
  const run = (action: Action) => {
    flushSync(onClose);
    runAction(action);
  };

  return (
    <Modal title={keymap.resolveCustomizedActions.label} onClose={onClose}>
      <div className="shortcuts">
        <input
          ref={search}
          type="text"
          role="searchbox"
          aria-label="Search shortcuts"
          aria-controls={id}
          aria-activedescendant={highlighted && optionId(highlighted)}
          placeholder="Search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(null);
          }}
          onKeyDown={(event) => {
            // Safari reports the key that ends a composition as 229 without isComposing.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              if (!highlighted) return;
              event.preventDefault();
              run(highlighted);
              return;
            }
            const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (!step || !highlighted) return;
            event.preventDefault();
            const next = runnable[runnable.indexOf(highlighted) + step];
            if (next) setPicked(next);
          }}
        />
        <div className="shortcut-scroll">
          <div
            ref={list}
            id={id}
            role="listbox"
            aria-label={keymap.resolveCustomizedActions.label}
            className="shortcut-areas"
          >
            {areas.map(({ area, actions }) => (
              <section key={area} role="group" aria-label={area}>
                <h3>{area}</h3>
                {actions.map((action) => {
                  const enabled = runnable.includes(action);
                  return (
                    <div
                      key={action}
                      id={optionId(action)}
                      role="option"
                      aria-selected={action === highlighted}
                      aria-disabled={!enabled}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={enabled ? () => run(action) : undefined}
                    >
                      <span>{keymap[action].label}</span>
                      <span className="shortcut-keys">
                        {shownKeys(action).map((key) => (
                          <kbd key={key}>{key}</kbd>
                        ))}
                      </span>
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
          {!areas.length && <p>No shortcut matches.</p>}
        </div>
      </div>
    </Modal>
  );
}
