// cue v0.2 — tiny column-major 4×4 matrix kit mirroring CSS transform composition (used to project layer
// corners for motion-blur homographies and screen bounds, and to keep scene math identical to the DOM).
export type M4 = Float64Array;

export function ident(): M4 { const m = new Float64Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; }
export function mul(a: M4, b: M4): M4 {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
export function chain(...ms: M4[]): M4 { return ms.reduce((a, b) => mul(a, b), ident()); }
export function translate(x: number, y: number, z = 0): M4 { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; }
export function scale(x: number, y: number, z = 1): M4 { const m = ident(); m[0] = x; m[5] = y; m[10] = z; return m; }
const rad = (d: number) => (d * Math.PI) / 180;
export function rotZ(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; }
export function rotX(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; }
export function rotY(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; }
export function skew(ax: number, ay: number): M4 { const m = ident(); m[4] = Math.tan(rad(ax)); m[1] = Math.tan(rad(ay)); return m; }
export function persp(d: number): M4 { const m = ident(); if (d > 0) m[11] = -1 / d; return m; }

/** Shared, column-major local transform for layout, preflight and shutter samples. */
export function localMatrix(pose:import("../math.js").Pose,w:number,h:number,kin={tx:0,ty:0,r:0,s:1}){
  const ox=pose.pivot_x*w,oy=pose.pivot_y*h;
  return chain(translate(pose.x+kin.tx,pose.y+kin.ty),translate(ox,oy,pose.z),
    rotX(pose.rotation_x_deg),rotY(pose.rotation_y_deg),rotZ(pose.rotation_deg+kin.r),
    skew(pose.skew_x_deg,pose.skew_y_deg),scale(pose.scale_x*kin.s,pose.scale_y*kin.s),translate(-ox,-oy));
}

export function project(m: M4, x: number, y: number, z = 0): [number, number] {
  const X = m[0] * x + m[4] * y + m[8] * z + m[12];
  const Y = m[1] * x + m[5] * y + m[9] * z + m[13];
  const W = m[3] * x + m[7] * y + m[11] * z + m[15];
  const w = Math.abs(W) < 1e-6 ? 1e-6 : W;
  return [X / w, Y / w];
}
export function depthOf(m: M4, x: number, y: number): number {
  return m[2] * x + m[6] * y + m[14];
}

/** 3×3 homography (row-major) mapping 4 src points to 4 dst points. */
export function homography(src: Array<[number, number]>, dst: Array<[number, number]>): number[] {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // gaussian elimination on 8×9
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    const d = A[c][c] || 1e-12;
    for (let k = c; k < 9; k++) A[c][k] /= d;
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c]; if (f) for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; }
  }
  return [A[0][8], A[1][8], A[2][8], A[3][8], A[4][8], A[5][8], A[6][8], A[7][8], 1];
}
export function inv3(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C || 1e-12;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
export function mul3(a: number[], b: number[]): number[] {
  const o = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return o;
}
export function cssMatrix(m: M4): string {
  return `matrix3d(${Array.from(m, (v) => +v.toFixed(6)).join(",")})`;
}
