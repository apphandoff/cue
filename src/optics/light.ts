import { type Scope, type Target, type Bindings } from "./gpu.js";
import {
  OpticsError, validatedLight, viewBounds,
  type OpticalView, type ViewLight, type Surface, type LightParameters, type XY, type Rect,
} from "./model.js";
import { composite, irradianceShader, minMax, nearest, normals, shadowShader } from "./light-shaders.js";

export interface VisibilityReport {
  index: number;
  shadows: "off" | "visible" | "required";
  receiverPixels: number;
  unknownFraction: number;
  meanVisibility: number;
}
export interface LightingResult {
  color: WebGLTexture;
  /** Signed XYZ, A status. Positive = supported, 0 = absent, −1 depth, −2 tangent, −3 disagreement. */
  normal: WebGLTexture;
  /** Last active light, channels = filtered visibility, unknown fraction, local contact, lit support. */
  visibility: WebGLTexture;
  report: {
    support: Rect;
    normals: { valid: number; missingDepth: number; degenerate: number; disagreement: number };
    lights: VisibilityReport[];
    limitations: string[];
  };
  release: () => void;
}

function inputs(view: OpticalView, surface: Surface): Bindings {
  const { K } = view;
  return {
    extent: view.size, K: [K[0], K[4], K[2], K[5]],
    source: surface.color, depth: surface.z, uncertainty: surface.sigma, validity: surface.validity,
    flags: [Number(!!surface.validity), Number(!!surface.sigma), Number(!!surface.normal), Number(!!surface.plane)],
  };
}

function pyramid(scope: Scope, view: OpticalView, surfaces: Surface[]) {
  const [w, h] = view.size;
  const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
  const atlas = scope.allocate("float", view.size, levels);
  let previous: Target | undefined;
  for (let i = 0; i < surfaces.length; i++) {
    const next = i + 1 === surfaces.length ? atlas : scope.allocate("float");
    scope.gpu.draw(next, nearest, {
      ...inputs(view, surfaces[i]), previous: previous?.texture, hasPrevious: Number(!!previous),
    });
    if (previous) scope.drop(previous);
    previous = next;
  }
  let size: XY = [w, h];
  for (let level = 1; level < levels; level++) {
    const dst: XY = [Math.max(1, size[0] >> 1), Math.max(1, size[1] >> 1)];
    const tmp = scope.allocate("float", dst);
    scope.gpu.draw(tmp, minMax, { atlas: atlas.texture, sourceLevel: level - 1, extent: size });
    scope.gpu.copyLevel(atlas, level, dst);
    scope.drop(tmp);
    size = dst;
  }
  scope.gpu.check("depth pyramid");
  return atlas;
}

function lightParams(light: LightParameters): Bindings {
  return {
    lamp: light.emitter, energy: light.color.map(v => v * light.power),
    settings: [Number(light.point), light.reach, light.radius, light.contact],
  };
}

function normalReport(scope: Scope, roi: Rect, normal: Target, required: boolean) {
  const [valid, missingDepth, degenerate, disagreement] = scope.reduce(normal.texture, roi,
    "vec4(float(v.a>0.),float(v.a==-1.),float(v.a==-2.),float(v.a==-3.))");
  const summary = { valid, missingDepth, degenerate, disagreement };
  if (required && missingDepth + degenerate + disagreement > 0) {
    const code = missingDepth > 0 ? "depth_missing" : disagreement > 0 ? "normal_disagreement" : "normal_degenerate";
    throw new OpticsError(code, "The requested light needs supported surface normals at every receiver.", summary,
      "Restrict the receiver to observed material or supply corrected depth and normals.",
      scope.bounds(normal.texture, roi, "v.a<0."));
  }
  return summary;
}

function shadowReport(scope: Scope, roi: Rect, diagnostic: Target, light: LightParameters, index: number): VisibilityReport {
  const [lit, unknown, visible, coincident] = scope.reduce(diagnostic.texture, roi,
    "vec4(float(v.a>0.),v.g,v.a>0.?v.r:0.,float(v.a<0.))");
  if (coincident > 0) throw new OpticsError("light_coincident", "The light coincides with a receiver.", { index, coincident },
    "Move the light away from the surface.", scope.bounds(diagnostic.texture, roi, "v.a<0."));
  const report = {
    index, shadows: light.shadows, receiverPixels: lit, unknownFraction: lit ? unknown / lit : 0,
    meanVisibility: lit ? visible / lit : 1,
  };
  if (light.shadows === "required" && unknown > 0) {
    throw new OpticsError("shadow_unknown", "Required shadow rays leave supported geometry.", report,
      "Provide observations along those rays or explicitly select visible-only shadows.",
      scope.bounds(diagnostic.texture, roi, "v.g>0."));
  }
  return report;
}

export function illuminate(scope: Scope, view: OpticalView, surface: Surface, lights: ViewLight[], occluders: Surface[]): LightingResult {
  const roi = viewBounds(view);
  const active = lights.map((source, index) => ({ light: validatedLight(source), index }))
    .filter(({ light }) => light.power > 0 && light.color.some(c => c > 0));
  if (active.length && !surface.sigma && !surface.authored) {
    throw new OpticsError("depth_uncertainty_missing", "A photographed receiver needs its depth uncertainty.");
  }
  const uniforms = inputs(view, surface);
  const normal = scope.allocate();
  scope.gpu.draw(normal, normals, {
    ...uniforms, model: surface.normal, plane: surface.plane, exact: Number(!!surface.authored),
  });
  const report: LightingResult["report"] = {
    support: roi,
    normals: normalReport(scope, roi, normal, !!active.length),
    lights: [],
    limitations: surface.authored ? [] : ["reflectance_proxy", "baked_shadows", "clipped_values", "unobserved_surfaces"],
  };
  if (!active.length) {
    const visibility = scope.allocate();
    scope.gpu.draw(visibility, "out vec4 result; void main(){result=vec4(1.,0.,1.,0.);}", {});
    return { color: surface.color, normal: normal.texture, visibility: visibility.texture, report, release: scope.release };
  }

  const needsVisibility = active.some(({ light }) => light.shadows !== "off" || light.contact > 0);
  if (needsVisibility && occluders.some(s => !s.authored && !s.sigma)) {
    throw new OpticsError("depth_uncertainty_missing", "Photographed occluders need depth uncertainty.");
  }
  const atlas = needsVisibility ? pyramid(scope, view, [surface, ...occluders]) : undefined;
  let total: Target | undefined, visibility: Target | undefined;
  for (const { light, index } of active) {
    const params = lightParams(light), raw = scope.allocate();
    scope.gpu.draw(raw, shadowShader(light.shadows !== "off", light.contact > 0), {
      ...uniforms, ...params, normal: normal.texture, atlas: atlas?.texture, lastLevel: (atlas?.levels ?? 1) - 1,
    });
    const next = scope.allocate("float");
    if (visibility) scope.drop(visibility);
    visibility = scope.allocate();
    scope.gpu.draw([next, visibility], irradianceShader, {
      ...uniforms, ...params, normal: normal.texture, visibility: raw.texture, previous: total?.texture, first: Number(!total),
      filterVisibility: Number(light.shadows !== "off" || light.contact > 0),
    });
    report.lights.push(shadowReport(scope, roi, visibility, light, index));
    scope.drop(raw);
    if (total) scope.drop(total);
    total = next;
  }
  if (atlas) scope.drop(atlas);
  const output = scope.allocate();
  scope.gpu.draw(output, composite, { ...uniforms, normal: normal.texture, irradiance: total!.texture });
  scope.retain(output, normal, visibility!);
  return { color: output.texture, normal: normal.texture, visibility: visibility!.texture, report, release: scope.release };
}
