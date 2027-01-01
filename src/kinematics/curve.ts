import { MotionError, finite } from "./error.js";

export type Numeric = number | readonly number[];
export type Order = 0 | 1 | 2;
export type Ease = "linear" | "smooth" | "out" | "step" | {
  call: "bezier" | "hermite" | "spring";
  args: readonly Numeric[];
};

function invalid(message: string, observed?: Record<string, unknown>): never {
  throw new MotionError("ease_invalid", message, observed);
}
function undefinedDerivative(order: number, reason: string): never {
  throw new MotionError("derivative_undefined", reason, { order },
    "Sample a smooth segment or choose a finite incoming slope.");
}

export function validateEase(ease: Ease, dimensions?: number): void {
  if (typeof ease === "string") {
    if (!["linear", "smooth", "out", "step"].includes(ease)) invalid("Unknown easing function.", { ease });
    return;
  }
  if (!ease || !Array.isArray(ease.args)) invalid("Expected a named easing function with arguments.");
  const { args } = ease;
  function arity(n: number) {
    if (args.length !== n) invalid("Incorrect easing argument count.", { name: ease, expected: n, actual: args.length });
  }
  function scalar(i: number): number {
    const value = args[i];
    if (typeof value !== "number") invalid("Expected a scalar easing argument.", { index: i });
    return finite(value, "ease.args[" + i + "]");
  }
  function velocity(i: number) {
    const value = args[i];
    if (typeof value === "number") finite(value, "velocity");
    else if (Array.isArray(value) && value.length && (dimensions === undefined || dimensions === value.length)) {
      for (const v of value) finite(v, "velocity");
    } else invalid("Velocity dimensions must match the target.", { index: i, dimensions });
  }
  switch (ease.call) {
    case "bezier": {
      arity(4);
      const x1 = scalar(0), x2 = scalar(2);
      scalar(1);
      scalar(3);
      if (x1 < 0 || x1 > x2 || x2 > 1) invalid("Bézier time controls must satisfy 0 ≤ x1 ≤ x2 ≤ 1.", { x1, x2 });
      return;
    }
    case "hermite":
      arity(2);
      velocity(0);
      velocity(1);
      return;
    case "spring":
      arity(3);
      if (scalar(0) <= 0 || scalar(1) < 0) invalid("Spring frequency must be positive and damping nonnegative.");
      velocity(2);
      return;
    default: invalid("Unknown easing function.", { ease });
  }
}

const component = (v: Numeric, i: number) => typeof v === "number" ? v : v[i];
const h01 = (x: number, d: Order) => d === 0 ? x * x * (3 - 2 * x) : d === 1 ? 6 * x * (1 - x) : 6 - 12 * x;
const h10 = (x: number, d: Order) => d === 0 ? x * (1 - x) ** 2 : d === 1 ? 1 - 4 * x + 3 * x * x : 6 * x - 4;
const h11 = (x: number, d: Order) => d === 0 ? x * x * (x - 1) : d === 1 ? x * (3 * x - 2) : 6 * x - 2;

function cubic(a: number, b: number, u: number, d: Order): number {
  const v = 1 - u;
  if (d === 0) return u * (3 * v * v * a + u * (3 * v * b + u));
  if (d === 1) return 3 * (v * v * a + 2 * v * u * (b - a) + u * u * (1 - b));
  return 6 * (v * (b - 2 * a) + u * (1 - 2 * b + a));
}

function bezier(x: number, x1: number, y1: number, x2: number, y2: number, d: Order): number {
  if (x1 === y1 && x2 === y2) return d === 0 ? x : d === 1 ? 1 : 0;
  // Reflect around (0.5, 0.5) near the right endpoint to retain slope precision.
  if (x > 0.5) {
    const reverse = bezier(1 - x, 1 - x2, 1 - y2, 1 - x1, 1 - y1, d);
    return d === 0 ? 1 - reverse : d === 1 ? reverse : -reverse;
  }
  if (!x && !x1) {
    if (d === 0) return 0;
    if (d === 1 && !y1 && x2) return y2 / x2;
    return undefinedDerivative(d, "A vertical or singular Bézier endpoint has no finite derivative of this order.");
  }
  // Bracket Newton's step to retain precision near flat time handles.
  let lo = 0, hi = 1, u = x;
  for (let i = 0; i < 55; i++) {
    const t = cubic(x1, x2, u, 0);
    if (t === x) break;
    if (t < x) lo = u;
    else hi = u;
    const next = u + (x - t) / cubic(x1, x2, u, 1);
    if (Math.abs(next - u) <= Number.EPSILON * u) break;
    u = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  if (d === 0) return cubic(y1, y2, u, 0);
  const dx = cubic(x1, x2, u, 1), dy = cubic(y1, y2, u, 1);
  if (!dx) return undefinedDerivative(d, "The Bézier time derivative vanishes.");
  if (d === 1) return dy / dx;
  return (cubic(y1, y2, u, 2) * dx - dy * cubic(x1, x2, u, 2)) / (dx ** 3);
}

/** Exact state transition of q'' + 2ζωq' + ω²q = 0, q measured relative to the goal. */
function springState(q0: number, v0: number, w: number, z: number, t: number): [number, number, number] {
  const decay = w * z, w2 = w * w;
  if (!t) return [q0, v0, -w2 * q0 - 2 * decay * v0];
  if (z > 1) {
    // The slow root uses the reciprocal identity, avoiding cancellation at high damping.
    // expm1 retains the divided difference as the two roots converge.
    const sum = z + Math.sqrt(z - 1) * Math.sqrt(z + 1);
    const slow = -w / sum, fast = -w * sum;
    const es = Math.exp(slow * t);
    const s = -es * Math.expm1((fast - slow) * t) / (slow - fast);
    const q = q0 * es + (v0 - slow * q0) * s;
    const v = v0 * es + (fast * v0 - w2 * q0) * s;
    const a = slow * v + fast * (v0 - slow * q0) * Math.exp(fast * t);
    return [q, v, a];
  }
  const wd = w * Math.sqrt((1 - z) * (1 + z)), angle = wd * t;
  const envelope = Math.exp(-decay * t), c = envelope * Math.cos(angle);
  const s = envelope * t * (angle === 0 ? 1 : Math.sin(angle) / angle);
  const q = q0 * c + (v0 + decay * q0) * s;
  const v = v0 * c - (w2 * q0 + decay * v0) * s;
  return [q, v, -w2 * q - 2 * decay * v];
}

function sample(a: number, b: number, elapsed: number, duration: number, ease: Ease, d: Order, i: number,
                endState?: ReturnType<typeof springState>): number {
  if (elapsed < 0 || elapsed > duration || (d === 0 && (elapsed === 0 || elapsed === duration))) {
    return d ? 0 : elapsed <= 0 ? a : b;
  }
  const x = elapsed / duration, delta = b - a, units = duration ** d;
  const start = d === 0 ? a : 0;
  if (ease === "step") {
    if (d && elapsed === duration && a !== b) return undefinedDerivative(d, "A step jump has no derivative.");
    return start;
  }
  if (ease === "linear") return start + delta * (d === 0 ? x : d === 1 ? 1 / duration : 0);
  if (ease === "smooth") return start + delta * h01(x, d) / units;
  if (ease === "out") {
    const f = d === 0 ? x * (3 - 3 * x + x * x) : d === 1 ? 3 * (1 - x) ** 2 : 6 * (x - 1);
    return start + delta * f / units;
  }
  const args = ease.args;
  if (ease.call === "bezier") {
    if (!delta) return start;
    const [x1, y1, x2, y2] = args as number[];
    return start + delta * bezier(x, x1, y1, x2, y2, d) / units;
  }
  if (ease.call === "hermite") {
    const v0 = component(args[0], i), v1 = component(args[1], i);
    if (d === 1 && (elapsed === 0 || elapsed === duration)) return elapsed === 0 ? v0 : v1;
    return start + (delta * h01(x, d) + duration * (v0 * h10(x, d) + v1 * h11(x, d))) / units;
  }
  const w = (args[0] as number) * 2 * Math.PI, z = args[1] as number, velocity = component(args[2], i);
  if (d === 1 && elapsed === duration) return 0;
  const state = springState(-delta, velocity, w, z, elapsed);
  const terminal = endState ?? springState(-delta, velocity, w, z, duration);
  const correction = -h01(x, d) * terminal[0] - h11(x, d) * duration * terminal[1];
  return (d === 0 ? b : 0) + state[d] + correction / units;
}

function checkDuration(duration: number) {
  if (finite(duration, "duration") <= 0) throw new MotionError("key_order", "Segment duration must be positive.", { duration });
}

/** Resolve a scalar segment once for repeated, sample-accurate evaluation. */
export function scalarSegment(a: number, b: number, duration: number, ease: Ease) {
  finite(a, "from");
  finite(b, "to");
  checkDuration(duration);
  validateEase(ease, 1);
  let terminal: ReturnType<typeof springState> | undefined;
  if (typeof ease !== "string") {
    const args = ease.args.map(v => component(v, 0));
    ease = { call: ease.call, args };
    if (ease.call === "spring") terminal = springState(a - b, args[2], args[0] * 2 * Math.PI, args[1], duration);
  }
  return (elapsed: number) => sample(a, b, elapsed, duration, ease, 0, 0, terminal);
}

/**
 * Sample a single resolved segment. Supply rational differences converted to
 * seconds, with order 0 for position, 1 for velocity and 2 for acceleration.
 * At a shared key the evaluator chooses the incoming segment for handoff.
 */
export function curve(p0: number, p1: number, elapsed: number, duration: number, ease?: Ease, order?: Order): number;
export function curve(p0: readonly number[], p1: readonly number[], elapsed: number, duration: number, ease?: Ease, order?: Order): number[];
export function curve(p0: Numeric, p1: Numeric, elapsed: number, duration: number, ease?: Ease, order?: Order): number | number[];
export function curve(p0: Numeric, p1: Numeric, elapsed: number, duration: number, ease: Ease = "smooth", order: Order = 0): number | number[] {
  finite(elapsed, "elapsed");
  checkDuration(duration);
  if (![0, 1, 2].includes(order)) throw new MotionError("derivative_order", "Expected derivative order 0, 1 or 2.");
  const at = (a: number, b: number, i: number) =>
    finite(sample(finite(a, "from"), finite(b, "to"), elapsed, duration, ease, order, i), "curve");
  if (typeof p0 === "number" && typeof p1 === "number") {
    validateEase(ease, 1);
    return at(p0, p1, 0);
  }
  if (!Array.isArray(p0) || !Array.isArray(p1) || !p0.length || p0.length !== p1.length) {
    throw new MotionError("value_shape", "Endpoints must be scalars or vectors of the same dimension.");
  }
  validateEase(ease, p0.length);
  return Array.from(p0, (a, i) => at(a, p1[i], i));
}
