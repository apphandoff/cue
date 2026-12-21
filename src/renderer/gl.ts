import {parseColor} from "../color.js";
// cue v0.2 — the WebGL2 Float16 compositor (runs in the page). DOM plates are captured with HTML-in-Canvas
// (texElementSubImage2D), lifted to linear premultiplied RGBA16F, and pushed through per-plate effects, mattes,
// blend modes, backdrops/liquid glass, DoF, motion blur, trails, per-shot post (34 effects incl. a node colour grade),
// shader backgrounds and transitions. Everything stays in half-float until the final sRGB encode.
import {PLANE,type Draw,type Direct} from "./direct.js";
import { BG_FS, CORE, EFFECT_FS, GRADE_FS, VS } from "./shaders.js";
import { GRADE,GROUND } from "./material-shaders.js";
import { SPLICE } from "./splice-shader.js";
import { KEY, CLEAN, HINGE, MATERIAL,PATCH_HOLES } from "./isolation-shaders.js";
import { STUDIO_FS } from "./studio-shaders.js";
import { customEffectSource } from "./glsl.js";
import type { CustomScene, FrameScene, FxScene, PlateScene, ShotScene } from "./types.js";

type GL = WebGL2RenderingContext;
interface Tex { t: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number; key: string }
interface Uni { loc: WebGLUniformLocation; type: number; size: number; name: string }
interface Prog { p: WebGLProgram; u: Map<string, Uni> }
type UVal = number | number[] | boolean | Float32Array | Int32Array;

const BLEND_INDEX: Record<string, number> = {
  normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4, lighten: 5, "color-dodge": 6, "color-burn": 7, "hard-light": 8,
  "soft-light": 9, difference: 10, exclusion: 11, hue: 12, saturation: 13, color: 14, luminosity: 15, "linear-burn": 16, "linear-dodge": 17,
};
const SPACES = ["srgb", "rec709", "linear", "slog2", "slog3", "logc3", "logc4", "vlog", "clog", "clog2", "clog3", "redlog3g10", "redlogfilm", "applelog", "flog", "flog2", "nlog", "hlg", "pq"];
const NEGS = ["kodak-5219", "kodak-5207", "kodak-5203", "fuji-eterna-500"];
const PRINTS = ["kodak-2383", "kodak-2393", "fuji-3513", "bleach-print"];
const CURVES = ["master", "red", "green", "blue", "hue_vs_hue", "hue_vs_sat", "hue_vs_lum", "lum_vs_sat", "sat_vs_sat"];
const BLOOM_SHAPES = ["round", "star", "streak", "anamorphic", "cross", "hexagon", "drip", "dots"];

const s2l = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/** Monotone cubic (Fritsch–Carlson) through curve points, sampled at n steps. */
export function sampleCurve(pts: Array<[number, number]>, n = 256): Float32Array {
  const p = [...pts].sort((a, b) => a[0] - b[0]);
  const out = new Float32Array(n);
  const k = p.length;
  const dx: number[] = [], m: number[] = [], slope: number[] = [];
  for (let i = 0; i < k - 1; i++) { dx.push(Math.max(1e-6, p[i + 1][0] - p[i][0])); slope.push((p[i + 1][1] - p[i][1]) / dx[i]); }
  m.push(slope[0] ?? 0);
  for (let i = 1; i < k - 1; i++) m.push(slope[i - 1] * slope[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / slope[i - 1] + (dx[i] + 2 * dx[i - 1]) / slope[i]));
  m.push(slope[k - 2] ?? 0);
  for (let s = 0; s < n; s++) {
    const x = s / (n - 1);
    if (x <= p[0][0]) { out[s] = p[0][1]; continue; }
    if (x >= p[k - 1][0]) { out[s] = p[k - 1][1]; continue; }
    let i = 0; while (i < k - 2 && x > p[i + 1][0]) i++;
    const h = dx[i], t = (x - p[i][0]) / h, t2 = t * t, t3 = t2 * t;
    out[s] = (2 * t3 - 3 * t2 + 1) * p[i][1] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * p[i + 1][1] + (t3 - t2) * h * m[i + 1];
  }
  return out;
}

/** Parse a .cube 3D LUT. */
export function parseCube(text: string): { size: number; data: Float32Array } {
  let size = 0; const vals: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    if (/^LUT_3D_SIZE/i.test(l)) { size = parseInt(l.split(/\s+/)[1], 10); continue; }
    if (/^[A-Z_]/i.test(l)) continue;
    const v = l.split(/\s+/).map(Number);
    if (v.length >= 3 && v.every(Number.isFinite)) vals.push(v[0], v[1], v[2]);
  }
  if (!size || vals.length < size * size * size * 3) throw new Error("bad .cube LUT");
  const data = new Float32Array(size * size * size * 4);
  for (let i = 0; i < size * size * size; i++) { data[i * 4] = vals[i * 3]; data[i * 4 + 1] = vals[i * 3 + 1]; data[i * 4 + 2] = vals[i * 3 + 2]; data[i * 4 + 3] = 1; }
  return { size, data };
}

export class Compositor {
  gl: GL;
  W: number; H: number;
  private progs = new Map<string, Prog>();
  private linking=new Map<string,WebGLProgram>();
  private vertex?:WebGLShader;
  private free = new Map<string, Tex[]>();
  private live = new Set<Tex>();
  private upTex?: WebGLTexture;
  private vao: WebGLVertexArrayObject;
  private curvesTex = new Map<string, WebGLTexture>();
  private luts = new Map<string, { t: WebGLTexture; size: number }>();
  private trailHist = new Map<string, {frame:number;tex:Tex}[]>();
  private imgTex = new Map<string, WebGLTexture>();
  private customs: Record<string, CustomScene> = {};
  /** last rendered frame (linear float) for readback */
  last: Tex | null = null;

  constructor(public canvas: HTMLCanvasElement, W: number, H: number) {
    this.W = W; this.H = H;
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error("WebGL2 unavailable");
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("EXT_color_buffer_float unavailable");
    gl.getExtension("OES_texture_float_linear");
    this.gl = gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vao = vao;
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  // ─────────── resources ───────────
  private link(key:string,src:string) {
    const gl=this.gl;
    const shader=(kind:number,text:string)=>{
      const obj=gl.createShader(kind)!;
      gl.shaderSource(obj,text);gl.compileShader(obj);
      return obj;
    };
    const pr=gl.createProgram()!;
    const vs=this.vertex??=shader(gl.VERTEX_SHADER,VS);
    gl.attachShader(pr,vs);
    gl.attachShader(pr,shader(gl.FRAGMENT_SHADER,src));
    gl.bindAttribLocation(pr,0,"a_pos");
    gl.linkProgram(pr);
    this.linking.set(key,pr);
    return pr;
  }
  /** Launch links in parallel, then reflect once. A synchronous status
   * query between individual gl.compileShader calls serializes the driver. */
  async prepare(effects:string[]){
    const gl=this.gl;
    const ext=gl.getExtension("KHR_parallel_shader_compile");
    const programs:Record<string,string>={direct:PLANE,"core.nv12":CORE.nv12,"core.copy":CORE.copy};
    const core=(...keys:string[])=>{for(const k of keys)programs["core."+k]=CORE[k];};
    for(const name of effects){
      if(["studioCut","studioGrade","splice","blur","glow","bloom","colorGrade","core.dof"].includes(name))
        core("down","blur1d","bright");
      if(name==="studioCut"){
        Object.assign(programs,{"cut.key":KEY,"cut.clean":CLEAN,"cut.material":MATERIAL});
      }else if(name==="cut.pivot")programs[name]=HINGE;
      else if(name==="cut.holes")programs[name]=PATCH_HOLES;
      else if(name==="studioGrade")programs.studioGrade=GRADE;
      else if(name==="colorGrade"){
        for(const k of ["node","key","film"])programs["grade."+k]=GRADE_FS[k];
      }
      else if(name==="bloom"||name==="glow")core("addglow","blur1s");
      else if(name==="directionalBlur")core("dirblur");
      else if(name==="splice")programs["studio.splice"]=SPLICE;
      else if(name.startsWith("core."))programs[name]=CORE[name.slice(5)];
      else if(STUDIO_FS[name])programs[name]=STUDIO_FS[name];
      else if(EFFECT_FS[name])programs["fx."+name]=EFFECT_FS[name];
    }
    for(const [key,src] of Object.entries(programs))if(src&&!this.progs.has(key)&&!this.linking.has(key))this.link(key,src);
    if(ext)while([...this.linking.values()].some(pr=>!gl.getProgramParameter(pr,ext.COMPLETION_STATUS_KHR))){
      if(gl.isContextLost())throw new Error("context lost preparing GPU export");
      await new Promise(r=>setTimeout(r,5));
    }
    for(const [key,src] of Object.entries(programs))if(src)this.prog(key,src);
  }
  private prog(key:string,src:string):Prog{
    let p=this.progs.get(key);
    if(p)return p;
    const gl=this.gl;
    const pr=this.linking.get(key)??this.link(key,src);
    this.linking.delete(key);
    const shaders=gl.getAttachedShaders(pr)??[];
    if(!gl.getProgramParameter(pr,gl.LINK_STATUS)){
      const log=shaders.map(s=>gl.getShaderInfoLog(s)).join(" ");
      throw new Error(`link ${key}: ${gl.getProgramInfoLog(pr)} ${log}`);
    }
    for(const shader of shaders)if(shader!==this.vertex)gl.deleteShader(shader);
    const u = new Map<string, Uni>();
    const n = gl.getProgramParameter(pr, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(pr, i)!;
      const name = info.name.replace(/\[0\]$/, "");
      u.set(name, { loc: gl.getUniformLocation(pr, info.name)!, type: info.type, size: info.size, name });
    }
    p = { p: pr, u };
    this.progs.set(key, p);
    return p;
  }

  tex(w = this.W, h = this.H): Tex {
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    const key = `${w}x${h}`;
    const list = this.free.get(key);
    let t = list?.pop();
    if (!t) {
      const gl = this.gl;
      const tt = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tt);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tt, 0);
      t = { t: tt, fb, w, h, key };
    }
    this.live.add(t);
    return t;
  }
  rel(t: Tex | null | undefined): void {
    if (!t || !this.live.has(t)) return;
    this.live.delete(t);
    const l = this.free.get(t.key) ?? [];
    l.push(t);
    this.free.set(t.key, l);
  }
  clear(t: Tex, c: [number, number, number, number] = [0, 0, 0, 0]): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0, 0, t.w, t.h);
    gl.clearColor(c[0], c[1], c[2], c[3]); gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Run a fullscreen pass. */
  /** present in studio-range-compensated RGB (set while a full-range hardware encoder consumes the canvas) */

  dither = 1;
  run(key: string, src: string, target: Tex | null, u: Record<string, UVal | undefined>, texs: Record<string, Tex | WebGLTexture | { t3: WebGLTexture } | undefined>): void {
    const gl = this.gl;
    const p = this.prog(key, src);
    gl.useProgram(p.p);
    gl.bindVertexArray(this.vao);
    let unit = 0;
    for (const [name, tx] of Object.entries(texs)) {
      const un = p.u.get(name);
      if (!un || !tx) continue;
      gl.activeTexture(gl.TEXTURE0 + unit);
      if ((tx as { t3?: WebGLTexture }).t3) gl.bindTexture(gl.TEXTURE_3D, (tx as { t3: WebGLTexture }).t3);
      else gl.bindTexture(gl.TEXTURE_2D, (tx as Tex).t ?? (tx as WebGLTexture));
      gl.uniform1i(un.loc, unit);
      unit++;
    }
    // unbound samplers → a 1×1 zero texture unit
    for (const un of p.u.values()) {
      if ((un.type === gl.SAMPLER_2D || un.type === gl.SAMPLER_3D) && !(un.name in texs && texs[un.name])) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        if (un.type === gl.SAMPLER_3D) gl.bindTexture(gl.TEXTURE_3D, this.zero3()); else gl.bindTexture(gl.TEXTURE_2D, this.zero2());
        gl.uniform1i(un.loc, unit); unit++;
      }
    }
    const all: Record<string, UVal | undefined> = { u_res: [target ? target.w : this.W, target ? target.h : this.H], ...u };
    for (const [name, v] of Object.entries(all)) {
      const un = p.u.get(name);
      if (!un || v === undefined) continue;
      this.setU(un, v);
    }
    if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb); gl.viewport(0, 0, target.w, target.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.canvas.width, this.canvas.height); }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private setU(un: Uni, v: UVal): void {
    const gl = this.gl;
    const arr = typeof v === "number" ? [v] : typeof v === "boolean" ? [v ? 1 : 0] : Array.from(v as ArrayLike<number>);
    switch (un.type) {
      case gl.FLOAT: un.size > 1 ? gl.uniform1fv(un.loc, arr) : gl.uniform1f(un.loc, arr[0] ?? 0); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(un.loc, pad(arr, 2 * un.size)); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(un.loc, pad(arr, 3 * un.size)); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(un.loc, pad(arr, 4 * un.size)); break;
      case gl.INT: case gl.BOOL: un.size > 1 ? gl.uniform1iv(un.loc, arr.map(Math.round)) : gl.uniform1i(un.loc, Math.round(arr[0] ?? 0)); break;
      case gl.INT_VEC4: gl.uniform4iv(un.loc, pad(arr, 4).map(Math.round)); break;
      case gl.FLOAT_MAT3: gl.uniformMatrix3fv(un.loc, false, pad(arr, 9 * un.size)); break;
    }
  }

  private z2: WebGLTexture | null = null; private z3: WebGLTexture | null = null;
  private zero2(): WebGLTexture {
    if (this.z2) return this.z2;
    const gl = this.gl; const t = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    return (this.z2 = t);
  }
  private zero3(): WebGLTexture {
    if (this.z3) return this.z3;
    const gl = this.gl; const t = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    return (this.z3 = t);
  }

  private surfaces=new Map<string,{texture:WebGLTexture;stamp?:string;image?:Draw["pixels"]}>();
  private grounds=new Map<string,Tex>();
  direct?:Direct;
  resetTemporal(){
    for(const lane of this.trailHist.values())for(const t of lane)this.rel(t.tex);
    this.trailHist.clear();
  }

  private upload(d:Pick<Draw,"pixels"|"stamp">,key:string){
    const gl=this.gl;
    if(!d.pixels)return undefined;
    // Common background, duplicate subject and matte taps share one source.
    if(!d.stamp)for(const [id,s] of this.surfaces)if(s.image===d.pixels){
      this.surfaces.delete(id);this.surfaces.set(id,s);
      return s.texture;
    }
    if(d.stamp)key=d.stamp;
    let cached=this.surfaces.get(key);
    if(cached){
      this.surfaces.delete(key);this.surfaces.set(key,cached);
      if(d.stamp?cached.stamp===d.stamp:cached.image===d.pixels&&!(d.pixels instanceof HTMLCanvasElement))return cached.texture;
    }else{
      if(this.surfaces.size>=12){
        const oldest=this.surfaces.keys().next().value!;
        gl.deleteTexture(this.surfaces.get(oldest)!.texture);
        this.surfaces.delete(oldest);
      }
      cached={texture:gl.createTexture()!};
      this.surfaces.set(key,cached);
      gl.bindTexture(gl.TEXTURE_2D,cached.texture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    }
    gl.bindTexture(gl.TEXTURE_2D,cached.texture);
    if("data" in d.pixels)gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,d.pixels.width,d.pixels.height,
      0,gl.RGBA,gl.HALF_FLOAT,d.pixels.data);
    else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,d.pixels);
    cached.stamp=d.stamp;cached.image=d.stamp?undefined:d.pixels;
    return cached.texture;
  }
  private blendInto(paint:()=>void){
    const gl=this.gl;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    try{paint();}finally{gl.disable(gl.BLEND);}
  }
  private drawPlane(d:Draw,slot:string,target:Tex){
    const gl=this.gl;
    if(d.group){
      if(d.opacity<=0)return;
      const layer=this.tex();
      this.clear(layer);
      for(const [i,child] of d.group.entries())this.drawPlane(child,slot+"/"+i,layer);
      this.blendInto(()=>this.run("core.copy",CORE.copy,target,{u_op:d.opacity},{u_src:layer}));
      this.rel(layer);
      return;
    }
    const [x,y,w,h]=d.bounds;
    if(x>=this.W||y>=this.H||x+w<=0||y+h<=0||d.opacity<=0)return;
    const pixels=this.upload(d,slot);
    const mask=d.mask?this.upload({pixels:d.mask.image,stamp:d.mask.url},slot+"/mask"):undefined;
    const paint=(dest:Tex)=>this.run("direct",PLANE,dest,{
      u_crop:d.pixels&&"data" in d.pixels?d.pixels.crop:[0,0,1,1],
      u_parent:d.parent?.inv??d.inv,u_parentSize:d.parent?.size??[0,0],u_maskSize:d.mask?.size??[0,0],
      u_inv:d.inv,u_rect:d.rect,u_clip:d.clip,u_color:d.color??[0,0,0,0],u_opacity:d.opacity,
      u_shadow:d.shadow??0,u_radius:d.radius,u_rot:((d.rotation??0)+360)%360,u_solid:d.color?1:d.pixels&&"data" in d.pixels?2:0,
      u_adjust:[d.soft?.brightness??1,d.soft?.saturation??1],
    },{u_src:pixels,u_mask:mask});
    if(d.soft&&d.soft.amount>.3){
      const base=this.tex();
      paint(base);
      const blurred=this.blur(base,d.soft.amount);
      this.rel(base);
      this.blendInto(()=>this.copyInto(blurred,target));
      this.rel(blurred);
    }else{
      gl.enable(gl.SCISSOR_TEST);gl.scissor(x,y,w,h);
      this.blendInto(()=>paint(target));
      gl.disable(gl.SCISSOR_TEST);
    }
  }
  private paintGround(u:Record<string,number|number[]>,target:Tex){
    const dynamic=u.kind===7||u.kind===8;
    const key=JSON.stringify({...u,time:0,layer:0});
    let source=dynamic?undefined:this.grounds.get(key);
    if(!source){
      source=this.tex();
      const uniforms=Object.fromEntries(Object.entries(u).map(([k,v])=>["u_"+k,v]));
      this.run("studioGround",GROUND,source,{...uniforms,u_layer:0},{});
      if(!dynamic){
        if(this.grounds.size>=3){
          const first=this.grounds.keys().next().value!;
          this.rel(this.grounds.get(first));this.grounds.delete(first);
        }
        this.grounds.set(key,source);
      }
    }
    this.blendInto(()=>this.copyInto(source!,target));
    if(dynamic)this.rel(source);
  }
  private paintDraws(p:PlateScene,target:Tex){
    if(this.direct!.ground.has(p.key))this.paintGround(p.fx[0].u!,target);
    else for(const [i,d] of this.direct!.draws.get(p.key)!.entries())this.drawPlane(d,p.key+"/"+i,target);
  }
  private source(p:PlateScene,el?:HTMLElement){
    if(!this.direct)return this.capture(el!);
    if(!this.direct.draws.has(p.key))throw Error("missing compiled draw "+p.key);
    const layer=this.tex();this.clear(layer);
    this.paintDraws(p,layer);
    return layer;
  }

  /** Capture a DOM plate into a linear float texture. */
  capture(el: HTMLElement, op = 1, target?:Tex): Tex {
    const gl = this.gl;
    let up = this.upTex;
    if (!up) {
      up = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, up);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, this.W, this.H);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.upTex = up;
    }
    gl.bindTexture(gl.TEXTURE_2D, up);
    (gl as unknown as { texElementSubImage2D: (t: number, l: number, x: number, y: number, e: Element) => void }).texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, el);
    const out = target??this.tex();
    const paint=()=>this.run("core.upload", CORE.upload, out, { u_op: op, u_premul: 0 }, { u_src: up });
    if(target)this.blendInto(paint);else paint();
    return out;
  }

  // ─────────── building blocks ───────────
  /** Gaussian blur with a downsample pyramid (sigma in full-res px). Returns a new texture. */
  blur(src: Tex, sigma: number, dir?: [number, number]): Tex {
    if (sigma < 0.3) { const o = this.tex(src.w, src.h); this.run("core.copy", CORE.copy, o, { u_op: 1 }, { u_src: src }); return o; }
    const chain: Tex[] = [];
    let cur = src, s = sigma;
    while (s > 5 && cur.w > 16 && cur.h > 16) {
      const d = this.tex(Math.ceil(cur.w / 2), Math.ceil(cur.h / 2));
      this.run("core.down", CORE.down, d, {}, { u_src: cur });
      chain.push(d); cur = d; s /= 2;
    }
    const a = this.tex(cur.w, cur.h), b = this.tex(cur.w, cur.h);
    if (dir) {
      this.run("core.blur1d", CORE.blur1d, a, { u_dir: dir, u_sigma: s }, { u_src: cur });
      this.run("core.copy", CORE.copy, b, { u_op: 1 }, { u_src: a });
    } else {
      this.run("core.blur1d", CORE.blur1d, a, { u_dir: [1, 0], u_sigma: s }, { u_src: cur });
      this.run("core.blur1d", CORE.blur1d, b, { u_dir: [0, 1], u_sigma: s }, { u_src: a });
    }
    this.rel(a);
    let up = b;
    for (let i = chain.length - 2; i >= -1; i--) {
      const tgt = i >= 0 ? chain[i] : src;
      const o = this.tex(tgt.w, tgt.h);
      this.run("core.copy", CORE.copy, o, { u_op: 1 }, { u_src: up });
      this.rel(up); up = o;
    }
    for (const c of chain) this.rel(c);
    return up;
  }

  /** src → effect → (sockets) → new texture. `src` is not released. */
  private cutout(src:Tex,f:FxScene,named:Map<string,Tex>,acc:Tex|undefined,T:number){
    const u=Object.fromEntries(Object.entries(f.u!).map(([k,v])=>["u_"+k,v]));
    const get=(key:string)=>named.get(String(f.p[key]));
    const raw=this.tex();
    this.run("cut.key",KEY,raw,u,{u_src:src,u_mask:get("mask"),u_prev:get("prev"),u_next:get("next")});
    let layer=this.tex();
    let holes:Tex|null=null;
    if((u.u_mode===2||u.u_mode===3)&&!u.u_invert){
      const scale=Math.min(1,320/Math.max(this.W,this.H));
      for(const axis of [0,1,2,1,2,1]){
        const next=this.tex(this.W*scale,this.H*scale);
        this.run("cut.holes",PATCH_HOLES,next,{u_axis:axis},{u_src:holes??raw});
        this.rel(holes);holes=next;
      }
    }
    this.run("cut.clean",CLEAN,layer,u,{u_src:raw,u_main:src,u_holes:holes??undefined});this.rel(raw);this.rel(holes);
    const sigma=(u.u_edge as number[])[1];
    if(sigma>=.3){const blur=this.blur(layer,sigma);this.rel(layer);layer=blur;}
    if(u.u_line&&(u.u_open as number[])[0]!==1){
      const rig=this.tex();this.run("cut.pivot",HINGE,rig,u,{u_src:layer,u_inside:get("inside")});
      this.rel(layer);layer=rig;
    }
    const shade=u.u_shade as number[],wrap=u.u_wrap as number[],bloom=u.u_bloom as number[];
    if((u.u_contact as number[])[1]<0&&!u.u_style&&!shade[3]&&!wrap[1]&&u.u_opacity===1&&!(u.u_tint as number[])[3])return layer;
    const shadow=shade[3]?this.blur(layer,shade[2]*.5):null;
    const glow=u.u_style===1?this.blur(layer,bloom[0]*.5):null;
    const result=this.tex();
    this.run("cut.material",MATERIAL,result,{...u,u_time:T},{u_src:layer,u_main:src,u_shadowMap:shadow??undefined,u_background:acc,u_glowMap:glow??undefined});
    this.rel(layer);this.rel(shadow);this.rel(glow);
    return result;
  }

  private fx(src: Tex, f: FxScene, ctx: { time: number; named: Map<string, Tex>; acc?:Tex; depth?: Tex; bounds?: [number, number, number, number]; progress?: number }): Tex {
    const u = Object.fromEntries(Object.entries(f.u ?? {}).map(([k, v]) => [`u_${k}`, v]));
    let out: Tex;
    const T = ctx.time;
    if(f.type==="studioCut")return this.cutout(src,f,ctx.named,ctx.acc,T);
    if(f.type==="studioGrade"){
      const c=f.p.curves as Record<string,unknown>|undefined;
      const curves=c?this.curves({curves:{master:c.master,red:c.r,green:c.g,blue:c.b}}):null;
      const cube=f.p.lut?this.luts.get(String(f.p.lut)):undefined;
      if(f.p.lut&&!cube)throw new Error("Grade LUT failed to load");
      const hal=u.u_hal as number[];
      let glow:Tex|null=null;
      if(hal[0]>0){
        const bright=this.tex(Math.ceil(this.W/2),Math.ceil(this.H/2));
        this.run("core.bright",CORE.bright,bright,{u_threshold:s2l(hal[2]),u_knee:.15,u_tint:[1,1,1,1]},{u_src:src});
        glow=this.blur(bright,hal[1]/4);this.rel(bright);
      }
      out=this.tex();this.run(f.type,GRADE,out,{...u,u_hasCurves:!!curves,u_lutSize:cube?.size??0},
        {u_src:src,u_curves:curves??undefined,u_cube:cube?{t3:cube.t}:undefined,u_bleed:glow??undefined});
      this.rel(glow);return out;
    }
    if(Object.hasOwn(STUDIO_FS,f.type)) {
      out=this.tex();
      this.run(f.type,STUDIO_FS[f.type],out,{u_time:T,...u},{u_src:src,u_map:f.p.name?ctx.named.get(String(f.p.name)):this.imgTex.get(String(f.p.image))});
      return out;
    }
    switch (f.type) {
      case "blur": out = this.blur(src, Number(f.u?.radius ?? f.p.radius ?? 12) * 0.5); break;
      case "directionalBlur": {
        const r = Number(f.u?.radius ?? 24), a = (Number(f.u?.angle ?? 0) * Math.PI) / 180;
        out = this.tex(); this.run("core.dirblur", CORE.dirblur, out, { u_dir: [Math.cos(a), Math.sin(a)], u_len: r * 2, u_n: Math.min(64, Math.max(8, Math.ceil(r))) }, { u_src: src });
        break;
      }
      case "glow": {
        const br = this.tex();
        this.run("core.bright", CORE.bright, br, { u_threshold: s2l(Number(f.u?.threshold ?? 0.6)), u_knee: 0.15, u_tint: f.u?.color as number[] ?? [1, 1, 1, 1] }, { u_src: src });
        const bl = this.blur(br, Number(f.u?.radius ?? 30) * 0.5); this.rel(br);
        out = this.tex(); this.run("core.addglow", CORE.addglow, out, { u_intensity: Number(f.u?.intensity ?? 0.8), u_tone: 1, u_disp: 0, u_dots: 0 }, { u_src: src, u_g: bl });
        this.rel(bl);
        break;
      }
      case "bloom": out = this.bloom(src, f); break;
      case "colorGrade": out = this.grade(src, f.p.grade as Record<string, unknown> ?? {}, ctx.time); break;
      case "lfx_glow": case "lfx_agentGlow": {
        const p = f.p as Record<string, unknown>;
        const agent = f.type === "lfx_agentGlow";
        const radius = agent ? Number(p.width ?? 24) : Number(p.radius ?? 20);
        const bl = this.blur(src, Math.max(1, radius * 0.5));
        const cols = agent ? (p.colors as number[][]).map((c) => [s2l(c[0]), s2l(c[1]), s2l(c[2]), 1]) : [];
        const col = agent ? [1, 1, 1, 1] : (() => { const c = p.color as number[]; return [s2l(c[0]), s2l(c[1]), s2l(c[2]), 1]; })();
        out = this.tex();
        this.run("core.outerglow", CORE.outerglow, out, { u_color: col, u_intensity: Number(p.intensity ?? 1) * (agent ? 1.6 : 1.4), u_agent: agent ? 1 : 0, u_cols: cols.flat(), u_nc: Math.max(1, cols.length), u_t: Number(p.time ?? 0) * Number(p.speed ?? 1) * 0.25, u_bounds: ctx.bounds ?? [0, 0, this.W, this.H] }, { u_src: src, u_b: bl });
        this.rel(bl);
        break;
      }
      case "lfx_innerShadow": {
        let cur = this.tex(); this.run("core.copy", CORE.copy, cur, { u_op: 1 }, { u_src: src });
        for (const s of (f.p.shadows as Array<{ x: number; y: number; blur: number; spread: number; color: number[] }>) ?? []) {
          let a = src;
          if (s.spread) { const b0 = this.blur(src, Math.abs(s.spread) * 0.5); a = this.tex(); this.run("core.spread", CORE.spread, a, { u_t: s.spread > 0 ? 0.75 : 0.25 }, { u_src: b0 }); this.rel(b0); }
          const bl = this.blur(a, Math.max(0.5, s.blur * 0.5)); if (a !== src) this.rel(a);
          const o2 = this.tex();
          this.run("core.innershadow", CORE.innershadow, o2, { u_color: [s2l(s.color[0]), s2l(s.color[1]), s2l(s.color[2]), s.color[3]], u_off: [s.x, s.y] }, { u_src: cur, u_b: bl });
          this.rel(bl); this.rel(cur); cur = o2;
        }
        out = cur;
        break;
      }
      case "lfx_warp": case "lfx_fabric": case "lfx_screen": {
        const p = f.p as Record<string, unknown>;
        const mode = f.type === "lfx_warp" ? ["bulge", "wave", "bend", "curl"].indexOf(String(p.mode)) : f.type === "lfx_fabric" ? ["silk", "cotton", "canvas"].indexOf(String(p.material)) : ["lcd", "oled", "crt", "led"].indexOf(String(p.panel));
        const uu: Record<string, UVal> = { u_bounds: ctx.bounds ?? [0, 0, this.W, this.H], u_t: Number(p.time ?? T), u_amount: Number(p.amount ?? 0) };
        if (f.type === "lfx_warp") Object.assign(uu, { u_mode: mode, u_frequency: Number(p.frequency ?? 0), u_speed: Number(p.speed ?? 0), u_angle: Number(p.angle ?? 0) });
        if (f.type === "lfx_fabric") Object.assign(uu, { u_material: mode, u_pin: ["center", "top", "left"].indexOf(String(p.pin)), u_wind: Number(p.wind ?? 1), u_speed: Number(p.speed ?? 1) });
        if (f.type === "lfx_screen") Object.assign(uu, { u_panel: mode, u_pixel_size: Number(p.pixel_size ?? 4), u_curvature: Number(p.curvature ?? 0), u_glow: Number(p.glow ?? 0) });
        out = this.tex(); this.run(`fx.${f.type}`, EFFECT_FS[f.type], out, uu, { u_src: src });
        break;
      }
      default: {
        if (f.type.startsWith("cx_")) {
          const cx = this.customs[f.type];
          if (!cx) { out = this.copyOf(src); break; }
          const key = `cx.${f.type}.${hashStr(cx.src)}`;
          const fsrc = customEffectSource({ glsl: cx.src, controls: cx.controls as never, maps: cx.maps });
          const tx: Record<string, Tex | undefined> = { u_src: src };
          for (const m of cx.maps) { const mp = f.maps?.[m]; tx[`u_map_${m}`] = mp?.plate ? ctx.named.get(mp.plate) ?? src : src; }
          out = this.tex(); this.run(key, fsrc, out, { ...u, u_time: T, u_progress: ctx.progress ?? 0, u_mix: 1 }, tx);
          return out; // cx maps are its own sockets; masks still apply below via fxmix only for built-ins
        }
        const srcFs = EFFECT_FS[f.type];
        if (!srcFs) { out = this.copyOf(src); break; }
        out = this.tex();
        this.run(`fx.${f.type}`, srcFs, out, { ...u, u_time: T }, { u_src: src, u_depth: ctx.depth });
      }
    }
    if (f.mask || f.maps) {
      const mixed = this.tex();
      const maps = Object.values(f.maps ?? {}).slice(0, 4);
      const srcIdx = (s: string) => ["luma", "alpha", "item", "gradient", "noise"].indexOf(s);
      const item = maps.find((m) => m.plate)?.plate;
      this.run("core.fxmix", CORE.fxmix, mixed, {
        u_hasmask: f.mask ? 1 : 0, u_shape: f.mask?.shape === "ellipse" ? 1 : 0, u_rect: f.mask ? [f.mask.x, f.mask.y, f.mask.w, f.mask.h] : [0, 0, 1, 1], u_feather: f.mask?.feather ?? 0, u_inv: f.mask?.inverted ? 1 : 0,
        u_nmaps: maps.length, u_msrc: pad(maps.map((m) => srcIdx(m.source)), 4), u_mamt: pad(maps.map((m) => m.amount), 4), u_minv: pad(maps.map((m) => (m.invert ? 1 : 0)), 4), u_mix: 1, u_time: T,
      }, { u_a: src, u_src: out, u_item: item ? ctx.named.get(item) : undefined });
      this.rel(out);
      out = mixed;
    }
    return out;
  }

  private copyOf(src: Tex): Tex { const o = this.tex(src.w, src.h); this.run("core.copy", CORE.copy, o, { u_op: 1 }, { u_src: src }); return o; }

  private bloom(src: Tex, f: FxScene): Tex {
    const u = f.u ?? {};
    const shape = BLOOM_SHAPES[Number(u.shape ?? 0)] ?? "round";
    const deep = Number(u.mode ?? 0) === 1;
    const tint = (u.tint as number[]) ?? [1, 1, 1, 1];
    const br = this.tex(Math.ceil(this.W / 2), Math.ceil(this.H / 2));
    this.run("core.bright", CORE.bright, br, { u_threshold: Number(u.threshold ?? 0.8), u_knee: Number(u.knee ?? 0.3), u_tint: tint }, { u_src: src });
    const radius = Number(u.radius ?? 0.5) * (deep ? 1.6 : 1);
    const base = f.p.radius_px===undefined?Math.max(this.W, this.H) * 0.02 * (0.3 + radius * 1.7):Number(f.p.radius_px);
    let acc: Tex | null = null;
    const add = (t: Tex, w = 1) => {
      if (!acc) { acc = t; if (w !== 1) { const o = this.tex(t.w, t.h); this.run("core.copy", CORE.copy, o, { u_op: w }, { u_src: t }); this.rel(t); acc = o; } return; }
      const o = this.tex(acc.w, acc.h);
      this.run("core.composite", CORE.composite, o, { u_mode: 17, u_op: w }, { u_dst: acc, u_src: t });
      this.rel(acc); this.rel(t); acc = o;
    };
    const ang = (Number(u.angle ?? 0) * Math.PI) / 180;
    const dirBlur = (deg: number, len: number) => {
      const a = ang + (deg * Math.PI) / 180;
      return this.blur(br, len, [Math.cos(a), Math.sin(a)]);
    };
    if (shape === "round" || shape === "dots") {
      const copies = Math.max(1, Math.min(12, Number(u.copies ?? 6)));
      for (let i = 0; i < copies; i++) add(this.blur(br, (base * Math.pow(1.7, i)) / 2 / Math.pow(1.5, copies / 3)), 1 / copies * 2);
    } else if (shape === "star") { for (const d of [0, 45, 90, 135]) add(dirBlur(d, base * 3), 0.5); }
    else if (shape === "cross") { for (const d of [0, 90]) add(dirBlur(d, base * 3.5), 0.7); }
    else if (shape === "hexagon") { for (const d of [0, 60, 120]) add(dirBlur(d, base * 2.2), 0.6); }
    else if (shape === "streak") add(dirBlur(0, base * 6), 1.2);
    else if (shape === "anamorphic") { add(dirBlur(0, base * 9), 1.3); }
    else if (shape === "drip") {
      const o = this.tex(br.w, br.h); this.run("core.blur1s", CORE.blur1s, o, { u_dir: [0, 1], u_len: base * 2.5 }, { u_src: br }); add(o, 1.2);
    }
    this.rel(br);
    const out = this.tex();
    const g = acc as Tex | null;
    this.run("core.addglow", CORE.addglow, out, { u_intensity: Number(u.intensity ?? 0.8) * (deep ? 1.3 : 1) * (shape === "anamorphic" ? 1 : 1), u_tone: Number(u.tone_map ?? 1), u_disp: Number(u.dispersion ?? 0) + (shape === "anamorphic" ? 0.2 : 0), u_dots: shape === "dots" ? 1 : 0 }, { u_src: src, u_g: g ?? undefined });
    this.rel(g);
    return out;
  }

  // ─────────── colour grade ───────────
  private curves(node: Record<string, unknown>): WebGLTexture | null {
    const c = node.curves as Record<string, Array<[number, number]>> | undefined;
    if (!c || !Object.keys(c).length) return null;
    const key = JSON.stringify(c);
    let t = this.curvesTex.get(key);
    if (t) return t;
    const data = new Float32Array(256 * 9 * 4);
    CURVES.forEach((name, row) => {
      const pts = c[name];
      const neutral = row < 4 ? null : 0.5;
      const s = pts ? sampleCurve(pts) : null;
      for (let i = 0; i < 256; i++) { const v = s ? s[i] : neutral ?? i / 255; data[(row * 256 + i) * 4] = v; data[(row * 256 + i) * 4 + 3] = 1; }
    });
    const gl = this.gl;
    t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 9, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.curvesTex.size > 64) this.curvesTex.clear();
    this.curvesTex.set(key, t);
    return t;
  }

  async loadLut(key: string, url: string): Promise<void> {
    if (this.luts.has(key)) return;
    const text = await (await fetch(url)).text();
    const { size, data } = parseCube(text);
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA32F, size, size, size, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    this.luts.set(key, { t, size });
  }

  private grade(src: Tex, g: Record<string, unknown>, time: number): Tex {
    void time;
    const step = (key: string, u: Record<string, UVal | undefined>, tx: Record<string, Tex | WebGLTexture | { t3: WebGLTexture } | undefined>) => {
      const o = this.tex(); this.run(`grade.${key}`, GRADE_FS[key], o, u, tx); if(cur!==src)this.rel(cur); cur = o;
    };
    // The caller owns src. Borrow until the first real grade operation.
    let cur = src;
    const input = SPACES.indexOf(String(g.input ?? "srgb"));
    const nr = Number(g.noise_reduction ?? 0);
    if (input > 1 || nr > 0) step("input", { u_space: Math.max(0, input), u_nr: nr }, { u_src: cur });
    for (const node of (g.nodes as Array<Record<string, unknown>>) ?? []) {
      if (node.enabled === false) continue;
      const pr = (node.primaries as Record<string, unknown>) ?? {};
      const q = node.qualifier as Record<string, unknown> | undefined;
      const wins = ((node.windows as Array<Record<string, unknown>>) ?? []).slice(0, 8);
      let key: Tex | null = null;
      if (q || wins.length) {
        key = this.tex();
        const shapes = wins.map((w) => ["circle", "linear", "rectangle", "polygon"].indexOf(String(w.shape)));
        const pts: number[] = [], pn: number[] = [];
        for (const w of wins) { const p = (w.points as number[][]) ?? []; pn.push(p.length); for (const xy of p) pts.push(xy[0] * this.W, xy[1] * this.H); }
        this.run("grade.key", GRADE_FS.key, key, {
          u_hasq: q ? 1 : 0, u_qh: (q?.hue as number[]) ?? [0, 360], u_qc: (q?.chroma as number[]) ?? [0, 1], u_ql: (q?.lightness as number[]) ?? [0, 1], u_qs: Number(q?.softness ?? 0.1), u_qinv: q?.invert ? 1 : 0,
          u_nw: wins.length, u_wshape0: pad(shapes.slice(0, 4), 4), u_wshape1: pad(shapes.slice(4, 8), 4),
          u_wr: wins.flatMap((w) => [Number(w.x) * this.W, Number(w.y) * this.H, Number(w.w) * this.W, Number(w.h) * this.H]), u_wx: wins.flatMap((w) => [Number(w.rotation_deg ?? 0), Number(w.softness ?? 0.2), w.invert ? 1 : 0, 0]),
          u_wp: pts.length ? pts : [0, 0], u_wpn: pn.length ? pn : [0],
        }, { u_src: cur });
        const cl = node.cleanup as Record<string, number> | undefined;
        if (cl && (cl.blur || cl.shrink)) {
          let k2 = key;
          if (cl.blur) { k2 = this.blur(key, cl.blur * 20); this.rel(key); }
          const k3 = this.tex(); this.run("grade.keyclean", GRADE_FS.keyclean, k3, { u_shrink: cl.shrink ?? 0 }, { u_src: k2 }); this.rel(k2); key = k3;
        }
      }
      const rgbm = (o: unknown, def: number) => { const x = (o as Record<string, number>) ?? {}; return [x.r ?? def, x.g ?? def, x.b ?? def, x.m ?? def]; };
      const curves = this.curves(node);
      step("node", {
        u_haskey: key ? 1 : 0, u_show: q?.show_matte ? 1 : 0, u_mix: Number(node.mix ?? 1),
        u_exposure: Number(pr.exposure ?? 0), u_contrast: Number(pr.contrast ?? 1), u_pivot: Number(pr.pivot ?? 0.435), u_sat: Number(pr.saturation ?? 1), u_vib: Number(pr.vibrance ?? 0),
        u_temp: Number(pr.temperature ?? 0), u_tint: Number(pr.tint ?? 0), u_hue: Number(pr.hue_deg ?? 0),
        u_lift: rgbm(pr.lift, 0), u_gamma: rgbm(pr.gamma, 1), u_gain: rgbm(pr.gain, 1), u_offset: rgbm(pr.offset, 0), u_hi: Number(pr.highlights ?? 0), u_sh: Number(pr.shadows ?? 0), u_hascurves: curves ? 1 : 0,
      }, { u_src: cur, u_key: key ?? undefined, u_curves: curves ?? undefined });
      this.rel(key);
    }
    const film = g.film as Record<string, unknown> | undefined;
    const out = (g.output as Record<string, unknown>) ?? {};
    let transform = String(out.transform ?? "auto");
    if (transform === "auto") transform = input > 2 ? "drt" : "none";
    if (film) {
      const hal = film.halation as Record<string, unknown> | undefined;
      let halTex: Tex | null = null;
      if (hal && Number(hal.amount) > 0) {
        const br = this.tex(Math.ceil(this.W / 2), Math.ceil(this.H / 2));
        this.run("core.bright", CORE.bright, br, { u_threshold: 0.7, u_knee: 0.3, u_tint: [1, 1, 1, 1] }, { u_src: cur });
        halTex = this.blur(br, Number(hal.radius ?? 40) * 0.5); this.rel(br);
      }
      const hc = hal?.color ? hexLin(String(hal.color)) : [1, 0.25, 0.08, 1];
      const pl = (film.printer_lights as Record<string, number>) ?? {};
      step("film", { u_neg: NEGS.indexOf(String(film.negative)), u_print: PRINTS.indexOf(String(film.print)), u_lights: [pl.r ?? 0, pl.g ?? 0, pl.b ?? 0, pl.density ?? 0], u_bleach: Number(film.bleach ?? 0), u_hal_amt: Number(hal?.amount ?? 0), u_hal_col: hc, u_on: transform === "film" || transform === "none" || transform === "lut" ? 1 : 0 }, { u_src: cur, u_hal: halTex ?? undefined });
      this.rel(halTex);
      if (transform === "drt") {
        // negative/print emulation before the DRT
        step("film", { u_neg: NEGS.indexOf(String(film.negative)), u_print: PRINTS.indexOf(String(film.print)), u_lights: [pl.r ?? 0, pl.g ?? 0, pl.b ?? 0, pl.density ?? 0], u_bleach: Number(film.bleach ?? 0), u_hal_amt: 0, u_hal_col: hc, u_on: 1 }, { u_src: cur });
        transform = "none";
      }
    }
    if (transform === "drt" || Number(out.exposure ?? 0) !== 0 || out.white_point !== undefined) step("drt", { u_mode: transform === "drt" ? 1 : transform === "none" ? 0 : 2, u_exp: Number(out.exposure ?? 0), u_white: Number(out.white_point ?? 1) }, { u_src: cur });
    const lk = g.look_lut_key as string | undefined;
    const lut = lk ? this.luts.get(lk) : undefined;
    if (lut) step("lut", { u_size: lut.size, u_mix: Number(g.look_lut_mix ?? 1) }, { u_src: cur, u_lut: { t3: lut.t } });
    const mix = Number(g.mix ?? 1);
    if (mix < 1 && cur!==src) step("mix",{u_mix:mix},{u_a:src,u_src:cur});
    return cur===src?this.copyOf(src):cur;
  }

  // ─────────── shots ───────────
  private background(acc: Tex, s: ShotScene, bgEl: HTMLElement | null, alpha: boolean): void {
    const b = s.bg;
    if(b.kind==="ramp"){
      const g=b.gradient;
      const stops=g.stops??g.mesh!.nodes.map((n,i)=>({...n,position:i/Math.max(1,g.mesh!.nodes.length-1)}));
      const colors=stops.flatMap(s=>{const c=parseColor(s.color);c[3]*=s.opacity??1;return c;});
      const angle=(g.angle??180)*Math.PI/180;
      this.run("world.ramp",STUDIO_FS.ramp,acc,{u_n:stops.length,u_stops:stops.map(s=>s.position),u_colors:colors,
        u_dir:[Math.sin(angle),-Math.cos(angle)],u_kind:["linear","radial","angular","diamond","mesh"].indexOf(g.type),
        u_sites:g.mesh?.nodes.flatMap(n=>[n.x,n.y,n.size??.5,n.stretch??1])??[0,0,1,1]}, {});
    }else if(b.kind==="room")this.run("cyclorama",STUDIO_FS.cyclorama,acc,
      Object.fromEntries(Object.entries(b.u).map(([k,v])=>["u_"+k,v])),{});
    else if(b.kind==="studio"){this.clear(acc);this.paintGround(b.u,acc);}
    else if (b.kind === "color") this.clear(acc,[s2l(b.color[0])*b.color[3],s2l(b.color[1])*b.color[3],s2l(b.color[2])*b.color[3],b.color[3]]);
    else if (b.kind === "clear") this.clear(acc, alpha ? [0, 0, 0, 0] : [0, 0, 0, 1]);
    else if (b.kind === "noise") this.run("core.noise", CORE.noise, acc, { u_color: [s2l(b.color[0]), s2l(b.color[1]), s2l(b.color[2]), b.color[3]], u_intensity: b.intensity, u_seed: b.seed, u_time: b.time }, {});
    else if (b.kind === "shader") {
      const src = BG_FS[b.preset] ?? BG_FS.silk;
      const cols = b.colors.slice(0, 4).map((c) => c.map(s2l));
      while (cols.length < 2) cols.push(cols[0] ?? [0, 0, 0]);
      this.run(`bg.${b.preset}`, src, acc, { u_c: pad(cols.flat(), 12), u_nc: Math.min(4, cols.length), u_speed: b.knobs.speed ?? 1, u_waves: b.knobs.waves ?? 1, u_focus: b.knobs.focus ?? 1, u_glow: b.knobs.glow ?? 0.6, u_shine: b.knobs.shine ?? 0.6, u_angle: b.knobs.angle ?? 0, u_time: b.time, u_seed: b.seed }, {});
    } else if (b.kind === "dom" && bgEl) {
      this.run("core.solid", CORE.solid, acc, { u_color: [s2l(b.base[0]), s2l(b.base[1]), s2l(b.base[2]), 1] }, {});
      this.capture(bgEl,1,acc);
    }
    if (s.bgPost) {
      let cur = this.copyOf(acc);
      if (s.bgPost.blur > 0) { const bl = this.blur(cur, s.bgPost.blur); this.rel(cur); cur = bl; }
      this.run("core.bgpost", CORE.bgpost, acc, { u_dim: s.bgPost.dim, u_grain: s.bgPost.grain, u_hue: s.bgPost.hue, u_time: s.tg }, { u_src: cur });
      this.rel(cur);
    }
  }

  private copyInto(src: Tex, dst: Tex): void { this.run("core.copy", CORE.copy, dst, { u_op: 1 }, { u_src: src }); }

  // Both inputs are linear premultiplied. Normal over can keep the receiver
  // in its framebuffer instead of sampling it into a third full-size texture.
  private over(dst:Tex,src:Tex,opacity=1){
    this.blendInto(()=>this.run("core.copy",CORE.copy,dst,{u_op:opacity},{u_src:src}));
    this.rel(src);
    return dst;
  }
  private expose(src:Tex,mb:NonNullable<PlateScene["mb"]>,o=this.tex()){
    const {velocity:m,exposure,samples,adaptive}=mb;
    this.run("core.mb",CORE.mb,o,{u_velocity:[m[0],m[3],m[6],m[1],m[4],m[7],m[2],m[5],m[8]],
      u_exposure:exposure,u_samples:samples,u_adaptive:+adaptive},{u_src:src});
    this.rel(src);
    return o;
  }
  private renderShot(s: ShotScene, els: Map<string, HTMLElement>, bgEl: HTMLElement | null, alpha: boolean, frameMs: number, bounds: Map<string, [number, number, number, number]>): Tex {
    let acc = this.tex();
    this.background(acc, s, bgEl, alpha);
    const named = new Map<string, Tex>();
    // matte / silhouette plates first (any order dependency)
    for (const p of s.plates) if (p.kind === "matte" || p.kind === "shape") { const el = els.get(p.key); if (el||this.direct?.draws.has(p.key)) {
      let mask=this.source(p,el);
      for(const f of p.fx){const n=this.fx(mask,f,{time:s.tc/1000,named});this.rel(mask);mask=n;}
      named.set(p.key,mask);
    } }
    const needDepth = s.post.some((f) => f.type === "atmosphere");
    let depth: Tex | null = null;
    if (needDepth) { depth = this.tex(); this.clear(depth, [-3000, 0, 0, 1]); }
    const T = s.tc / 1000;
    for (const p of s.plates) {
      if (p.kind === "matte" || p.kind === "shape") continue;
      const el = els.get(p.key);
      const direct=this.direct?.draws.has(p.key),ground=this.direct?.ground.has(p.key);
      if (!el&&!direct) continue;
      if(p.kind==="dom"&&!depth&&!p.mb&&!p.dof&&!p.trails&&!p.amask&&!p.matte&&!p.backdrop&&
         p.blend==="normal"&&(!direct||p.opacity===1)&&p.fx.length===(ground?1:0)){
        if(direct)this.paintDraws(p,acc);else this.capture(el!,p.opacity,acc);
        continue;
      }
      const b = bounds.get(p.key);
      if (p.kind === "adjust") {
        const sil = this.source(p,el);
        let cur = this.copyOf(acc);
        for (const f of p.fx) { const n = this.fx(cur, f, { time: T, named, bounds: b }); this.rel(cur); cur = n; }
        const o = this.tex(); this.run("core.adjmix", CORE.adjmix, o, { u_op: p.opacity }, { u_a: acc, u_src: cur, u_m: sil });
        this.rel(cur); this.rel(sil); this.rel(acc); acc = o;
        continue;
      }
      let L = this.source(p,el);
      if(p.fx[0]?.type==="studioCut"){const n=this.fx(L,p.fx[0],{time:T,named,acc});this.rel(L);L=n;}
      if(p.mb&&!depth&&!p.dof&&!p.trails&&!p.amask&&!p.matte&&!p.backdrop&&p.opacity===1&&p.blend==="normal"&&
         (!p.fx.length||(p.fx.length===1&&p.fx[0].type==="studioCut"))){
        const shutter=p.mb;
        this.blendInto(()=>this.expose(L,shutter,acc));
        continue;
      }
      if(p.mb)L=this.expose(L,p.mb);
      if (p.dof && p.dof.r > 0.3) {
        const o = this.tex();
        // Pre-filter a sample footprint for broad disks. Sparse taps otherwise leave
        // stepped, repeated silhouettes on high-contrast edges. Keep the portrait center sharp.
        const sigma = p.dof.r * 0.55 / Math.sqrt(p.dof.samples);
        if (sigma > 0.45 && p.dof.bokeh !== "portrait") {
          const filtered = this.blur(L, sigma);
          this.rel(L); L = filtered;
        }
        const shapes = ["spherical", "anamorphic", "vintage", "portrait"];
        this.run("core.dof", CORE.dof, o, { u_r: p.dof.r, u_shape: Math.max(0, shapes.indexOf(p.dof.bokeh)), u_cat: p.dof.cat_eye, u_ana: p.dof.anamorphic, u_boost: p.dof.boost, u_n: Math.min(64, p.dof.samples), u_portrait: p.dof.portrait ?? [0.5, 0.42, 0.28] }, { u_src: L });
        this.rel(L); L = o;
      }
      if (p.trails) {
        // Finite, globally phased exposure samples. Store the incoming plate,
        // never the composite, so the declared pre-roll is exact even on seeks.
        const key=p.owner??p.key,frame=Math.round(s.tg/frameMs);
        const lane=this.trailHist.get(key)??[];
        const {length,samples,decay,dx,dy,mode}=p.trails;
        const span=Math.ceil(length/frameMs),step=Math.max(1,Math.ceil(span/samples));
        while(lane.length&&lane[0].frame<frame-span)this.rel(lane.shift()!.tex);
        if(frame%step===0&&lane.at(-1)?.frame!==frame){
          lane.push({frame,tex:this.copyOf(L)});
          this.trailHist.set(key,lane);
        }
        for(let i=lane.length-1;i>=0;i--){
          const age=frame-lane[i].frame;
          if(age<=0)continue;
          const o=this.tex();
          this.run("core.trails",CORE.trails,o,{
            u_mode:["motion","exposure","streaks"].indexOf(mode),
            u_decay:Math.pow(decay,age*frameMs*samples/length),
            u_shift:[age*dx,age*dy],
          },{u_src:L,u_prev:lane[i].tex});
          this.rel(L);L=o;
        }
      }
      for (const f of p.fx) { if(f.type==="studioCut"||(ground&&f.type==="studioGround"))continue; const n = this.fx(L, f, { time: T, named, acc,bounds: b }); this.rel(L); L = n; }
      if (p.amask) {
        const m = named.get(p.amask.src);
        if (m) { const o = this.tex(); this.run("core.matte", CORE.matte, o, { u_mode: p.amask.inverted ? 1 : 0, u_op: p.amask.opacity }, { u_src: L, u_m: m }); this.rel(L); L = o; }
      }
      if (p.matte) {
        const m = named.get(p.matte.src);
        const mode = ["alpha", "alphaInverted", "luma", "lumaInverted"].indexOf(p.matte.mode);
        if(m&&!p.backdrop&&!depth&&p.blend==="normal"&&p.opacity===1){
          this.blendInto(()=>this.run("core.matte",CORE.matte,acc,{u_mode:mode,u_op:1},{u_src:L,u_m:m}));
          this.rel(L);
          continue;
        }
        if (m) { const o = this.tex(); this.run("core.matte", CORE.matte, o, { u_mode: mode, u_op: 1 }, { u_src: L, u_m: m }); this.rel(L); L = o; }
      }
      if (p.backdrop) {
        const shape = named.get(p.backdrop.shape);
        if (shape) {
          const bl = this.blur(acc, p.backdrop.glass ? p.backdrop.glass.blur : p.backdrop.blur);
          const g = p.backdrop.glass;
          const h = g ? this.blur(shape, Math.max(2, g.thickness * 0.5)) : null;
          const ft = p.backdrop.filters ?? {};
          const bd = this.tex();
          this.run("core.backdrop", CORE.backdrop, bd, {
            u_glass: g ? 1 : 0, u_refr: g?.refraction ?? 0, u_disp: g?.dispersion ?? 0, u_hl: g?.highlight ?? 0, u_tint: g ? [s2l(g.tint[0]), s2l(g.tint[1]), s2l(g.tint[2]), g.tint[3]] : [0, 0, 0, 0],
            u_bright: ft.brightness ?? 1, u_contrast: ft.contrast ?? 1, u_sat: ft.saturation ?? 1, u_hue: ft.hue_deg ?? 0, u_gray: ft.grayscale ?? 0, u_inv: ft.invert ?? 0, u_sepia: ft.sepia ?? 0,
          }, { u_src: bl, u_shape: shape, u_h: h ?? undefined });
          this.rel(bl); this.rel(h);
          this.over(acc,bd);
        }
      }
      if (depth) { const d2 = this.tex(); this.run("core.depth", CORE.depth, d2, { u_z: p.z }, { u_src: L, u_d: depth }); this.rel(depth); depth = d2; }
      if(p.blend==="normal"){this.over(acc,L,p.opacity);continue;}
      const o = this.tex();
      this.run("core.composite", CORE.composite, o, { u_mode: BLEND_INDEX[p.blend] ?? 0, u_op: p.opacity }, { u_dst: acc, u_src: L });
      this.rel(L); this.rel(acc); acc = o;
    }
    for (const f of s.post) { const n = this.fx(acc, f, { time: T, named, depth: depth ?? undefined, progress: 0 }); this.rel(acc); acc = n; }
    for (const t of named.values()) this.rel(t);
    this.rel(depth);
    return acc;
  }

  /** Render a full frame to the canvas (and keep the float result in `last`). */
  render(scene: FrameScene, els: Map<string, HTMLElement>, bgEls: Map<string, HTMLElement>, bounds: Map<string, [number, number, number, number]>,present=true): void {

    this.customs = scene.customs;
    const frameMs = 1000 / (scene.fps??30);
    let frame: Tex | null = null;
    if(scene.splice){
      const {kind,track,after,u}=scene.splice;
      const renderPart=(i:number,part:string)=>{
        const s=scene.shots[scene.shots.length===1?0:i];
        const clear=part==="foreground"||part==="subject";
        const selected=part==="all"?s:{...s,
          bg:clear?{kind:"clear" as const}:s.bg,
          bgPost:clear?undefined:s.bgPost,
          plates:s.plates.filter(p=>!p.composite||(part==="subject"?p.subject:p.track===part)),
          post:part==="subject"?[]:s.post};
        return this.renderShot(selected,els,bgEls.get(s.key)??null,clear||scene.alpha,frameMs,bounds);
      };
      const one=scene.shots.length===1;
      const a=one&&after?null:renderPart(0,track);
      const b=one&&!after?null:renderPart(1,kind==="silhouette_flash"?"subject":track);
      {
        const light=kind==="silhouette_flash"&&b?this.blur(b,Number(u.glow)*.5):null;
        frame=this.tex();
        this.run("studio.splice",SPLICE,frame,Object.fromEntries(Object.entries(u).map(([k,v])=>["u_"+k,v])),
          {u_src:a??undefined,u_inc:b??undefined,u_light:light??undefined});
        this.rel(light);
      }
      this.rel(a);this.rel(b);
      if(track!=="all"){
        const held=renderPart(after?1:0,track==="foreground"?"background":"foreground");
        frame=track==="background"?this.over(frame,held):this.over(held,frame);
      }
    }
    for (const s of scene.splice?[]:scene.shots) {
      let sa = this.renderShot(s, els, bgEls.get(s.key) ?? null, scene.alpha, frameMs, bounds);
      if (!s.tr && scene.shots.length === 1) { frame = sa; break; }
      const tr=s.tr??{opacity:1,tx:0,ty:0,scale:1};
      if(tr.mb)sa=this.expose(sa,tr.mb);
      const placed = this.tex();
      this.run("core.shotout", CORE.shotout, placed, { u_tr: [tr.tx, tr.ty, tr.scale, tr.opacity], u_clip: tr.clip ? [tr.clip[0], tr.clip[1], tr.clip[2], tr.clip[3]] : [0, 0, this.W, this.H], u_hasclip: tr.clip ? 1 : 0 }, { u_src: sa });
      this.rel(sa);
      if (!frame) { frame = placed; continue; }
      this.over(frame,placed);
    }
    if (!frame) { frame = this.tex(); this.clear(frame, [0, 0, 0, scene.alpha ? 0 : 1]); }
    if (scene.overlay && scene.overlay.opacity > 0) {
      const o = this.tex(); const c = scene.overlay.color;
      this.run("core.overlay", CORE.overlay, o, { u_color: [s2l(c[0]), s2l(c[1]), s2l(c[2]), scene.overlay.opacity] }, { u_src: frame });
      this.rel(frame); frame = o;
    }
    this.dither=scene.shots[scene.splice?.after?scene.shots.length-1:0]?.dither??.75;
    if(present)this.run("core.present", CORE.present, null, { u_dither:this.dither,u_alpha: scene.alpha ? 1 : 0 }, { u_src: frame });
    if (this.last) this.rel(this.last);
    this.last = frame;
    // drop trail history of plates that are gone
    if(this.trailHist.size){
      const live=new Set(scene.shots.flatMap(s=>s.plates.filter(p=>p.trails).map(p=>p.owner??p.key)));
      for(const [key,lane] of this.trailHist)if(!live.has(key)){
        for(const {tex} of lane)this.rel(tex);
        this.trailHist.delete(key);
      }
    }
    if (this.live.size > 48) console.warn(`[cue gl] ${this.live.size} live textures (leak?)`);
  }

  private rt8: Tex | null = null;
  private buf8: Uint8Array | null = null;
  private byteTarget(w:number,height:number){
    const gl=this.gl;
    if(this.rt8&&(this.rt8.w!==w||this.rt8.h!==height)){
      gl.deleteTexture(this.rt8.t);
      gl.deleteFramebuffer(this.rt8.fb);
      this.rt8=null;
    }
    if (!this.rt8) {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, height);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error("export frame exceeds GPU texture limit");
      this.rt8 = { t:tex, fb, w,h:height,key:"rt8" };
      this.buf8=null;
    }
    return this.rt8;
  }

  // Read three draws behind the compositor. Reusing storage avoids
  // forcing ANGLE to allocate and zero a staging buffer for each frame.
  private transfers:{buffer:WebGLBuffer;bytes:number}[]=[];
  private pending:typeof this.transfers=[];
  stageVideo(width:number,height:number){
    if(!this.last)throw Error("no frame");
    const gl=this.gl,w=Math.ceil(width/4),h=height*1.5,target=this.byteTarget(w,h);
    const slot=this.transfers.pop()??{buffer:gl.createBuffer(),bytes:0};
    gl.disable(gl.DITHER);
    this.run("core.nv12",CORE.nv12,target,{u_size:[width,height],u_dither:this.dither},{u_src:this.last});
    gl.enable(gl.DITHER);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER,slot.buffer);
    if(slot.bytes!==w*h*4){
      slot.bytes=w*h*4;
      gl.bufferData(gl.PIXEL_PACK_BUFFER,slot.bytes,gl.STREAM_READ);
    }
    gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);
    this.pending.push(slot);
    return this.pending.length;
  }
  get queued(){return this.pending.length;}
  discardVideo(){this.transfers.push(...this.pending.splice(0));}
  videoFrame(width:number,height:number,timestamp:number,duration:number){
    const gl=this.gl,stride=Math.ceil(width/4)*4;
    const bytes=new Uint8Array(stride*height*1.5);
    const slot=this.pending.shift()!;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER,slot.buffer);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER,0,bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);
    this.transfers.push(slot);
    const init:VideoFrameBufferInit & {transfer:ArrayBuffer[]}={format:"NV12",codedWidth:width,codedHeight:height,timestamp,duration,
      layout:[{offset:0,stride},{offset:stride*height,stride}],transfer:[bytes.buffer],
      colorSpace:{matrix:"bt709",primaries:"bt709",transfer:"bt709",fullRange:false}};
    return new VideoFrame(bytes,init);
  }

  readBytes(bits=8,width=this.W,height=this.H): Uint8Array {
    const gl=this.gl;
    if(!this.last)throw Error("no frame");
    const w=bits===8?width:width*bits/32;
    this.byteTarget(w,height);
    this.buf8??=new Uint8Array(w*height*4);
    if(bits===8)this.run("core.encode", CORE.encode, this.rt8, { u_alpha: 0, u_dither:this.dither }, { u_src: this.last });
    else{
      const dither=gl.isEnabled(gl.DITHER);
      gl.disable(gl.DITHER);
      this.run("core.pack16",CORE.pack16,this.rt8,{u_width:width,u_alpha:bits===64?1:0},{u_src:this.last});
      if(dither)gl.enable(gl.DITHER);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.rt8!.fb);
    gl.readPixels(0, 0, w, height, gl.RGBA, gl.UNSIGNED_BYTE, this.buf8!);
    return this.buf8!;
  }

  async loadImage(key:string){
    if(this.imgTex.has(key))return;
    const img=new Image();img.src=key;await img.decode();
    const gl=this.gl,t=gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D,t);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,img);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    this.imgTex.set(key,t);
  }
}

function pad(a: number[], n: number): number[] { const o = a.slice(0, n); while (o.length < n) o.push(0); return o; }
function hashStr(s: string): string { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
function hexLin(c: string): number[] {
  const m = /^#?([0-9a-f]{6})/i.exec(c);
  if (!m) return [1, 0.25, 0.08, 1];
  const n = parseInt(m[1], 16);
  return [s2l(((n >> 16) & 255) / 255), s2l(((n >> 8) & 255) / 255), s2l((n & 255) / 255), 1];
}
