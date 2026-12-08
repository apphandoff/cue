// The card pass (01 §3, §5, §8.1): one textured 2.5D card, projected on the CPU, lit in
// luminance, locked to the template's palette by the material, composited premultiplied.

struct Card {
    // flags: x = sample the subject matte (binding 3) into alpha
    clip: array<vec4<f32>, 4>,   // projected corners: TL, TR, BL, BR (x·w, y·w, 0.5·w, w)
    world: array<vec4<f32>, 4>,  // world positions of the corners (lighting)
    uv: vec4<f32>,               // u0, v0, u1, v1
    flags: vec4<f32>,            // matte (0/1), unused ×3
    p0: vec4<f32>,               // opacity, lod, premultiplied-sRGB input (0/1), shadow pass (0/1)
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
};

@group(0) @binding(0) var<uniform> card: Card;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var matte: texture_2d<f32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) world: vec3<f32>,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VsOut {
    var corner = array<vec2<f32>, 4>(vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(1.0, 1.0));
    let c = corner[i];
    var o: VsOut;
    o.pos = card.clip[i];
    o.uv = mix(card.uv.xy, card.uv.zw, c);
    o.world = card.world[i].xyz;
    return o;
}

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn hash2(p: vec2<u32>, seed: u32) -> f32 {
    return f32(pcg(p.x ^ pcg(p.y ^ pcg(seed)))) / 4294967295.0;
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
    let c = textureSampleLevel(tex, samp, uv, card.p0.y);
    var a = c.a * card.p0.x;
    if (card.flags.x > 0.5) {
        // the half-resolution matte, upsampled by the linear sampler (01 §15)
        a = a * textureSampleLevel(matte, samp, in.uv, 0.0).r;
    }
    // shadow pass: the card's alpha, dark, projected along the light (01 §5)
    if (card.p0.w > 0.5) {
        return vec4(0.0, 0.0, 0.0, a * 0.55);
    }
    // inputs: straight linear (images, uploaded as sRGB textures) or premultiplied sRGB (Vello)
    var rgb = c.rgb;
    if (card.p0.z > 0.5) {
        rgb = select(to_linear(c.rgb / max(c.a, 1e-5)), vec3(0.0), c.a <= 0.0);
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
    rgb = rgb * (1.0 + card.misc.w);
    return vec4(rgb * a, a);
}
