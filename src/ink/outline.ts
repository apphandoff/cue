import { InkError, finite, positive } from "./error.js";

export type Point = [number, number];
export type Affine = [number, number, number, number, number, number];
/** Controls followed by the endpoint. The previous endpoint is the implicit start. */
export type Curve = [Point] | [Point, Point] | [Point, Point, Point];
export interface Contour { start: Point; curves: Curve[]; closed: boolean }
/** Each group is an independent nonzero fill. Union does not cancel counter-rotated objects. */
export interface Outline { contours: Contour[]; groups?: number[] }
export interface Box {
  left: number; top: number; right: number; bottom: number;
  width: number; height: number; center: Point;
}
export interface OutlineShapeOptions { size?: Point; width?: number; radius?: number }

export function box(left: number, top: number, right: number, bottom: number): Box {
  return {
    left, top, right, bottom, width: right - left, height: bottom - top,
    center: [(right + left) / 2, (bottom + top) / 2],
  };
}

export function unionBoxes(boxes: readonly Box[]): Box {
  if (!boxes.length) return box(0, 0, 0, 0);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const b of boxes) {
    left = Math.min(left, b.left);
    top = Math.min(top, b.top);
    right = Math.max(right, b.right);
    bottom = Math.max(bottom, b.bottom);
  }
  return box(left, top, right, bottom);
}

/** Apply SVG/Canvas column-vector coordinates [a,b,c,d,e,f], before flattening. */
export function transform(outline: Outline, matrix: Affine): Outline {
  const [a, b, c, d, e, f] = matrix;
  const apply = ([x, y]: Point): Point => [
    finite(a * x + c * y + e, "x"),
    finite(b * x + d * y + f, "y"),
  ];
  return {
    contours: outline.contours.map(({ start, curves, closed }) => ({
      start: apply(start), curves: curves.map(curve => curve.map(apply) as Curve), closed,
    })),
    ...(outline.groups ? { groups: outline.groups.slice() } : {}),
  };
}

/** Keep the original Béziers and the boundaries between independent winding domains. */
export function union(outlines: readonly Outline[]): Outline {
  const contours: Contour[] = [], groups: number[] = [];
  for (const item of outlines) {
    if (!item.contours.length) continue;
    groups.push(...(item.groups ?? [item.contours.length]));
    for (const contour of item.contours) contours.push(contour);
  }
  return groups.length > 1 ? { contours, groups } : { contours };
}

const arity: Record<string, number> = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };
interface Command { type: string; values: number[]; offset?: number }

function malformed(offset?: number): never {
  throw new InkError("path_invalid", "Invalid absolute path command.", { offset },
    "Start each contour with M. Use coordinate pairs with L, Q, C and an optional closing Z.");
}

function* tokenize(d: string): Iterable<Command> {
  const token = /[MLQCZ]|[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/y;
  let type = "", offset = 0, values: number[] = [];
  let comma = false, allowComma = false;
  for (let i = 0; i < d.length;) {
    if (/\s/.test(d[i])) { i++; continue; }
    if (d[i] === ",") {
      if (comma || !allowComma) malformed(i);
      comma = true;
      i++;
      continue;
    }
    token.lastIndex = i;
    const m = token.exec(d);
    if (!m) malformed(i);
    const value = m[0];
    if (Object.hasOwn(arity, value)) {
      if (comma || (type && !allowComma) || values.length) malformed(i);
      type = value;
      offset = i;
      allowComma = false;
      if (type === "Z") {
        yield { type, values: [], offset };
        type = "";
      }
    } else {
      if (!type || !Number.isFinite(+value)) malformed(i);
      if (!values.length) offset = i;
      values.push(+value);
      comma = false;
      allowComma = true;
      if (values.length === arity[type]) {
        yield { type, values, offset };
        if (type === "M") type = "L";
        values = [];
      }
    }
    i = token.lastIndex;
  }
  if (comma || (type && !allowComma) || values.length) malformed(d.length);
}

export function fromCommands(commands: Iterable<Command>): Outline {
  const contours: Contour[] = [];
  let current: Contour | undefined;
  for (const { type, values, offset } of commands) {
    if (arity[type] !== values.length || !values.every(Number.isFinite)) malformed(offset);
    if (type === "M") {
      current = { start: [values[0], values[1]], curves: [], closed: false };
      contours.push(current);
    } else if (!current) {
      malformed(offset);
    } else if (type === "Z") {
      current.closed = true;
      current = undefined;
    } else {
      const curve: Point[] = [];
      for (let i = 0; i < values.length; i += 2) curve.push([values[i], values[i + 1]]);
      current.curves.push(curve as Curve);
    }
  }
  return { contours };
}

export function parsePath(d: string): Outline {
  if (typeof d !== "string") malformed();
  const result = fromCommands(tokenize(d));
  if (!result.contours.length || result.contours.some(c => !c.curves.length)) malformed();
  return result;
}

/** Scalar Bézier derivative roots. The common degree factor cancels. */
function extrema(a: number, b: number, c: number, d?: number): number[] {
  if (d === undefined) return [(a - b) / (a - 2 * b + c)];
  const p = d - a + 3 * (b - c), q = 2 * (a - 2 * b + c), r = b - a;
  if (p === 0) return [-r / q];
  const disc = q * q - 4 * p * r;
  if (disc < 0) return [];
  // Avoid subtracting nearly equal numbers when a critical point approaches an endpoint.
  const h = -0.5 * (q + (q < 0 ? -1 : 1) * Math.sqrt(disc));
  return [h / p, r / h];
}

export function at(points: readonly Point[], t: number): Point {
  const u = 1 - t, [a, b, c, d] = points;
  if (!c) return [u * a[0] + t * b[0], u * a[1] + t * b[1]];
  const powers = d ? [u ** 3, 3 * u * u * t, 3 * u * t * t, t ** 3] : [u * u, 2 * u * t, t * t];
  let x = 0, y = 0;
  for (let i = 0; i < powers.length; i++) {
    x += points[i][0] * powers[i];
    y += points[i][1] * powers[i];
  }
  return [x, y];
}

export function bounds(outline: Outline): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  function include([x, y]: Point) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  for (const { start, curves } of outline.contours) {
    let a = start;
    include(a);
    for (const curve of curves) {
      const [b, c, d] = curve;
      if (c) {
        for (const axis of [0, 1]) {
          for (const t of extrema(a[axis], b[axis], c[axis], d?.[axis])) {
            if (t > 0 && t < 1) include(at([a, ...curve], t));
          }
        }
      }
      a = curve[curve.length - 1];
      include(a);
    }
  }
  return x0 === Infinity ? box(0, 0, 0, 0) : box(x0, y0, x1, y1);
}

// Sub-quarter arcs preserve a circular silhouette even at extreme delivery zoom.
function arc(contour: Contour, x: number, y: number, rx: number, ry: number, start: number, turns: number) {
  const n = 4 * turns, da = Math.PI / 8, h = 4 / 3 * Math.tan(da / 4);
  const coord = (theta: number, offset = 0): Point => [
    x + (Math.cos(theta) - offset * Math.sin(theta)) * rx,
    y + (Math.sin(theta) + offset * Math.cos(theta)) * ry,
  ];
  for (let i = 0; i < n; i++) {
    const theta = start + i * da;
    contour.curves.push([coord(theta, h), coord(theta + da, -h), coord(theta + da)]);
  }
}

function primitive(kind: "rect" | "ellipse", [w, h]: Point, radius: number): Outline {
  const x = positive(w, "size.x") / 2, y = positive(h, "size.y") / 2;
  if (finite(radius, "radius") < 0) throw new InkError("radius_invalid", "Radius must be nonnegative.");
  const r = Math.min(radius, x, y);
  const contour: Contour = { start: [-x + r, -y], curves: [], closed: true };
  const { curves } = contour;
  if (kind === "ellipse") {
    contour.start = [x, 0];
    arc(contour, 0, 0, x, y, 0, 4);
  } else {
    if (x > r) curves.push([[x - r, -y]]);
    if (r) arc(contour, x - r, -y + r, r, r, -Math.PI / 2, 1);
    if (y > r) curves.push([[x, y - r]]);
    if (r) arc(contour, x - r, y - r, r, r, 0, 1);
    if (x > r) curves.push([[-x + r, y]]);
    if (r) {
      arc(contour, -x + r, y - r, r, r, Math.PI / 2, 1);
      if (y > r) curves.push([[-x, -y + r]]);
      arc(contour, -x + r, -y + r, r, r, Math.PI, 1);
    }
  }
  if (kind === "ellipse" || r) {
    const last = curves[curves.length - 1];
    last[last.length - 1] = contour.start;
  }
  return { contours: [contour] };
}

export function shapeOutline(geometry: "rect" | "ellipse" | Outline, options: OutlineShapeOptions = {}): Outline {
  const { size, width, radius } = options;
  if (size && width !== undefined) throw new InkError("fit_conflict", "Use either size or width.");
  if (typeof geometry === "string") {
    if (geometry !== "rect" && geometry !== "ellipse") throw new InkError("shape_invalid", "Unknown shape.");
    if (!size) throw new InkError("size_required", "Rectangle and ellipse need a size.");
    if (geometry === "ellipse" && radius) throw new InkError("radius_invalid", "Only rectangles have rounded corners.");
    return primitive(geometry, size, radius ?? 0);
  }
  if (radius) throw new InkError("radius_invalid", "Only rectangles have rounded corners.");
  const ink = bounds(geometry);
  const w = size?.[0] ?? width;
  if (w !== undefined && !ink.width || size && !ink.height) {
    throw new InkError("ink_empty", "Cannot fit a zero ink dimension.", { width: ink.width, height: ink.height });
  }
  const sx = w === undefined ? 1 : positive(w, "width") / ink.width;
  const sy = size ? positive(size[1], "height") / ink.height : sx;
  return transform(geometry, [sx, 0, 0, sy, -ink.center[0] * sx, -ink.center[1] * sy]);
}
