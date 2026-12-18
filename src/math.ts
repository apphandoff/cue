// cue v0.2 — pure math: 19 easings + knotted Béziers + dual springs, exclusive lanes (delta/pin/keys/color),
// keyframe fitting, spatial paths, signal bindings, multi-channel camera rig + 11 shake spectra, speed cuts,
// time remap, NLE pieces, staggers, timeline. Deterministic and side-effect free.
import { mixOklab } from "./color.js";
import { itemLane, shotLane, type ResolvedLane } from "./lanes.js";
import { catmullRom, flattenPath, pointAt, polyline, type Pt } from "./path.js";
import type {
  Binding, CameraMove, Easing, Item, Knot, Move, Project, Shot, Sound, Spring, Transition, VideoItem, Piece,
} from "./schema.js";
import { SHAKE_VARIANTS, walkItems } from "./schema.js";
import { coverCamera } from "./optics.js";

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// Authored millisecond edges represent rounded display times. Keep true
// fractional sample times (for ramps and retimes) continuous. The identical
// threshold is used by camera events, shutter clipping and cut inspection.
export const editEdge=(ms:number)=>Number.isInteger(ms)?ms-.5:ms;
export const firstFrameAt=(ms:number,fps:number)=>Math.ceil(editEdge(ms)*fps/1000-1e-7);

// ───────────────────────────── Easing ─────────────────────────────

export const EASING_BEZIERS: Record<string, [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
  snap: [0.16, 1, 0.3, 1],
  "snap-in": [0.7, 0, 0.84, 0],
  "snap-out": [0.22, 1, 0.36, 1],
  overshoot: [0.34, 1.45, 0.64, 1],
  "circ-in": [0.55, 0, 1, 0.45],
  "circ-out": [0, 0.55, 0.45, 1],
  "back-in": [0.36, 0, 0.66, -0.56],
  anticipate: [0.68, -0.6, 0.32, 1.6],
};

const FN_EASINGS: Record<string, (p: number) => number> = {
  // Critically damped unit step, normalized at the requested landing time.
  settle: p => (1-(1+8.8*p)*Math.exp(-8.8*p))/(1-9.8*Math.exp(-8.8)),
  monotone_spline: p => p*p*(3-2*p),
  quint_in: p => p**5,
  expo_out: p => (1-2**(-10*p))/(1-2**-10),
  ease_in: p => ease("ease-in",p),
  ease_out: p => ease("ease-out",p),
  ease_in_out: p => ease("ease-in-out",p),
  hold: (p) => (p < 1 ? 0 : 1),
  smooth: (p) => p * p * p * (p * (p * 6 - 15) + 10),
  "expo-in": (p) => (p <= 0 ? 0 : 2 ** (10 * p - 10)),
  "expo-out": (p) => (p >= 1 ? 1 : 1 - 2 ** (-10 * p)),
  "expo-in-out": (p) => (p <= 0 ? 0 : p >= 1 ? 1 : p < 0.5 ? 2 ** (20 * p - 10) / 2 : (2 - 2 ** (-20 * p + 10)) / 2),
  bounce: (p) => {
    const n1 = 7.5625, d1 = 2.75;
    if (p < 1 / d1) return n1 * p * p;
    if (p < 2 / d1) return n1 * (p -= 1.5 / d1) * p + 0.75;
    if (p < 2.5 / d1) return n1 * (p -= 2.25 / d1) * p + 0.9375;
    return n1 * (p -= 2.625 / d1) * p + 0.984375;
  },
  elastic: (p) => (p <= 0 ? 0 : p >= 1 ? 1 : 2 ** (-10 * p) * Math.sin((p * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1),
};

/** CSS-style cubic-bezier(x1,y1,x2,y2) at progress x ∈ [0,1]. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const dsx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  let t = x;
  for (let i = 0; i < 8; i++) {
    const err = sx(t) - x;
    if (Math.abs(err) < 1e-7) return sy(t);
    const d = dsx(t);
    if (Math.abs(d) < 1e-6) break;
    t -= err / d;
  }
  let lo = 0, hi = 1;
  t = x;
  for (let i = 0; i < 60; i++) {
    const v = sx(t);
    if (Math.abs(v - x) < 1e-7) break;
    if (v < x) lo = t; else hi = t;
    t = (lo + hi) / 2;
  }
  return sy(t);
}

/**
 * Multi-knot piecewise cubic Bézier easing. Implicit endpoints (0,0) and (1,1) unless knots supply x=0 / x=1.
 * A knot's jump_y makes the curve leave that knot from jump_y (a discontinuous step, e.g. stop-motion pops).
 * in/out are handle offsets [dx, dy] relative to the knot; default handles sit 1/3 along the segment.
 */
export function knotEase(knots: Knot[], p: number): number {
  const ks: Knot[] = [...knots].sort((a, b) => a.x - b.x);
  if (ks[0].x > 0) ks.unshift({ x: 0, y: 0 });
  if (ks[ks.length - 1].x < 1) ks.push({ x: 1, y: 1 });
  const x = clamp(p, 0, 1);
  let i = 0;
  while (i < ks.length - 2 && x > ks[i + 1].x) i++;
  const a = ks[i], b = ks[i + 1];
  if (b.x <= a.x) return b.y;
  const ay = a.jump_y ?? a.y;
  const dx = b.x - a.x, dy = b.y - ay;
  const P0: Pt = [a.x, ay];
  const P1: Pt = a.out ? [a.x + a.out[0], ay + a.out[1]] : [a.x + dx / 3, ay + dy / 3];
  const P2: Pt = b.in ? [b.x + b.in[0], b.y + b.in[1]] : [b.x - dx / 3, b.y - dy / 3];
  const P3: Pt = [b.x, b.y];
  const bx = (t: number) => { const u = 1 - t; return u * u * u * P0[0] + 3 * u * u * t * P1[0] + 3 * u * t * t * P2[0] + t * t * t * P3[0]; };
  const by = (t: number) => { const u = 1 - t; return u * u * u * P0[1] + 3 * u * u * t * P1[1] + 3 * u * t * t * P2[1] + t * t * t * P3[1]; };
  let lo = 0, hi = 1, t = (x - a.x) / dx;
  for (let k = 0; k < 50; k++) {
    const v = bx(t);
    if (Math.abs(v - x) < 1e-7) break;
    if (v < x) lo = t; else hi = t;
    t = (lo + hi) / 2;
  }
  return by(t);
}

/**
 * Spring easing. Physics form {stiffness, damping, mass, velocity} is simulated in real seconds over the
 * move's duration (closed-form damped oscillator). Designer form {bounce, bounces, travel, takeoff, side}
 * is fitted to the duration: bounce sets damping, bounces sets how many oscillations fit, travel scales the
 * overshoot, takeoff adds launch velocity, side "under" approaches from below without crossing.
 */
export function springEase(s: Spring, p: number, durMs: number): number {
  const x = clamp(p, 0, 1);
  if (x >= 1) return 1;
  const physics = s.stiffness !== undefined || s.damping !== undefined || s.mass !== undefined || s.velocity !== undefined;
  let y: number;
  if (physics) {
    const k = s.stiffness ?? 170, c = s.damping ?? 26, m = s.mass ?? 1, v0 = s.velocity ?? 0;
    const w0 = Math.sqrt(k / m), zeta = c / (2 * Math.sqrt(k * m));
    const t = x * Math.max(1, durMs) / 1000;
    // displacement from target: d(0) = -1, d'(0) = v0
    let d: number;
    if (zeta < 1) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      d = Math.exp(-zeta * w0 * t) * (-1 * Math.cos(wd * t) + ((v0 - zeta * w0) / wd) * Math.sin(wd * t));
    } else if (zeta === 1) {
      d = Math.exp(-w0 * t) * (-1 + (v0 - w0) * t);
    } else {
      const r1 = -w0 * (zeta - Math.sqrt(zeta * zeta - 1)), r2 = -w0 * (zeta + Math.sqrt(zeta * zeta - 1));
      const c2 = (v0 + r1) / (r2 - r1), c1 = -1 - c2;
      d = c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
    }
    y = 1 + d;
  } else {
    const bounce = s.bounce ?? 0.3, bounces = s.bounces ?? 2, travel = s.travel ?? 1, takeoff = s.takeoff ?? 0;
    const zeta = clamp(1 - bounce, 0.02, 1);
    // decay must bring the envelope to ~0.2% by p = 1
    const decay = 6.2;
    const w0 = decay / zeta;
    const wd = zeta < 1 ? Math.max(Math.PI * (bounces + 0.5), w0 * Math.sqrt(1 - zeta * zeta)) : 0;
    const sigma = zeta * w0;
    const v0 = takeoff * w0 * 2;
    let d: number;
    if (zeta < 1) d = Math.exp(-sigma * x) * (-Math.cos(wd * x) + ((v0 - sigma) / wd) * Math.sin(wd * x));
    else d = Math.exp(-w0 * x) * (-1 + (v0 - w0) * x);
    y = 1 + d;
    if (y > 1) y = 1 + (y - 1) * travel;
    if (s.side === "under") y = 1 - Math.abs(1 - y);
  }
  // blend the last 6% to exactly 1 so blocks always land
  if (x > 0.94) y = lerp(y, 1, (x - 0.94) / 0.06);
  return y;
}

/** Map linear progress p ∈ [0,1] through any easing spec. durMs is needed by physics springs. */
export function ease(e: Easing, p: number, durMs = 1000, presets: Record<string, Easing> = {}, depth = 0): number {
  const c = clamp(p, 0, 1);
  if (typeof e === "string") {
    const fn = FN_EASINGS[e];
    if (fn) return fn(c);
    const b = EASING_BEZIERS[e];
    if (!b) throw new Error(`unknown easing "${e}"`);
    return cubicBezier(b[0], b[1], b[2], b[3], c);
  }
  if (Array.isArray(e)) return cubicBezier(e[0], e[1], e[2], e[3], c);
  if ("custom_bezier" in e) return cubicBezier(...e.custom_bezier,c);
  if ("knots" in e) return knotEase(e.knots, c);
  if ("spring" in e) return springEase(e.spring, c, durMs);
  if ("preset" in e) {
    const pr = presets[e.preset];
    if (!pr) throw new Error(`unknown easing preset "${e.preset}" (saved: ${Object.keys(presets).join(", ") || "none"})`);
    if (depth > 4) throw new Error(`easing preset "${e.preset}" is recursive`);
    return ease(pr, c, durMs, presets, depth + 1);
  }
  throw new Error(`bad easing ${JSON.stringify(e)}`);
}

// ───────────────────────────── Keyframes ─────────────────────────────

export interface KeyPt { t: number; v: number }

/** Fritsch–Carlson monotone cubic Hermite interpolation (no overshoot between keys). */
export function monotoneCubic(keys: KeyPt[], t: number): number {
  const n = keys.length;
  if (t <= keys[0].t) return keys[0].v;
  if (t >= keys[n - 1].t) return keys[n - 1].v;
  let i = 0;
  while (i < n - 2 && t > keys[i + 1].t) i++;
  const slope = (j: number) => (keys[j + 1].v - keys[j].v) / (keys[j + 1].t - keys[j].t);
  const tangent = (j: number): number => {
    if (j === 0) return slope(0);
    if (j === n - 1) return slope(n - 2);
    const a = slope(j - 1), b = slope(j);
    if (a * b <= 0) return 0;
    const h0 = keys[j].t - keys[j - 1].t, h1 = keys[j + 1].t - keys[j].t;
    const w1 = 2 * h1 + h0, w2 = h1 + 2 * h0;
    return (w1 + w2) / (w1 / a + w2 / b);
  };
  const h = keys[i + 1].t - keys[i].t, s = (t - keys[i].t) / h;
  const m0 = tangent(i) * h, m1 = tangent(i + 1) * h;
  const s2 = s * s, s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * keys[i].v + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * keys[i + 1].v + (s3 - s2) * m1;
}

/**
 * set_keyframes fitter: reduce 2..2000 samples to the fewest keys whose monotone-cubic reconstruction stays within
 * `tolerance` of every sample (greedy worst-point insertion). Returns the keys and the achieved max error.
 */
export function fitKeyframes(samples: KeyPt[], tolerance: number): { keys: KeyPt[]; maxError: number } {
  if (samples.length < 2) throw new Error("set_keyframes needs at least 2 samples");
  if (samples.length > 2000) throw new Error("set_keyframes takes at most 2000 samples");
  const s = [...samples].sort((a, b) => a.t - b.t);
  for (let i = 1; i < s.length; i++) if (s[i].t === s[i - 1].t) throw new Error(`duplicate sample time ${s[i].t}`);
  const chosen = new Set<number>([0, s.length - 1]);
  const keysOf = () => [...chosen].sort((a, b) => a - b).map((i) => s[i]);
  let maxErr = Infinity;
  for (let iter = 0; iter < s.length; iter++) {
    const keys = keysOf();
    let worst = -1; maxErr = 0;
    s.forEach((p, i) => {
      if (chosen.has(i)) return;
      const e = Math.abs(monotoneCubic(keys, p.t) - p.v);
      if (e > maxErr) { maxErr = e; worst = i; }
    });
    if (maxErr <= tolerance || worst < 0) break;
    chosen.add(worst);
  }
  return { keys: keysOf(), maxError: +maxErr.toFixed(6) };
}

// ───────────────────────────── Signals ─────────────────────────────

export interface SignalSampler {
  /** Processed (smoothed / attack / release) source value for a binding at global ms, typically 0..1. */
  sample(b: Binding, tGlobalMs: number): number;
}

export interface EvalCtx {
  presets?: Record<string, Easing>;
  signals?: SignalSampler | null;
  /** global ms at shot-local 0 (signals are on the global clock) */
  shotStart?: number;
  /** resolve another item in the same shot (layer_prop bindings, follow_item_id paths, camera align) */
  lookup?: (id: string) => Item | null;
  depth?: number;
}

export function applyBinding(value: number, b: Binding, raw: number): number {
  let v = raw * (b.gain ?? 1) + (b.offset ?? 0);
  if (b.clamp) v = clamp(v, b.clamp[0], b.clamp[1]);
  switch (b.mode ?? "add") {
    case "add": return value + v;
    case "multiply": return value * v;
    case "replace": return v;
  }
}

function bindingRaw(b: Binding, t: number, ctx: EvalCtx): number {
  if (b.source === "layer_prop") {
    const src = ctx.lookup?.(b.source_item_id!);
    if (!src) return 0;
    if ((ctx.depth ?? 0) > 6) return 0;
    const v = laneAt(src, b.source_prop!, t, { ...ctx, depth: (ctx.depth ?? 0) + 1 });
    return typeof v === "number" ? v : 0;
  }
  if (!ctx.signals) return 0;
  return ctx.signals.sample(b, (ctx.shotStart ?? 0) + t);
}

// ───────────────────────────── Lanes ─────────────────────────────

export interface LaneBlockReadout {
  id: string; status: "done" | "active" | "future"; progress: number; linear_progress: number;
  delta_or_pin: string; before: number | string; after: number | string;
}
export interface LaneReadout { rest: number | string; blocks: LaneBlockReadout[]; final: number | string; bindings?: Array<{ id: string; source: string; contribution: number }> }

export function laneBlocks(moves: Move[] | undefined, prop: string): Move[] {
  return (moves ?? []).filter((m) => m.prop === prop).sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

function fmt(n: number | string): string {
  if (typeof n === "string") return n;
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function interp(a: number | string, b: number | string, t: number): number | string {
  if (typeof a === "number" && typeof b === "number") return lerp(a, b, t);
  return mixOklab(String(a), String(b), clamp(t, 0, 1));
}

function keysValue(m: Move, t: number, kind: ResolvedLane["kind"], presets: Record<string, Easing>): number | string {
  const keys = m.keys!;
  if (t <= keys[0].t) return keys[0].v;
  if (t >= keys[keys.length - 1].t) return keys[keys.length - 1].v;
  let i = 0;
  while (i < keys.length - 2 && t > keys[i + 1].t) i++;
  const a = keys[i], b = keys[i + 1];
  const lin = (t - a.t) / (b.t - a.t);
  if (kind === "number" && !a.ease && keys.every((k) => typeof k.v === "number")) return monotoneCubic(keys as KeyPt[], t);
  return interp(a.v, b.v, ease(a.ease ?? m.ease ?? "linear", lin, b.t - a.t, presets));
}

/**
 * Evaluate an exclusive lane at time t (same clock as the moves).
 *  - Each block starts from `base` = rest (first block) or the previous block's end value.
 *  - delta block: start = base + from_delta, end = base + to_delta; pin block: end = `to` (absolute).
 *  - `from` (absolute) overrides the start value; color lanes are absolute (from/to) and blend in OkLab.
 *  - keys blocks interpolate their own keyframes (monotone cubic, or eased per key).
 *  - direction "reverse" plays the block backwards (end → start).
 *  - Before the first block the lane holds the first block's start; between blocks the previous end.
 */
export function evalLane(rest: number | string, blocks: Move[], t: number, kind: ResolvedLane["kind"] = typeof rest === "number" ? "number" : "color", presets: Record<string, Easing> = {}): LaneReadout {
  const out: LaneBlockReadout[] = [];
  let base: number | string = rest;
  let value: number | string | undefined;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    let start: number | string, end: number | string;
    if (b.keys) { start = b.keys[0].v; end = b.keys[b.keys.length - 1].v; }
    else if (kind === "color") {
      start = typeof b.from === "string" ? b.from : base;
      end = typeof b.to === "string" ? b.to : base;
    } else {
      const bn = typeof base === "number" ? base : 0;
      start = typeof b.from === "number" ? b.from : bn + (b.from_delta ?? 0);
      end = b.pin ? (b.to as number) : bn + (b.to_delta ?? 0);
    }
    const rev = b.direction === "reverse";
    const dur = b.end_ms - b.start_ms;
    let lin = t < b.start_ms ? 0 : t >= b.end_ms ? 1 : dur <= 0 ? 1 : (t - b.start_ms) / dur;
    const status: LaneBlockReadout["status"] = t < b.start_ms ? "future" : t >= b.end_ms ? "done" : "active";
    const eased = ease(b.ease ?? "ease-in-out", rev ? 1 - lin : lin, dur, presets);
    const [s0, e0] = rev ? [end, start] : [start, end];
    out.push({ id: b.id, status, progress: eased, linear_progress: lin, delta_or_pin: b.keys ? `keys ×${b.keys.length}` : b.pin || kind === "color" ? `pin ${fmt(start)} → ${fmt(end)}` : `Δ ${fmt(b.from_delta ?? 0)} → ${fmt(b.to_delta ?? 0)}`, before: s0, after: e0 });
    if (value === undefined) {
      if (status === "future") value = i === 0 ? s0 : base;
      else if (status === "active") value = b.keys ? keysValue(b, rev ? b.end_ms - (t - b.start_ms) : t, kind, presets) : rev ? interp(end, start, 1 - eased) : interp(start, end, eased);
      else if (i === blocks.length - 1) value = e0;
    }
    base = e0;
    lin = 0;
  }
  return { rest, blocks: out, final: value ?? (blocks.length ? base : rest) };
}

/** Value of any item lane at shot-local t, including spatial paths (x/y/rotation) and signal bindings. */
export function laneAt(it: Item, prop: string, t: number, ctx: EvalCtx = {}): number | string {
  const info = itemLane(it, prop);
  let v = evalLane(info.rest, laneBlocks(it.moves, prop), t, info.kind, ctx.presets).final;
  if (prop === "x" || prop === "y" || prop === "rotation_deg") {
    const p = positionAt(it, t, ctx);
    if (p) {
      if (prop === "x") v = p.x + ((v as number) - (info.rest as number));
      else if (prop === "y") v = p.y + ((v as number) - (info.rest as number));
      else if (p.orient) v = (v as number) + p.angle_deg;
    }
  }
  for (const b of it.bindings ?? []) {
    if (b.prop !== prop || info.kind !== "number") continue;
    v = applyBinding(v as number, b, bindingRaw(b, t, ctx));
  }
  if (typeof v === "number" && info.min !== undefined) v = Math.max(info.min, v);
  if (typeof v === "number" && info.max !== undefined) v = Math.min(info.max, v);
  return v;
}

export function numLane(it: Item, prop: string, t: number, ctx: EvalCtx = {}): number {
  const v = laneAt(it, prop, t, ctx);
  return typeof v === "number" ? v : 0;
}

/** Shot lane (camera:*, bg:*, fx:*, time_scale) at local t with bindings. */
export function shotLaneAt(s: Shot, prop: string, t: number, ctx: EvalCtx = {}): number | string {
  const info = shotLane(s, prop);
  let v = evalLane(info.rest, laneBlocks(s.moves, prop), t, info.kind, ctx.presets).final;
  for (const b of s.bindings ?? []) if (b.prop === prop && typeof v === "number") v = applyBinding(v, b, bindingRaw(b, t, ctx));
  return v;
}

// ───────────────────────────── Spatial paths ─────────────────────────────

const pathCache = new Map<string, ReturnType<typeof polyline>>();
function polyFor(key: string, build: () => Pt[]) {
  let p = pathCache.get(key);
  if (!p) { p = polyline(build()); if (pathCache.size > 500) pathCache.clear(); pathCache.set(key, p); }
  return p;
}

/** Spatial "position" move: absolute x/y along a Catmull-Rom spline, SVG path, or another path item. */
export function positionAt(it: Item, t: number, ctx: EvalCtx = {}): { x: number; y: number; angle_deg: number; orient: boolean } | null {
  const blocks = laneBlocks(it.moves, "position");
  if (!blocks.length) return null;
  let active = blocks[0];
  for (const b of blocks) if (t >= b.start_ms) active = b;
  const path = active.path!;
  let poly: ReturnType<typeof polyline>;
  if (path.points) poly = polyFor(`pts:${JSON.stringify(path.points)}:${path.closed}`, () => catmullRom(path.points as Pt[], !!path.closed));
  else if (path.d) poly = polyFor(`d:${path.d}`, () => flattenPath(path.d!)[0]?.points ?? [[0, 0]]);
  else {
    const src = ctx.lookup?.(path.follow_item_id!);
    if (!src || src.type !== "path") throw new Error(`followPath: path item "${path.follow_item_id}" not found in this shot`);
    const ox = src.x, oy = src.y;
    poly = polyFor(`f:${src.id}:${src.d}:${ox}:${oy}`, () => (flattenPath(src.d)[0]?.points ?? [[0, 0]]).map(([x, y]) => [x + ox, y + oy] as Pt));
  }
  const dur = active.end_ms - active.start_ms;
  const lin = t < active.start_ms ? 0 : t >= active.end_ms ? 1 : (t - active.start_ms) / dur;
  const rev = active.direction === "reverse";
  const e = ease(active.ease ?? "ease-in-out", rev ? 1 - lin : lin, dur, ctx.presets);
  const pt = pointAt(poly, e);
  return { x: pt.x, y: pt.y, angle_deg: pt.angle_deg + (path.orient_offset_deg ?? 0), orient: !!path.orient };
}

// ───────────────────────────── Item pose ─────────────────────────────

export interface Pose {
  x: number; y: number; z: number; w?: number; h?: number;
  scale_x: number; scale_y: number; rotation_deg: number; rotation_x_deg: number; rotation_y_deg: number;
  skew_x_deg: number; skew_y_deg: number; opacity: number; pivot_x: number; pivot_y: number;
  blur: number; brightness: number; contrast: number; saturation: number; hue_deg: number; grayscale: number; sepia: number; invert: number;
}

export function poseAt(it: Item, t: number, ctx: EvalCtx = {}): Pose {
  const g = (p: string) => numLane(it, p, t, ctx);
  const scale = g("scale");
  const hasW = it.w !== undefined || laneBlocks(it.moves, "w").length > 0;
  const hasH = it.h !== undefined || laneBlocks(it.moves, "h").length > 0;
  return {
    x: g("x"), y: g("y"), z: g("z"), w: hasW ? Math.max(0, g("w")) : undefined, h: hasH ? Math.max(0, g("h")) : undefined,
    scale_x: g("scale_x") * scale * (it.flip_x ? -1 : 1), scale_y: g("scale_y") * scale * (it.flip_y ? -1 : 1),
    rotation_deg: g("rotation_deg"), rotation_x_deg: g("rotation_x_deg"), rotation_y_deg: g("rotation_y_deg"),
    skew_x_deg: g("skew_x_deg"), skew_y_deg: g("skew_y_deg"),
    opacity: clamp(g("opacity"), 0, 1), pivot_x: g("pivot_x"), pivot_y: g("pivot_y"),
    blur: Math.max(0, g("blur")), brightness: g("brightness"), contrast: g("contrast"), saturation: g("saturation"),
    hue_deg: g("hue_deg"), grayscale: g("grayscale"), sepia: g("sepia"), invert: g("invert"),
  };
}

/** explain_pose: readout of every animated/bound lane (+ core transform lanes) for an item at time t. */
export function explainPose(it: Item, t: number, ctx: EvalCtx = {}) {
  const props = new Set<string>(["x", "y", "scale", "scale_x", "scale_y", "rotation_deg", "opacity"]);
  if (it.w !== undefined) props.add("w");
  if (it.h !== undefined) props.add("h");
  for (const m of it.moves ?? []) if (m.prop !== "position") props.add(m.prop);
  for (const b of it.bindings ?? []) props.add(b.prop);
  const rest: Record<string, number | string> = {};
  const lanes: Record<string, LaneReadout> = {};
  for (const p of props) {
    const info = itemLane(it, p);
    rest[p] = info.rest;
    const r = evalLane(info.rest, laneBlocks(it.moves, p), t, info.kind, ctx.presets);
    const final = laneAt(it, p, t, ctx);
    const binds = (it.bindings ?? []).filter((b) => b.prop === p).map((b) => ({ id: b.id, source: b.source + (b.band ? `.${b.band}` : ""), contribution: +(Number(final) - Number(r.final)).toFixed(4) }));
    lanes[p] = { ...r, final, ...(binds.length ? { bindings: binds } : {}) };
  }
  const position = positionAt(it, t, ctx);
  return { item_id: it.id, time_ms: t, visible: t >= it.start_ms && t < it.end_ms, rest, lanes, ...(position ? { spatial_path: position } : {}) };
}

/** Overlapping blocks on the same lane (per prop). */
export function findLaneOverlaps(moves: Move[] | undefined, ownerLabel: string): string[] {
  const errs: string[] = [];
  const byProp = new Map<string, Move[]>();
  for (const m of moves ?? []) { const arr = byProp.get(m.prop) ?? []; arr.push(m); byProp.set(m.prop, arr); }
  for (const [prop, arr] of byProp) {
    const s = [...arr].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1], b = s[i];
      if (a.end_ms > b.start_ms || a.start_ms === b.start_ms) {
        errs.push(`${ownerLabel}: moves "${a.id}" [${a.start_ms}-${a.end_ms}ms] and "${b.id}" [${b.start_ms}-${b.end_ms}ms] overlap on lane "${prop}" (need ${a.id}.end_ms <= ${b.id}.start_ms)`);
      }
    }
  }
  return errs;
}

// ───────────────────────────── Camera rig ─────────────────────────────

export interface CameraPose {
  x: number; y: number; zoom: number; dolly: number; roll_deg: number; orbit_x_deg: number; orbit_y_deg: number;
  pan_deg: number; tilt_deg: number; shake: number; fov_deg: number; mode: "zoom" | "dolly" | "dollyzoom";
  shake_variant: string; shake_speed: number;
  /** procedural shake contribution (already included in x/y/roll/zoom) */
  shake_offset: { x: number; y: number; roll_deg: number; zoom: number };
  /** focal length in px (CSS perspective) */
  perspective: number;
  /** camera → focal plane (z=0) distance in px; z=0 content renders at scale perspective/distance */
  distance: number;
  /** extra zoom-blur strength from whoosh speed cuts (0..1) */
  whoosh: number;
}

const CH = ["x", "y", "zoom", "dolly", "roll_deg", "orbit_x_deg", "orbit_y_deg", "pan_deg", "tilt_deg", "shake", "fov_deg"] as const;
type Ch = (typeof CH)[number];
const CAM_DEFAULT: Record<Ch, number> = { x: 0, y: 0, zoom: 1, dolly: 0, roll_deg: 0, orbit_x_deg: 0, orbit_y_deg: 0, pan_deg: 0, tilt_deg: 0, shake: 0, fov_deg: 40 };

/** Per-channel camera move intervals (channels may override timing/easing). Exported for overlap validation. */
export function cameraChannelBlocks(moves: CameraMove[]): Map<Ch, Array<{ id: string; start: number; end: number; ease: Easing; to?: number; from?: number; align?: string; alignFrom?: string; reset: boolean }>> {
  const out = new Map<Ch, Array<{ id: string; start: number; end: number; ease: Easing; to?: number; from?: number; align?: string; alignFrom?: string; reset: boolean }>>();
  for (const m of moves) {
    const rec = m as unknown as Record<string, unknown>;
    for (const ch of CH) {
      const to = rec[`to_${ch}`] as number | undefined;
      const reset = (m.reset_channels ?? []).includes(ch);
      const aligned = (ch === "x" || ch === "y") && (m.align || m.align_from);
      if (to === undefined && !reset && !aligned && !(ch === "shake" && m.shake_from !== undefined)) continue;
      const o = m.channels?.[ch];
      const arr = out.get(ch) ?? [];
      arr.push({ id: m.id, start: o?.start_ms ?? m.start_ms, end: o?.end_ms ?? m.end_ms, ease: o?.ease ?? m.ease ?? "ease-in-out", to, from: ch === "shake" ? m.shake_from : undefined, align: aligned ? m.align : undefined, alignFrom: aligned ? m.align_from : undefined, reset });
      out.set(ch, arr);
    }
  }
  for (const arr of out.values()) arr.sort((a, b) => a.start - b.start);
  return out;
}

export function findCameraOverlaps(moves: CameraMove[], shotId: string): string[] {
  const errs: string[] = [];
  for (const [ch, arr] of cameraChannelBlocks(moves)) {
    for (let i = 1; i < arr.length; i++) {
      if (arr[i - 1].end > arr[i].start) errs.push(`shot "${shotId}" camera channel "${ch}": moves "${arr[i - 1].id}" [${arr[i - 1].start}-${arr[i - 1].end}ms] and "${arr[i].id}" [${arr[i].start}-${arr[i].end}ms] overlap`);
      if (arr[i].end <= arr[i].start) errs.push(`shot "${shotId}" camera move "${arr[i].id}": channel "${ch}" timing end <= start`);
    }
  }
  return errs;
}

// value-noise for shake (smooth, deterministic)
function hash1(n: number): number { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); }
export function noise1(x: number): number {
  const i = Math.floor(x), f = x - i;
  const u = f * f * (3 - 2 * f);
  return lerp(hash1(i), hash1(i + 1), u) * 2 - 1;
}

/** Shake spectra: per channel [frequency Hz, amplitude] bands. x/y amplitudes are px at 1080p short side. */
export const SHAKE_SPECTRA: Record<(typeof SHAKE_VARIANTS)[number], { x: [number, number][]; y: [number, number][]; r: [number, number][]; z: [number, number][]; step?: number }> = {
  handheld: { x: [[0.6, 9], [1.7, 3.5], [4.3, 0.8]], y: [[0.7, 8], [1.9, 3], [4.9, 0.7]], r: [[0.5, 0.45], [1.4, 0.18]], z: [[0.3, 0.006]] },
  handheldLoose: { x: [[0.35, 22], [1.1, 8], [3.2, 1.5]], y: [[0.4, 18], [1.2, 7]], r: [[0.3, 1.1], [0.9, 0.4]], z: [[0.25, 0.018]] },
  walk: { x: [[0.9, 10], [1.8, 2]], y: [[1.8, 14], [3.6, 3]], r: [[0.9, 0.7]], z: [[0.45, 0.008]] },
  run: { x: [[1.4, 20], [2.8, 6], [7, 2]], y: [[2.8, 26], [5.6, 8]], r: [[1.4, 1.6], [4, 0.4]], z: [[0.7, 0.02]] },
  investigate: { x: [[0.15, 28], [0.5, 6]], y: [[0.12, 16], [0.45, 5]], r: [[0.1, 0.9]], z: [[0.08, 0.05]] },
  carWindow: { x: [[0.25, 14], [9, 1.2]], y: [[0.3, 6], [12, 2.2], [17, 1]], r: [[0.2, 0.5], [8, 0.08]], z: [[0.15, 0.01]] },
  bike: { x: [[1.2, 7], [11, 1.5]], y: [[2.4, 10], [14, 2]], r: [[1.2, 0.9]], z: [[0.6, 0.008]] },
  spaceship: { x: [[0.2, 10], [22, 2.2]], y: [[0.25, 12], [26, 2.6]], r: [[0.08, 2.2], [18, 0.15]], z: [[0.1, 0.02], [20, 0.004]] },
  drift: { x: [[0.08, 26]], y: [[0.07, 20]], r: [[0.05, 1.4]], z: [[0.04, 0.03]] },
  rumble: { x: [[13, 3], [21, 2]], y: [[15, 4], [24, 2.5]], r: [[12, 0.25]], z: [[16, 0.004]] },
  jitter: { x: [[1, 6]], y: [[1, 6]], r: [[1, 0.3]], z: [[1, 0.004]], step: 2 },
};

export function shakeOffset(variant: string, amount: number, speed: number, tMs: number, seed: number, shortSide: number, fps = 30) {
  const sp = SHAKE_SPECTRA[variant as keyof typeof SHAKE_SPECTRA] ?? SHAKE_SPECTRA.handheld;
  if (amount <= 0) return { x: 0, y: 0, roll_deg: 0, zoom: 0 };
  let t = (tMs / 1000) * speed;
  if (sp.step) { const stepS = sp.step / fps; t = Math.floor(t / stepS) * stepS * 11.3; }
  const k = shortSide / 1080;
  const sum = (bands: [number, number][], ch: number) => bands.reduce((s, [f, a], i) => s + a * noise1(t * f + seed * 17.13 + ch * 101.7 + i * 7.31), 0);
  return { x: sum(sp.x, 1) * amount * k, y: sum(sp.y, 2) * amount * k, roll_deg: sum(sp.r, 3) * amount, zoom: sum(sp.z, 4) * amount };
}

/** Multi-channel camera at shot-local t: rest → cuts → per-channel moves → auto camera → bindings → shake. */
export function cameraAt(shot: Shot, t: number, stage: { width: number; height: number; fps?: number }, ctx: EvalCtx = {}): CameraPose {
  const optics=shot.camera?.optics;
  const zoomMix=(a:number,b:number,k:number)=>optics?.log_zoom ? Math.exp(lerp(Math.log(a),Math.log(b),k)) : lerp(a,b,k);
  const rest = shot.camera?.rest ?? {};
  const restRec = rest as Record<string, number | undefined>;
  const cur: Record<Ch, number> = { ...CAM_DEFAULT };
  for (const ch of CH) if (typeof restRec[ch] === "number") cur[ch] = restRec[ch]!;
  const restVals = { ...cur };
  const cuts = [...(shot.camera?.cuts ?? [])].sort((a, b) => a.at_ms - b.at_ms);
  const blocks = cameraChannelBlocks(shot.camera?.moves ?? []);
  const alignXY = (id: string | undefined, at: number): { x: number; y: number } | null => {
    if (!id) return null;
    const it = ctx.lookup?.(id);
    if (!it) return null;
    const p = poseAt(it, at, ctx);
    return { x: p.x + (p.w ?? 0) / 2 - stage.width / 2, y: p.y + (p.h ?? 0) / 2 - stage.height / 2 };
  };
  let shakeVariant: string = rest.shake_variant ?? "handheld";
  let shakeSpeed = rest.shake_speed ?? 1;
  for (const m of shot.camera?.moves ?? []) if (m.start_ms <= t) { if (m.shake_variant) shakeVariant = m.shake_variant; if (m.shake_speed) shakeSpeed = m.shake_speed; }
  let mode: CameraPose["mode"] = rest.mode ?? "zoom";
  for (const m of shot.camera?.moves ?? []) if (m.start_ms <= t && m.mode) mode = m.mode;
  for (const ch of CH) {
    // events: cuts (instant) + moves (eased) on this channel, chronological
    type Ev = { at: number; kind: "cut"; v: number } | { at: number; kind: "move"; b: NonNullable<ReturnType<typeof blocks.get>>[number] };
    const evs: Ev[] = [];
    for (const c of cuts) {
      const cv = (c as Record<string, unknown>)[ch] as number | undefined;
      const al = (ch === "x" || ch === "y") && c.align ? alignXY(c.align, c.at_ms) : null;
      if (cv !== undefined) evs.push({ at: c.at_ms, kind: "cut", v: cv });
      else if (al) evs.push({ at: c.at_ms, kind: "cut", v: ch === "x" ? al.x : al.y });
    }
    for (const b of blocks.get(ch) ?? []) evs.push({ at: b.start, kind: "move", b });
    evs.sort((a, b) => a.at - b.at);
    let v = cur[ch];
    for (const e of evs) {
      if ((e.kind==="cut"?editEdge(e.at):e.at) > t) break;
      if (e.kind === "cut") { v = e.v; continue; }
      const b = e.b;
      let from = b.from ?? v;
      const fromAl = alignXY(b.alignFrom, b.start);
      if (fromAl) from = ch === "x" ? fromAl.x : fromAl.y;
      let to = b.reset ? restVals[ch] : b.to ?? v;
      const al = alignXY(b.align, b.end);
      if (al) to = ch === "x" ? al.x : al.y;
      if (t >= b.end) { v = to; continue; }
      v = (ch==="zoom" ? zoomMix : lerp)(from, to, ease(b.ease, (t - b.start) / (b.end - b.start), b.end - b.start, ctx.presets));
      break;
    }
    cur[ch] = v;
  }
  // auto camera (punch-ins on speech phrases)
  const auto = shot.camera?.auto;
  if (auto && auto.points.length) {
    const tr = auto.style === "calm" ? 700 : auto.style === "balanced" ? 380 : 140;
    const ez: Easing = auto.style === "snappy" ? "snap" : "ease-in-out";
    let prev = { zoom: 1, x: 0, y: 0 }, val = { zoom: 1, x: 0, y: 0 };
    for (const p of auto.points) {
      if (p.t > t) break;
      const k = ease(ez, (t - p.t) / tr, tr);
      val = { zoom: zoomMix(prev.zoom, p.zoom, k), x: lerp(prev.x, p.x, k), y: lerp(prev.y, p.y, k) };
      prev = { zoom: p.zoom, x: p.x, y: p.y };
    }
    cur.zoom *= val.zoom; cur.x += val.x; cur.y += val.y;
  }
  if (optics) {
    const journey=optics.spline_journey, drift=optics.continuous_drift, wiggle=optics.handheld_wiggle;
    if (journey) {
      const interp=(key:"pan_x"|"pan_y"|"rotation_deg"|"zoom")=>monotoneCubic(journey.map(pt=>({t:pt.t,v:key==="zoom"?Math.log(pt.zoom):pt[key]??0})),t);
      cur.x+=interp("pan_x");cur.y+=interp("pan_y");
      cur.zoom*=Math.exp(interp("zoom"));cur.roll_deg+=interp("rotation_deg");
    }
    const push=(a:number,d:number)=>{cur.x+=d*Math.cos(a*Math.PI/180);cur.y+=d*Math.sin(a*Math.PI/180);};
    if(drift)push(drift.direction,drift.speed*t/1000);
    if(wiggle){
      const x=t*wiggle.frequency_hz/1000+wiggle.seed*79.123;
      cur.x+=wiggle.amplitude_px*noise1(x);cur.y+=wiggle.amplitude_px*noise1(x+30.72);
    }
    for (const impact of optics.impact_shake??[]) if(t>=impact.at_ms) {
      const dt=t-impact.at_ms;
      push(impact.direction,impact.intensity_px*Math.cos(dt*0.055)*Math.exp(-4*dt/impact.decay_ms));
    }
  }
  // bindings on camera:<channel>
  for (const b of shot.bindings ?? []) {
    const m = /^camera:(.+)$/.exec(b.prop);
    if (m && (CH as readonly string[]).includes(m[1])) cur[m[1] as Ch] = applyBinding(cur[m[1] as Ch], b, bindingRaw(b, t, ctx));
  }
  const shortSide = Math.min(stage.width, stage.height);
  const sh = shakeOffset(shakeVariant, clamp(cur.shake, 0, 1), shakeSpeed, t, rest.shake_seed ?? 7, shortSide, stage.fps);
  // optics: p0 = focal length (px) for the fov; the camera sits `distance` px in front of the z=0 focal plane.
  // dolly moves the camera (dolly 1 = halfway to the plane). zoom mode turns dolly into lens zoom; dollyzoom widens the
  // fov while dollying so the focal plane keeps its size and only depth/parallax changes (Vertigo effect).
  const p0 = stage.height / 2 / Math.tan(((clamp(cur.fov_deg, 10, 120) / 2) * Math.PI) / 180);
  const dist = p0 * (1 - 0.5 * clamp(cur.dolly, -2, 1.8));
  let perspective = p0, distance = dist, zoomMul = 1, fov = cur.fov_deg;
  if (mode === "zoom") { distance = p0; zoomMul = p0 / dist; }
  else if (mode === "dollyzoom") { perspective = dist; fov = (2 * Math.atan(stage.height / 2 / dist) * 180) / Math.PI; }
  const whoosh = speedCutWhoosh(shot, t);
  const pose:CameraPose = {
    x: cur.x + sh.x, y: cur.y + sh.y, zoom: Math.max(0.01, cur.zoom * zoomMul * (1 + sh.zoom) * (1 + whoosh * 0.12)), dolly: cur.dolly,
    roll_deg: cur.roll_deg + sh.roll_deg, orbit_x_deg: cur.orbit_x_deg, orbit_y_deg: clamp(cur.orbit_y_deg, -85, 85),
    pan_deg: cur.pan_deg, tilt_deg: clamp(cur.tilt_deg, -85, 85), shake: cur.shake, fov_deg: fov, mode,
    shake_variant: shakeVariant, shake_speed: shakeSpeed, shake_offset: sh, perspective, distance, whoosh,
  };
  if(optics?.overscan_clamp)coverCamera(pose,stage.width,stage.height);
  return pose;
}

// ───────────────────────────── Speed cuts & time remap ─────────────────────────────

function speedCutRate(shot: Shot, t: number): number {
  let rate = 1;
  for (const sc of shot.speed_cuts ?? []) {
    const D = sc.duration_ms;
    const k = sc.curve === "snap" ? (p: number) => ease("snap", p) : (p: number) => ease("expo-out", p);
    if (sc.side === "in" && t < D) rate *= 1 + (sc.ratio - 1) * (1 - k(t / D));
    if (sc.side === "out" && t > shot.duration_ms - D) rate *= 1 + (sc.ratio - 1) * k((t - (shot.duration_ms - D)) / D);
  }
  return rate;
}

/** 0..1 "whoosh" strength for whoosh-mode speed cuts (drives zoom punch + directional blur). */
export function speedCutWhoosh(shot: Shot, t: number): number {
  let w = 0;
  for (const sc of shot.speed_cuts ?? []) {
    if (sc.mode !== "whoosh") continue;
    const r = speedCutRate({ ...shot, speed_cuts: [sc] }, t);
    w = Math.max(w, (r - 1) / (sc.ratio - 1));
  }
  return clamp(w, 0, 1);
}

/**
 * Content time for shot-local display time t: integrates speed cuts × the shot's `time_scale` lane,
 * then quantizes to `animate_on` step frames.
 */
export function contentTime(shot: Shot, t: number, fps: number, ctx: EvalCtx = {}): number {
  const hasScale = (shot.moves ?? []).some((m) => m.prop === "time_scale") || (shot.bindings ?? []).some((b) => b.prop === "time_scale");
  let tau = t;
  if (hasScale || (shot.speed_cuts ?? []).length) {
    const step = 5;
    tau = 0;
    for (let s = 0; s < t; s += step) {
      const dt = Math.min(step, t - s), mid = s + dt / 2;
      const scale = hasScale ? Math.max(0, Number(shotLaneAt(shot, "time_scale", mid, ctx))) : 1;
      tau += dt * scale * speedCutRate(shot, mid);
    }
  }
  if (shot.animate_on && shot.animate_on > 1) {
    const hold = (shot.animate_on * 1000) / fps;
    tau = Math.floor(tau / hold + 1e-6) * hold;
  }
  return tau;
}

// ───────────────────────────── Timeline ─────────────────────────────

export function transitionBetween(prev: Shot | undefined, next: Shot): Transition | undefined {
  if (!prev) return undefined;
  const t = next.transition_in ?? prev.transition_out;
  if (!t || t.type === "cut" || t.duration_ms <= 0) return undefined;
  return t;
}

export interface ShotOffset { id: string; start_ms: number; end_ms: number; transition_in?: Transition }

export function shotOffsetsOf(shots: Shot[]): ShotOffset[] {
  const out: ShotOffset[] = [];
  let cursor = 0;
  shots.forEach((s, i) => {
    const tr = transitionBetween(shots[i - 1], s);
    const overlap = tr ? Math.min(tr.duration_ms, s.duration_ms, shots[i - 1].duration_ms) : 0;
    const start = cursor - overlap;
    out.push({ id: s.id, start_ms: start, end_ms: start + s.duration_ms, transition_in: tr ? { ...tr, duration_ms: overlap } : undefined });
    cursor = start + s.duration_ms;
  });
  return out;
}
export const shotOffsets = (p: Project) => shotOffsetsOf(p.shots);
export function totalDurationOf(shots: Shot[]): number { const o = shotOffsetsOf(shots); return o.length ? o[o.length - 1].end_ms : 0; }
export const totalDuration = (p: Project) => totalDurationOf(p.shots);

export function shotStartMs(p: Project, shotId: string): number {
  const o = shotOffsets(p).find((x) => x.id === shotId);
  if (!o) throw new Error(`shot "${shotId}" is not on the main timeline`);
  return o.start_ms;
}

export interface ActiveShot { shot: Shot; index: number; local_ms: number; start_ms: number }
export interface GlobalFrame { layers: ActiveShot[]; transition?: { type: Transition["type"]; progress: number; duration_ms: number } }

export function activeAtShots(shots: Shot[], T: number): GlobalFrame {
  const offs = shotOffsetsOf(shots);
  const total = offs.length ? offs[offs.length - 1].end_ms : 0;
  const t = clamp(T, 0, Math.max(0, total - 1));
  for (let i = offs.length - 1; i >= 0; i--) {
    const o = offs[i];
    if (Math.round(t) >= o.start_ms) {
      const inc: ActiveShot = { shot: shots[i], index: i, local_ms: Math.max(0,t - o.start_ms), start_ms: o.start_ms };
      if (o.transition_in && i > 0 && Math.round(t) < o.start_ms + o.transition_in.duration_ms) {
        const prev = offs[i - 1];
        return { layers: [{ shot: shots[i - 1], index: i - 1, local_ms: t - prev.start_ms, start_ms: prev.start_ms }, inc], transition: { type: o.transition_in.type, progress: inc.local_ms / o.transition_in.duration_ms, duration_ms: o.transition_in.duration_ms } };
      }
      return { layers: [inc] };
    }
  }
  return { layers: shots.length ? [{ shot: shots[0], index: 0, local_ms: 0, start_ms: 0 }] : [] };
}
export const activeAt = (p: Project, T: number) => activeAtShots(p.shots, T);

/** Global start of a sound (shot-anchored sounds ripple with their shot; peak-aligned sounds land their peak on the start). */
export function soundStart(p: Project, s: Sound): number {
  let start = s.start_ms ?? 0;
  if (s.anchor_shot_id) {
    const o = shotOffsets(p).find((x) => x.id === s.anchor_shot_id);
    start = (o ? o.start_ms : 0) + (s.anchor_offset_ms ?? 0);
  }
  if (s.align === "peak" && s.peak_ms !== undefined) start -= Math.max(0, (s.peak_ms - (s.trim_start_ms ?? 0)) / (s.speed ?? 1));
  return Math.round(start);
}

// ───────────────────────────── NLE pieces ─────────────────────────────

export function pieceDuration(pc: Piece): number {
  if (pc.hold_ms !== undefined) return pc.hold_ms;
  if (pc.src_out_ms === undefined) return Infinity;
  return (pc.src_out_ms - pc.src_in_ms) / (pc.speed ?? 1);
}

/** Timeline layout of a video's pieces: [{index, start (item-local ms), end}]. */
export function pieceLayout(v: VideoItem): Array<{ index: number; start: number; end: number; piece: Piece }> {
  let cur = 0;
  return v.pieces.map((piece, index) => { const d = pieceDuration(piece); const r = { index, start: cur, end: cur + d, piece }; cur += d; return r; });
}

/** Source ms + piece index a video item shows at shot-local time t. */
export function videoSourceAt(v: VideoItem, t: number): { src_ms: number; piece: number } {
  const off = Math.max(0, t - v.start_ms);
  for (const L of pieceLayout(v)) {
    if (off < (L.piece.ramp?L.end:editEdge(L.end)) || L.index === v.pieces.length - 1) {
      const pc = L.piece, local = Math.max(0, off - L.start);
      if (pc.hold_ms !== undefined) return { src_ms: pc.src_in_ms, piece: L.index };
      const sp = pc.speed ?? 1;
      if (pc.reversed) return { src_ms: Math.max(pc.src_in_ms, (pc.src_out_ms ?? pc.src_in_ms) - local * sp), piece: L.index };
      const src = pc.src_in_ms + local * sp;
      return { src_ms: pc.src_out_ms !== undefined ? Math.min(src, pc.src_out_ms) : src, piece: L.index };
    }
  }
  return { src_ms: v.pieces[0]?.src_in_ms ?? 0, piece: 0 };
}
export const videoSourceMs = (v: VideoItem, t: number) => videoSourceAt(v, t).src_ms;

// ───────────────────────────── Staggers ─────────────────────────────

export function seededShuffle(n: number, seed: number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  let s = (seed * 9301 + 49297) % 233280 || 1;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * Start offset (ms) of unit i of n under a stagger: order forward|reverse|random|center, pacing
 * even|slow-down|speed-up|bezier (cumulative pacing curve over rank).
 */
export function staggerOffsets(n: number, delayMs: number, order: string = "forward", pacing: string = "even", seed = 1, bez?: [number, number, number, number]): number[] {
  if (n <= 0) return [];
  let rank: number[];
  if (order === "reverse") rank = Array.from({ length: n }, (_, i) => n - 1 - i);
  else if (order === "random") { const perm = seededShuffle(n, seed); rank = new Array(n); perm.forEach((u, r) => (rank[u] = r)); }
  else if (order === "center") { const c = (n - 1) / 2; rank = Array.from({ length: n }, (_, i) => Math.round(Math.abs(i - c) * 2) / 2); const mx = Math.max(...rank, 1e-9); rank = rank.map((r) => (r / mx) * (n - 1)); }
  else rank = Array.from({ length: n }, (_, i) => i);
  const total = delayMs * (n - 1);
  const f = (x: number) => pacing === "slow-down" ? x ** 1.7 : pacing === "speed-up" ? x ** 0.6 : pacing === "bezier" && bez ? cubicBezier(bez[0], bez[1], bez[2], bez[3], x) : x;
  return rank.map((r) => (n === 1 ? 0 : f(r / (n - 1)) * total));
}

// ───────────────────────────── misc ─────────────────────────────

export function collectIds(p: Project): Set<string> {
  const ids = new Set<string>();
  const shots = [...p.shots, ...p.comps.flatMap((c) => c.shots)];
  for (const c of p.comps) ids.add(c.id);
  for (const s of shots) {
    ids.add(s.id);
    for (const m of s.camera?.moves ?? []) ids.add(m.id);
    for (const c of s.camera?.cuts ?? []) ids.add(c.id);
    for (const e of s.effects ?? []) ids.add(e.id);
    for (const m of s.moves ?? []) ids.add(m.id);
    for (const b of s.bindings ?? []) ids.add(b.id);
    for (const sc of s.speed_cuts ?? []) ids.add(sc.id);
    walkItems(s.items, (it) => {
      ids.add(it.id);
      for (const m of it.moves ?? []) ids.add(m.id);
      for (const b of it.bindings ?? []) ids.add(b.id);
      for (const e of it.effects ?? []) ids.add(e.id);
      for (const f of it.fills ?? []) ids.add(f.id);
      for (const sh of it.shadows ?? []) ids.add(sh.id);
    });
  }
  for (const s of p.sounds) { ids.add(s.id); for (const m of s.moves ?? []) ids.add(m.id); }
  for (const m of p.markers) ids.add(m.id);
  for (const tr of p.splices??[]) ids.add(tr.id);
  for (const c of p.components) ids.add(c.id);
  return ids;
}

export type { Sound };
