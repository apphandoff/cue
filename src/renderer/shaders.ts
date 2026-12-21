// cue v0.2 — GLSL ES 3.00 sources for the WebGL2 Float16 compositor (gl.ts). Pure strings: bundled into the page.
//
// Conventions: every texture stores row 0 = TOP of the frame, and v_uv.y = 0 is the top row, so no pass flips
// except `present` (canvas). Working space: linear-light Rec.709, premultiplied alpha, RGBA16F.
import { GLSL_HELPERS } from "./glsl.js";

export const VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const COLOR = `
const float PI = 3.14159265359;
vec3 unpm(vec4 c){ return c.a > 1e-5 ? c.rgb / c.a : vec3(0.0); }
vec3 lin2oklab(vec3 c){
  c = max(c, 0.0);
  float l = 0.4122214708*c.r + 0.5363325363*c.g + 0.0514459929*c.b;
  float m = 0.2119034982*c.r + 0.6806995451*c.g + 0.1073969566*c.b;
  float s = 0.0883024619*c.r + 0.2817188376*c.g + 0.6299787005*c.b;
  l = pow(l, 1.0/3.0); m = pow(m, 1.0/3.0); s = pow(s, 1.0/3.0);
  return vec3(0.2104542553*l + 0.7936177850*m - 0.0040720468*s, 1.9779984951*l - 2.4285922050*m + 0.4505937099*s, 0.0259040371*l + 0.7827717662*m - 0.8086757660*s);
}
vec3 oklab2lin(vec3 L){
  float l = L.x + 0.3963377774*L.y + 0.2158037573*L.z, m = L.x - 0.1055613458*L.y - 0.0638541728*L.z, s = L.x - 0.0894841775*L.y - 1.2914855480*L.z;
  l = l*l*l; m = m*m*m; s = s*s*s;
  return vec3(4.0767416621*l - 3.3077115913*m + 0.2309699292*s, -1.2684380046*l + 2.6097574011*m - 0.3413193965*s, -0.0041960863*l - 0.7034186147*m + 1.7076147010*s);
}
vec3 oklab2lch(vec3 L){ return vec3(L.x, length(L.yz), atan(L.z, L.y)); }
vec3 lch2oklab(vec3 c){ return vec3(c.x, c.y*cos(c.z), c.y*sin(c.z)); }
vec3 rgb2hsv(vec3 c){ vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y)/(6.0*d + e)), d/(q.x + e), q.x); }
vec3 hsv2rgb(vec3 c){ vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0/3.0, 1.0/3.0))*6.0 - 3.0); return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y); }
float hash13(vec3 p3){ p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float vnoise3(vec3 p){ vec3 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(mix(hash13(i), hash13(i+vec3(1,0,0)), f.x), mix(hash13(i+vec3(0,1,0)), hash13(i+vec3(1,1,0)), f.x), f.y),
             mix(mix(hash13(i+vec3(0,0,1)), hash13(i+vec3(1,0,1)), f.x), mix(hash13(i+vec3(0,1,1)), hash13(i+vec3(1,1,1)), f.x), f.y), f.z); }
float fbm3(vec3 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++){ s += a*vnoise3(p); p = p*2.02 + 11.7; a *= 0.5; } return s; }
`;

export const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
in vec2 v_uv;
out vec4 o;
uniform sampler2D u_src;
uniform vec2 u_res;
uniform float u_time;
vec4 S(vec2 uv){ return texture(u_src, uv); }
${GLSL_HELPERS}
${COLOR}
`;

const triangularNoise=`
float ditherNoise(vec2 p){
  // Difference of two spatially high-passed uniform fields, each remapped
  // to a uniform marginal. Triangular PDF, bounded by a single code value.
  float a=fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))));
  float b=fract(52.9829189*fract(dot(p.yx+vec2(143.,7.),vec2(.06711056,.00583715))));
  return a-b;
}
`;
const fs = (body: string) => HEAD + body;

// ───────────────────────────── plumbing ─────────────────────────────

export const CORE: Record<string, string> = {
  copy: fs(`uniform float u_op; void main(){ o = S(v_uv) * u_op; }`),
  /** DOM plate upload (sRGB, straight alpha from texElementSubImage2D) → linear premultiplied */
  upload: fs(`uniform float u_op; uniform int u_premul; void main(){ vec4 c = S(v_uv); vec3 s = u_premul == 1 ? unpm(c) : c.rgb; o = vec4(srgb2lin(s) * c.a, c.a) * u_op; }`),
  // Store two little-endian components in a four-byte RGBA8 texel. Packing
  // after the linear compositor avoids a float readback, a CPU quantization
  // loop and an extra pass stripping alpha from 48-bit RGB exports.
  pack16: fs(`uniform int u_alpha; uniform float u_width;
    vec4 pixel(int x){
      vec4 c=S(vec2((float(x)+.5)/u_width,v_uv.y));
      float a=clamp(c.a,0.,1.);
      vec3 rgb=lin2srgb(unpm(vec4(c.rgb,max(a,1e-5))));
      return clamp(vec4(u_alpha==1?rgb:rgb*a,a),0.,1.);
    }
    void main(){
      int k=int(gl_FragCoord.x);
      vec2 v;
      if(u_alpha==1){
        vec4 c=pixel(k/2);
        v=(k%2==0)?c.rg:c.ba;
      }else{
        int x=2*(k/3);
        if(k%3==0)v=pixel(x).rg;
        else if(k%3==1)v=vec2(pixel(x).b,pixel(x+1).r);
        else v=pixel(x+1).gb;
      }
      vec2 n=floor(v*65535.+.5);
      o=vec4(mod(n.x,256.),floor(n.x/256.),mod(n.y,256.),floor(n.y/256.))/255.;
    }`),
  /** linear premultiplied → sRGB canvas (flipped), optional straight alpha, ordered dither */
  // Four luma samples per texel above two interleaved CbCr pairs.
  // Downsample chroma in nonlinear RGB before the only quantization.
  nv12: fs(triangularNoise+`
    uniform vec2 u_size;
    uniform float u_dither;
    const vec3 weights=vec3(.2126,.7152,.0722);
    vec3 rgb(vec2 p){
      vec4 c=S((p+.5)/u_size);
      return clamp(lin2srgb(unpm(c)),0.,1.)*clamp(c.a,0.,1.);
    }
    float y(vec2 p){
      return 16.+219.*dot(rgb(p),weights)+ditherNoise(p)*u_dither;
    }
    vec2 uv(vec2 p){
      vec3 c=.25*(rgb(p)+rgb(p+vec2(1,0))+rgb(p+vec2(0,1))+rgb(p+1.));
      return 128.+224.*(c.br-dot(c,weights))/vec2(1.8556,1.5748);
    }
    void main(){
      vec2 p=floor(gl_FragCoord.xy)*vec2(4.,1.);
      if(p.y<u_size.y){
        o=clamp(vec4(y(p),y(p+vec2(1,0)),y(p+vec2(2,0)),y(p+vec2(3,0))),16.,235.)/255.;
      }else{
        p.y=2.*(p.y-u_size.y);
        o=clamp(vec4(uv(p),uv(p+vec2(2,0))),16.,240.)/255.;
      }
    }`),
  present: fs(triangularNoise+`uniform int u_alpha; uniform float u_dither; void main(){
    vec4 c = texture(u_src, vec2(v_uv.x, 1.0 - v_uv.y));
    float a = clamp(c.a, 0.0, 1.0);
    vec3 s = lin2srgb(unpm(vec4(c.rgb, max(c.a, 1e-5))));
    s+=ditherNoise(gl_FragCoord.xy)*u_dither/255.;
    if (u_alpha == 1) o = vec4(s * a, a); else o = vec4(s * a + (1.0 - a) * vec3(0.0), 1.0);
  }`),
  /** to 16-bit-friendly sRGB (non-flipped; rows top→bottom) for readPixels */
  encode: fs(triangularNoise+`uniform int u_alpha; uniform float u_dither; void main(){ vec4 c = S(v_uv); float a = clamp(c.a, 0.0, 1.0); vec3 s = lin2srgb(unpm(vec4(c.rgb, max(c.a, 1e-5)))); o = u_alpha == 1 ? vec4(s, a) : vec4(s * a, 1.0); o.rgb=clamp(o.rgb+ditherNoise(gl_FragCoord.xy)*u_dither/255.,0.,1.); }`),
  solid: fs(`uniform vec4 u_color; void main(){ o = u_color; }`),
  noise: fs(`uniform vec4 u_color; uniform float u_intensity; uniform float u_seed; void main(){
    vec2 p = v_uv * u_res; float n = hash12(p + fract(u_time * 0.001) * 917.0 + u_seed * 13.0) - 0.5;
    float n2 = noise2(p / 3.0 + u_time * 0.01) - 0.5;
    vec3 c = u_color.rgb * (1.0 + (n * 0.8 + n2 * 0.6) * u_intensity);
    o = vec4(max(c, 0.0), 1.0) * u_color.a; }`),
  /** background post: dim / blur(done outside) / grain / hue */
  bgpost: fs(`uniform float u_dim; uniform float u_grain; uniform float u_hue; void main(){
    vec4 c = S(v_uv); vec3 rgb = c.rgb;
    if (u_hue != 0.0){ vec3 l = oklab2lch(lin2oklab(unpm(c))); l.z += radians(u_hue); rgb = oklab2lin(lch2oklab(l)) * c.a; }
    rgb *= 1.0 - u_dim;
    if (u_grain > 0.0){ float n = hash12(v_uv * u_res + fract(u_time * 0.0007) * 733.0) - 0.5; rgb *= 1.0 + n * u_grain * 0.9; }
    o = vec4(max(rgb, 0.0), c.a); }`),
  down: fs(`void main(){ vec2 t = 1.0 / vec2(textureSize(u_src, 0)); vec4 s = S(v_uv) * 4.0;
    s += S(v_uv + vec2(-t.x, -t.y)) + S(v_uv + vec2(t.x, -t.y)) + S(v_uv + vec2(-t.x, t.y)) + S(v_uv + vec2(t.x, t.y));
    o = s / 8.0; }`),
  /** separable gaussian, sigma in texels of the source texture */
  blur1d: fs(`uniform vec2 u_dir; uniform float u_sigma; void main(){
    vec2 t = u_dir / vec2(textureSize(u_src, 0));
    if (u_sigma < 0.2){ o = S(v_uv); return; }
    int K = int(min(ceil(u_sigma * 3.0), 40.0));
    vec4 acc = S(v_uv); float wsum = 1.0;
    for (int i = 1; i <= 40; i++){ if (i > K) break; float fi = float(i); float w = exp(-0.5 * fi * fi / (u_sigma * u_sigma));
      acc += (S(v_uv + t * fi) + S(v_uv - t * fi)) * w; wsum += 2.0 * w; }
    o = acc / wsum; }`),
  /** one-sided blur (drip) */
  blur1s: fs(`uniform vec2 u_dir; uniform float u_len; void main(){
    vec2 t = u_dir / vec2(textureSize(u_src, 0)); vec4 acc = vec4(0.0); float ws = 0.0;
    for (int i = 0; i < 48; i++){ float f = float(i) / 47.0; float w = exp(-3.0 * f); acc += S(v_uv - t * f * u_len) * w; ws += w; }
    o = acc / ws; }`),
  /** directional box-gaussian with arbitrary angle (motion style) */
  dirblur: fs(`uniform vec2 u_dir; uniform float u_len; uniform int u_n; void main(){
    vec2 t = u_dir / u_res; vec4 acc = vec4(0.0); float ws = 0.0;
    for (int i = 0; i < 64; i++){ if (i >= u_n) break; float f = (float(i) / float(max(u_n - 1, 1)) - 0.5); float w = 1.0 - abs(f) * 0.6;
      acc += S(v_uv + t * f * u_len) * w; ws += w; }
    o = acc / ws; }`),
  /** composite src over dst with one of 18 blend modes (separable modes computed on sRGB-encoded values like CSS) */
  composite: fs(`uniform sampler2D u_dst; uniform int u_mode; uniform float u_op;
    float bsoft(float b, float s){ float d = b <= 0.25 ? ((16.0*b - 12.0)*b + 4.0)*b : sqrt(b);
      return s <= 0.5 ? b - (1.0 - 2.0*s)*b*(1.0 - b) : b + (2.0*s - 1.0)*(d - b); }
    float bdodge(float b, float s){ return b == 0.0 ? 0.0 : (s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s))); }
    float bburn(float b, float s){ return b >= 1.0 ? 1.0 : (s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s)); }
    float bhard(float b, float s){ return s <= 0.5 ? b * 2.0 * s : 1.0 - (1.0 - b) * (1.0 - (2.0*s - 1.0)); }
    float lum(vec3 c){ return dot(c, vec3(0.3, 0.59, 0.11)); }
    vec3 clipc(vec3 c){ float l = lum(c), n = min(min(c.r, c.g), c.b), x = max(max(c.r, c.g), c.b);
      if (n < 0.0) c = l + (c - l) * l / max(l - n, 1e-5); if (x > 1.0) c = l + (c - l) * (1.0 - l) / max(x - l, 1e-5); return c; }
    vec3 setlum(vec3 c, float l){ return clipc(c + (l - lum(c))); }
    float sat(vec3 c){ return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
    vec3 setsat(vec3 c, float s){ float mx = max(max(c.r, c.g), c.b), mn = min(min(c.r, c.g), c.b); return mx > mn ? (c - mn) * s / (mx - mn) : vec3(0.0); }
    vec3 B(vec3 b, vec3 s){
      if (u_mode == 1) return b * s;
      if (u_mode == 2) return b + s - b * s;
      if (u_mode == 3) return vec3(bhard(s.r, b.r), bhard(s.g, b.g), bhard(s.b, b.b));
      if (u_mode == 4) return min(b, s);
      if (u_mode == 5) return max(b, s);
      if (u_mode == 6) return vec3(bdodge(b.r, s.r), bdodge(b.g, s.g), bdodge(b.b, s.b));
      if (u_mode == 7) return vec3(bburn(b.r, s.r), bburn(b.g, s.g), bburn(b.b, s.b));
      if (u_mode == 8) return vec3(bhard(b.r, s.r), bhard(b.g, s.g), bhard(b.b, s.b));
      if (u_mode == 9) return vec3(bsoft(b.r, s.r), bsoft(b.g, s.g), bsoft(b.b, s.b));
      if (u_mode == 10) return abs(b - s);
      if (u_mode == 11) return b + s - 2.0 * b * s;
      if (u_mode == 12) return setlum(setsat(s, sat(b)), lum(b));
      if (u_mode == 13) return setlum(setsat(b, sat(s)), lum(b));
      if (u_mode == 14) return setlum(s, lum(b));
      if (u_mode == 15) return setlum(b, lum(s));
      if (u_mode == 16) return max(b + s - 1.0, 0.0);
      if (u_mode == 17) return min(b + s, 1.0);
      return s; }
    void main(){
      vec4 d = texture(u_dst, v_uv); vec4 s = S(v_uv) * u_op;
      if (u_mode == 0){ o = s + d * (1.0 - s.a); return; }
      if (u_mode == 17){ o = vec4(s.rgb + d.rgb, s.a + d.a * (1.0 - s.a)); return; }
      vec3 cb = lin2srgb(unpm(d)), cs = lin2srgb(unpm(s));
      vec3 mixd = (1.0 - d.a) * cs + d.a * clamp(B(cb, cs), 0.0, 1.0);
      vec3 rs = srgb2lin(mixd) * s.a;
      o = vec4(rs + d.rgb * (1.0 - s.a), s.a + d.a * (1.0 - s.a)); }`),
  /** track mattes: multiply by another plate's alpha / luma */
  matte: fs(`uniform sampler2D u_m; uniform int u_mode; uniform float u_op; void main(){
    vec4 m = texture(u_m, v_uv); float k;
    if (u_mode == 0) k = m.a; else if (u_mode == 1) k = 1.0 - m.a;
    else if (u_mode == 2) k = luma(lin2srgb(unpm(m))) * m.a; else k = 1.0 - luma(lin2srgb(unpm(m))) * m.a;
    o = S(v_uv) * mix(1.0, k, u_op); }`),
  /** effect sockets: per-pixel mix of the pre-effect (u_a) and post-effect (u_src) images */
  fxmix: fs(`uniform sampler2D u_a; uniform sampler2D u_item; uniform int u_hasmask; uniform int u_shape; uniform vec4 u_rect; uniform float u_feather; uniform int u_inv;
    uniform int u_nmaps; uniform ivec4 u_msrc; uniform vec4 u_mamt; uniform ivec4 u_minv; uniform float u_mix;
    float mapv(int s, vec4 a, vec4 it){
      if (s == 0) return luma(lin2srgb(unpm(a)));
      if (s == 1) return a.a;
      if (s == 2) return luma(lin2srgb(unpm(it))) * it.a;
      if (s == 3) return v_uv.x;
      return fbm(v_uv * vec2(u_res.x / u_res.y, 1.0) * 4.0 + u_time * 0.0002); }
    void main(){
      vec4 a = texture(u_a, v_uv), b = S(v_uv), it = texture(u_item, v_uv);
      float k = u_mix;
      if (u_hasmask == 1){
        vec2 p = v_uv * u_res; vec2 c = u_rect.xy + u_rect.zw * 0.5; float f = max(u_feather, 0.5); float m;
        if (u_shape == 0){ vec2 d = abs(p - c) - u_rect.zw * 0.5; float sd = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); m = 1.0 - smoothstep(-f * 0.5, f * 0.5, sd); }
        else { vec2 q = (p - c) / max(u_rect.zw * 0.5, vec2(1.0)); float sd = (length(q) - 1.0) * min(u_rect.z, u_rect.w) * 0.5; m = 1.0 - smoothstep(-f * 0.5, f * 0.5, sd); }
        if (u_inv == 1) m = 1.0 - m; k *= m; }
      for (int i = 0; i < 4; i++){ if (i >= u_nmaps) break; float v = mapv(u_msrc[i], a, it); if (u_minv[i] == 1) v = 1.0 - v; k *= mix(1.0, v, u_mamt[i]); }
      o = mix(a, b, clamp(k, 0.0, 1.0)); }`),
  /** Integrate the projected tangent only over the shutter interval on this side of the cut. */
  mb: fs(`uniform mat3 u_velocity; uniform vec2 u_exposure; uniform int u_samples,u_adaptive;
    void main(){
      vec2 p=v_uv*u_res;
      vec3 dp=u_velocity*vec3(p,1.);
      vec2 velocity=dp.xy-dp.z*p;
      float distance=length(velocity)*(u_exposure.y-u_exposure.x);
      if(distance<.45){o=S(v_uv);return;}
      int n=u_adaptive==1?min(u_samples,1+int(ceil(distance*.7))):u_samples;
      vec2 stepUV=velocity/u_res;
      vec4 acc=vec4(0.);float weight=0.;
      for(int i=0;i<32;i++){
        if(i>=n)break;
        float dt=mix(u_exposure.x,u_exposure.y,(float(i)+.5)/float(n));
        vec2 uv=v_uv-dt*stepUV;
        if(any(lessThan(uv,vec2(0)))||any(greaterThan(uv,vec2(1))))continue;
        acc+=S(uv);weight++;
      }
      o=weight>0.?acc/weight:S(v_uv);
    }`),
  /** depth of field bokeh: golden-angle disk with 4 kernel shapes + highlight boost */
  dof: fs(`uniform float u_r; uniform int u_shape; uniform float u_cat; uniform float u_ana; uniform float u_boost; uniform int u_n; uniform vec3 u_portrait;
    void main(){
      float r = u_r;
      if (u_shape == 3){ vec2 d = (v_uv - u_portrait.xy) * vec2(u_res.x / u_res.y, 1.0); r *= smoothstep(u_portrait.z * 0.8, u_portrait.z * 1.6, length(d)); }
      if (r < 0.35){ o = S(v_uv); return; }
      vec4 acc = vec4(0.0); float ws = 0.0; float ga = 2.39996323;
      vec2 off = (v_uv - 0.5) * 2.0;
      for (int i = 0; i < 64; i++){ if (i >= u_n) break; float fi = float(i) + 0.5; float rr = sqrt(fi / float(u_n)); float th = fi * ga;
        vec2 d = vec2(cos(th), sin(th)) * rr;
        if (u_shape == 1) d.x /= u_ana;
        if (u_shape == 2){ vec2 q = d + off * u_cat * 0.6; if (length(q) > 1.0) continue; }
        vec4 c = texture(u_src, v_uv + d * r / u_res);
        float l = luma(unpm(c)); float w = 1.0 + max(l - 0.8, 0.0) * u_boost * 4.0;
        acc += c * w; ws += w; }
      o = acc / max(ws, 1e-5); }`),
  /** trails: blend the current plate with its decayed history */
  trails: fs(`uniform sampler2D u_prev; uniform int u_mode; uniform float u_decay; uniform vec2 u_shift; void main(){
    vec4 c = S(v_uv); vec4 p = texture(u_prev, v_uv - (u_mode == 2 ? u_shift / u_res : vec2(0.0))) * u_decay;
    if (u_mode == 0) o = c + p * (1.0 - c.a);
    else if (u_mode == 1) o = min(c + p * 0.6, vec4(4.0));
    else o = c + p * (1.0 - c.a); }`),
  /** shot → frame with transition transform / clip / opacity */
  shotout: fs(`uniform vec4 u_tr; uniform vec4 u_clip; uniform int u_hasclip; void main(){
    vec2 p = v_uv * u_res; vec2 c = u_res * 0.5; vec2 q = (p - c - u_tr.xy) / max(u_tr.z, 1e-4) + c; vec2 uv = q / u_res;
    vec4 col = (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : texture(u_src, uv);
    if (u_hasclip == 1 && (p.x < u_clip.x || p.y < u_clip.y || p.x > u_clip.z || p.y > u_clip.w)) col = vec4(0.0);
    o = col * u_tr.w; }`),
  overlay: fs(`uniform vec4 u_color; void main(){ vec4 c = S(v_uv); o = vec4(mix(c.rgb, u_color.rgb, u_color.a), mix(c.a, 1.0, u_color.a)); }`),
  /** adjustment layer: apply the processed accumulator under the silhouette */
  adjmix: fs(`uniform sampler2D u_a; uniform sampler2D u_m; uniform float u_op; void main(){ float k = texture(u_m, v_uv).a * u_op; o = mix(texture(u_a, v_uv), S(v_uv), k); }`),
  /** writes plate depth into the depth buffer where it is opaque */
  depth: fs(`uniform sampler2D u_d; uniform float u_z; void main(){ float a = S(v_uv).a; vec4 d = texture(u_d, v_uv); o = vec4(mix(d.r, u_z, step(0.35, a)), 0.0, 0.0, 1.0); }`),
  /** bright pass with soft knee (bloom/glow) */
  bright: fs(`uniform float u_threshold; uniform float u_knee; uniform vec4 u_tint; void main(){
    vec4 c = S(v_uv); float l = max(max(c.r, c.g), c.b); float k = max(u_knee, 1e-4);
    float soft = clamp(l - u_threshold + k, 0.0, 2.0 * k); soft = soft * soft / (4.0 * k + 1e-5);
    float w = max(soft, l - u_threshold) / max(l, 1e-5);
    o = vec4(c.rgb * w * u_tint.rgb, 0.0); }`),
  /** add a blurred bright texture back (bloom/glow composite) with tone mapping and dispersion */
  addglow: fs(`uniform sampler2D u_g; uniform float u_intensity; uniform int u_tone; uniform float u_disp; uniform float u_dots; void main(){
    vec4 c = S(v_uv); vec2 d = (v_uv - 0.5) * u_disp * 0.02;
    vec3 g = vec3(texture(u_g, v_uv + d).r, texture(u_g, v_uv).g, texture(u_g, v_uv - d).b) * u_intensity;
    if (u_dots > 0.0){ vec2 p = fract(v_uv * u_res / 9.0) - 0.5; g *= smoothstep(0.42, 0.18, length(p)) * 2.2; }
    if (u_tone == 1) g = g / (1.0 + g * 0.5);
    else if (u_tone == 2) g = (g * (2.51 * g + 0.03)) / (g * (2.43 * g + 0.59) + 0.14);
    else if (u_tone == 3) g = g * g * 1.4;
    o = vec4(c.rgb + g * max(c.a, 0.0) + g * (1.0 - c.a), max(c.a, min(1.0, luma(g)))); }`),
  /** outer glow / agent glow from a blurred alpha */
  outerglow: fs(`uniform sampler2D u_b; uniform vec4 u_color; uniform float u_intensity; uniform int u_agent; uniform vec4 u_cols[8]; uniform int u_nc; uniform float u_t; uniform vec4 u_bounds;
    void main(){
      vec4 c = S(v_uv); float b = texture(u_b, v_uv).a;
      vec3 col = u_color.rgb;
      if (u_agent == 1){ vec2 ctr = u_bounds.xy + u_bounds.zw * 0.5; vec2 d = v_uv * u_res - ctr; float a = atan(d.y, d.x) / (2.0 * PI) + 0.5 + u_t;
        float f = fract(a) * float(u_nc); int i0 = int(floor(f)); int i1 = (i0 + 1) % u_nc; vec3 c0 = u_cols[0].rgb, c1 = u_cols[0].rgb;
        for (int i = 0; i < 8; i++){ if (i == i0) c0 = u_cols[i].rgb; if (i == i1) c1 = u_cols[i].rgb; }
        col = mix(c0, c1, smoothstep(0.0, 1.0, fract(f))); }
      float g = clamp(b * u_intensity, 0.0, 4.0);
      vec3 gl = col * g;
      o = vec4(c.rgb + gl * (1.0 - c.a), c.a + min(1.0, g) * (1.0 - c.a)); }`),
  /** inner shadow: colour where the (shifted, blurred) alpha is missing, inside the shape */
  innershadow: fs(`uniform sampler2D u_b; uniform vec4 u_color; uniform vec2 u_off; void main(){
    vec4 c = S(v_uv); float b = texture(u_b, v_uv - u_off / u_res).a; float k = (1.0 - b) * c.a * u_color.a;
    o = vec4(mix(c.rgb, u_color.rgb * c.a, k), c.a); }`),
  /** spread: grow/shrink alpha by thresholding a blurred alpha */
  spread: fs(`uniform float u_t; void main(){ float a = S(v_uv).a; o = vec4(0.0, 0.0, 0.0, smoothstep(u_t - 0.08, u_t + 0.08, a)); }`),
  /** backdrop blur / filters / liquid glass under a silhouette */
  backdrop: fs(`uniform sampler2D u_shape; uniform sampler2D u_h; uniform sampler2D u_sharp; uniform int u_glass; uniform float u_refr; uniform float u_disp; uniform float u_hl; uniform vec4 u_tint;
    uniform float u_bright; uniform float u_contrast; uniform float u_sat; uniform float u_hue; uniform float u_gray; uniform float u_inv; uniform float u_sepia;
    vec3 filt(vec3 c){ c *= u_bright; c = (c - 0.18) * u_contrast + 0.18; float l = luma(c); c = mix(vec3(l), c, u_sat);
      if (u_hue != 0.0){ vec3 h = oklab2lch(lin2oklab(c)); h.z += radians(u_hue); c = oklab2lin(lch2oklab(h)); }
      c = mix(c, vec3(luma(c)), u_gray); c = mix(c, vec3(1.0) - c, u_inv);
      vec3 sp = vec3(dot(c, vec3(0.393, 0.769, 0.189)), dot(c, vec3(0.349, 0.686, 0.168)), dot(c, vec3(0.272, 0.534, 0.131))); c = mix(c, sp, u_sepia); return max(c, 0.0); }
    void main(){
      float m = texture(u_shape, v_uv).a;
      if (m < 0.002){ o = vec4(0.0); return; }
      vec2 off = vec2(0.0); float hl = 0.0;
      if (u_glass == 1){
        vec2 t = 1.0 / u_res; float h = texture(u_h, v_uv).a;
        vec2 g = vec2(texture(u_h, v_uv + vec2(t.x * 2.0, 0.0)).a - texture(u_h, v_uv - vec2(t.x * 2.0, 0.0)).a, texture(u_h, v_uv + vec2(0.0, t.y * 2.0)).a - texture(u_h, v_uv - vec2(0.0, t.y * 2.0)).a);
        float edge = 1.0 - h; off = -g * u_refr * 6.0 * t * (0.4 + edge * 2.0);
        hl = clamp(dot(normalize(g + 1e-6), normalize(vec2(-0.6, -0.8))), 0.0, 1.0) * smoothstep(0.0, 0.25, length(g) * 8.0) * u_hl; }
      vec3 c;
      if (u_glass == 1 && u_disp > 0.0) c = vec3(texture(u_src, v_uv + off * (1.0 + u_disp * 0.3)).r, texture(u_src, v_uv + off).g, texture(u_src, v_uv + off * (1.0 - u_disp * 0.3)).b);
      else c = texture(u_src, v_uv + off).rgb;
      c = filt(c);
      c = mix(c, u_tint.rgb, u_tint.a);
      c += hl * 0.6;
      o = vec4(c, 1.0) * m; }`),
};

// ───────────────────────────── 34 effects (+ layer FX) ─────────────────────────────

export const EFFECT_FS: Record<string, string> = {
  vignette: fs(`uniform float u_intensity; uniform float u_size; uniform float u_softness; uniform float u_roundness; uniform vec4 u_color; uniform vec2 u_center; void main(){
    vec4 c = S(v_uv); vec2 d = v_uv - u_center; d.x *= mix(1.0, u_res.x / u_res.y, u_roundness);
    float r = length(d) / 0.7071; float v = smoothstep(u_size, u_size + max(u_softness, 0.001), r) * u_intensity;
    o = vec4(mix(c.rgb, u_color.rgb * max(c.a, 0.0), v), c.a); }`),
  chromaticAberration: fs(`uniform float u_amount; uniform vec2 u_center; uniform float u_radial; uniform float u_angle; void main(){
    vec2 dir = u_radial > 0.5 ? (v_uv - u_center) * 2.0 : vec2(cos(radians(u_angle)), sin(radians(u_angle)));
    vec2 off = dir * u_amount / u_res;
    vec4 r = S(v_uv + off), g = S(v_uv), b = S(v_uv - off);
    o = vec4(r.r, g.g, b.b, max(max(r.a, g.a), b.a)); }`),
  filmGrain: fs(`uniform int u_stock; uniform float u_intensity; uniform float u_size; uniform float u_shadows; uniform float u_midtones; uniform float u_highlights; uniform int u_blend; uniform float u_rate; uniform float u_chroma; uniform float u_seed;
    float grain(vec2 p, float fr, float k){ return (noise2(p + fr * 37.17 + k) + noise2(p * 2.1 + fr * 11.3 + k * 3.0) * 0.5 - 0.75) * 1.33; }
    void main(){
      vec4 c = S(v_uv); vec3 s = lin2srgb(unpm(c));
      float sz = u_size; float amt = u_intensity; bool mono = false; vec3 tint = vec3(1.0);
      if (u_stock == 1){ tint = vec3(0.9, 0.95, 1.1); }
      else if (u_stock == 2){ sz *= 1.15; amt *= 1.1; }
      else if (u_stock == 3){ sz *= 0.85; amt *= 0.8; }
      else if (u_stock == 4){ sz *= 0.9; amt *= 0.85; tint = vec3(1.0, 1.02, 0.98); }
      else if (u_stock == 5){ mono = true; sz *= 1.25; amt *= 1.2; }
      else if (u_stock == 6){ mono = true; sz *= 1.4; amt *= 1.4; }
      float fr = floor(u_time * u_rate);
      vec2 p = v_uv * u_res / max(sz, 0.3) + u_seed * 17.0;
      float gm = grain(p, fr, 0.0);
      vec3 g = mono ? vec3(gm) : mix(vec3(gm), vec3(gm, grain(p, fr, 5.1), grain(p, fr, 9.7)), u_chroma);
      g *= tint;
      float l = luma(s); float zone = u_shadows * (1.0 - smoothstep(0.0, 0.45, l)) + u_midtones * (1.0 - abs(l - 0.5) * 2.0) + u_highlights * smoothstep(0.55, 1.0, l);
      vec3 n = g * amt * zone * 0.35;
      vec3 r;
      if (u_blend == 0) r = s + n * (1.0 - abs(s - 0.5) * 1.2);
      else if (u_blend == 1) r = s + n * 0.7 * s * (1.0 - s) * 4.0;
      else if (u_blend == 2) r = s + n * 0.6;
      else r = s * (1.0 + n);
      o = vec4(srgb2lin(clamp(r, 0.0, 1.0)) * c.a, c.a); }`),
  ghost: fs(`uniform float u_copies; uniform float u_spacing; uniform float u_intensity; uniform float u_threshold; uniform float u_dispersion; uniform vec4 u_tint; void main(){
    vec4 c = S(v_uv); vec3 acc = vec3(0.0); vec2 d = (vec2(0.5) - v_uv);
    for (int i = 0; i < 8; i++){ if (float(i) >= u_copies) break; float k = u_spacing * float(i + 1);
      vec2 p = v_uv + d * k * 2.0; vec2 dd = d * u_dispersion * 0.05;
      vec3 s = vec3(S(p + dd).r, S(p).g, S(p - dd).b);
      float w = 1.0 - smoothstep(0.0, 0.75, length(p - 0.5));
      acc += max(s - u_threshold, 0.0) * w / float(i + 1); }
    o = vec4(c.rgb + acc * u_tint.rgb * u_intensity, c.a); }`),
  gradientMap: fs(`uniform int u_preset; uniform vec4 u_shadow; uniform vec4 u_highlight; uniform float u_mix;
    vec3 P(int p, float t){
      vec3 a, b, m;
      if (p == 0){ a = vec3(0.02, 0.03, 0.12); m = vec3(0.1, 0.35, 0.9); b = vec3(0.85, 0.95, 1.0); }
      else if (p == 1){ a = vec3(0.12, 0.01, 0.08); m = vec3(0.9, 0.25, 0.1); b = vec3(1.0, 0.85, 0.35); }
      else if (p == 2){ a = vec3(0.0); m = vec3(0.18); b = vec3(1.0); }
      else if (p == 3){ a = vec3(0.01, 0.06, 0.05); m = vec3(0.1, 0.6, 0.45); b = vec3(0.85, 1.0, 0.9); }
      else { a = vec3(0.05, 0.0, 0.15); m = vec3(0.95, 0.05, 0.35); b = vec3(1.0, 1.0, 0.6); }
      if (u_shadow.a >= 0.0) a = u_shadow.rgb; if (u_highlight.a >= 0.0) b = u_highlight.rgb;
      if (u_shadow.a >= 0.0 || u_highlight.a >= 0.0) m = oklab2lin(mix(lin2oklab(a), lin2oklab(b), 0.5));
      return t < 0.5 ? oklab2lin(mix(lin2oklab(a), lin2oklab(m), t * 2.0)) : oklab2lin(mix(lin2oklab(m), lin2oklab(b), t * 2.0 - 1.0)); }
    void main(){ vec4 c = S(v_uv); float l = luma(lin2srgb(unpm(c))); vec3 g = P(u_preset, clamp(l, 0.0, 1.0)); o = vec4(mix(c.rgb, g * c.a, u_mix), c.a); }`),
  edgeFade: fs(`uniform float u_amount; uniform float u_top; uniform float u_right; uniform float u_bottom; uniform float u_left; void main(){
    vec2 p = v_uv * u_res; float a = max(u_amount, 1.0); float k = 1.0;
    if (u_left > 0.5) k *= smoothstep(0.0, a, p.x); if (u_right > 0.5) k *= smoothstep(0.0, a, u_res.x - p.x);
    if (u_top > 0.5) k *= smoothstep(0.0, a, p.y); if (u_bottom > 0.5) k *= smoothstep(0.0, a, u_res.y - p.y);
    o = S(v_uv) * k; }`),
  glitch: fs(`uniform float u_amount; uniform float u_block_size; uniform float u_speed; uniform float u_rgb_shift; uniform float u_scanlines; uniform float u_seed; void main(){
    float fr = floor(u_time * u_speed); vec2 p = v_uv * u_res;
    vec2 blk = floor(p / vec2(u_block_size * 3.0, u_block_size)); float r = hash12(blk + fr * 7.13 + u_seed);
    float on = step(1.0 - u_amount * 0.35, r);
    vec2 off = vec2((hash12(blk + fr + 3.1) - 0.5) * u_block_size * 4.0 * on, 0.0) / u_res;
    float line = hash12(vec2(floor(p.y / 3.0), fr)); off.x += step(1.0 - u_amount * 0.08, line) * (line - 0.5) * 0.1;
    vec2 sh = vec2(u_rgb_shift * u_amount * (0.3 + on), 0.0) / u_res;
    vec4 cr = S(v_uv + off + sh), cg = S(v_uv + off), cb = S(v_uv + off - sh);
    vec4 c = vec4(cr.r, cg.g, cb.b, max(cg.a, max(cr.a, cb.a)));
    if (on > 0.5 && hash12(blk + 9.0 + fr) > 0.7) c.rgb = c.rgb.gbr;
    c.rgb *= 1.0 - u_scanlines * 0.5 * (0.5 + 0.5 * sin(p.y * PI));
    o = c; }`),
  fisheye: fs(`uniform float u_amount; uniform vec2 u_center; void main(){
    vec2 asp = vec2(u_res.x / u_res.y, 1.0); vec2 d = (v_uv - u_center) * asp; float r = length(d);
    float k = u_amount; float rr = k > 0.0 ? r * (1.0 - k * 0.5 + k * 0.5 * r * r * 2.0) : r / (1.0 + (-k) * r * r * 2.0);
    vec2 uv = u_center + (r > 0.0 ? d / r * rr : d) / asp;
    o = (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : S(uv); }`),
  lensDistortion: fs(`uniform float u_k1; uniform float u_k2; uniform float u_scale; uniform vec2 u_center; void main(){
    vec2 asp = vec2(u_res.x / u_res.y, 1.0); vec2 d = (v_uv - u_center) * asp * 2.0 / u_scale; float r2 = dot(d, d) / (asp.x * asp.x);
    vec2 q = d * (1.0 + u_k1 * r2 + u_k2 * r2 * r2); vec2 uv = u_center + q / asp * 0.5;
    o = (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : S(uv); }`),
  displace: fs(`uniform float u_amount; uniform float u_scale; uniform float u_speed; uniform float u_angle; uniform float u_seed; void main(){
    vec2 asp = vec2(u_res.x / u_res.y, 1.0); vec2 p = v_uv * asp * u_scale + u_seed * 3.1; float t = u_time * u_speed;
    vec2 n = vec2(fbm(p + vec2(t, 0.0)), fbm(p + vec2(5.2, 1.3 - t))) - 0.5;
    n = rot2(radians(u_angle)) * n;
    o = S(v_uv + n * 2.0 * u_amount / u_res); }`),
  glass: fs(`uniform int u_pattern; uniform float u_refraction; uniform float u_blur; uniform float u_scale; uniform float u_angle; uniform float u_highlight; void main(){
    vec2 p = rot2(radians(u_angle)) * (v_uv * u_res) / u_scale; vec2 n; float h;
    if (u_pattern == 0){ float r = length(p - u_res / u_scale * 0.5); h = sin(r * 2.0); n = normalize(p - u_res / u_scale * 0.5 + 1e-4) * cos(r * 2.0); }
    else if (u_pattern == 1){ h = sin(p.x * PI * 2.0); n = vec2(cos(p.x * PI * 2.0), 0.0); }
    else if (u_pattern == 2){ n = hash22(floor(v_uv * u_res)) - 0.5; h = 0.0; }
    else { vec2 g = floor(p), f = fract(p) - 0.5; vec2 j = hash22(g) - 0.5; vec2 q = f - j * 0.4; h = 1.0 - length(q) * 2.0; n = -q * 2.0; }
    n = rot2(-radians(u_angle)) * n;
    vec2 off = n * u_refraction / u_res;
    vec4 c = vec4(0.0); float ws = 0.0;
    for (int i = 0; i < 9; i++){ vec2 j = (hash22(v_uv * u_res + float(i) * 7.3) - 0.5) * u_blur / u_res; c += S(v_uv + off + j); ws += 1.0; }
    c /= ws; c.rgb += max(h, 0.0) * u_highlight * 0.15 * c.a;
    o = c; }`),
  transform: fs(`uniform float u_x; uniform float u_y; uniform float u_scale; uniform float u_rotation_deg; uniform vec2 u_anchor; uniform float u_opacity; void main(){
    vec2 p = v_uv * u_res; vec2 a = u_anchor * u_res; vec2 q = rot2(radians(u_rotation_deg)) * ((p - a - vec2(u_x, u_y)) / max(u_scale, 1e-4)) + a; vec2 uv = q / u_res;
    o = (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0 ? vec4(0.0) : S(uv)) * u_opacity; }`),
  levels: fs(`uniform float u_in_black; uniform float u_in_white; uniform float u_gamma; uniform float u_out_black; uniform float u_out_white; void main(){
    vec4 c = S(v_uv); vec3 s = lin2srgb(unpm(c)); s = clamp((s - u_in_black) / max(u_in_white - u_in_black, 1e-4), 0.0, 1.0); s = pow(s, vec3(1.0 / u_gamma)); s = mix(vec3(u_out_black), vec3(u_out_white), s);
    o = vec4(srgb2lin(s) * c.a, c.a); }`),
  tint: fs(`uniform vec4 u_color; uniform float u_amount; void main(){ vec4 c = S(v_uv); vec3 u = unpm(c); float l = luma(u); vec3 t = u_color.rgb * (l / max(luma(u_color.rgb), 1e-4)); o = vec4(mix(u, t, u_amount) * c.a, c.a); }`),
  fill: fs(`uniform vec4 u_color; uniform float u_amount; void main(){ vec4 c = S(v_uv); o = vec4(mix(c.rgb, u_color.rgb * c.a, u_amount), c.a); }`),
  brightness: fs(`uniform float u_amount; void main(){ vec4 c = S(v_uv); vec3 s = lin2srgb(unpm(c)) + u_amount; o = vec4(srgb2lin(max(s, 0.0)) * c.a, c.a); }`),
  contrast: fs(`uniform float u_amount; uniform float u_pivot; void main(){ vec4 c = S(v_uv); vec3 s = (lin2srgb(unpm(c)) - u_pivot) * u_amount + u_pivot; o = vec4(srgb2lin(max(s, 0.0)) * c.a, c.a); }`),
  grayscale: fs(`uniform float u_amount; void main(){ vec4 c = S(v_uv); o = vec4(mix(c.rgb, vec3(luma(c.rgb)), u_amount), c.a); }`),
  hueRotate: fs(`uniform float u_degrees; void main(){ vec4 c = S(v_uv); vec3 l = oklab2lch(lin2oklab(unpm(c))); l.z += radians(u_degrees); o = vec4(max(oklab2lin(lch2oklab(l)), 0.0) * c.a, c.a); }`),
  invert: fs(`uniform float u_amount; void main(){ vec4 c = S(v_uv); vec3 s = lin2srgb(unpm(c)); s = mix(s, 1.0 - s, u_amount); o = vec4(srgb2lin(s) * c.a, c.a); }`),
  saturate: fs(`uniform float u_amount; void main(){ vec4 c = S(v_uv); vec3 L = lin2oklab(unpm(c)); L.yz *= u_amount; o = vec4(max(oklab2lin(L), 0.0) * c.a, c.a); }`),
  sepia: fs(`uniform float u_amount; void main(){ vec4 c = S(v_uv); vec3 s = lin2srgb(unpm(c));
    vec3 sp = vec3(dot(s, vec3(0.393, 0.769, 0.189)), dot(s, vec3(0.349, 0.686, 0.168)), dot(s, vec3(0.272, 0.534, 0.131)));
    o = vec4(srgb2lin(clamp(mix(s, sp, u_amount), 0.0, 1.0)) * c.a, c.a); }`),
  channels: fs(`uniform float u_rr; uniform float u_rg; uniform float u_rb; uniform float u_gr; uniform float u_gg; uniform float u_gb; uniform float u_br; uniform float u_bg; uniform float u_bb; void main(){
    vec4 c = S(v_uv); vec3 u = unpm(c); vec3 r = vec3(dot(u, vec3(u_rr, u_rg, u_rb)), dot(u, vec3(u_gr, u_gg, u_gb)), dot(u, vec3(u_br, u_bg, u_bb)));
    o = vec4(max(r, 0.0) * c.a, c.a); }`),
  rgbSplit: fs(`uniform float u_amount; uniform float u_angle; uniform float u_speed; void main(){
    float a = radians(u_angle) + u_time * u_speed; vec2 off = vec2(cos(a), sin(a)) * u_amount / u_res;
    vec4 r = S(v_uv + off), g = S(v_uv), b = S(v_uv - off); o = vec4(r.r, g.g, b.b, max(max(r.a, g.a), b.a)); }`),
  gradientWipe: fs(`uniform float u_progress; uniform float u_softness; uniform float u_angle; uniform float u_invert; void main(){
    vec4 c = S(v_uv); vec2 d = vec2(cos(radians(u_angle)), sin(radians(u_angle))); float g = dot(v_uv - 0.5, d) / (abs(d.x) * 0.5 + abs(d.y) * 0.5) * 0.5 + 0.5;
    float l = luma(lin2srgb(unpm(c))); float key = mix(g, l, 0.25); if (u_invert > 0.5) key = 1.0 - key;
    float s = max(u_softness, 1e-3); float k = smoothstep(u_progress * (1.0 + s) - s, u_progress * (1.0 + s), key);
    o = c * (1.0 - k); }`),
  directionalBlur: "", // engine: dirblur
  blur: "", // engine: gaussian pyramid
  glow: "", // engine: bright + blur + addglow
  bloom: "", // engine
  colorGrade: "", // engine (grade passes)
  depthOfField: "", motionBlur: "", stopMotion: "",
  atmosphere: fs(`uniform int u_kind; uniform float u_density; uniform vec4 u_color; uniform float u_height; uniform float u_falloff; uniform float u_noise; uniform float u_speed; uniform float u_depth_mix; uniform sampler2D u_depth;
    void main(){
      vec4 c = S(v_uv); float t = u_time * u_speed * 0.05;
      vec2 asp = vec2(u_res.x / u_res.y, 1.0);
      float n = fbm3(vec3(v_uv * asp * 3.0 + vec2(t, t * 0.3), t * 0.7)); n = mix(1.0, n * 1.8, u_noise);
      float yb = 1.0 - v_uv.y; float hgt;
      if (u_kind == 3) hgt = 1.0 - smoothstep(u_height * 0.4, u_height * 0.4 + 0.1 + u_falloff * 0.6, yb);
      else hgt = mix(1.0, 1.0 - smoothstep(0.0, max(u_height, 0.05), yb * (0.5 + u_falloff)), u_falloff);
      float z = texture(u_depth, v_uv).r; float dz = clamp(0.5 - z / 2000.0, 0.0, 1.0);
      float depthK = mix(1.0, dz * 1.6, u_depth_mix);
      float dens = u_density * (u_kind == 0 ? 1.2 : u_kind == 1 ? 0.8 : u_kind == 2 ? 0.6 : 1.0);
      float f = clamp(dens * hgt * n * depthK, 0.0, 1.0);
      if (u_kind == 2) f = 1.0 - exp(-f * 1.5);
      vec3 fogc = u_color.rgb;
      o = vec4(mix(c.rgb, fogc, f), mix(c.a, 1.0, f)); }`),
  lfx_warp: fs(`uniform int u_mode; uniform float u_amount; uniform float u_frequency; uniform float u_speed; uniform float u_angle; uniform float u_t; uniform vec4 u_bounds; void main(){
    vec2 p = v_uv * u_res; vec2 c = u_bounds.xy + u_bounds.zw * 0.5; vec2 hs = max(u_bounds.zw * 0.5, vec2(1.0)); vec2 q = (p - c) / hs; vec2 r = q;
    float fq = u_frequency > 0.0 ? u_frequency : 2.0; float t = u_t * (u_speed > 0.0 ? u_speed : 1.0);
    if (u_mode == 0){ float d = length(q); r = q * mix(1.0, pow(max(d, 1e-4), 0.0) / (1.0 + u_amount * (1.0 - min(d, 1.0)) ), 1.0); }
    else if (u_mode == 1){ vec2 dir = vec2(cos(radians(u_angle)), sin(radians(u_angle))); r = q + vec2(-dir.y, dir.x) * sin(dot(q, dir) * fq * PI + t * 4.0) * u_amount * 0.15; }
    else if (u_mode == 2){ r = q; r.y += u_amount * 0.5 * q.x * q.x * (u_angle >= 0.0 ? 1.0 : -1.0); }
    else { float d = length(q); float a = u_amount * 2.0 * (1.0 - smoothstep(0.0, 1.2, d)); r = rot2(a) * q; }
    vec2 uv = (c + r * hs) / u_res; o = S(uv); }`),
  lfx_fabric: fs(`uniform int u_material; uniform int u_pin; uniform float u_amount; uniform float u_wind; uniform float u_speed; uniform float u_t; uniform vec4 u_bounds; void main(){
    vec2 p = v_uv * u_res; vec2 q = (p - u_bounds.xy) / max(u_bounds.zw, vec2(1.0));
    float pinK = u_pin == 0 ? length(q - 0.5) * 1.4 : u_pin == 1 ? q.y : q.x; pinK = clamp(pinK, 0.0, 1.0);
    float t = u_t * max(u_speed, 0.1); float w = max(u_wind, 0.2);
    float wave = sin(q.x * 6.0 + t * 2.0 * w + sin(q.y * 4.0 + t)) * 0.5 + sin(q.y * 9.0 - t * 1.7 * w) * 0.25;
    vec2 off = vec2(wave, cos(q.x * 5.0 + t * 1.3 * w) * 0.5) * u_amount * pinK * 18.0;
    vec4 c = S(v_uv - off / u_res);
    float shade = 1.0 + (wave * 0.22 + 0.04) * u_amount * pinK * (u_material == 0 ? 1.4 : u_material == 1 ? 0.8 : 0.6);
    if (u_material == 2) shade *= 0.94 + 0.06 * noise2(p * 0.9);
    if (u_material == 1) shade *= 0.97 + 0.03 * sin(p.x * 1.7) * sin(p.y * 1.7);
    o = vec4(c.rgb * shade, c.a); }`),
  lfx_screen: fs(`uniform int u_panel; uniform float u_amount; uniform float u_pixel_size; uniform float u_curvature; uniform float u_glow; uniform vec4 u_bounds; void main(){
    vec2 p = v_uv * u_res; vec2 q = (p - u_bounds.xy) / max(u_bounds.zw, vec2(1.0));
    vec2 cq = q * 2.0 - 1.0; cq *= 1.0 + u_curvature * 0.25 * dot(cq.yx, cq.yx); vec2 qq = cq * 0.5 + 0.5;
    vec2 uv = (u_bounds.xy + qq * u_bounds.zw) / u_res; vec4 c = S(uv); if (qq.x < 0.0 || qq.y < 0.0 || qq.x > 1.0 || qq.y > 1.0) c = vec4(0.0);
    float ps = max(u_pixel_size, 1.0); vec2 cell = fract(p / ps); vec3 m = vec3(1.0);
    if (u_panel == 0){ float k = floor(cell.x * 3.0); m = vec3(k == 0.0 ? 1.0 : 0.25, k == 1.0 ? 1.0 : 0.25, k == 2.0 ? 1.0 : 0.25) * 2.2; }
    else if (u_panel == 1){ m = vec3(smoothstep(0.5, 0.25, length(cell - 0.5))) * 1.8; }
    else if (u_panel == 2){ m = vec3(0.6 + 0.4 * sin(p.y / ps * PI * 2.0)) * 1.3; }
    else { m = vec3(smoothstep(0.48, 0.2, length(cell - 0.5))) * 2.4; }
    vec3 r = mix(c.rgb, c.rgb * m, u_amount); r += c.rgb * u_glow * 0.25;
    o = vec4(r, c.a); }`),
};

// ───────────────────────────── colour grade ─────────────────────────────

export const GRADE_FS: Record<string, string> = {
  /** input colour space transform: display-encoded pixels → scene-linear Rec.709 */
  input: fs(`uniform int u_space; uniform float u_nr;
    float logc3(float x){ return x > 0.1496582 ? (pow(10.0, (x - 0.385537) / 0.2471896) - 0.052272) / 5.555556 : (x - 0.092809) / 5.367655; }
    float slog3(float x){ return x >= 171.2102946929 / 1023.0 ? pow(10.0, (x * 1023.0 - 420.0) / 261.5) * (0.18 + 0.01) - 0.01 : (x * 1023.0 - 95.0) * 0.01125 / (171.2102946929 - 95.0); }
    float slog2(float x){ x = (x * 1023.0 - 64.0) / 876.0; return x >= 0.030001222851889303 ? 219.0 * (pow(10.0, (x - 0.616596 - 0.03) / 0.432699) - 0.037584) / 155.0 : (x - 0.030001222851889303) / 3.53881278538813; }
    float vlog(float x){ return x < 0.181 ? (x - 0.125) / 5.6 : pow(10.0, (x - 0.598206) / 0.241514) - 0.00873; }
    float clog(float x){ return x < 0.0730597 ? -(pow(10.0, (0.0730597 - x) / 0.529136) - 1.0) / 10.1596 : (pow(10.0, (x - 0.0730597) / 0.529136) - 1.0) / 10.1596; }
    float clog2(float x){ return x < 0.092864125 ? -(pow(10.0, (0.092864125 - x) / 0.24136077) - 1.0) / 87.09937546 : (pow(10.0, (x - 0.092864125) / 0.24136077) - 1.0) / 87.09937546; }
    float clog3(float x){ return x < 0.097465473 ? -(pow(10.0, (0.12783901 - x) / 0.36726845) - 1.0) / 14.98325 : x <= 0.15277891 ? (x - 0.12512219) / 1.9754798 : (pow(10.0, (x - 0.12240537) / 0.36726845) - 1.0) / 14.98325; }
    float logc4(float x){ float a = (pow(2.0, 18.0) - 16.0) / 117.45; float b = (1023.0 - 95.0) / 1023.0; float c = 95.0 / 1023.0; float s = (7.0 * log(2.0) * pow(2.0, 7.0 - 14.0 * c / b)) / (a * b); float t = (pow(2.0, 14.0 * (-c / b) + 6.0) - 64.0) / a;
      return x >= 0.0 ? (pow(2.0, 14.0 * (x - c) / b + 6.0) - 64.0) / a : x * s + t; }
    float red3g10(float x){ return x < 0.0 ? x / 15.1927 - 0.01 : (pow(10.0, x / 0.224282) - 1.0) / 155.975327 - 0.01; }
    float redfilm(float x){ return (pow(10.0, (x * 1023.0 - 685.0) / 300.0) - 0.0108) / (1.0 - 0.0108); }
    float alog(float x){ float R0 = -0.05641088, Rt = 0.01, c = 47.28711236, b = 0.00964052, g = 0.08550479, d = 0.69336945; float Pt = c * pow(Rt - R0, 2.0);
      return x >= Pt ? pow(2.0, (x - d) / g) - b : (x >= 0.0 ? sqrt(x / c) + R0 : R0); }
    float flog(float x){ return x >= 0.100537775223865 ? pow(10.0, (x - 0.644065) / 0.344676) / 0.555556 - 0.009468 / 0.555556 : (x - 0.092864) / 8.735631; }
    float flog2(float x){ return x >= 0.100686685370811 ? pow(10.0, (x - 0.384316) / 0.245281) / 5.555556 - 0.064829 / 5.555556 : (x - 0.092864) / 8.799461; }
    float nlog(float x){ x *= 1023.0; return x > 452.0 ? exp((x - 619.0) / 150.0) : pow(x / 650.0, 3.0) - 0.0075; }
    float hlg(float x){ float a = 0.17883277, b = 0.28466892, c = 0.55991073; return x <= 0.5 ? x * x / 3.0 : (exp((x - c) / a) + b) / 12.0; }
    float pq(float x){ float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875; float p = pow(max(x, 0.0), 1.0 / m2);
      return pow(max(p - c1, 0.0) / (c2 - c3 * p), 1.0 / m1) * 100.0; }
    float dec(float x){
      if (u_space == 2) return x; if (u_space == 3) return slog2(x); if (u_space == 4) return slog3(x); if (u_space == 5) return logc3(x); if (u_space == 6) return logc4(x);
      if (u_space == 7) return vlog(x); if (u_space == 8) return clog(x); if (u_space == 9) return clog2(x); if (u_space == 10) return clog3(x);
      if (u_space == 11) return red3g10(x); if (u_space == 12) return redfilm(x); if (u_space == 13) return alog(x); if (u_space == 14) return flog(x);
      if (u_space == 15) return flog2(x); if (u_space == 16) return nlog(x); if (u_space == 17) return hlg(x) * 4.0; if (u_space == 18) return pq(x);
      return x; }
    // camera wide gamuts → Rec.709 (approximate 3×3s)
    vec3 gamut(vec3 c){
      if (u_space == 3 || u_space == 4) return mat3(1.6410, -0.0826, -0.0166, -0.3251, 1.2533, -0.1384, -0.2367, -0.1707, 1.1550) * c;
      if (u_space == 5 || u_space == 6) return mat3(1.6175, -0.0706, -0.0211, -0.5373, 1.3346, -0.2270, -0.0802, -0.2640, 1.2481) * c;
      if (u_space == 7) return mat3(1.5880, -0.0532, -0.0168, -0.5129, 1.1764, -0.1035, -0.0751, -0.1232, 1.1203) * c;
      if (u_space >= 8 && u_space <= 10) return mat3(1.4895, -0.0262, -0.0272, -0.2609, 1.1706, -0.1180, -0.2286, -0.1444, 1.1452) * c;
      if (u_space == 11 || u_space == 12) return mat3(1.7783, -0.1050, -0.0350, -0.6286, 1.3470, -0.1950, -0.1497, -0.2420, 1.2300) * c;
      if (u_space == 17 || u_space == 18) return mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187) * c;
      return c; }
    void main(){
      vec4 c = S(v_uv);
      if (u_nr > 0.0){ vec4 acc = c; float ws = 1.0; vec3 base = unpm(c);
        for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++){ if (i == 0 && j == 0) continue; vec4 s = S(v_uv + vec2(float(i), float(j)) * 1.5 / u_res);
          float w = exp(-dot(unpm(s) - base, unpm(s) - base) * 60.0 / (u_nr * u_nr + 1e-4)) * u_nr; acc += s * w; ws += w; }
        c = acc / ws; }
      if (u_space <= 1){ o = c; return; }
      vec3 enc = lin2srgb(unpm(c));
      vec3 lin = gamut(vec3(dec(enc.r), dec(enc.g), dec(enc.b)));
      o = vec4(lin * c.a, c.a); }`),
  /** node key: OkLCh qualifier × windows → mask in .a */
  key: fs(`uniform int u_hasq; uniform vec2 u_qh; uniform vec2 u_qc; uniform vec2 u_ql; uniform float u_qs; uniform int u_qinv;
    uniform int u_nw; uniform ivec4 u_wshape0; uniform ivec4 u_wshape1; uniform vec4 u_wr[8]; uniform vec4 u_wx[8]; uniform vec2 u_wp[64]; uniform int u_wpn[8];
    float band(float v, vec2 r, float s){ float lo = r.x, hi = r.y; return smoothstep(lo - s, lo, v) * (1.0 - smoothstep(hi, hi + s, v)); }
    float hueband(float h, vec2 r, float s){ float c = (r.x + r.y) * 0.5, w = abs(r.y - r.x) * 0.5; if (r.y < r.x) { w = (360.0 - r.x + r.y) * 0.5; c = r.x + w; }
      float d = abs(mod(h - c + 540.0, 360.0) - 180.0); return 1.0 - smoothstep(w, w + s * 60.0 + 0.001, d); }
    int wshape(int i){ return i < 4 ? u_wshape0[i] : u_wshape1[i - 4]; }
    float win(int i, vec2 p){
      vec4 r = u_wr[i]; vec4 x = u_wx[i]; int sh = wshape(i); vec2 c = r.xy; vec2 q = rot2(radians(x.x)) * (p - c); float s = max(x.y, 0.001); float m;
      if (sh == 0){ vec2 e = q / max(r.zw * 0.5, vec2(1.0)); m = 1.0 - smoothstep(1.0 - s, 1.0 + s, length(e)); }
      else if (sh == 1){ float e = q.y / max(r.w * 0.5, 1.0); m = 1.0 - smoothstep(-s, s, e); }
      else if (sh == 2){ vec2 e = abs(q) / max(r.zw * 0.5, vec2(1.0)); m = (1.0 - smoothstep(1.0 - s, 1.0 + s, e.x)) * (1.0 - smoothstep(1.0 - s, 1.0 + s, e.y)); }
      else { int base = 0; for (int k = 0; k < 8; k++){ if (k >= i) break; base += u_wpn[k]; }
        int n = u_wpn[i]; bool inside = false; float dmin = 1e9;
        for (int k = 0; k < 16; k++){ if (k >= n) break; vec2 a = u_wp[base + k], b = u_wp[base + (k + 1) % n];
          if (((a.y > p.y) != (b.y > p.y)) && (p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y + 1e-9) + a.x)) inside = !inside;
          vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); dmin = min(dmin, length(pa - ba * h)); }
        float sd = inside ? -dmin : dmin; float f = s * max(r.z, r.w) * 0.5 + 0.5; m = 1.0 - smoothstep(-f, f, sd); }
      if (x.z > 0.5) m = 1.0 - m; return m; }
    void main(){
      vec4 c = S(v_uv); float k = 1.0;
      if (u_hasq == 1){ vec3 l = oklab2lch(lin2oklab(unpm(c))); float h = mod(degrees(l.z) + 360.0, 360.0);
        float q = hueband(h, u_qh, u_qs) * band(l.y, u_qc, u_qs * 0.1 + 0.005) * band(l.x, u_ql, u_qs * 0.2 + 0.005);
        if (u_qinv == 1) q = 1.0 - q; k *= q; }
      if (u_nw > 0){ float wm = 0.0; vec2 p = v_uv * u_res; for (int i = 0; i < 8; i++){ if (i >= u_nw) break; wm = max(wm, win(i, p)); } k *= wm; }
      o = vec4(0.0, 0.0, 0.0, k); }`),
  /** cleanup shrink/grow of a (blurred) key */
  keyclean: fs(`uniform float u_shrink; void main(){ float a = S(v_uv).a; float t = 0.5 + u_shrink * 0.45; o = vec4(0.0, 0.0, 0.0, u_shrink == 0.0 ? a : smoothstep(t - 0.2, t + 0.2, a)); }`),
  /** one grade node: primaries + 9 curves, mixed through the key */
  node: fs(`uniform sampler2D u_key; uniform sampler2D u_curves; uniform int u_haskey; uniform int u_show; uniform float u_mix;
    uniform float u_exposure; uniform float u_contrast; uniform float u_pivot; uniform float u_sat; uniform float u_vib; uniform float u_temp; uniform float u_tint; uniform float u_hue;
    uniform vec4 u_lift; uniform vec4 u_gamma; uniform vec4 u_gain; uniform vec4 u_offset; uniform float u_hi; uniform float u_sh; uniform int u_hascurves;
    float cv(int row, float x){ return texture(u_curves, vec2(clamp(x, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0, (float(row) + 0.5) / 9.0)).r; }
    vec3 lgg(vec3 x){
      vec3 lift = u_lift.rgb + u_lift.a, gain = u_gain.rgb * u_gain.a, gam = u_gamma.rgb * u_gamma.a, off = u_offset.rgb + u_offset.a;
      x = x * gain + lift * (1.0 - x);
      x = sign(x) * pow(abs(x), 1.0 / max(gam, vec3(0.05)));
      return x + off; }
    void main(){
      vec4 c = S(v_uv); vec3 u = unpm(c);
      if (u_show == 1){ float k = texture(u_key, v_uv).a; o = vec4(vec3(k), 1.0); return; }
      vec3 x = u * exp2(u_exposure);
      // white balance in LMS-ish space
      x *= vec3(1.0 + u_temp * 0.2 + u_tint * 0.08, 1.0 - u_tint * 0.15, 1.0 - u_temp * 0.2 + u_tint * 0.08);
      // contrast around pivot in log2
      vec3 lg = log2(max(x, 1e-6) / 0.18); float pv = log2(max(u_pivot, 1e-3) / 0.435); x = 0.18 * exp2((lg - pv) * u_contrast + pv);
      vec3 s = lin2srgb(x);
      float l = luma(s);
      s += u_sh * 0.25 * (1.0 - smoothstep(0.0, 0.5, l)) + u_hi * 0.25 * smoothstep(0.5, 1.0, l) * (u_hi < 0.0 ? s : vec3(1.0));
      s = lgg(s);
      if (u_hascurves == 1){
        s = vec3(cv(0, s.r), cv(0, s.g), cv(0, s.b));
        s = vec3(cv(1, s.r), cv(2, s.g), cv(3, s.b));
        vec3 L = oklab2lch(lin2oklab(srgb2lin(max(s, 0.0)))); float h = fract(L.z / (2.0 * PI) + 1.0);
        L.z += (cv(4, h) - 0.5) * 2.0 * PI;
        L.y *= cv(5, h) * 2.0; L.x *= mix(1.0, cv(6, h) * 2.0, 0.5);
        L.y *= cv(7, L.x) * 2.0; L.y *= cv(8, clamp(L.y * 3.0, 0.0, 1.0)) * 2.0;
        s = lin2srgb(max(oklab2lin(lch2oklab(L)), 0.0)); }
      vec3 lin = srgb2lin(max(s, 0.0));
      vec3 L = lin2oklab(lin); vec3 ch = oklab2lch(L);
      float vib = 1.0 + u_vib * (1.0 - smoothstep(0.0, 0.25, ch.y));
      ch.y *= u_sat * vib; ch.z += radians(u_hue);
      lin = max(oklab2lin(lch2oklab(ch)), 0.0);
      float k = u_mix; if (u_haskey == 1) k *= texture(u_key, v_uv).a;
      o = vec4(mix(u, lin, k) * c.a, c.a); }`),
  /** film negative → (bleach) → print with printer lights; halation added before print */
  film: fs(`uniform sampler2D u_hal; uniform int u_neg; uniform int u_print; uniform vec4 u_lights; uniform float u_bleach; uniform float u_hal_amt; uniform vec4 u_hal_col; uniform int u_on;
    vec3 negCurve(vec3 x){
      vec3 gam = u_neg == 0 ? vec3(0.6, 0.62, 0.64) : u_neg == 1 ? vec3(0.62) : u_neg == 2 ? vec3(0.58, 0.6, 0.62) : vec3(0.55, 0.57, 0.6);
      vec3 d = log2(max(x, 1e-6) / 0.18) * gam * 0.30103 + 1.0; return clamp(d, 0.0, 3.0); }
    vec3 printCurve(vec3 d){
      vec3 off = vec3(u_lights.r, u_lights.g, u_lights.b) * 0.025 + u_lights.a * 0.025;
      vec3 e = (d - 1.0 - off) * (u_print == 0 ? vec3(2.9, 2.8, 2.7) : u_print == 1 ? vec3(2.7) : u_print == 2 ? vec3(2.6, 2.75, 2.9) : vec3(3.3));
      vec3 t = 1.0 / (1.0 + exp(-e)); t = (t - 0.02) / 0.96;
      if (u_print == 3 || u_bleach > 0.0){ float l = luma(t); t = mix(t, mix(vec3(l), t, 0.45) * (1.0 + (l - 0.5) * 0.3), u_print == 3 ? 1.0 : u_bleach); }
      if (u_print == 0) t = pow(max(t, 0.0), vec3(1.0, 0.98, 1.04)); if (u_print == 2) t *= vec3(0.98, 1.0, 1.03);
      return srgb2lin(clamp(t, 0.0, 1.0)); }
    void main(){
      vec4 c = S(v_uv); vec3 u = unpm(c);
      if (u_hal_amt > 0.0) u += texture(u_hal, v_uv).rgb * u_hal_col.rgb * u_hal_amt;
      if (u_on == 1) u = printCurve(negCurve(u));
      o = vec4(u * c.a, c.a); }`),
  /** display rendering transform (AgX-like filmic) with output exposure and white point */
  drt: fs(`uniform int u_mode; uniform float u_exp; uniform float u_white;
    vec3 agx(vec3 v){
      mat3 inm = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
      mat3 outm = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
      v = inm * max(v, 1e-10); v = clamp(log2(v), -12.47393, 4.026069); v = (v + 12.47393) / 16.5;
      vec3 x2 = v * v, x4 = x2 * x2;
      v = 15.5 * x4 * x2 - 40.14 * x4 * v + 31.96 * x4 - 6.868 * x2 * v + 0.4298 * x2 + 0.1191 * v - 0.00232;
      v = outm * v; return srgb2lin(clamp(v, 0.0, 1.0)); }
    void main(){
      vec4 c = S(v_uv); vec3 u = unpm(c) * exp2(u_exp);
      if (u_mode == 1) u = agx(u * (16.0 / max(u_white, 0.5)) * 0.18 / 0.18);
      else if (u_mode == 2) u = min(u / max(u_white, 0.5) * 1.0, vec3(1.0));
      o = vec4(u * c.a, c.a); }`),
  /** .cube 3D LUT */
  lut: fs(`uniform sampler3D u_lut; uniform float u_size; uniform float u_mix; void main(){
    vec4 c = S(v_uv); vec3 s = clamp(lin2srgb(unpm(c)), 0.0, 1.0); vec3 uvw = s * ((u_size - 1.0) / u_size) + 0.5 / u_size;
    vec3 r = texture(u_lut, uvw).rgb; o = vec4(mix(unpm(c), srgb2lin(r), u_mix) * c.a, c.a); }`),
  /** final grade mix with the original */
  mix: fs(`uniform sampler2D u_a; uniform float u_mix; void main(){ o = mix(texture(u_a, v_uv), S(v_uv), u_mix); }`),
};

// ───────────────────────────── 16 shader backgrounds ─────────────────────────────

const BG_HEAD = `
uniform vec3 u_c[4]; uniform int u_nc; uniform float u_speed; uniform float u_waves; uniform float u_focus; uniform float u_glow; uniform float u_shine; uniform float u_angle; uniform float u_seed;
vec3 col(int i){ for (int k = 0; k < 4; k++) if (k == i) return u_c[k]; return u_c[0]; }
vec3 pal(float t){ t = clamp(t, 0.0, 1.0) * float(u_nc - 1); int i = int(floor(t)); float f = fract(t); if (i >= u_nc - 1) return col(u_nc - 1);
  return oklab2lin(mix(lin2oklab(col(i)), lin2oklab(col(i + 1)), smoothstep(0.0, 1.0, f))); }
vec2 P(){ vec2 asp = vec2(u_res.x / u_res.y, 1.0); return rot2(radians(u_angle)) * ((v_uv - 0.5) * asp); }
float T(){ return u_time * u_speed + u_seed * 7.31; }
`;
const bg = (body: string) => fs(BG_HEAD + body);

export const BG_FS: Record<string, string> = {
  silk: bg(`void main(){
    vec2 p = P() * 1.6; float t = T() * 0.18; float w = u_waves;
    float f = p.x * 1.6 * w + sin(p.y * 2.2 * w + t * 1.7) * 0.7 + sin(p.y * 1.1 * w - p.x * 1.3 + t) * 0.9 + fbm(p * 0.8 + t * 0.2) * 1.2;
    float s = sin(f * 2.4 + t) * 0.5 + 0.5; float fold = pow(s, mix(0.8, 2.6, clamp(u_focus, 0.0, 2.0) * 0.5));
    float g = clamp(fold * 0.78 + (p.y + 0.8) * 0.22, 0.0, 1.0);
    vec3 c = pal(g);
    float sheen = pow(max(0.0, sin(f * 2.4 + t + 0.55)), 14.0) * u_shine; c += sheen * 0.55 * (c + 0.15);
    c *= 0.65 + u_glow * 0.6; c *= 1.0 - 0.25 * smoothstep(0.4, 1.2, length(P()));
    o = vec4(c, 1.0); }`),
  undertones: bg(`void main(){
    vec2 p = P() * 1.2; float t = T() * 0.08; vec3 c = col(0) * 0.6;
    for (int i = 1; i < 4; i++){ if (i >= u_nc) break; float fi = float(i);
      vec2 q = vec2(sin(t * (0.7 + fi * 0.13) + fi * 2.1), cos(t * (0.5 + fi * 0.17) + fi * 1.3)) * 0.45;
      float d = length(p - q) / (0.45 + 0.15 * u_waves); float m = exp(-d * d * (2.0 + u_focus * 2.0));
      c = mix(c, col(i), m * 0.85); }
    c += fbm(p * 2.0 + t) * 0.06; c *= 0.55 + u_glow * 0.7; o = vec4(c, 1.0); }`),
  mosaic: bg(`void main(){
    vec2 p = P() * (5.0 + u_waves * 3.0); float t = T() * 0.2; vec2 g = floor(p), f = fract(p); float md = 9.0, md2 = 9.0; vec2 id = vec2(0.0);
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++){ vec2 o2 = vec2(float(x), float(y)); vec2 h = hash22(g + o2);
      vec2 r = o2 + 0.5 + 0.4 * sin(t + 6.2831 * h) - f; float d = dot(r, r); if (d < md){ md2 = md; md = d; id = g + o2; } else if (d < md2) md2 = d; }
    float e = sqrt(md2) - sqrt(md); float h = hash12(id); vec3 c = pal(fract(h + t * 0.05));
    c *= smoothstep(0.0, 0.06 + 0.05 * (1.0 - u_focus * 0.5), e) * 0.85 + 0.15; c += pow(1.0 - sqrt(md), 6.0) * u_shine * 0.3;
    c *= 0.6 + u_glow * 0.6; o = vec4(c, 1.0); }`),
  meshGradient: bg(`void main(){
    vec2 p = P(); float t = T() * 0.12; vec3 acc = vec3(0.0); float ws = 0.0;
    for (int i = 0; i < 6; i++){ int ci = i % max(u_nc, 1); float fi = float(i);
      vec2 q = vec2(sin(t * (0.9 + fi * 0.21) + fi * 1.7) * 0.42, cos(t * (0.7 + fi * 0.19) + fi * 2.3) * 0.62) * (0.8 + 0.2 * u_waves);
      float d = length(p - q); float w = 1.0 / pow(d + 0.05, 2.0 + u_focus * 1.5); acc += lin2oklab(col(ci)) * w; ws += w; }
    vec3 c = oklab2lin(acc / ws); c += (hash12(v_uv * u_res) - 0.5) * 0.012; c *= 0.7 + u_glow * 0.5;
    o = vec4(max(c, 0.0), 1.0); }`),
  warp: bg(`void main(){
    vec2 p = P() * (1.5 + u_waves); float t = T() * 0.15;
    vec2 q = vec2(fbm(p + t), fbm(p + vec2(5.2, 1.3) - t)); vec2 r = vec2(fbm(p + 4.0 * q + vec2(1.7, 9.2) + t * 0.5), fbm(p + 4.0 * q + vec2(8.3, 2.8)));
    float f = fbm(p + 4.0 * r); vec3 c = pal(clamp(f * f * 2.2 * (0.7 + 0.3 * u_focus), 0.0, 1.0));
    c = mix(c, col(min(u_nc - 1, 3)), clamp(length(q) * 0.5, 0.0, 1.0) * 0.4); c += pow(f, 4.0) * u_shine;
    c *= 0.6 + u_glow * 0.6; o = vec4(c, 1.0); }`),
  grainGradient: bg(`void main(){
    vec2 p = P(); float t = T() * 0.1; float g = (p.y + 0.9) / 1.8 + sin(p.x * 2.0 * u_waves + t) * 0.12 + fbm(p * 2.0 + t) * 0.2;
    vec3 c = pal(g); float n = hash12(v_uv * u_res + fract(u_time * 0.37) * 100.0) - 0.5; c *= 1.0 + n * (0.35 + 0.3 * u_focus);
    c *= 0.65 + u_glow * 0.6; o = vec4(max(c, 0.0), 1.0); }`),
  prism: bg(`void main(){
    vec2 p = P(); float t = T() * 0.2; vec3 c = col(0) * 0.4;
    for (int i = 0; i < 3; i++){ float fi = float(i); float a = atan(p.y, p.x) + fi * 0.04 * u_shine + t * 0.2; float rays = pow(abs(sin(a * (3.0 + u_waves * 3.0) + fbm(p * 2.0 + t) * 2.0)), 6.0 + u_focus * 10.0);
      vec3 cc = i == 0 ? vec3(1.0, 0.1, 0.1) : i == 1 ? vec3(0.1, 1.0, 0.1) : vec3(0.1, 0.1, 1.0); c += cc * pal(fract(a * 0.159 + 0.5)) * rays * (1.0 - smoothstep(0.0, 1.1, length(p))); }
    c *= 0.6 + u_glow * 0.8; o = vec4(c, 1.0); }`),
  halo: bg(`void main(){
    vec2 p = P(); float t = T() * 0.2; float r = length(p); float ring = exp(-pow((r - 0.32 - 0.04 * sin(t)) * (6.0 + u_focus * 8.0), 2.0));
    float rays = 0.5 + 0.5 * sin(atan(p.y, p.x) * (8.0 * u_waves) + t + fbm(p * 3.0) * 3.0);
    vec3 c = mix(col(0), pal(0.5), exp(-r * 2.5) * 0.6) + pal(0.8 + 0.2 * rays) * ring * (0.8 + u_glow) + col(min(u_nc - 1, 3)) * exp(-r * r * 30.0) * u_shine;
    o = vec4(c, 1.0); }`),
  shift: bg(`void main(){
    vec2 p = P(); float t = T() * 0.25; float d = p.x * 0.7 + p.y * 0.7; float b = d * (3.0 + u_waves * 3.0) + t + sin(p.y * 3.0 + t) * 0.3;
    float f = fract(b); float idx = floor(b); vec3 c = pal(fract(idx * 0.37 + 0.2)); c = mix(c, pal(fract(idx * 0.37 + 0.57)), smoothstep(0.5 - 0.3 / (1.0 + u_focus * 4.0), 0.5 + 0.3 / (1.0 + u_focus * 4.0), f));
    c += pow(1.0 - abs(f - 0.5) * 2.0, 18.0) * u_shine * 0.4; c *= 0.6 + u_glow * 0.6; o = vec4(c, 1.0); }`),
  lineScreen: bg(`void main(){
    vec2 p = P(); float t = T() * 0.2; float field = fbm(p * 1.5 + t * 0.3) * 0.7 + (p.y + 0.5) * 0.4;
    float freq = 60.0 + u_waves * 40.0; float l = sin((p.x * 0.6 + p.y) * freq) * 0.5 + 0.5; float th = clamp(field, 0.0, 1.0);
    float m = smoothstep(th - 0.08 / (1.0 + u_focus), th + 0.08 / (1.0 + u_focus), l);
    vec3 c = mix(col(1) * (0.7 + u_glow * 0.4), col(0), m); o = vec4(c, 1.0); }`),
  dotMatrix: bg(`void main(){
    vec2 p = P(); float t = T() * 0.4; float cells = 40.0 + u_waves * 30.0; vec2 g = p * cells; vec2 id = floor(g), f = fract(g) - 0.5;
    vec2 cp = (id + 0.5) / cells; float v = 0.5 + 0.5 * sin(length(cp) * 10.0 - t * 2.0) * (0.6 + 0.4 * fbm(cp * 3.0 + t * 0.2));
    float r = v * 0.45; float dotm = smoothstep(r, r - 0.08 / (0.5 + u_focus), length(f));
    vec3 c = mix(col(0), col(1) * (0.6 + u_glow * 0.8) * (0.4 + v), dotm); o = vec4(c, 1.0); }`),
  watercolor: bg(`void main(){
    vec2 p = P() * (1.2 + u_waves * 0.6); float t = T() * 0.05; vec3 c = col(0);
    for (int i = 1; i < 4; i++){ if (i >= u_nc) break; float fi = float(i);
      float n = fbm(p * 1.5 + fi * 3.7 + vec2(t, -t * 0.7)); float m = smoothstep(0.48, 0.52 + 0.04 * (1.0 - u_focus * 0.5), n + 0.08 * fbm(p * 8.0 + fi));
      float edge = smoothstep(0.0, 0.05, n - 0.47) * (1.0 - smoothstep(0.05, 0.12, n - 0.47));
      vec3 pig = col(i); c = mix(c, c * pig, m * 0.75); c *= 1.0 - edge * 0.18; }
    float paper = fbm(v_uv * u_res / 6.0) * 0.06; c *= 1.0 - paper; c *= 0.85 + u_glow * 0.2; o = vec4(c, 1.0); }`),
  voxels: bg(`void main(){
    vec2 p = P(); float t = T() * 0.3; float s = 14.0 + u_waves * 10.0; vec2 q = p * s; q.x += q.y * 0.5; vec2 id = floor(q), f = fract(q);
    float h = fbm(id * 0.13 + t * 0.15); float lvl = floor(h * 6.0) / 6.0; vec3 base = pal(lvl);
    float side = f.x + f.y > 1.0 ? 0.75 : 1.0; float edge = smoothstep(0.0, 0.06, min(min(f.x, f.y), min(1.0 - f.x, 1.0 - f.y)));
    vec3 c = base * side * (0.75 + 0.25 * edge) * (0.6 + u_glow * 0.6); c += pow(lvl, 4.0) * u_shine * 0.3 * base; o = vec4(c, 1.0); }`),
  acrylic: bg(`void main(){
    vec2 p = P() * (1.0 + u_waves * 0.5); float t = T() * 0.06;
    vec2 q = p + vec2(fbm(p * 1.4 + t), fbm(p * 1.4 + 7.0 - t)) * 1.6;
    float b = sin(q.x * 6.0 + q.y * 3.0 + fbm(q * 2.0) * 4.0) * 0.5 + 0.5; float cells = fbm(q * 3.0);
    vec3 c = pal(fract(b * 0.8 + cells * 0.4));
    float lace = smoothstep(0.55, 0.6, cells) * (1.0 - smoothstep(0.6, 0.66 + 0.04 * u_focus, cells)); c = mix(c, col(min(u_nc - 1, 3)), lace * 0.7);
    c += pow(b, 20.0) * u_shine * 0.4; c *= 0.65 + u_glow * 0.5; o = vec4(c, 1.0); }`),
  geode: bg(`void main(){
    vec2 p = P(); float t = T() * 0.05; float d = length(p * vec2(1.0, 0.85)) + fbm(p * 2.5 + t) * 0.35;
    float bands = d * (14.0 + u_waves * 10.0); float f = fract(bands); vec3 c = pal(fract(floor(bands) * 0.17 + 0.1));
    c *= 0.7 + 0.3 * smoothstep(0.0, 0.15 + 0.1 * (1.0 - u_focus), f);
    float crystal = smoothstep(0.18, 0.0, d) * (0.5 + 0.5 * hash12(floor(p * 60.0))); c += crystal * col(min(u_nc - 1, 3)) * (0.5 + u_shine);
    c *= 0.55 + u_glow * 0.6; o = vec4(c, 1.0); }`),
  stipple: bg(`void main(){
    vec2 p = P(); float t = T() * 0.1; float field = clamp(fbm(p * (1.5 + u_waves) + t) * 1.3 - 0.15 + (p.y) * 0.3, 0.0, 1.0);
    vec2 g = v_uv * u_res / (3.0 + (1.0 - u_focus * 0.5) * 2.0); vec2 id = floor(g); float r = hash12(id + floor(u_seed));
    vec2 f = fract(g) - 0.5 - (hash22(id) - 0.5) * 0.5; float dotm = step(r, field) * smoothstep(0.35, 0.2, length(f));
    vec3 c = mix(col(0), col(1), dotm); c *= 0.9 + u_glow * 0.15; o = vec4(c, 1.0); }`),
};

/** Every program source keyed for compile tests. */
export function allPrograms(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(CORE)) out[`core.${k}`] = v;
  for (const [k, v] of Object.entries(EFFECT_FS)) if (v) out[`fx.${k}`] = v;
  for (const [k, v] of Object.entries(GRADE_FS)) out[`grade.${k}`] = v;
  for (const [k, v] of Object.entries(BG_FS)) out[`bg.${k}`] = v;
  return out;
}
