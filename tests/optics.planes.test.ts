import { test } from "node:test";
import assert from "node:assert/strict";
import { fitObservedPlanes, toViewLight, type OpticalView, type ViewLight } from "../src/optics/index.js";

const size: [number, number] = [131, 83];
const [width, height] = size;
const view: OpticalView = { size, K: [108.2, 0, 60.5, 0, 124, 38.75, 0, 0, 1] };
const n = width * height;
const a = [0.2, -0.1, 1];
const b = [-0.35, 0.2, 0.52];

function observations() {
  const z = new Float32Array(n), sigma = new Float32Array(n), normal = new Float32Array(n * 4);
  const validity = new Uint8Array(n).fill(255), mask = new Uint8Array(n).fill(255);
  const owner = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    const x = i % width, y = Math.floor(i / width);
    const rx = (x + 0.5 - view.K[2]) / view.K[0], ry = (y + 0.5 - view.K[5]) / view.K[4];
    const c = x < 80 ? a : b, depth = 1 / (c[0] * rx + c[1] * ry + c[2]);
    z[i] = depth * (1 + Math.sin(32 * i) * 0.001);
    sigma[i] = 0.002 * depth;
    owner[i] = c === a ? 1 : 2;
    normal.set([...c.map(v => -v / Math.hypot(...c)), 1], 4 * i);
    if (i % 17 === 0) { validity[i] = 0; owner[i] = 0; }
    if (i % 19 === 0) { mask[i] = 0; owner[i] = 0; }
    if (i % 29 === 0) { z[i] *= 0.35; owner[i] = 0; }
    if (i % 23 === 0) { normal.set([0, 1, 0, 1], 4 * i); owner[i] = 0; }
    if (i % 31 === 0) { normal.set([0, 0, 0, 1], 4 * i); owner[i] = 0; }
    if (i % 37 === 0) { sigma[i] = 0.11 * depth; owner[i] = 0; }
  }
  return { samples: { z, sigma, normal, validity, mask }, owner };
}

test("planar consensus and weighted refinement keep two sloping surfaces separate and exclude unsupported pixels", () => {
  const { samples, owner } = observations();
  const result = fitObservedPlanes(view, samples);
  assert.deepEqual(result, fitObservedPlanes(view, samples));
  assert.equal(result.fits.length, 2);
  for (let i = 0; i < 2; i++) {
    const fit = result.fits[i];
    assert.equal(fit.support, owner.filter(v => v === i + 1).length);
    assert.ok(fit.rmsSigma < 0.4);
    assert.ok(fit.normal[2] < 0);
    for (let j = 0; j < 3; j++) assert.ok(Math.abs(fit.coefficients[j] - [a, b][i][j]) < 0.0005);
  }
  for (let i = 0; i < n; i++) {
    const depth = result.data[4 * i + 3];
    if (owner[i] === 0) assert.equal(depth, 0);
    else assert.ok(depth > 0 && Math.abs(depth - samples.z[i]) <= 2 * samples.sigma[i]);
  }
});

test("fitting honors an explicit support, refuses degenerate evidence and validates fields", () => {
  const { samples } = observations();
  const result = fitObservedPlanes(view, samples, { regions: [[1, 3, 78, 65]], maxPlanes: 1 });
  assert.equal(result.fits.length, 1);
  assert.ok(result.fits[0].support > 3000);
  for (let i = 0; i < n; i++) if (i % width >= 78 || i < width * 3) assert.equal(result.data[i * 4 + 3], 0);
  samples.mask.fill(0);
  samples.mask.fill(1, 0, width);
  assert.deepEqual(fitObservedPlanes(view, samples).fits, []);
  assert.throws(() => fitObservedPlanes(view, { ...samples, z: [] }), { code: "plane_extent" });
  assert.throws(() => fitObservedPlanes(view, samples, { maxPlanes: -1 }), { code: "plane_settings" });
});

test("rigid view registration rotates a light direction and translates only a position", () => {
  const worldToView = [0, -1, 0, 2, 1, 0, 0, -3, 0, 0, 1, 6, 0, 0, 0, 1];
  const anchor = { center: [2, -3, 6], axes: [0, -1, 0, 1, 0, 0, 0, 0, 1] };
  const point: ViewLight = { pos: [1, -2, 3], color: [1, 1, 1], power: 1, reach: 2, softness: 0.1 };
  const distant: ViewLight = { direction: [0, 2, 0], color: [1, 1, 1], power: 1 };
  assert.equal(toViewLight(point, "view"), point);
  assert.deepEqual(toViewLight(point, "world", { worldToView }), { ...point, pos: [4, -2, 9] });
  assert.deepEqual(toViewLight(point, "subject", { anchor }), { ...point, pos: [4, -2, 9] });
  assert.deepEqual(toViewLight(distant, "world", { worldToView }), { ...distant, direction: [-1, 0, 0] });
  assert.deepEqual(toViewLight(distant, "subject", { anchor }), { ...distant, direction: [-1, 0, 0] });
  assert.throws(() => toViewLight(point, "world"), { code: "world_pose_missing" });
  assert.throws(() => toViewLight(distant, "subject"), { code: "subject_anchor_missing" });
  assert.throws(() => toViewLight(point, "world", { worldToView: [1, ...worldToView.slice(1)] }), { code: "light_transform" });
  assert.throws(() => toViewLight(point, "subject", { anchor: { ...anchor, axes: [1, 0, 0, 0, 1, 0, 0, 0, -1] } }),
    { code: "light_transform" });
});
