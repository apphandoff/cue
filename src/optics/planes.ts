import { OpticsError, viewBounds, type OpticalView, type Rect, type XYZ } from "./model.js";

export interface DepthSamples {
  /** Arrays contain decoded floating values in camera-Z units. */
  z: ArrayLike<number>;
  sigma: ArrayLike<number>;
  /** A positive value denotes an available observation. */
  validity?: ArrayLike<number>;
  /** Optional positive support region excluding moving foreground and occlusions. */
  mask?: ArrayLike<number>;
  /** Signed XYZA, camera space. When present only agreeing samples can support a plane. */
  normal?: ArrayLike<number>;
}
export interface PlaneSettings {
  regions?: Rect[];
  maxPlanes?: number;
  seed?: number;
  minSupport?: number;
}
export interface PlaneFit {
  region: Rect;
  support: number;
  normal: XYZ;
  /** A X + B Y + C Z = 1 in camera coordinates, equivalent to affine inverse depth on rectified rays. */
  coefficients: XYZ;
  rms: number;
  rmsSigma: number;
}

interface Sample {
  i: number; x: number; y: number;
  z: number; sigma: number; q: number;
  cell: number;
}

function solve(xx: number, xy: number, x: number, yy: number, y: number, w: number,
               xq: number, yq: number, q: number): XYZ | undefined {
  if (!(w > 0)) return;
  const a = xx - x * x / w, b = xy - x * y / w, d = yy - y * y / w;
  const det = a * d - b * b;
  if (!(det > (a + d) ** 2 * 1e-8)) return;
  const e = xq - x * q / w, f = yq - y * q / w;
  const A = (d * e - b * f) / det, B = (a * f - b * e) / det;
  return [A, B, (q - A * x - B * y) / w];
}

function fit(points: Sample[]): XYZ | undefined {
  let xx = 0, xy = 0, x = 0, yy = 0, y = 0, w = 0, xq = 0, yq = 0, q = 0;
  for (const p of points) {
    const weight = (p.z * p.z / Math.max(p.sigma, p.z * 1e-7)) ** 2;
    xx += p.x * p.x * weight;
    xy += p.x * p.y * weight;
    yy += p.y * p.y * weight;
    x += p.x * weight;
    y += p.y * weight;
    xq += p.x * p.q * weight;
    yq += p.y * p.q * weight;
    q += p.q * weight;
    w += weight;
  }
  return solve(xx, xy, x, yy, y, w, xq, yq, q);
}

function predict(c: XYZ, x: number, y: number) {
  const q = c[0] * x + c[1] * y + c[2];
  return q > 0 ? 1 / q : Infinity;
}

function normal(c: XYZ): XYZ {
  const m = -1 / Math.hypot(...c);
  return [c[0] * m, c[1] * m, c[2] * m];
}

function inlier(s: Sample, coefficients: XYZ, n: XYZ, axes?: ArrayLike<number>) {
  if (axes) {
    const i = s.i * 4;
    if (!(axes[i + 3] > 0)) return false;
    const length = Math.hypot(axes[i], axes[i + 1], axes[i + 2]);
    if (!(length > 1e-5) || !Number.isFinite(length)) return false;
    const orientation = axes[i] * s.x + axes[i + 1] * s.y + axes[i + 2] > 0 ? -1 : 1;
    const agreement = n[0] * axes[i] + n[1] * axes[i + 1] + n[2] * axes[i + 2];
    if (orientation * agreement < 0.9659258262890683 * length) return false;
  }
  return Math.abs(predict(coefficients, s.x, s.y) - s.z) <= 2 * s.sigma;
}

function distributed(points: Sample[]) {
  let cells = 0;
  for (const p of points) cells |= 1 << p.cell;
  let count = 0;
  while (cells) { cells &= cells - 1; count++; }
  return count >= 4;
}

function ransac(points: Sample[], source: DepthSamples, minimum: number, next: (n: number) => number): XYZ | undefined {
  let best: Sample[] = [];
  const maxTrials = 160;
  for (let i = 0; i < maxTrials; i++) {
    const a = points[next(points.length)], b = points[next(points.length)], c = points[next(points.length)];
    if (a === b || b === c || c === a) continue;
    const candidate = fit([a, b, c]);
    if (!candidate) continue;
    const n = normal(candidate);
    const supported = points.filter(p => inlier(p, candidate, n, source.normal));
    if (supported.length > best.length && distributed(supported)) best = supported;
    if (best.length >= points.length * 0.98) break;
  }
  if (best.length < minimum) return;
  let estimate = fit(best);
  for (let i = 0; i < 3; i++) {
    if (!estimate) return;
    const c = estimate, n = normal(c);
    best = points.filter(p => inlier(p, c, n, source.normal));
    if (best.length < minimum || !distributed(best)) return;
    estimate = fit(best);
  }
  return estimate;
}

/**
 * Robust planar priors for observed rigid regions. Returns zeros everywhere
 * without corresponding observed support. No extrapolation into a disocclusion.
 */
export function fitObservedPlanes(view: OpticalView, source: DepthSamples, settings: PlaneSettings = {}) {
  const support = viewBounds(view), [w, h] = view.size, K = view.K;
  const regions = settings.regions ?? [support];
  const maxPlanes = settings.maxPlanes ?? 2;
  const fraction = settings.minSupport ?? 0.15;
  if (!Number.isInteger(maxPlanes) || maxPlanes < 1 || maxPlanes > 16 ||
      !(fraction > 0 && fraction <= 1) || regions.length > 32) {
    throw new OpticsError("plane_settings", "Use up to 32 support regions, 1…16 planes and a support fraction in (0,1].");
  }
  for (const [key, data] of Object.entries(source)) {
    if (data && data.length !== w * h * (key === "normal" ? 4 : 1)) {
      throw new OpticsError("plane_extent", "Depth evidence must match the calibrated view.", { field: key, size: view.size });
    }
  }
  const data = new Float32Array(w * h * 4);
  const fits: PlaneFit[] = [];
  let state = (settings.seed ?? 0x7e57a13d) >>> 0;
  const next = (count: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * count);
  };
  for (const region of regions) {
    viewBounds({ ...view, roi: region });
    const [left, top, right, bottom] = region;
    const rw = right - left, rh = bottom - top;
    const sampleAt = (px: number, py: number): Sample | undefined => {
      const i = py * w + px;
      const z = source.z[i], sigma = source.sigma[i];
      if (!(z > 0) || !Number.isFinite(z) || !(sigma >= 0) || sigma > z * 0.05 ||
          (source.validity && !(source.validity[i] > 0)) || (source.mask && !(source.mask[i] > 0)) || data[4 * i + 3]) return;
      const cell = Math.floor((px - left) / rw * 3) + 3 * Math.floor((py - top) / rh * 3);
      return { i, x: (px + 0.5 - K[2]) / K[0], y: (py + 0.5 - K[5]) / K[4], z, sigma, q: 1 / z, cell };
    };
    const step = Math.max(1, Math.ceil(Math.sqrt(rw * rh / 4096)));
    let points: Sample[] = [];
    for (let y = top; y < bottom; y += step) for (let x = left; x < right; x += step) {
      const sample = sampleAt(x + next(Math.min(step, right - x)), y + next(Math.min(step, bottom - y)));
      if (sample) points.push(sample);
    }
    const minimum = Math.max(16, Math.ceil(points.length * fraction));
    for (let pass = 0; pass < maxPlanes && points.length >= minimum; pass++) {
      const c = ransac(points, source, minimum, next);
      if (!c) break;
      const n = normal(c);
      let supportCount = 0, squared = 0, normalized = 0;
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        const s = sampleAt(x, y);
        if (!s || !inlier(s, c, n, source.normal)) continue;
        const depth = predict(c, s.x, s.y);
        const i = 4 * s.i;
        data[i] = n[0];
        data[i + 1] = n[1];
        data[i + 2] = n[2];
        data[i + 3] = depth;
        squared += (s.z - depth) ** 2;
        normalized += ((s.z - depth) / Math.max(s.sigma, s.z * 1e-7)) ** 2;
        supportCount++;
      }
      if (!supportCount) break;
      fits.push({ region, support: supportCount, normal: n, coefficients: c,
        rms: Math.sqrt(squared / supportCount), rmsSigma: Math.sqrt(normalized / supportCount) });
      points = points.filter(p => !data[4 * p.i + 3]);
    }
  }
  return { data, fits };
}
