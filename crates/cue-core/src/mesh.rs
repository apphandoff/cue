//! Card geometry (v1 §2.4): every card is a plane in its own frame (frame heights from its
//! centre, x right, y up, z toward the camera), optionally deformed into a 3D mesh, then rolled
//! (`rotation`), pitched (`tilt`) and yawed (`spin`) before the compositor projects it.
//!
//! Deforms are pure functions of (kind, amount, size, local point, time): deterministic, and
//! the same on preview and export (00 invariants 2, 3).

use cue_contracts::doc::node::Deform;

/// Grid resolution of a deformed card: columns × rows of quads.
pub const GRID: (usize, usize) = (48, 32);

/// The page-curl cylinder radius as a fraction of the card's height.
const CURL_RADIUS: f64 = 0.075;
/// The angle of a curl's fold line off vertical, degrees (pages turn from the lower corner).
const CURL_SLANT: f64 = 14.0;

/// One deformed card: its kind, amount, size and the time (seconds) for travelling waves.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shape {
    pub kind: Deform,
    pub amount: f64,
    pub size: [f64; 2],
    pub t: f64,
}

impl Shape {
    /// The deformed position of a card-local point `(x, y)` on the flat card.
    #[must_use]
    pub fn at(&self, x: f64, y: f64) -> [f64; 3] {
        let [w, h] = self.size;
        let a = self.amount;
        match self.kind {
            Deform::Bend => {
                // a cylinder about the vertical axis: a > 0 wraps toward the viewer (a curved
                // wall seen from inside), a < 0 away (a can); |a| = 1 is half a turn
                let theta = a * std::f64::consts::PI;
                if theta.abs() < 1e-6 {
                    return [x, y, 0.0];
                }
                let r = w / theta;
                let phi = x / r;
                [r * phi.sin(), y, r * (1.0 - phi.cos())]
            }
            Deform::Curl => {
                // a page turning over from its right edge round a slanted cylinder that rolls
                // left as the amount grows; at 1 the page lies turned over, mirrored
                let r = CURL_RADIUS * h;
                let (s, c) = CURL_SLANT.to_radians().sin_cos();
                // into the fold's frame: u across the fold, v along it
                let u = x * c + y * s;
                let v = -x * s + y * c;
                let span = (w * c + h * s) / 2.0;
                let fold = span - a.clamp(0.0, 1.0) * (2.0 * span + std::f64::consts::PI * r);
                let d = u - fold;
                let (u2, z) = if d <= 0.0 {
                    (u, 0.0)
                } else if d <= std::f64::consts::PI * r {
                    let phi = d / r;
                    (fold + r * phi.sin(), r * (1.0 - phi.cos()))
                } else {
                    (fold - (d - std::f64::consts::PI * r), 2.0 * r)
                };
                [u2 * c - v * s, u2 * s + v * c, z]
            }
            Deform::Wave => {
                // cloth pinned at its left edge: a travelling ripple whose height grows with
                // the distance from the pin, with a slower cross-wave
                let pin = ((x + w / 2.0) / w).clamp(0.0, 1.0);
                let k = 2.0 * std::f64::consts::PI * 1.6 / w;
                let phase = k * x - 2.0 * std::f64::consts::PI * 1.1 * self.t + 0.9 * (y / h);
                let amp = a * 0.09 * h * pin.powf(1.2);
                let z = amp * phase.sin() + amp * 0.35 * (0.5 * phase + 1.7 * y / h).sin();
                // the cloth shortens where it ripples (it does not stretch)
                let dx = -amp * 0.18 * (phase.cos() * k * amp).abs();
                [x + dx * pin, y + amp * 0.12 * (phase * 0.5).cos(), z]
            }
            Deform::Bulge => {
                let nx = (2.0 * x / w).clamp(-1.0, 1.0);
                let ny = (2.0 * y / h).clamp(-1.0, 1.0);
                let z = a * 0.12 * w.min(h) * (1.0 - nx * nx) * (1.0 - ny * ny);
                [x, y, z]
            }
        }
    }

    /// The surface normal at a card-local point (finite differences of [`Shape::at`]).
    #[must_use]
    pub fn normal(&self, x: f64, y: f64) -> [f64; 3] {
        let e = 1e-4 * self.size[1].max(1e-3);
        let px = sub(self.at(x + e, y), self.at(x - e, y));
        let py = sub(self.at(x, y + e), self.at(x, y - e));
        norm(cross(px, py))
    }
}

/// Roll (`rotation`), pitch (`tilt`) and yaw (`spin`), degrees, applied in that order to a
/// card-local vector.
#[must_use]
pub fn orient(v: [f64; 3], rotation: f64, tilt: f64, spin: f64) -> [f64; 3] {
    let (sr, cr) = rotation.to_radians().sin_cos();
    let (st, ct) = tilt.to_radians().sin_cos();
    let (ss, cs) = spin.to_radians().sin_cos();
    let [x, y, z] = v;
    let (x, y) = (x * cr - y * sr, x * sr + y * cr);
    let (y, z) = (y * ct - z * st, y * st + z * ct);
    let (x, z) = (x * cs + z * ss, -x * ss + z * cs);
    [x, y, z]
}

/// The light a deformed card's faces catch, in view space (up-left, toward the viewer).
const LIGHT: [f64; 3] = [-0.34, 0.52, 0.78];

/// Per-vertex shade of a mesh card with view-space normal `n`: positive on the front face,
/// negative on the back (the card's back stock).
#[must_use]
pub fn shade(n: [f64; 3]) -> f64 {
    let front = n[2] >= 0.0;
    let nf = if front { n } else { [-n[0], -n[1], -n[2]] };
    let l = norm(LIGHT);
    let lambert = (nf[0] * l[0] + nf[1] * l[1] + nf[2] * l[2]).max(0.0);
    let s = 0.58 + 0.42 * lambert;
    if front { s } else { -s * 0.92 }
}

fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn norm(v: [f64; 3]) -> [f64; 3] {
    let m = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt().max(1e-12);
    [v[0] / m, v[1] / m, v[2] / m]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(kind: Deform, amount: f64) -> Shape {
        Shape { kind, amount, size: [0.6, 0.8], t: 0.0 }
    }

    #[test]
    fn zero_amount_is_flat() {
        for k in [Deform::Bend, Deform::Curl, Deform::Wave, Deform::Bulge] {
            let s = shape(k, 0.0);
            for (x, y) in [(-0.3, -0.4), (0.0, 0.0), (0.3, 0.4), (0.1, -0.2)] {
                let p = s.at(x, y);
                assert!((p[0] - x).abs() < 1e-9 && (p[1] - y).abs() < 1e-9 && p[2].abs() < 1e-9, "{k:?} {p:?}");
            }
        }
    }

    #[test]
    fn bend_keeps_arc_length_and_curls_toward_the_viewer() {
        let s = shape(Deform::Bend, 0.5);
        let n = 200;
        let len: f64 = (0..n)
            .map(|i| {
                let x0 = -0.3 + 0.6 * f64::from(i) / f64::from(n);
                let x1 = -0.3 + 0.6 * f64::from(i + 1) / f64::from(n);
                let d = sub(s.at(x1, 0.0), s.at(x0, 0.0));
                (d[0] * d[0] + d[2] * d[2]).sqrt()
            })
            .sum();
        assert!((len - 0.6).abs() < 1e-4, "{len}");
        assert!(s.at(0.3, 0.0)[2] > 0.05 && s.at(0.0, 0.0)[2].abs() < 1e-12);
    }

    #[test]
    fn a_full_curl_turns_the_page_over_to_the_left() {
        let s = shape(Deform::Curl, 1.0);
        let p = s.at(0.25, 0.0);
        assert!(p[0] < -0.3, "the right edge lands left of the spine: {p:?}");
        assert!(p[2] > 0.0);
        // and its normal faces away: the back of the page shows
        assert!(s.normal(0.25, 0.0)[2] < 0.0);
        // half way the left part is still flat
        let h = shape(Deform::Curl, 0.4);
        assert!(h.at(-0.25, 0.0)[2].abs() < 1e-12);
    }

    #[test]
    fn orient_matches_the_flat_card_projection() {
        // roll then pitch, as the compositor always did for flat cards
        let v = orient([0.2, 0.1, 0.0], 30.0, 20.0, 0.0);
        let (sr, cr) = 30f64.to_radians().sin_cos();
        let (rx, ry) = (0.2 * cr - 0.1 * sr, 0.2 * sr + 0.1 * cr);
        let (st, ct) = 20f64.to_radians().sin_cos();
        assert!((v[0] - rx).abs() < 1e-12 && (v[1] - ry * ct).abs() < 1e-12 && (v[2] - ry * st).abs() < 1e-12);
        // a quarter yaw turns +x into −z (the right edge swings away)
        let y = orient([1.0, 0.0, 0.0], 0.0, 0.0, 90.0);
        assert!((y[2] + 1.0).abs() < 1e-12);
    }
}
