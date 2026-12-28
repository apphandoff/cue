import { MotionError, finite } from "./error.js";

/** RXS-M-XS permutation over one 32-bit PCG state. No mutable generator state. */
export function pcg32(input: number): number {
  if (!Number.isInteger(input) || input < 0 || input > 0xffffffff) throw new MotionError("seed_invalid", "PCG state must be a uint32.");
  const state = (Math.imul(input, 747796405) + 2891336453) >>> 0;
  const word = Math.imul((state >>> ((state >>> 28) + 4)) ^ state, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

export type Seed = number | string;
const encoder = new TextEncoder();

function hash(project: Seed, seed: Seed, key: Seed, lattice?: number[]) {
  for (const value of [project, seed, key]) {
    if (typeof value !== "string" && !Number.isFinite(value)) throw new MotionError("seed_invalid", "Use a string or finite numeric seed.");
  }
  // Typed JSON positions plus UTF-8 lengths avoid delimiter, numeric-key and Unicode ambiguities.
  const data = encoder.encode(JSON.stringify(lattice ? [project, seed, key, lattice] : [project, seed, key]));
  let value = 2166136261;
  for (const byte of data) value = Math.imul(value ^ byte, 16777619);
  return pcg32(value >>> 0) / 4294967296;
}

export function random(projectSeed: Seed, seed: Seed, key: Seed): number {
  return hash(projectSeed, seed, key);
}

/** Smoothstep interpolation over the 2^d neighboring lattice samples, in [0,1). */
export function noise(projectSeed: Seed, seed: Seed, key: Seed, coordinate: number | readonly number[]): number {
  const coords = typeof coordinate === "number" ? [coordinate] : coordinate;
  if (!Array.isArray(coords) || coords.length < 1 || coords.length > 4) {
    throw new MotionError("noise_dimension", "Noise takes between one and four coordinates.");
  }
  const floor = Array.from(coords, x => Math.floor(finite(x, "coordinate")));
  if (!floor.every(x => Number.isSafeInteger(x) && Number.isSafeInteger(x + 1))) {
    throw new MotionError("noise_precision", "Lattice coordinates exceed exact integer precision.");
  }
  const blend = floor.map((x, i) => {
    const t = coords[i] - x;
    return t * t * (3 - 2 * t);
  });
  const node = floor.slice();
  const interpolate = (dimension: number): number => {
    if (dimension === node.length) return hash(projectSeed, seed, key, node);
    node[dimension] = floor[dimension];
    const left = interpolate(dimension + 1);
    if (!blend[dimension]) return left;
    node[dimension]++;
    return left + blend[dimension] * (interpolate(dimension + 1) - left);
  };
  return interpolate(0);
}
