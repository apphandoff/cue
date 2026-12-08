// The glue pass (01 §8.2): one film over the composited frame. Black/white points, halation,
// motion-modulated chromatic aberration, vignette, seeded grain, gate weave, sRGB encode.

struct Glue {
    size: vec4<f32>,     // width, height, frame seed, grain amount
    optics: vec4<f32>,   // halation, threshold, aberration (this frame), vignette
    extra: vec4<f32>,    // grain kind (0 film 1 scanlines 2 paper), weave x px, weave y px, black point
};

@group(0) @binding(0) var<uniform> g: Glue;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VsOut {
    let p = vec2(f32((i << 1u) & 2u), f32(i & 2u));
    var o: VsOut;
    o.pos = vec4(p * 2.0 - 1.0, 0.0, 1.0);
    o.uv = vec2(p.x, 1.0 - p.y);
    return o;
}

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn rnd(p: vec2<u32>, seed: u32) -> f32 {
    return f32(pcg(p.x ^ pcg(p.y ^ pcg(seed)))) / 4294967295.0;
}

fn to_srgb(c: vec3<f32>) -> vec3<f32> {
    let lo = c * 12.92;
    let hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
    return select(hi, lo, c <= vec3(0.0031308));
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
    let px = 1.0 / g.size.xy;
    let uv = in.uv + vec2(g.extra.y, g.extra.z) * px;
    // radial chromatic aberration, zero at rest, blooming on hits
    let d = uv - 0.5;
    let ca = g.optics.z * 0.006;
    var col = vec3(
        textureSampleLevel(hdr, samp, uv + d * ca, 0.0).r,
        textureSampleLevel(hdr, samp, uv, 0.0).g,
        textureSampleLevel(hdr, samp, uv - d * ca, 0.0).b);
    // halation: highlights above the threshold bleed a red-biased glow (12-tap disc)
    if (g.optics.x > 0.0) {
        var acc = vec3(0.0);
        let r = 0.012;
        for (var k = 0u; k < 12u; k = k + 1u) {
            let ang = f32(k) * 0.5235988;
            let o = vec2(cos(ang), sin(ang)) * r * vec2(g.size.y / g.size.x, 1.0);
            let s = textureSampleLevel(hdr, samp, uv + o, 0.0).rgb;
            acc = acc + max(s - vec3(g.optics.y), vec3(0.0));
        }
        col = col + acc / 12.0 * vec3(1.0, 0.45, 0.3) * g.optics.x;
    }
    // black point
    col = max(col - vec3(g.extra.w), vec3(0.0)) / (1.0 - g.extra.w);
    // vignette
    let v = 1.0 - g.optics.w * smoothstep(0.35, 0.9, length(d * vec2(g.size.x / g.size.y, 1.0)) * 1.2);
    col = col * v;
    // grain: luminance-dependent, seeded per frame (deterministic)
    let ip = vec2<u32>(in.pos.xy);
    if (g.size.w > 0.0) {
        let lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
        var n = rnd(ip, u32(g.size.z)) - 0.5;
        if (g.extra.x > 0.5 && g.extra.x < 1.5) {
            n = select(-0.5, 0.15, (ip.y % 3u) == 0u);
        }
        col = col + n * g.size.w * 0.12 * (1.0 - lum * 0.6);
    }
    return vec4(to_srgb(clamp(col, vec3(0.0), vec3(1.0))), 1.0);
}
