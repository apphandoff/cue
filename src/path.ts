// cue v0.2 — SVG path parsing, flattening, arc-length sampling, Catmull-Rom splines (spatial motion paths, followPath,
// arrange_frame path layouts, path masks, get_path_data).

export type Pt = [number, number];
export interface Subpath { points: Pt[]; closed: boolean }

const NUM = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

interface Cmd { c: string; a: number[] }
export function tokenizePath(d: string): Cmd[] {
  const out: Cmd[] = [];
  const re = /([MLHVCSQTAZmlhvcsqtaz])([^MLHVCSQTAZmlhvcsqtaz]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(d))) {
    const nums = (m[2].match(NUM) ?? []).map(Number);
    out.push({ c: m[1], a: nums });
  }
  if (!out.length) throw new Error(`invalid SVG path data "${d.slice(0, 40)}"`);
  return out;
}

const ARITY: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

function cubicPts(p0: Pt, p1: Pt, p2: Pt, p3: Pt, n: number, out: Pt[]): void {
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
}

function arcPts(p0: Pt, rx: number, ry: number, phiDeg: number, large: number, sweep: number, p1: Pt, out: Pt[]): void {
  if (rx === 0 || ry === 0) { out.push(p1); return; }
  const phi = (phiDeg * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2;
  const x1 = cos * dx + sin * dy, y1 = -sin * dx + cos * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const sign = large === sweep ? -1 : 1;
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const co = sign * Math.sqrt(Math.max(0, num / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
  const cx1 = (co * rx * y1) / ry, cy1 = (-co * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (p0[0] + p1[0]) / 2, cy = sin * cx1 + cos * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(4, Math.ceil(Math.abs(dt) / (Math.PI / 16)));
  for (let i = 1; i <= n; i++) {
    const t = t1 + (dt * i) / n;
    const ex = rx * Math.cos(t), ey = ry * Math.sin(t);
    out.push([cos * ex - sin * ey + cx, sin * ex + cos * ey + cy]);
  }
}

/** Flatten SVG path data into polylines (one per subpath). */
export function flattenPath(d: string, seg = 16): Subpath[] {
  const subs: Subpath[] = [];
  let cur: Pt = [0, 0], start: Pt = [0, 0];
  let pts: Pt[] = [];
  let lastC: Pt | null = null, lastQ: Pt | null = null;
  const flush = (closed: boolean) => { if (pts.length > 1) subs.push({ points: pts, closed }); pts = []; };
  for (const { c, a } of tokenizePath(d)) {
    const lc = c.toLowerCase(), rel = c !== c.toUpperCase();
    const n = ARITY[lc];
    if (lc === "z") {
      if (pts.length) pts.push([start[0], start[1]]);
      flush(true);
      cur = [start[0], start[1]]; lastC = lastQ = null;
      continue;
    }
    if (n === 0) continue;
    for (let i = 0; i + n <= a.length; i += n) {
      const v = a.slice(i, i + n);
      const ox = rel ? cur[0] : 0, oy = rel ? cur[1] : 0;
      let cmd = lc;
      if (lc === "m" && i > 0) cmd = "l";
      switch (cmd) {
        case "m": flush(false); cur = [v[0] + ox, v[1] + oy]; start = [cur[0], cur[1]]; pts = [[cur[0], cur[1]]]; lastC = lastQ = null; break;
        case "l": cur = [v[0] + ox, v[1] + oy]; pts.push(cur); lastC = lastQ = null; break;
        case "h": cur = [v[0] + (rel ? cur[0] : 0), cur[1]]; pts.push(cur); lastC = lastQ = null; break;
        case "v": cur = [cur[0], v[0] + (rel ? cur[1] : 0)]; pts.push(cur); lastC = lastQ = null; break;
        case "c": { const p1: Pt = [v[0] + ox, v[1] + oy], p2: Pt = [v[2] + ox, v[3] + oy], p3: Pt = [v[4] + ox, v[5] + oy]; if (!pts.length) pts.push(cur); cubicPts(cur, p1, p2, p3, seg, pts); cur = p3; lastC = p2; lastQ = null; break; }
        case "s": { const p1: Pt = lastC ? [2 * cur[0] - lastC[0], 2 * cur[1] - lastC[1]] : cur; const p2: Pt = [v[0] + ox, v[1] + oy], p3: Pt = [v[2] + ox, v[3] + oy]; if (!pts.length) pts.push(cur); cubicPts(cur, p1, p2, p3, seg, pts); cur = p3; lastC = p2; lastQ = null; break; }
        case "q": { const q: Pt = [v[0] + ox, v[1] + oy], p3: Pt = [v[2] + ox, v[3] + oy]; if (!pts.length) pts.push(cur); cubicPts(cur, [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])], [p3[0] + (2 / 3) * (q[0] - p3[0]), p3[1] + (2 / 3) * (q[1] - p3[1])], p3, seg, pts); cur = p3; lastQ = q; lastC = null; break; }
        case "t": { const q: Pt = lastQ ? [2 * cur[0] - lastQ[0], 2 * cur[1] - lastQ[1]] : cur; const p3: Pt = [v[0] + ox, v[1] + oy]; if (!pts.length) pts.push(cur); cubicPts(cur, [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])], [p3[0] + (2 / 3) * (q[0] - p3[0]), p3[1] + (2 / 3) * (q[1] - p3[1])], p3, seg, pts); cur = p3; lastQ = q; lastC = null; break; }
        case "a": { const p3: Pt = [v[5] + ox, v[6] + oy]; if (!pts.length) pts.push(cur); arcPts(cur, v[0], v[1], v[2], v[3], v[4], p3, pts); cur = p3; lastC = lastQ = null; break; }
      }
    }
  }
  flush(false);
  return subs;
}

export interface Polyline { pts: Pt[]; cum: number[]; length: number }

export function polyline(points: Pt[]): Polyline {
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  return { pts: points, cum, length: cum[cum.length - 1] };
}

/** Point + tangent angle (deg) at arc-length fraction f ∈ [0,1]. */
export function pointAt(pl: Polyline, f: number): { x: number; y: number; angle_deg: number } {
  const n = pl.pts.length;
  if (n === 1 || pl.length === 0) return { x: pl.pts[0][0], y: pl.pts[0][1], angle_deg: 0 };
  const target = Math.min(1, Math.max(0, f)) * pl.length;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pl.cum[mid] <= target) lo = mid; else hi = mid; }
  const seg = pl.cum[hi] - pl.cum[lo] || 1;
  const t = (target - pl.cum[lo]) / seg;
  const a = pl.pts[lo], b = pl.pts[hi];
  return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, angle_deg: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI };
}

/** Centripetal Catmull-Rom spline through points → dense polyline. */
export function catmullRom(points: Pt[], closed = false, seg = 24): Pt[] {
  if (points.length < 3) return points.slice();
  const P = closed ? [points[points.length - 1], ...points, points[0], points[1]] : [points[0], ...points, points[points.length - 1]];
  const out: Pt[] = [points[0]];
  for (let i = 1; i < P.length - 2; i++) {
    const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]];
    const tj = (a: Pt, b: Pt) => Math.max(1e-4, Math.hypot(b[0] - a[0], b[1] - a[1]) ** 0.5);
    const t0 = 0, t1 = t0 + tj(p0, p1), t2 = t1 + tj(p1, p2), t3 = t2 + tj(p2, p3);
    for (let k = 1; k <= seg; k++) {
      const t = t1 + ((t2 - t1) * k) / seg;
      const L = (a: Pt, b: Pt, ta: number, tb: number): Pt => [((tb - t) * a[0] + (t - ta) * b[0]) / (tb - ta), ((tb - t) * a[1] + (t - ta) * b[1]) / (tb - ta)];
      const A1 = L(p0, p1, t0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
      const B1 = L(A1, A2, t0, t2), B2 = L(A2, A3, t1, t3);
      out.push(L(B1, B2, t1, t2));
    }
  }
  return out;
}

/** Bounding box of path data. */
export function pathBounds(d: string): { x: number; y: number; w: number; h: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of flattenPath(d)) for (const [x, y] of s.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  if (!isFinite(x0)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Transform path data by translate + scale (absolute-ized output). */
export function transformPath(d: string, sx: number, sy: number, tx: number, ty: number): string {
  return flattenPath(d, 12).map((s) => "M" + s.points.map((p) => `${+(p[0] * sx + tx).toFixed(2)} ${+(p[1] * sy + ty).toFixed(2)}`).join(" L") + (s.closed ? " Z" : "")).join(" ");
}

/** Path data for a polygon of N sides inscribed in w×h. */
export function polygonPath(w: number, h: number, sides: number): string {
  const pts: string[] = [];
  for (let i = 0; i < sides; i++) {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
    pts.push(`${+(w / 2 + (w / 2) * Math.cos(a)).toFixed(3)} ${+(h / 2 + (h / 2) * Math.sin(a)).toFixed(3)}`);
  }
  return `M${pts.join(" L")} Z`;
}

/** Superellipse ("squircle") rounded rectangle; smoothing 0 = circular corners, 1 = iOS-like continuous corners. */
export function roundedRectPath(w: number, h: number, radii: [number, number, number, number], smoothing = 0): string {
  const [tl, tr, br, bl] = radii.map((r) => Math.max(0, Math.min(r, w / 2, h / 2)));
  if (smoothing <= 0) {
    return `M${tl} 0 H${w - tr} A${tr} ${tr} 0 0 1 ${w} ${tr} V${h - br} A${br} ${br} 0 0 1 ${w - br} ${h} H${bl} A${bl} ${bl} 0 0 1 0 ${h - bl} V${tl} A${tl} ${tl} 0 0 1 ${tl} 0 Z`;
  }
  // Figma-style corner smoothing: each corner extends by (1+s)·r and uses two cubic segments.
  const corner = (r: number) => {
    const p = Math.min((1 + smoothing) * r, Math.min(w, h) / 2);
    const a = r * 0.5 * smoothing, b = r * (1 - 0.5523) * (1 - smoothing * 0.3);
    return { r, p, a, b };
  };
  const c = [corner(tl), corner(tr), corner(br), corner(bl)];
  const f = (n: number) => +n.toFixed(3);
  return [
    `M${f(c[0].p)} 0`, `H${f(w - c[1].p)}`,
    `C${f(w - c[1].p + c[1].p * 0.55)} 0 ${f(w)} ${f(c[1].p - c[1].p * 0.55)} ${f(w)} ${f(c[1].p)}`,
    `V${f(h - c[2].p)}`,
    `C${f(w)} ${f(h - c[2].p + c[2].p * 0.55)} ${f(w - c[2].p + c[2].p * 0.55)} ${f(h)} ${f(w - c[2].p)} ${f(h)}`,
    `H${f(c[3].p)}`,
    `C${f(c[3].p - c[3].p * 0.55)} ${f(h)} 0 ${f(h - c[3].p + c[3].p * 0.55)} 0 ${f(h - c[3].p)}`,
    `V${f(c[0].p)}`,
    `C0 ${f(c[0].p - c[0].p * 0.55)} ${f(c[0].p - c[0].p * 0.55)} 0 ${f(c[0].p)} 0`, "Z",
  ].join(" ");
}
