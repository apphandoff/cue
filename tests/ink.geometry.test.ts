import assert from "node:assert/strict";
import { test } from "node:test";
import { bounds, parsePath, shapeOutline, transform, union, type Point } from "../src/ink/outline.js";
import { point, pathLength, tangent, flatten } from "../src/ink/path.js";
import { mesh, type Mesh } from "../src/ink/mesh.js";

function close(actual: number, expected: number, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} differs from ${expected}`);
}
function near(actual: Point, expected: Point) {
  close(actual[0], expected[0]);
  close(actual[1], expected[1]);
}

test("native curves have exact extrema and survive affine transforms", () => {
  const quadratic = parsePath("M0 0 Q10 40 20 10");
  close(bounds(quadratic).bottom, 160 / 7);
  const cubic = parsePath("M0 100 C0 0, 100 0,100 100 Z");
  close(bounds(cubic).top, 25);
  close(pathLength(cubic), 300);
  const turned = transform(cubic, [0, 1, -1, 0, 200, 0]);
  close(bounds(turned).right, 175);
  close(bounds(shapeOutline(turned, { width: 900 })).height, 1200);
  near(bounds(shapeOutline(turned, { width: 900 })).center, [0, 0]);
  const ellipse = shapeOutline("ellipse", { size: [16, 16] });
  close(pathLength(ellipse), Math.PI * 16, 1e-5);
});

test("the parser consumes the entire path without accepting malformed or unbounded data", () => {
  for (const d of ["", "L0 0", "M0 0L", "M0 0 A2 2 2 2", "M0 0Q1 2 3", "M0 0L0 1,,2 3", "M0 0L1e500 2", "M0 0L1 1 !", "M0 0L1 2,Z", "M0 0Z"]) {
    assert.throws(() => parsePath(d), { code: "path_invalid" }, d);
  }
  assert.equal(parsePath("M+.4-2e3L4.5,3Z M1,2 3,4").contours.length, 2);
  assert.throws(() => shapeOutline(parsePath("M0 0 L0 1"), { width: 10 }), { code: "ink_empty" });
});

test("arc inversion preserves non-uniform speed, separate contours and exact trims", () => {
  const path = parsePath("M0 0 C0 0 0 0 100 0 M50 50 L50 150");
  near(point(path, 0.25), [50, 0]);
  near(point(path, 0.5), [50, 50]);
  near(tangent(path, 0), [1, 0]);
  near(tangent(path, 0.75), [0, 1]);
  const trimmed = flatten(path, 2, [0.125, 0.75]);
  assert.equal(trimmed.length, 2);
  near(trimmed[0].points[0], [25, 0]);
  near(trimmed[1].points.at(-1)!, [50, 100]);
  assert.throws(() => tangent(parsePath("M0 0L10 0L10 10"), 0.5), { code: "tangent_undefined" });
  assert.throws(() => tangent(parsePath("M0 0L0 0"), 0), { code: "tangent_undefined" });
  assert.throws(() => flatten(path, 1, [0.7, 0.3]), { code: "trim_invalid" });
  const shape = parsePath("M0 0 C0 100 100 -100 100 0");
  assert.ok(flatten(shape, 10)[0].points.length > flatten(shape, 1)[0].points.length);
  const crop = flatten(shape, 2, [0.14, 0.9])[0];
  near(crop.points[0], point(shape, 0.14, 2));
  near(crop.points.at(-1)!, point(shape, 0.9, 2));
  assert.ok(crop.points.length <= flatten(shape, 2)[0].points.length * 2, "arc brackets must not become stroke geometry");
});

function area({ positions: p, frontCount }: Mesh): number {
  let sum = 0;
  for (let i = 0; i < frontCount * 3; i += 9) {
    const a = (p[i + 3] - p[i]) * (p[i + 7] - p[i + 1]) - (p[i + 4] - p[i + 1]) * (p[i + 6] - p[i]);
    assert.ok(a < 1e-5, `Front triangle wound away from camera (${a})`);
    sum -= a / 2;
  }
  return sum;
}

test("holes, self-intersections and independent winding domains remain single-covered", () => {
  const ring = parsePath("M0 0 12 0 12 12 0 12 Z M2 2 2 10 10 10 10 2 Z");
  close(area(mesh(ring)), 144 - 64);
  const reflected = transform(ring, [-1, 0, 0, 1, 12, 0]);
  close(area(mesh(reflected)), 80);
  close(area(mesh(union([reflected, ring]))), 80);
  const bowtie = parsePath("M0 0 L 10 10 10 0 0 10 Z");
  close(area(mesh(bowtie)), 50);
  assert.equal(mesh(ring), mesh(ring), "identical outline and projection reuse the mesh");
});

test("extrusion has front at zero, positive back, outward normals and no internal walls", () => {
  const path = parsePath("M0 0 10 0 10 10 0 10 Z M2 2 2 8 8 8 8 2 Z");
  const { positions: p, normals: n, frontCount, vertexCount } = mesh(path, { extrusion: 6 });
  assert.equal(vertexCount - 2 * frontCount, 8 * 6);
  assert.equal(n.length, p.length);
  for (let i = 0; i < p.length; i += 9) {
    const a = [p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2]];
    const b = [p[i + 6] - p[i], p[i + 7] - p[i + 1], p[i + 8] - p[i + 2]];
    const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = Math.hypot(...c);
    close((n[i] * c[0] + n[i + 1] * c[1] + n[i + 2] * c[2]) / norm, 1);
    if (i < 3 * frontCount) { close(p[i + 2], 0); close(n[i + 2], -1); }
    else if (i < 6 * frontCount) { close(p[i + 2], 6); close(n[i + 2], 1); }
    else {
      const d = (p[i] - 5) * n[i] + (p[i + 1] - 5) * n[i + 1];
      assert.ok(d === 5 || d === -3, "walls point out of ink and into counters");
    }
  }
});

test("stroke is independent, including exact trims, cap styles and intersecting segments", () => {
  const line = parsePath("M0 0 C0 0 0 0 100 0");
  close(area(mesh(line, { weight: 8, trim: [0.25, 0.75] })), 400);
  close(area(mesh(line, { weight: 8, cap: "square" })), 864);
  close(area(mesh(line, { weight: 8, cap: "round", scale: 30 })), 800 + 16 * Math.PI, 0.05);
  close(area(mesh(parsePath("M0 0L10 0M5 -5 L5 5"), { weight: 2 })), 36);
  const rect = shapeOutline("rect", { size: [100, 40] });
  close(area(mesh(rect, { weight: 4, join: "miter" })), 1120);
  close(area(mesh(rect)), 4000);
  close(area(mesh(rect, { weight: 4, trim: [0, 0] })), 0);
  assert.throws(() => mesh(line, { weight: -1 }), { code: "stroke_invalid" });
});
