// cue v0.1 — pure math: easing curves, exclusive delta/pin lanes, camera, timeline, explain_pose.
// Everything here is deterministic and side-effect free; the renderer only applies its output.
import type { AnimProp, CameraMove, Easing, Item, Move, Project, Shot, Sound, Transition } from "./schema.js";
import { restValue } from "./schema.js";

// ───────────────────────────── Easing ─────────────────────────────

export const EASING_BEZIERS: Record<Exclude<Extract<Easing, string>, "hold">, [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
  snap: [0.16, 1, 0.3, 1],
  "snap-in": [0.7, 0, 0.84, 0],
  "snap-out": [0.16, 1, 0.3, 1],
  overshoot: [0.34, 1.45, 0.64, 1],
};

/** Evaluate a CSS-style cubic-bezier(x1,y1,x2,y2) at progress x ∈ [0,1]. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const dsx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  // Newton-Raphson, then bisection fallback.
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

/** Map linear progress p ∈ [0,1] through an easing curve. */
export function ease(e: Easing, p: number): number {
  const c = Math.min(1, Math.max(0, p));
  if (e === "hold") return c < 1 ? 0 : 1;
  const b = typeof e === "string" ? EASING_BEZIERS[e] : e;
  if (!b) throw new Error(`unknown easing "${String(e)}"`);
  return cubicBezier(b[0], b[1], b[2], b[3], c);
}

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ───────────────────────────── Lanes ─────────────────────────────

export interface LaneBlockReadout {
  id: string;
  status: "done" | "active" | "future";
  progress: number;          // eased progress 0..1 (raw linear progress in `linear_progress`)
  linear_progress: number;
  delta_or_pin: string;      // human readout, e.g. "Δ -40 → 0" or "pin → 540"
  before: number;            // lane value at the block's start
  after: number;             // lane value at the block's end
}

export interface LaneReadout {
  rest: number;
  blocks: LaneBlockReadout[];
  final: number;
}

/** Sorted blocks for one prop. */
export function laneBlocks(moves: Move[] | undefined, prop: AnimProp): Move[] {
  return (moves ?? []).filter((m) => m.prop === prop).sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

/**
 * Evaluate an exclusive lane at time t (same clock as the moves: shot-local for items, global for sounds).
 *
 * Semantics:
 *  - Each block starts from `base` = rest value (first block) or the previous block's end value.
 *  - delta block: start = base + (from_delta ?? 0), end = base + (to_delta ?? 0).
 *  - pin block:   start = base + (from_delta ?? 0), end = `to` (absolute).
 *  - Before the first block the lane holds the first block's start value (so `from_delta` entrances
 *    are already in place before they play); between blocks it holds the previous end value; after the
 *    last block it holds the last end value.
 */
export function evalLane(rest: number, blocks: Move[], t: number): LaneReadout {
  const out: LaneBlockReadout[] = [];
  let base = rest;
  let value: number | undefined;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const start = base + (b.from_delta ?? 0);
    const end = b.pin ? (b.to as number) : base + (b.to_delta ?? 0);
    const dur = b.end_ms - b.start_ms;
    let lin: number;
    if (t < b.start_ms) lin = 0;
    else if (t >= b.end_ms) lin = 1;
    else lin = dur <= 0 ? 1 : (t - b.start_ms) / dur;
    const status: LaneBlockReadout["status"] = t < b.start_ms ? "future" : t >= b.end_ms ? "done" : "active";
    const eased = ease(b.ease, lin);
    out.push({
      id: b.id,
      status,
      progress: eased,
      linear_progress: lin,
      delta_or_pin: b.pin ? `pin ${fmt(start)} → ${fmt(end)}` : `Δ ${fmt(b.from_delta ?? 0)} → ${fmt(b.to_delta ?? 0)}`,
      before: start,
      after: end,
    });
    if (value === undefined) {
      if (status === "future") value = i === 0 ? start : base;
      else if (status === "active") value = lerp(start, end, eased);
      else if (i === blocks.length - 1) value = end;
    }
    base = end;
  }
  return { rest, blocks: out, final: value ?? (blocks.length ? base : rest) };
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

/** Find overlapping blocks on the same prop. Returns human-readable errors naming both ids. */
export function findLaneOverlaps(moves: Move[] | undefined, ownerLabel: string): string[] {
  const errs: string[] = [];
  const byProp = new Map<string, Move[]>();
  for (const m of moves ?? []) {
    const arr = byProp.get(m.prop) ?? [];
    arr.push(m);
    byProp.set(m.prop, arr);
  }
  for (const [prop, arr] of byProp) {
    const s = [...arr].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1], b = s[i];
      if (a.end_ms > b.start_ms || a.start_ms === b.start_ms) {
        errs.push(`${ownerLabel}: moves "${a.id}" [${a.start_ms}-${a.end_ms}ms] and "${b.id}" [${b.start_ms}-${b.end_ms}ms] overlap on lane "${prop}" (need ${a.id}.end_ms <= ${b.id}.start_ms)`);
      }
    }
  }
  const ids = new Set<string>();
  for (const m of moves ?? []) {
    if (ids.has(m.id)) errs.push(`${ownerLabel}: duplicate move id "${m.id}"`);
    ids.add(m.id);
  }
  return errs;
}

/** Overlaps between camera moves (all camera props share one exclusive lane). */
export function findCameraOverlaps(moves: CameraMove[], shotId: string): string[] {
  const s = [...moves].sort((a, b) => a.start_ms - b.start_ms);
  const errs: string[] = [];
  for (let i = 1; i < s.length; i++) {
    if (s[i - 1].end_ms > s[i].start_ms) {
      errs.push(`shot "${shotId}" camera: moves "${s[i - 1].id}" [${s[i - 1].start_ms}-${s[i - 1].end_ms}ms] and "${s[i].id}" [${s[i].start_ms}-${s[i].end_ms}ms] overlap`);
    }
  }
  return errs;
}

// ───────────────────────────── Item pose ─────────────────────────────

export interface Pose {
  x: number; y: number; w?: number; h?: number;
  scale_x: number; scale_y: number; rotation_deg: number; opacity: number;
  radius?: number; blur: number; draw_progress: number; volume: number;
}

export function itemProp(item: Item, prop: AnimProp, t: number): number {
  return evalLane(restValue(item, prop), laneBlocks(item.moves, prop), t).final;
}

/** Full evaluated pose of an item at shot-local time t. */
export function poseAt(item: Item, t: number): Pose {
  const scale = itemProp(item, "scale", t);
  return {
    x: itemProp(item, "x", t),
    y: itemProp(item, "y", t),
    w: item.w !== undefined || laneBlocks(item.moves, "w").length ? itemProp(item, "w", t) : undefined,
    h: item.h !== undefined || laneBlocks(item.moves, "h").length ? itemProp(item, "h", t) : undefined,
    scale_x: itemProp(item, "scale_x", t) * scale,
    scale_y: itemProp(item, "scale_y", t) * scale,
    rotation_deg: itemProp(item, "rotation_deg", t),
    opacity: clamp(itemProp(item, "opacity", t), 0, 1),
    radius: item.type === "box" ? Math.max(0, itemProp(item, "radius", t)) : undefined,
    blur: Math.max(0, itemProp(item, "blur", t)),
    draw_progress: clamp(itemProp(item, "draw_progress", t), 0, 1),
    volume: Math.max(0, itemProp(item, "volume", t)),
  };
}

/** explain_pose: pure readout of every lane for an item at time t. */
export function explainPose(item: Item, t: number) {
  const props = new Set<AnimProp>(["x", "y", "scale_x", "scale_y", "scale", "rotation_deg", "opacity"]);
  if (item.w !== undefined) props.add("w");
  if (item.h !== undefined) props.add("h");
  if (item.type === "box") props.add("radius");
  if (item.type === "shape") props.add("draw_progress");
  if (item.type === "video") props.add("volume");
  for (const m of item.moves ?? []) props.add(m.prop);
  const rest: Record<string, number> = {};
  const lanes: Record<string, LaneReadout> = {};
  for (const p of props) {
    rest[p] = restValue(item, p);
    lanes[p] = evalLane(rest[p], laneBlocks(item.moves, p), t);
  }
  return { item_id: item.id, time_ms: t, visible: t >= item.start_ms && t < item.end_ms, rest, lanes };
}

// ───────────────────────────── Camera ─────────────────────────────

export interface CameraPose { x: number; y: number; zoom: number; rotation_deg: number }

/** Chained absolute camera moves: each move eases from the previous value to its `to_*` targets. */
export function cameraAt(shot: Shot, t: number): CameraPose {
  const rest = shot.camera?.rest ?? { x: 0, y: 0, zoom: 1, rotation_deg: 0 };
  const cur: CameraPose = { x: rest.x ?? 0, y: rest.y ?? 0, zoom: rest.zoom ?? 1, rotation_deg: rest.rotation_deg ?? 0 };
  const moves = [...(shot.camera?.moves ?? [])].sort((a, b) => a.start_ms - b.start_ms);
  for (const m of moves) {
    if (t < m.start_ms) break;
    const p = t >= m.end_ms ? 1 : ease(m.ease, (t - m.start_ms) / (m.end_ms - m.start_ms));
    if (m.to_x !== undefined) cur.x = lerp(cur.x, m.to_x, p);
    if (m.to_y !== undefined) cur.y = lerp(cur.y, m.to_y, p);
    if (m.to_zoom !== undefined) cur.zoom = lerp(cur.zoom, m.to_zoom, p);
    if (m.to_rotation_deg !== undefined) cur.rotation_deg = lerp(cur.rotation_deg, m.to_rotation_deg, p);
  }
  return cur;
}

// ───────────────────────────── Timeline ─────────────────────────────

/** The transition used between shots[i-1] and shots[i] (incoming transition_in wins over outgoing transition_out). */
export function transitionBetween(prev: Shot | undefined, next: Shot): Transition | undefined {
  if (!prev) return undefined;
  const t = next.transition_in ?? prev.transition_out;
  if (!t || t.type === "cut" || t.duration_ms <= 0) return undefined;
  return t;
}

export interface ShotOffset { id: string; start_ms: number; end_ms: number; transition_in?: Transition }

/** Global placement of every shot; overlapping transitions pull later shots earlier. */
export function shotOffsets(project: Project): ShotOffset[] {
  const out: ShotOffset[] = [];
  let cursor = 0;
  project.shots.forEach((s, i) => {
    const tr = transitionBetween(project.shots[i - 1], s);
    const overlap = tr ? Math.min(tr.duration_ms, s.duration_ms, project.shots[i - 1].duration_ms) : 0;
    const start = cursor - overlap;
    out.push({ id: s.id, start_ms: start, end_ms: start + s.duration_ms, transition_in: tr ? { ...tr, duration_ms: overlap } : undefined });
    cursor = start + s.duration_ms;
  });
  return out;
}

export function totalDuration(project: Project): number {
  const o = shotOffsets(project);
  return o.length ? o[o.length - 1].end_ms : 0;
}

export interface ActiveShot { shot: Shot; index: number; local_ms: number }
export interface GlobalFrame {
  layers: ActiveShot[];               // 1 shot, or 2 during a transition [outgoing, incoming]
  transition?: { type: Transition["type"]; progress: number; duration_ms: number };
}

/** Which shot(s) are on screen at global time T. */
export function activeAt(project: Project, T: number): GlobalFrame {
  const offs = shotOffsets(project);
  const total = offs.length ? offs[offs.length - 1].end_ms : 0;
  const t = clamp(T, 0, Math.max(0, total - 1));
  for (let i = offs.length - 1; i >= 0; i--) {
    const o = offs[i];
    if (t >= o.start_ms) {
      const inc: ActiveShot = { shot: project.shots[i], index: i, local_ms: t - o.start_ms };
      if (o.transition_in && i > 0 && t < o.start_ms + o.transition_in.duration_ms) {
        const prev = offs[i - 1];
        const out: ActiveShot = { shot: project.shots[i - 1], index: i - 1, local_ms: t - prev.start_ms };
        return {
          layers: [out, inc],
          transition: { type: o.transition_in.type, progress: (t - o.start_ms) / o.transition_in.duration_ms, duration_ms: o.transition_in.duration_ms },
        };
      }
      return { layers: [inc] };
    }
  }
  return { layers: project.shots.length ? [{ shot: project.shots[0], index: 0, local_ms: 0 }] : [] };
}

// ───────────────────────────── Media time ─────────────────────────────

/** Source timestamp (ms) a video item shows at shot-local time t. */
export function videoSourceMs(item: { start_ms: number; trim_start_ms?: number; trim_end_ms?: number; speed?: number; freeze_at_ms?: number }, t: number): number {
  if (item.freeze_at_ms !== undefined) return item.freeze_at_ms;
  const src = (item.trim_start_ms ?? 0) + Math.max(0, t - item.start_ms) * (item.speed ?? 1);
  return item.trim_end_ms !== undefined ? Math.min(src, item.trim_end_ms) : src;
}

/** Per-unit progress for text animate_by (index i → eased 0..1) at item-local time. */
export function staggerProgress(localMs: number, stagger: number, duration: number, e: Easing, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(ease(e, (localMs - i * stagger) / duration));
  return out;
}

export type { Sound };
