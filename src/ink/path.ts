import { InkError, finite, positive } from "./error.js";
import { at, type Contour, type Outline, type Point } from "./outline.js";

type Span = Point[];
interface Arc {
  control: Span; start: number; end: number; contour: number;
  /** Original Bézier and parameter interval. Arc lookup samples must never become stroke vertices. */
  source: Span; from: number; to: number;
}
interface Table { arcs: Arc[]; length: number; scale: number }
export interface Polyline { points: Point[]; closed: boolean }

const tables = new WeakMap<Outline, Table>();
const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];

function* spans({ curves, closed, start }: Contour): Iterable<Span> {
  let a = start;
  for (const curve of curves) {
    yield [a, ...curve];
    a = curve[curve.length - 1];
  }
  if (closed && !same(a, start)) yield [a, start];
}

// de Casteljau subdivision is exact, including for a collinear curve with nonuniform speed.
function split(points: Span, t: number): [Span, Span] {
  const left: Span = [], right: Span = [];
  while (points.length) {
    left.push(points[0]);
    right.push(points[points.length - 1]);
    const next: Span = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      next.push([(1 - t) * a[0] + t * b[0], (1 - t) * a[1] + t * b[1]]);
    }
    points = next;
  }
  return [left, right.reverse()];
}

function derivative(p: Span, t: number): Point {
  const n = p.length - 1;
  const d: Point[] = [];
  for (let i = 0; i < n; i++) {
    d.push([n * (p[i + 1][0] - p[i][0]), n * (p[i + 1][1] - p[i][1])]);
  }
  return n === 1 ? d[0] : at(d, t);
}

function integrate(p: Span, t = 1): number {
  if (p.length === 2) return distance(p[0], p[1]) * t;
  // Five-point Gauss-Legendre on one already length-bounded subcurve.
  const speed = (x: number) => Math.hypot(...derivative(p, t * (1 + x) / 2));
  const pair = (x: number) => speed(x) + speed(-x);
  return t / 2 * (
    0.5688888888888889 * speed(0) +
    0.4786286704993665 * pair(0.5384693101056831) +
    0.2369268850561891 * pair(0.906179845938664)
  );
}

function complexity(): never {
  throw new InkError("geometry_limit", "Path subdivision exceeds the geometry budget.", {},
    "Reduce the projected scale or split this path into smaller contours.");
}

function table(outline: Outline, scale: number): Table {
  positive(scale, "scale");
  const cached = tables.get(outline);
  if (cached && cached.scale === scale) return cached;
  const arcs: Arc[] = [];
  let length = 0;
  // The control polygon and chord bracket the exact length. Split the error budget
  // down the tree so the sum of all leaf errors stays below .02 design pixels.
  const count = outline.contours.reduce((n, c) => n + c.curves.length + 1, 0);
  function add(p: Span, contour: number, budget: number, depth: number, source = p, from = 0, to = 1) {
    if (depth > 28 || arcs.length > 1_000_000) complexity();
    const chord = distance(p[0], p[p.length - 1]);
    let polygon = 0;
    for (let i = 1; i < p.length; i++) polygon += distance(p[i - 1], p[i]);
    if (polygon - chord > budget) {
      const [a, b] = split(p, 0.5);
      const mid = (from + to) / 2;
      add(a, contour, budget / 2, depth + 1, source, from, mid);
      add(b, contour, budget / 2, depth + 1, source, mid, to);
    } else if (polygon > 0) {
      const start = length;
      length += Math.max(chord, Math.min(polygon, integrate(p)));
      arcs.push({ control: p, start, end: length, contour, source, from, to });
    }
  }
  outline.contours.forEach((c, i) => {
    for (const span of spans(c)) add(span, i, 0.02 / (scale * count), 0);
  });
  const result = { arcs, length, scale };
  tables.set(outline, result);
  return result;
}

export function pathLength(outline: Outline, scale = 1): number {
  return table(outline, scale).length;
}

function fraction(f: number): number {
  if (finite(f, "fraction") < 0 || f > 1) {
    throw new InkError("fraction_invalid", "Arc fractions must be in [0,1].", { fraction: f });
  }
  return f;
}

function invert({ control, start, end }: Arc, target: number): number {
  if (target <= start) return 0;
  if (target >= end) return 1;
  let x = (target - start) / (end - start);
  if (control.length === 2) return x;
  let lo = 0, hi = 1;
  for (let i = 0; i < 45; i++) {
    const delta = integrate(control, x) - (target - start);
    if (Math.abs(delta) < (end - start) * 1e-13) return x;
    if (delta < 0) lo = x;
    else hi = x;
    const step = x - delta / Math.hypot(...derivative(control, x));
    x = step > lo && step < hi ? step : (lo + hi) / 2;
  }
  return x;
}

function locate({ arcs, length }: Table, f: number): [number, number] {
  if (!arcs.length) throw new InkError("path_empty", "A point requires a nonzero path length.");
  const target = length * fraction(f);
  let lo = 0, hi = arcs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (target < arcs[mid].end) hi = mid;
    else lo = mid + 1;
  }
  return [lo, invert(arcs[lo], target)];
}

export function point(outline: Outline, f: number, scale = 1): Point {
  const path = table(outline, scale);
  const [i, t] = locate(path, f);
  return at(path.arcs[i].control, t);
}

export function tangent(outline: Outline, f: number, scale = 1): Point {
  const path = table(outline, scale);
  const fail = (): never => {
    throw new InkError("tangent_undefined", "This point has no unique tangent.", { fraction: f },
      "Choose a point on a smooth, nonzero segment.");
  };
  if (!path.length) fail();
  const [i, t] = locate(path, f);
  const direction = (curve: Span, x: number): Point => {
    let [dx, dy] = derivative(curve, x);
    let norm = Math.hypot(dx, dy);
    if (!norm && (x === 0 || x === 1)) {
      // A repeated endpoint still has a well-defined one-sided limit.
      const ordered = x === 0 ? curve : curve.slice().reverse();
      const a = ordered[0], b = ordered.find(p => !same(a, p));
      if (!b) return fail();
      const sign = x === 0 ? 1 : -1;
      dx = sign * (b[0] - a[0]);
      dy = sign * (b[1] - a[1]);
      norm = Math.hypot(dx, dy);
    }
    if (!norm) return fail();
    return [dx / norm, dy / norm];
  };
  const result = direction(path.arcs[i].control, t);
  if (t === 0 && i > 0 && path.arcs[i - 1].contour === path.arcs[i].contour &&
      distance(direction(path.arcs[i - 1].control, 1), result) > 1e-7) fail();
  return result;
}

function lineDistance(p: Point, a: Point, b: Point) {
  const x = b[0] - a[0], y = b[1] - a[1], den = x * x + y * y;
  if (den === 0) return distance(p, a);
  const k = Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / den));
  return Math.hypot(p[0] - a[0] - k * x, p[1] - a[1] - k * y);
}

function flattenSpan(points: Span, tolerance: number, out: Point[], depth = 0): void {
  if (depth > 28 || out.length > 1_000_000) complexity();
  const a = points[0], b = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    // The full control hull bounds the distance, even on an inflected cubic.
    if (lineDistance(points[i], a, b) > tolerance) {
      const [left, right] = split(points, 0.5);
      flattenSpan(left, tolerance, out, depth + 1);
      flattenSpan(right, tolerance, out, depth + 1);
      return;
    }
  }
  if (!same(out[out.length - 1], b)) out.push(b);
}

/** Flatten only after estimating the projection's maximum local magnification. */
export function flatten(outline: Outline, scale = 1, trim: Point = [0, 1]): Polyline[] {
  const tol = 0.08 / positive(scale, "scale");
  if (trim.length !== 2 || fraction(trim[0]) > fraction(trim[1])) {
    throw new InkError("trim_invalid", "Trim needs two increasing arc fractions.", { trim });
  }
  const finish = (points: Point[], closed: boolean) => {
    if (closed && points.length > 1 && same(points[0], points[points.length - 1])) points.pop();
    return { points, closed };
  };
  if (trim[0] === trim[1]) return [];
  if (trim[0] === 0 && trim[1] === 1) {
    return outline.contours.map(c => {
      const points = [c.start];
      for (const p of spans(c)) flattenSpan(p, tol, points);
      return finish(points, c.closed);
    });
  }

  const path = table(outline, scale);
  const right = trim[1] * path.length;
  const paths: Polyline[] = [];
  let contour = -1, points: Point[] = [];
  function flush() {
    if (points.length > 1) {
      const closed = outline.contours[contour].closed && same(points[0], points[points.length - 1]);
      paths.push(finish(points, closed));
    }
  }
  if (!path.arcs.length) return [];
  const [start, u] = locate(path, trim[0]);
  const [end, v] = locate(path, trim[1]);
  const first = path.arcs[start], last = path.arcs[end];
  for (let i = start; i <= end; i++) {
    const arc = path.arcs[i];
    if (arc.start >= right) break;
    if (i > start && arc.source === path.arcs[i - 1].source) continue;
    const a = arc.source === first.source ? first.from + u * (first.to - first.from) : 0;
    const b = arc.source === last.source ? last.from + v * (last.to - last.from) : 1;
    if (a >= b) continue;
    let p = arc.source;
    if (b < 1) p = split(p, b)[0];
    if (a > 0) p = split(p, a / b)[1];
    if (contour !== arc.contour) {
      flush();
      points = [p[0]];
      contour = arc.contour;
    }
    flattenSpan(p, tol, points);
  }
  flush();
  return paths;
}
