// cue v0.2 — color parsing + OkLab/OkLCh math (shared by math lanes, mesh gradients, brand/palette extraction).

export type RGBA = [number, number, number, number]; // sRGB 0..1 + alpha

const NAMED: Record<string, string> = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00",
  cyan: "#00ffff", magenta: "#ff00ff", gray: "#808080", grey: "#808080", orange: "#ffa500", purple: "#800080",
  pink: "#ffc0cb", transparent: "#00000000", none: "#00000000",
};

export function parseColor(input: string): RGBA {
  const s = input.trim().toLowerCase();
  if (NAMED[s]) return parseColor(NAMED[s]);
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) throw new Error(`bad hex color "${input}"`);
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
    return [n(0), n(2), n(4), h.length === 8 ? n(6) : 1];
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const ch = (v: string) => (v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v) / 255);
    const a = p[3] === undefined ? 1 : p[3].endsWith("%") ? parseFloat(p[3]) / 100 : parseFloat(p[3]);
    return [ch(p[0]), ch(p[1]), ch(p[2]), a];
  }
  m = /^hsla?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const h = ((parseFloat(p[0]) % 360) + 360) % 360, sat = parseFloat(p[1]) / 100, l = parseFloat(p[2]) / 100;
    const a = p[3] === undefined ? 1 : p[3].endsWith("%") ? parseFloat(p[3]) / 100 : parseFloat(p[3]);
    const k = (n: number) => (n + h / 30) % 12;
    const f = (n: number) => l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
    return [f(0), f(8), f(4), a];
  }
  m = /^oklch\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const L = p[0].endsWith("%") ? parseFloat(p[0]) / 100 : parseFloat(p[0]);
    const [r, g, b] = oklabToSrgb(oklchToOklab([L, parseFloat(p[1]), parseFloat(p[2])]));
    return [r, g, b, p[3] === undefined ? 1 : parseFloat(p[3])];
  }
  throw new Error(`unsupported color "${input}" (use #hex, rgb(), rgba(), hsl(), oklch() or a basic name)`);
}

export function isColor(s: unknown): boolean {
  if (typeof s !== "string") return false;
  try { parseColor(s); return true; } catch { return false; }
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(0, c) ** (1 / 2.4) - 0.055);

export function srgbToOklab([r, g, b]: number[]): [number, number, number] {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToSrgb([L, a, b]: number[]): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp01(linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    clamp01(linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    clamp01(linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  ];
}

export const oklabToOklch = ([L, a, b]: number[]): [number, number, number] => [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360];
export const oklchToOklab = ([L, C, h]: number[]): [number, number, number] => [L, C * Math.cos((h * Math.PI) / 180), C * Math.sin((h * Math.PI) / 180)];

export function toCss([r, g, b, a]: RGBA): string {
  const c = (v: number) => Math.round(clamp01(v) * 255);
  return a >= 0.9995 ? `rgb(${c(r)}, ${c(g)}, ${c(b)})` : `rgba(${c(r)}, ${c(g)}, ${c(b)}, ${+clamp01(a).toFixed(4)})`;
}

export function toHex([r, g, b, a]: RGBA): string {
  const h = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}${a < 0.9995 ? h(a) : ""}`;
}

/** Perceptual interpolation between two CSS colors in OkLab (alpha linear). */
export function mixOklab(from: string, to: string, t: number): string {
  const A = parseColor(from), B = parseColor(to);
  const la = srgbToOklab(A), lb = srgbToOklab(B);
  const L = [la[0] + (lb[0] - la[0]) * t, la[1] + (lb[1] - la[1]) * t, la[2] + (lb[2] - la[2]) * t];
  const [r, g, b] = oklabToSrgb(L);
  return toCss([r, g, b, A[3] + (B[3] - A[3]) * t]);
}

/** Linear-light luminance of a CSS color (Rec.709 weights). */
export function luminance(c: string): number {
  const [r, g, b] = parseColor(c);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** k-means palette in OkLab over sRGB pixels (0..255 triplets). Deterministic seeding. */
export function kmeansPalette(pixels: Array<[number, number, number]>, k: number): Array<{ hex: string; share: number }> {
  if (!pixels.length) return [];
  const pts = pixels.map((p) => srgbToOklab([p[0] / 255, p[1] / 255, p[2] / 255]));
  k = Math.min(k, pts.length);
  // k-means++ style deterministic seeding: start at the median-lightness point, then farthest-point.
  const sorted = [...pts].sort((a, b) => a[0] - b[0]);
  const cents: number[][] = [sorted[Math.floor(sorted.length / 2)].slice()];
  const d2 = (a: number[], b: number[]) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  while (cents.length < k) {
    let best = 0, bi = 0;
    pts.forEach((p, i) => { const d = Math.min(...cents.map((c) => d2(p, c))); if (d > best) { best = d; bi = i; } });
    cents.push(pts[bi].slice());
  }
  const assign = new Int32Array(pts.length);
  for (let iter = 0; iter < 16; iter++) {
    pts.forEach((p, i) => { let bd = Infinity; cents.forEach((c, j) => { const d = d2(p, c); if (d < bd) { bd = d; assign[i] = j; } }); });
    const sums = cents.map(() => [0, 0, 0, 0]);
    pts.forEach((p, i) => { const s = sums[assign[i]]; s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; s[3]++; });
    sums.forEach((s, j) => { if (s[3]) cents[j] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  const counts = cents.map((_, j) => assign.filter((a) => a === j).length);
  return cents
    .map((c, j) => ({ hex: toHex([...oklabToSrgb(c), 1] as RGBA), share: counts[j] / pts.length }))
    .filter((c) => c.share > 0)
    .sort((a, b) => b.share - a.share);
}
