import { describe, expect, test } from "bun:test";
import {
  SKIM_ABOVE_RULER_PX,
  SKIM_CAPTION_MAX_WIDTH,
  SKIM_DELAY_MS,
  SKIM_EDGE_MARGIN_PX,
  SKIM_PREVIEW_WIDTH,
  createSkimController,
  projectSkim,
} from "../src/client/timeline/skim";
import type {
  RulerGeometry,
  SkimPosition,
  SkimTimer,
} from "../src/client/timeline/skim";

function fakeTimer() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  const timer: SkimTimer = {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      tasks.delete(id as unknown as number);
    },
  };
  const advance = (ms: number) => {
    now += ms;
    while (true) {
      let earliest: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of tasks) {
        if (entry[1].at <= now && (!earliest || entry[1].at < earliest[1].at))
          earliest = entry;
      }
      if (!earliest) break;
      tasks.delete(earliest[0]);
      earliest[1].fn();
    }
  };
  return { timer, advance, pending: () => tasks.size };
}

const baseGeometry: RulerGeometry = {
  left: 200,
  top: 600,
  width: 1000,
  scrollLeft: 0,
  ppf: 2,
};

describe("projectSkim", () => {
  test("maps pointer clientX to frame, guide line, and centered card 6px above ruler", () => {
    const pos = projectSkim(700, baseGeometry, 1000);
    expect(pos).toEqual({
      frame: 250,
      lineX: 500,
      cardX: 700 - SKIM_PREVIEW_WIDTH / 2,
      cardBottomY: 600 - SKIM_ABOVE_RULER_PX,
      roomWidth: 1000 - SKIM_EDGE_MARGIN_PX * 2,
      leftRoom: SKIM_CAPTION_MAX_WIDTH,
      rightRoom: SKIM_CAPTION_MAX_WIDTH,
      clamp: "none",
    });
  });

  test("clamps the card inside left and right edges while keeping the exact guide line and caption room", () => {
    const leftEdge = projectSkim(204, baseGeometry, 1000)!;
    expect(leftEdge.frame).toBe(2);
    expect(leftEdge.lineX).toBe(4);
    expect(leftEdge.cardX).toBe(baseGeometry.left + SKIM_EDGE_MARGIN_PX);
    expect(leftEdge.leftRoom).toBe(0);
    expect(leftEdge.rightRoom).toBe(SKIM_CAPTION_MAX_WIDTH);
    expect(leftEdge.clamp).toBe("left");

    // Near left edge before the 128px card clamps: caption still knows exact room to left edge.
    const nearLeft = projectSkim(290, baseGeometry, 1000)!;
    expect(nearLeft.clamp).toBe("none");
    expect(nearLeft.cardX).toBe(290 - SKIM_PREVIEW_WIDTH / 2);
    expect(nearLeft.leftRoom).toBe(
      nearLeft.cardX - (baseGeometry.left + SKIM_EDGE_MARGIN_PX),
    );
    expect(nearLeft.leftRoom).toBeLessThan(66);

    const rightEdge = projectSkim(1196, baseGeometry, 1000)!;
    expect(rightEdge.frame).toBe(498);
    expect(rightEdge.lineX).toBe(996);
    expect(rightEdge.cardX).toBe(
      baseGeometry.left +
        baseGeometry.width -
        SKIM_EDGE_MARGIN_PX -
        SKIM_PREVIEW_WIDTH,
    );
    expect(rightEdge.rightRoom).toBe(0);
    expect(rightEdge.leftRoom).toBe(SKIM_CAPTION_MAX_WIDTH);
    expect(rightEdge.clamp).toBe("right");

    // Near right edge before the 128px card clamps: caption knows exact room to right edge.
    const nearRight = projectSkim(1110, baseGeometry, 1000)!;
    expect(nearRight.clamp).toBe("none");
    expect(nearRight.rightRoom).toBe(
      baseGeometry.left +
        baseGeometry.width -
        SKIM_EDGE_MARGIN_PX -
        (nearRight.cardX + SKIM_PREVIEW_WIDTH),
    );
    expect(nearRight.rightRoom).toBeLessThan(66);
  });

  test("accounts for horizontal scroll and clamps frame to totalFrames", () => {
    const scrolled: RulerGeometry = {
      ...baseGeometry,
      scrollLeft: 400,
      ppf: 4,
    };
    const pos = projectSkim(400, scrolled, 300)!;
    // viewX = 200, contentX = 600, frame = 150
    expect(pos.frame).toBe(150);
    expect(pos.lineX).toBe(600);
    expect(pos.cardX).toBe(400 - SKIM_PREVIEW_WIDTH / 2);

    const pastEnd = projectSkim(1200, scrolled, 200)!;
    expect(pastEnd.frame).toBe(200);
    expect(pastEnd.lineX).toBe(800);
  });

  test("returns null when geometry or scale is not ready", () => {
    expect(projectSkim(300, { ...baseGeometry, width: 0 }, 100)).toBeNull();
    expect(projectSkim(300, { ...baseGeometry, ppf: 0 }, 100)).toBeNull();
  });
});

describe("createSkimController", () => {
  test("waits 120ms before showing and tracks moves made during the wait", () => {
    const { timer, advance } = fakeTimer();
    const shown: SkimPosition[] = [];
    const hidden: boolean[] = [];
    const controller = createSkimController(
      {
        onShow: (pos) => shown.push(pos),
        onHide: (imm) => hidden.push(imm),
      },
      { timer },
    );

    controller.enter(300, baseGeometry, 1000);
    expect(controller.isPending()).toBe(true);
    expect(controller.isActive()).toBe(false);
    expect(shown).toHaveLength(0);

    // Move across the ruler while waiting: updates latest position without resetting dwell.
    advance(60);
    controller.move(500);
    advance(59);
    expect(shown).toHaveLength(0);

    advance(1);
    expect(controller.isActive()).toBe(true);
    expect(controller.isPending()).toBe(false);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.frame).toBe(150);

    // Once active, moves follow immediately without another dwell.
    controller.move(700);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.frame).toBe(250);
    expect(hidden).toHaveLength(0);
  });

  test("cancels pending dwell when leaving before 120ms so crossing the ruler never flashes", () => {
    const { timer, advance, pending } = fakeTimer();
    const shown: SkimPosition[] = [];
    const hidden: boolean[] = [];
    const controller = createSkimController(
      {
        onShow: (pos) => shown.push(pos),
        onHide: (imm) => hidden.push(imm),
      },
      { timer },
    );

    controller.enter(400, baseGeometry, 1000);
    advance(80);
    controller.leave();
    expect(pending()).toBe(0);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(0);
    expect(hidden).toHaveLength(0);
  });

  test("dismiss hides immediately and cancels pending dwell; moving again restarts 120ms dwell", () => {
    const { timer, advance } = fakeTimer();
    const shown: SkimPosition[] = [];
    const hidden: boolean[] = [];
    const controller = createSkimController(
      {
        onShow: (pos) => shown.push(pos),
        onHide: (imm) => hidden.push(imm),
      },
      { timer },
    );

    controller.enter(400, baseGeometry, 1000);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(1);

    controller.dismiss(true);
    expect(controller.isActive()).toBe(false);
    expect(hidden).toEqual([true]);

    // Still inside ruler: moving restarts a fresh 120ms wait without needing pointerenter.
    controller.move(600);
    advance(100);
    expect(shown).toHaveLength(1);
    advance(20);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.frame).toBe(200);
  });

  test("leave while active hides immediately", () => {
    const { timer, advance } = fakeTimer();
    const hidden: boolean[] = [];
    const controller = createSkimController(
      {
        onShow: () => {},
        onHide: (imm) => hidden.push(imm),
      },
      { timer },
    );

    controller.enter(400, baseGeometry, 1000);
    advance(SKIM_DELAY_MS);
    controller.leave();
    expect(hidden).toEqual([true]);
    expect(controller.isActive()).toBe(false);
  });

  test("dismiss on zoom or scroll cancels dwell, hides immediately, and rearms on next move with updated geometry", () => {
    const { timer, advance, pending } = fakeTimer();
    const shown: SkimPosition[] = [];
    const hidden: boolean[] = [];
    const controller = createSkimController(
      {
        onShow: (pos) => shown.push(pos),
        onHide: (imm) => hidden.push(imm),
      },
      { timer },
    );

    // Pending dwell cancelled by scroll/zoom dismissal.
    controller.enter(400, baseGeometry, 1000);
    advance(60);
    expect(controller.isPending()).toBe(true);
    controller.dismiss(true);
    controller.updateGeometry({ ...baseGeometry, scrollLeft: 200 });
    expect(pending()).toBe(0);
    expect(controller.isPending()).toBe(false);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(0);

    // Next move on the ruler rearms cleanly with the updated scrollLeft.
    controller.move(400);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.frame).toBe(200);

    // Active skim dismissed immediately on zoom, then rearms with new ppf.
    controller.dismiss(true);
    controller.updateGeometry({ ...baseGeometry, scrollLeft: 200, ppf: 4 });
    expect(controller.isActive()).toBe(false);
    expect(hidden).toEqual([true]);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(1);

    controller.move(400);
    advance(SKIM_DELAY_MS);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.frame).toBe(100);
  });
});
