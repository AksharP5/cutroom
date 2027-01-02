// Added by Cutroom so a tween's random values are the same whichever frame draws it first.
import { seededRandom } from "../seededRandom";

type Seeded = { _hfRandom?: number };
type DrawnTween = Seeded & { _initted?: unknown; vars?: { onUpdate?: unknown } };
type Render = (this: DrawnTween, time: number, suppressEvents?: boolean, force?: boolean) => unknown;
type Creator = (this: { _recent?: Seeded }, ...args: unknown[]) => unknown;
type Creators = Record<string, unknown>;
type GsapCore = {
  core?: {
    Timeline?: { prototype: Creators };
    Tween?: { prototype: { render: Render; _hfSeeded?: true } };
  };
};

const CREATORS = ["to", "from", "fromTo", "set"] as const;

/**
 * GSAP works out `"random(0, 9)"` and function values when it first draws a tween. Each tween gets a number of its own
 * from its scene's script, and draws from that number then, and from that number and its time afterwards.
 */
export function seedTweens(gsap: object | undefined): void {
  const random = seededRandom();
  const core = (gsap as GsapCore | undefined)?.core;
  const timeline = core?.Timeline?.prototype;
  const tween = core?.Tween?.prototype;
  if (!random || !gsap || !timeline || !tween || tween._hfSeeded) return;
  tween._hfSeeded = true;
  const numbered = <T>(create: () => T, made: (result: T) => Seeded | undefined) => {
    const own = random.tween ?? Math.random() * 2 ** 32;
    random.tween = undefined;
    const result = random.within(own, create);
    const created = made(result);
    if (created) created._hfRandom ??= own;
    return result;
  };
  for (const name of CREATORS) {
    const add = timeline[name] as Creator;
    timeline[name] = function (this: { _recent?: Seeded }, ...args: unknown[]) {
      return numbered(
        () => add.apply(this, args),
        () => this._recent,
      );
    };
    const create = (gsap as Creators)[name] as Creator;
    (gsap as Creators)[name] = function (this: object, ...args: unknown[]) {
      return numbered(
        () => create.apply(this, args),
        (tween) => tween as Seeded,
      );
    };
  }
  const { render } = tween;
  tween.render = function (time, suppressEvents, force) {
    const own = this._hfRandom;
    if (own === undefined) return render.call(this, time, suppressEvents, force);
    if (!this._initted) {
      const first = (at: number, silent?: boolean, forced?: boolean) =>
        random.within(own, () => render.call(this, at, silent, forced));
      // Before its start GSAP leaves a tween for later, as it starts from what the tweens before it leave.
      if (!this.vars?.onUpdate || time < 0) return first(time, suppressEvents, force);
      first(0, true, true);
    }
    return random.within(own + Math.round(time * 1000), () =>
      render.call(this, time, suppressEvents, force),
    );
  };
}
