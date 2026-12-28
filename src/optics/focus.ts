import { type Bindings, header, type Scope, type Target } from "./gpu.js";
import {
  circleOfConfusion, diskSamples, OpticsError, validateLens, viewBounds,
  type Lens, type OpticalView, type Rect, type Surface, type XY,
} from "./model.js";

export interface ApertureView {
  /** Fixed unit-disk coordinate for the common camera aperture. */
  disk: XY;
  /** Registered material layers in the same order as input. Valid for this sample only. */
  layers: Surface[];
  lens: Lens;
}
export type ApertureDraw = (sample: ApertureView) => { color: WebGLTexture; release?: () => void };
export interface FocusResult {
  color: WebGLTexture;
  /** Per material layer, .r signed radius, .g error bound, .b uncertainty flag, .a missing depth. */
  coc: WebGLTexture[];
  report: { samples: number; maxRadius: number; maxError: number; support: Rect; missingPixels: number };
  release: () => void;
}

const coc = `
uniform sampler2D color,depth,uncertainty,validity;
uniform vec4 lens;
uniform vec3 flags;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  float alpha=texelFetch(color,p,0).a;
  result=vec4(0.);
  if(alpha<=0. || lens.y<=0. || lens.z<=0.) return;
  float z=texelFetch(depth,p,0).r;
  float sigma=flags.y>0.?texelFetch(uncertainty,p,0).r:0.;
  if(!(z>0.) || isinf(z) || !(sigma>=0.) || isinf(sigma) ||
      (flags.x>0. && texelFetch(validity,p,0).r<=0.)){
    result.a=1.;
    return;
  }
  float signedRadius=lens.y*(1.-lens.x/z);
  float e=lens.y*(lens.x*sigma/(z*z)+lens.w/z);
  bool uncertain=e>flags.z && abs(signedRadius)-e<lens.z && abs(signedRadius)<=flags.z+e;
  result=vec4(clamp(signedRadius,-lens.z,lens.z),min(e,65504.),float(uncertain),0.);
}`;

const normalizeMaterial = `
uniform sampler2D source;
out vec4 result;
void main(){
  vec4 v=texelFetch(source,ivec2(gl_FragCoord.xy),0);
  result=v.a>0.?vec4(v.rgb/v.a,1.):vec4(0.);
}`;

const splatVertex = header + `
uniform sampler2D source,depth,blur;
uniform vec2 extent,disk;
out vec2 sourcePoint;
flat out ivec2 center;
flat out float centerZ;
float adjacent(ivec2 q, float z, float r){
  if(any(lessThan(q,ivec2(0))) || any(greaterThanEqual(q,ivec2(extent)))) return r;
  float other=texelFetch(depth,q,0).r;
  vec4 info=texelFetch(blur,q,0);
  if(info.a>0. || texelFetch(source,q,0).a<=0. || abs(z-other)>.06*min(z,other)) return r;
  return info.r;
}
void main(){
  int w=int(extent.x);
  center=ivec2(gl_InstanceID%w,gl_InstanceID/w);
  centerZ=texelFetch(depth,center,0).r;
  vec4 blurInfo=texelFetch(blur,center,0);
  if(blurInfo.a>0. || texelFetch(source,center,0).a<=0. || !(centerZ>0.)){
    gl_Position=vec4(2.,2.,2.,1.);
    return;
  }
  ivec2 corner=ivec2(gl_VertexID&1,(gl_VertexID>>1)&1);
  ivec2 side=corner*2-1;
  sourcePoint=vec2(center+corner);
  // Adjacent compatible texels share all projected corners. At a discontinuity
  // each material ends at its own projected support boundary.
  float r=blurInfo.r;
  float rc=.25*(r+adjacent(center+ivec2(side.x,0),centerZ,r)+
                    adjacent(center+ivec2(0,side.y),centerZ,r)+adjacent(center+side,centerZ,r));
  vec2 px=sourcePoint+disk*rc;
  gl_Position=vec4(2.*px/extent-1.,1.-2./(centerZ+1.),1.);
}`;

const splatFragment = `
uniform sampler2D source,depth,uncertainty,blur;
uniform vec2 extent;
uniform vec2 modes;
in vec2 sourcePoint;
flat in ivec2 center;
flat in float centerZ;
layout(location=0) out vec4 color;
layout(location=1) out float z;
layout(location=2) out float sigma;
layout(location=3) out float valid;
void main(){
  ivec2 p=ivec2(floor(sourcePoint-.5));
  vec2 f=fract(sourcePoint-.5);
  vec4 sum=vec4(0.);
  float zs=0.,ss=0.,w=0.;
  for(int y=0;y<2;y++)for(int x=0;x<2;x++){
    ivec2 q=p+ivec2(x,y);
    if(any(lessThan(q,ivec2(0))) || any(greaterThanEqual(q,ivec2(extent)))) continue;
    float other=texelFetch(depth,q,0).r;
    if(abs(other-centerZ)>.06*min(centerZ,other) || texelFetch(blur,q,0).a>0.) continue;
    vec4 c=texelFetch(source,q,0);
    if(c.a<=0.) continue;
    float b=(x==0?1.-f.x:f.x)*(y==0?1.-f.y:f.y);
    if(modes.x>0.) c=vec4(c.rgb/c.a,1.);
    sum+=c*b;
    zs+=b*other;
    if(modes.y>0.) ss+=b*texelFetch(uncertainty,q,0).r;
    w+=b;
  }
  if(w<=0.) discard;
  color=sum/w;
  z=zs/w;
  sigma=ss/w;
  valid=1.;
}`;

const over = `
uniform sampler2D front,back;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 a=texelFetch(front,p,0);
  result=a+(1.-a.a)*texelFetch(back,p,0);
}`;
const accumulate = `
uniform sampler2D source,previous;
uniform float first;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 value=texelFetch(source,p,0);
  result=(first>0.?vec4(0.):texelFetch(previous,p,0))+value;
}`;
const average = `
uniform sampler2D src;
uniform float weight;
out vec4 result;
void main(){result=texelFetch(src,ivec2(gl_FragCoord.xy),0)*weight;}`;

function orderedLayers(scope: Scope, layers: Surface[]) {
  if (!layers.length) throw new OpticsError("surface_missing", "Provide surfaces or an aperture draw callback.");
  let color = layers[layers.length - 1].color;
  let prior: Target | undefined;
  for (let i = layers.length - 2; i >= 0; i--) {
    const next = scope.allocate();
    scope.gpu.draw(next, over, { front: layers[i].color, back: color });
    if (prior) scope.drop(prior);
    color = next.texture;
    prior = next;
  }
  return { color, release: () => { if (prior) scope.drop(prior); } };
}

function prepare(scope: Scope, layer: Surface, lens: Lens, roi: Rect) {
  const out = scope.allocate();
  if (!layer.authored && lens.gain && lens.limit && !layer.sigma) {
    throw new OpticsError("depth_uncertainty_missing", "Captured focus requires the depth uncertainty plane.");
  }
  scope.gpu.draw(out, coc, {
    color: layer.color, depth: layer.z, uncertainty: layer.sigma, validity: layer.validity,
    lens: [lens.focus, lens.gain, lens.limit, lens.focusSigma ?? 0],
    flags: [Number(!!layer.validity), Number(!!layer.sigma), lens.scale ?? 1],
  });
  const [radius, error, uncertain, invalid] = scope.reduce(out.texture, roi, "vec4(abs(v.r),v.gba)", "max");
  if (invalid > 0) throw new OpticsError("depth_missing", "This receiver has unsupported optical depth.", {},
    "Restrict the focus interval or supply registered depth.", scope.bounds(out.texture, roi, "v.a>0."));
  if (uncertain > 0) throw new OpticsError("focus_uncertain", "The focus error exceeds one design pixel near the sharp plane.",
    { maxError: error, scale: lens.scale ?? 1 }, "Reduce gain or constrain the focus surface.",
    scope.bounds(out.texture, roi, "v.b>0."));
  return { out, radius, error };
}

function shift(scope: Scope, surface: Surface, blur: Target, disk: XY, fixed: boolean, held: Target[]): Surface {
  if (fixed) {
    if (!surface.backgroundContribution) return surface;
    // Dividing bB by b can produce a repeating fraction. Preserve float
    // precision until it is multiplied by transmittance in the resolve.
    const color = scope.allocate("float");
    held.push(color);
    scope.gpu.draw(color, normalizeMaterial, { source: surface.color });
    return { ...surface, color: color.texture, backgroundContribution: false };
  }
  const color = scope.allocate(), z = scope.allocate("z"), sigma = scope.allocate("sigma"), validity = scope.allocate("validity");
  held.push(color, z, sigma, validity);
  const uniforms: Bindings = {
    source: surface.color, depth: surface.z, blur: blur.texture, uncertainty: surface.sigma,
    extent: scope.size, disk, modes: [Number(!!surface.backgroundContribution), Number(!!surface.sigma)],
  };
  scope.gpu.draw([color, z, sigma, validity], splatFragment, uniforms, splatVertex);
  return { color: color.texture, z: z.texture, sigma: sigma.texture, validity: validity.texture, authored: surface.authored };
}

export function resolveFocus(scope: Scope, view: OpticalView, surfaces: Surface[], lens: Lens, draw?: ApertureDraw): FocusResult {
  validateLens(lens);
  const roi = viewBounds(view), [w, h] = view.size;
  const halo = Math.ceil(lens.limit);
  const footprint: Rect = [Math.max(0, roi[0] - halo), Math.max(0, roi[1] - halo), Math.min(w, roi[2] + halo), Math.min(h, roi[3] + halo)];
  const setup = surfaces.map(surface => prepare(scope, surface, lens, footprint));
  const maxRadius = Math.max(0, ...setup.map(s => s.radius));
  const maxError = Math.max(0, ...setup.map(s => s.error));
  const samples: XY[] = lens.gain === 0 || lens.limit === 0 || !draw && !maxRadius ? [[0, 0]] : diskSamples(24);
  let sum: Target | undefined;
  const held: Target[] = [], output = scope.allocate();
  const fixed = surfaces.map((s, i) => setup[i].radius ? undefined : shift(scope, s, setup[i].out, [0, 0], true, held));
  for (const disk of samples) {
    const temps: Target[] = [];
    const layers = surfaces.map((surface, i) => fixed[i] ?? shift(scope, surface, setup[i].out, disk, false, temps));
    const resolved = draw ? draw({ disk, layers, lens }) : orderedLayers(scope, layers);
    try {
      if (samples.length === 1) {
        scope.gpu.draw(output, average, { src: resolved.color, weight: 1 });
      } else {
        const next = scope.allocate("float");
        scope.gpu.draw(next, accumulate, { source: resolved.color, previous: sum?.texture, first: Number(!sum) });
        if (sum) scope.drop(sum);
        sum = next;
      }
    } finally {
      resolved.release?.();
      for (const t of temps) scope.drop(t);
    }
  }
  if (sum) scope.gpu.draw(output, average, { src: sum.texture, weight: 1 / samples.length });
  let missingPixels = 0;
  if (lens.requireBackground !== false) {
    const src = sum?.texture ?? output.texture;
    const threshold = samples.length - 0.0005;
    const condition = `v.a<${threshold}`;
    const [missing, samplesLost] = scope.reduce(src, roi, `vec4(float(${condition}),max(0.,${samples.length}.0-v.a),0.,0.)`);
    missingPixels = missing;
    if (missingPixels > 0) {
      throw new OpticsError("missing_background", "Aperture samples reveal an unobserved part of the background.",
        { missingPixels, samplesLost, samples: samples.length, maxRadius, requiredOverscan: halo },
        "Supply an aligned observed background, crop to supported rays or reduce the blur.",
        scope.bounds(src, roi, condition));
    }
  }
  scope.retain(output, ...setup.map(s => s.out));
  return {
    color: output.texture, coc: setup.map(s => s.out.texture),
    report: { samples: samples.length, maxRadius, maxError, support: roi, missingPixels }, release: scope.release,
  };
}

/** Aperture offset in homogeneous pixels for a generated vertex with w = optical Z. */
export function apertureOffset(z: number, disk: XY, lens: Lens): XY {
  const displacement = circleOfConfusion(z, lens).radius * z;
  return [disk[0] * displacement, disk[1] * displacement];
}
