import { OpticsError, type XY, type Rect } from "./model.js";

type GL = WebGL2RenderingContext;
export type Format = "rgba" | "float" | "z" | "sigma" | "validity" | "bytes";
export interface Target {
  texture: WebGLTexture;
  size: XY;
  format: Format;
  levels: number;
  bytes: number;
}
interface Program { handle: WebGLProgram; locations: Map<string, WebGLUniformLocation | null> }
export type Bindings = Record<string, number | readonly number[] | WebGLTexture | undefined>;
export const header = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;
const full = header + `
void main() {
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(p*2.0-1.0,0.0,1.0);
}`;

function resource<T>(value: T | null): T {
  if (value === null) throw new OpticsError("device_allocation", "Unable to allocate an optical rendering resource.");
  return value;
}

function pixels([w, h]: XY, levels: number) {
  let size = w * h;
  for (let i = 1; i < levels; i++) {
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
    size += w * h;
  }
  return size;
}

/** Programs live for the device. Texture ownership is scoped to one view sample. */
export class OpticalDevice {
  private readonly programs = new Map<string, Program>();
  private readonly pool: Target[] = [];
  private readonly fb: WebGLFramebuffer;
  private readonly depth: WebGLRenderbuffer;
  private readonly dummy: WebGLTexture;
  private readonly maxTexture: number;
  readonly maxSamplers: number;
  private readonly maxPool = 128 * 1024 * 1024;
  private poolBytes = 0;
  private attachments = 0;
  private depthSize: XY = [0, 0];
  private disposed = false;

  constructor(readonly gl: GL) {
    if (!gl.getExtension("EXT_color_buffer_float") || (gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision ?? 0) < 23) {
      throw new OpticsError("device_unavailable", "Optical rendering requires float targets and high precision.");
    }
    this.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.maxSamplers = Math.min(16, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS));
    this.fb = resource(gl.createFramebuffer());
    this.depth = resource(gl.createRenderbuffer());
    this.dummy = resource(gl.createTexture());
    const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, this.dummy);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, previous);
    this.check("initialization");
  }

  check(stage: string) {
    const g = this.gl, error = g.getError();
    if (g.isContextLost()) throw new OpticsError("device_lost", "Optical device lost.", { stage });
    if (error !== g.NO_ERROR) throw new OpticsError("device_error", "Optical rendering error.", { stage, error });
  }

  allocate(size: XY, format: Format, levels: number): Target {
    if (this.disposed) throw new OpticsError("device_lost", "The optical device has closed.");
    const g = this.gl, [w, h] = size;
    if (w > this.maxTexture || h > this.maxTexture) throw new OpticsError("device_limit", "Target exceeds device texture limits.", { size });
    const index = this.pool.findIndex(t => t.format === format && t.size[0] === w && t.size[1] === h && t.levels === levels);
    if (index >= 0) {
      const [t] = this.pool.splice(index, 1);
      this.poolBytes -= t.bytes;
      return t;
    }
    const [internal, bytes] = {
      rgba: [g.RGBA16F, 8], float: [g.RGBA32F, 16], z: [g.R32F, 4], sigma: [g.R16F, 2], validity: [g.R8, 1], bytes: [g.RGBA8, 4],
    }[format];
    const texture = resource(g.createTexture());
    g.bindTexture(g.TEXTURE_2D, texture);
    g.texStorage2D(g.TEXTURE_2D, levels, internal, w, h);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    const filter = format === "rgba" ? g.LINEAR : g.NEAREST;
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, levels > 1 ? g.NEAREST_MIPMAP_NEAREST : filter);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, filter);
    return { texture, size: [w, h], format, levels, bytes: pixels(size, levels) * bytes };
  }

  recycle(t: Target) {
    if (this.disposed || t.bytes > this.maxPool) {
      this.gl.deleteTexture(t.texture);
      return;
    }
    this.pool.push(t);
    this.poolBytes += t.bytes;
    while (this.poolBytes > this.maxPool) {
      const old = this.pool.shift()!;
      this.gl.deleteTexture(old.texture);
      this.poolBytes -= old.bytes;
    }
  }

  private program(fragment: string, vertex: string): Program {
    const key = vertex + "\0" + fragment;
    const found = this.programs.get(key);
    if (found) return found;
    const g = this.gl, handle = resource(g.createProgram());
    const shader = (type: number, text: string) => {
      const stage = resource(g.createShader(type));
      g.shaderSource(stage, text);
      g.compileShader(stage);
      if (!g.getShaderParameter(stage, g.COMPILE_STATUS)) {
        const log = g.getShaderInfoLog(stage);
        g.deleteShader(stage);
        throw new OpticsError("shader_compile", "Optical shader failed to compile.", { log });
      }
      g.attachShader(handle, stage);
      g.deleteShader(stage);
    };
    try {
      shader(g.VERTEX_SHADER, vertex);
      shader(g.FRAGMENT_SHADER, header + fragment);
      g.linkProgram(handle);
      if (!g.getProgramParameter(handle, g.LINK_STATUS)) {
        throw new OpticsError("shader_link", "Optical shader failed to link.", { log: g.getProgramInfoLog(handle) });
      }
    } catch (error) {
      g.deleteProgram(handle);
      throw error;
    }
    const program = { handle, locations: new Map<string, WebGLUniformLocation | null>() };
    this.programs.set(key, program);
    return program;
  }

  private target(outputs: Target[], useDepth: boolean) {
    const g = this.gl, [w, h] = outputs[0].size;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    const buffers: number[] = [];
    for (let i = 0; i < Math.max(outputs.length, this.attachments); i++) {
      const attachment = g.COLOR_ATTACHMENT0 + i;
      g.framebufferTexture2D(g.FRAMEBUFFER, attachment, g.TEXTURE_2D, outputs[i]?.texture ?? null, 0);
      if (i < outputs.length) buffers.push(attachment);
    }
    this.attachments = outputs.length;
    g.drawBuffers(buffers);
    if (useDepth && (this.depthSize[0] !== w || this.depthSize[1] !== h)) {
      g.bindRenderbuffer(g.RENDERBUFFER, this.depth);
      g.renderbufferStorage(g.RENDERBUFFER, g.DEPTH_COMPONENT24, w, h);
      this.depthSize = [w, h];
    }
    g.framebufferRenderbuffer(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.RENDERBUFFER, useDepth ? this.depth : null);
    if (g.checkFramebufferStatus(g.FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) {
      throw new OpticsError("device_allocation", "Incomplete optical framebuffer.", { size: [w, h], outputs: outputs.map(t => t.format) });
    }
    g.viewport(0, 0, w, h);
    g.bindVertexArray(null);
    g.colorMask(true, true, true, true);
    g.disable(g.BLEND);
    g.disable(g.SCISSOR_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.STENCIL_TEST);
    g.disable(g.DITHER);
    g.disable(g.POLYGON_OFFSET_FILL);
    g.disable(g.RASTERIZER_DISCARD);
    if (useDepth) {
      g.enable(g.DEPTH_TEST);
      g.depthFunc(g.LESS);
      g.depthMask(true);
      g.clearDepth(1);
      g.clearColor(0, 0, 0, 0);
      g.clear(g.DEPTH_BUFFER_BIT | g.COLOR_BUFFER_BIT);
    } else g.disable(g.DEPTH_TEST);
  }

  draw(dst: Target | Target[], fragment: string, bindings: Bindings, vertex?: string) {
    const g = this.gl;
    const outputs = Array.isArray(dst) ? dst : [dst];
    this.target(outputs, !!vertex);
    const program = this.program(fragment, vertex ?? full);
    g.useProgram(program.handle);
    let unit = 0;
    for (const [name, v] of Object.entries(bindings)) {
      if (!program.locations.has(name)) program.locations.set(name, g.getUniformLocation(program.handle, name));
      const location = program.locations.get(name);
      if (!location) continue;
      if (typeof v === "number") g.uniform1f(location, v);
      else if (Array.isArray(v)) {
        if (v.length === 2) g.uniform2fv(location, v);
        else if (v.length === 3) g.uniform3fv(location, v);
        else if (v.length === 4) g.uniform4fv(location, v);
        else throw new OpticsError("shader_uniform", "Unexpected uniform size.", { name, length: v.length });
      } else {
        if (unit >= this.maxSamplers) throw new OpticsError("device_limit", "Optical pass exceeds sampler limits.");
        g.activeTexture(g.TEXTURE0 + unit);
        g.bindTexture(g.TEXTURE_2D, (v ?? this.dummy) as WebGLTexture);
        g.uniform1i(location, unit++);
      }
    }
    if (vertex) {
      const [w, h] = outputs[0].size;
      g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, w * h);
      g.disable(g.DEPTH_TEST);
    } else g.drawArrays(g.TRIANGLES, 0, 3);
  }

  copyLevel(dst: Target, level: number, size: XY) {
    const g = this.gl;
    g.bindTexture(g.TEXTURE_2D, dst.texture);
    g.copyTexSubImage2D(g.TEXTURE_2D, level, 0, 0, 0, 0, ...size);
  }

  readSummary(): number[] {
    const result = new Float32Array(4), g = this.gl;
    g.readPixels(0, 0, 1, 1, g.RGBA, g.FLOAT, result);
    this.check("optical diagnostics");
    return Array.from(result);
  }

  finish() {
    const g = this.gl;
    g.activeTexture(g.TEXTURE0);
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.bindVertexArray(null);
    g.disable(g.DEPTH_TEST);
    g.disable(g.BLEND);
    this.check("optical resolve");
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const g = this.gl;
    for (const p of this.programs.values()) g.deleteProgram(p.handle);
    for (const t of this.pool) g.deleteTexture(t.texture);
    g.deleteTexture(this.dummy);
    g.deleteRenderbuffer(this.depth);
    g.deleteFramebuffer(this.fb);
    this.programs.clear();
    this.pool.length = 0;
    this.poolBytes = 0;
  }
}

export class Scope {
  private readonly resources = new Set<Target>();
  constructor(readonly gpu: OpticalDevice, readonly size: XY) {}
  allocate(format: Format = "rgba", size = this.size, levels = 1): Target {
    const t = this.gpu.allocate(size, format, levels);
    this.resources.add(t);
    return t;
  }
  drop(t: Target) {
    if (this.resources.delete(t)) this.gpu.recycle(t);
  }
  retain(...keep: Target[]) {
    for (const target of this.resources) if (!keep.includes(target)) this.drop(target);
  }
  readonly release = () => this.retain();

  /** Resolve a count, maximum or failure footprint without a full-size CPU readback. */
  reduce(input: WebGLTexture, roi: Rect, expression: string, op: "sum" | "max" = "sum"): number[] {
    let source = input, first = true;
    let size: XY = this.size, last: Target | undefined;
    do {
      const next: XY = [Math.ceil(size[0] / 4), Math.ceil(size[1] / 4)];
      const out = this.allocate("float", next);
      const code = `
uniform sampler2D src;
uniform vec4 region;
uniform vec2 extent;
out vec4 result;
void main() {
  ivec2 start = ivec2(gl_FragCoord.xy) * 4;
  vec4 acc = ${op === "max" ? "vec4(-3.4e38)" : "vec4(0.0)"};
  for(int y=0; y<4; y++) for(int x=0; x<4; x++) {
    ivec2 p=start+ivec2(x,y);
    if(any(greaterThanEqual(p,ivec2(extent)))) continue;
    ${first ? "if(any(lessThan(p,ivec2(region.xy))) || any(greaterThanEqual(p,ivec2(region.zw)))) continue;" : ""}
    vec4 v=texelFetch(src,p,0);
    vec4 metric=${first ? expression : "v"};
    acc=${op === "max" ? "max(acc,metric)" : "acc+metric"};
  }
  result=acc;
}`;
      this.gpu.draw(out, code, { src: source, region: roi, extent: size });
      if (last) this.drop(last);
      last = out;
      source = out.texture;
      size = next;
      first = false;
    } while (size[0] > 1 || size[1] > 1);
    const result = this.gpu.readSummary();
    this.drop(last);
    return result;
  }

  bounds(input: WebGLTexture, roi: Rect, condition: string): Rect {
    const [x, y, right, bottom] = this.reduce(input, roi,
      `(${condition}) ? vec4(-vec2(p),vec2(p+1)) : vec4(-3.4e38)`, "max");
    const [w, h] = this.size;
    return [-x / w, -y / h, right / w, bottom / h];
  }
}
