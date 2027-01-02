// Added by Cutroom so animations written inside an inline SVG follow the timeline, not the browser's clock.
import type { RuntimeDeterministicAdapter } from "../types";
import { readMediaStart } from "../playbackRate";

const ANIMATIONS = "animate, animateTransform, animateMotion, set";

function outermostSvg(element: SVGElement): SVGSVGElement | null {
  let svg = element.ownerSVGElement;
  while (svg?.ownerSVGElement) svg = svg.ownerSVGElement;
  return svg;
}

export function createSvgAdapter(params: {
  resolveStartSeconds: (element: Element) => number;
}): RuntimeDeterministicAdapter {
  const shownAt = new Map<SVGSVGElement, number | null>();

  return {
    name: "svg",
    discover: () => {
      for (const svg of shownAt.keys()) if (!svg.isConnected) shownAt.delete(svg);
      for (const animation of document.querySelectorAll<SVGElement>(ANIMATIONS)) {
        const svg = outermostSvg(animation);
        // A page that paused its own SVG sets its time itself.
        if (!svg || shownAt.has(svg) || svg.animationsPaused()) continue;
        svg.pauseAnimations();
        shownAt.set(svg, null);
      }
    },
    seek: ({ time }) => {
      for (const [svg, shown] of shownAt) {
        const localTime = Math.max(0, time - params.resolveStartSeconds(svg)) + readMediaStart(svg);
        if (shown === localTime) continue;
        svg.setCurrentTime(localTime);
        shownAt.set(svg, localTime);
      }
    },
    pause: () => {},
    revert: () => {
      for (const svg of shownAt.keys()) svg.unpauseAnimations();
      shownAt.clear();
    },
  };
}
