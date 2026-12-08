// Footage input transform (01 §10, §13): a decoded NV12 frame (BT.709 limited range, the
// decoders' native output) uploaded as one R8 texture (Y rows, then interleaved UV rows) becomes
// linear-light RGBA16F, the same values an sRGB texture of the swscale RGBA frame would sample to.
// Chroma is left-sited (H.264/HEVC default): even columns take their pair, odd columns average
// the two neighbouring pairs.

struct Dims {
    w: u32,
    h: u32,
    _a: u32,
    _b: u32,
};

@group(0) @binding(0) var<uniform> d: Dims;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;

fn ld(x: u32, y: u32) -> f32 {
    return textureLoad(src, vec2<i32>(i32(x), i32(y)), 0).r * 255.0;
}

fn to_linear(c: vec3<f32>) -> vec3<f32> {
    let lo = c / 12.92;
    let hi = pow((c + 0.055) / 1.055, vec3(2.4));
    return select(hi, lo, c <= vec3(0.04045));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= d.w || gid.y >= d.h) {
        return;
    }
    let y = ld(gid.x, gid.y);
    let cy = d.h + gid.y / 2u;
    let cx = (gid.x / 2u) * 2u;
    var u = ld(cx, cy);
    var v = ld(cx + 1u, cy);
    if ((gid.x & 1u) == 1u && cx + 3u < d.w) {
        u = 0.5 * (u + ld(cx + 2u, cy));
        v = 0.5 * (v + ld(cx + 3u, cy));
    }
    let yl = (y - 16.0) / 219.0;
    let cb = (u - 128.0) / 224.0;
    let cr = (v - 128.0) / 224.0;
    let rgb = vec3(yl + 1.5748 * cr, yl - 0.187324 * cb - 0.468124 * cr, yl + 1.8556 * cb);
    textureStore(dst, vec2<i32>(i32(gid.x), i32(gid.y)), vec4(to_linear(clamp(rgb, vec3(0.0), vec3(1.0))), 1.0));
}
