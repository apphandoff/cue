// HDR bloom (dual-filter / Kawase pyramid): light above a threshold is picked up at half
// resolution, filtered down five levels and back up, each level adding into the one above.
// Its wide, smooth falloff is what makes glowing type and flashes read as light, not as a halo.

struct Bloom {
    texel: vec4<f32>,   // source texel size (1/w, 1/h), threshold, knee
    p: vec4<f32>,       // unused
};

@group(0) @binding(0) var<uniform> b: Bloom;
@group(0) @binding(1) var src: texture_2d<f32>;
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

fn s(uv: vec2<f32>) -> vec3<f32> {
    return textureSampleLevel(src, samp, uv, 0.0).rgb;
}

// soft-knee threshold on the brightest channel, so tinted light keeps its hue
fn pick(c: vec3<f32>) -> vec3<f32> {
    let br = max(c.r, max(c.g, c.b));
    let th = b.texel.z;
    let knee = max(b.texel.w, 1e-4);
    var soft = clamp(br - th + knee, 0.0, 2.0 * knee);
    soft = soft * soft / (4.0 * knee);
    let w = max(soft, br - th) / max(br, 1e-4);
    // a Karis-style weight keeps single hot pixels from flickering into big blobs
    return c * max(w, 0.0) / (1.0 + 0.25 * br);
}

fn down(uv: vec2<f32>) -> vec3<f32> {
    let h = b.texel.xy;
    return (s(uv) * 4.0 + s(uv - h) + s(uv + h) + s(uv + vec2(h.x, -h.y)) + s(uv - vec2(h.x, -h.y))) / 8.0;
}

@fragment
fn fs_pick(in: VsOut) -> @location(0) vec4<f32> {
    let h = b.texel.xy;
    let c = pick(s(in.uv)) * 4.0
        + pick(s(in.uv - h)) + pick(s(in.uv + h)) + pick(s(in.uv + vec2(h.x, -h.y))) + pick(s(in.uv - vec2(h.x, -h.y)));
    return vec4(c / 8.0, 1.0);
}

@fragment
fn fs_down(in: VsOut) -> @location(0) vec4<f32> {
    return vec4(down(in.uv), 1.0);
}

@fragment
fn fs_up(in: VsOut) -> @location(0) vec4<f32> {
    let h = b.texel.xy;
    var c = s(in.uv + vec2(-2.0 * h.x, 0.0)) + s(in.uv + vec2(2.0 * h.x, 0.0))
        + s(in.uv + vec2(0.0, -2.0 * h.y)) + s(in.uv + vec2(0.0, 2.0 * h.y));
    c = c + (s(in.uv + vec2(-h.x, h.y)) + s(in.uv + vec2(h.x, h.y))
        + s(in.uv + vec2(-h.x, -h.y)) + s(in.uv + vec2(h.x, -h.y))) * 2.0;
    return vec4(c / 12.0, 1.0);
}
