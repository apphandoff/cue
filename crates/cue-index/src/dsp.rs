//! Audio DSP for the index: resampling, the Whisper log-mel front end, and the prosody
//! measurements (YIN pitch, RMS energy, spectral flux). Deterministic, f64 accumulation.

use std::sync::Arc;

use realfft::{RealFftPlanner, RealToComplex};

/// Stereo interleaved to mono.
#[must_use]
pub fn downmix(stereo: &[f32]) -> Vec<f32> {
    stereo.as_chunks::<2>().0.iter().map(|[l, r]| 0.5 * (l + r)).collect()
}

/// A windowed-sinc low-pass FIR (Blackman), `taps` odd, cutoff as a fraction of the sample rate.
fn lowpass(taps: usize, cutoff: f64) -> Vec<f64> {
    let m = (taps - 1) as f64;
    let mut h: Vec<f64> = (0..taps)
        .map(|i| {
            let x = i as f64 - m / 2.0;
            let sinc = if x == 0.0 {
                2.0 * cutoff
            } else {
                (2.0 * std::f64::consts::PI * cutoff * x).sin() / (std::f64::consts::PI * x)
            };
            let w = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / m).cos()
                + 0.08 * (4.0 * std::f64::consts::PI * i as f64 / m).cos();
            sinc * w
        })
        .collect();
    let s: f64 = h.iter().sum();
    for v in &mut h {
        *v /= s;
    }
    h
}

/// Decimate by an integer factor behind an anti-alias low-pass (48 kHz → 16 kHz: factor 3).
#[must_use]
pub fn decimate(x: &[f32], factor: usize) -> Vec<f32> {
    let h = lowpass(127, 0.45 / factor as f64);
    let half = h.len() / 2;
    (0..x.len().div_ceil(factor))
        .map(|o| {
            let c = o * factor;
            let mut acc = 0.0f64;
            for (k, hk) in h.iter().enumerate() {
                let i = c as isize + k as isize - half as isize;
                if i >= 0 && (i as usize) < x.len() {
                    acc += hk * f64::from(x[i as usize]);
                }
            }
            acc as f32
        })
        .collect()
}

/// Hz to mel on the Slaney scale (librosa's default, which Whisper uses).
fn hz_to_mel(f: f64) -> f64 {
    let (f_sp, min_log_hz) = (200.0 / 3.0, 1000.0);
    let min_log_mel = min_log_hz / f_sp;
    let logstep = (6.4f64).ln() / 27.0;
    if f >= min_log_hz { min_log_mel + (f / min_log_hz).ln() / logstep } else { f / f_sp }
}

fn mel_to_hz(m: f64) -> f64 {
    let (f_sp, min_log_hz) = (200.0 / 3.0, 1000.0);
    let min_log_mel = min_log_hz / f_sp;
    let logstep = (6.4f64).ln() / 27.0;
    if m >= min_log_mel { min_log_hz * (logstep * (m - min_log_mel)).exp() } else { f_sp * m }
}

/// `librosa.filters.mel(sr, n_fft, n_mels)` with Slaney area normalisation.
#[must_use]
pub fn mel_filters(sr: f64, n_fft: usize, n_mels: usize) -> Vec<Vec<f32>> {
    let bins = n_fft / 2 + 1;
    let fft_freqs: Vec<f64> = (0..bins).map(|i| i as f64 * sr / n_fft as f64).collect();
    let (lo, hi) = (hz_to_mel(0.0), hz_to_mel(sr / 2.0));
    let mel_pts: Vec<f64> =
        (0..n_mels + 2).map(|i| mel_to_hz(lo + (hi - lo) * i as f64 / (n_mels + 1) as f64)).collect();
    (0..n_mels)
        .map(|m| {
            let (l, c, r) = (mel_pts[m], mel_pts[m + 1], mel_pts[m + 2]);
            let enorm = 2.0 / (r - l);
            fft_freqs
                .iter()
                .map(|&f| {
                    let w = ((f - l) / (c - l)).min((r - f) / (r - c)).max(0.0);
                    (w * enorm) as f32
                })
                .collect()
        })
        .collect()
}

/// The Whisper front end: 16 kHz mono → `n_mels × 3000` log-mel (one 30 s window, zero-padded),
/// exactly as `WhisperFeatureExtractor` computes it (n_fft 400, hop 160, Hann, centred with
/// reflect padding, log10 clamped to 8 below the max, scaled `(x + 4) / 4`).
pub struct LogMel {
    n_mels: usize,
    filters: Vec<Vec<f32>>,
    window: Vec<f32>,
    fft: Arc<dyn RealToComplex<f32>>,
}

impl LogMel {
    pub const N_FFT: usize = 400;
    pub const HOP: usize = 160;
    pub const SAMPLES: usize = 480_000;
    pub const FRAMES: usize = 3000;

    #[must_use]
    pub fn new(n_mels: usize) -> LogMel {
        let window = (0..Self::N_FFT)
            .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / Self::N_FFT as f64).cos()) as f32)
            .collect();
        LogMel {
            n_mels,
            filters: mel_filters(16_000.0, Self::N_FFT, n_mels),
            window,
            fft: RealFftPlanner::<f32>::new().plan_fft_forward(Self::N_FFT),
        }
    }

    /// Row-major `[n_mels][3000]`.
    #[must_use]
    pub fn compute(&self, audio: &[f32]) -> Vec<f32> {
        let mut x = vec![0.0f32; Self::SAMPLES];
        let n = audio.len().min(Self::SAMPLES);
        x[..n].copy_from_slice(&audio[..n]);
        // centre: reflect-pad n_fft/2 on both sides
        let pad = Self::N_FFT / 2;
        let mut p = Vec::with_capacity(x.len() + 2 * pad);
        p.extend((1..=pad).rev().map(|i| x[i]));
        p.extend_from_slice(&x);
        p.extend((0..pad).map(|i| x[x.len() - 2 - i]));
        let bins = Self::N_FFT / 2 + 1;
        let mut power = vec![0.0f32; bins * Self::FRAMES];
        let mut buf = self.fft.make_input_vec();
        let mut spec = self.fft.make_output_vec();
        for t in 0..Self::FRAMES {
            let s = t * Self::HOP;
            for (i, b) in buf.iter_mut().enumerate() {
                *b = p[s + i] * self.window[i];
            }
            if self.fft.process(&mut buf, &mut spec).is_err() {
                continue;
            }
            for (k, c) in spec.iter().enumerate() {
                power[k * Self::FRAMES + t] = c.norm_sqr();
            }
        }
        let mut mel = vec![0.0f32; self.n_mels * Self::FRAMES];
        for (m, f) in self.filters.iter().enumerate() {
            for t in 0..Self::FRAMES {
                let mut acc = 0.0f64;
                for (k, w) in f.iter().enumerate() {
                    if *w != 0.0 {
                        acc += f64::from(*w) * f64::from(power[k * Self::FRAMES + t]);
                    }
                }
                mel[m * Self::FRAMES + t] = (acc.max(1e-10)).log10() as f32;
            }
        }
        let max = mel.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        for v in &mut mel {
            *v = ((*v).max(max - 8.0) + 4.0) / 4.0;
        }
        mel
    }
}

/// YIN fundamental frequency (de Cheveigné & Kawahara 2002) of one frame; `None` when unvoiced.
/// Returns `(f0, aperiodicity)`.
#[must_use]
pub fn yin(frame: &[f32], sr: f64, fmin: f64, fmax: f64, threshold: f64) -> Option<(f64, f64)> {
    let w = frame.len() / 2;
    let tau_min = (sr / fmax).floor() as usize;
    let tau_max = ((sr / fmin).ceil() as usize).min(w - 1);
    if tau_min < 2 || tau_max <= tau_min {
        return None;
    }
    let mut d = vec![0.0f64; tau_max + 1];
    for (tau, dv) in d.iter_mut().enumerate().skip(1) {
        let mut acc = 0.0;
        for j in 0..w {
            let diff = f64::from(frame[j]) - f64::from(frame[j + tau]);
            acc += diff * diff;
        }
        *dv = acc;
    }
    // cumulative mean normalised difference
    let mut cmnd = vec![1.0f64; tau_max + 1];
    let mut run = 0.0;
    for tau in 1..=tau_max {
        run += d[tau];
        cmnd[tau] = if run > 0.0 { d[tau] * tau as f64 / run } else { 1.0 };
    }
    let mut tau = tau_min;
    while tau <= tau_max {
        if cmnd[tau] < threshold {
            while tau < tau_max && cmnd[tau + 1] < cmnd[tau] {
                tau += 1;
            }
            // parabolic interpolation
            let (a, b, c) = (cmnd[tau - 1], cmnd[tau], if tau < tau_max { cmnd[tau + 1] } else { cmnd[tau] });
            let den = a - 2.0 * b + c;
            let shift = if den.abs() > 1e-12 { 0.5 * (a - c) / den } else { 0.0 };
            let t = tau as f64 + shift.clamp(-1.0, 1.0);
            return Some((sr / t, b));
        }
        tau += 1;
    }
    None
}

/// Short-time magnitude spectra for spectral flux: a Hann frame of `n` every `hop`.
pub struct Spectra {
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
}

impl Spectra {
    #[must_use]
    pub fn new(n: usize) -> Spectra {
        let window =
            (0..n).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32).collect();
        Spectra { fft: RealFftPlanner::<f32>::new().plan_fft_forward(n), window }
    }

    /// Magnitudes of the frame starting at `start` (zero outside the signal).
    #[must_use]
    pub fn magnitudes(&self, x: &[f32], start: isize) -> Vec<f32> {
        let mut buf = self.fft.make_input_vec();
        for (i, b) in buf.iter_mut().enumerate() {
            let j = start + i as isize;
            *b = if j >= 0 && (j as usize) < x.len() { x[j as usize] * self.window[i] } else { 0.0 };
        }
        let mut spec = self.fft.make_output_vec();
        if self.fft.process(&mut buf, &mut spec).is_err() {
            return vec![0.0; spec.len()];
        }
        spec.iter().map(|c| c.norm()).collect()
    }
}

impl std::fmt::Debug for LogMel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LogMel").field("n_mels", &self.n_mels).finish_non_exhaustive()
    }
}

impl std::fmt::Debug for Spectra {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Spectra").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimation_keeps_speech_band_and_kills_alias() {
        let sr = 48_000.0;
        let tone = |f: f64| -> Vec<f32> {
            (0..48_000).map(|i| (2.0 * std::f64::consts::PI * f * i as f64 / sr).sin() as f32).collect()
        };
        let rms = |x: &[f32]| (x.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / x.len() as f64).sqrt();
        let pass = decimate(&tone(1000.0), 3);
        let stop = decimate(&tone(12_000.0), 3);
        assert_eq!(pass.len(), 16_000);
        assert!((rms(&pass[200..15_800]) - std::f64::consts::FRAC_1_SQRT_2).abs() < 0.01, "1 kHz passes");
        assert!(rms(&stop[200..15_800]) < 0.003, "12 kHz (would alias to 4 kHz) is removed");
    }

    #[test]
    fn yin_finds_a_voice_pitch() {
        let sr = 16_000.0;
        let f: Vec<f32> = (0..1024)
            .map(|i| {
                let t = i as f64 / sr;
                (0.6 * (2.0 * std::f64::consts::PI * 180.0 * t).sin()
                    + 0.3 * (2.0 * std::f64::consts::PI * 360.0 * t).sin()) as f32
            })
            .collect();
        let (f0, ap) = yin(&f, sr, 60.0, 500.0, 0.15).unwrap_or((0.0, 1.0));
        assert!((f0 - 180.0).abs() < 1.0, "{f0}");
        assert!(ap < 0.05);
    }

    #[test]
    fn mel_filters_match_librosa_shape() {
        let f = mel_filters(16_000.0, 400, 128);
        assert_eq!((f.len(), f[0].len()), (128, 201));
        // every filter has support, and the Slaney normalisation makes the peak value shrink
        // as filters widen
        assert!(f.iter().all(|r| r.iter().any(|v| *v > 0.0)));
        let peak = |r: &Vec<f32>| r.iter().copied().fold(0.0f32, f32::max);
        assert!(peak(&f[10]) > peak(&f[120]));
    }
}
