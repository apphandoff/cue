//! The typography-aware layout solver behind moving captions: it sets a lockup (lines of
//! mixed-style runs) against the speaker's tracked face, head and silhouette, measuring every
//! run by its real shaped and rasterised ink, so stacks sit tight, nothing collides and no
//! front-layer word ever lands on the face.
//!
//! Units are the scene's: frame heights, origin at the frame centre, y up. A placed run's
//! `offset` is where its text node (anchored at `frame.center`) goes; the solver accounts for
//! the gap between a block's box and its ink, so the ink, not the box, lands where asked.

use cue_contracts::cfg::style::FontSpec;

use crate::fonts::FontLibrary;
use crate::raster::TextLayer;
use crate::textblock::{self as tb, Part, Spec};

/// The reference size runs are measured at, in pixels.
const MEASURE_PX: f32 = 200.0;

/// How a lockup is set against the subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// One or two lines, huge, behind the head (occluded by the subject matte).
    BehindHero,
    /// A tight stack of mixed weights and sizes in the free band above or below the face.
    MixedStack,
    /// Runs split to either side of the face at eye height.
    AroundSubject,
    /// Words scattered at several depths around the subject.
    DepthCluster,
    /// Words turned 90° along the frame edges.
    EdgeWrap,
    /// One word at a time on one spot, each replacing the last.
    WordFlash,
}

impl Mode {
    /// Parse a mode from its plan name.
    #[must_use]
    pub fn parse(s: &str) -> Option<Mode> {
        Some(match s {
            "behind-hero" => Mode::BehindHero,
            "mixed-stack" => Mode::MixedStack,
            "around-subject" => Mode::AroundSubject,
            "3d-depth-cluster" | "depth-cluster" => Mode::DepthCluster,
            "edge-wrap" => Mode::EdgeWrap,
            "word-flash" => Mode::WordFlash,
            _ => return None,
        })
    }
}

/// One run of a lockup.
#[derive(Debug, Clone)]
pub struct RunIn {
    pub text: String,
    pub font: FontSpec,
    pub fallbacks: Vec<String>,
    /// Size relative to the lockup's base size (0.55..3.2).
    pub scale: f64,
    /// Letter spacing in em (down to -0.08).
    pub tracking: f64,
    /// Which line of the lockup the run sits on (0 first).
    pub line: usize,
    /// Depth toward the camera (frame heights); the depth cluster sets it when 0.
    pub z: f64,
}

/// The subject as the frame shows it, scene units, `[x0, y0, x1, y1]` with y up.
#[derive(Debug, Clone, Copy, Default)]
pub struct Subject {
    pub face: Option<[f64; 4]>,
    pub head: Option<[f64; 4]>,
    /// The person's silhouette bounds (the matte's box).
    pub body: Option<[f64; 4]>,
}

/// Where the solver may set type.
#[derive(Debug, Clone, Copy)]
pub struct Frame {
    /// Width over height.
    pub aspect: f64,
    /// Inset from the left and right edges, frame heights.
    pub side: f64,
    /// Top and bottom of the usable band (y up), clear of platform UI.
    pub top: f64,
    pub bottom: f64,
}

impl Frame {
    /// The reels safe band for an `aspect` frame.
    #[must_use]
    pub fn reels(aspect: f64) -> Frame {
        if aspect < 1.0 {
            Frame { aspect, side: 0.035, top: 0.43, bottom: -0.36 }
        } else {
            Frame { aspect, side: 0.06, top: 0.40, bottom: -0.36 }
        }
    }
    fn x0(&self) -> f64 {
        -self.aspect / 2.0 + self.side
    }
    fn x1(&self) -> f64 {
        self.aspect / 2.0 - self.side
    }
    fn width(&self) -> f64 {
        self.x1() - self.x0()
    }
}

/// A run as set: its node `size` and `offset`, its rotation and depth, and its ink box.
#[derive(Debug, Clone)]
pub struct RunOut {
    pub size: f64,
    pub offset: [f64; 2],
    pub rotation: f64,
    pub z: f64,
    /// Ink bounds in scene units, `[x0, y0, x1, y1]`.
    pub ink: [f64; 4],
    /// Whether the run sits behind the subject.
    pub behind: bool,
}

/// A solved lockup and what was checked.
#[derive(Debug, Clone)]
pub struct Solved {
    pub runs: Vec<RunOut>,
    /// Pairs of runs whose ink overlaps (should be empty).
    pub collisions: Vec<(usize, usize)>,
    /// Front-layer runs whose ink overlaps the face (should be empty).
    pub face_hits: Vec<usize>,
    /// Runs whose ink leaves the frame.
    pub out_of_frame: Vec<usize>,
}

/// A run's ink measured at `MEASURE_PX`: width, height, and the ink centre's offset from the
/// raster centre (x right, y down, pixels).
#[derive(Debug, Clone, Copy)]
struct Ink {
    w: f64,
    h: f64,
    dx: f64,
    dy: f64,
}

/// Errors from measuring a run.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct LockupError(pub String);

fn measure(lib: &FontLibrary, r: &RunIn) -> Result<Ink, LockupError> {
    let spec = Spec {
        font: &r.font,
        fallbacks: &r.fallbacks,
        text: &r.text,
        highlight: None,
        accent: None,
        size_px: MEASURE_PX,
        max_w: f32::MAX,
        max_lines: 1,
        node: "lockup",
        tracking: r.tracking as f32,
        run: true,
    };
    let (block, _) = tb::layout(lib, &spec).map_err(|d| LockupError(d.to_string()))?;
    let ras = tb::raster(&block, Part::Base, TextLayer::Type, 1.0);
    let (w, h) = (ras.w as usize, ras.h as usize);
    let (mut x0, mut y0, mut x1, mut y1) = (usize::MAX, usize::MAX, 0usize, 0usize);
    for y in 0..h {
        for x in 0..w {
            if ras.rgba[(y * w + x) * 4 + 3] > 24 {
                x0 = x0.min(x);
                x1 = x1.max(x);
                y0 = y0.min(y);
                y1 = y1.max(y);
            }
        }
    }
    if x0 == usize::MAX {
        return Err(LockupError(format!("`{}` has no ink", r.text)));
    }
    let (iw, ih) = ((x1 + 1 - x0) as f64, (y1 + 1 - y0) as f64);
    let (cx, cy) = (x0 as f64 + iw / 2.0, y0 as f64 + ih / 2.0);
    Ok(Ink { w: iw, h: ih, dx: cx - w as f64 / 2.0, dy: cy - h as f64 / 2.0 })
}

fn overlap(a: &[f64; 4], b: &[f64; 4], pad: f64) -> bool {
    a[0] < b[2] + pad && b[0] < a[2] + pad && a[1] < b[3] + pad && b[1] < a[3] + pad
}

/// Set `runs` in `mode` against `subject` inside `frame`.
///
/// # Errors
/// A run does not shape or has no ink.
/// The tallest a front line's ink may stand, frame heights.
const FRONT_LINE_MAX: f64 = 0.15;

pub fn solve(lib: &FontLibrary, runs: &[RunIn], mode: Mode, subject: &Subject, frame: &Frame) -> Result<Solved, LockupError> {
    let inks: Vec<Ink> = runs.iter().map(|r| measure(lib, r)).collect::<Result<_, _>>()?;
    // per-em ink sizes (frame heights per unit of node size)
    let em = |i: usize| (inks[i].w / f64::from(MEASURE_PX), inks[i].h / f64::from(MEASURE_PX));
    let face = subject.face.or(subject.head);
    let head = subject.head.or(subject.face);
    let mut out: Vec<RunOut> = Vec::with_capacity(runs.len());
    // place run i with its ink centred at c at node size s
    let put = |i: usize, s: f64, c: [f64; 2], rot: f64, z: f64, behind: bool| -> RunOut {
        let (ew, eh) = em(i);
        let k = s / f64::from(MEASURE_PX);
        // the node centre is the raster centre: the ink sits dx right and dy down of it
        let (dx, dy) = (inks[i].dx * k, -inks[i].dy * k);
        let (hw, hh) = if rot.abs() > 45.0 { (eh * s / 2.0, ew * s / 2.0) } else { (ew * s / 2.0, eh * s / 2.0) };
        let (odx, ody) = if rot.abs() > 45.0 {
            let (si, co) = rot.to_radians().sin_cos();
            (dx * co - dy * si, dx * si + dy * co)
        } else {
            (dx, dy)
        };
        RunOut {
            size: s,
            offset: [c[0] - odx, c[1] - ody],
            rotation: rot,
            z,
            ink: [c[0] - hw, c[1] - hh, c[0] + hw, c[1] + hh],
            behind,
        }
    };
    let lines: usize = runs.iter().map(|r| r.line + 1).max().unwrap_or(1);
    match mode {
        Mode::MixedStack | Mode::BehindHero => {
            // each line's width per unit base size, its runs side by side with a word gap
            let gap = 0.22;
            let line_w = |l: usize| -> f64 {
                let idx: Vec<usize> = (0..runs.len()).filter(|&i| runs[i].line == l).collect();
                idx.iter().map(|&i| em(i).0 * runs[i].scale).sum::<f64>()
                    + gap * 0.5 * idx.len().saturating_sub(1) as f64
            };
            let line_h = |l: usize| -> f64 {
                (0..runs.len()).filter(|&i| runs[i].line == l).map(|i| em(i).1 * runs[i].scale).fold(0.0, f64::max)
            };
            let mut behind = mode == Mode::BehindHero;
            let widest = (0..lines).map(line_w).fold(0.0, f64::max).max(1e-6);
            // stack spacing: a tight gap, a share of the smaller neighbour's cap height
            let gap_k = if behind { 0.10 } else { 0.14 };
            let total_h = |base: f64| -> f64 {
                let hs: Vec<f64> = (0..lines).map(|l| line_h(l) * base).collect();
                hs.iter().sum::<f64>()
                    + hs.windows(2).map(|w| w[0].min(w[1]) * gap_k).sum::<f64>()
            };
            let target_w = if behind { frame.width() * 1.02 } else { frame.width() * 0.94 };
            let mut base = target_w / widest;
            // where the block may go: behind the head, or the larger free band above/below the face
            let (band_top, band_bot, centre_y) = if behind {
                // the crown: the face box's top (the head track runs tall over the hair)
                let h = head.unwrap_or([-0.1, 0.0, 0.1, 0.3]);
                (frame.top + 0.04, frame.bottom, h[3])
            } else {
                match face {
                    Some(f) => {
                        let above = frame.top - (f[3] + 0.02);
                        let below = (f[1] - 0.025) - frame.bottom;
                        if below >= above {
                            (f[1] - 0.025, frame.bottom, f64::NAN)
                        } else {
                            (frame.top, f[3] + 0.02, f64::NAN)
                        }
                    }
                    None => (frame.top, frame.bottom, f64::NAN),
                }
            };
            let (mut band_top, mut band_bot, mut centre_y) = (band_top, band_bot, centre_y);
            // a tight shot leaves no room in front: the stack goes behind the head instead, set
            // big above it and sinking behind the crown, the way an editor would lock it up
            if !behind && band_top - band_bot < 0.10 && head.is_some() {
                behind = true;
                let h = head.unwrap_or([-0.1, 0.0, 0.1, 0.3]);
                (band_top, band_bot, centre_y) = (frame.top + 0.04, frame.bottom, h[3]);
            }
            // a front line never towers: a compressed display set to the frame's width would stand
            // a third of the frame tall and bury the speaker's chest (with no speaker, as on a
            // paper card, the type may fill the frame)
            if !behind && head.is_some() {
                let tallest = (0..lines).map(line_h).fold(0.0, f64::max);
                if tallest * base > FRONT_LINE_MAX {
                    base = FRONT_LINE_MAX / tallest.max(1e-6);
                }
            }
            let avail = (band_top - band_bot).max(0.05);
            if total_h(base) > avail {
                base *= avail / total_h(base);
            }
            // a behind stack: only the last line may sink behind the crown, by under half its
            // height, so every word stays readable; the rest stands in the band above the head
            let stack_behind = behind && lines > 1;
            if stack_behind {
                let room = (band_top - centre_y).max(0.04);
                let need = total_h(base) - 0.45 * line_h(lines - 1) * base;
                if need > room {
                    base *= room / need;
                }
            }
            let th = total_h(base);
            // front stacks hug the face side of their band; the hero centres on the head
            let top = if stack_behind {
                centre_y + th - 0.45 * line_h(lines - 1) * base
            } else if behind {
                // the block's lower third sinks behind the crown; the rest stands clear above it
                (centre_y + th * 0.72).min(band_top).max(centre_y + th * 0.5)
            } else if band_top < 0.2 && face.is_some_and(|f| band_top <= f[1]) {
                band_top
            } else {
                band_bot + th
            };
            let mut y = top;
            for l in 0..lines {
                let lh = line_h(l) * base;
                let cy = y - lh / 2.0;
                let idx: Vec<usize> = (0..runs.len()).filter(|&i| runs[i].line == l).collect();
                let lw = line_w(l) * base;
                let mut x = -lw / 2.0;
                for &i in &idx {
                    let s = base * runs[i].scale;
                    let w = em(i).0 * s;
                    // runs on a line share a cap line: smaller runs sit on the line's baseline
                    let h = em(i).1 * s;
                    let c = [x + w / 2.0, cy - (lh - h) / 2.0];
                    out.push((i, put(i, s, c, 0.0, runs[i].z, behind)).1);
                    x += w + gap * 0.5 * base;
                }
                y -= lh + if l + 1 < lines { line_h(l).min(line_h(l + 1)) * base * gap_k } else { 0.0 };
            }
            // keep input order
            let mut ordered = vec![None; runs.len()];
            let mut k = 0;
            for l in 0..lines {
                for i in (0..runs.len()).filter(|&i| runs[i].line == l) {
                    ordered[i] = Some(out[k].clone());
                    k += 1;
                }
            }
            out = ordered.into_iter().flatten().collect();
        }
        Mode::AroundSubject => {
            let f = face.unwrap_or([-0.08, 0.02, 0.08, 0.22]);
            let cy = (f[1] + f[3]) / 2.0;
            let pad = 0.025;
            for (i, r) in runs.iter().enumerate() {
                let left = i % 2 == 0;
                let room = if left { f[0] - pad - frame.x0() } else { frame.x1() - (f[2] + pad) };
                let (ew, eh) = em(i);
                let s = (room / ew).min(0.16 * r.scale / eh).max(0.02);
                let w = ew * s;
                let row = (i / 2) as f64;
                let c = if left { [f[0] - pad - w / 2.0, cy - row * eh * s * 1.15] } else { [f[2] + pad + w / 2.0, cy - row * eh * s * 1.15] };
                out.push(put(i, s, c, 0.0, r.z, false));
            }
        }
        Mode::DepthCluster => {
            // the stack's layout, then each line pushed to its own depth and stepped sideways, so
            // the camera's parallax and the lens's focus pull the cluster apart in Z
            let flat = solve(lib, runs, Mode::MixedStack, subject, frame)?;
            let depths = [0.20, -0.30, 0.05, -0.15, 0.30];
            let steps = [-0.05, 0.06, -0.02, 0.04, -0.06];
            for (i, mut o) in flat.runs.into_iter().enumerate() {
                let z = if runs[i].z == 0.0 { depths[i % depths.len()] } else { runs[i].z };
                let half = (o.ink[2] - o.ink[0]) / 2.0;
                let room = (frame.x1() - half).max(0.0);
                let cx = (o.ink[0] + o.ink[2]) / 2.0;
                let nx = (cx + steps[i % steps.len()] * frame.aspect).clamp(-room, room);
                let dx = nx - cx;
                o.offset[0] += dx;
                o.ink[0] += dx;
                o.ink[2] += dx;
                o.z = z;
                out.push(o);
            }
        }
        Mode::EdgeWrap => {
            // even runs climb the left edge, odd runs descend the right; each edge's length is
            // shared by its runs, reading top to bottom
            let span = (frame.top - frame.bottom) * 0.92;
            for (i, r) in runs.iter().enumerate() {
                let left = i % 2 == 0;
                let side: Vec<usize> = (0..runs.len()).filter(|j| (j % 2 == 0) == left).collect();
                let k = side.len().max(1) as f64;
                let slot = side.iter().position(|&j| j == i).unwrap_or(0) as f64;
                let seg = span / k;
                let (ew, eh) = em(i);
                let s = (seg * 0.94 / ew).min(0.12 * r.scale / eh).max(0.02);
                let x = if left { frame.x0() + eh * s / 2.0 } else { frame.x1() - eh * s / 2.0 };
                let y = frame.top - (frame.top - frame.bottom - span) / 2.0 - seg * (slot + 0.5);
                out.push(put(i, s, [x, y], if left { 90.0 } else { -90.0 }, r.z, false));
            }
        }
        Mode::WordFlash => {
            let y = face.map_or(-0.12, |f| (f[1] - 0.12).max(frame.bottom + 0.1));
            for (i, r) in runs.iter().enumerate() {
                let (ew, eh) = em(i);
                let s = (frame.width() * 0.9 / ew).min(0.22 * r.scale / eh).max(0.02);
                let mut o = put(i, s, [0.0, y], 0.0, r.z, false);
                // flashes never sit on the face: lift above the band if they would
                if let Some(f) = face
                    && overlap(&o.ink, &f, 0.0)
                {
                    let shift = f[1] - 0.02 - o.ink[3];
                    o.offset[1] += shift;
                    o.ink[1] += shift;
                    o.ink[3] += shift;
                }
                out.push(o);
            }
        }
    }
    let flash = mode == Mode::WordFlash;
    let mut collisions = Vec::new();
    if !flash {
        for i in 0..out.len() {
            for j in i + 1..out.len() {
                if overlap(&out[i].ink, &out[j].ink, -0.002) {
                    collisions.push((i, j));
                }
            }
        }
    }
    let face_hits = match face {
        Some(f) => (0..out.len()).filter(|&i| !out[i].behind && overlap(&out[i].ink, &f, 0.0)).collect(),
        None => vec![],
    };
    let out_of_frame = (0..out.len())
        .filter(|&i| {
            let b = out[i].ink;
            b[0] < -frame.aspect / 2.0 || b[2] > frame.aspect / 2.0 || b[1] < -0.5 || b[3] > 0.5
        })
        .collect();
    Ok(Solved { runs: out, collisions, face_hits, out_of_frame })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::path::Path;

    fn lib() -> FontLibrary {
        FontLibrary::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library/fonts")).unwrap()
    }

    fn run(text: &str, family: &str, weight: Option<u16>, italic: bool, scale: f64, line: usize) -> RunIn {
        RunIn {
            text: text.into(),
            font: FontSpec { family: family.into(), weight, italic },
            fallbacks: vec![],
            scale,
            tracking: -0.04,
            line,
            z: 0.0,
        }
    }

    #[test]
    fn a_mixed_stack_never_collides_or_touches_the_face() {
        let lib = lib();
        let runs = vec![
            run("STOP", "Inter Display", Some(900), false, 1.0, 0),
            run("waiting", "Instrument Serif", None, true, 0.8, 1),
            run("FOR IT", "Noto Sans Condensed", Some(900), false, 1.2, 2),
        ];
        let subject = Subject { face: Some([-0.09, 0.02, 0.09, 0.24]), head: Some([-0.11, 0.0, 0.11, 0.30]), body: None };
        for aspect in [9.0 / 16.0, 16.0 / 9.0] {
            let s = solve(&lib, &runs, Mode::MixedStack, &subject, &Frame::reels(aspect)).unwrap();
            assert!(s.collisions.is_empty(), "{aspect}: {:?}", s.collisions);
            assert!(s.face_hits.is_empty(), "{aspect}: {:?}", s.face_hits);
            assert!(s.out_of_frame.is_empty(), "{aspect}: {:?}", s.runs);
        }
    }

    #[test]
    fn every_mode_keeps_front_type_off_the_face() {
        let lib = lib();
        let runs = vec![
            run("REAL", "Inter Display", Some(900), false, 1.0, 0),
            run("change", "Instrument Serif", None, true, 1.0, 0),
            run("TAKES", "Noto Sans Condensed", Some(900), false, 1.0, 1),
        ];
        let subject = Subject { face: Some([-0.09, 0.02, 0.09, 0.24]), head: None, body: None };
        for m in [Mode::AroundSubject, Mode::DepthCluster, Mode::EdgeWrap, Mode::WordFlash] {
            let s = solve(&lib, &runs, m, &subject, &Frame::reels(9.0 / 16.0)).unwrap();
            assert!(s.face_hits.is_empty(), "{m:?}: {:?}", s.runs);
            assert!(s.collisions.is_empty(), "{m:?}: {:?}", s.collisions);
        }
    }
}
