//! Stage 3, measurement (08 §5): what a reference *is*, measured from its pixels and its
//! index, never described. Cuts from frame-histogram jumps, the palette by k-means in OKLab
//! (the accent is the most saturated recurring colour), the grade fitted against a neutral
//! prior as a [`LutSpec`] the craft lab bakes to a `.cube`, and burnt-in type from the index's
//! `source.text.*` tracks with each entrance fitted to a curve.
//!
//! Everything here is deterministic: the same reference always measures the same.

use std::path::Path;

use cue_contracts::craft::LutSpec;
use cue_contracts::ids::Name;
use cue_contracts::reverse::{Measured, TypeEvent};
use cue_contracts::time::Ticks;
use cue_core::solver::Tracks;
use cue_doc::library::Library;
use cue_media::ff;

use crate::ReverseError;

/// Sampling rate for cut detection and the palette (frames per second of the reference).
pub const SAMPLE_FPS: f64 = 8.0;
/// Thumbnail height the measurements read.
pub const THUMB_H: u32 = 72;

/// One decoded thumbnail: sRGB bytes, RGBA.
#[derive(Debug, Clone)]
pub struct Thumb {
    pub t: f64,
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

/// Decode the reference at [`SAMPLE_FPS`] into thumbnails.
///
/// # Errors
/// The file does not open or decode.
pub fn thumbs(path: &Path) -> Result<(Vec<Thumb>, f64), ReverseError> {
    let me = |e: ff::MediaError| ReverseError::Media(format!("{}: {e}", path.display()));
    let info = ff::probe(path).map_err(me)?;
    let dur = info.duration.as_secs_f64();
    let w = ((f64::from(THUMB_H) * f64::from(info.width) / f64::from(info.height.max(1))).round() as u32).max(8) & !1;
    let mut r = ff::VideoReader::open(path).map_err(me)?;
    let mut fit = ff::Fit::default();
    let n = (dur * SAMPLE_FPS).floor() as usize;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let t = (i as f64 + 0.5) / SAMPLE_FPS;
        let f = r.frame_at(Ticks::from_secs_f64(t)).map_err(me)?;
        let px = fit.rgba(&f, w, THUMB_H).map_err(me)?;
        out.push(Thumb { t, w, h: THUMB_H, rgba: px.data });
    }
    Ok((out, dur))
}

// ── colour ─────────────────────────────────────────────────────────────────────────────────

fn to_linear(c: f64) -> f64 {
    if c <= 0.040_45 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn to_srgb(c: f64) -> f64 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

/// Linear sRGB → OKLab.
#[must_use]
pub fn oklab(rgb: [f64; 3]) -> [f64; 3] {
    let [r, g, b] = rgb;
    let l = (0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b).cbrt();
    let m = (0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b).cbrt();
    let s = (0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b).cbrt();
    [
        0.210_454_255_3 * l + 0.793_617_785 * m - 0.004_072_046_8 * s,
        1.977_998_495_1 * l - 2.428_592_205 * m + 0.450_593_709_9 * s,
        0.025_904_037_1 * l + 0.782_771_766_2 * m - 0.808_675_766 * s,
    ]
}

/// OKLab → linear sRGB.
#[must_use]
pub fn linear(lab: [f64; 3]) -> [f64; 3] {
    let [ll, a, b] = lab;
    let l = (ll + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
    let m = (ll - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
    let s = (ll - 0.089_484_177_5 * a - 1.291_485_548 * b).powi(3);
    [
        4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s,
        -1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s,
        -0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701 * s,
    ]
}

/// `#rrggbb` of an OKLab colour.
#[must_use]
pub fn hex(lab: [f64; 3]) -> String {
    let c = linear(lab).map(|v| (to_srgb(v) * 255.0).round() as u8);
    format!("#{:02X}{:02X}{:02X}", c[0], c[1], c[2])
}

fn chroma(lab: [f64; 3]) -> f64 {
    lab[1].hypot(lab[2])
}

/// The sampled pixels of every thumbnail as (linear RGB, OKLab), every `stride`-th pixel.
fn pixels(thumbs: &[Thumb], stride: usize) -> Vec<([f64; 3], [f64; 3])> {
    let mut v = Vec::new();
    for t in thumbs {
        for p in t.rgba.as_chunks::<4>().0.iter().step_by(stride.max(1)) {
            let lin = [p[0], p[1], p[2]].map(|c| to_linear(f64::from(c) / 255.0));
            v.push((lin, oklab(lin)));
        }
    }
    v
}

fn d2(a: [f64; 3], b: [f64; 3]) -> f64 {
    (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)
}

/// k-means in OKLab, seeded by maximin (deterministic): clusters as (centre, share), largest
/// first.
#[must_use]
pub fn kmeans(px: &[[f64; 3]], k: usize, iters: usize) -> Vec<([f64; 3], f64)> {
    if px.is_empty() || k == 0 {
        return Vec::new();
    }
    let n = px.len() as f64;
    let mean = px.iter().fold([0.0; 3], |a, p| [a[0] + p[0] / n, a[1] + p[1] / n, a[2] + p[2] / n]);
    let first = px.iter().copied().min_by(|a, b| d2(*a, mean).total_cmp(&d2(*b, mean))).unwrap_or(mean);
    let mut cs = vec![first];
    while cs.len() < k {
        let far = px
            .iter()
            .copied()
            .max_by(|a, b| {
                let da = cs.iter().map(|c| d2(*a, *c)).fold(f64::MAX, f64::min);
                let db = cs.iter().map(|c| d2(*b, *c)).fold(f64::MAX, f64::min);
                da.total_cmp(&db)
            })
            .unwrap_or(mean);
        if cs.iter().any(|c| d2(*c, far) < 1e-9) {
            break;
        }
        cs.push(far);
    }
    let mut count = vec![0usize; cs.len()];
    for _ in 0..iters.max(1) {
        let mut sum = vec![[0.0; 3]; cs.len()];
        count.iter_mut().for_each(|c| *c = 0);
        for p in px {
            let (i, _) = cs
                .iter()
                .enumerate()
                .map(|(i, c)| (i, d2(*p, *c)))
                .min_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap_or((0, 0.0));
            count[i] += 1;
            for c in 0..3 {
                sum[i][c] += p[c];
            }
        }
        for (i, c) in cs.iter_mut().enumerate() {
            if count[i] > 0 {
                *c = sum[i].map(|s| s / count[i] as f64);
            }
        }
    }
    let mut out: Vec<([f64; 3], f64)> = cs.into_iter().zip(count).map(|(c, k)| (c, k as f64 / n)).collect();
    out.sort_by(|a, b| b.1.total_cmp(&a.1));
    out
}

// ── cuts ───────────────────────────────────────────────────────────────────────────────────

fn histogram(t: &Thumb) -> [f64; 48] {
    let mut h = [0.0; 48];
    let n = (t.rgba.len() / 4).max(1) as f64;
    for p in t.rgba.as_chunks::<4>().0 {
        for c in 0..3 {
            h[c * 16 + usize::from(p[c] >> 4)] += 1.0 / n;
        }
    }
    h
}

/// Cut times (s): a frame-to-frame histogram jump that is a local peak, well above the clip's
/// own motion (3× the median jump) and absolutely large.
#[must_use]
pub fn cuts(thumbs: &[Thumb]) -> Vec<f64> {
    if thumbs.len() < 3 {
        return Vec::new();
    }
    let hs: Vec<[f64; 48]> = thumbs.iter().map(histogram).collect();
    let d: Vec<f64> =
        hs.windows(2).map(|w| w[0].iter().zip(&w[1]).map(|(a, b)| (a - b).abs()).sum::<f64>() / 6.0).collect();
    let mut sorted = d.clone();
    sorted.sort_by(f64::total_cmp);
    let median = sorted[sorted.len() / 2];
    let floor = (median * 3.0).max(0.18);
    let mut out = Vec::new();
    for i in 0..d.len() {
        let prev = if i > 0 { d[i - 1] } else { 0.0 };
        let next = d.get(i + 1).copied().unwrap_or(0.0);
        if d[i] > floor && d[i] >= prev && d[i] >= next {
            out.push((thumbs[i].t + thumbs[i + 1].t) / 2.0);
        }
    }
    out
}

// ── grade ──────────────────────────────────────────────────────────────────────────────────

fn percentile(v: &mut [f64], q: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(f64::total_cmp);
    v[((v.len() - 1) as f64 * q).round() as usize]
}

/// Fit the reference's grade as a [`LutSpec`] against a neutral prior: a camera-native frame
/// whose midtones are grey (OKLab a = b = 0), whose display luma spreads with σ ≈ 0.22, whose
/// mean chroma is ≈ 0.055, and whose blacks and whites sit at 0 and 1. Every deviation the
/// reference measures becomes the matching lab control, clamped to its range. Exposure stays
/// 0: brightness is the camera's, not the grade's.
#[must_use]
pub fn grade(name: Name, px: &[([f64; 3], [f64; 3])]) -> LutSpec {
    let mut spec = LutSpec {
        name,
        size: 33,
        exposure: 0.0,
        temperature: 0.0,
        tint: 0.0,
        contrast: 0.0,
        lift: [0.0; 3],
        gamma: [0.0; 3],
        gain: [0.0; 3],
        shadows: [0.0; 3],
        highlights: [0.0; 3],
        split: 0.0,
        saturation: 1.0,
        duotone: None,
        duotone_mix: 1.0,
        film: false,
    };
    if px.len() < 64 {
        return spec;
    }
    let n = px.len() as f64;
    let mut ls: Vec<f64> = px.iter().map(|p| p.1[0]).collect();
    let (l_lo, l_mid_lo, l_mid_hi, l_hi) =
        (percentile(&mut ls, 0.2), percentile(&mut ls, 0.35), percentile(&mut ls, 0.65), percentile(&mut ls, 0.8));
    let mean_ab = |sel: &dyn Fn(f64) -> bool| {
        let (mut a, mut b, mut k) = (0.0, 0.0, 0.0);
        for (_, lab) in px {
            if sel(lab[0]) {
                a += lab[1];
                b += lab[2];
                k += 1.0;
            }
        }
        if k > 0.0 { [a / k, b / k] } else { [0.0, 0.0] }
    };
    // white balance from the midtones
    let mid = mean_ab(&|l| l >= l_mid_lo && l <= l_mid_hi);
    spec.temperature = (mid[1] / 0.04).clamp(-1.0, 1.0);
    spec.tint = (mid[0] / 0.04).clamp(-1.0, 1.0);
    // contrast from the spread of display luma
    let disp: Vec<f64> = px.iter().map(|p| to_srgb(0.2126 * p.0[0] + 0.7152 * p.0[1] + 0.0722 * p.0[2])).collect();
    let dm = disp.iter().sum::<f64>() / n;
    let sd = (disp.iter().map(|v| (v - dm).powi(2)).sum::<f64>() / n).sqrt();
    spec.contrast = ((sd / 0.22 - 1.0) * 1.5).clamp(-1.0, 1.0);
    // saturation from mean chroma
    let ch = px.iter().map(|p| chroma(p.1)).sum::<f64>() / n;
    spec.saturation = (ch / 0.055).clamp(0.3, 1.8);
    // split tone: where the shadows and highlights lean, relative to the midtones
    let sh = mean_ab(&|l| l <= l_lo);
    let hi = mean_ab(&|l| l >= l_hi);
    let lean = |ab: [f64; 2]| {
        let d = [ab[0] - mid[0], ab[1] - mid[1]];
        let c = d[0].hypot(d[1]);
        (c, linear([0.6, d[0] / c.max(1e-6) * 0.1, d[1] / c.max(1e-6) * 0.1]).map(|v| v.clamp(0.0, 1.0)))
    };
    let (cs, scol) = lean(sh);
    let (ch_, hcol) = lean(hi);
    if cs.max(ch_) > 0.008 {
        spec.shadows = if cs > 0.008 { scol } else { [0.0; 3] };
        spec.highlights = if ch_ > 0.008 { hcol } else { [0.0; 3] };
        spec.split = (cs.max(ch_) / 0.03).clamp(0.0, 1.0) * 0.6;
    }
    // black and white points per channel: lifted blacks and rolled-off whites
    for c in 0..3 {
        let mut ch: Vec<f64> = px.iter().map(|p| p.0[c]).collect();
        let lo = percentile(&mut ch, 0.01);
        let top = percentile(&mut ch, 0.995);
        spec.lift[c] = if lo > 0.004 { (to_srgb(lo) * 0.5).clamp(0.0, 0.2) } else { 0.0 };
        spec.gain[c] = if (top - 1.0).abs() > 0.06 { (top / 0.98).clamp(0.6, 1.2) } else { 0.0 };
    }
    let mut lum: Vec<f64> = disp;
    spec.film = percentile(&mut lum, 0.999) < 0.9;
    spec
}

// ── type ───────────────────────────────────────────────────────────────────────────────────

/// Burnt-in text events from the index's `source.text.*` tracks: when each is on screen,
/// where it settles, and its entrance fitted to a library curve (or a new one) when it moved
/// in rather than cut in.
#[must_use]
pub fn type_events(tracks: &dyn Tracks, lib: &Library, duration: f64) -> Vec<TypeEvent> {
    let step = 1.0 / SAMPLE_FPS;
    let mut out = Vec::new();
    for anchor in tracks.names().into_iter().filter(|n| n.starts_with("source.text.")) {
        let n = (duration / step).floor() as usize;
        let on: Vec<Option<[f64; 4]>> =
            (0..n).map(|i| tracks.rect(&anchor, Ticks::from_secs_f64(i as f64 * step))).collect();
        let mut i = 0;
        while i < n {
            if on[i].is_none() {
                i += 1;
                continue;
            }
            let s = i;
            while i < n && on[i].is_some() {
                i += 1;
            }
            let (t0, t1) = (s as f64 * step, i as f64 * step);
            if t1 - t0 < 0.3 {
                continue;
            }
            let rect = on[(s + i) / 2].unwrap_or_default();
            let entrance = cue_harness::craft::curve::track_samples(tracks, &anchor, t0, (t0 + 0.6).min(t1))
                .ok()
                .and_then(|smp| cue_harness::craft::curve::normalise(&smp).ok())
                .map(|smp| cue_harness::craft::curve::answer(lib, &format!("{anchor}-in"), &smp, 0.025).0);
            out.push(TypeEvent { t: [t0, t1], rect, entrance });
        }
    }
    out.sort_by(|a, b| a.t[0].total_cmp(&b.t[0]));
    out
}

// ── the whole measurement ──────────────────────────────────────────────────────────────────

/// Measure one reference: `tracks` are its index's (None when it has no index yet: no type).
///
/// # Errors
/// The reference does not decode, or is too short to measure.
pub fn measure(path: &Path, tracks: Option<&dyn Tracks>, lib: &Library, grade_name: Name) -> Result<Measured, ReverseError> {
    let (th, duration) = thumbs(path)?;
    if th.len() < 4 {
        return Err(ReverseError::Media(format!("{}: under half a second, nothing to measure", path.display())));
    }
    let cut = cuts(&th);
    let shots = cut.len() + 1;
    let px = pixels(&th, 7);
    let labs: Vec<[f64; 3]> = px.iter().map(|p| p.1).collect();
    let clusters = kmeans(&labs, 6, 10);
    let palette: Vec<String> = clusters.iter().filter(|c| c.1 >= 0.02).map(|c| hex(c.0)).collect();
    // the accent: the most saturated colour that recurs (≥ 1 % of the picture) and is a colour
    let accent = kmeans(&labs, 10, 10)
        .into_iter()
        .filter(|c| c.1 >= 0.01 && chroma(c.0) > 0.07 && c.0[0] > 0.35)
        .max_by(|a, b| chroma(a.0).total_cmp(&chroma(b.0)))
        .map(|c| hex(c.0));
    Ok(Measured {
        input: path.display().to_string(),
        duration_s: duration,
        cuts_per_min: shots as f64 / duration.max(1e-6) * 60.0,
        shot_mean_s: duration / shots as f64,
        palette,
        accent,
        grade: grade(grade_name, &px),
        type_events: tracks.map(|t| type_events(t, lib, duration)).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    /// A picture with real texture: a ramp across 64 pixels, offset by `c`.
    fn thumb(t: f64, c: [u8; 3]) -> Thumb {
        let mut rgba = Vec::new();
        for x in 0..64u8 {
            rgba.extend([c[0].saturating_add(x * 2), c[1].saturating_add(x), c[2].saturating_add(x / 2), 255]);
        }
        Thumb { t, w: 8, h: 8, rgba }
    }

    #[test]
    fn oklab_round_trips() {
        for c in [[0.2, 0.5, 0.9], [1.0, 1.0, 1.0], [0.01, 0.0, 0.3]] {
            let back = linear(oklab(c));
            assert!(back.iter().zip(c).all(|(a, b)| (a - b).abs() < 1e-4), "{c:?} → {back:?}");
        }
        assert_eq!(hex(oklab([1.0, 1.0, 1.0])), "#FFFFFF");
    }

    #[test]
    fn a_hard_change_of_picture_is_a_cut_and_drift_is_not() {
        let mut th = Vec::new();
        for i in 0..24 {
            // a slow drift in shot A, then shot B
            let v = if i < 12 { 60 + i as u8 } else { 200 };
            th.push(thumb(i as f64 / 8.0, [v, v / 2, 30]));
        }
        let c = cuts(&th);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!((c[0] - 1.5).abs() < 0.2);
    }

    #[test]
    fn k_means_is_deterministic_and_finds_the_accent() {
        let mut px = vec![oklab([0.05, 0.05, 0.06]); 900];
        px.extend(vec![oklab([0.9, 0.35, 0.02]); 60]);
        px.extend(vec![oklab([0.5, 0.5, 0.5]); 400]);
        let a = kmeans(&px, 4, 8);
        assert_eq!(a.len(), 3, "identical points never split");
        assert_eq!(a, kmeans(&px, 4, 8));
        assert!(a[0].1 > a[1].1);
        let accent = a.iter().max_by(|x, y| chroma(x.0).total_cmp(&chroma(y.0))).unwrap();
        assert_eq!(hex(accent.0), hex(oklab([0.9, 0.35, 0.02])));
    }

    #[test]
    fn a_warm_contrasty_reference_fits_a_warm_contrasty_grade() {
        // a warm wash over a wide luma spread
        let mut px = Vec::new();
        for i in 0..400 {
            let y = (i % 20) as f64 / 19.0;
            let lin = [y * 1.0, y * 0.8, y * 0.55].map(|v| v * v);
            px.push((lin, oklab(lin)));
        }
        let g = grade(Name::parse("warm").unwrap(), &px);
        assert!(g.temperature > 0.3, "{g:?}");
        assert!(g.contrast > 0.0, "{g:?}");
        let mut neutral = Vec::new();
        for i in 0..400 {
            let y = 0.3 + 0.4 * ((i % 20) as f64 / 19.0);
            let lin = [y, y, y].map(to_linear);
            neutral.push((lin, oklab(lin)));
        }
        let n = grade(Name::parse("neutral").unwrap(), &neutral);
        assert!(n.temperature.abs() < 0.05 && n.tint.abs() < 0.05, "{n:?}");
        assert!(n.saturation < 0.4, "grey footage fits a desaturating grade: {n:?}");
    }
}
