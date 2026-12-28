import { OpticalDevice, Scope } from "../src/optics/gpu.js";
import { Optics, OpticsError, type OpticalView, type Surface, type XY } from "../src/optics/index.js";

function setup(size: XY) {
  const gl = new OffscreenCanvas(1, 1).getContext("webgl2", {
    alpha: true, depth: false, antialias: false, powerPreference: "high-performance",
  })!;
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(gl.getParameter(ext?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
  const [w, h] = size;
  const view: OpticalView = { size, K: [w, 0, w / 2, 0, w, h / 2, 0, 0, 1], roi: [16, 16, w - 16, h - 16] };
  const gpu = new OpticalDevice(gl);
  const optics = new Optics(gl);
  const scope = new Scope(gpu, size);
  function surface(rgb: string, z: string, sigma = "0.", valid = "1."): Surface {
    const color = scope.allocate(), depth = scope.allocate("z"), error = scope.allocate("sigma"), support = scope.allocate("validity");
    gpu.draw([color, depth, error, support], `
layout(location=0)out vec4 result;
layout(location=1)out float z;
layout(location=2)out float sigma;
layout(location=3)out float valid;
uniform vec2 size;
void main(){
  vec2 p=gl_FragCoord.xy;
  vec2 uv=p/size;
  result=${rgb}; z=${z}; sigma=${sigma}; valid=${valid};
}`, { size });
    return { color: color.texture, z: depth.texture, sigma: error.texture, validity: support.texture };
  }
  function read(texture: WebGLTexture, x = Math.floor(w / 2), y = Math.floor(h / 2), count = 1) {
    const dst = scope.allocate("float");
    gpu.draw(dst, `
uniform sampler2D src;
out vec4 result;
void main(){result=texelFetch(src,ivec2(gl_FragCoord.xy),0);}`, { src: texture });
    const data = new Float32Array(4 * count);
    gl.readPixels(x, y, count, 1, gl.RGBA, gl.FLOAT, data);
    gpu.check("diagnostic read");
    scope.drop(dst);
    return Array.from(data);
  }
  return { view, renderer, gpu, scope, optics, surface, read, dispose() { scope.release(); gpu.dispose(); optics.dispose(); } };
}

function refusal(run: () => unknown) {
  try {
    run();
    throw new Error("Unexpectedly accepted unsupported optical input.");
  } catch (e) {
    if (e instanceof OpticsError) return { code: e.code, observed: e.observed, uv: e.uv };
    throw e;
  }
}

/** Independent real WebGL context and deterministic cameras, with no host renderer dependencies. */
export function focusProbe() {
  const rig = setup([96, 80]);
  const { optics, view, surface, read, renderer } = rig;
  try {
    const fg = surface("uv.x<.5?vec4(1.,0.,0.,1.):vec4(0.)", ".8");
    const bg = surface("vec4(0.,0.,1.,1.)", "2.");
    const lens = { focus: 1, gain: 24, limit: 14 };
    const frame = optics.focus(view, [fg, bg], lens);
    const red = read(frame.color, 39, 40, 18);
    const radii = [read(frame.coc[0], 28, 40)[0], read(frame.coc[1])[0]];
    frame.release();
    const edge = surface("vec4(.2,0.,0.,.25)", ".8");
    const wall = surface("vec4(0.,.375,0.,.75)", "2.");
    wall.backgroundContribution = true;
    const exact = optics.focus(view, [edge, wall], { ...lens, gain: 0 });
    const mixed = read(exact.color);
    exact.release();
    const unsupported = surface("uv.x<.5?vec4(0.):vec4(0.,0.,1.,1.)", "2.");
    unsupported.backgroundContribution = true;
    const hole = refusal(() => optics.focus(view, [fg, unsupported], lens));
    const overscan = refusal(() => optics.focus({ ...view, roi: undefined }, [bg], lens));
    const unknown = surface("vec4(1.)", "1.", "0.", "uv.x<.25?0.:1.");
    const depth = refusal(() => optics.focus(view, [unknown], lens));
    const near = surface("vec4(1.)", "1.", ".18");
    const focus = refusal(() => optics.focus(view, [near], lens));
    const center = surface("vec4(.24,.45,.6,1.)", "1.");
    const noShift = optics.focus(view, [center], lens);
    const sharp = read(noShift.color);
    const source = read(center.color);
    noShift.release();
    const disks: XY[] = [];
    const draw = optics.focus(view, [fg, bg], lens, ({ disk, layers }) => {
      disks.push(disk);
      return { color: layers[1].color };
    });
    const callback = read(draw.color);
    draw.release();
    return { renderer, report: frame.report, red, radii, mixed, hole, overscan, depth, focus, sharp, source, disks, callback };
  } finally {
    rig.dispose();
  }
}

export function lightProbe() {
  const rig = setup([99, 81]);
  const { optics, view, surface, read, renderer } = rig;
  try {
    const wall = surface("vec4(.5,.5,.5,1.)", "1.");
    const detail = surface("vec4(vec3(fract(p.x*.37+p.y*.71)),1.)", "1.");
    const card = surface("all(lessThan(abs(uv-.5),vec2(.1)))?vec4(1.):vec4(0.)", ".75");
    const lamp = { direction: [0, 0, -1], color: [1, 1, 1], power: 1 };
    const result = optics.light(view, wall, [lamp]);
    const frontal = read(result.color), normal = read(result.normal);
    const off = read(result.visibility);
    const support = result.report.normals.valid;
    result.release();
    const printed = optics.light(view, detail, [lamp]);
    const printedNormal = read(printed.normal);
    printed.release();
    const dark = optics.light(view, detail, [{ ...lamp, power: 0 }]);
    const unchanged = read(dark.color);
    const source = read(detail.color);
    dark.release();
    const combined = optics.light(view, wall, [
      { ...lamp, color: [1, 0, 0] }, { ...lamp, color: [0, 1, 0] }, { ...lamp, color: [0, 0, 1] },
    ]);
    const total = read(combined.color);
    combined.release();
    const shadow = optics.light(view, wall, [{ ...lamp, softness: 1, shadows: "visible" }], [card]);
    const blocked = read(shadow.visibility), clear = read(shadow.visibility, 17, 18);
    const shaded = read(shadow.color), unknown = shadow.report.lights[0].unknownFraction;
    shadow.release();
    const required = optics.light({ ...view, roi: [45, 36, 54, 45] }, wall, [{ ...lamp, shadows: "required" }], [card]);
    const certain = required.report.lights[0].unknownFraction;
    required.release();
    const fill = optics.light(view, wall, [{ ...lamp, contact: 1 }], [card]);
    const contact = read(fill.visibility), ambient = read(fill.color);
    fill.release();
    const point = { pos: [0.25, 0, 0.5], reach: 0.5, softness: 0.06, power: 1, color: [1, 0.5, 0.25] };
    const right = optics.light(view, wall, [point]);
    const near = read(right.color, 74, 40), far = read(right.color, 24, 40);
    right.release();
    const opposite = optics.light(view, wall, [{ ...point, pos: [-0.25, 0, 0.5] }]);
    const moved = read(opposite.color, 74, 40);
    opposite.release();
    const twice = surface("vec4(.5,.5,.5,1.)", "2.");
    const scale = optics.light(view, twice, [{ ...point, pos: [0.5, 0, 1], reach: 1, softness: 0.12 }]);
    const doubled = read(scale.color, 74, 40);
    scale.release();
    const opposing = surface("vec4(1.,0.,0.,1.)", "1.");
    const conflict = refusal(() => optics.light(view, { ...wall, normal: opposing.color }, [lamp]));
    const invalid = surface("vec4(1.)", "1.", "0.", "uv.x>.7?0.:1.");
    const depth = refusal(() => optics.light(view, invalid, [lamp]));
    const partial = optics.light({ ...view, roi: [16, 16, 47, 64] }, invalid, [lamp]);
    const cropped = partial.report.normals;
    partial.release();
    const coincident = refusal(() => optics.light(view, wall, [{ ...point, pos: [0, 0, 1] }]));
    const unsupported = refusal(() => optics.light(view, wall, [{ ...point, pos: [3, 2, 0.5], shadows: "required" }]));
    return {
      renderer, frontal, normal, off, support, printedNormal, unchanged, source, total, blocked, clear, shaded,
      unknown, certain, contact, ambient, near, far, moved, doubled, conflict, depth, cropped, coincident, unsupported,
    };
  } finally {
    rig.dispose();
  }
}
