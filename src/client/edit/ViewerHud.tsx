import { memo, useLayoutEffect, useRef } from "react";
import { Play, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { followTransportHud, HUD_HOLD_MS } from "./hud";
import type { Transport } from "./transport";
import "./viewer-hud.css";

export const ViewerHud = memo(function ViewerHud({
  player,
}: {
  player: Transport;
}) {
  const hud = useRef<HTMLDivElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const unit = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const badge = hud.current;
    const number = value.current;
    const suffix = unit.current;
    if (!badge || !number || !suffix) return;
    let expires: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      if (!badge.hasAttribute("data-visible")) return;
      delete badge.dataset.visible;
      badge.setAttribute("aria-hidden", "true");
    };
    const unsubscribe = followTransportHud(player, (reading) => {
      clearTimeout(expires);
      if (!reading) return hide();

      const slow = reading.kind === "shuttle" && reading.speed === 0.5;
      const { icon, text, symbol } =
        reading.kind === "volume"
          ? {
              icon: reading.muted ? "muted" : "speaker",
              text: reading.muted ? "0" : "100",
              symbol: "%",
            }
          : {
              icon: slow ? "play" : "shuttle",
              text: String(reading.speed),
              symbol: "×",
            };
      if (badge.dataset.icon !== icon) badge.dataset.icon = icon;
      badge.toggleAttribute(
        "data-reverse",
        reading.kind === "shuttle" && reading.dir === "reverse",
      );
      if (number.textContent !== text) number.textContent = text;
      if (suffix.textContent !== symbol) suffix.textContent = symbol;
      if (!badge.hasAttribute("data-visible")) {
        badge.dataset.visible = "";
        badge.removeAttribute("aria-hidden");
      }
      if (!slow) expires = setTimeout(hide, HUD_HOLD_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(expires);
    };
  }, [player]);

  return (
    <div ref={hud} className="viewer-hud" role="status" aria-hidden="true">
      <span className="viewer-hud-glyph" aria-hidden="true">
        <Play data-icon="shuttle" weight="fill" />
        <Play
          data-icon="shuttle"
          className="viewer-hud-glyph-second"
          weight="fill"
        />
        <Play data-icon="play" weight="fill" />
        <SpeakerHigh data-icon="speaker" weight="fill" />
        <SpeakerSlash data-icon="muted" weight="fill" />
      </span>
      <span>
        <span ref={value} />
        <span ref={unit} className="viewer-hud-unit" />
      </span>
    </div>
  );
});
