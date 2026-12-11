//! The glyph engine (v1 §2.1): a text node split into units (words or glyphs), each its own 2.5D
//! card, laid along a path and entering on a stagger.
//!
//! Every path is one of two things: a 2D polyline the units ride along, rolled to its tangent
//! (line, arc, frame, silhouette, spine), or a 3D ring the units orbit, yawed to face out
//! (orbit). `plane` is a line lying back in depth. All of it is a pure function of the unit
//! extents, the tracked anchor boxes and the time: deterministic, the same on preview and
//! export.
//!
//! Units are measured on the whole shaped line, so kerning and spacing are the font's own; each
//! unit card shows its slice of the one line raster.

use cue_contracts::doc::node::{GlyphPath, GlyphUnit};

/// One unit of a text: its byte range in the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitSpan {
    pub start: usize,
    pub end: usize,
}

/// Split a text into units. Whitespace is never a unit (it only spaces them).
#[must_use]
pub fn units(text: &str, per: GlyphUnit) -> Vec<UnitSpan> {
    match per {
        GlyphUnit::Block => vec![UnitSpan { start: 0, end: text.len() }],
        GlyphUnit::Word => {
            let mut out = Vec::new();
            let mut start = None;
            for (i, c) in text.char_indices() {
                match (c.is_whitespace(), start) {
                    (false, None) => start = Some(i),
                    (true, Some(s)) => {
                        out.push(UnitSpan { start: s, end: i });
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(s) = start {
                out.push(UnitSpan { start: s, end: text.len() });
            }
            out
        }
        GlyphUnit::Glyph => text
            .char_indices()
            .filter(|(_, c)| !c.is_whitespace())
            .map(|(i, c)| UnitSpan { start: i, end: i + c.len_utf8() })
            .collect(),
    }
}

/// Where a path goes, in scene units (frame heights, origin at the frame centre, y up).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PathSpec {
    pub path: GlyphPath,
    /// The node's solved position.
    pub centre: [f64; 2],
    /// The node's depth.
    pub z: f64,
    /// The `around` anchor's box: centre x, centre y, width, height (scene units).
    pub around: Option<[f64; 4]>,
    /// The shoulders, for `silhouette` (scene points), when tracked.
    pub shoulders: Option<([f64; 2], [f64; 2])>,
    /// `radius`, frame heights.
    pub radius: Option<f64>,
    /// `sweep`, degrees: the widest an arc may bend.
    pub sweep: f64,
    /// `lean`, degrees: how far above an orbit's plane the ring is seen.
    pub lean: f64,
    /// The line height of the type, frame heights.
    pub line_h: f64,
    /// Seconds into the node.
    pub t: f64,
    /// The frame's half extents (aspect / 2, 0.5), for frame paths with nothing to go round.
    pub half: [f64; 2],
}

/// One placed unit.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placed {
    /// Which unit (an index into the unit list: frame paths repeat units round the loop).
    pub unit: usize,
    pub pos: [f64; 3],
    /// Roll, yaw and pitch, degrees, added to the node's own.
    pub rotation: f64,
    pub spin: f64,
    pub tilt: f64,
    /// Multipliers from the entrance.
    pub scale: f64,
    pub opacity: f64,
    /// Defocus added by the entrance (the node's `blur` units): a unit lands blurred to sharp.
    pub blur: f64,
}

/// An orbit unit's visibility by how squarely it faces the camera (`|cos|` of its angle round
/// the ring): full from 0.82, gone under 0.35 (smoothstep), so the compressed ends, where the
/// near and far halves cross, never stack into a smudge.
fn rim(facing: f64) -> f64 {
    let x = ((facing - 0.35) / (0.82 - 0.35)).clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Degrees an orbit turns per second.
const ORBIT_SPEED: f64 = 24.0;
/// How far a frame ticker crawls per second, frame heights.
const CRAWL: f64 = 0.06;
/// The pitch a `plane` lies back at, degrees.
const PLANE_TILT: f64 = 52.0;
/// Seconds one unit takes to land.
const ENTER: f64 = 0.42;
/// How far above its place a unit starts, frame heights.
const DROP: f64 = 0.06;

/// A polyline sampled by arc length.
struct Poly {
    pts: Vec<[f64; 2]>,
    acc: Vec<f64>,
    closed: bool,
}

impl Poly {
    fn new(mut pts: Vec<[f64; 2]>, closed: bool) -> Poly {
        if closed && let Some(&f) = pts.first() {
            pts.push(f);
        }
        let mut acc = vec![0.0];
        for w in pts.windows(2) {
            let d = ((w[1][0] - w[0][0]).powi(2) + (w[1][1] - w[0][1]).powi(2)).sqrt();
            acc.push(acc.last().copied().unwrap_or(0.0) + d);
        }
        Poly { pts, acc, closed }
    }

    fn len(&self) -> f64 {
        self.acc.last().copied().unwrap_or(0.0)
    }

    /// Position and tangent angle (degrees) at arc length `s` (extrapolated past the ends of an
    /// open line, wrapped round a closed one).
    fn at(&self, s: f64) -> ([f64; 2], f64) {
        let l = self.len().max(1e-9);
        let s = if self.closed { s.rem_euclid(l) } else { s };
        let n = self.pts.len();
        if n < 2 {
            return (self.pts.first().copied().unwrap_or([0.0; 2]), 0.0);
        }
        let i = self.acc.partition_point(|a| *a <= s).clamp(1, n - 1);
        let (a, b) = (self.pts[i - 1], self.pts[i]);
        let seg = (self.acc[i] - self.acc[i - 1]).max(1e-9);
        let f = (s - self.acc[i - 1]) / seg;
        let ang = (b[1] - a[1]).atan2(b[0] - a[0]).to_degrees();
        ([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], ang)
    }
}

/// An arc of `n` points round `c` at radius `r` from angle `a0` to `a1` (radians, 0 = up,
/// clockwise positive).
fn arc_pts(c: [f64; 2], r: [f64; 2], a0: f64, a1: f64, n: usize) -> Vec<[f64; 2]> {
    (0..=n)
        .map(|i| {
            let a = a0 + (a1 - a0) * i as f64 / n as f64;
            [c[0] + r[0] * a.sin(), c[1] + r[1] * a.cos()]
        })
        .collect()
}

/// The entrance of unit `i` (of `n`) at `t` seconds into the node with `stagger` seconds between
/// units: (drop, scale, opacity, blur). A unit drops in from just above its place, small and
/// defocused, and punches through its size to land sharp: an ease-out with an overshoot, never
/// linear (the 0.25 s strips of the reference reels: words pop raised, blurred, then settle).
#[must_use]
pub fn entrance(i: usize, t: f64, stagger: f64) -> (f64, f64, f64, f64) {
    if stagger <= 0.0 {
        return (0.0, 1.0, 1.0, 0.0);
    }
    let p = ((t - i as f64 * stagger) / ENTER).clamp(0.0, 1.0);
    // ease-out back
    let c1 = 1.4;
    let q = p - 1.0;
    let e = 1.0 + (c1 + 1.0) * q * q * q + c1 * q * q;
    let o = (p * 2.2).min(1.0);
    let b = (1.0 - p * 1.6).max(0.0);
    ((1.0 - e) * DROP, 0.72 + 0.28 * e, o * o * (3.0 - 2.0 * o), 1.4 * b * b)
}

/// Lay units out along the path. `extents` are each unit's centre along the shaped line and its
/// width, frame heights from the line's start; `width` is the whole line's.
#[must_use]
pub fn place(spec: &PathSpec, extents: &[(f64, f64)], width: f64, stagger: f64) -> Vec<Placed> {
    let n = extents.len();
    let mut out = Vec::with_capacity(n);
    let enter = |i: usize, mut p: Placed| {
        let (drop, sc, op, bl) = entrance(i, spec.t, stagger);
        p.pos[1] += drop;
        p.scale *= sc;
        p.opacity *= op;
        p.blur += bl;
        p
    };
    let flat = |unit: usize, pos: [f64; 2], rot: f64| Placed {
        unit,
        pos: [pos[0], pos[1], spec.z],
        rotation: rot,
        spin: 0.0,
        tilt: 0.0,
        scale: 1.0,
        opacity: 1.0,
        blur: 0.0,
    };
    match spec.path {
        GlyphPath::Line | GlyphPath::Plane => {
            let tilt = if spec.path == GlyphPath::Plane { PLANE_TILT } else { 0.0 };
            for (i, (c, _)) in extents.iter().enumerate() {
                let mut p = flat(i, [spec.centre[0] + c - width / 2.0, spec.centre[1]], 0.0);
                p.tilt = tilt;
                out.push(enter(i, p));
            }
        }
        GlyphPath::Spine => {
            // the poster stack: one unit per row, tight leading, centred on the node
            let lh = spec.line_h * 0.9;
            let top = spec.centre[1] + lh * (n as f64 - 1.0) / 2.0;
            for i in 0..n {
                out.push(enter(i, flat(i, [spec.centre[0], top - lh * i as f64], 0.0)));
            }
        }
        GlyphPath::Arc => {
            // a circular arc whose crown sits at the node (or over the anchor's box), bent no
            // further than `sweep`
            let (crown, mut r) = match spec.around {
                Some(a) => {
                    let r = spec.radius.unwrap_or((a[2] * 0.62).max(a[3] * 0.5)).max(0.05);
                    ([a[0], a[1] + r], r)
                }
                None => (spec.centre, spec.radius.unwrap_or(0.55).max(0.05)),
            };
            let max = spec.sweep.clamp(10.0, 350.0).to_radians();
            if width / r > max {
                r = width / max;
            }
            let c = [crown[0], crown[1] - r];
            for (i, (s, _)) in extents.iter().enumerate() {
                let a = (s - width / 2.0) / r;
                let pos = [c[0] + r * a.sin(), c[1] + r * a.cos()];
                out.push(enter(i, flat(i, pos, -a.to_degrees())));
            }
        }
        GlyphPath::Silhouette => {
            // over the head and down the shoulders, a margin off the body
            let head = spec.around.unwrap_or([spec.centre[0], spec.centre[1], 0.22, 0.28]);
            let m = spec.line_h * 0.7;
            let (rx, ry) = (head[2] / 2.0 + m, head[3] / 2.0 + m);
            let (ls, rs) = spec.shoulders.unwrap_or((
                [head[0] - head[2] * 1.3, head[1] - head[3] * 0.95],
                [head[0] + head[2] * 1.3, head[1] - head[3] * 0.95],
            ));
            let mut pts = vec![[ls[0] - m * 0.5, ls[1] + m]];
            pts.extend(arc_pts([head[0], head[1]], [rx, ry], -std::f64::consts::FRAC_PI_2 * 1.15, std::f64::consts::FRAC_PI_2 * 1.15, 40));
            pts.push([rs[0] + m * 0.5, rs[1] + m]);
            let poly = Poly::new(pts, false);
            let mid = poly.len() / 2.0;
            for (i, (s, _)) in extents.iter().enumerate() {
                let (pos, ang) = poly.at(mid + s - width / 2.0);
                out.push(enter(i, flat(i, pos, ang)));
            }
        }
        GlyphPath::Frame => {
            // a ticker crawling clockwise round the anchor's box (or the frame), repeated to
            // fill the loop
            let (c, hw, hh) = match spec.around {
                Some(a) => ([a[0], a[1]], a[2] / 2.0 + spec.line_h * 0.6, a[3] / 2.0 + spec.line_h * 0.6),
                None => ([0.0, 0.0], spec.half[0] - spec.line_h * 0.9, spec.half[1] - spec.line_h * 0.9),
            };
            let pts = vec![[c[0] - hw, c[1] + hh], [c[0] + hw, c[1] + hh], [c[0] + hw, c[1] - hh], [c[0] - hw, c[1] - hh]];
            let poly = Poly::new(pts, true);
            let gap = spec.line_h * 0.8;
            let period = width + gap;
            let copies = ((poly.len() / period).floor() as usize).max(1);
            let pitch = poly.len() / copies as f64;
            let crawl = spec.t * CRAWL;
            for k in 0..copies {
                for (i, (s, _)) in extents.iter().enumerate() {
                    let (pos, ang) = poly.at(k as f64 * pitch + s + crawl);
                    out.push(enter(i, flat(i, pos, ang)));
                }
            }
        }
        GlyphPath::Orbit => {
            // a ring round the anchor, seen from a little above: the near half passes in front
            // of the subject, the far half behind, every unit yawed to face out of the ring
            let (c, r) = match spec.around {
                Some(a) => ([a[0], a[1]], spec.radius.unwrap_or((a[2] * 1.15).max(a[3] * 0.8).max(0.12))),
                None => (spec.centre, spec.radius.unwrap_or(0.3)),
            };
            let r = r.max(0.05);
            // the ring holds the text once round at most; a short text keeps its spacing
            let spacing = if width > std::f64::consts::TAU * r { std::f64::consts::TAU * r / width } else { 1.0 };
            let turn = (spec.t * ORBIT_SPEED).to_radians();
            for (i, (s, _)) in extents.iter().enumerate() {
                let a = (s - width / 2.0) * spacing / r - turn;
                let (sa, ca) = a.sin_cos();
                let pos = [c[0] + r * sa, c[1] - r * spec.lean.to_radians().sin() * ca, spec.z + r * 0.9 * ca];
                let p = Placed {
                    unit: i,
                    pos,
                    rotation: 0.0,
                    spin: a.to_degrees(),
                    tilt: 0.0,
                    scale: 1.0,
                    // the far side reads as the back of the type: dimmer; and a unit turning
                    // edge-on at the ring's rim thins away, so the ends never pile up into a
                    // smudge of overlapping letters
                    opacity: (if ca >= 0.0 { 1.0 } else { 0.4 + 0.6 * (1.0 + ca) }) * rim(ca.abs()),
                    // and out of the focal plane: the far side defocuses as it swings away
                    blur: if ca >= 0.0 { 0.0 } else { 0.16 * -ca },
                };
                out.push(enter(i, p));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(path: GlyphPath) -> PathSpec {
        PathSpec {
            path,
            centre: [0.0, 0.1],
            z: 0.0,
            around: None,
            shoulders: None,
            radius: None,
            sweep: 150.0,
            lean: 17.5,
            line_h: 0.08,
            t: 10.0,
            half: [0.28, 0.5],
        }
    }

    fn ext(n: usize, w: f64) -> Vec<(f64, f64)> {
        (0..n).map(|i| ((i as f64 + 0.5) * w, w)).collect()
    }

    #[test]
    fn units_split_words_and_glyphs_and_skip_spaces() {
        let t = "hi  there you";
        let w = units(t, GlyphUnit::Word);
        assert_eq!(w.iter().map(|u| &t[u.start..u.end]).collect::<Vec<_>>(), ["hi", "there", "you"]);
        assert_eq!(units(t, GlyphUnit::Glyph).len(), 10);
        assert_eq!(units(t, GlyphUnit::Block).len(), 1);
    }

    #[test]
    fn a_line_is_centred_and_an_arc_rolls_its_ends_inward() {
        let e = ext(5, 0.05);
        let l = place(&spec(GlyphPath::Line), &e, 0.25, 0.0);
        assert!((l[0].pos[0] + l[4].pos[0]).abs() < 1e-9 && l.iter().all(|p| (p.pos[1] - 0.1).abs() < 1e-9));
        let a = place(&spec(GlyphPath::Arc), &e, 0.25, 0.0);
        assert!(a[0].rotation > 0.0 && a[4].rotation < 0.0 && (a[2].pos[1] - 0.1).abs() < 1e-9);
        assert!(a[0].pos[1] < 0.1, "the ends fall away from the crown");
    }

    #[test]
    fn an_orbit_passes_in_front_and_behind() {
        let e = ext(12, 0.06);
        let o = place(&spec(GlyphPath::Orbit), &e, 0.72, 0.0);
        assert!(o.iter().any(|p| p.pos[2] > 0.05) && o.iter().any(|p| p.pos[2] < -0.05));
        // units face out of the ring: each one's yaw is its angle round the ring
        for p in &o {
            assert!((p.pos[0] - 0.3 * p.spin.to_radians().sin()).abs() < 1e-9);
        }
        // a unit edge-on at the rim thins away; one facing the camera is whole
        assert!(rim(0.0) == 0.0 && (rim(1.0) - 1.0).abs() < 1e-12 && rim(0.5) < rim(0.7));
    }

    #[test]
    fn a_frame_ticker_repeats_round_the_loop_and_the_stagger_eases_in() {
        let e = ext(6, 0.04);
        let f = place(&spec(GlyphPath::Frame), &e, 0.24, 0.0);
        assert!(f.len() >= 12 && f.len().is_multiple_of(6));
        let (_, s0, o0, _) = entrance(3, 0.0, 0.05);
        let (_, s1, o1, _) = entrance(3, 5.0, 0.05);
        assert!(o0 == 0.0 && (o1 - 1.0).abs() < 1e-9 && s0 < s1);
    }
}
