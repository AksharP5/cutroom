import { afterEach, describe, expect, test } from "bun:test";
import { createHoldKey, useHoldShuttle } from "../src/client/edit/holdKey";

describe("createHoldKey", () => {
  afterEach(() => {
    useHoldShuttle.setState({ enabled: true });
  });

  test("qualifies a hold once held past the delay when enabled", () => {
    const hold = createHoldKey<"forward", string>(400);
    hold.begin(
      { key: "forward", since: 1000, previous: "paused", applied: "2x" },
      () => {},
    );
    expect(hold.release("forward", 1450)).toEqual({
      key: "forward",
      since: 1000,
      previous: "paused",
      applied: "2x",
      qualified: true,
    });
  });

  test("ignores momentary holds when the hold-shuttle setting is off", () => {
    useHoldShuttle.setState({ enabled: false });
    const hold = createHoldKey<"forward", string>(400);
    let fired = false;
    hold.begin(
      { key: "forward", since: 1000, previous: "paused", applied: "2x" },
      () => {
        fired = true;
      },
    );
    expect(hold.release("forward", 1500)).toBeUndefined();
    expect(fired).toBe(false);
  });
});
