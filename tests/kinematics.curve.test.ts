import { test } from "node:test";
import assert from "node:assert/strict";
import { curve, scalarSegment, validateEase, type Ease, type Order } from "../src/kinematics/curve.js";

function close(a: number, b: number, tolerance = 1e-8) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b} by ${Math.abs(a - b)}`);
}

test("exact keys, endpoint extension, hard steps and incoming slopes", () => {
  assert.equal(curve(2, 5, -1, 1), 2);
  assert.equal(curve(2, 5, 2, 1), 5);
  assert.equal(curve(2, 5, 2, 1, "linear", 1), 0);
  assert.equal(curve(2, 5, 1, 1, "linear", 1), 3);
  assert.equal(curve(2, 5, 0.9999, 1, "step"), 2);
  assert.equal(curve(2, 5, 1, 1, "step"), 5);
  assert.equal(curve(2, 2, 1, 1, "step", 1), 0);
  assert.throws(() => curve(2, 5, 1, 1, "step", 1), { code: "derivative_undefined" });
  assert.throws(() => curve(2, 5, 1, 0), { code: "key_order" });
  assert.throws(() => curve([2], [1, 3], 0, 1), { code: "value_shape" });
  assert.throws(() => curve(0, 1, Number.NaN, 1), { code: "nonfinite" });
});

test("analytical first and second derivatives agree with independent centered differences", () => {
  const eases: Ease[] = [
    "linear", "out", "smooth",
    { call: "bezier", args: [0.2, 1.6, 0.7, 0.9] },
    { call: "hermite", args: [4, -1] },
    ...[0, 0.4, 0.999999, 1, 1.000001, 1.5, 4, 15].map(z => ({ call: "spring" as const, args: [1.2, z, 4] })),
  ];
  for (const ease of eases) {
    const sample = (t: number, d: Order = 0) => curve(0.4, 1.1, t, 1.28, ease, d);
    const h = 1e-6;
    for (let i = 1; i < 80; i++) {
      const t = 1.28 * i / 80;
      close((sample(t + h) - sample(t - h)) / (2 * h), sample(t, 1), 1e-7);
      close((sample(t + h, 1) - sample(t - h, 1)) / (2 * h), sample(t, 2), 1e-6);
    }
  }
});

test("Hermite slopes and spring handoff are measured in property units per second", () => {
  const ease: Ease = { call: "hermite", args: [[12, 24], [-1, 3]] };
  assert.deepEqual(curve([0, 2], [3, 9], 0, 0.4, ease, 1), [12, 24]);
  const handoff = curve([0, 2], [3, 9], 0.4, 0.4, ease, 1);
  close(handoff[0], -1);
  close(handoff[1], 3);
  for (const damping of [0, 0.2, 0.9999999999, 1, 1.0000000001, 2, 5000]) {
    const spring: Ease = { call: "spring", args: [3, damping, handoff] };
    assert.deepEqual(curve([3, 9], [0, 1], 0, 0.57, spring), [3, 9]);
    assert.deepEqual(curve([3, 9], [0, 1], 0, 0.57, spring, 1), handoff);
    assert.deepEqual(curve([3, 9], [0, 1], 0.57, 0.57, spring), [0, 1]);
    assert.deepEqual(curve([3, 9], [0, 1], 0.57, 0.57, spring, 1), [0, 0]);
    for (const d of [0, 1, 2] as const) assert.ok(curve([3, 9], [0, 1], 0.2, 0.57, spring, d).every(Number.isFinite));
  }
  assert.throws(() => validateEase({ call: "spring", args: [0, 1, 0] }), { code: "ease_invalid" });
  assert.throws(() => validateEase({ call: "spring", args: [1, -1, 0] }), { code: "ease_invalid" });
  assert.throws(() => curve(2, 3, 0.2, 1, ease), { code: "ease_invalid" });
});

test("spring critical limit and undamped terminal correction match the analytic model", () => {
  const t = 0.32, w = 2 * Math.PI, spring = (damping: number) => curve(0, 1, t, 1, { call: "spring", args: [1, damping, 0] });
  const h01 = 3 * t ** 2 - 2 * t ** 3, h11 = t ** 3 - t * t;
  close(spring(0), 1 - Math.cos(w * t) + h01);
  close(spring(1), 1 - (1 + w * t) * Math.exp(-w * t) + h01 * (1 + w) * Math.exp(-w) - h11 * w * w * Math.exp(-w));
  close(spring(1 - 1e-10), spring(1));
  close(spring(1 + 1e-10), spring(1));
});

test("Bézier inversion handles overshoot, reversed controls and singular derivatives", () => {
  const ease: Ease = { call: "bezier", args: [0.2, 1.6, 0.8, 1.5] };
  close(curve(0, 1, 0.5, 1, ease), 0.125 + 0.375 * 3.1);
  close(curve(0, 1, 0, 1, ease, 1), 8);
  close(curve(0, 1, 1, 1, ease, 1), -2.5);
  assert.throws(() => curve(0, 1, 0, 1, { call: "bezier", args: [0.6, 1, 0.4, 1] }), { code: "ease_invalid" });
  assert.throws(() => curve(0, 1, 0, 1, { call: "bezier", args: [0, 1, 0.5, 0] }, 1), { code: "derivative_undefined" });
  close(curve(1, 2, 0, 0.5, { call: "bezier", args: [0, 0, 0.2, 0.4] }, 1), 4);
  close(curve(1, 2, 0, 0.5, { call: "bezier", args: [0, 0, 0, 0] }, 2), 0);
});

test("Bézier slope uses both Y handles and retains precision with flat time handles", () => {
  // x(u)=u, y(u)=3u²-2u³
  const smooth: Ease = { call: "bezier", args: [1/3, 0, 2/3, 1] };
  close(curve(0, 1, .25, 1, smooth, 1), 1.125);
  close(curve(0, 1, .25, 1, smooth, 2), 3);
  const root: Ease = { call: "bezier", args: [0, 1/3, 0, 2/3] };
  close(curve(0, 1, 1e-12, 1, root), 1e-4, 1e-15);
});

test("scalar segments validate and capture their easing arguments once", () => {
  assert.throws(() => scalarSegment(0, 1, 1, { call: "spring", args: [0, 1, 0] }), { code: "ease_invalid" });
  const args = [1.7, 0.6, 3];
  const ease: Ease = { call: "spring", args };
  const at = scalarSegment(-5, 1, .75, ease);
  const expected = curve(-5, 1, .3, .75, ease);
  args.length = 0;
  assert.equal(at(.3), expected);
});
