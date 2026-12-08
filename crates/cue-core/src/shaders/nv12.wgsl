// Output transform for the encoders (01 §10 step 1): the glued RGBA8 (sRGB-encoded) frame to
// NV12, BT.709 limited range, packed into a storage buffer: Y plane (w×h bytes), then the
// interleaved UV plane (w × h/2 bytes). Each invocation writes one u32 (4 bytes) of output.

struct Dims {
    w: u32,
    h: u32,
    y_words: u32,
    total_words: u32,
};

@group(0) @binding(0) var<uniform> d: Dims;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;

fn yuv(c: vec3<f32>) -> vec3<f32> {
    let y = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    let u = (c.b - y) / 1.8556;
    let v = (c.r - y) / 1.5748;
    return vec3(16.0 + 219.0 * y, 128.0 + 224.0 * u, 128.0 + 224.0 * v);
}

fn q(x: f32) -> u32 {
    return u32(clamp(round(x), 0.0, 255.0));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let word = gid.x;
    if (word >= d.total_words) {
        return;
    }
    var packed = 0u;
    if (word < d.y_words) {
        for (var k = 0u; k < 4u; k = k + 1u) {
            let i = word * 4u + k;
            let x = i % d.w;
            let y = i / d.w;
            let c = textureLoad(src, vec2<i32>(i32(x), i32(y)), 0).rgb;
            packed = packed | (q(yuv(c).x) << (8u * k));
        }
    } else {
        // two UV pairs per word; each pair averages a 2×2 block
        let uvw = word - d.y_words;
        for (var k = 0u; k < 2u; k = k + 1u) {
            let pair = uvw * 2u + k;
            let bx = pair % (d.w / 2u);
            let by = pair / (d.w / 2u);
            var acc = vec3(0.0);
            for (var j = 0u; j < 4u; j = j + 1u) {
                let p = vec2<i32>(i32(bx * 2u + (j & 1u)), i32(by * 2u + (j >> 1u)));
                acc = acc + yuv(textureLoad(src, p, 0).rgb);
            }
            acc = acc / 4.0;
            packed = packed | (q(acc.y) << (16u * k)) | (q(acc.z) << (16u * k + 8u));
        }
    }
    out[word] = packed;
}
