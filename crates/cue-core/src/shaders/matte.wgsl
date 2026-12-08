// The matte at composite time (01 §15). The index's half-resolution matte becomes a full-resolution
// alpha with a fast colour-guided filter (He & Sun 2015) whose guide is the full-resolution source
// frame, so hair and edges come back sharp without inventing flicker; in the edge band (alpha
// 0.02–0.98, dilated 4 px) the subject's colour is decontaminated of background spill; and the
// alpha gets a 1 px tent feather, all in linear light. Three passes:
//   stats  (low res):  per-window guided-filter coefficients a (rgb), b; background estimate; band
//   mean   (low res):  box mean of a, b
//   apply  (full res): alpha = a·I + b (feathered), F = (I − (1 − α)·B) / α inside the band

struct Params {
    low: vec2<u32>,
    full: vec2<u32>,
    r: i32,
    eps: f32,
    _a: u32,
    _b: u32,
};

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var footage: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var matte: texture_2d<f32>;
@group(0) @binding(4) var ab_out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var bg_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var ab_in: texture_2d<f32>;
@group(0) @binding(7) var ab2_out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(8) var ab2_in: texture_2d<f32>;
@group(0) @binding(9) var bg_in: texture_2d<f32>;
@group(0) @binding(10) var out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var fg_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var fg_in: texture_2d<f32>;

@compute @workgroup_size(8, 8)
fn stats(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= P.low.x || id.y >= P.low.y) {
        return;
    }
    let c = vec2<i32>(id.xy);
    let lim = vec2<i32>(P.low) - vec2(1);
    var n = 0.0;
    var mi = vec3(0.0);
    var mp = 0.0;
    var ii_d = vec3(0.0); // rr gg bb
    var ii_o = vec3(0.0); // rg rb gb
    var ip = vec3(0.0);
    var bg_hard = vec3(0.0);
    var w_hard = 0.0;
    var bg_soft = vec3(0.0);
    var w_soft = 0.0;
    var fg_hard = vec3(0.0);
    var wf_hard = 0.0;
    var fg_soft = vec3(0.0);
    var wf_soft = 0.0;
    var pmin = 1.0;
    var pmax = 0.0;
    for (var dy = -P.r; dy <= P.r; dy = dy + 1) {
        for (var dx = -P.r; dx <= P.r; dx = dx + 1) {
            let q = clamp(c + vec2(dx, dy), vec2(0), lim);
            // the guide at matte resolution: a bilinear tap at the low texel centre is the box
            // average of the full-resolution texels it covers
            let uv = (vec2<f32>(q) + 0.5) / vec2<f32>(P.low);
            let i = textureSampleLevel(footage, samp, uv, 0.0).rgb;
            let p = textureLoad(matte, q, 0).r;
            n = n + 1.0;
            mi = mi + i;
            mp = mp + p;
            ii_d = ii_d + i * i;
            ii_o = ii_o + vec3(i.r * i.g, i.r * i.b, i.g * i.b);
            ip = ip + i * p;
            let wh = select(0.0, 1.0, p < 0.02);
            bg_hard = bg_hard + i * wh;
            w_hard = w_hard + wh;
            let ws = pow(1.0 - p, 4.0);
            bg_soft = bg_soft + i * ws;
            w_soft = w_soft + ws;
            let fh = select(0.0, 1.0, p > 0.98);
            fg_hard = fg_hard + i * fh;
            wf_hard = wf_hard + fh;
            let fs = pow(p, 4.0);
            fg_soft = fg_soft + i * fs;
            wf_soft = wf_soft + fs;
            if (abs(dx) <= 2 && abs(dy) <= 2) {
                pmin = min(pmin, p);
                pmax = max(pmax, p);
            }
        }
    }
    mi = mi / n;
    mp = mp / n;
    ii_d = ii_d / n;
    ii_o = ii_o / n;
    ip = ip / n;
    // Σ + εU (symmetric) and cov(I, p)
    let a = ii_d.x - mi.r * mi.r + P.eps;
    let b = ii_o.x - mi.r * mi.g;
    let cc = ii_o.y - mi.r * mi.b;
    let d = ii_d.y - mi.g * mi.g + P.eps;
    let e = ii_o.z - mi.g * mi.b;
    let f = ii_d.z - mi.b * mi.b + P.eps;
    let cov = ip - mi * mp;
    let i00 = d * f - e * e;
    let i01 = cc * e - b * f;
    let i02 = b * e - cc * d;
    let i11 = a * f - cc * cc;
    let i12 = b * cc - a * e;
    let i22 = a * d - b * b;
    let det = a * i00 + b * i01 + cc * i02;
    let k = vec3(
        i00 * cov.x + i01 * cov.y + i02 * cov.z,
        i01 * cov.x + i11 * cov.y + i12 * cov.z,
        i02 * cov.x + i12 * cov.y + i22 * cov.z) / det;
    let bb = mp - dot(k, mi);
    textureStore(ab_out, c, vec4(k, bb));
    // the local background: pixels the matte calls background, else a soft (1 − p)⁴ weighting
    let bg = select(bg_soft / max(w_soft, 1e-6), bg_hard / max(w_hard, 1e-6), w_hard > 0.5);
    // the edge band, dilated 2 low texels (4 output px)
    let band = select(0.0, 1.0, pmin < 0.98 && pmax > 0.02);
    textureStore(bg_out, c, vec4(bg, band));
    // the local foreground colour, the prior of the decontamination solve
    let fgm = select(fg_soft / max(wf_soft, 1e-6), fg_hard / max(wf_hard, 1e-6), wf_hard > 0.5);
    textureStore(fg_out, c, vec4(fgm, select(0.0, 1.0, wf_soft > 1e-4)));
}

@compute @workgroup_size(8, 8)
fn mean(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= P.low.x || id.y >= P.low.y) {
        return;
    }
    let c = vec2<i32>(id.xy);
    let lim = vec2<i32>(P.low) - vec2(1);
    var s = vec4(0.0);
    var n = 0.0;
    for (var dy = -P.r; dy <= P.r; dy = dy + 1) {
        for (var dx = -P.r; dx <= P.r; dx = dx + 1) {
            s = s + textureLoad(ab_in, clamp(c + vec2(dx, dy), vec2(0), lim), 0);
            n = n + 1.0;
        }
    }
    textureStore(ab2_out, c, s / n);
}

// Manual bilinear at low-resolution texel coordinates (rgba32float is not filterable).
fn bil(t: texture_2d<f32>, pos: vec2<f32>) -> vec4<f32> {
    let lim = vec2<i32>(P.low) - vec2(1);
    let p = clamp(pos, vec2(0.0), vec2<f32>(lim));
    let p0 = vec2<i32>(floor(p));
    let p1 = min(p0 + vec2(1), lim);
    let f = p - floor(p);
    let top = mix(textureLoad(t, p0, 0), textureLoad(t, vec2(p1.x, p0.y), 0), f.x);
    let bot = mix(textureLoad(t, vec2(p0.x, p1.y), 0), textureLoad(t, p1, 0), f.x);
    return mix(top, bot, f.y);
}

@compute @workgroup_size(8, 8)
fn apply(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= P.full.x || id.y >= P.full.y) {
        return;
    }
    let x = vec2<i32>(id.xy);
    let at_low = (vec2<f32>(id.xy) + 0.5) * vec2<f32>(P.low) / vec2<f32>(P.full) - 0.5;
    let ab = bil(ab2_in, at_low);
    let bg = bil(bg_in, at_low);
    let fgp = bil(fg_in, at_low);
    let lim = vec2<i32>(P.full) - vec2(1);
    // alpha = a·I + b at full resolution, with a 1 px tent feather (1 2 1)²/16
    var acc = 0.0;
    for (var dy = -1; dy <= 1; dy = dy + 1) {
        for (var dx = -1; dx <= 1; dx = dx + 1) {
            let w = f32((2 - abs(dx)) * (2 - abs(dy)));
            let i = textureLoad(footage, clamp(x + vec2(dx, dy), vec2(0), lim), 0).rgb;
            acc = acc + w * clamp(dot(ab.rgb, i) + ab.a, 0.0, 1.0);
        }
    }
    let alpha = acc / 16.0;
    let i = textureLoad(footage, x, 0).rgb;
    // the unfeathered alpha of this pixel solves the compositing equation; the feather only
    // softens what the subject covers
    let a0 = clamp(dot(ab.rgb, i) + ab.a, 0.0, 1.0);
    var fg = i;
    // spill decontamination inside the band: I = αF + (1 − α)B solved for F in least squares,
    // regularised toward the local foreground colour F̄ so an imperfect α cannot run away:
    // F = (α(I − (1 − α)B) + λF̄) / (α² + λ)
    if (bg.a > 0.0 && a0 > 0.02 && a0 < 0.999) {
        let lambda = select(0.0, 0.02, fgp.a > 0.5);
        let est = clamp((a0 * (i - (1.0 - a0) * bg.rgb) + lambda * fgp.rgb) / (a0 * a0 + lambda), vec3(0.0), vec3(1.0));
        fg = mix(i, est, bg.a);
    }
    textureStore(out, x, vec4(fg, alpha));
}
