//! `fit-curve` (08 §13): name the motion in a reference. Samples, or a tracked anchor's travel,
//! are normalised to progress 0..1 over time 0..1; every library curve is scored by RMS error,
//! and the best one within tolerance is the answer. Otherwise a new curve is fitted (one cubic,
//! then two joined smoothly when one cannot follow it) by Nelder–Mead on the same error, checked
//! as a legal library curve, and saved as `curves/<name>.toml` for templates to use by name.

use std::fmt::Write as _;

use cue_contracts::craft::FittedCurve;
use cue_contracts::time::Ticks;
use cue_core::solver::Tracks;
use cue_doc::library::{Curve, Library, Segment};

/// Normalise `(t, v)` samples: sorted by t, both axes 0..1 from the first sample to the last.
///
/// # Errors
/// Fewer than 4 samples, no time span, or no travel.
pub fn normalise(samples: &[[f64; 2]]) -> Result<Vec<[f64; 2]>, String> {
    let mut s: Vec<[f64; 2]> = samples.iter().copied().filter(|p| p[0].is_finite() && p[1].is_finite()).collect();
    if s.len() < 4 {
        return Err("a fit needs ≥ 4 samples".into());
    }
    s.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let (t0, t1) = (s[0][0], s[s.len() - 1][0]);
    let (v0, v1) = (s[0][1], s[s.len() - 1][1]);
    if t1 - t0 <= 1e-9 {
        return Err("the samples span no time".into());
    }
    if (v1 - v0).abs() <= 1e-9 {
        return Err("the motion ends where it starts (no travel to fit)".into());
    }
    Ok(s.iter().map(|p| [(p[0] - t0) / (t1 - t0), (p[1] - v0) / (v1 - v0)]).collect())
}

/// An anchor's travel between two source times, along its main direction, as samples.
///
/// # Errors
/// The anchor is missing for most of the span, or barely moves.
pub fn track_samples(tracks: &dyn Tracks, anchor: &str, from_s: f64, to_s: f64) -> Result<Vec<[f64; 2]>, String> {
    if to_s <= from_s {
        return Err("a track span runs forward in time".into());
    }
    let n = 64;
    let pts: Vec<(f64, [f64; 2])> = (0..=n)
        .filter_map(|i| {
            let t = from_s + (to_s - from_s) * f64::from(i) / f64::from(n);
            tracks.at(anchor, Ticks::from_secs_f64(t)).map(|p| (t, p))
        })
        .collect();
    if pts.len() < n as usize / 2 {
        return Err(format!("{anchor} is tracked for under half of {from_s:.2}–{to_s:.2} s"));
    }
    // the main direction: the principal axis of the positions
    let m = pts.len() as f64;
    let c = pts.iter().fold([0.0, 0.0], |a, (_, p)| [a[0] + p[0] / m, a[1] + p[1] / m]);
    let (mut sxx, mut sxy, mut syy) = (0.0, 0.0, 0.0);
    for (_, p) in &pts {
        let (dx, dy) = (p[0] - c[0], p[1] - c[1]);
        sxx += dx * dx;
        sxy += dx * dy;
        syy += dy * dy;
    }
    let ang = 0.5 * (2.0 * sxy).atan2(sxx - syy);
    let dir = [ang.cos(), ang.sin()];
    let proj = |p: [f64; 2]| (p[0] - c[0]) * dir[0] + (p[1] - c[1]) * dir[1];
    let (a, b) = (proj(pts[0].1), proj(pts[pts.len() - 1].1));
    if (b - a).abs() < 0.004 {
        return Err(format!("{anchor} barely moves between {from_s:.2} and {to_s:.2} s"));
    }
    Ok(pts.iter().map(|(t, p)| [*t, proj(*p)]).collect())
}

fn rmse(c: &Curve, s: &[[f64; 2]]) -> f64 {
    (s.iter().map(|p| (c.eval(p[0]) - p[1]).powi(2)).sum::<f64>() / s.len() as f64).sqrt()
}

/// The best library curve by RMS error.
#[must_use]
pub fn best_named(lib: &Library, s: &[[f64; 2]]) -> Option<(String, f64)> {
    lib.curves.values().map(|c| (c.name.clone(), rmse(c, s))).min_by(|a, b| a.1.total_cmp(&b.1))
}

/// Nelder–Mead over `x` (with `f` projecting infeasible points itself).
fn nelder_mead(f: &dyn Fn(&[f64]) -> f64, x0: &[f64], step: f64, iters: usize) -> (Vec<f64>, f64) {
    let n = x0.len();
    let mut pts: Vec<Vec<f64>> = vec![x0.to_vec()];
    for i in 0..n {
        let mut p = x0.to_vec();
        p[i] += step;
        pts.push(p);
    }
    let mut vals: Vec<f64> = pts.iter().map(|p| f(p)).collect();
    for _ in 0..iters {
        let mut idx: Vec<usize> = (0..=n).collect();
        idx.sort_by(|a, b| vals[*a].total_cmp(&vals[*b]));
        pts = idx.iter().map(|i| pts[*i].clone()).collect();
        vals = idx.iter().map(|i| vals[*i]).collect();
        if (vals[n] - vals[0]).abs() < 1e-12 {
            break;
        }
        let cen: Vec<f64> = (0..n).map(|k| pts[..n].iter().map(|p| p[k]).sum::<f64>() / n as f64).collect();
        let at = |a: f64| -> Vec<f64> { (0..n).map(|k| cen[k] + a * (pts[n][k] - cen[k])).collect() };
        let r = at(-1.0);
        let fr = f(&r);
        if fr < vals[0] {
            let e = at(-2.0);
            let fe = f(&e);
            if fe < fr {
                pts[n] = e;
                vals[n] = fe;
            } else {
                pts[n] = r;
                vals[n] = fr;
            }
        } else if fr < vals[n - 1] {
            pts[n] = r;
            vals[n] = fr;
        } else {
            let c = at(if fr < vals[n] { -0.5 } else { 0.5 });
            let fc = f(&c);
            if fc < vals[n].min(fr) {
                pts[n] = c;
                vals[n] = fc;
            } else {
                for i in 1..=n {
                    pts[i] = (0..n).map(|k| pts[0][k] + 0.5 * (pts[i][k] - pts[0][k])).collect();
                    vals[i] = f(&pts[i]);
                }
            }
        }
    }
    let best = (0..=n).min_by(|a, b| vals[*a].total_cmp(&vals[*b])).unwrap_or(0);
    (pts[best].clone(), vals[best])
}

fn band(v: f64) -> f64 {
    v.clamp(-0.45, 1.55)
}

/// One cubic from (0,0) to (1,1): `[c1x, c1y, c2x, c2y]`.
fn one(x: &[f64]) -> Curve {
    Curve {
        name: String::new(),
        doc: String::new(),
        segments: vec![Segment { c1: [x[0].clamp(0.0, 1.0), band(x[1])], c2: [x[2].clamp(0.0, 1.0), band(x[3])], to: [1.0, 1.0] }],
    }
}

/// Two cubics joined with a shared tangent: `[c1x, c1y, jt, jv, slope, h1, h2, c2x, c2y]`.
fn two(x: &[f64]) -> Curve {
    let jt = x[2].clamp(0.05, 0.95);
    let jv = band(x[3]);
    let m = x[4].clamp(-20.0, 20.0);
    let (h1, h2) = (x[5].clamp(0.0, 1.0) * jt, x[6].clamp(0.0, 1.0) * (1.0 - jt));
    Curve {
        name: String::new(),
        doc: String::new(),
        segments: vec![
            Segment { c1: [x[0].clamp(0.0, 1.0) * jt, band(x[1])], c2: [jt - h1, band(jv - h1 * m)], to: [jt, jv] },
            Segment {
                c1: [jt + h2, band(jv + h2 * m)],
                c2: [jt + x[7].clamp(0.0, 1.0) * (1.0 - jt), band(x[8])],
                to: [1.0, 1.0],
            },
        ],
    }
}

/// Fit a new curve to normalised samples: (curve, RMS error).
#[must_use]
pub fn fit(s: &[[f64; 2]]) -> (Curve, f64) {
    let f1 = |x: &[f64]| rmse(&one(x), s);
    let mut best = (vec![0.42, 0.0, 0.58, 1.0], f64::MAX);
    for x0 in [[0.42, 0.0, 0.58, 1.0], [0.2, 0.0, 0.1, 1.0], [0.6, 0.0, 0.9, 1.0], [0.3, 0.4, 0.3, 1.3]] {
        let r = nelder_mead(&f1, &x0, 0.15, 1500);
        if r.1 < best.1 {
            best = r;
        }
    }
    let single = (one(&best.0), best.1);
    if single.1 < 0.004 {
        return single;
    }
    // two segments, joined at the peak when it overshoots, else at the steepest point
    let (pk, _) = s.iter().enumerate().fold((0, f64::MIN), |a, (i, p)| if p[1] > a.1 { (i, p[1]) } else { a });
    let steep = s
        .windows(2)
        .enumerate()
        .max_by(|a, b| {
            let d = |w: &[[f64; 2]]| (w[1][1] - w[0][1]) / (w[1][0] - w[0][0]).max(1e-9);
            d(a.1).total_cmp(&d(b.1))
        })
        .map_or(s.len() / 2, |(i, _)| i);
    let j = if s[pk][1] > 1.02 && s[pk][0] < 0.95 { pk } else { steep };
    let (jt, jv) = (s[j][0].clamp(0.1, 0.9), s[j][1]);
    let m0 = if j == pk { 0.0 } else { (jv / jt).max(1.0) };
    let f2 = |x: &[f64]| rmse(&two(x), s);
    let mut b2 = (vec![], f64::MAX);
    for x0 in [[0.5, 0.0, jt, jv, m0, 0.4, 0.4, 0.5, 1.0], [0.3, 0.0, 0.5, 0.5, 1.0, 0.3, 0.3, 0.7, 1.0]] {
        let r = nelder_mead(&f2, &x0, 0.1, 4000);
        if r.1 < b2.1 {
            b2 = r;
        }
    }
    if b2.1 < single.1 * 0.8 { (two(&b2.0), b2.1) } else { single }
}

/// The curve as a library file.
#[must_use]
pub fn toml(c: &Curve) -> String {
    let mut s = format!("# fitted by the craft runner\n[curve]\nname = \"{}\"\ndoc = \"{}\"\n", c.name, c.doc.replace('"', "'"));
    let f = |v: [f64; 2]| format!("[{:.4}, {:.4}]", v[0], v[1]);
    for g in &c.segments {
        let _ = write!(s, "\n[[curve.segment]]\nc1 = {}\nc2 = {}\nto = {}\n", f(g.c1), f(g.c2), f(g.to));
    }
    s
}

/// The answer for a fit: a named curve within tolerance, or the new curve.
#[must_use]
pub fn answer(lib: &Library, name: &str, s: &[[f64; 2]], tolerance: f64) -> (FittedCurve, Option<Curve>) {
    let seg = |c: &Curve| c.segments.iter().map(|g| [g.c1[0], g.c1[1], g.c2[0], g.c2[1], g.to[0], g.to[1]]).collect();
    if let Some((n, e)) = best_named(lib, s)
        && e <= tolerance
        && let Some(c) = lib.curves.get(&n)
    {
        return (FittedCurve { name: n, error: e, new: false, segments: seg(c) }, None);
    }
    let (mut c, _) = fit(s);
    // round as the file will store it, so the saved curve is the one measured
    for g in &mut c.segments {
        for p in [&mut g.c1, &mut g.c2, &mut g.to] {
            *p = p.map(|v| (v * 1e4).round() / 1e4);
        }
    }
    c.name = name.to_owned();
    let e = rmse(&c, s);
    c.doc = format!("fitted to sampled motion (rms {e:.4})");
    (FittedCurve { name: name.to_owned(), error: e, new: true, segments: seg(&c) }, Some(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> Library {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library");
        Library::load(&dir).unwrap_or_else(|e| panic!("{e:?}"))
    }

    #[test]
    fn a_library_curve_is_named_back() {
        let l = lib();
        let c = l.curves.values().next().unwrap_or_else(|| panic!("curves"));
        let s: Vec<[f64; 2]> = (0..=40).map(|i| f64::from(i) / 40.0).map(|t| [t * 2.0 + 5.0, 100.0 + 50.0 * c.eval(t)]).collect();
        let n = normalise(&s).unwrap_or_else(|e| panic!("{e}"));
        let (a, new) = answer(&l, "probe", &n, 0.025);
        assert!(new.is_none(), "{a:?}");
        assert!(a.error < 1e-6, "{a:?}");
    }

    #[test]
    fn an_unknown_motion_gets_a_legal_new_curve() {
        // a fast rise that overshoots 15 % and settles: a spring the library may not have
        let s: Vec<[f64; 2]> = (0..=60)
            .map(|i| {
                let t = f64::from(i) / 60.0;
                [t, 1.0 - (-7.0 * t).exp() * (1.0 - 0.15 * (t * 9.0).sin() * 6.0 * t).max(0.0) + 0.15 * (-(t - 0.35).powi(2) / 0.01).exp()]
            })
            .collect();
        let n = normalise(&s).unwrap_or_else(|e| panic!("{e}"));
        let (a, new) = answer(&Library::default(), "my-pop", &n, 0.025);
        let c = new.unwrap_or_else(|| panic!("a new curve"));
        c.validate(std::path::Path::new("my-pop.toml")).unwrap_or_else(|e| panic!("{e:?}"));
        assert!(a.error < 0.05, "{a:?}");
        let back: toml::Value = toml::from_str(&toml(&c)).unwrap_or_else(|e| panic!("{e}"));
        assert!(back.get("curve").is_some());
    }
}
