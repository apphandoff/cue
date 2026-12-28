/** Evaluated view coordinates. Pixel (0,0) is the upper left source pixel. +Z points away from the camera. */
export type XY = [number, number];
export type XYZ = [number, number, number];
export type Rect = [number, number, number, number];

export interface OpticalView {
  size: XY;
  /** Row-major 3×3 for rectified rays, in pixels of the actual input raster. */
  K: readonly number[];
  /** Half-open output footprint inside a registered overscan view. */
  roi?: Rect;
}

export interface Surface {
  /** RGBA16F, linear RGB premultiplied by coverage. */
  color: WebGLTexture;
  /** Positive camera-Z R32F. Unobserved depth is not a distant surface. */
  z: WebGLTexture;
  /** One standard deviation in the same units as Z. Required on photographed material. */
  sigma?: WebGLTexture;
  /** R8 normalized. Zero denotes an unsupported observation. */
  validity?: WebGLTexture;
  /** Signed, camera-space XYZ and confidence in A. */
  normal?: WebGLTexture;
  /** Optional supported plane XYZ and predicted camera-Z in W. */
  plane?: WebGLTexture;
  /** Explicitly authored geometry has exact depth and can supply authoritative normals. */
  authored?: boolean;
  /** This is bB with b = 1 − subject coverage. Convert it to B only for aperture projection. */
  backgroundContribution?: boolean;
}

export interface ViewLight {
  pos?: readonly number[];
  direction?: readonly number[];
  color: readonly number[];
  power: number;
  reach?: number;
  /** Radius in scene units for a point, angular radius in degrees for a distant source. */
  softness?: number;
  shadows?: "off" | "visible" | "required";
  /** Fraction of this added fill modulated by local horizon occlusion. */
  contact?: number;
}

export interface Lens {
  focus: number;
  focusSigma?: number;
  /** All radii in actual raster pixels. */
  gain: number;
  limit: number;
  /** Actual raster pixels per design pixel for uncertainty limits. */
  scale?: number;
  /** Explicitly false for an isolated transparent stage. */
  requireBackground?: boolean;
}

export interface MeasuredLens {
  /** Metres, calibrated at the same gate as the optical Z and view. */
  focal: number;
  sensorWidth: number;
  fNumber: number;
  calibrated: boolean;
}

export class OpticsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly observed?: Record<string, unknown>,
    readonly repair?: string,
    readonly uv?: Rect,
  ) {
    super(message);
    this.name = "OpticsError";
  }
}

export function parameter(n: number | undefined, name: string, allowZero = false): number {
  if (typeof n !== "number" || !Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new OpticsError("optical_range", "An optical parameter is outside its range.", { field: name, value: n },
      allowZero ? "Supply a finite nonnegative value." : "Supply a finite positive value.");
  }
  return n;
}

export function viewBounds(view: OpticalView): Rect {
  const [w, h] = view.size;
  const K = view.K;
  if (![w, h].every(x => Number.isSafeInteger(x) && x > 0) || !K || K.length !== 9 ||
      !K.every(Number.isFinite) || K[0] <= 0 || K[4] <= 0 || K[8] !== 1 || K[1] || K[3] || K[6] || K[7]) {
    throw new OpticsError("intrinsics_invalid", "The view must supply a rectified camera matrix and positive raster size.",
      { K, size: view.size }, "Register rectified pixels and scale the calibrated K to match their raster.");
  }
  const roi = view.roi ?? [0, 0, w, h];
  if (roi.length !== 4 || !roi.every(Number.isSafeInteger) || roi[0] < 0 || roi[1] < 0 ||
      roi[0] >= roi[2] || roi[1] >= roi[3] || roi[2] > w || roi[3] > h) {
    throw new OpticsError("footprint_invalid", "The requested footprint exceeds the captured raster.", { roi, size: view.size });
  }
  return roi;
}

export function validateLens(lens: Lens) {
  parameter(lens.focus, "focus");
  parameter(lens.focusSigma ?? 0, "focusSigma", true);
  parameter(lens.gain, "gain", true);
  parameter(lens.limit, "limit", true);
  parameter(lens.scale ?? 1, "scale");
}

export function physicalGain(width: number, focus: number, lens?: MeasuredLens): number {
  if (!lens?.calibrated || !(lens.sensorWidth > 0) || !(lens.focal > 0) || !(lens.fNumber > 0)) {
    throw new OpticsError("lens_calibration_required", "A physical lens requires calibrated scale, sensor width and focal data.", {},
      "Register independent calibration or author a normalized gain.");
  }
  const f = parameter(lens.focal, "focal");
  if (parameter(focus, "focus") <= f) throw new OpticsError("focus_invalid", "Focus must be beyond the focal length.", { focus, focal: f });
  return parameter(width, "width") * f * f / (2 * parameter(lens.sensorWidth, "sensorWidth") * parameter(lens.fNumber, "fNumber") * (focus - f));
}

export function circleOfConfusion(z: number, lens: Lens, sigma = 0) {
  validateLens(lens);
  parameter(z, "Z");
  parameter(sigma, "sigma", true);
  const raw = lens.gain * (1 - lens.focus / z);
  const radius = Math.max(-lens.limit, Math.min(lens.limit, raw));
  const error = lens.gain * (lens.focus * sigma / (z * z) + (lens.focusSigma ?? 0) / z);
  const pixel = lens.scale ?? 1;
  const uncertain = lens.limit > 0 && error > pixel && Math.abs(raw) - error < lens.limit && Math.abs(raw) <= pixel + error;
  return { radius, error, uncertain };
}

export function validatedLight(light: ViewLight) {
  if ((light.pos !== undefined) === (light.direction !== undefined)) {
    throw new OpticsError("emitter_invalid", "Supply exactly one point or distant direction.");
  }
  const point = light.pos !== undefined, v = light.pos ?? light.direction!;
  if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite) || !point && !Math.hypot(...v)) {
    throw new OpticsError("emitter_invalid", "Expected a finite position or a nonzero three-dimensional direction.");
  }
  if (!Array.isArray(light.color) || ![3, 4].includes(light.color.length) ||
      !light.color.every(x => Number.isFinite(x) && x >= 0)) {
    throw new OpticsError("light_color", "Emitter color must be nonnegative linear RGB.");
  }
  const shadows = light.shadows ?? "off", softness = parameter(light.softness ?? 0, "softness", true);
  if (!["off", "visible", "required"].includes(shadows)) {
    throw new OpticsError("shadows_invalid", "Choose off, visible or required shadows.");
  }
  if (!point && softness >= 90) throw new OpticsError("emitter_invalid", "Angular radius must be less than 90 degrees.");
  const contact = parameter(light.contact ?? 0, "contact", true);
  if (contact > 1) throw new OpticsError("contact_invalid", "Contact amount must lie in [0,1].");
  const length = point ? 1 : Math.hypot(...v);
  const color: XYZ = [light.color[0], light.color[1], light.color[2]];
  const emitter: XYZ = [v[0] / length, v[1] / length, v[2] / length];
  return {
    point, emitter, color, power: parameter(light.power, "power", true),
    reach: point ? parameter(light.reach ?? 1, "reach") : 1,
    radius: point ? softness : Math.tan(softness * Math.PI / 180),
    contact, shadows,
  };
}

export type LightParameters = ReturnType<typeof validatedLight>;

/** Additive irradiance before the photographed reflectance estimate. */
export function irradiance(p: XYZ, n: XYZ, source: ViewLight, visibility = 1): XYZ {
  const { point, emitter, color, power, reach, radius } = validatedLight(source);
  const d = emitter.map((v, i) => point ? v - p[i] : v);
  const r = Math.hypot(...d);
  if (!r) throw new OpticsError("light_coincident", "A receiver at the emitter has no defined light direction.");
  if (!(visibility >= 0 && visibility <= 1)) throw new OpticsError("visibility_invalid", "Visibility must lie in [0,1].");
  const nl = (d[0] * n[0] + d[1] * n[1] + d[2] * n[2]) / (r * parameter(Math.hypot(...n), "normal"));
  const attenuation = point ? (reach * reach + radius * radius) / (r * r + radius * radius) : 1;
  const scale = power * Math.max(0, nl) * attenuation * visibility;
  return [color[0] * scale, color[1] * scale, color[2] * scale];
}

/** Antipodal stratification has an exactly centered aperture and mean squared radius of 1/2. */
export function diskSamples(count: 8 | 24): XY[] {
  const out: XY[] = [];
  for (let i = 0; i < count / 2; i++) {
    const r = Math.sqrt((2 * i + 1) / count), theta = i * Math.PI * (3 - Math.sqrt(5));
    // Pin the integration schedule before host and GPU projection. Different
    // libm implementations may disagree in the last double-precision bit.
    const x = Math.round(1e13 * r * Math.cos(theta)) / 1e13;
    const y = Math.round(1e13 * r * Math.sin(theta)) / 1e13;
    out.push([x, y], [-x, -y]);
  }
  return out;
}
