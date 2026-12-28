import type { Outline } from "../ink/outline.js";
import { point, tangent } from "../ink/path.js";
import { MotionError, finite } from "./error.js";
import {
  add3, cameraAxes, combine, placement, scale3, tangentAxes, vector,
  type Axes, type Placement, type V3,
} from "./axes.js";
import { spatialSample, type Path3 } from "./path3.js";

export type Rule = "line" | "grid" | "path" | "ellipse" | "orbit";
export type Facing = "fixed" | "tangent" | "camera";
export interface DistributionOptions {
  dimensions?: 2 | 3;
  start?: readonly number[];
  step?: readonly number[];
  cell?: readonly number[];
  columns?: number;
  center?: readonly number[];
  rx?: number;
  ry?: number;
  rz?: number;
  phase?: number;
  sweep?: number;
  tilt?: number;
  facing?: Facing;
  /** Column-major camera-to-parent 4x4. This frame contains no perspective projection. */
  camera?: ArrayLike<number>;
  normal?: readonly number[];
  path?: Outline | Path3;
  closed?: boolean;
  /** Projected pixel limit for path length integration. */
  scale?: number;
}

const identity: Axes = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const radians = (degrees: number, field: string) => finite(degrees, field) * (Math.PI / 180);

function dimensionsFor(rule: Rule, opts: DistributionOptions): 2 | 3 {
  if (opts.dimensions !== undefined) {
    if (opts.dimensions !== 2 && opts.dimensions !== 3) throw new MotionError("vector_dimension", "Expected 2 or 3 axes.");
    return opts.dimensions;
  }
  if (rule === "orbit" || (opts.path && "start" in opts.path) || opts.camera || opts.normal ||
      opts.start?.length === 3 || opts.step?.length === 3 || opts.center?.length === 3) return 3;
  return 2;
}

function radius(value: number | undefined, field: string): number {
  if (typeof value !== "number" || finite(value, field) < 0) {
    throw new MotionError("radius_invalid", "Supply nonnegative radii for this rule.", { field, value });
  }
  return value;
}

/**
 * Evaluate all placement frames from scratch. Ordered slots belong to the caller.
 * Local offsets and rotations multiply on the right of each returned matrix.
 */
export function distribute(rule: Rule, count: number, opts: DistributionOptions): Placement[] {
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new MotionError("empty_distribution", "Distribution needs a nonempty ordered collection.", { count });
  }
  if (count > 1_000_000) throw new MotionError("distribution_limit", "Distribution exceeds the placement budget.", { count });
  const dimensions = dimensionsFor(rule, opts);
  const facing = opts.facing ?? "fixed";
  if (facing !== "fixed" && facing !== "camera" && facing !== "tangent") {
    throw new MotionError("facing_invalid", "Choose fixed, camera or tangent facing.", { facing });
  }
  if (dimensions === 2 && (rule === "orbit" || facing === "camera" || opts.tilt || opts.normal)) {
    throw new MotionError("basis_mismatch", "Camera axes, orbital depth, tilt and spatial normals require a spatial parent.");
  }
  const view = facing === "camera" || rule === "orbit" ? cameraAxes(opts.camera) : identity;
  const base = facing === "camera" ? view : identity;
  const normal = opts.normal ? vector(opts.normal, "normal", 3) : identity.z;
  function pose(p: V3, tangent?: V3, plane = normal): Placement {
    const axes = facing === "tangent" ? tangentAxes(tangent!, plane) : base;
    return placement(p, axes, dimensions);
  }
  const origin: V3 = [0, 0, 0];
  const all = (build: (i: number) => Placement) => Array.from({ length: count }, (_, i) => build(i));
  if (rule === "line") {
    const start = opts.start ? vector(opts.start, "start", dimensions) : origin;
    const step = vector(opts.step, "step", dimensions);
    return all(i => pose(add3(start, scale3(step, i)), step));
  }
  if (rule === "grid") {
    const { columns } = opts;
    if (columns === undefined || !Number.isSafeInteger(columns) || columns < 1) {
      throw new MotionError("columns_invalid", "Grid columns must be a positive integer.", { columns });
    }
    const start = opts.start ? vector(opts.start, "start", dimensions) : origin;
    const [dx, dy] = vector(opts.cell, "cell", 2);
    const along: V3 = columns > 1 ? [dx, 0, 0] : [0, dy, 0];
    return all(i => pose(add3(start, [i % columns * dx, Math.floor(i / columns) * dy, 0]), along));
  }
  if (rule === "path") {
    const path = opts.path;
    if (!path) throw new MotionError("path_missing", "Path distribution requires a measured path.");
    const spatial = "start" in path;
    if (spatial && dimensions === 2) throw new MotionError("basis_mismatch", "A spatial path needs a spatial parent.");
    const closed = opts.closed ?? (spatial ? path.closed : path.contours.every(c => c.closed));
    return all(i => {
      const f = closed ? i / count : count === 1 ? 0 : i / (count - 1);
      if (spatial) {
        const { position, axes } = spatialSample(path, f, facing === "tangent" ? normal : undefined);
        return placement(position, axes ?? base, dimensions);
      }
      const [x, y] = point(path, f, opts.scale);
      if (facing !== "tangent") return placement([x, y, 0], base, dimensions);
      const [tx, ty] = tangent(path, f, opts.scale);
      return pose([x, y, 0], [tx, ty, 0]);
    });
  }
  if (rule !== "ellipse" && rule !== "orbit") throw new MotionError("rule_invalid", "Unknown distribution rule.", { rule });
  const center = opts.center ? vector(opts.center, "center", dimensions) : origin;
  const rx = radius(opts.rx, "rx"), ry = radius(opts.ry, "ry");
  const rz = rule === "orbit" ? radius(opts.rz, "rz") : 0;
  const phase = radians(opts.phase ?? 0, "phase"), sweep = radians(opts.sweep ?? 360, "sweep");
  const tilt = radians(opts.tilt ?? 0, "tilt"), ct = Math.cos(tilt), st = Math.sin(tilt);
  const plane: V3 = rule === "orbit" ? combine(view, 0, rz, ry) : [0, -st, ct];
  return all(i => {
    const angle = phase + sweep * (i / count), c = Math.cos(angle), s = Math.sin(angle);
    const radial: V3 = rule === "orbit" ? combine(view, rx * c, -ry * s, rz * s) : [rx * c, ry * s * ct, ry * s * st];
    const along: V3 = rule === "orbit" ? combine(view, -rx * s, -ry * c, rz * c) : [-rx * s, ry * c * ct, ry * c * st];
    return pose(add3(center, radial), scale3(along, Math.sign(sweep)), plane);
  });
}
