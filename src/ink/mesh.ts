import libtess from "libtess";
import { InkError, finite, positive } from "./error.js";
import { flatten, type Polyline } from "./path.js";
import type { Outline, Point } from "./outline.js";

const { GluTesselator, gluEnum: GL, windingRule, primitiveType } = libtess;

export interface Mesh {
  positions: Float32Array;
  normals: Float32Array;
  /** Non-indexed triangles, front, rear and side runs in that order. */
  vertexCount: number;
  frontCount: number;
  extruded: boolean;
}
export interface MeshOptions {
  /** Upper bound on projected pixels per local unit. */
  scale?: number;
  extrusion?: number;
  /** Positive weight produces only the stroke pass, independent of fill. */
  weight?: number;
  trim?: Point;
  cap?: "round" | "butt" | "square";
  join?: "round" | "miter" | "bevel";
  miterLimit?: number;
}

const cache = new WeakMap<Outline, Map<string, Mesh>>();

function tessellate(rings: Point[][], boundaryOnly: boolean, vertex: (p: Point, edge: boolean) => void, begin?: () => void, positiveOnly=false) {
  const tess = new GluTesselator();
  tess.gluTessNormal(0, 0, 1);
  tess.gluTessProperty(GL.GLU_TESS_WINDING_RULE, positiveOnly?windingRule.GLU_TESS_WINDING_POSITIVE:windingRule.GLU_TESS_WINDING_NONZERO);
  tess.gluTessProperty(GL.GLU_TESS_BOUNDARY_ONLY, boundaryOnly);
  let boundary = false;
  tess.gluTessCallback(GL.GLU_TESS_BEGIN, type => {
    if (type !== (boundaryOnly ? primitiveType.GL_LINE_LOOP : primitiveType.GL_TRIANGLES)) {
      throw new InkError("tessellation_failed", "Unexpected primitive from tessellator.", { type });
    }
    begin?.();
  });
  // Edge flags force independent triangles and identify only true silhouette
  // edges. Diagonals, coincident contours and overlapping fills get no side wall.
  tess.gluTessCallback(GL.GLU_TESS_EDGE_FLAG, edge => { boundary = edge; });
  tess.gluTessCallback(GL.GLU_TESS_VERTEX, (p: Point) => vertex(p, boundary));
  tess.gluTessCallback(GL.GLU_TESS_COMBINE, ([x, y]) => [x, y]);
  tess.gluTessCallback(GL.GLU_TESS_ERROR, error => {
    throw new InkError("tessellation_failed", "Cannot tessellate this outline.", { error });
  });
  tess.gluTessBeginPolygon(null);
  for (const ring of rings) {
    if (ring.length < 3) continue;
    tess.gluTessBeginContour();
    for (const p of ring) tess.gluTessVertex([p[0], p[1], 0], p);
    tess.gluTessEndContour();
  }
  tess.gluTessEndPolygon();
  tess.gluDeleteTess();
}

/** Orient each independent winding domain before combining glyphs, even after a reflection. */
function fillRings(paths: Polyline[], groups?: number[]): Point[][] {
  const contours = paths.map(p => p.points);
  if (!groups) return contours;
  const result: Point[][] = [];
  let start = 0;
  for (const length of groups) {
    const rings = contours.slice(start, start + length);
    tessellate(rings, true, p => result[result.length - 1].push(p), () => result.push([]));
    start += length;
  }
  return result;
}

const shift = (p: Point, n: Point, t: number): Point => [p[0] + n[0] * t, p[1] + n[1] * t];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];

/**
 * Construct positive-winding rectangles and sectors. Tessellating their union
 * keeps an opaque edge single-covered at crossings, cusps and tight counters.
 */
function strokeRings(paths: Polyline[], radius: number, scale: number, options: MeshOptions): Point[][] {
  const { cap = "butt", join = "round", miterLimit = 4 } = options;
  positive(miterLimit, "miterLimit");
  const rings: Point[][] = [];
  const da = 2 * Math.acos(Math.max(0, 1 - 0.06 / (radius * scale)));
  function sector(center: Point, a: Point, b: Point, angle: number) {
    const n = Math.max(1, Math.ceil(angle / da));
    if (n > 100_000) throw new InkError("geometry_limit", "Stroke cap exceeds the geometry budget.");
    const start = Math.atan2(a[1], a[0]);
    const ring: Point[] = [center, shift(center, a, radius)];
    for (let i = 1; i < n; i++) {
      const t = start + angle * i / n;
      ring.push(shift(center, [Math.cos(t), Math.sin(t)], radius));
    }
    ring.push(shift(center, b, radius));
    rings.push(ring);
  }

  function corner(p: Point, prev: Point, next: Point) {
    const turn = Math.atan2(cross(prev, next), dot(prev, next));
    if (Math.abs(turn) < 1e-12) return;
    const a: Point = turn > 0 ? prev : [-next[0], -next[1]];
    const b: Point = turn > 0 ? next : [-prev[0], -prev[1]];
    if (join === "round") sector(p, a, b, Math.abs(turn));
    else {
      const ring = [p, shift(p, a, radius)];
      if (join === "miter" && 1 / Math.cos(turn / 2) <= miterLimit) {
        ring.push(shift(p, [a[0] + b[0], a[1] + b[1]], radius / (1 + dot(a, b))));
      }
      ring.push(shift(p, b, radius));
      rings.push(ring);
    }
  }

  for (const { points, closed } of paths) {
    const count = closed ? points.length : points.length - 1;
    let first: Point | undefined, prev: Point | undefined;
    for (let i = 0; i < count; i++) {
      let a = points[i], b = points[(i + 1) % points.length];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      if (!length) continue;
      const n: Point = [dy / length, -dx / length];
      if (!first) first = n;
      if (prev) corner(a, prev, n);
      if (!closed && i === 0) {
        if (cap === "round") sector(a, [-n[0], -n[1]], n, Math.PI);
        if (cap === "square") a = shift(a, [n[1], -n[0]], radius);
      }
      if (!closed && i === count - 1) {
        if (cap === "round") sector(b, n, [-n[0], -n[1]], Math.PI);
        if (cap === "square") b = shift(b, [-n[1], n[0]], radius);
      }
      rings.push([shift(a, n, radius), shift(b, n, radius), shift(b, n, -radius), shift(a, n, -radius)]);
      prev = n;
    }
    if (closed && prev && first) corner(points[0], prev, first);
  }
  return rings;
}

function triangles(rings: Point[][], depth: number): Mesh {
  const front: number[] = [], sides: number[] = [], normals: number[] = [];
  const points: Point[] = [], edges: boolean[] = [];
  function wall([ax, ay]: Point, [bx, by]: Point) {
    const dx = bx - ax, dy = by - ay, length = Math.hypot(dx, dy);
    if (!length) return;
    sides.push(ax, ay, 0, bx, by, 0, bx, by, depth, ax, ay, 0, bx, by, depth, ax, ay, depth);
    for (let i = 0; i < 6; i++) normals.push(dy / length, -dx / length, 0);
  }
  tessellate(rings, false, (p, edge) => {
    points.push([Math.fround(p[0]), Math.fround(p[1])]);
    edges.push(edge);
    if (points.length < 3) return;
    const [a, b, c] = points;
    // Scene +Z points away from the camera. Reverse the positive tessellator
    // winding for the front face and retain it for the rear.
    const twiceArea = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (twiceArea > 0) front.push(...a, 0, ...c, 0, ...b, 0);
    if (twiceArea < 0) front.push(...a, 0, ...b, 0, ...c, 0);
    if (depth > 0) {
      if (edges[0]) wall(a, b);
      if (edges[1]) wall(b, c);
      if (edges[2]) wall(c, a);
    }
    points.length = edges.length = 0;
  });
  const backStart = front.length, sideStart = backStart * (depth > 0 ? 2 : 1);
  const positions = new Float32Array(sideStart + sides.length);
  const normalData = new Float32Array(positions.length);
  positions.set(front);
  for (let i = 0; i < front.length; i += 3) {
    normalData[i + 2] = -1;
    if (depth > 0) {
      const j = backStart + i;
      const k = i + (1 - i / 3 % 3) * 6;
      positions[j] = front[k];
      positions[j + 1] = front[k + 1];
      positions[j + 2] = depth;
      normalData[j + 2] = 1;
    }
  }
  positions.set(sides, sideStart);
  normalData.set(normals, sideStart);
  return { positions, normals: normalData, vertexCount: positions.length / 3,
    frontCount: front.length / 3, extruded: depth > 0 };
}

export function mesh(outline: Outline, options: MeshOptions = {}): Mesh {
  const scale = 2 ** Math.ceil(Math.log2(positive(options.scale ?? 1, "scale")));
  const depth = finite(options.extrusion ?? 0, "extrusion"), weight = finite(options.weight ?? 0, "weight");
  if (depth < 0) throw new InkError("extrusion_invalid", "Extrusion must be nonnegative.");
  if (weight < 0) throw new InkError("stroke_invalid", "Stroke weight must be nonnegative.");
  const key = JSON.stringify([scale, depth, weight, options.trim, options.cap, options.join, options.miterLimit]);
  let meshes = cache.get(outline);
  if (!meshes) cache.set(outline, meshes = new Map());
  const known = meshes.get(key);
  if (known) return known;
  const paths = flatten(outline, scale, weight > 0 ? options.trim : undefined);
  const rings = weight > 0 ? strokeRings(paths, weight / 2, scale, options) : fillRings(paths, outline.groups);
  // A stroke assembled from adjacent segments contains many internal edges.
  // Resolve their union before triangulation so only the silhouette is uploaded.
  const edges: Point[][] = [];
  if (weight > 0) {
    tessellate(rings, true, p => edges[edges.length - 1].push(p), () => edges.push([]));
  }
  const result = triangles(weight > 0 ? edges : rings, depth);
  if (meshes.size >= 12) meshes.delete(meshes.keys().next().value!);
  meshes.set(key, result);
  return result;
}

/** Expand the union of projected coverage, including counters and overlapping
 * glyphs. Subtract the round boundary band on erosion using positive winding. */
export function expandedCoverage(projected:Point[][], amount:number, scale:number):Mesh {
  const silhouette=(rings:Point[][],positive=false)=>{
    const edges:Point[][]=[];
    tessellate(rings,true,p=>edges[edges.length-1].push(p),()=>edges.push([]),positive);
    return edges;
  };
  const edges=silhouette(projected);
  const band=strokeRings(edges.map(points=>({points,closed:true})),Math.abs(amount),scale,{});
  if(amount<0)for(const ring of band)ring.reverse();
  return triangles(silhouette([...edges,...band],true),0);
}
