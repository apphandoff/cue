import { type Format, type Scope } from "./gpu.js";
import { OpticsError, type XY } from "./model.js";

export interface OpticalPlane {
  size: XY;
  /** Prepared camera-Z, sigma and validity are scalar. Normals, matte and plane support are RGBA. */
  channels: 1 | 4;
  dtype: "f16" | "f32" | "u8";
}

export function uploadEvidence(scope: Scope, plane: OpticalPlane, raw: ArrayBuffer) {
  const [w, h] = plane.size;
  const { dtype, channels } = plane;
  const componentBytes = dtype === "u8" ? 1 : dtype === "f16" ? 2 : dtype === "f32" ? 4 : 0;
  const expected = w * h * channels * componentBytes;
  if (![w, h].every(x => Number.isSafeInteger(x) && x > 0) || ![1, 4].includes(channels) ||
      !componentBytes || !Number.isSafeInteger(expected) || expected !== raw.byteLength) {
    throw new OpticsError("plane_extent", "An optical plane does not match its declared raster and storage.",
      { plane, expected, received: raw.byteLength }, "Check the decompressed evidence and its dimensions.");
  }
  const format: Format = channels === 1 ? { u8: "validity", f16: "sigma", f32: "z" }[dtype] as Format
    : { u8: "bytes", f16: "rgba", f32: "float" }[dtype] as Format;
  const g = scope.gpu.gl;
  const target = scope.allocate(format);
  const data = dtype === "u8" ? new Uint8Array(raw) : dtype === "f16" ? new Uint16Array(raw) : new Float32Array(raw);
  g.bindTexture(g.TEXTURE_2D, target.texture);
  g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, w, h, channels === 4 ? g.RGBA : g.RED,
    dtype === "u8" ? g.UNSIGNED_BYTE : dtype === "f16" ? g.HALF_FLOAT : g.FLOAT, data);
  scope.gpu.check("optical plane upload");
  return { texture: target.texture, release: scope.release };
}

// At an observed mixed pixel R = a(F-I), so aF = aI + R and bB = I - aF.
// Quantize the larger component first and compute its complement from I.
// This keeps cancellation from changing a recorded half-float on recombination.
const split = `
uniform sampler2D plate,matte;
layout(location=0)out vec4 person;
layout(location=1)out vec4 background;
vec4 halfPrecision(vec4 v){
  return vec4(unpackHalf2x16(packHalf2x16(v.xy)),unpackHalf2x16(packHalf2x16(v.zw)));
}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 I=texelFetch(plate,p,0);
  vec4 m=texelFetch(matte,p,0);
  vec4 F=m.a*I+vec4(m.rgb,0.);
  vec4 B=I-F;
  bvec4 larger=greaterThanEqual(abs(F),abs(B));
  person=mix(I-halfPrecision(B),halfPrecision(F),larger);
  background=I-person;
}`;

export function splitMaterials(scope: Scope, plate: WebGLTexture, matte: WebGLTexture) {
  const person = scope.allocate(), background = scope.allocate();
  scope.gpu.draw([person, background], split, { plate, matte });
  return { person: person.texture, background: background.texture, release: scope.release };
}
