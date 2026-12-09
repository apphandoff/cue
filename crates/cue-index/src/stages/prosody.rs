//! Stage 4 (02 §2): prosody on the 16 kHz mono audio, 10 ms frames: pitch (YIN), RMS energy,
//! spectral flux, voicing; then pauses and breaths.
//!
//! Breaths are classified by DSP rather than a learned classifier: inside a pause (unvoiced,
//! below the speech level, ≥ 120 ms), an audible inhale is a stretch whose energy rises clearly
//! above the room's noise floor while staying unvoiced and spectrally flat (broadband noise),
//! 150–800 ms long. That is the signature a breath has on a lavalier or a phone; silence stays
//! a `pause`.

use async_trait::async_trait;
use cue_contracts::index::StageId;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};

use super::probe::audio16;
use super::{check, store};
use crate::dsp::{Spectra, yin};
use crate::store::{Breath, ProsodyFrame, Store};

const SR: f64 = 16_000.0;
const HOP: usize = 160;

/// RMS in dBFS.
fn db(x: f64) -> f64 {
    20.0 * x.max(1e-9).log10()
}

/// Per-frame spectral shape for the breath classifier: flatness (geometric / arithmetic mean)
/// and centroid in Hz.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shape {
    pub flatness: f32,
    pub centroid: f32,
}

/// The prosody of a 16 kHz mono signal: one frame per 10 ms, plus each frame's spectral shape.
#[must_use]
pub fn analyse(x: &[f32]) -> (Vec<ProsodyFrame>, Vec<Shape>) {
    let n = x.len().div_ceil(HOP);
    let spectra = Spectra::new(512);
    let mut prev: Option<Vec<f32>> = None;
    let mut frames = Vec::with_capacity(n);
    let mut flatness = Vec::with_capacity(n);
    let get = |i: isize| -> f32 { if i >= 0 && (i as usize) < x.len() { x[i as usize] } else { 0.0 } };
    for t in 0..n {
        let c = (t * HOP) as isize;
        // energy over 25 ms centred on the frame
        let mut e = 0.0f64;
        for i in -200..200 {
            e += f64::from(get(c + i)).powi(2);
        }
        let rms = (e / 400.0).sqrt();
        // pitch over 40 ms (two 20 ms halves for YIN)
        let win: Vec<f32> = (-320..320).map(|i| get(c + i)).collect();
        let p = yin(&win, SR, 60.0, 500.0, 0.15);
        let voiced = p.is_some_and(|(_, ap)| ap < 0.2) && db(rms) > -55.0;
        let f0 = if voiced { p.map_or(0.0, |(f, _)| f) } else { 0.0 };
        // spectral flux on log magnitudes, and flatness (geometric / arithmetic mean)
        let mag = spectra.magnitudes(x, c - 256);
        let flux = prev.as_ref().map_or(0.0, |pm| {
            mag.iter().zip(pm).map(|(a, b)| (f64::from(*a).ln_1p() - f64::from(*b).ln_1p()).max(0.0)).sum::<f64>()
                / mag.len() as f64
        });
        let band = &mag[8..mag.len() - 1];
        let am = band.iter().map(|v| f64::from(*v) + 1e-12).sum::<f64>() / band.len() as f64;
        let gm = (band.iter().map(|v| (f64::from(*v) + 1e-12).ln()).sum::<f64>() / band.len() as f64).exp();
        let (mut num, mut den) = (0.0f64, 0.0f64);
        for (k, v) in mag.iter().enumerate().skip(1) {
            let p = f64::from(*v).powi(2);
            num += p * k as f64 * SR / 512.0;
            den += p;
        }
        let centroid = if den > 0.0 { num / den } else { 0.0 };
        flatness.push(Shape { flatness: (gm / am) as f32, centroid: centroid as f32 });
        prev = Some(mag);
        frames.push(ProsodyFrame { f0: f0 as f32, rms: rms as f32, flux: flux as f32, voiced });
    }
    (frames, flatness)
}

/// The room noise floor (10th percentile of frame energy, dBFS) and the speech level (median
/// of voiced frames).
#[must_use]
pub fn levels(frames: &[ProsodyFrame]) -> (f64, f64) {
    let mut all: Vec<f64> = frames.iter().map(|f| db(f64::from(f.rms))).collect();
    all.sort_by(f64::total_cmp);
    let floor = all.get(all.len() / 10).copied().unwrap_or(-90.0);
    let mut v: Vec<f64> = frames.iter().filter(|f| f.voiced).map(|f| db(f64::from(f.rms))).collect();
    v.sort_by(f64::total_cmp);
    let speech = v.get(v.len() / 2).copied().unwrap_or(floor + 30.0);
    (floor, speech)
}

/// Pauses and breaths.
#[must_use]
pub fn pauses_and_breaths(frames: &[ProsodyFrame], shape: &[Shape]) -> Vec<Breath> {
    let (floor, speech) = levels(frames);
    // a frame is "not speech" when unvoiced and 15 dB under the speech level (an audible
    // inhale sits ~20–30 dB under speech, so it is part of the pause it lives in)
    let quiet_db = (speech - 15.0).max(floor + 6.0);
    let quiet: Vec<bool> = frames.iter().map(|f| !f.voiced && db(f64::from(f.rms)) < quiet_db).collect();
    let mut out = Vec::new();
    let mut t = 0;
    while t < quiet.len() {
        if !quiet[t] {
            t += 1;
            continue;
        }
        let s = t;
        while t < quiet.len() && quiet[t] {
            t += 1;
        }
        let len = t - s;
        if len < 12 {
            continue; // shorter than 120 ms: a stop consonant, not a pause
        }
        // a breath inside the pause: energy ≥ 8 dB over the floor, unvoiced, a flat spectrum
        // whose centroid is under 4.5 kHz (a sibilant `s` sits at 5–7 kHz)
        let breathy: Vec<bool> = (s..t)
            .map(|i| {
                db(f64::from(frames[i].rms)) > floor + 8.0
                    && shape.get(i).is_some_and(|f| f.flatness > 0.25 && f.centroid < 4_500.0)
            })
            .collect();
        let mut best: Option<(usize, usize)> = None;
        let mut i = 0;
        while i < breathy.len() {
            if breathy[i] {
                let a = i;
                while i < breathy.len() && breathy[i] {
                    i += 1;
                }
                if best.is_none_or(|(x, y)| i - a > y - x) {
                    best = Some((a, i));
                }
            } else {
                i += 1;
            }
        }
        let sec = |f: usize| f as f64 * HOP as f64 / SR;
        match best {
            Some((a, b)) if (15..=80).contains(&(b - a)) => {
                if a > 0 {
                    out.push(Breath { start: sec(s), end: sec(s + a), kind: "pause".into() });
                }
                out.push(Breath { start: sec(s + a), end: sec(s + b), kind: "breath".into() });
                if s + b < t {
                    out.push(Breath { start: sec(s + b), end: sec(t), kind: "pause".into() });
                }
            }
            _ => out.push(Breath { start: sec(s), end: sec(t), kind: "pause".into() }),
        }
    }
    out
}

#[derive(Debug, Default)]
pub struct Prosody;

#[async_trait]
impl IndexStage for Prosody {
    fn id(&self) -> StageId {
        StageId::Prosody
    }

    fn models(&self) -> &[&'static str] {
        &[]
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::Prosody))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let x = audio16(&st)?;
        progress.progress(StageId::Prosody, 5.0);
        let (frames, flat) = analyse(&x);
        check(progress)?;
        let breaths = pauses_and_breaths(&frames, &flat);
        let (floor, speech) = levels(&frames);
        progress.progress(StageId::Prosody, 90.0);
        st.commit_stage(StageId::Prosody, |tx| {
            Store::put_prosody(tx, &frames, &breaths)?;
            Store::set_meta(tx, "noise_floor_db", &format!("{floor:.2}"))?;
            Store::set_meta(tx, "speech_level_db", &format!("{speech:.2}"))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A vowel (voiced, 150 Hz harmonics) – silence – breath noise – silence – vowel.
    fn utterance() -> Vec<f32> {
        let mut x = Vec::new();
        let mut seed = 0x9e37_79b9_u32;
        let mut noise = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            (seed as f64 / u32::MAX as f64) * 2.0 - 1.0
        };
        let vowel = |x: &mut Vec<f32>, secs: f64| {
            for i in 0..(secs * SR) as usize {
                let t = i as f64 / SR;
                let v: f64 = (1..8).map(|h| (2.0 * std::f64::consts::PI * 150.0 * h as f64 * t).sin() / h as f64).sum();
                x.push((0.2 * v) as f32);
            }
        };
        vowel(&mut x, 0.8);
        for _ in 0..(0.15 * SR) as usize {
            x.push((0.0005 * noise()) as f32);
        }
        for _ in 0..(0.35 * SR) as usize {
            x.push((0.03 * noise()) as f32);
        }
        for _ in 0..(0.15 * SR) as usize {
            x.push((0.0005 * noise()) as f32);
        }
        vowel(&mut x, 0.8);
        x
    }

    #[test]
    fn pitch_voicing_pause_and_breath() {
        let x = utterance();
        let (frames, flat) = analyse(&x);
        let mid = &frames[40];
        assert!(mid.voiced && (mid.f0 - 150.0).abs() < 2.0, "{mid:?}");
        let b = pauses_and_breaths(&frames, &flat);
        let breath = b.iter().find(|b| b.kind == "breath").unwrap_or_else(|| panic!("a breath in {b:?}"));
        assert!((breath.start - 0.95).abs() < 0.06 && (breath.end - 1.30).abs() < 0.06, "{breath:?}");
        assert!(b.iter().filter(|b| b.kind == "pause").count() >= 1);
    }
}
