// cue v0.2 — kinetic entrance/exit resolution shared by the scene builder and the page runtime (pure, no deps).
import type { KinState } from "./types.js";

export interface KineticLike {
  type?: string; fade?: boolean; blur_from?: number; blur_to?: number; slide_x?: number; slide_y?: number;
  scale_from?: number; scale_to?: number; rotate_from?: number; mask_sweep?: boolean; mask_direction?: string;
}

/** Per-type defaults, overridden by explicit dials. `size` is the unit's font size / item size scale for distances. */
export function kineticDials(k: KineticLike, size = 100) {
  const t = k.type;
  const d = { fade: true, slide_x: 0, slide_y: 0, scale_from: 1, scale_to: 1, rotate_from: 0, blur_from: 0, blur_to: 0, mask: false, dir: "left" };
  const u = Math.max(24, size);
  switch (t) {
    case "slide": d.slide_x = -u * 0.9; break;
    case "scale": d.scale_from = 0.6; break;
    case "pop": d.scale_from = 0.3; break;
    case "blur": d.blur_from = 24; break;
    case "rise": d.slide_y = u * 0.6; break;
    case "drop": d.slide_y = -u * 0.6; break;
    case "spin": d.rotate_from = -180; d.scale_from = 0.5; break;
    case "mask-sweep": d.mask = true; d.fade = false; break;
    case "rack-focus": d.blur_from = 30; d.scale_from = 1.12; break;
  }
  if (k.fade !== undefined) d.fade = k.fade;
  if (k.slide_x !== undefined) d.slide_x = k.slide_x;
  if (k.slide_y !== undefined) d.slide_y = k.slide_y;
  if (k.scale_from !== undefined) d.scale_from = k.scale_from;
  if (k.scale_to !== undefined) d.scale_to = k.scale_to;
  if (k.rotate_from !== undefined) d.rotate_from = k.rotate_from;
  if (k.blur_from !== undefined) d.blur_from = k.blur_from;
  if (k.blur_to !== undefined) d.blur_to = k.blur_to;
  if (k.mask_sweep !== undefined) d.mask = k.mask_sweep;
  if (k.mask_direction) d.dir = k.mask_direction;
  return d;
}

/** State at eased entrance progress p (0 = start state, 1 = rest). Exits pass 1 - q. */
export function kinState(d: ReturnType<typeof kineticDials>, p: number): KinState {
  const c = Math.max(0, Math.min(1, p));
  const s: KinState = {
    o: d.fade ? c : 1,
    tx: d.slide_x * (1 - p), ty: d.slide_y * (1 - p),
    s: d.scale_from + (d.scale_to - d.scale_from) * p,
    r: d.rotate_from * (1 - p),
    b: Math.max(0, d.blur_from + (d.blur_to - d.blur_from) * c),
  };
  if (d.mask) {
    const h = ((1 - c) * 100).toFixed(3) + "%";
    s.clip = d.dir === "right" ? `inset(0 0 0 ${h})` : d.dir === "up" ? `inset(${h} 0 0 0)` : d.dir === "down" ? `inset(0 0 ${h} 0)` : `inset(0 ${h} 0 0)`;
  }
  return s;
}

export const IDENTITY_KIN: KinState = { o: 1, tx: 0, ty: 0, s: 1, r: 0, b: 0 };

/** CSS for a kinetic state on an inline-block unit / wrapper. */
export function kinCss(s: KinState): Record<string, string> {
  const st: Record<string, string> = {};
  st.opacity = String(+s.o.toFixed(4));
  const tf: string[] = [];
  if (s.tx || s.ty) tf.push(`translate(${s.tx.toFixed(2)}px,${s.ty.toFixed(2)}px)`);
  if (s.r) tf.push(`rotate(${s.r.toFixed(3)}deg)`);
  if (s.s !== 1) tf.push(`scale(${s.s.toFixed(4)})`);
  st.transform = tf.join(" ") || "none";
  st.filter = s.b > 0.01 ? `blur(${s.b.toFixed(2)}px)` : "none";
  st["clip-path"] = s.clip ?? "none";
  if (s.glow) st["text-shadow"] = s.glow;
  return st;
}

export function combineKin(a: KinState, b: KinState): KinState {
  return { o: a.o * b.o, tx: a.tx + b.tx, ty: a.ty + b.ty, s: a.s * b.s, r: a.r + b.r, b: a.b + b.b, clip: b.clip ?? a.clip, glow: b.glow ?? a.glow };
}
