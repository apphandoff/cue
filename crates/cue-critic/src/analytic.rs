//! Gate 1 (09 §2): exact lookups over the compiled IR, every frame. Text boxes come from
//! [`cue_core::textblock::place`], the function the compositor draws with; tracked obstacles
//! (face, hands, mic, body bands, the source's own burnt-in text) are mapped through the beat's
//! plate exactly as the solver maps anchors. Rendered pixels are read only for contrast.

use std::collections::{BTreeMap, HashMap};

use cue_contracts::codes::Code;
use cue_contracts::critic::{Finding, GateNo};
use cue_contracts::doc::node::AnimProp;
use cue_contracts::doc::values::{Shadow, Side};
use cue_contracts::ids::NodeId;
use cue_contracts::time::Ticks;
use cue_core::solver::{Solver, plate_point, source_aspect, to_scene};
use cue_core::textblock::{self as tb, Placed, SAFE_W};
use cue_doc::ir::{IrBeat, IrEase, IrKind, IrMotion, IrNode, Rgba};

use crate::{Scene, finding};

/// Platform UI zones of a vertical reel (02 §6): top 12 %, bottom 20 %, the right rail 12 %.
const REEL_TOP: f64 = 0.12;
const REEL_BOTTOM: f64 = 0.20;
const REEL_RAIL: f64 = 0.12;
/// A landscape frame keeps text inside 5 % of the top and bottom edges.
const WIDE_EDGE: f64 = 0.05;
/// The face box grows 10 % before text may not touch it.
const FACE_GROW: f64 = 0.10;
/// Zone text over more than this share of its area on the body (and not set behind it) collides.
const BODY_SHARE: f64 = 0.5;
/// A pop more than this many frames from the hit it cites is off the beat ...
const OFFBEAT_FRAMES: f64 = 3.0;
/// ... when that hit is within this window (seconds); further away it cites nothing.
const CITE_WINDOW: f64 = 0.5;
/// Display type (size in frame heights at or above this) needs 3:1, body type 4.5:1.
const DISPLAY_SIZE: f64 = 0.07;

/// An axis-aligned box in scene units (frame height 1, origin at the centre, y up).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Rect {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

impl Rect {
    fn centred(c: [f64; 2], s: [f64; 2]) -> Rect {
        Rect { x0: c[0] - s[0] / 2.0, y0: c[1] - s[1] / 2.0, x1: c[0] + s[0] / 2.0, y1: c[1] + s[1] / 2.0 }
    }
    fn area(self) -> f64 {
        (self.x1 - self.x0).max(0.0) * (self.y1 - self.y0).max(0.0)
    }
    fn inter(self, o: Rect) -> f64 {
        Rect { x0: self.x0.max(o.x0), y0: self.y0.max(o.y0), x1: self.x1.min(o.x1), y1: self.y1.min(o.y1) }.area()
    }
    fn grow(self, k: f64) -> Rect {
        let (dx, dy) = ((self.x1 - self.x0) * k / 2.0, (self.y1 - self.y0) * k / 2.0);
        Rect { x0: self.x0 - dx, y0: self.y0 - dy, x1: self.x1 + dx, y1: self.y1 + dy }
    }
}

/// What kind of obstacle an anchor is to text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Obstacle {
    /// Face, hands, mic, the source's own text: any overlap collides.
    Hard,
    /// A body band: collides only when it covers most of the text.
    Body,
}

fn obstacle(name: &str) -> Option<Obstacle> {
    if name == "subject.face"
        || name.starts_with("subject.hand")
        || name.starts_with("prop.mic")
        || name.starts_with("source.text.")
    {
        Some(Obstacle::Hard)
    } else if name.starts_with("subject.body.") {
        Some(Obstacle::Body)
    } else {
        None
    }
}

/// The condition a node is in at a frame; runs of these become findings.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Cond {
    Collide(String),
    Body,
    Safe,
    Placement,
}

/// Is an ease linear (or constant speed), i.e. slop on a visible move?
fn is_linear(solver: &Solver<'_>, e: &IrEase) -> bool {
    match e {
        IrEase::ConstantSpeed => true,
        IrEase::Curve(c) => [0.2, 0.5, 0.8].iter().all(|p| (solver.curve(c, *p) - p).abs() < 0.01),
        IrEase::Spring(_) | IrEase::LinearOpacityRamp => false,
    }
}

fn visible_prop(p: AnimProp) -> bool {
    matches!(p, AnimProp::Position | AnimProp::Rotation | AnimProp::Tilt | AnimProp::Scale | AnimProp::Size)
}

/// Relative luminance of a linear-light colour.
fn lum_linear(c: [f32; 3]) -> f64 {
    0.2126 * f64::from(c[0]) + 0.7152 * f64::from(c[1]) + 0.0722 * f64::from(c[2])
}

fn srgb_to_linear(v: u8) -> f32 {
    let c = f32::from(v) / 255.0;
    if c <= 0.040_45 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn ratio(a: f64, b: f64) -> f64 {
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

fn secs(t: Ticks) -> f64 {
    t.as_secs_f64()
}

/// Run gate 1 over a scene. One finding per node and condition (its first offending run), so a
/// fix round is a list of distinct things to fix, never a flood.
#[must_use]
pub fn review(s: &Scene<'_>) -> Vec<Finding> {
    let ir = s.ir;
    let [cw, ch] = ir.canvas;
    let aspect = f64::from(cw) / f64::from(ch.max(1));
    let src_aspect = source_aspect(s.tracks, aspect);
    let portrait = aspect < 1.0;
    let solver = Solver { lib: s.lib, aspect };
    let fps = ir.fps.as_f64();
    let names: Vec<(String, Obstacle)> =
        s.tracks.names().into_iter().filter_map(|n| obstacle(&n).map(|o| (n, o))).collect();
    let nodes = ir.walk();
    let beat_of = |n: &IrNode| ir.beats.iter().find(|b| b.id == n.beat);
    let texts: Vec<&IrNode> = nodes
        .iter()
        .copied()
        .filter(|n| matches!(&n.kind, IrKind::Text { kit: None, glyphs: None, .. }))
        .collect();
    let rest_scale = solver.rest_plate(s.tracks)[3];
    let mut placed: HashMap<(NodeId, i64), Option<Placed>> = HashMap::new();
    let mut place = |n: &IrNode, size: f64| -> Option<Placed> {
        let IrKind::Text { font, fallbacks, text, highlight, accent, .. } = &n.kind else { return None };
        let key = (n.id.clone(), (size * 1e4).round() as i64);
        placed
            .entry(key)
            .or_insert_with(|| {
                let zone = n.anchor.as_ref().and_then(|a| a.zone).map(|z| {
                    [(z[2] * src_aspect * rest_scale).min(aspect * SAFE_W), z[3] * rest_scale]
                });
                let acc = accent.as_ref().map(|a| tb::Accent { font: &a.font, fallbacks: &a.fallbacks, scale: a.scale as f32 });
                tb::place(
                    s.fonts,
                    font,
                    fallbacks,
                    text,
                    highlight.as_deref(),
                    acc,
                    n.id.as_str(),
                    size,
                    n.scale,
                    zone,
                    matches!(n.side, Some(Side::Behind)),
                    aspect,
                    ch,
                    n.comp.tracking,
                )
                .ok()
            })
            .clone()
    };
    // a normalised source box at a beat's time, in scene units (through the beat's plate)
    let src_rect = |b: &IrBeat, t: Ticks, uv: [f64; 4]| -> Rect {
        let plate = solver.plate(b, t, s.tracks);
        let pts = [[uv[0], uv[1]], [uv[0] + uv[2], uv[1]], [uv[0], uv[1] + uv[3]], [uv[0] + uv[2], uv[1] + uv[3]]]
            .map(|p| plate_point(plate, to_scene(p, src_aspect)));
        let (mut r, mut first) = (Rect { x0: 0.0, y0: 0.0, x1: 0.0, y1: 0.0 }, true);
        for p in pts {
            if first {
                r = Rect { x0: p[0], y0: p[1], x1: p[0], y1: p[1] };
                first = false;
            }
            r = Rect { x0: r.x0.min(p[0]), y0: r.y0.min(p[1]), x1: r.x1.max(p[0]), y1: r.y1.max(p[1]) };
        }
        r
    };

    let rest_rect = |t: Ticks, uv: [f64; 4]| -> Rect {
        let rest = ir
            .beats
            .iter()
            .find(|b| b.span.contains(t))
            .map_or_else(|| solver.rest_plate(s.tracks), |b| solver.beat_rest(b, s.tracks));
        let a = plate_point(rest, to_scene([uv[0], uv[1]], src_aspect));
        let b = plate_point(rest, to_scene([uv[0] + uv[2], uv[1] + uv[3]], src_aspect));
        Rect { x0: a[0].min(b[0]), y0: a[1].min(b[1]), x1: a[0].max(b[0]), y1: a[1].max(b[1]) }
    };
    let mut out = Vec::new();
    let mut runs: BTreeMap<(NodeId, Cond), Vec<i64>> = BTreeMap::new();
    let mut dead: BTreeMap<usize, Vec<i64>> = BTreeMap::new();
    let tpf = Ticks(ir.fps.ticks_per_frame());
    for f in 0..ir.frames {
        let t = ir.fps.frame_start(f);
        // ── text vs the world ──
        for n in &texts {
            if !n.span.contains(t) {
                continue;
            }
            let Some(b) = beat_of(n) else { continue };
            let st = solver.node(n, t, Some(b), s.tracks);
            if !st.visible || st.opacity < 0.35 {
                continue;
            }
            let Some(p) = place(n, st.size.unwrap_or(0.045)) else { continue };
            let size = p.size(st.scale);
            let c = p.centre(st.pos, st.scale, aspect);
            let r = Rect::centred(c, size);
            let behind = matches!(n.side, Some(Side::Behind));
            let src_t = b.src.start + (t - b.span.start);
            let mut body = 0.0;
            for (name, kind) in &names {
                let Some(uv) = s.tracks.rect(name, src_t) else { continue };
                let o = src_rect(b, t, uv);
                match kind {
                    Obstacle::Hard => {
                        // behind text is meant to pass under the person, never under burnt-in text
                        let under_person = behind && !name.starts_with("source.text.");
                        let o = if name == "subject.face" { o.grow(FACE_GROW) } else { o };
                        if !under_person && r.inter(o) > 0.0 {
                            runs.entry((n.id.clone(), Cond::Collide(name.clone()))).or_default().push(f);
                        }
                    }
                    Obstacle::Body => body += r.inter(o),
                }
            }
            // a free zone promised clear space: text set in one must not land on the body
            // (a caption anchored to the body, or set over it on purpose, is allowed there)
            let zoned = n.anchor.as_ref().is_some_and(|a| a.zone.is_some()) && n.offset == [0.0, 0.0];
            if zoned && !behind && r.area() > 0.0 && body / r.area() > BODY_SHARE {
                runs.entry((n.id.clone(), Cond::Body)).or_default().push(f);
            }
            // the platform UI, outside the in/out presets (an entrance may start off frame)
            let presetting = [&n.enter, &n.exit].into_iter().flatten().any(|p| t >= p.start && t < p.start + p.dur);
            if !presetting {
                let half_w = aspect / 2.0;
                let unsafe_box = if portrait {
                    r.y1 > 0.5 - REEL_TOP
                        || r.y0 < -0.5 + REEL_BOTTOM
                        || r.x1 > half_w - aspect * REEL_RAIL
                        || r.x0 < -half_w * SAFE_W
                } else {
                    r.y1 > 0.5 - WIDE_EDGE || r.y0 < -0.5 + WIDE_EDGE || r.x1 > half_w * SAFE_W + 1e-3 || r.x0 < -half_w * SAFE_W - 1e-3
                };
                if unsafe_box {
                    runs.entry((n.id.clone(), Cond::Safe)).or_default().push(f);
                }
                // a zone is measured on the source and sits where the plate at rest puts it
                // (as the solver anchors it); at least half the block must stay inside it
                if let Some(z) = n.anchor.as_ref().and_then(|a| a.zone)
                    && !behind
                    && r.inter(rest_rect(t, z).grow(0.04)) < 0.5 * r.area()
                {
                    runs.entry((n.id.clone(), Cond::Placement)).or_default().push(f);
                }
            }
        }
        // ── dead frames ──
        if let Some((bi, b)) = ir.beats.iter().enumerate().find(|(_, b)| b.span.contains(t)) {
            let cam = |t: Ticks| solver.camera(b, t, &|_| None, s.tracks);
            let (c0, c1) = (cam(t), cam(t + tpf));
            let dc = (c0.x - c1.x).abs()
                + (c0.y - c1.y).abs()
                + (c0.dolly - c1.dolly).abs()
                + (c0.rx - c1.rx).abs()
                + (c0.ry - c1.ry).abs()
                + (c0.rz - c1.rz).abs()
                + c0.plate.iter().zip(c1.plate).map(|(a, b)| (a - b).abs()).sum::<f64>();
            let alive = dc > 1e-7
                || nodes.iter().filter(|n| n.beat == b.id && n.span.contains(t)).any(|n| {
                    matches!(n.kind, IrKind::Matte { .. })
                        || n.material.as_ref().is_some_and(|(_, m)| m.boil.as_ref().is_some_and(|x| x.strength > 0.0))
                        || matches!(&n.kind, IrKind::Shape { vector, .. } if vector.boil.is_some_and(|x| x > 0.0))
                        || {
                            let st = solver.node(n, t, Some(b), s.tracks);
                            st.visible && st.opacity > 0.01 && st.moving
                        }
                })
                || ir.transitions.iter().any(|tr| (secs(tr.at) - secs(t)).abs() < 0.15);
            if !alive {
                dead.entry(bi).or_default().push(f);
            }
        }
    }

    // ── runs to findings ──
    let first_run = |frames: &[i64], min: i64| -> Option<(i64, i64)> {
        let mut i = 0;
        while i < frames.len() {
            let mut j = i;
            while j + 1 < frames.len() && frames[j + 1] == frames[j] + 1 {
                j += 1;
            }
            if frames[j] - frames[i] + 1 >= min {
                return Some((frames[i], frames[j]));
            }
            i = j + 1;
        }
        None
    };
    let span_of = |a: i64, b: i64| [secs(ir.fps.frame_start(a)), secs(ir.fps.frame_start(b + 1))];
    let settle = ((fps * 0.2).round() as i64).max(2);
    for ((id, cond), frames) in &runs {
        let min = match cond {
            Cond::Collide(_) | Cond::Body => 2,
            Cond::Safe | Cond::Placement => settle,
        };
        let Some((a, b)) = first_run(frames, min) else { continue };
        let beat = id.beat();
        let span = Some(span_of(a, b));
        let (code, reason) = match cond {
            Cond::Collide(what) => (Code::FCollision, format!("{id} overlaps {what}")),
            Cond::Body => (Code::FCollision, format!("{id} sits over the body and is not set behind it")),
            Cond::Safe => (Code::FSafe, format!("{id} reaches into the platform UI zones")),
            Cond::Placement => (Code::FPlacement, format!("{id} has left its free zone")),
        };
        out.push(finding(GateNo::Analytic, code, &beat, Some(id), span, reason, format!("tune {id} {{zone: best}}")));
    }
    for (bi, frames) in &dead {
        let b = &ir.beats[*bi];
        let min = (secs(ir.hold_max) * fps).floor() as i64 + 1;
        if let Some((a, e)) = first_run(frames, min) {
            let [s0, s1] = span_of(a, e);
            out.push(finding(
                GateNo::Analytic,
                Code::FDead,
                &b.id,
                None,
                Some([s0, s1]),
                format!("{:.2}s with nothing moving in {}", s1 - s0, b.id),
                format!("tune {}.cam {{drift: breath}}", b.id),
            ));
        }
    }

    // ── off-rhythm pops ──
    let frame_s = 1.0 / fps;
    for n in &texts {
        let (Some(p), Some(b)) = (&n.enter, beat_of(n)) else { continue };
        // a node entering with the cut rides the cut, it cites no hit
        if (p.start - b.span.start).0.abs() <= tpf.0 {
            continue;
        }
        let pop = secs(p.start);
        let to_out = |src: f64| secs(b.span.start) + (src - secs(b.src.start));
        let mut cites: Vec<(f64, Option<usize>)> = Vec::new();
        if let Some(r) = s.records.iter().find(|r| r.beat == b.id) {
            for (i, w) in r.words.iter().enumerate() {
                if let Some(at) = w.stress_at {
                    cites.push((to_out(at), Some(i + 1)));
                }
            }
        }
        cites.extend(b.hits.iter().filter(|(_, k)| *k >= 0.5).map(|(t, _)| (secs(*t), None)));
        let Some((h, word)) = cites.into_iter().min_by(|a, b| (a.0 - pop).abs().total_cmp(&(b.0 - pop).abs())) else {
            continue;
        };
        let off = (pop - h) / frame_s;
        if (pop - h).abs() <= CITE_WINDOW && off.abs() > OFFBEAT_FRAMES {
            let to = word.map_or_else(|| format!("{:.3}s", h), |i| format!("{}.word({i}).stress", b.id));
            out.push(finding(
                GateNo::Analytic,
                Code::FOffbeat,
                &b.id,
                Some(&n.id),
                Some([pop, pop + secs(p.dur)]),
                format!("{} pops {:+.0}f from the hit it cites", n.id, off),
                format!("tune {} {{at: {to}}}", n.id),
            ));
        }
    }

    // ── legibility, from the rendered pixels ──
    if let Some(src) = s.frames {
        for n in &texts {
            let Some(b) = beat_of(n) else { continue };
            // the middle of the node's settled stretch
            let from = n.enter.as_ref().map_or(n.span.start, |p| p.start + p.dur);
            let until = n.exit.as_ref().map_or(n.span.end, |p| p.start);
            if until <= from {
                continue;
            }
            let t = Ticks((from.0 + until.0) / 2);
            let st = solver.node(n, t, Some(b), s.tracks);
            let size_fh = st.size.unwrap_or(0.045);
            let Some(p) = place(n, size_fh) else { continue };
            let Some(img) = src.frame(t) else { continue };
            let r = Rect::centred(p.centre(st.pos, st.scale, aspect), p.size(st.scale));
            let ink: Rgba = n.tint.or_else(|| ir.palette.get("ink").copied()).unwrap_or(Rgba([1.0, 1.0, 1.0, 1.0]));
            let lt = lum_linear([ink.0[0], ink.0[1], ink.0[2]]);
            let Some(bg) = background_lum(&img, r, aspect, lt) else { continue };
            let need = if size_fh * st.scale >= DISPLAY_SIZE { 3.0 } else { 4.5 };
            let got = ratio(lt, bg);
            if got < need {
                out.push(finding(
                    GateNo::Analytic,
                    Code::FContrast,
                    &b.id,
                    Some(&n.id),
                    Some([secs(from), secs(until)]),
                    format!("{} reads at {got:.1}:1 against what is behind it (needs {need}:1)", n.id),
                    format!("tune {} {{zone: best}}", n.id),
                ));
            }
        }
    }

    // ── IR-only craft checks ──
    for n in &nodes {
        let moves_visibly = |m: &IrMotion| match m {
            IrMotion::Animate { prop, ease, .. } => visible_prop(*prop) && is_linear(&solver, ease),
            IrMotion::Hinge { ease, .. } | IrMotion::SnapToSocket { ease, .. } | IrMotion::Deal { ease, .. } => {
                is_linear(&solver, ease)
            }
            // an orbit at constant speed is the move itself; a linear ease along a path is not
            IrMotion::FollowPath { ease, .. } => matches!(ease, IrEase::Curve(_)) && is_linear(&solver, ease),
            _ => false,
        };
        let preset_slop = [&n.enter, &n.exit].into_iter().flatten().find(|p| {
            p.props.keys().any(|k| !matches!(k.as_str(), "opacity" | "blur" | "glow" | "reveal"))
                && is_linear(&solver, &IrEase::Curve(p.curve.clone()))
        });
        if let Some(m) = n.motions.iter().find(|m| moves_visibly(m)) {
            let span = m.active().map(|s| [secs(s.start), secs(s.end)]);
            out.push(finding(
                GateNo::Analytic,
                Code::FSlop,
                &n.beat,
                Some(&n.id),
                span,
                format!("{} moves on a linear ease", n.id),
                format!("tune {} {{curve: snap-settle}}", n.id),
            ));
        } else if let Some(p) = preset_slop {
            out.push(finding(
                GateNo::Analytic,
                Code::FSlop,
                &n.beat,
                Some(&n.id),
                Some([secs(p.start), secs(p.start + p.dur)]),
                format!("{}'s {} preset moves on a linear curve", n.id, p.name),
                format!("tune {} {{curve: snap-settle}}", n.id),
            ));
        }
        if let IrKind::Prop { shadow: Shadow::None { reason }, .. } = &n.kind
            && reason.trim().is_empty()
        {
            out.push(finding(
                GateNo::Analytic,
                Code::FUnseated,
                &n.beat,
                Some(&n.id),
                Some([secs(n.span.start), secs(n.span.end)]),
                format!("{} floats with no contact shadow", n.id),
                format!("tune {} {{shadow: auto}}", n.id),
            ));
        }
    }
    for w in ir.transitions.windows(2) {
        if w[0].kind == w[1].kind && w[1].kind != cue_contracts::doc::node::TransitionKind::HardCut {
            out.push(finding(
                GateNo::Analytic,
                Code::FTransitionRepeat,
                &w[1].to,
                Some(&w[1].id),
                Some([secs(w[1].at) - 0.15, secs(w[1].at) + 0.15]),
                format!("{} repeats the {:?} of {}", w[1].id, w[1].kind, w[0].id),
                format!("tune {} {{kind: best}}", w[1].id),
            ));
        }
    }
    out
}

/// The luminance behind a text box: the pixels least like the ink (the glyphs and their
/// antialiasing are the ones most like it), their median.
fn background_lum(img: &crate::Frame, r: Rect, aspect: f64, ink: f64) -> Option<f64> {
    let (w, h) = (f64::from(img.w), f64::from(img.h));
    let px = |x: f64| ((x / aspect + 0.5) * w).clamp(0.0, w - 1.0) as u32;
    let py = |y: f64| ((0.5 - y) * h).clamp(0.0, h - 1.0) as u32;
    let (x0, x1, y0, y1) = (px(r.x0), px(r.x1), py(r.y1), py(r.y0));
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let step = (((x1 - x0) * (y1 - y0)) as f64 / 4096.0).sqrt().max(1.0) as usize;
    let mut v: Vec<f64> = Vec::new();
    for y in (y0..y1).step_by(step) {
        for x in (x0..x1).step_by(step) {
            let i = ((y * img.w + x) * 4) as usize;
            let p = img.rgba.get(i..i + 3)?;
            v.push(lum_linear([srgb_to_linear(p[0]), srgb_to_linear(p[1]), srgb_to_linear(p[2])]));
        }
    }
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| (a - ink).abs().total_cmp(&(b - ink).abs()));
    let cut = v.len() * 2 / 5;
    let far = &mut v[cut..];
    far.sort_by(f64::total_cmp);
    far.get(far.len() / 2).copied()
}
