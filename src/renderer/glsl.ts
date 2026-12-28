// cue v0.2 — the custom GLSL (cx_*) contract + a headless WebGL2 compiler used to live-validate shaders before they land.
//
// Contract: the user's GLSL ES 3.00 body must define
//     vec4 effect(vec4 color, vec2 uv)
// `color` is the layer's (or shot's) linear, premultiplied RGBA at `uv` (0..1, origin top-left). Available:
//   uniform sampler2D u_src;   vec4 src(vec2 uv)  — sample the input anywhere (linear premultiplied)
//   uniform vec2 u_res;        output size in px
//   uniform float u_time;      seconds since the effect's layer/shot start
//   uniform float u_progress;  0..1 over the layer/shot
//   uniform <type> u_<control> for every declared control (float | vec3 color | vec2 | bool)
//   uniform sampler2D u_map_<name> + vec4 map_<name>(vec2 uv) for every declared map (another layer's rendered pixels)
//   helpers: luma(vec3), hash12(vec2), noise2(vec2), fbm(vec2), rot2(float), srgb2lin / lin2srgb
import type { CustomEffect } from "../schema.js";

export const GLSL_HELPERS = `
float luma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float noise2(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f*f*(3.0-2.0*f);
  return mix(mix(hash12(i), hash12(i+vec2(1,0)), u.x), mix(hash12(i+vec2(0,1)), hash12(i+vec2(1,1)), u.x), u.y); }
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++){ s += a*noise2(p); p = p*2.03 + 17.1; a *= 0.5; } return s; }
mat2 rot2(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec3 srgb2lin(vec3 c){ return mix(c/12.92, pow((c+0.055)/1.055, vec3(2.4)), step(0.04045, c)); }
vec3 lin2srgb(vec3 c){ c = max(c, 0.0); return mix(c*12.92, 1.055*pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c)); }
`;

const UNIFORM_TYPE: Record<string, string> = { float: "float", color: "vec3", vec2: "vec2", bool: "bool" };

export function customEffectSource(cx: Pick<CustomEffect, "glsl" | "controls" | "maps">): string {
  const ctl = cx.controls.map((c) => `uniform ${UNIFORM_TYPE[c.type]} u_${c.name};`).join("\n");
  const maps = cx.maps.map((m) => `uniform sampler2D u_map_${m};\nvec4 map_${m}(vec2 uv){ return texture(u_map_${m}, uv); }`).join("\n");
  return `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_src;
uniform vec2 u_res;
uniform float u_time;
uniform float u_progress;
uniform float u_mix;
${ctl}
${maps}
in vec2 v_uv;
out vec4 o_color;
vec4 src(vec2 uv){ return texture(u_src, uv); }
${GLSL_HELPERS}
#line 1
${cx.glsl}
void main(){
  vec2 uv = v_uv; // textures are stored top row first, so uv (0,0) is the top-left
  vec4 base = src(uv);
  vec4 c = effect(base, uv);
  o_color = mix(base, c, clamp(u_mix, 0.0, 1.0));
}`;
}

export const FULLSCREEN_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

/** Compile + link a fragment shader in a real WebGL2 context. Returns null when it compiles, else the driver log. */
export type GlslCompiler = (fragment: string) => Promise<string | null>;

let shared: { compile: GlslCompiler; close: () => Promise<void> } | null = null;

export async function webglCompiler(): Promise<{ compile: GlslCompiler; close: () => Promise<void> }> {
  if (shared) return shared;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium", args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  await page.setContent("<canvas id=c width=4 height=4></canvas>");
  // plain-string page function: tsx/esbuild helpers (__name) must not leak into the page
  await page.evaluate(`window.__cueCompile = function (vs, fs) {
    var gl = document.getElementById("c").getContext("webgl2");
    if (!gl) return "WebGL2 unavailable";
    function sh(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
    var v = sh(gl.VERTEX_SHADER, vs), f = sh(gl.FRAGMENT_SHADER, fs), err = null;
    if (!gl.getShaderParameter(f, gl.COMPILE_STATUS)) err = gl.getShaderInfoLog(f) || "compile failed";
    else { var p = gl.createProgram(); gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) err = gl.getProgramInfoLog(p) || "link failed"; gl.deleteProgram(p); }
    gl.deleteShader(v); gl.deleteShader(f); return err; }`);
  const compile: GlslCompiler = async (fragment) => page.evaluate(`window.__cueCompile(${JSON.stringify(FULLSCREEN_VS)}, ${JSON.stringify(fragment)})`) as Promise<string | null>;
  shared = { compile, close: async () => { shared = null; await browser.close(); } };
  return shared;
}

export async function closeGlslCompiler(): Promise<void> { if (shared) await shared.close(); }

/** Validate a cx_* effect: compiles the wrapped shader and checks the effect() entry point exists. */
export async function validateCustomGlsl(cx: Pick<CustomEffect, "glsl" | "controls" | "maps">): Promise<string | null> {
  if (!/vec4\s+effect\s*\(\s*vec4\s+\w+\s*,\s*vec2\s+\w+\s*\)/.test(cx.glsl)) return "the GLSL must define `vec4 effect(vec4 color, vec2 uv)`";
  if (/#version|void\s+main\s*\(/.test(cx.glsl)) return "do not write #version or main(): cue wraps your effect() (see get_op_reference create_custom_effect)";
  const { compile } = await webglCompiler();
  const log = await compile(customEffectSource(cx));
  return log ? log.replace(/\0/g, "").trim() : null;
}
