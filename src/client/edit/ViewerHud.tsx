import { memo, useLayoutEffect, useRef } from "react";
import { Play, Record, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { followTransportHud } from "./hud";
import type { HudReading } from "./hud";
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
    return followTransportHud(player, (reading) => {
      if (!reading) {
        delete badge.dataset.visible;
        badge.setAttribute("aria-hidden", "true");
        return;
      }

      const isRefusal = reading.kind === "refusal";
      if (isRefusal || reading.kind === "record")
        badge.removeAttribute("aria-hidden");
      else badge.setAttribute("aria-hidden", "true");

      const { icon, text, symbol } = hudContent(reading);
      if (badge.dataset.icon !== icon) badge.dataset.icon = icon;
      badge.toggleAttribute(
        "data-confirmation",
        reading.kind === "confirmation",
      );
      badge.toggleAttribute("data-refusal", isRefusal);
      badge.toggleAttribute(
        "data-reverse",
        (reading.kind === "shuttle" || reading.kind === "hold") &&
          reading.dir === "reverse",
      );
      badge.toggleAttribute("data-hold", reading.kind === "hold");
      if (number.textContent !== text) number.textContent = text;
      if (suffix.textContent !== symbol) suffix.textContent = symbol;
      if (!badge.hasAttribute("data-visible")) badge.dataset.visible = "";
    });
  }, [player]);

  return (
    <div
      ref={hud}
      className="viewer-hud"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-hidden="true"
    >
      <span className="viewer-hud-glyph">
        <Play data-icon="shuttle" weight="fill" />
        <Play
          data-icon="shuttle"
          className="viewer-hud-glyph-second"
          weight="fill"
        />
        <Play data-icon="play" weight="fill" />
        <Record data-icon="record" weight="fill" />
        <SpeakerHigh data-icon="speaker" weight="fill" />
        <SpeakerSlash data-icon="muted" weight="fill" />
      </span>
      <span>
        <span ref={value} />
        <span ref={unit} className="viewer-hud-unit" />
      </span>
      <span className="viewer-hud-hold">hold</span>
    </div>
  );
});

function hudContent(reading: HudReading) {
  switch (reading.kind) {
    case "volume": {
      const level = reading.muted ? 0 : Math.round(reading.volume * 100);
      return {
        icon: level === 0 ? "muted" : "speaker",
        text: String(level),
        symbol: "%",
      };
    }
    case "shuttle":
    case "hold":
      return {
        icon: reading.speed === 0.5 ? "play" : "shuttle",
        text: String(reading.speed),
        symbol: "×",
      };
    case "step": {
      const sign = reading.amount > 0 ? "+" : "-";
      const amount = Number(Math.abs(reading.amount).toFixed(2));
      return { icon: "none", text: sign + amount, symbol: reading.unit };
    }
    case "record":
      return {
        icon: "record",
        text: reading.recording
          ? "Recording, release to save"
          : "Drag the clip to record its move",
        symbol: "",
      };
    case "confirmation":
    case "refusal":
      return { icon: "none", text: reading.text, symbol: "" };
  }
}
