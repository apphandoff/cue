import { MotionError, finite } from "./error.js";

export type V3 = [number, number, number];
export interface Axes { x: V3; y: V3; z: V3 }
export interface Placement extends Axes {
  position: number[];
  /** Column-major transform from member axes into parent coordinates. */
  matrix: number[];
}

export const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale3 = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
export const combine = ({ x, y, z }: Axes, a: number, b: number, c: number): V3 =>
  add3(add3(scale3(x, a), scale3(y, b)), scale3(z, c));

export function vector(value: readonly number[] | undefined, field: string, dimensions: number): V3 {
  if (!Array.isArray(value) || value.length !== dimensions) {
    throw new MotionError("vector_dimension", "Distribution coordinates must share their parent's dimension.",
      { field, dimensions, actual: value?.length });
  }
  return [finite(value[0], field), finite(value[1], field), dimensions === 3 ? finite(value[2], field) : 0];
}

export function unit(v: V3, code = "tangent_undefined"): V3 {
  const size = Math.hypot(...v);
  if (!(size > 0) || !Number.isFinite(size)) {
    throw new MotionError(code, "Cannot orient a frame from a zero or nonfinite axis.", { axis: v },
      "Supply a nonzero tangent and a nonparallel initial normal.");
  }
  return [v[0] / size, v[1] / size, v[2] / size];
}

export function tangentAxes(tangent: V3, normal: V3): Axes {
  const x = unit(tangent);
  const lateral = cross3(unit(normal, "normal_invalid"), x);
  if (Math.hypot(...lateral) < 1e-12) {
    throw new MotionError("normal_invalid", "The initial normal is parallel to the tangent.", { normal, tangent },
      "Use a normal with a nonzero component perpendicular to the first tangent.");
  }
  const y = unit(lateral);
  return { x, y, z: unit(cross3(x, y)) };
}

export function cameraAxes(matrix?: ArrayLike<number>): Axes {
  if (!matrix || matrix.length !== 16) {
    throw new MotionError("camera_required", "Camera alignment needs a camera-to-parent transform.");
  }
  for (let i = 0; i < matrix.length; i++) finite(matrix[i], "camera");
  if (matrix[3] || matrix[7] || matrix[11] || matrix[15] !== 1) {
    throw new MotionError("camera_invalid", "Use an affine camera frame before perspective projection.");
  }
  const x = unit([matrix[0], matrix[1], matrix[2]], "camera_invalid");
  const z = unit(cross3(x, [matrix[4], matrix[5], matrix[6]]), "camera_invalid");
  if (Math.abs(dot3(z, [matrix[8], matrix[9], matrix[10]])) < 1e-14) {
    throw new MotionError("camera_invalid", "The camera-to-parent frame is singular.");
  }
  return { x, y: unit(cross3(z, x)), z };
}

/** Parallel transport one normal by the minimum rotation between adjacent tangents. */
export function transport(previous: Axes, tangent: V3): Axes {
  const x = unit(tangent), v = cross3(previous.x, x), cosine = dot3(previous.x, x);
  if (cosine < -1 + 1e-12) {
    throw new MotionError("tangent_undefined", "A reversing path has no unique minimum-rotation frame.",
      { previous: previous.x, next: x }, "Smooth the cusp or use fixed facing.");
  }
  // Rodrigues' formula with a non-unit cross product. Stable when the turn is tiny.
  const delta = cross3(v, previous.z);
  const normal = add3(previous.z, add3(delta, scale3(cross3(v, delta), 1 / (1 + cosine))));
  return tangentAxes(x, normal);
}

export function placement(position: V3, { x, y, z }: Axes, dimensions: 2 | 3): Placement {
  for (const value of position) finite(value, "position");
  return {
    position: position.slice(0, dimensions), x: [...x], y: [...y], z: [...z],
    matrix: [...x, 0, ...y, 0, ...z, 0, ...position, 1],
  };
}
