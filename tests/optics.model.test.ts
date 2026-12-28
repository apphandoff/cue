import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apertureOffset, circleOfConfusion, diskSamples, irradiance, physicalGain, viewBounds,
  type ViewLight,
} from "../src/optics/index.js";

function close(a: number, b: number, tolerance = 1e-9) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b}`);
}

test("authored and captured rays share signed CoC, clipping and uncertainty propagation", () => {
  const lens = { focus: 1, gain: 24, limit: 20 };
  assert.equal(circleOfConfusion(0.8, lens).radius, -6);
  assert.equal(circleOfConfusion(1, lens).radius, 0);
  assert.equal(circleOfConfusion(2, lens).radius, 12);
  assert.equal(circleOfConfusion(0.25, lens).radius, -20);
  assert.equal(circleOfConfusion(1, lens, 0.05).uncertain, true);
  assert.equal(circleOfConfusion(2, lens, 0.2).uncertain, false, "a distant blurred surface is outside the requested sharp edge");
  const observed = circleOfConfusion(0.8, { ...lens, focusSigma: 0.01 }, 0.02);
  close(observed.error, 24 * (0.02 / 0.64 + 0.01 / 0.8));
  for (const z of [0.25, 0.8, 1, 2]) {
    const [x, y] = apertureOffset(z, [0.6, -0.4], lens);
    close(x / z, 0.6 * circleOfConfusion(z, lens).radius);
    close(y / z, -0.4 * circleOfConfusion(z, lens).radius);
  }
  assert.throws(() => circleOfConfusion(0, lens), { code: "optical_range" });
});

test("measured gain cannot be inferred from an uncalibrated scene", () => {
  const lens = { focal: 0.05, sensorWidth: 0.036, fNumber: 2, calibrated: true };
  close(physicalGain(1920, 1.05, lens), 100 / 3);
  assert.throws(() => physicalGain(1920, 1.05), { code: "lens_calibration_required" });
  assert.throws(() => physicalGain(1920, 1.05, { ...lens, calibrated: false }), { code: "lens_calibration_required" });
  assert.throws(() => physicalGain(1920, 0.05, lens), { code: "focus_invalid" });
});

test("disk samples have zero mean offset and correct area-weighted second moment", () => {
  for (const count of [8, 24] as const) {
    const disk = diskSamples(count);
    assert.equal(disk.length, count);
    assert.ok(disk.every(([x, y]) => x * x + y * y <= 1));
    close(disk.reduce((s, [x]) => s + x, 0), 0);
    close(disk.reduce((s, [, y]) => s + y, 0), 0);
    close(disk.reduce((s, [x, y]) => s + x * x + y * y, 0) / count, 0.5);
  }
});

test("point-light attenuation is invariant under relative scene scale and distant sources are normalized", () => {
  const key: ViewLight = { pos: [0.3, 0, 0.6], power: 1.25, color: [1, 0.5, 0.2], reach: 0.5, softness: 0.08 };
  const near = irradiance([0, 0, 1], [0, 0, -1], key);
  const doubled = irradiance([0, 0, 2], [0, 0, -1], { ...key, pos: [0.6, 0, 1.2], reach: 1, softness: 0.16 });
  near.forEach((value, i) => close(value, doubled[i]));
  close(near[0], 1);
  const direction: ViewLight = { direction: [0, 0, -100], power: 1, color: [1, 0.5, 0.2] };
  assert.deepEqual(irradiance([0, 0, 10], [0, 0, -1], direction, 0.5), [0.5, 0.25, 0.1]);
  assert.throws(() => irradiance([0.3, 0, 0.6], [0, 0, -1], key), { code: "light_coincident" });
  assert.throws(() => irradiance([0, 0, 1], [0, 0, -1], { ...key, direction: [0, 0, -1] }), { code: "emitter_invalid" });
  assert.throws(() => viewBounds({ size: [12, 12], K: [0, 0, 0, 0, 0, 0, 0, 0, 0] }), { code: "intrinsics_invalid" });
});
