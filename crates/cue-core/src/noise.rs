//! Seeded coherent noise (01 §6 wiggle, §4 drift, §8 boil). Every random-looking value in cue
//! comes from here, seeded by `hash(node_id, param)`: deterministic across runs and frame rates.

/// SplitMix64: a well-distributed hash of a 64-bit integer.
#[must_use]
pub fn mix(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

/// A uniform value in [-1, 1) for an integer lattice point.
#[must_use]
pub fn lattice(seed: u64, i: i64) -> f64 {
    let h = mix(seed ^ mix(i as u64));
    // 53 high bits → [0,1)
    let u = (h >> 11) as f64 / (1u64 << 53) as f64;
    u * 2.0 - 1.0
}

fn smooth(t: f64) -> f64 {
    // quintic fade: C2-continuous, so derived velocities are smooth
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

/// 1D value noise in [-1, 1], C2-continuous.
#[must_use]
pub fn noise1(seed: u64, x: f64) -> f64 {
    let i = x.floor();
    let f = x - i;
    let i = i as i64;
    let a = lattice(seed, i);
    let b = lattice(seed, i + 1);
    a + (b - a) * smooth(f)
}

/// Fractal (fBm) 1D noise, normalised to [-1, 1].
#[must_use]
pub fn fbm1(seed: u64, x: f64, octaves: u32) -> f64 {
    let mut sum = 0.0;
    let mut amp = 1.0;
    let mut norm = 0.0;
    let mut freq = 1.0;
    for o in 0..octaves.max(1) {
        sum += amp * noise1(mix(seed.wrapping_add(u64::from(o))), x * freq);
        norm += amp;
        amp *= 0.5;
        freq *= 2.0;
    }
    sum / norm
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_bounded_continuous() {
        for i in 0..2000 {
            let x = f64::from(i) * 0.0137;
            let v = fbm1(42, x, 3);
            assert!((-1.0..=1.0).contains(&v));
            assert_eq!(v.to_bits(), fbm1(42, x, 3).to_bits());
            let dv = (fbm1(42, x + 1e-6, 3) - v).abs();
            assert!(dv < 1e-4, "continuous at {x}");
        }
        assert_ne!(noise1(1, 0.5).to_bits(), noise1(2, 0.5).to_bits());
    }
}
