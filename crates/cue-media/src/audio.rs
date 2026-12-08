//! The audio foundation (01 §11): sample-accurate lanes at 48 kHz, music ducked under voice
//! (side-chain, −9 dB, 120 ms attack, 400 ms release by default), integrated loudness per
//! ITU-R BS.1770 (K-weighting + gating), loudness normalisation to −14 LUFS and a true-peak
//! limiter at −1 dBTP. The sfx lane is reserved for v1.5 and has no content path here.

/// Sample rate of every lane.
pub const RATE: u32 = 48_000;

/// Mixer settings (template `[audio]`, defaults from 01 §11).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MixSettings {
    pub duck_db: f64,
    pub attack_ms: f64,
    pub release_ms: f64,
    pub target_lufs: f64,
    pub true_peak_db: f64,
}

impl Default for MixSettings {
    fn default() -> Self {
        Self { duck_db: -9.0, attack_ms: 120.0, release_ms: 400.0, target_lufs: -14.0, true_peak_db: -1.0 }
    }
}

/// Stereo interleaved f32 at 48 kHz.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Stereo {
    pub s: Vec<f32>,
}

impl Stereo {
    #[must_use]
    pub fn frames(&self) -> usize {
        self.s.len() / 2
    }
}

#[must_use]
pub fn db_to_gain(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// A biquad in direct form I (f64 state for stability).
#[derive(Debug, Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    x: [f64; 2],
    y: [f64; 2],
}

impl Biquad {
    fn run(&mut self, x0: f64) -> f64 {
        let y0 = self.b[0] * x0 + self.b[1] * self.x[0] + self.b[2] * self.x[1]
            - self.a[0] * self.y[0]
            - self.a[1] * self.y[1];
        self.x = [x0, self.x[0]];
        self.y = [y0, self.y[0]];
        y0
    }
}

/// The two BS.1770 K-weighting stages at 48 kHz (coefficients from the recommendation).
fn k_weighting() -> [Biquad; 2] {
    [
        Biquad {
            b: [1.535_124_859_586_97, -2.691_696_189_406_38, 1.198_392_810_852_85],
            a: [-1.690_659_293_182_41, 0.732_480_774_215_85],
            x: [0.0; 2],
            y: [0.0; 2],
        },
        Biquad { b: [1.0, -2.0, 1.0], a: [-1.990_047_454_833_98, 0.990_072_250_366_21], x: [0.0; 2], y: [0.0; 2] },
    ]
}

/// Integrated loudness (LUFS) with the absolute (−70) and relative (−10 LU) gates.
#[must_use]
pub fn integrated_lufs(a: &Stereo) -> f64 {
    let n = a.frames();
    if n == 0 {
        return f64::NEG_INFINITY;
    }
    let mut kw = [k_weighting(), k_weighting()];
    let mut sq: Vec<f64> = Vec::with_capacity(n);
    for i in 0..n {
        let mut e = 0.0;
        for (ch, filters) in kw.iter_mut().enumerate() {
            let mut v = f64::from(a.s[i * 2 + ch]);
            for f in filters.iter_mut() {
                v = f.run(v);
            }
            e += v * v;
        }
        sq.push(e);
    }
    // 400 ms blocks with 75% overlap
    let block = (RATE as usize * 400) / 1000;
    let hop = block / 4;
    let mut blocks = Vec::new();
    let mut start = 0;
    while start + block <= n {
        let m: f64 = sq[start..start + block].iter().sum::<f64>() / block as f64;
        blocks.push(m);
        start += hop;
    }
    if blocks.is_empty() {
        let m: f64 = sq.iter().sum::<f64>() / n as f64;
        blocks.push(m);
    }
    let lufs = |m: f64| -0.691 + 10.0 * m.max(1e-20).log10();
    let abs: Vec<f64> = blocks.into_iter().filter(|m| lufs(*m) > -70.0).collect();
    if abs.is_empty() {
        return f64::NEG_INFINITY;
    }
    let mean = abs.iter().sum::<f64>() / abs.len() as f64;
    let rel_gate = lufs(mean) - 10.0;
    let rel: Vec<f64> = abs.into_iter().filter(|m| lufs(*m) > rel_gate).collect();
    if rel.is_empty() {
        return lufs(mean);
    }
    lufs(rel.iter().sum::<f64>() / rel.len() as f64)
}

/// True peak (dBTP) by 4× oversampling with a windowed-sinc interpolator.
#[must_use]
pub fn true_peak_db(a: &Stereo) -> f64 {
    const TAPS: usize = 12;
    let mut peak = 0.0f64;
    for ch in 0..2 {
        let x: Vec<f64> = a.s.iter().skip(ch).step_by(2).map(|v| f64::from(*v)).collect();
        for i in 0..x.len() {
            peak = peak.max(x[i].abs());
            for phase in 1..4 {
                let frac = f64::from(phase) / 4.0;
                let mut acc = 0.0;
                for k in 0..TAPS {
                    let idx = i as isize + k as isize - (TAPS as isize / 2 - 1);
                    if idx < 0 || idx as usize >= x.len() {
                        continue;
                    }
                    let tpos = k as f64 - (TAPS as f64 / 2.0 - 1.0) - frac;
                    let sinc = if tpos.abs() < 1e-12 {
                        1.0
                    } else {
                        (std::f64::consts::PI * tpos).sin() / (std::f64::consts::PI * tpos)
                    };
                    let w = 0.5 + 0.5 * (std::f64::consts::PI * tpos / (TAPS as f64 / 2.0)).cos();
                    acc += x[idx as usize] * sinc * w;
                }
                peak = peak.max(acc.abs());
            }
        }
    }
    20.0 * peak.max(1e-12).log10()
}

/// Mix voice and music with side-chain ducking. Returns the mix and the gain applied to music
/// per frame (for the critic's audio check, 09 §2 `F_AUDIO`).
#[must_use]
pub fn mix(voice: &Stereo, music: &Stereo, music_gain_db: f64, set: &MixSettings) -> (Stereo, Vec<f32>) {
    let n = voice.frames().max(music.frames());
    let mut out = Stereo { s: vec![0.0; n * 2] };
    let mut env = 0.0f64;
    let att = (-1.0 / (set.attack_ms / 1000.0 * f64::from(RATE))).exp();
    let rel = (-1.0 / (set.release_ms / 1000.0 * f64::from(RATE))).exp();
    let duck = db_to_gain(set.duck_db);
    let base = db_to_gain(music_gain_db);
    let mut gains = Vec::with_capacity(n);
    // voice presence: a smoothed envelope compared to −45 dBFS speech threshold
    let thresh = db_to_gain(-45.0);
    let mut vsm = 0.0f64;
    let vc = (-1.0 / (0.010 * f64::from(RATE))).exp();
    for i in 0..n {
        let vl = voice.s.get(i * 2).copied().unwrap_or(0.0);
        let vr = voice.s.get(i * 2 + 1).copied().unwrap_or(0.0);
        let lvl = f64::from(vl.abs().max(vr.abs()));
        vsm = lvl.max(vsm * vc);
        let target = if vsm > thresh { 1.0 } else { 0.0 };
        let c = if target > env { att } else { rel };
        env = target + (env - target) * c;
        let g = base * (1.0 + (duck - 1.0) * env);
        gains.push(g as f32);
        let ml = music.s.get(i * 2).copied().unwrap_or(0.0);
        let mr = music.s.get(i * 2 + 1).copied().unwrap_or(0.0);
        out.s[i * 2] = vl + (f64::from(ml) * g) as f32;
        out.s[i * 2 + 1] = vr + (f64::from(mr) * g) as f32;
    }
    (out, gains)
}

/// Normalise to the target loudness, then a look-ahead true-peak limiter at the ceiling.
#[must_use]
pub fn master(mut a: Stereo, set: &MixSettings) -> Stereo {
    let l = integrated_lufs(&a);
    if l.is_finite() {
        let g = db_to_gain(set.target_lufs - l) as f32;
        for v in &mut a.s {
            *v *= g;
        }
    }
    // limiter: per-frame gain from a 1.5 ms look-ahead peak, 50 ms release, with a 0.3 dB margin
    // for inter-sample peaks
    let ceiling = db_to_gain(set.true_peak_db - 0.3);
    let n = a.frames();
    let la = (RATE as usize * 15) / 10_000;
    let mut need = vec![1.0f64; n];
    for i in 0..n {
        let p = f64::from(a.s[i * 2].abs().max(a.s[i * 2 + 1].abs()));
        if p > ceiling {
            let g = ceiling / p;
            for need_j in need.iter_mut().take((i + 1).min(n)).skip(i.saturating_sub(la)) {
                *need_j = need_j.min(g);
            }
        }
    }
    let rel = (-1.0 / (0.050 * f64::from(RATE))).exp();
    let mut g = 1.0f64;
    for (i, &want) in need.iter().enumerate() {
        g = if want < g { want } else { want + (g - want) * rel };
        a.s[i * 2] = (f64::from(a.s[i * 2]) * g) as f32;
        a.s[i * 2 + 1] = (f64::from(a.s[i * 2 + 1]) * g) as f32;
    }
    a
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f64, db: f64, secs: f64, gate: impl Fn(f64) -> bool) -> Stereo {
        let n = (secs * f64::from(RATE)) as usize;
        let a = db_to_gain(db);
        let mut s = Vec::with_capacity(n * 2);
        for i in 0..n {
            let t = i as f64 / f64::from(RATE);
            let v = if gate(t) { (a * (std::f64::consts::TAU * freq * t).sin()) as f32 } else { 0.0 };
            s.push(v);
            s.push(v);
        }
        Stereo { s }
    }

    #[test]
    fn k_weighted_reference_tone() {
        // a 1 kHz stereo sine at −20 dBFS reads ≈ −20 LUFS (stereo sums two channels: ≈ −20+3−3)
        let l = integrated_lufs(&tone(1000.0, -20.0, 5.0, |_| true));
        assert!((l - (-20.0)).abs() < 0.6, "{l}");
    }

    #[test]
    fn music_ducks_under_voice() {
        let voice = tone(220.0, -12.0, 4.0, |t| (1.0..3.0).contains(&t));
        let music = tone(440.0, -18.0, 4.0, |_| true);
        let (_, gains) = mix(&voice, &music, 0.0, &MixSettings::default());
        let at = |s: f64| 20.0 * f64::from(gains[(s * f64::from(RATE)) as usize]).log10();
        assert!(at(0.5) > -0.5, "no duck before speech");
        assert!((at(2.5) - (-9.0)).abs() < 0.5, "−9 dB under speech: {}", at(2.5));
        assert!(at(3.9) > -3.0, "released after speech");
    }

    #[test]
    fn master_hits_loudness_and_true_peak() {
        let loud = tone(997.0, -1.0, 6.0, |_| true);
        let m = master(loud, &MixSettings::default());
        let l = integrated_lufs(&m);
        assert!(l <= -13.4, "{l}");
        assert!(true_peak_db(&m) <= -1.0 + 0.05, "{}", true_peak_db(&m));
        let quiet = tone(997.0, -40.0, 6.0, |_| true);
        let m = master(quiet, &MixSettings::default());
        assert!((integrated_lufs(&m) - (-14.0)).abs() < 0.6, "{}", integrated_lufs(&m));
    }
}
