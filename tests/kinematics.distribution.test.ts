import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePath, shapeOutline } from "../src/ink/outline.js";
import {
  distribute, spatialLength, spatialPath, spatialSample, type Path3, type Axes,
} from "../src/kinematics/index.js";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const yaw90 = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 8, 7, 6, 1];
function close(a: number, b: number, tolerance = 1e-8) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b} by ${Math.abs(a - b)}`);
}
function near(a: number[], b: number[], tolerance = 1e-8) {
  assert.equal(a.length, b.length);
  a.forEach((value, i) => close(value, b[i], tolerance));
}
function dot(a: number[], b: number[]) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function ortho({ x, y, z }: Axes) {
  for (const vec of [x, y, z]) close(Math.hypot(...vec), 1);
  close(dot(x, y), 0);
  close(dot(y, z), 0);
  close(dot(z, x), 0);
  near([x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]], z);
}

test("line and grid distribute in the authored parent basis", () => {
  const line = distribute("line", 3, { start: [12, 20], step: [3, 4], facing: "tangent" });
  assert.deepEqual(line.map(f => f.position), [[12, 20], [15, 24], [18, 28]]);
  near(line[1].x, [0.6, 0.8, 0]);
  near(line[1].y, [-0.8, 0.6, 0]);
  near(line[1].matrix, [0.6, 0.8, 0, 0, -0.8, 0.6, 0, 0, 0, 0, 1, 0, 15, 24, 0, 1]);
  const grid = distribute("grid", 5, { start: [-1, 1, 5], cell: [3, -4], columns: 2 });
  assert.deepEqual(grid.map(f => f.position), [[-1, 1, 5], [2, 1, 5], [-1, -3, 5], [2, -3, 5], [-1, -7, 5]]);
  near(grid[0].matrix.slice(0, 12), identity.slice(0, 12));
});

test("open and closed placements use arc distance, with no duplicate seam", () => {
  const path = parsePath("M0 0 C0 0 0 0 100 0");
  const open = distribute("path", 5, { path, facing: "tangent" });
  open.forEach((item, i) => {
    near(item.position, [i * 25, 0]);
    near(item.x, [1, 0, 0]);
  });
  near(distribute("path", 1, { path })[0].position, [0, 0]);
  const circle = shapeOutline("ellipse", { size: [100, 100] });
  const closed = distribute("path", 4, { path: circle, facing: "tangent" });
  near(closed[0].position, [50, 0]);
  near(closed[1].position, [0, 50]);
  near(closed[2].position, [-50, 0]);
  near(closed[3].position, [0, -50]);
  near(closed[2].x, [0, -1, 0]);
});

test("tilted ellipse preserves plane normal, sweep direction and author phase", () => {
  const options = { rx: 3, ry: 2, center: [7, 12, 11], tilt: 30, phase: 90, sweep: -360, facing: "tangent" as const };
  const frames = distribute("ellipse", 4, options);
  frames.forEach(ortho);
  near(frames[0].position, [7, 12 + Math.sqrt(3), 12]);
  near(frames[0].x, [1, 0, 0]);
  near(frames[1].position, [10, 12, 11]);
  near(frames[1].x, [0, -Math.sqrt(3) / 2, -0.5]);
  for (const { z } of frames) near(z, [0, -0.5, Math.sqrt(3) / 2]);
});

test("orbit and camera-facing axes are independent of camera translation", () => {
  const settings = { rx: 0.24, ry: 0.045, rz: 0.18, facing: "camera" as const };
  const ring = distribute("orbit", 4, { ...settings, camera: identity });
  near(ring[0].position, [0.24, 0, 0]);
  near(ring[1].position, [0, -0.045, 0.18]);
  near(ring[3].position, [0, 0.045, -0.18]);
  const turned = distribute("orbit", 4, { ...settings, camera: yaw90 });
  near(turned[0].position, [0, 0, -0.24]);
  near(turned[1].position, [0.18, -0.045, 0]);
  for (const frame of turned) {
    ortho(frame);
    near(frame.matrix.slice(0, 12), yaw90.slice(0, 12));
  }
  const fixed = distribute("orbit", 4, { ...settings, facing: "fixed", camera: yaw90 });
  near(fixed[3].position, turned[3].position);
  near(fixed[3].matrix.slice(0, 12), identity.slice(0, 12));
});

test("spatial path arc inversion and minimum-rotation transport are seek and rank independent", () => {
  const path: Path3 = { start: [0, 0, 0], curves: [[[0, 1, 0], [1, 1, 1], [1, 0, 2]]] };
  const a = distribute("path", 5, { path, normal: [0, 0, 1], facing: "tangent" });
  const later = distribute("path", 13, { path, normal: [0, 0, 1], facing: "tangent" });
  a.forEach((item, i) => {
    ortho(item);
    near(item.matrix, later[i * 3].matrix);
  });
  near(a[0].z, [0, 0, 1]);
  near(a[4].x, [0, -Math.SQRT1_2, Math.SQRT1_2]);
  const samples = [1, 0.25, 0, 0.75, 0.5].map(t => spatialSample(structuredClone(path), t, [0, 0, 1]));
  [4, 1, 0, 3, 2].forEach((i, j) => near(samples[j].axes!.z, a[i].z));
  const h = 1e-5, p = (t: number) => spatialSample(path, t).position;
  const velocity = p(0.5 + h).map((u, i) => (u - p(0.5 - h)[i]) / (2 * h));
  close(Math.hypot(...velocity), spatialLength(path));
  near(velocity.map(v => v / Math.hypot(...velocity)), a[2].x);
  const bent = spatialPath([[0, 0, 0], [0, 3, 4], [5, 3, 4]]);
  close(spatialLength(bent), 10);
  near(spatialSample(bent, 0.7, [1, 0, 0]).axes!.z, [0, -0.6, -0.8]);
});

test("invalid geometry refuses an ambiguous or singular frame", () => {
  assert.throws(() => distribute("grid", 0, { cell: [1, 1], columns: 1 }), { code: "empty_distribution" });
  assert.throws(() => distribute("grid", 1, { cell: [1, 1], columns: 0 }), { code: "columns_invalid" });
  assert.throws(() => distribute("line", 1, { step: [0, 0], facing: "tangent" }), { code: "tangent_undefined" });
  assert.throws(() => distribute("line", 1, { start: [1, 1], step: [1, 1, 1] }), { code: "vector_dimension" });
  assert.throws(() => distribute("orbit", 1, { rx: 2, ry: 1, rz: 1 }), { code: "camera_required" });
  assert.throws(() => distribute("orbit", 1, { rx: 2, ry: 1, rz: 1, dimensions: 2 }), { code: "basis_mismatch" });
  assert.throws(() => distribute("line", 1, { step: [1, 0, 1], facing: "camera", camera: Array(16).fill(0) }), { code: "camera_invalid" });
  assert.throws(() => distribute("ellipse", 4, { rx: 1, ry: 1, tilt: 40, center: [1, 1] }), { code: "basis_mismatch" });
  const corner = spatialPath([[0, 0, 0], [0, 0, 2], [2, 0, 2]]);
  assert.throws(() => spatialSample(corner, 0.5, [1, 0, 0]), { code: "tangent_undefined" });
  assert.throws(() => spatialSample(corner, 0, [0, 0, 1]), { code: "normal_invalid" });
});
