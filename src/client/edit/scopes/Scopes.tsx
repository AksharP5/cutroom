import { useEffect, useRef } from "react";
import { useKeymap } from "../../keymap";
import { usePipeline } from "../../pipeline/setting";
import { useWorkspace } from "../../workspace";
import { useScopes } from "./scopes";
import {
  CHANNEL_WIDTH,
  SCOPE_HEIGHT,
  SCOPE_WIDTH,
  VECTOR_RADIUS,
} from "./traces";
import "./scopes.css";

/** The skin tone line's hue angle on a BT.709 vectorscope, counterclockwise from the Cb axis. */
const SKIN_ANGLE = (123 * Math.PI) / 180;

export function Scopes() {
  const open = useScopes((state) => state.open);
  const traces = useScopes((state) => state.traces);
  const gpu = usePipeline((state) => state.enabled && state.active);
  const parade = useRef<HTMLCanvasElement>(null);
  const vector = useRef<HTMLCanvasElement>(null);
  useKeymap({
    cutroomScopes: () => {
      const next = !useScopes.getState().open;
      useScopes.setState({ open: next, traces: null });
      if (next) useWorkspace.setState({ inspector: true });
    },
  });
  useEffect(() => {
    if (!parade.current || !vector.current) return;
    const style = getComputedStyle(parade.current);
    const glyph = style.getPropertyValue("--text-primary");
    const faint = style.getPropertyValue("--glyph-faint");
    const paradeContext = parade.current.getContext("2d")!;
    const vectorContext = vector.current.getContext("2d")!;
    paradeContext.clearRect(0, 0, SCOPE_WIDTH, SCOPE_HEIGHT);
    vectorContext.clearRect(0, 0, SCOPE_WIDTH, SCOPE_HEIGHT);
    if (traces) {
      paradeContext.putImageData(traces.parade, 0, 0);
      paradeContext.globalCompositeOperation = "source-atop";
      for (const [index, channel] of ["red", "green", "blue"].entries()) {
        paradeContext.fillStyle = style.getPropertyValue(`--curve-${channel}`);
        paradeContext.fillRect(
          index * CHANNEL_WIDTH,
          0,
          CHANNEL_WIDTH,
          SCOPE_HEIGHT,
        );
      }
      vectorContext.putImageData(traces.vector, 0, 0);
      vectorContext.globalCompositeOperation = "source-in";
      vectorContext.fillStyle = glyph;
      vectorContext.fillRect(0, 0, SCOPE_WIDTH, SCOPE_HEIGHT);
    }
    paradeContext.globalCompositeOperation = "destination-over";
    vectorContext.globalCompositeOperation = "destination-over";
    paradeContext.fillStyle = faint;
    for (const level of [0, 0.25, 0.5, 0.75, 1])
      paradeContext.fillRect(
        0,
        Math.round((1 - level) * (SCOPE_HEIGHT - 1)),
        SCOPE_WIDTH,
        1,
      );
    const centreX = SCOPE_WIDTH / 2;
    const centreY = SCOPE_HEIGHT / 2;
    vectorContext.strokeStyle = faint;
    vectorContext.beginPath();
    vectorContext.arc(centreX, centreY, VECTOR_RADIUS, 0, 2 * Math.PI);
    vectorContext.moveTo(centreX, centreY);
    vectorContext.lineTo(
      centreX + Math.cos(SKIN_ANGLE) * VECTOR_RADIUS,
      centreY - Math.sin(SKIN_ANGLE) * VECTOR_RADIUS,
    );
    vectorContext.stroke();
  }, [open, traces, gpu]);
  if (!open) return null;
  return (
    <section className="inspector-scopes" aria-label="Scopes">
      {gpu ? (
        <>
          <canvas
            ref={parade}
            role="img"
            aria-label="RGB parade"
            width={SCOPE_WIDTH}
            height={SCOPE_HEIGHT}
          />
          <canvas
            ref={vector}
            role="img"
            aria-label="Vectorscope"
            width={SCOPE_WIDTH}
            height={SCOPE_HEIGHT}
          />
        </>
      ) : (
        <p className="inspector-empty">Scopes need GPU playback</p>
      )}
    </section>
  );
}
