//! The Color & Texture Lab: graded `.cube` LUTs and grey-scale PNGs (torn-paper masks, gobo
//! light patterns, paper / grain / halftone / riso textures). Every pixel is a pure function of
//! the spec and its seed.
//!
//! A grey PNG is both an alpha and a reveal order when a layer uses it as `mask="map"`: black
//! never shows, and `mask-amount` uncovers from white down, so a gradient map wipes and a
//! hard map cuts.

use cue_contracts::craft::{GoboPattern, GoboSpec, LutSpec, TexturePattern, TornSide, TextureSpec, TornSpec};
use cue_core::lut::Lut3d;
use cue_core::noise::{fbm1, mix, noise1};
use image::GrayImage;

// ── colour ───────────────────────────────────────────────────────────────────────────────────

fn to_lin(c: f64) -> f64 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn to_srgb(c: f64) -> f64 {
    let c = c.max(0.0);
    if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

fn luma(c: [f64; 3]) -> f64 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

fn or1(v: f64) -> f64 {
    if v == 0.0 { 1.0 } else { v }
}

/// One colour through the grade (sRGB-encoded in and out).
#[must_use]
pub fn grade(s: &LutSpec, c: [f64; 3]) -> [f64; 3] {
    let mut v = c.map(to_lin);
    // exposure
    let e = 2f64.powf(s.exposure.clamp(-6.0, 6.0));
    v = v.map(|x| x * e);
    // white balance: warm lifts red and drops blue; tint trades green for magenta
    let (t, ti) = (s.temperature.clamp(-1.0, 1.0), s.tint.clamp(-1.0, 1.0));
    v = [v[0] * (1.0 + 0.35 * t), v[1] * (1.0 - 0.25 * ti), v[2] * (1.0 - 0.35 * t)];
    // contrast: an S about the encoded mid grey, bounded (never clips, keeps black and white)
    let k = (1.0 + s.contrast.clamp(-0.9, 1.0)).max(0.1);
    if (k - 1.0).abs() > 1e-9 {
        v = v.map(|x| {
            let e = to_srgb(x).clamp(0.0, 1.0);
            let (a, b) = (e.powf(k), (1.0 - e).powf(k));
            to_lin(a / (a + b).max(1e-12))
        });
    }
    // lift / gamma / gain on the encoded value (the colourist's wheels)
    for (ch, c) in v.iter_mut().enumerate() {
        let x = to_srgb(*c).min(4.0);
        let x = or1(s.gain[ch]) * x + s.lift[ch].clamp(-0.5, 0.5) * (1.0 - x.min(1.0));
        let x = x.max(0.0).powf(1.0 / or1(s.gamma[ch]).clamp(0.1, 10.0));
        *c = to_lin(x);
    }
    // split tone: the darks lean to one colour, the lights to another
    if s.split > 0.0 {
        let l = to_srgb(luma(v)).clamp(0.0, 1.0);
        for (tone, w) in [(s.shadows, (1.0 - l).powi(2)), (s.highlights, l * l)] {
            let tl = luma(tone);
            if tl > 1e-4 {
                let k = s.split.clamp(0.0, 1.0) * w;
                for ch in 0..3 {
                    v[ch] *= 1.0 + k * (tone[ch] / tl - 1.0);
                }
            }
        }
    }
    // saturation about luma
    let l = luma(v);
    v = v.map(|x| l + (x - l) * s.saturation.clamp(0.0, 3.0));
    // duotone: luma onto two inks
    if let Some([dark, light]) = s.duotone {
        let le = to_srgb(luma(v)).clamp(0.0, 1.0);
        let m = s.duotone_mix.clamp(0.0, 1.0);
        for ch in 0..3 {
            let ink = dark[ch] + (light[ch] - dark[ch]) * le;
            v[ch] += (ink - v[ch]) * m;
        }
    }
    // film shoulder: highlights roll into white instead of clipping
    if s.film {
        v = v.map(|x| if x > 0.6 { 0.6 + 0.4 * (1.0 - (-(x - 0.6) / 0.4).exp()) } else { x });
    }
    v.map(|x| to_srgb(x.clamp(0.0, 1.0)))
}

/// The grade baked into a 3D LUT.
#[must_use]
pub fn lut(s: &LutSpec) -> Lut3d {
    let n = match s.size {
        0 => 33,
        x => x.clamp(2, 65),
    };
    let mut l = Lut3d::identity(n);
    for v in &mut l.data {
        let g = grade(s, [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]);
        *v = [g[0] as f32, g[1] as f32, g[2] as f32];
    }
    l
}

// ── noise in 2D ──────────────────────────────────────────────────────────────────────────────

fn hash2(seed: u64, x: i64, y: i64) -> f64 {
    let h = mix(seed ^ mix((x as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (y as u64).rotate_left(29)));
    (h >> 11) as f64 / (1u64 << 53) as f64
}

fn fade(t: f64) -> f64 {
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

/// Value noise in 0..1; `period` > 0 wraps the lattice so the field tiles.
fn vnoise(seed: u64, x: f64, y: f64, period: [i64; 2]) -> f64 {
    let (xi, yi) = (x.floor(), y.floor());
    let (fx, fy) = (fade(x - xi), fade(y - yi));
    let (xi, yi) = (xi as i64, yi as i64);
    let w = |v: i64, p: i64| if p > 0 { v.rem_euclid(p) } else { v };
    let at = |dx: i64, dy: i64| hash2(seed, w(xi + dx, period[0]), w(yi + dy, period[1]));
    let a = at(0, 0) + (at(1, 0) - at(0, 0)) * fx;
    let b = at(0, 1) + (at(1, 1) - at(0, 1)) * fx;
    a + (b - a) * fy
}

/// Fractal value noise in 0..1 (tiles when `period` is set: each octave doubles it).
fn fbm(seed: u64, x: f64, y: f64, octaves: u32, period: [i64; 2]) -> f64 {
    let (mut sum, mut amp, mut norm, mut f) = (0.0, 1.0, 0.0, 1.0);
    for o in 0..octaves.max(1) {
        let p = [period[0] * f as i64, period[1] * f as i64];
        sum += amp * vnoise(mix(seed.wrapping_add(u64::from(o))), x * f, y * f, p);
        norm += amp;
        amp *= 0.5;
        f *= 2.0;
    }
    sum / norm
}

fn smoothstep(a: f64, b: f64, x: f64) -> f64 {
    let t = ((x - a) / (b - a)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn grey(size: [u32; 2], f: impl Fn(f64, f64) -> f64) -> GrayImage {
    let [w, h] = [size[0].clamp(16, 8192), size[1].clamp(16, 8192)];
    GrayImage::from_fn(w, h, |x, y| image::Luma([(f(f64::from(x) + 0.5, f64::from(y) + 0.5).clamp(0.0, 1.0) * 255.0).round() as u8]))
}

// ── torn paper ───────────────────────────────────────────────────────────────────────────────

/// A torn-paper mask: white paper, one ripped side, a fibrous lip of loose fibres past the tear.
#[must_use]
pub fn torn(s: &TornSpec) -> GrayImage {
    let [w, h] = [f64::from(s.size[0].clamp(16, 8192)), f64::from(s.size[1].clamp(16, 8192))];
    // (along, depth) extents for the torn side
    let (len, deep) = match s.side {
        TornSide::Top | TornSide::Bottom => (w, h),
        TornSide::Left | TornSide::Right => (h, w),
    };
    let d = s.depth.clamp(0.01, 0.3) * deep;
    let seed = mix(u64::from(s.seed) ^ 0x7042);
    let fibre = (d * 0.35).max(3.0);
    grey(s.size, |x, y| {
        let (u, v) = match s.side {
            TornSide::Top => (x, y),
            TornSide::Bottom => (x, h - y),
            TornSide::Left => (y, x),
            TornSide::Right => (y, w - x),
        };
        // the tear line: a slow wander, mid-scale rips and fine teeth
        let a = u / len;
        let edge = d * (0.5 + 0.3 * fbm1(seed, a * 4.0, 4) + 0.12 * fbm1(seed ^ 3, a * 28.0, 3))
            + d * 0.05 * noise1(seed ^ 4, u / 9.0)
            + 1.4 * noise1(seed ^ 5, u / 2.2);
        let body = smoothstep(-0.8, 0.8, v - edge);
        // loose fibres beyond the tear: sparse, in clusters, each leaning its own way
        let gap = edge - v;
        if gap <= 0.0 || gap > fibre {
            return body;
        }
        let lean = 0.9 * noise1(seed ^ 11, u / 23.0);
        let cluster = vnoise(seed ^ 13, u / 26.0, 0.5, [0, 0]);
        let hair = vnoise(seed ^ 9, (u + gap * lean) / 1.3, gap / (fibre * 0.9), [0, 0]);
        let reach = 1.0 - gap / fibre;
        let k = 0.93 - 0.2 * cluster * reach;
        body.max(smoothstep(k, k + 0.03, hair) * reach.sqrt() * 0.95)
    })
}

// ── gobos ────────────────────────────────────────────────────────────────────────────────────

/// A gobo light pattern (white = lit). The penumbra widens down the frame, the way light thrown
/// through a window spreads with distance.
#[must_use]
pub fn gobo(s: &GoboSpec) -> GrayImage {
    let [w, h] = [f64::from(s.size[0].clamp(16, 8192)), f64::from(s.size[1].clamp(16, 8192))];
    let n = f64::from(s.count.clamp(1, 64));
    let pitch = w.min(h) / n;
    let (ca, sa) = (s.angle.to_radians().cos(), s.angle.to_radians().sin());
    let seed = mix(u64::from(s.seed) ^ 0x6060);
    let soft = s.softness.clamp(0.0, 1.0);
    // a band of width `open` (0..1 of the pitch) centred in each cell, edge softness `sw`
    let band = |p: f64, open: f64, sw: f64| {
        let c = (p / pitch).rem_euclid(1.0);
        let dist = (c - 0.5).abs();
        1.0 - smoothstep(open / 2.0 - sw, open / 2.0 + sw, dist)
    };
    grey(s.size, |x, y| {
        let (cx, cy) = (x - w / 2.0, y - h / 2.0);
        let (u, v) = (cx * ca + cy * sa, -cx * sa + cy * ca);
        let spread = 0.6 + 0.8 * y / h;
        let sw = (0.01 + 0.2 * soft) * spread;
        match s.pattern {
            GoboPattern::Blinds => band(v, 0.62, sw),
            GoboPattern::Window => band(u + pitch / 2.0, 0.9, sw * 0.5) * band(v + pitch / 2.0, 0.9, sw * 0.5),
            GoboPattern::Lattice => {
                let (a, b) = ((u + v) * std::f64::consts::FRAC_1_SQRT_2, (u - v) * std::f64::consts::FRAC_1_SQRT_2);
                band(a, 0.74, sw * 0.6) * band(b, 0.74, sw * 0.6)
            }
            GoboPattern::Leaves => {
                // canopy noise, gaps lit; the small gaps become round sun-flecks
                let f = fbm(seed, u / (pitch * 0.45), v / (pitch * 0.45), 5, [0, 0]);
                let fleck = fbm(seed ^ 1, u / (pitch * 0.12), v / (pitch * 0.12), 2, [0, 0]);
                let k = 0.63 - 0.1 * fleck;
                smoothstep(k - 0.02 - 0.1 * soft * spread, k + 0.02 + 0.1 * soft * spread, f)
            }
        }
    })
}

// ── textures ─────────────────────────────────────────────────────────────────────────────────

/// A tileable grey texture. Paper and grain are centred on mid grey (an overlay); a halftone is
/// a threshold screen (compare luma against it); riso is ink coverage (white = ink).
#[must_use]
pub fn texture(s: &TextureSpec) -> GrayImage {
    let [w, h] = [s.size[0].clamp(16, 8192), s.size[1].clamp(16, 8192)];
    let sc = s.scale.clamp(0.5, 256.0);
    let amt = s.amount.clamp(0.0, 1.0);
    let seed = mix(u64::from(s.seed) ^ 0x7e47);
    // a lattice period that divides the image so the field tiles
    let per = |cell: f64| -> ([i64; 2], [f64; 2]) {
        let nx = (f64::from(w) / cell).round().max(1.0);
        let ny = (f64::from(h) / cell).round().max(1.0);
        ([nx as i64, ny as i64], [nx / f64::from(w), ny / f64::from(h)])
    };
    match s.kind {
        TexturePattern::Paper => {
            let (pm, km) = per(sc * 10.0);
            let (pf, kf) = per(sc);
            grey(s.size, |x, y| {
                // cloudy formation (how the pulp settled), fine tooth, and a few long fibres
                let mottle = fbm(seed, x * km[0], y * km[1], 5, pm) - 0.5;
                let tooth = fbm(seed ^ 3, x * kf[0], y * kf[1], 2, pf) - 0.5;
                let f1 = vnoise(seed ^ 1, x * kf[0] / 8.0, y * kf[1] * 1.2, [pf[0] / 8, pf[1] * 6 / 5]);
                let f2 = vnoise(seed ^ 2, x * kf[0] * 1.2, y * kf[1] / 8.0, [pf[0] * 6 / 5, pf[1] / 8]);
                let fibre = smoothstep(0.78, 0.96, f1.max(f2));
                let speck = hash2(seed ^ 4, x as i64, y as i64) - 0.5;
                0.5 + amt * (0.7 * mottle + 0.45 * tooth + 0.1 * fibre + 0.08 * speck)
            })
        }
        TexturePattern::Grain => {
            let (p, k) = per(sc.max(1.0));
            grey(s.size, |x, y| {
                let a = vnoise(seed, x * k[0], y * k[1], p) - 0.5;
                let b = hash2(seed ^ 4, x as i64, y as i64) - 0.5;
                0.5 + amt * (0.9 * a + 0.6 * b)
            })
        }
        TexturePattern::Halftone | TexturePattern::Riso => {
            // a 45° dot screen whose cells divide the width
            let cells = (f64::from(w) / (sc.max(2.0) * std::f64::consts::SQRT_2)).round().max(1.0);
            let p = f64::from(w) / cells;
            let screen = move |x: f64, y: f64| {
                let (u, v) = ((x + y) / p, (x - y) / p);
                0.5 + 0.25 * ((u * std::f64::consts::TAU).cos() + (v * std::f64::consts::TAU).cos())
            };
            if s.kind == TexturePattern::Halftone {
                return grey(s.size, |x, y| 0.5 + (screen(x, y) - 0.5) * (0.4 + 0.6 * amt));
            }
            let (pm, km) = per(sc * 12.0);
            grey(s.size, |x, y| {
                // a flat tint printed through the screen, with blotchy ink starvation and voids
                let starve = fbm(seed, x * km[0], y * km[1], 3, pm);
                let level = 0.55 - amt * 0.35 * smoothstep(0.45, 0.75, starve);
                let dot = smoothstep(level - 0.08, level + 0.08, screen(x, y));
                let void = if hash2(seed ^ 6, x as i64 / 2, y as i64 / 2) < 0.03 * amt { 0.0 } else { 1.0 };
                dot * void
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cue_contracts::ids::Name;

    fn spec() -> LutSpec {
        serde_json::from_str(r#"{"name":"x"}"#).unwrap_or_else(|e| panic!("{e}"))
    }

    #[test]
    fn a_neutral_grade_is_the_identity() {
        let s = spec();
        for c in [[0.0, 0.0, 0.0], [1.0, 1.0, 1.0], [0.25, 0.5, 0.75], [0.9, 0.1, 0.4]] {
            let g = grade(&s, c);
            for k in 0..3 {
                assert!((g[k] - c[k]).abs() < 1e-6, "{c:?} → {g:?}");
            }
        }
        let warm = LutSpec { temperature: 0.5, ..spec() };
        let g = grade(&warm, [0.5, 0.5, 0.5]);
        assert!(g[0] > 0.5 && g[2] < 0.5);
        let mono = LutSpec { saturation: 0.0, ..spec() };
        let g = grade(&mono, [0.9, 0.2, 0.3]);
        assert!((g[0] - g[1]).abs() < 1e-9 && (g[1] - g[2]).abs() < 1e-9);
        let cube = lut(&LutSpec { size: 17, film: true, ..spec() }).to_cube("t");
        assert_eq!(cue_core::lut::parse_cube(&cube).map(|l| l.size), Ok(17));
    }

    #[test]
    fn textures_tile() {
        let t = texture(&TextureSpec {
            name: Name::parse("p").unwrap_or_else(|e| panic!("{e}")),
            kind: TexturePattern::Grain,
            scale: 4.0,
            amount: 1.0,
            size: [64, 64],
            seed: 3,
        });
        // the left and right columns continue each other: the mean jump across the seam is
        // like the jump between neighbours inside
        let jump = |a: u32, b: u32| (0..64).map(|y| (f64::from(t.get_pixel(a, y)[0]) - f64::from(t.get_pixel(b, y)[0])).abs()).sum::<f64>();
        assert!(jump(63, 0) < jump(31, 32) * 2.5 + 64.0 * 8.0);
    }
}
