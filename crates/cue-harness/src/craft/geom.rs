//! The geometry tools: accent strokes, arrows, brackets, diagrams and charts as plain-path SVG
//! (the engine's import subset: a viewBox and `<path d>` only; colour, width, draw-on and boil
//! come from the `shape` node that imports it).
//!
//! **The hand.** A hand-drawn line is the intended line resampled every ~1 % of the box, each
//! point pushed along the normal by smooth 1D noise (amplitude `rough`, wavelength ~a fifth of
//! the line) plus a slow drift of the whole stroke, then joined by Catmull-Rom cubics, so it
//! wobbles like a marker and never jitters like a seismograph. Extra passes redraw it with a
//! new seed slightly offset, the way a marker goes over itself. A drafted line (`rough` 0) is
//! the intended line exactly.

use std::fmt::Write as _;

use cue_contracts::craft::{
    ArrowSpec, BracketKind, BracketSpec, ChartKind, ChartSpec, DiagramSpec, Hand, Head, NodeShape, StrokeKind,
    StrokeSpec,
};
use cue_core::noise::{fbm1, mix};

/// The box height in SVG units; the width is `aspect` times this.
pub const H: f64 = 1000.0;

type P = [f64; 2];

/// One drawing: subpaths of points (closed or open), in box units.
#[derive(Debug, Clone, Default)]
pub struct Drawing {
    pub w: f64,
    pub lines: Vec<(Vec<P>, bool)>,
}

impl Drawing {
    #[must_use]
    pub fn new(aspect: f64) -> Drawing {
        Drawing { w: H * aspect.clamp(0.1, 20.0), lines: Vec::new() }
    }
    /// From unit-box coordinates.
    fn px(&self, p: P) -> P {
        [p[0] * self.w, p[1] * H]
    }
    pub fn line(&mut self, pts: &[P], closed: bool) {
        let v = pts.iter().map(|p| self.px(*p)).collect();
        self.lines.push((v, closed));
    }
}

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// Resample a polyline every `step` units (keeping its ends).
fn resample(pts: &[P], closed: bool, step: f64) -> Vec<P> {
    let mut src: Vec<P> = pts.to_vec();
    if closed && let Some(f) = pts.first() {
        src.push(*f);
    }
    let mut out = vec![src[0]];
    let mut carry = 0.0;
    for w in src.windows(2) {
        let (a, b) = (w[0], w[1]);
        let l = dist(a, b);
        if l < 1e-9 {
            continue;
        }
        let mut s = step - carry;
        while s < l {
            let k = s / l;
            out.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
            s += step;
        }
        carry = l - (s - step);
    }
    if let Some(l) = src.last()
        && out.last().is_none_or(|o| dist(*o, *l) > step * 0.3)
    {
        out.push(*l);
    }
    if closed {
        out.pop();
    }
    out
}

/// The hand: push each point along its normal by smooth noise.
fn wobble(pts: &[P], closed: bool, hand: &Hand, salt: u64) -> Vec<P> {
    if hand.rough <= 0.0 || pts.len() < 3 {
        return pts.to_vec();
    }
    let n = pts.len();
    let amp = hand.rough.clamp(0.0, 1.0) * 0.011 * H;
    let seed = mix(u64::from(hand.seed) ^ salt.wrapping_mul(0x9E37_79B9));
    let len: f64 = pts.windows(2).map(|w| dist(w[0], w[1])).sum::<f64>().max(1.0);
    let wave = len / 5.0;
    let mut s = 0.0;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        if i > 0 {
            s += dist(pts[i - 1], pts[i]);
        }
        let prev = if i == 0 { if closed { pts[n - 1] } else { pts[0] } } else { pts[i - 1] };
        let next = if i + 1 == n { if closed { pts[0] } else { pts[n - 1] } } else { pts[i + 1] };
        let (tx, ty) = (next[0] - prev[0], next[1] - prev[1]);
        let tl = tx.hypot(ty).max(1e-9);
        let (nx, ny) = (-ty / tl, tx / tl);
        // ends of an open line wander less (the pen lands and lifts where it was aimed)
        let ends = if closed { 1.0 } else { (s / (0.08 * len)).min((len - s) / (0.08 * len)).clamp(0.25, 1.0) };
        let d = amp * ends * (fbm1(seed, s / wave, 3) + 0.4 * fbm1(seed ^ 7, s / (wave * 4.0), 1));
        out.push([pts[i][0] + nx * d, pts[i][1] + ny * d]);
    }
    out
}

/// Catmull-Rom through the points as cubic `d`.
fn cubic_d(pts: &[P], closed: bool) -> String {
    let n = pts.len();
    let mut d = String::new();
    if n == 0 {
        return d;
    }
    let f = |v: f64| (v * 10.0).round() / 10.0;
    let _ = write!(d, "M{} {}", f(pts[0][0]), f(pts[0][1]));
    if n == 1 {
        return d;
    }
    let get = |i: isize| -> P {
        if closed {
            pts[i.rem_euclid(n as isize) as usize]
        } else {
            pts[i.clamp(0, n as isize - 1) as usize]
        }
    };
    let segs = if closed { n } else { n - 1 };
    for i in 0..segs as isize {
        let (p0, p1, p2, p3) = (get(i - 1), get(i), get(i + 1), get(i + 2));
        let c1 = [p1[0] + (p2[0] - p0[0]) / 6.0, p1[1] + (p2[1] - p0[1]) / 6.0];
        let c2 = [p2[0] - (p3[0] - p1[0]) / 6.0, p2[1] - (p3[1] - p1[1]) / 6.0];
        let _ = write!(d, " C{} {} {} {} {} {}", f(c1[0]), f(c1[1]), f(c2[0]), f(c2[1]), f(p2[0]), f(p2[1]));
    }
    if closed {
        d.push_str(" Z");
    }
    d
}

/// Straight segments (charts: exact geometry).
fn poly_d(pts: &[P], closed: bool) -> String {
    let f = |v: f64| (v * 10.0).round() / 10.0;
    let mut d = String::new();
    for (i, p) in pts.iter().enumerate() {
        let _ = write!(d, "{}{} {}", if i == 0 { "M" } else { " L" }, f(p[0]), f(p[1]));
    }
    if closed {
        d.push_str(" Z");
    }
    d
}

/// The drawing as SVG, by the hand (each line resampled and wobbled; `passes` overdraws).
#[must_use]
pub fn svg_hand(dr: &Drawing, hand: &Hand) -> String {
    let mut paths = Vec::new();
    for (k, (pts, closed)) in dr.lines.iter().enumerate() {
        let step = 0.01 * H;
        let base = resample(pts, *closed, step);
        for pass in 0..hand.passes.clamp(1, 3) {
            let w = wobble(&base, *closed, hand, (k as u64) << 8 | u64::from(pass));
            paths.push(if hand.rough > 0.0 { cubic_d(&w, *closed) } else { poly_d(pts, *closed) });
        }
    }
    wrap(dr.w, &paths)
}

/// The drawing as SVG, exact (straight segments as given).
#[must_use]
pub fn svg_exact(dr: &Drawing, smooth: bool) -> String {
    let paths: Vec<String> = dr
        .lines
        .iter()
        .map(|(p, c)| if smooth && !*c { cubic_d(p, false) } else { poly_d(p, *c) })
        .collect();
    wrap(dr.w, &paths)
}

fn wrap(w: f64, paths: &[String]) -> String {
    let mut s = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {w:.0} {H:.0}\">\n");
    for d in paths {
        let _ = writeln!(s, "  <path d=\"{d}\"/>");
    }
    s.push_str("</svg>\n");
    s
}

fn arc(c: P, r: [f64; 2], a0: f64, a1: f64, n: usize) -> Vec<P> {
    (0..=n)
        .map(|i| {
            let a = (a0 + (a1 - a0) * i as f64 / n as f64).to_radians();
            [c[0] + r[0] * a.cos(), c[1] + r[1] * a.sin()]
        })
        .collect()
}

/// A quadratic bow from `a` to `b` (bend as a fraction of the length, + to the left of travel).
fn bow(a: P, b: P, bend: f64, aspect: f64, n: usize) -> Vec<P> {
    // work in a square space so the bow is round on any aspect
    let (a2, b2) = ([a[0] * aspect, a[1]], [b[0] * aspect, b[1]]);
    let (dx, dy) = (b2[0] - a2[0], b2[1] - a2[1]);
    let c = [(a2[0] + b2[0]) / 2.0 + dy * bend, (a2[1] + b2[1]) / 2.0 - dx * bend];
    (0..=n)
        .map(|i| {
            let t = i as f64 / n as f64;
            let u = 1.0 - t;
            let p = [u * u * a2[0] + 2.0 * u * t * c[0] + t * t * b2[0], u * u * a2[1] + 2.0 * u * t * c[1] + t * t * b2[1]];
            [p[0] / aspect, p[1]]
        })
        .collect()
}

/// An arrow head at `tip`, pointing along `dir` (unit-box, square-corrected by `aspect`).
fn head(dr: &mut Drawing, tip: P, from: P, kind: Head, size: f64, aspect: f64) {
    if kind == Head::None {
        return;
    }
    let (dx, dy) = ((tip[0] - from[0]) * aspect, tip[1] - from[1]);
    let l = dx.hypot(dy).max(1e-9);
    let (ux, uy) = (dx / l, dy / l);
    let wing = |s: f64| {
        let (c, sn) = (28f64.to_radians().cos(), (s * 28f64).to_radians().sin());
        let (bx, by) = (-ux * c + uy * sn, -uy * c - ux * sn);
        [tip[0] + bx * size / aspect, tip[1] + by * size]
    };
    let (l1, r1) = (wing(1.0), wing(-1.0));
    match kind {
        Head::Open => {
            dr.line(&[l1, tip, r1], false);
        }
        Head::Closed => {
            dr.line(&[l1, tip, r1], true);
        }
        Head::None => {}
    }
}

/// An accent stroke.
#[must_use]
pub fn stroke(s: &StrokeSpec) -> String {
    let a = s.aspect.clamp(0.1, 20.0);
    let mut dr = Drawing::new(a);
    // a fixed visual size on any aspect: radii in box heights
    match s.kind {
        StrokeKind::Underline => dr.line(&bow([0.03, 0.6], [0.97, 0.52], 0.02, a, 24), false),
        StrokeKind::Strike => dr.line(&bow([0.02, 0.56], [0.98, 0.46], 0.01, a, 24), false),
        StrokeKind::Swoosh => {
            // a low sweep that flicks up at the end
            let mut p = bow([0.02, 0.78], [0.82, 0.62], -0.08, a, 24);
            p.extend(bow([0.82, 0.62], [0.98, 0.22], -0.12, a, 8).into_iter().skip(1));
            dr.line(&p, false);
        }
        StrokeKind::Circle => {
            // a loose loop: 380°, a slow spiral so start and end do not meet
            let n = 64;
            let pts: Vec<P> = (0..=n)
                .map(|i| {
                    let t = i as f64 / n as f64;
                    let ang = (-160.0 + 380.0 * t).to_radians();
                    let r = 1.0 + 0.06 * t - 0.03;
                    [0.5 + 0.46 * r * ang.cos(), 0.5 + 0.42 * r * ang.sin()]
                })
                .collect();
            dr.line(&pts, false);
        }
        StrokeKind::Check => dr.line(&[[0.08, 0.55], [0.36, 0.88], [0.94, 0.1]], false),
        StrokeKind::Cross => {
            dr.line(&[[0.1, 0.1], [0.9, 0.9]], false);
            dr.line(&[[0.88, 0.12], [0.12, 0.86]], false);
        }
        StrokeKind::Burst => {
            for k in 0..9 {
                let ang = (k as f64 * 40.0 + 10.0).to_radians();
                let (r0, r1) = (0.22, if k % 2 == 0 { 0.46 } else { 0.38 });
                let (c, sn) = (ang.cos(), ang.sin());
                dr.line(&[[0.5 + c * r0 / a, 0.5 + sn * r0], [0.5 + c * r1 / a, 0.5 + sn * r1]], false);
            }
        }
        StrokeKind::Scribble => {
            let n = 7;
            let pts: Vec<P> = (0..=n * 2)
                .map(|i| {
                    let x = 0.06 + 0.88 * i as f64 / (n * 2) as f64;
                    [x, if i % 2 == 0 { 0.82 } else { 0.18 }]
                })
                .collect();
            dr.line(&pts, false);
        }
    }
    svg_hand(&dr, &s.hand)
}

/// An arrow.
#[must_use]
pub fn arrow(s: &ArrowSpec) -> String {
    let a = s.aspect.clamp(0.1, 20.0);
    let mut dr = Drawing::new(a);
    let shaft = bow(s.from, s.to, s.bend.clamp(-1.0, 1.0) * 0.5, a, 32);
    dr.line(&shaft, false);
    let len = shaft.windows(2).map(|w| ((w[1][0] - w[0][0]) * a).hypot(w[1][1] - w[0][1])).sum::<f64>();
    let size = (len * 0.12).clamp(0.04, 0.16);
    let n = shaft.len();
    head(&mut dr, shaft[n - 1], shaft[n - 3], s.head, size, a);
    if s.both {
        head(&mut dr, shaft[0], shaft[2], s.head, size, a);
    }
    svg_hand(&dr, &s.hand)
}

/// A bracket.
#[must_use]
pub fn bracket(s: &BracketSpec) -> String {
    let a = s.aspect.clamp(0.1, 20.0);
    let mut dr = Drawing::new(a);
    // drawn opening to the right in a unit square, then turned to face
    let shapes: Vec<(Vec<P>, bool)> = match s.kind {
        BracketKind::Square => vec![(vec![[0.72, 0.03], [0.3, 0.03], [0.3, 0.97], [0.72, 0.97]], false)],
        BracketKind::Round => vec![(arc([0.78, 0.5], [0.5, 0.47], 270.0, 90.0 + 360.0 - 360.0, 32), false)],
        BracketKind::Brace => {
            let mut p = arc([0.72, 0.18], [0.2, 0.16], 270.0, 180.0, 10);
            p.extend(arc([0.32, 0.36], [0.2, 0.14], 0.0, 90.0, 10).into_iter().skip(1));
            p.extend(arc([0.32, 0.64], [0.2, 0.14], 270.0, 360.0, 10).into_iter().skip(1));
            p.extend(arc([0.72, 0.82], [0.2, 0.16], 180.0, 90.0, 10).into_iter().skip(1));
            vec![(p, false)]
        }
        BracketKind::Corners => vec![
            (vec![[0.04, 0.24], [0.04, 0.04], [0.24, 0.04]], false),
            (vec![[0.76, 0.04], [0.96, 0.04], [0.96, 0.24]], false),
            (vec![[0.96, 0.76], [0.96, 0.96], [0.76, 0.96]], false),
            (vec![[0.24, 0.96], [0.04, 0.96], [0.04, 0.76]], false),
        ],
    };
    let turn = |p: P| -> P {
        match s.facing.as_str() {
            "left" => [1.0 - p[0], p[1]],
            "down" => [p[1], p[0]],
            "up" => [p[1], 1.0 - p[0]],
            _ => p,
        }
    };
    for (pts, closed) in shapes {
        let v: Vec<P> = pts.into_iter().map(turn).collect();
        dr.line(&v, closed);
    }
    svg_hand(&dr, &s.hand)
}

/// Where the ray from a node's centre toward `to` leaves its outline (unit box).
fn rim(n: &cue_contracts::craft::DiagramNode, to: P, aspect: f64) -> P {
    let (dx, dy) = ((to[0] - n.at[0]) * aspect, to[1] - n.at[1]);
    let l = dx.hypot(dy).max(1e-9);
    let (ux, uy) = (dx / l, dy / l);
    let (hw, hh) = (n.size[0] * aspect / 2.0, n.size[1] / 2.0);
    let t = match n.shape {
        NodeShape::Circle => 1.0 / ((ux / hw).powi(2) + (uy / hh).powi(2)).sqrt(),
        NodeShape::Diamond => 1.0 / (ux.abs() / hw + uy.abs() / hh),
        NodeShape::Box | NodeShape::Pill => (hw / ux.abs().max(1e-9)).min(hh / uy.abs().max(1e-9)),
    };
    // a little air between the line and the node
    let t = t + 0.012;
    [n.at[0] + ux * t / aspect, n.at[1] + uy * t]
}

fn outline(n: &cue_contracts::craft::DiagramNode, aspect: f64) -> Vec<P> {
    let [cx, cy] = n.at;
    let (hw, hh) = (n.size[0] / 2.0, n.size[1] / 2.0);
    match n.shape {
        NodeShape::Circle => arc([cx, cy], [hw, hh], 0.0, 360.0, 48).into_iter().take(48).collect(),
        NodeShape::Diamond => vec![[cx, cy - hh], [cx + hw, cy], [cx, cy + hh], [cx - hw, cy]],
        NodeShape::Pill | NodeShape::Box => {
            // rounded corners: a pill's radius is half its height, a box's a fifth
            let r = if n.shape == NodeShape::Pill { hh } else { hh.min(hw * aspect) * 0.4 };
            let (rx, ry) = (r / aspect, r);
            let mut p = Vec::new();
            for (c, a0) in [
                ([cx + hw - rx, cy - hh + ry], 270.0),
                ([cx + hw - rx, cy + hh - ry], 0.0),
                ([cx - hw + rx, cy + hh - ry], 90.0),
                ([cx - hw + rx, cy - hh + ry], 180.0),
            ] {
                p.extend(arc(c, [rx, ry], a0, a0 + 90.0, 8));
            }
            p
        }
    }
}

/// A diagram: (nodes, edges) layers.
#[must_use]
pub fn diagram(s: &DiagramSpec) -> (String, String) {
    let a = s.aspect.clamp(0.1, 20.0);
    let mut nodes = Drawing::new(a);
    for n in &s.nodes {
        nodes.line(&outline(n, a), true);
    }
    let mut edges = Drawing::new(a);
    for e in &s.edges {
        let (Some(f), Some(t)) = (s.nodes.iter().find(|n| n.id == e.from), s.nodes.iter().find(|n| n.id == e.to)) else {
            continue;
        };
        let (p0, p1) = (rim(f, t.at, a), rim(t, f.at, a));
        let shaft = bow(p0, p1, e.bend.clamp(-1.0, 1.0) * 0.5, a, 24);
        edges.line(&shaft, false);
        let len = ((p1[0] - p0[0]) * a).hypot(p1[1] - p0[1]);
        let k = shaft.len();
        head(&mut edges, shaft[k - 1], shaft[k - 3], e.head, (len * 0.14).clamp(0.025, 0.06), a);
    }
    (svg_hand(&nodes, &s.hand), svg_hand(&edges, &s.hand))
}

/// Monotone cubic (Fritsch–Carlson) through `pts` (x increasing), as dense points.
fn monotone(pts: &[P]) -> Vec<P> {
    let n = pts.len();
    if n < 3 {
        return pts.to_vec();
    }
    let d: Vec<f64> = pts.windows(2).map(|w| (w[1][1] - w[0][1]) / (w[1][0] - w[0][0]).max(1e-9)).collect();
    let mut m = vec![0.0; n];
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for i in 1..n - 1 {
        m[i] = if d[i - 1] * d[i] <= 0.0 { 0.0 } else { (d[i - 1] + d[i]) / 2.0 };
    }
    for i in 0..n - 1 {
        if d[i] == 0.0 {
            m[i] = 0.0;
            m[i + 1] = 0.0;
            continue;
        }
        let (al, be) = (m[i] / d[i], m[i + 1] / d[i]);
        let s = al * al + be * be;
        if s > 9.0 {
            let t = 3.0 / s.sqrt();
            m[i] = t * al * d[i];
            m[i + 1] = t * be * d[i];
        }
    }
    let mut out = Vec::new();
    for i in 0..n - 1 {
        let (x0, x1) = (pts[i][0], pts[i + 1][0]);
        let h = x1 - x0;
        for k in 0..12 {
            let t = k as f64 / 12.0;
            let (t2, t3) = (t * t, t * t * t);
            let y = (2.0 * t3 - 3.0 * t2 + 1.0) * pts[i][1]
                + (t3 - 2.0 * t2 + t) * h * m[i]
                + (-2.0 * t3 + 3.0 * t2) * pts[i + 1][1]
                + (t3 - t2) * h * m[i + 1];
            out.push([x0 + h * t, y]);
        }
    }
    out.push(pts[n - 1]);
    out
}

/// A round axis top: 1, 2, 2.5 or 5 × 10^k at or over `v`.
fn nice(v: f64) -> f64 {
    if v <= 0.0 {
        return 1.0;
    }
    let e = 10f64.powf(v.log10().floor());
    [1.0, 2.0, 2.5, 5.0, 10.0].iter().map(|m| m * e).find(|t| *t >= v - 1e-9).unwrap_or(10.0 * e)
}

/// A chart: the grid layer, then one layer per series.
///
/// # Errors
/// Empty series, too few values, negative values in a stacked chart.
pub fn chart(s: &ChartSpec) -> Result<Vec<(String, String)>, String> {
    let min_n = if s.kind == ChartKind::Radar { 3 } else { 2 };
    if s.series.is_empty() || s.series.iter().any(|v| v.len() < min_n) {
        return Err(format!("a {:?} chart needs ≥ 1 series of ≥ {min_n} values", s.kind));
    }
    if s.series.iter().flatten().any(|v| !v.is_finite() || *v < 0.0) {
        return Err("chart values are finite and ≥ 0".into());
    }
    let n = s.series.iter().map(Vec::len).max().unwrap_or(0);
    let a = s.aspect.clamp(0.3, 6.0);
    let data_max = if s.kind == ChartKind::StackedBar {
        (0..n).map(|i| s.series.iter().map(|v| v.get(i).copied().unwrap_or(0.0)).sum::<f64>()).fold(0.0, f64::max)
    } else {
        s.series.iter().flatten().copied().fold(0.0, f64::max)
    };
    let top = s.max.filter(|m| *m > 0.0).unwrap_or_else(|| nice(data_max));
    let (l, r, t, b) = (0.06 / a, 1.0 - 0.06 / a, 0.08, 0.92);
    let y_of = |v: f64| b - (v / top).clamp(0.0, 1.05) * (b - t);
    let mut layers = Vec::new();
    let mut grid = Drawing::new(a);
    if s.kind == ChartKind::Radar {
        let c = [0.5, 0.5];
        let rad = 0.42;
        let spoke = |i: usize, f: f64| {
            let ang = (-90.0 + 360.0 * i as f64 / n as f64).to_radians();
            [c[0] + ang.cos() * rad * f / a, c[1] + ang.sin() * rad * f]
        };
        for g in 1..=s.grid.max(1) {
            let f = f64::from(g) / f64::from(s.grid.max(1));
            grid.line(&(0..n).map(|i| spoke(i, f)).collect::<Vec<_>>(), true);
        }
        for i in 0..n {
            grid.line(&[c, spoke(i, 1.0)], false);
        }
        layers.push(("grid".to_owned(), svg_exact(&grid, false)));
        for (k, v) in s.series.iter().enumerate() {
            let mut d = Drawing::new(a);
            d.line(&(0..n).map(|i| spoke(i, v.get(i).copied().unwrap_or(0.0) / top)).collect::<Vec<_>>(), true);
            layers.push((format!("s{}", k + 1), svg_exact(&d, false)));
        }
        return Ok(layers);
    }
    // value grid and the baseline
    for g in 0..=s.grid {
        let y = y_of(top * f64::from(g) / f64::from(s.grid.max(1)));
        grid.line(&[[l, y], [r, y]], false);
        if s.grid == 0 {
            break;
        }
    }
    layers.push(("grid".to_owned(), svg_exact(&grid, false)));
    let slot = (r - l) / n as f64;
    let x_mid = |i: usize| l + slot * (i as f64 + 0.5);
    let mut stack = vec![0.0; n];
    for (k, v) in s.series.iter().enumerate() {
        let mut d = Drawing::new(a);
        match s.kind {
            ChartKind::Bar => {
                let ns = s.series.len() as f64;
                let bw = slot * 0.7 / ns;
                for (i, val) in v.iter().enumerate() {
                    let x0 = x_mid(i) - slot * 0.35 + bw * k as f64;
                    d.line(&[[x0, b], [x0, y_of(*val)], [x0 + bw * 0.86, y_of(*val)], [x0 + bw * 0.86, b]], true);
                }
            }
            ChartKind::StackedBar => {
                let bw = slot * 0.6;
                for (i, val) in v.iter().enumerate() {
                    let (lo, hi) = (stack[i], stack[i] + val);
                    stack[i] = hi;
                    let x0 = x_mid(i) - bw / 2.0;
                    d.line(&[[x0, y_of(lo)], [x0, y_of(hi)], [x0 + bw, y_of(hi)], [x0 + bw, y_of(lo)]], true);
                }
            }
            ChartKind::Line | ChartKind::Area => {
                let x_at = |i: usize| l + (r - l) * i as f64 / (v.len() - 1) as f64;
                let pts: Vec<P> = v.iter().enumerate().map(|(i, val)| [x_at(i), y_of(*val)]).collect();
                let pts = if s.smooth { monotone(&pts) } else { pts };
                if s.kind == ChartKind::Area {
                    let mut p = pts.clone();
                    p.push([r, b]);
                    p.push([l, b]);
                    d.line(&p, true);
                } else {
                    d.line(&pts, false);
                }
            }
            ChartKind::Radar => {}
        }
        layers.push((format!("s{}", k + 1), svg_exact(&d, false)));
    }
    Ok(layers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cue_contracts::ids::Name;

    fn name(s: &str) -> Name {
        Name::parse(s).unwrap_or_else(|e| panic!("{e}"))
    }

    #[test]
    fn every_stroke_parses_in_the_engine_subset() {
        for kind in [
            StrokeKind::Underline,
            StrokeKind::Swoosh,
            StrokeKind::Circle,
            StrokeKind::Strike,
            StrokeKind::Check,
            StrokeKind::Cross,
            StrokeKind::Burst,
            StrokeKind::Scribble,
        ] {
            let svg = stroke(&StrokeSpec { name: name("s"), kind, aspect: 3.0, hand: Hand { passes: 2, ..Hand::default() } });
            let art = cue_core::kit::parse_svg(&svg).unwrap_or_else(|e| panic!("{kind:?}: {e}\n{svg}"));
            assert!(!art.paths.is_empty());
        }
    }

    #[test]
    fn the_same_seed_redraws_the_same_line() {
        let s = StrokeSpec { name: name("u"), kind: StrokeKind::Underline, aspect: 5.0, hand: Hand::default() };
        assert_eq!(stroke(&s), stroke(&s));
        let t = StrokeSpec { hand: Hand { seed: 9, ..Hand::default() }, ..s.clone() };
        assert_ne!(stroke(&s), stroke(&t));
    }

    #[test]
    fn charts_layer_and_scale() {
        let c = ChartSpec {
            name: name("rev"),
            kind: ChartKind::Bar,
            series: vec![vec![3.0, 7.0, 4.0], vec![1.0, 2.0, 9.0]],
            max: None,
            smooth: false,
            grid: 4,
            aspect: 16.0 / 9.0,
        };
        let l = chart(&c).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(l.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), ["grid", "s1", "s2"]);
        for (_, svg) in &l {
            cue_core::kit::parse_svg(svg).unwrap_or_else(|e| panic!("{e}"));
        }
        assert_eq!(nice(9.0), 10.0);
        assert_eq!(nice(23.0), 25.0);
        assert!(chart(&ChartSpec { series: vec![vec![1.0]], ..c }).is_err());
    }
}
