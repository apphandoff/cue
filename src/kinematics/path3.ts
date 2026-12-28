import { MotionError, finite } from "./error.js";
import {
  add3, scale3, sub3, dot3, tangentAxes, transport, unit, vector,
  type V3, type Axes,
} from "./axes.js";

/** Native spatial Béziers. Each segment contains its controls, if any, and endpoint. */
export interface Path3 { start: V3; curves: V3[][]; closed?: boolean }
interface Arc {
  start: number; end: number;
  curve: V3[]; from: number; to: number;
  tangentIn: V3; tangentOut: V3;
}
interface Table { length: number; arcs: Arc[]; frameCache: Map<string, Axes[]> }
const tables = new WeakMap<Path3, Table>();

/** Construct a polyline in the same representation as spatial quadratic and cubic paths. */
export function spatialPath(points: readonly (readonly number[])[], closed = false): Path3 {
  if (points.length < 2) throw new MotionError("path_empty", "A spatial path needs at least two points.");
  return { start: vector(points[0], "start", 3), curves: points.slice(1).map(p => [vector(p, "point", 3)]), closed };
}

function value(p: V3[], t: number): V3 {
  const u = 1 - t;
  let current = p;
  while (current.length > 1) {
    const next: V3[] = [];
    for (let i = 1; i < current.length; i++) {
      next.push(add3(scale3(current[i - 1], u), scale3(current[i], t)));
    }
    current = next;
  }
  return current[0];
}

function derivative(curve: V3[]): V3[] {
  return curve.slice(1).map((p, i) => scale3(sub3(p, curve[i]), curve.length - 1));
}

function direction(curve: V3[], t: number): V3 {
  const d = value(derivative(curve), t);
  if (Math.hypot(...d) || (t !== 0 && t !== 1)) return unit(d);
  // Repeated controls at an endpoint can retain a unique one-sided tangent.
  for (let i = 1; i < curve.length; i++) {
    const limit = t === 0 ? sub3(curve[i], curve[0]) : sub3(curve.at(-1)!, curve[curve.length - 1 - i]);
    if (Math.hypot(...limit)) return unit(limit);
  }
  return unit(d);
}

function integrate(d: V3[], a: number, b: number): number {
  if (d.length === 1) return Math.hypot(...d[0]) * (b - a);
  const mid = (a + b) / 2, half = (b - a) / 2;
  const speed = (x: number) => Math.hypot(...value(d, mid + half * x));
  const pair = (x: number) => speed(x) + speed(-x);
  return half * (0.5688888888888889 * speed(0) + 0.4786286704993665 * pair(0.5384693101056831) +
    0.2369268850561891 * pair(0.906179845938664));
}

/** Subdivide by both integral error and turning angle. The frame grid depends only on geometry. */
function table(path: Path3): Table {
  const cached = tables.get(path);
  if (cached) return cached;
  const arcs: Arc[] = [];
  let length = 0;
  function add(curve: V3[]) {
    const d = derivative(curve);
    const subdivide = (from: number, to: number, a: V3, b: V3, total: number, level: number) => {
      if (level > 28 || arcs.length > 250_000) {
        throw new MotionError("path_complexity", "A spatial path cannot be resolved within its sampling budget.");
      }
      const mid = (from + to) / 2, m = direction(curve, mid);
      const left = integrate(d, from, mid), right = integrate(d, mid, to);
      if (Math.abs(total - left - right) > total * 1e-10 ||
          Math.min(dot3(a, m), dot3(b, m)) < 0.99999) {
        subdivide(from, mid, a, m, left, level + 1);
        subdivide(mid, to, m, b, right, level + 1);
      } else {
        const start = length;
        length += left + right;
        arcs.push({ start, end: length, curve, from, to, tangentIn: a, tangentOut: b });
      }
    };
    subdivide(0, 1, direction(curve, 0), direction(curve, 1), integrate(d, 0, 1), 0);
  }
  const start = vector(path.start, "path.start", 3);
  let pos = start;
  for (const segment of path.curves) {
    if (!segment.length || segment.length > 3) {
      throw new MotionError("path_invalid", "A spatial segment takes an endpoint and up to two controls.");
    }
    const points = segment.map(p => vector(p, "path.curve", 3));
    add([pos, ...points]);
    pos = points.at(-1)!;
  }
  if (path.closed && Math.hypot(...sub3(pos, start))) add([pos, start]);
  if (!length) throw new MotionError("path_empty", "Distribution needs a nonempty path.");
  const result = { length, arcs, frameCache: new Map<string, Axes[]>() };
  tables.set(path, result);
  return result;
}

function frameStarts(data: Table, normal: V3): Axes[] {
  const key = normal.join(",");
  const existing = data.frameCache.get(key);
  if (existing) return existing;
  const starts: Axes[] = [];
  let frame = tangentAxes(data.arcs[0].tangentIn, normal);
  for (const arc of data.arcs) {
    frame = transport(frame, arc.tangentIn);
    starts.push(frame);
    frame = transport(frame, arc.tangentOut);
  }
  if (data.frameCache.size >= 4) data.frameCache.delete(data.frameCache.keys().next().value!);
  data.frameCache.set(key, starts);
  return starts;
}

export function spatialLength(path: Path3): number { return table(path).length; }

/** Seek by normalized distance. Supply a normal to request the rotation-minimizing frame. */
export function spatialSample(path: Path3, fraction: number, normal?: V3): { position: V3; axes?: Axes } {
  if (finite(fraction, "fraction") < 0 || fraction > 1) throw new MotionError("fraction_invalid", "Expected an arc fraction in [0,1].");
  const data = table(path), { length, arcs } = data;
  const target = fraction * length;
  let lo = 0, hi = arcs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (target < arcs[mid].end) hi = mid;
    else lo = mid + 1;
  }
  const arc = arcs[lo], d = derivative(arc.curve);
  let a = arc.from, b = arc.to;
  let t = a + (b - a) * (target - arc.start) / (arc.end - arc.start);
  for (let i = 0; i < 40; i++) {
    const delta = integrate(d, arc.from, t) - (target - arc.start);
    if (Math.abs(delta) <= length * 1e-13) break;
    if (delta > 0) b = t;
    else a = t;
    const step = t - delta / Math.hypot(...value(d, t));
    t = step > a && step < b ? step : (a + b) / 2;
  }
  const position = value(arc.curve, t);
  if (!normal) return { position };
  if (lo > 0 && t === arc.from && dot3(arcs[lo - 1].tangentOut, arc.tangentIn) < 1 - 1e-9) {
    throw new MotionError("tangent_undefined", "This spatial corner has no unique tangent.", { fraction });
  }
  const frame = frameStarts(data, normal)[lo];
  return { position, axes: transport(frame, direction(arc.curve, t)) };
}
