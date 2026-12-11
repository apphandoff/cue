// The card pass (01 §3, §5, §8.1): one textured 2.5D card, projected on the CPU, lit in
// luminance, locked to the template's palette by the material, composited premultiplied.

struct Card {
    clip: array<vec4<f32>, 4>,   // projected corners: TL, TR, BL, BR (x·w, y·w, 0.5·w, w)
    world: array<vec4<f32>, 4>,  // world positions of the corners (lighting)
    uv: vec4<f32>,               // u0, v0, u1, v1 (beyond 0..1 on blur-grown cards)
    p0: vec4<f32>,               // opacity, blur radius (px), premultiplied-sRGB input (0/1), shadow pass (0/1)
    tint: vec4<f32>,             // rgb (linear), enabled
    remap0: vec4<f32>,           // stop 0 rgb, stop count (0 = no material)
    remap1: vec4<f32>,           // stop 1 rgb, posterize levels
    remap2: vec4<f32>,           // stop 2 rgb, texture kind (0 flat 1 stipple 2 halftone 3 chalk 4 riso)
    light_pos: vec4<f32>,        // xyz, enabled
    light_dir: vec4<f32>,        // xyz (normalised), cos(outer)
    light_col: vec4<f32>,        // rgb·intensity, cos(inner)
    mat: vec4<f32>,              // density, dot size (px), ambient, edge tooth
    mat2: vec4<f32>,             // boil strength, boil seed, misregister (px), bleed
    misc: vec4<f32>,             // out width, out height, card seed, glow
    vel01: vec4<f32>,            // corner 0 and 1 screen velocity across the shutter (px)
    vel23: vec4<f32>,            // corner 2 and 3
    mask: vec4<f32>,             // kind (0 none 1 torn 2 ink 3 iris 4 wipe 5 subject 6 background 7 map), amount, angle (rad), feather
    frame: vec4<f32>,            // corner radius (card heights), card aspect (w/h), border width (card heights), matte bound (0/1)
    border: vec4<f32>,           // border rgb (linear), enabled
    back: vec4<f32>,             // back-face rgb (linear), enabled
    screen: vec4<f32>,           // footage zoom, roll (rad), mesh card (0/1), source aspect
    lrect: vec4<f32>,            // card-local uv of the drawn quad's corners (u0, v0, u1, v1)
    plate: vec4<f32>,            // source plate pan x, y (scene units), frame aspect, 0
    glowtint: vec4<f32>,         // the colour a glow blooms in (linear), enabled
    track: vec4<f32>,            // track matte (0 none 1 alpha 2 luma 3 alpha-inv), 0, 0, overlay (0/1)
};

@group(0) @binding(0) var<uniform> card: Card;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var matte: texture_2d<f32>;
@group(0) @binding(4) var mask_map: texture_2d<f32>;
// a track matte: another node's picture rendered alone, in output pixels
@group(0) @binding(5) var track_tex: texture_2d<f32>;
// the frame so far, for blend modes that read what is below (overlay)
@group(0) @binding(6) var backdrop: texture_2d<f32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) world: vec3<f32>,
    @location(2) vel: vec2<f32>,
    // card-local uv (0..1 over the card, beyond on grown cards): masks, corners, borders
    @location(3) luv: vec2<f32>,
    // per-vertex light of a deformed mesh; negative on its back face
    @location(4) shade: f32,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VsOut {
    var corner = array<vec2<f32>, 4>(vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(1.0, 1.0));
    let c = corner[i];
    var o: VsOut;
    o.pos = card.clip[i];
    o.uv = mix(card.uv.xy, card.uv.zw, c);
    o.world = card.world[i].xyz;
    var vels = array<vec2<f32>, 4>(card.vel01.xy, card.vel01.zw, card.vel23.xy, card.vel23.zw);
    o.vel = vels[i];
    o.luv = mix(card.lrect.xy, card.lrect.zw, c);
    o.shade = 1.0;
    return o;
}

// A deformed card (01 v1 §2.4): a grid projected on the CPU, one vertex per grid point, lit per
// vertex; its uv is card-local, so the card's uv rect maps it onto the texture.
@vertex
fn vs_mesh(
    @location(0) clip: vec4<f32>,
    @location(1) luv: vec2<f32>,
    @location(2) world: vec4<f32>,
    @location(3) vel: vec2<f32>,
) -> VsOut {
    var o: VsOut;
    o.pos = clip;
    o.luv = luv;
    let t = (luv - card.lrect.xy) / max(card.lrect.zw - card.lrect.xy, vec2(1e-6));
    o.uv = mix(card.uv.xy, card.uv.zw, t);
    o.world = world.xyz;
    o.shade = world.w;
    o.vel = vel;
    return o;
}

fn hashf(p: vec2<f32>, seed: f32) -> f32 {
    let q = vec2<u32>(vec2<i32>(floor(p)) + vec2(4096));
    return hash2(q, u32(seed));
}

fn vnoise(p: vec2<f32>, seed: f32) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = hashf(i, seed);
    let b = hashf(i + vec2(1.0, 0.0), seed);
    let c = hashf(i + vec2(0.0, 1.0), seed);
    let d = hashf(i + vec2(1.0, 1.0), seed);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm(p: vec2<f32>, seed: f32) -> f32 {
    var v = 0.0;
    var a = 0.5;
    var q = p;
    for (var k = 0u; k < 5u; k = k + 1u) {
        v = v + a * vnoise(q, seed + f32(k) * 17.0);
        q = q * 2.03 + vec2(1.7, 9.2);
        a = a * 0.5;
    }
    return v;
}

// The subject matte at an output pixel: the footage card's zoom and roll undone.
fn matte_at(pos: vec2<f32>) -> f32 {
    if (card.frame.w < 0.5) {
        return 0.0;
    }
    let ndc = vec2(pos.x / card.misc.x * 2.0 - 1.0, 1.0 - pos.y / card.misc.y * 2.0);
    // the footage transform undone: scene units, unrolled, un-panned, back to frame uv
    let asp = max(card.plate.z, 1e-3);
    let s = vec2(ndc.x * asp, ndc.y) / (2.0 * max(card.screen.x, 1e-3));
    let r = -card.screen.y;
    let q = vec2(s.x * cos(r) - s.y * sin(r), s.x * sin(r) + s.y * cos(r)) + card.plate.xy;
    let sa = select(asp, card.screen.w, card.screen.w > 0.0);
    let uv = vec2(q.x / sa + 0.5, 0.5 - q.y);
    if (any(uv < vec2(0.0)) || any(uv > vec2(1.0))) {
        return 0.0;
    }
    return textureSampleLevel(matte, samp, uv, 0.0).r;
}

// Coverage of the card's procedural mask at a card-local uv, and its edge band (the torn
// rim, the ink's wet edge): (coverage, edge).
fn mask_at(luv: vec2<f32>, pos: vec2<f32>) -> vec2<f32> {
    let kind = u32(card.mask.x);
    if (kind == 0u) {
        return vec2(1.0, 0.0);
    }
    let amount = card.mask.y;
    let f = max(card.mask.w, 1e-4);
    let seed = card.misc.z;
    if (kind == 5u || kind == 6u) {
        let m = matte_at(pos);
        let cov = select(1.0 - m, m, kind == 5u);
        return vec2(mix(1.0, cov, clamp(amount, 0.0, 1.0)), 0.0);
    }
    if (kind == 7u) {
        // a grey map: black never shows; the amount uncovers from white down
        if (any(luv < vec2(0.0)) || any(luv > vec2(1.0))) {
            return vec2(0.0, 0.0);
        }
        let m = textureSampleLevel(mask_map, samp, luv, 0.0).r;
        let lim = 1.0 - clamp(amount, 0.0, 1.0);
        return vec2(smoothstep(lim, lim + f, m), 0.0);
    }
    let aspect = card.frame.y;
    let q = (luv - 0.5) * vec2(aspect, 1.0);
    if (kind == 3u) {
        let rmax = 0.5 * length(vec2(aspect, 1.0));
        let r = length(q) / rmax;
        let lim = amount * (1.0 + f);
        return vec2(1.0 - smoothstep(lim - f, lim, r), 0.0);
    }
    if (kind == 2u) {
        // ink: a noise field ordered from the centre outward, thresholded by the amount
        let n = fbm(q * 3.2 + vec2(seed * 0.013, 0.0), seed);
        let radial = length(q) / (0.5 * length(vec2(aspect, 1.0)));
        let field = clamp(0.55 * radial + 0.45 * n, 0.0, 1.0);
        let lim = amount * (1.0 + 2.0 * f) - f;
        let cov = 1.0 - smoothstep(lim - f * 0.35, lim + f * 0.35, field);
        let edge = (1.0 - smoothstep(0.0, f * 1.2, abs(field - lim))) * cov;
        return vec2(cov, edge);
    }
    // wipe and torn: a line across the card along `angle`
    let d = vec2(cos(card.mask.z), sin(card.mask.z));
    let span = 0.5 * (abs(d.x) * aspect + abs(d.y));
    var s = dot(q * vec2(1.0, -1.0), d) / max(span, 1e-4) * 0.5 + 0.5;
    if (kind == 1u) {
        // a tear: fibrous jags along the line, coarse wander plus fine teeth
        let along = dot(q * vec2(1.0, -1.0), vec2(-d.y, d.x));
        let jag = (fbm(vec2(along * 7.0, seed * 0.1), seed) - 0.5) * 0.10 + (vnoise(vec2(along * 90.0, 3.0), seed) - 0.5) * 0.018;
        s = s + jag;
        let lim = amount * (1.0 + 0.16) - 0.08;
        let cov = 1.0 - smoothstep(lim - 0.0015, lim + 0.0015, s);
        // the white paper rim exposed by the tear, frayed with fibre noise
        let rim_w = 0.010 + 0.008 * vnoise(vec2(along * 40.0, 1.0), seed);
        let edge = smoothstep(lim - rim_w, lim - rim_w * 0.4, s) * cov;
        return vec2(cov, edge);
    }
    let lim = amount * (1.0 + 2.0 * f) - f;
    return vec2(1.0 - smoothstep(lim - f, lim + f, s), 0.0);
}

// Rounded-corner coverage and the border band of a framed card (views, PIP boxes).
fn frame_at(luv: vec2<f32>, pos: vec2<f32>) -> vec2<f32> {
    let aspect = card.frame.y;
    let r = card.frame.x;
    let bw = card.frame.z;
    if (r <= 0.0 && bw <= 0.0) {
        return vec2(select(1.0, 0.0, any(luv < vec2(0.0)) || any(luv > vec2(1.0))), 0.0);
    }
    let half = vec2(0.5 * aspect, 0.5);
    let p = (luv - 0.5) * vec2(aspect, 1.0);
    let rr = min(r, min(half.x, half.y));
    let qd = abs(p) - half + vec2(rr);
    let sd = length(max(qd, vec2(0.0))) + min(max(qd.x, qd.y), 0.0) - rr;
    // one output pixel in card heights, from the screen-space derivative of the card uv
    let px = max(length(vec2(dpdx(luv.y), dpdy(luv.y))), 1e-5);
    let cov = 1.0 - smoothstep(-px, px, sd);
    let band = select(0.0, smoothstep(-bw - px, -bw + px, sd), bw > 0.0);
    return vec2(cov, band);
}

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn hash2(p: vec2<u32>, seed: u32) -> f32 {
    return f32(pcg(p.x ^ pcg(p.y ^ pcg(seed)))) / 4294967295.0;
}

// One premultiplied tap of the card's texture; outside the card is transparent.
fn tap(uv: vec2<f32>, lod: f32) -> vec4<f32> {
    if (any(uv < vec2(0.0)) || any(uv > vec2(1.0))) {
        return vec4(0.0);
    }
    let c = textureSampleLevel(tex, samp, uv, lod);
    if (card.p0.z > 0.5) {
        return c;  // premultiplied (sRGB from Vello, or linear from a layer shader)
    }
    return vec4(c.rgb * c.a, c.a);
}

fn to_linear(c: vec3<f32>) -> vec3<f32> {
    let lo = c / 12.92;
    let hi = pow((c + 0.055) / 1.055, vec3(2.4));
    return select(hi, lo, c <= vec3(0.04045));
}

fn to_oklab(c: vec3<f32>) -> vec3<f32> {
    let l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
    let m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
    let s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
    let l_ = pow(max(l, 0.0), 1.0 / 3.0);
    let m_ = pow(max(m, 0.0), 1.0 / 3.0);
    let s_ = pow(max(s, 0.0), 1.0 / 3.0);
    return vec3(
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_);
}

fn from_oklab(c: vec3<f32>) -> vec3<f32> {
    let l_ = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
    let m_ = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
    let s_ = c.x - 0.0894841775 * c.y - 1.2914855480 * c.z;
    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;
    return vec3(
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
}

// Lighting factor for a fragment at `p` on a card facing +z (01 §5).
fn light_at(p: vec3<f32>) -> vec3<f32> {
    let ambient = card.mat.z;
    if (card.light_pos.w < 0.5) {
        return vec3(1.0);
    }
    let to_l = card.light_pos.xyz - p;
    let d = normalize(to_l);
    let lambert = max(dot(vec3(0.0, 0.0, 1.0), d), 0.0);
    let cosang = dot(-d, card.light_dir.xyz);
    let cone = smoothstep(card.light_dir.w, card.light_col.w, cosang);
    return vec3(ambient) + card.light_col.rgb * lambert * cone;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
    // boil: displace UVs with a field reseeded `boil_fps` times a second (01 §8.1 stage 6)
    var uv = in.uv;
    if (card.mat2.x > 0.0) {
        let cell = vec2<u32>(floor(uv * 24.0));
        let seed = u32(card.mat2.y);
        let j = vec2(hash2(cell, seed), hash2(cell + vec2(7u, 13u), seed)) - 0.5;
        uv = uv + j * card.mat2.x * 0.004;
    }
    // depth of field (a disc of the CoC radius) and motion blur (a streak along the corner
    // velocity over the shutter) as one gather: 24 Vogel-spiral taps spread along the velocity,
    // in premultiplied space, at the mip whose texels match the tap spacing
    let duvdx = dpdx(uv);
    let duvdy = dpdy(uv);
    let radius = card.p0.y;
    let speed = length(in.vel);
    var pm: vec4<f32>;
    if (radius < 0.25 && speed < 0.5) {
        pm = tap(uv, 0.0);
    } else {
        let tsz = vec2<f32>(textureDimensions(tex, 0));
        let texel_per_px = max(length(duvdx * tsz), length(duvdy * tsz));
        let spacing = (radius + 0.5 * speed) / 4.9;
        let lod = log2(max(spacing * texel_per_px, 1.0));
        // Gaussian weights over the disc (sigma = radius / 2): a true soft focus, not a box
        var acc = vec4(0.0);
        var wsum = 0.0;
        for (var k = 0u; k < 24u; k = k + 1u) {
            let fk = f32(k) + 0.5;
            let ang = f32(k) * 2.39996323;
            let rr = sqrt(fk / 24.0);
            let off = in.vel * (fk / 24.0 - 0.5) + vec2(cos(ang), sin(ang)) * rr * radius;
            let wk = select(1.0, exp(-2.0 * rr * rr), radius >= 0.25);
            acc = acc + tap(uv + duvdx * off.x + duvdy * off.y, lod) * wk;
            wsum = wsum + wk;
        }
        pm = acc / wsum;
    }
    // back to the input's own form: premultiplied sRGB (Vello) or straight linear (images)
    var c = pm;
    if (card.p0.z < 0.5) {
        c = vec4(select(pm.rgb / pm.a, vec3(0.0), pm.a <= 0.0), pm.a);
    }
    let fr = frame_at(in.luv, in.pos.xy);
    let mk = mask_at(in.luv, in.pos.xy);
    var a = c.a * card.p0.x * mk.x * select(1.0, fr.x, card.frame.x > 0.0 || card.frame.z > 0.0);
    // a track matte gates the card by another node's picture, sampled where this pixel lands
    let tk = u32(card.track.x);
    if (tk != 0u) {
        let m = textureSampleLevel(track_tex, samp, in.pos.xy / card.misc.xy, 0.0);
        var g = m.a;
        if (tk == 2u) {
            g = clamp(dot(m.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
        } else if (tk == 3u) {
            g = 1.0 - m.a;
        }
        a = a * g;
    }
    // shadow pass: the card's alpha, dark, projected along the light (01 §5)
    if (card.p0.w > 1.5) {
        // a feathered rectangle: full inside, falling to nothing at the grown quad's edge
        let asp = card.frame.y;
        let q = abs((in.luv - 0.5) * vec2(asp, 1.0)) - vec2(0.5 * asp, 0.5);
        let sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0);
        let f = 0.12;
        let soft = 1.0 - smoothstep(-2.0 * f, 0.0, sd);
        return vec4(0.0, 0.0, 0.0, soft * soft * card.p0.x * mk.x * 0.62);
    }
    if (card.p0.w > 0.5) {
        return vec4(0.0, 0.0, 0.0, a * 0.55);
    }
    // inputs: straight linear (images, uploaded as sRGB textures) or premultiplied sRGB (Vello)
    var rgb = c.rgb;
    if (card.p0.z > 0.5 && card.p0.z < 1.5) {
        rgb = select(to_linear(c.rgb / max(c.a, 1e-5)), vec3(0.0), c.a <= 0.0);
    } else if (card.p0.z >= 1.5) {
        rgb = select(c.rgb / max(c.a, 1e-5), vec3(0.0), c.a <= 0.0);
    }
    // a frame's border is opaque card stock over the picture; a glass rim (border.w 2) is a
    // specular edge, brightest along the top-left where the key light rakes it, over a faint
    // gloss falling down the card
    if (card.border.w > 1.5) {
        let key = clamp(1.15 - 0.9 * in.luv.y - 0.35 * in.luv.x, 0.25, 1.15);
        rgb = rgb * (1.0 + 0.10 * clamp(0.6 - in.luv.y, 0.0, 1.0));
        rgb = mix(rgb, card.border.rgb * (0.7 + 1.1 * key), fr.y * (0.55 + 0.4 * key));
        a = max(a, fr.y * fr.x * card.p0.x * mk.x * 0.9);
    } else if (card.border.w > 0.5 && fr.y > 0.0) {
        rgb = mix(rgb, card.border.rgb, fr.y);
        a = max(a, fr.y * fr.x * card.p0.x * mk.x);
    }
    // the back of a turned mesh is the card's back stock; the front keeps its picture
    if (in.shade < 0.0 && card.back.w > 0.5) {
        rgb = card.back.rgb;
        a = max(a, 0.0);
    }
    rgb = rgb * abs(in.shade);
    // a torn edge shows the paper's white core; an ink edge pools darker
    if (u32(card.mask.x) == 1u && mk.y > 0.0) {
        let fib = vnoise(in.pos.xy * 0.45, card.misc.z + 5.0);
        rgb = mix(rgb, vec3(0.93, 0.92, 0.88) * (0.86 + 0.14 * fib), mk.y);
    } else if (u32(card.mask.x) == 2u && mk.y > 0.0) {
        rgb = rgb * (1.0 - 0.45 * mk.y);
    }
    let px = vec2<u32>(in.pos.xy);
    let lit = light_at(in.world);
    let stops = u32(card.remap0.w);
    if (stops >= 2u) {
        // material: luminance → lit in luminance → posterize → exact OKLab palette remap
        var l = clamp(dot(rgb, vec3(0.2126, 0.7152, 0.0722)) * dot(lit, vec3(0.3333)), 0.0, 1.0);
        let levels = card.remap1.w;
        if (levels >= 1.0) {
            l = floor(l * levels + 0.5) / levels;
        }
        // print texture in output-pixel space (dots keep one size at any scale)
        let kind = u32(card.remap2.w);
        let n = hash2(px, u32(card.misc.z));
        if (kind == 1u || kind == 4u) {
            l = select(0.0, 1.0, l > n * card.mat.x + (1.0 - card.mat.x) * 0.5);
        } else if (kind == 2u) {
            let dot_px = max(card.mat.y * 4.0, 2.0);
            let q = (in.pos.xy % vec2(dot_px)) / dot_px - 0.5;
            l = select(0.0, 1.0, length(q) * 1.41 < l);
        } else if (kind == 3u) {
            l = clamp(l + (n - 0.5) * card.mat.x * 0.6, 0.0, 1.0);
        }
        var lab: vec3<f32>;
        if (stops == 2u) {
            lab = mix(to_oklab(card.remap0.rgb), to_oklab(card.remap1.rgb), l);
        } else {
            let lo = mix(to_oklab(card.remap0.rgb), to_oklab(card.remap1.rgb), clamp(l * 2.0, 0.0, 1.0));
            let hi = mix(to_oklab(card.remap1.rgb), to_oklab(card.remap2.rgb), clamp(l * 2.0 - 1.0, 0.0, 1.0));
            lab = select(hi, lo, l < 0.5);
        }
        rgb = max(from_oklab(lab), vec3(0.0));
        // edge: alpha eroded by paper-tooth noise
        if (card.mat.w > 0.0 && a < 0.98) {
            a = a * smoothstep(card.mat.w * 0.5, 1.0, a + (n - 0.5) * card.mat.w);
        }
    } else {
        rgb = rgb * lit;
    }
    if (card.tint.w > 0.5) {
        rgb = card.tint.rgb * dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    }
    // sheen: a soft diagonal band of specular light crossing the type as it lands, above
    // white so the bloom pyramid catches it, over a gentle top-lit vertical gradient
    if (card.track.y > 0.0) {
        let dd = (in.pos.x + 0.35 * in.pos.y - card.track.z) / max(card.misc.y * 0.05, 1.0);
        rgb = rgb * (1.04 - 0.10 * clamp(in.luv.y, 0.0, 1.0));
        let band = exp(-dd * dd * 2.2) * card.track.y;
        rgb = rgb + vec3(1.0, 0.96, 0.88) * band * 1.6 * (0.35 + max(dot(rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0));
    }
    // glow: HDR emission above white, so the bloom picks it up; tinted when asked
    if (card.glowtint.w > 0.5) {
        rgb = rgb + card.misc.w * card.glowtint.rgb * max(dot(rgb, vec3(0.2126, 0.7152, 0.0722)), 0.35);
    } else {
        rgb = rgb * (1.0 + card.misc.w);
    }
    // Refined alpha erosion and scene irradiance in linear light, before lens glue.
    if (card.plate.w > 0.0 && a > 0.001) {
        var spill = vec3(0.0);
        var outside = 0.0;
        var eroded = a;
        for (var j = 0; j < 16; j++) {
            let phi = f32(j) * 2.399963;
            let d = vec2(cos(phi),sin(phi)) * sqrt((f32(j)+0.5)/16.0) * 12.0 * min(card.misc.x,card.misc.y)/1080.0;
            let m = textureSampleLevel(tex,samp,uv+duvdx*d.x+duvdy*d.y,0.0).a;
            eroded = min(eroded,m);
            let l = textureSampleLevel(mask_map,samp,(in.pos.xy+d)/card.misc.xy,0.0).rgb;
            spill += l * (1.0-m);
            outside += 1.0-m;
        }
        let band = (1.0-eroded)*smoothstep(0.0,6.0,outside);
        let light = spill/max(outside,1.0);
        rgb += (1.0-clamp(rgb,vec3(0.0),vec3(1.0))) * light * band * card.plate.w;
    }
    if (card.track.w > 0.5) {
        // overlay: multiply the darks, screen the lights of what is below
        let b = textureSampleLevel(backdrop, samp, in.pos.xy / card.misc.xy, 0.0).rgb;
        let lo = 2.0 * b * rgb;
        let hi = vec3(1.0) - 2.0 * (vec3(1.0) - b) * (vec3(1.0) - rgb);
        rgb = select(hi, lo, b < vec3(0.5));
    }
    return vec4(rgb * a, a);
}
