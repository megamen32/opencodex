import { afterEach, expect, test } from "bun:test";
import { beginAdaptiveConcurrencyShadow, classifyShadowTerminal, createAdaptiveConcurrencyShadow, setAdaptiveConcurrencyShadowEnabled } from "../../src/lib/adaptive-concurrency-shadow";

function fixture() {
  let t = 0;
  const snapshots: any[] = [];
  const shadow = createAdaptiveConcurrencyShadow(() => t, snapshot => snapshots.push(snapshot));
  const tick = (ms = 60_000) => {
    t += ms;
    // The first event rolls the observation window before recording itself.
    return shadow.start("gpt-6.2-sol");
  };
  return { shadow, tick, snapshots, advance: (ms: number) => { t += ms; } };
}

afterEach(() => setAdaptiveConcurrencyShadowEnabled(false));

test("shadow is opt-in and ignores malformed or unrelated status as capacity evidence", () => {
  expect(beginAdaptiveConcurrencyShadow("gpt-6.2-sol")).toBeUndefined();
  expect(classifyShadowTerminal("response.completed", undefined, undefined)).toBe("completed");
  expect(classifyShadowTerminal("response.failed", undefined, "server_is_overloaded")).toBe("overload");
  expect(classifyShadowTerminal("error", 503, undefined)).toBe("overload");
  expect(classifyShadowTerminal("error", 429, "rate_limit_exceeded")).toBe("other");
  expect(classifyShadowTerminal("response.failed", 502, undefined)).toBe("other");
});

test("shadow halves an observed overloaded peak without applying a limiter", () => {
  const { shadow, tick, snapshots, advance } = fixture();
  const ends = Array.from({ length: 40 }, () => shadow.start("gpt-6.2-sol"));
  advance(500);
  ends.forEach((end, index) => end(index < 8 ? "overload" : "completed"));
  const next = tick();
  expect(snapshots[0].provider).toMatchObject({ active: 0, peak: 40, starts: 40,
    recommended: 20, decision: "overload-decrease", capacitySamples: 40,
    outcomes: { completed: 32, overload: 8 }, overloadFraction: 0.2 });
  expect(snapshots[0].models["gpt-6.2-sol"].recommended).toBe(20);
  // With shadow still observing 40+ real sends, it must not claim that cap=20 failed.
  const second = Array.from({ length: 39 }, () => shadow.start("gpt-6.2-sol"));
  next("overload");
  second.forEach((end, index) => end(index < 7 ? "overload" : "completed"));
  tick()("cancelled");
  expect(snapshots[1].provider).toMatchObject({ peak: 40, recommended: 20, decision: "overload-above-unapplied-cap" });
});

test("healthy saturation increases by one and sparse idle traffic does not", () => {
  const { shadow, tick, snapshots, advance } = fixture();
  const ends = Array.from({ length: 20 }, () => shadow.start("gpt-6.2-sol"));
  advance(50_000);
  ends.forEach(end => end("completed"));
  const next = tick(10_000);
  expect(snapshots[0].provider).toMatchObject({ recommended: 20, decision: "observe-baseline" });
  const more = Array.from({ length: 19 }, () => shadow.start("gpt-6.2-sol"));
  advance(55_000);
  next("completed"); more.forEach(end => end("completed"));
  tick(5_000)("completed");
  expect(snapshots[1].provider).toMatchObject({ recommended: 21, decision: "healthy-increase" });
  tick()("completed");
  expect(snapshots[2].provider).toMatchObject({ recommended: 21, decision: "insufficient-sample" });
});

test("finish is idempotent, interrupted and cancelled calls do not masquerade as overload", () => {
  const { shadow, tick, snapshots, advance } = fixture();
  const end = shadow.start("gpt-6.2-astra");
  const other = shadow.start("arbitrary untrusted string");
  advance(1000);
  end("interrupted"); end("completed"); other("cancelled");
  tick()("other");
  expect(snapshots[0].provider).toMatchObject({ peak: 2, active: 0, capacitySamples: 0,
    recommended: null, outcomes: { completed: 0, overload: 0, interrupted: 1, cancelled: 1, other: 0 } });
  expect(Object.keys(snapshots[0].models).sort()).toEqual(["gpt-6.2-astra", "other"]);
});

test("a throwing telemetry sink never blocks observation or traffic", () => {
  let t = 0;
  const shadow = createAdaptiveConcurrencyShadow(() => t, () => { throw Error("sink"); });
  shadow.start(undefined)("completed");
  t = 60_000;
  expect(() => shadow.start(undefined)("completed")).not.toThrow();
});
