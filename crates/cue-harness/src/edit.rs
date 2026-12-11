//! The moving-captions choreography harness (`cue-edit`): an indexed talking head becomes a
//! compact Director Sheet the model reads, the model answers with a short declarative plan
//! (one entry per beat: an archetype, its runs of type, and the beat's cards, marks and look),
//! and the harness compiles the plan into a scene on cue-core's real primitives:
//!
//! - a choreographed camera per beat (push, pull, truck toward the free side, tilt-settle, rack
//!   between depths, a slammed push into a speed ramp), never a bolted follow rig;
//! - kinetic type on the glyph paths (per word or per glyph, arc round the head, a wrap over the
//!   head and shoulders, a perspective plane, hairline selection brackets, a depth-shaded
//!   extrude), heroes that blur-pop with an HDR glow pulse, scripts that write on;
//! - a card cascade dealt into the negative space beside the speaker, an impact glow on each
//!   landing, living micro-drift, and a staggered peel-out before the cut;
//! - hairline doodles (underline, burst, arrow) set from the solved ink boxes, redaction bars
//!   sized to the measured ink, a mono look with a rim-lit subject;
//! - every element's whole lifecycle: snap in, drift while held, exit before the cut.
//!
//! The plan never carries coordinates: where every word, card and mark goes is solved here,
//! from shaped ink and the tracks, so a plan stays 40 to 80 lines and cannot put type on a face.
//! Live crops of the face are always framed (rounded, a hairline border); a raw rectangular
//! eye or mouth pop-up cannot be compiled.

use std::collections::BTreeMap;

use cue_contracts::cfg::style::{FontSpec, StyleCue};
use cue_contracts::index::BeatRecord;
use cue_contracts::time::Ticks;
use cue_core::lockup::{self, Frame, Mode, RunIn, Subject};
use cue_core::solver::{Solver, Tracks, plate_point, source_aspect, to_scene};
use serde::{Deserialize, Serialize};

use crate::smoke::Smoke;

/// One run of type in a plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanRun {
    /// The words, as they should read (case kept).
    pub w: String,
    /// Font role: display, condensed, sans-bold, serif-italic, script.
    #[serde(default = "PlanRun::role")]
    pub r: String,
    /// Size relative to the lockup (0.55..3.2).
    #[serde(default = "PlanRun::one")]
    pub s: f64,
    /// Palette token (ink, accent, gold, blue, muted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub c: Option<String>,
    /// HDR glow (0..3): white-hot type blooms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub g: Option<f64>,
    /// Line of the lockup (stacks); by default one line per run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub l: Option<usize>,
    /// The spoken word the run enters on; by default its own first word.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// Depth toward the camera (frame heights), for 3d-depth.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub z: Option<f64>,
    /// Entrance preset; blur-pop by default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<String>,
    /// The path the words ride: line (default), arc (a free arc), arc-head (round the head),
    /// wrap (over the head and down the shoulders), spine (a poster stack), plane (perspective).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p: Option<String>,
    /// A finish: selection (hairline brackets with corner handles) or extrude (depth-shaded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<String>,
}

impl PlanRun {
    fn role() -> String {
        "display".into()
    }
    fn one() -> f64 {
        1.0
    }
}

/// One beat of a plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanBeat {
    /// The index beat (`b07`).
    pub beat: String,
    /// hero-behind, mixed-stack, 3d-depth, word-flash, detail-cutouts, impact-cut, breathe.
    pub arch: String,
    #[serde(default)]
    pub runs: Vec<PlanRun>,
    /// Transition into this beat: zoom-blur, whip, bloom-flash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tr: Option<String>,
    /// Live crops for detail-cutouts: eye.l, eye.r, eyes, mouth, hand.l, hand.r, face.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cut: Vec<String>,
    /// Speed-ramp out of this beat: the source accelerates to this peak (e.g. 4) into the cut.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ramp: Option<f64>,
    /// The camera move, when the archetype's own is not wanted: push, push-hard, slam, pull,
    /// truck, tilt, rack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cam: Option<String>,
    /// Cards dealt in a cascade into the free side of the frame (0 to 6).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub cards: usize,
    /// A big hero card slammed into the free side (after the cascade peels out, if any).
    #[serde(default, skip_serializing_if = "is_false")]
    pub big: bool,
    /// Hairline marks set from the hero run's ink: underline, burst, arrow, brackets.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<String>,
    /// A look: mono (the background to grained black and white, the speaker rim-lit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub look: Option<String>,
    /// Each front run lands under a bar sized to its ink, which slides off in turn.
    #[serde(default, skip_serializing_if = "is_false")]
    pub redact: bool,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_false(b: &bool) -> bool {
    !*b
}

/// A moving-captions plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plan {
    #[serde(default = "Plan::tpl")]
    pub template: String,
    pub beats: Vec<PlanBeat>,
}

impl Plan {
    fn tpl() -> String {
        "moving-captions".into()
    }
}

/// What compiling a plan checked.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Report {
    /// Per beat: the solver's mode and any run collisions, face hits or frame leaks.
    pub beats: Vec<BeatReport>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct BeatReport {
    pub beat: String,
    pub mode: String,
    /// The camera move the beat runs.
    pub camera: String,
    /// The side of the frame left free of the speaker (cards, loupes and marks go there).
    pub side: String,
    pub collisions: usize,
    pub face_hits: usize,
    pub out_of_frame: usize,
    /// Runs whose `at` word was not found in the beat (entered at the beat's start).
    pub unmatched: Vec<String>,
    /// The face box the solver avoided (scene units), rounded.
    pub face: Option<[f64; 4]>,
    /// The whole head (hair included) that cards and arcs clear, rounded.
    pub head: Option<[f64; 4]>,
}

impl Report {
    /// True when no beat has a collision, a front-layer face hit or a frame leak.
    #[must_use]
    pub fn clean(&self) -> bool {
        self.beats.iter().all(|b| b.collisions == 0 && b.face_hits == 0 && b.out_of_frame == 0)
    }
}

fn norm(w: &str) -> String {
    w.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// The Director Sheet: everything the model needs to plan, in a few kilobytes.
#[must_use]
pub fn sheet(smoke: &Smoke, window: Option<(f64, f64)>) -> serde_json::Value {
    let tracks = smoke.tracks();
    let beats: Vec<serde_json::Value> = smoke
        .records
        .iter()
        // a window keeps the sheet to the stretch being cut (2-5 KB for a 15-30 s reel)
        .filter(|r| window.is_none_or(|(a, b)| r.t.end > a && r.t.start < b))
        .map(|r| {
            let mid = Ticks::from_secs_f64((r.t.start + r.t.end) / 2.0);
            let face = tracks.rect("subject.face", mid).map(|f| [round2(f[0]), round2(f[1]), round2(f[2]), round2(f[3])]);
            let text: Vec<&str> = r.words.iter().map(|w| w.text.as_str()).collect();
            let stressed: Vec<&str> =
                r.words.iter().filter(|w| w.stress_st.is_some_and(|s| s >= 3.0)).map(|w| w.text.as_str()).collect();
            serde_json::json!({
                "b": r.beat.as_str(),
                "t": [round2(r.t.start), round2(r.t.end)],
                "say": text.join(" "),
                "stress": stressed,
                "energy": r.energy,
                "face": face,
                "pause": r.breath.dramatic,
            })
        })
        .collect();
    serde_json::json!({
        "duration": round2(smoke.duration()),
        "canvas": "1080x1920",
        "archetypes": ["hero-behind", "mixed-stack", "depth-3d", "word-flash", "detail-cutouts", "impact-cut", "breathe"],
        "roles": ["display", "condensed", "sans-bold", "serif-italic", "script"],
        "colors": ["ink", "accent", "gold", "blue", "muted"],
        "transitions": ["zoom-blur", "whip", "bloom-flash"],
        "paths": ["line", "arc", "arc-head", "wrap", "spine", "plane"],
        "finishes": ["selection", "extrude"],
        "cams": ["push", "push-hard", "slam", "pull", "truck", "tilt", "rack"],
        "beat_extras": {"cards": "0..6", "big": "bool", "marks": ["underline", "burst", "arrow", "brackets"], "look": ["mono"], "redact": "bool"},
        "beats": beats,
    })
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// The font a role sets in, from the template's `[type]`.
fn role_font(style: &StyleCue, role: &str) -> Result<FontSpec, String> {
    let roles = &style.header.type_.roles;
    let s = roles
        .iter()
        .find(|(k, _)| k.as_str() == role)
        .map(|(_, v)| v.clone())
        .ok_or_else(|| format!("the template has no `{role}` role"))?;
    FontSpec::parse(&s)
}

fn mode_of(arch: &str) -> Mode {
    match arch {
        "hero-behind" => Mode::BehindHero,
        "depth-3d" | "3d-depth" => Mode::DepthCluster,
        "word-flash" => Mode::WordFlash,
        _ => Mode::MixedStack,
    }
}

/// Where a tracked box lands on the output frame over a beat (the union of samples from
/// `from_secs` on), with the beat's camera framing applied, plus a margin for drift.
fn track_box(solver: &Solver<'_>, b: &cue_doc::ir::IrBeat, tracks: &dyn Tracks, aspect: f64, from_secs: f64, anchor: &str) -> Option<[f64; 4]> {
    let src_aspect = source_aspect(tracks, aspect);
    let mut acc: Option<[f64; 4]> = None;
    let len = b.span.end.0 - b.span.start.0;
    let skip = (Ticks::from_secs_f64(from_secs).0.max(0)).min(len);
    for k in 0..=8 {
        let t = Ticks(b.span.start.0 + skip + (len - skip) * k / 8);
        let src = b.src.start + (t - b.span.start);
        let Some(r) = tracks.rect(anchor, src) else { continue };
        let plate = solver.plate(b, t, tracks);
        let p0 = plate_point(plate, to_scene([r[0], r[1]], src_aspect));
        let p1 = plate_point(plate, to_scene([r[0] + r[2], r[1] + r[3]], src_aspect));
        let r = [p0[0].min(p1[0]), p0[1].min(p1[1]), p0[0].max(p1[0]), p0[1].max(p1[1])];
        acc = Some(acc.map_or(r, |a| [a[0].min(r[0]), a[1].min(r[1]), a[2].max(r[2]), a[3].max(r[3])]));
    }
    // a margin for drift and the matte's soft edge
    acc.map(|a| [a[0] - 0.015, a[1] - 0.015, a[2] + 0.015, a[3] + 0.015])
}

/// Where the speaker's face and head land on the output frame over a beat (union of samples),
/// with the beat's camera framing applied.
fn subject_in(solver: &Solver<'_>, b: &cue_doc::ir::IrBeat, tracks: &dyn Tracks, aspect: f64, from_secs: f64) -> Subject {
    let rect = |anchor: &str| track_box(solver, b, tracks, aspect, from_secs, anchor);
    // the face type must never cover: the features, brows to lips and cheek to cheek (the
    // detector's face box runs from the hairline to under the chin; type may cross the chin and
    // the hair, as the references do, never the eyes or the mouth)
    let features = match (rect("subject.eyes"), rect("subject.mouth")) {
        (Some(e), Some(m)) => {
            let u = [e[0].min(m[0]), e[1].min(m[1]), e[2].max(m[2]), e[3].max(m[3])];
            let w = u[2] - u[0];
            Some([u[0] - w * 0.12, u[1] - 0.02, u[2] + w * 0.12, u[3] + 0.045])
        }
        _ => None,
    };
    let face = rect("subject.face");
    let features = match (features, face) {
        // keep inside the detector's box
        (Some(f), Some(b)) => Some([f[0].max(b[0]), f[1].max(b[1]), f[2].min(b[2]), f[3].min(b[3])]),
        (f, b) => f.or(b),
    };
    Subject { face: features, head: face, body: rect("subject.silhouette") }
}

/// Which side of the frame the speaker leaves free: cards, loupes and marks go there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    Left,
    Right,
}

impl Side {
    fn sign(self) -> f64 {
        match self {
            Side::Left => -1.0,
            Side::Right => 1.0,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Side::Left => "left",
            Side::Right => "right",
        }
    }
}

/// The free side over a beat: the wider gap between the whole head (hair and the back of the
/// head included) and a frame edge, alternating when the head is centred.
fn free_side(head: Option<[f64; 4]>, face: Option<[f64; 4]>, frame: &Frame, i: usize) -> Side {
    let Some(h) = head else { return if i.is_multiple_of(2) { Side::Right } else { Side::Left } };
    let half = frame.aspect / 2.0 - frame.side;
    let (left, right) = (h[0] + half, half - h[2]);
    // a tight shot whose head fills the width: the open side is the one the face looks into
    // (the lead room before the nose), never the back of the head
    if left.max(right) < NARROW
        && let Some(f) = face
    {
        // a face off the head's centre is a profile: it looks toward that side
        let lean = (f[0] + f[2]) / 2.0 - (h[0] + h[2]) / 2.0;
        if lean.abs() > 0.03 {
            return if lean < 0.0 { Side::Left } else { Side::Right };
        }
        return if f[0] + half >= half - f[2] { Side::Left } else { Side::Right };
    }
    if (left - right).abs() < 0.03 {
        if i.is_multiple_of(2) { Side::Right } else { Side::Left }
    } else if left > right {
        Side::Left
    } else {
        Side::Right
    }
}

/// A head-track gap narrower than this cannot hold a card: use the face's lead room instead.
const NARROW: f64 = 0.09;

const RIGS: [&str; 7] = ["push", "push-hard", "slam", "pull", "truck", "tilt", "rack"];

/// The camera move a beat runs: the plan's, or its archetype's. Every beat moves.
fn rig_of(pb: &PlanBeat) -> Result<&str, String> {
    if let Some(c) = pb.cam.as_deref() {
        return if RIGS.contains(&c) {
            Ok(c)
        } else {
            Err(format!("{}: no camera move `{c}` (one of {})", pb.beat, RIGS.join(", ")))
        };
    }
    Ok(match pb.arch.as_str() {
        "hero-behind" => "push",
        "mixed-stack" => "truck",
        "depth-3d" | "3d-depth" => "rack",
        "word-flash" => "push-hard",
        "impact-cut" => "slam",
        "breathe" => "pull",
        _ => "tilt",
    })
}

/// A choreographed camera: a deliberate move with a breathing operator on top. `rack` racks
/// focus from the far run to the near one (a tilt-settle when the beat has nothing at depth).
fn camera(b: &str, rig: &str, free: Side, rack: Option<(&str, &str)>, ramp: Option<f64>) -> String {
    let body = match (rig, rack) {
        ("rack", Some((far, near))) => format!("rig=\"rack\" from=\"{far}\" to=\"{near}\" aperture=2.8"),
        ("push", _) => "rig=\"push\" amount=0.06 curve=\"expo-out\"".to_owned(),
        ("push-hard", _) => "rig=\"push\" amount=0.10 curve=\"expo-out\"".to_owned(),
        ("slam", _) => "rig=\"push\" amount=0.14 curve=\"snap-settle\"".to_owned(),
        ("pull", _) => "rig=\"pull\" amount=0.08 curve=\"glide\"".to_owned(),
        ("truck", _) => format!("rig=\"truck\" dir=\"{}\" amount=0.04 curve=\"glide\"", free.name()),
        _ => "rig=\"tilt-settle\" deg=6 spring=\"settle\"".to_owned(),
    };
    let mut s = format!("    camera \"{b}.cam\" {body} drift=\"breath\"");
    if let Some(r) = ramp.filter(|r| *r > 1.0) {
        s.push_str(&format!(" ramp={r:.2} ramp-len=0.35"));
    }
    s.push('\n');
    s
}

/// A drawn doodle's stroke `width` for a target pixel weight: the art is fitted so its longer
/// viewBox side spans [`cue_core::kit::ART_SPAN`], then scaled to `size` (its height).
fn hairline(px: f64, frame_px: f64, size: f64, view: [f64; 2]) -> f64 {
    let natural_h = cue_core::kit::ART_SPAN * view[1] / view[0].max(view[1]);
    let k = size / natural_h.max(1e-6);
    (px * 900.0 / (frame_px * k)).clamp(0.5, 64.0)
}

fn secs(x: f64) -> String {
    format!("{:.3}s", x.max(0.0))
}

/// Validate a plan's vocabulary before anything is solved.
fn check(pb: &PlanBeat) -> Result<(), String> {
    let b = &pb.beat;
    if pb.cards > 6 {
        return Err(format!("{b}: at most 6 cards"));
    }
    for m in &pb.marks {
        if !["underline", "burst", "arrow", "brackets"].contains(&m.as_str()) {
            return Err(format!("{b}: no mark `{m}` (underline, burst, arrow, brackets)"));
        }
    }
    if let Some(l) = pb.look.as_deref()
        && l != "mono"
    {
        return Err(format!("{b}: no look `{l}` (mono)"));
    }
    for c in &pb.cut {
        if !["eyes", "eye.l", "eye.r", "mouth", "face", "hand.l", "hand.r"].contains(&c.as_str()) {
            return Err(format!("{b}: no crop `{c}`"));
        }
    }
    for r in &pb.runs {
        if let Some(p) = r.p.as_deref()
            && !["line", "arc", "arc-head", "wrap", "spine", "plane"].contains(&p)
        {
            return Err(format!("{b}: `{}` has no path `{p}`", r.w));
        }
        if let Some(x) = r.x.as_deref()
            && !["selection", "extrude"].contains(&x)
        {
            return Err(format!("{b}: `{}` has no finish `{x}`", r.w));
        }
    }
    Ok(())
}

/// Children of a node: one motion per line, wrapped in a block when there are any.
fn with_kids(mut line: String, kids: &[String]) -> String {
    if kids.is_empty() {
        line.push('\n');
    } else {
        line.push_str(" {\n");
        for k in kids {
            line.push_str("        ");
            line.push_str(k);
            line.push('\n');
        }
        line.push_str("    }\n");
    }
    line
}

/// Living micro-drift for anything held on screen: a slow wander and a breath of rotation.
fn drift(amp: f64) -> [String; 2] {
    [
        format!("wiggle prop=\"position\" freq=0.32 amp={amp:.4}"),
        "wiggle prop=\"rotation\" freq=0.22 amp=0.07".to_owned(),
    ]
}

/// The free column beside the head on `side`: its outer edge, its width, and the head box.
fn column(side: Side, subject: &Subject, frame: &Frame) -> (f64, f64, [f64; 4]) {
    // `subject.head` here is the whole head (the head track, hair and all)
    let mut head = subject.head.or(subject.face).unwrap_or([-0.12, -0.05, 0.12, 0.25]);
    let edge = side.sign() * (frame.aspect / 2.0 - frame.side);
    let gap = |b: [f64; 4]| match side {
        Side::Left => b[0] - 0.02 - edge,
        Side::Right => edge - b[2] - 0.02,
    };
    if gap(head) < NARROW
        && let Some(f) = subject.face
    {
        // keep the head's height (cards sit beside the brow), the face's width
        head = [f[0], head[1], f[2], head[3]];
    }
    let inner = match side {
        Side::Left => head[0] - 0.02,
        Side::Right => head[2] + 0.02,
    };
    let free = ((edge - inner) * side.sign()).max(0.0);
    (edge, free, head)
}

/// A peel-out exit: the card lifts at its corner, turns and flies off past the frame edge.
fn peel(b: &str, side: Side, at: f64) -> [String; 4] {
    let s = side.sign();
    [
        format!(
            "animate prop=\"position\" to=\"{:+.3},+0.110\" curve=\"expo-in-out\" over=\"0.36s\" at=\"{b}+{}\"",
            s * 0.55,
            secs(at)
        ),
        format!("animate prop=\"rotation\" to={:.1} curve=\"expo-in-out\" over=\"0.36s\" at=\"{b}+{}\"", -s * 30.0, secs(at)),
        format!("animate prop=\"tilt\" to=35 curve=\"expo-in-out\" over=\"0.36s\" at=\"{b}+{}\"", secs(at)),
        format!("animate prop=\"opacity\" to=0 curve=\"expo-in-out\" over=\"0.30s\" at=\"{b}+{}\"", secs(at + 0.06)),
    ]
}

/// An impact flash as a card lands: the glow spikes into the bloom and settles.
fn impact(b: &str, at: f64, peak: f64) -> [String; 2] {
    [
        format!("animate prop=\"glow\" to={peak:.2} curve=\"expo-out\" over=\"0.07s\" at=\"{b}+{}\"", secs(at)),
        format!("animate prop=\"glow\" to={:.2} curve=\"glide\" over=\"0.45s\" at=\"{b}+{}\"", -peak, secs(at + 0.07)),
    ]
}

/// A card cascade dealt into the free column, each card flashing as it lands, drifting while
/// held, peeling out in turn so the deck is gone by `until`. Returns the scene lines and the
/// deck's box.
#[allow(clippy::too_many_arguments)]
fn deck(b: &str, n: usize, seed: usize, side: Side, subject: &Subject, frame: &Frame, start: f64, until: f64) -> (String, [f64; 4]) {
    let (edge, free, head) = column(side, subject, frame);
    let spread = 1.3;
    let h = (free / 0.8 * 0.9).clamp(0.085, 0.15);
    let k = h / 0.3;
    let w = h * 0.8;
    // the cascade's outermost card reaches past the deck centre by its step and its bow
    let reach = k * spread * (0.045 + 0.0405);
    let cx = edge - side.sign() * (w / 2.0 + reach + 0.01);
    let step = 0.105 * spread * k;
    let span = step * (n.saturating_sub(1)) as f64;
    let cy = ((head[1] + head[3]) / 2.0 - 0.03).clamp(frame.bottom + span / 2.0 + h / 2.0, frame.top - span / 2.0 - h / 2.0);
    let (stagger, over) = (0.11, 0.55);
    let mut s = format!(
        "    group \"{b}.deck\" arrange=\"cascade\" spread={spread:.2} stagger=\"{stagger}s\" over=\"{over}s\" curve=\"smart-overshoot\" anchor=\"frame.center\" offset=\"{cx:+.4},{cy:+.4}\" z=0.2 at=\"{b}+{}\" {{\n",
        secs(start)
    );
    for i in 0..n {
        let res = (i * 2 + seed) % 7 + 1;
        let land = start + i as f64 * stagger + over * 0.7;
        let out = until - 0.36 - i as f64 * 0.06;
        let mut kids: Vec<String> = drift(0.004).into();
        kids.extend(impact(b, land, 2.2));
        kids.extend(peel(b, side, out));
        let line = format!(
            "    prop \"{b}.c{}\" res=\"@res:cards/c{res}\" shadow=\"auto\" anchor=\"frame.center\" offset=\"{cx:+.4},{cy:+.4}\" size={h:.3} glow=0.15 z={:.3}",
            i + 1,
            0.2 + 0.002 * i as f64
        );
        // nested one level deeper than a beat's own nodes
        for l in with_kids(line, &kids).lines() {
            s.push_str("    ");
            s.push_str(l);
            s.push('\n');
        }
    }
    s.push_str("    }\n");
    let half = w / 2.0 + reach;
    (s, [cx - half, cy - span / 2.0 - h / 2.0, cx + half, cy + span / 2.0 + h / 2.0])
}

/// A big card slammed into the free column with a glow pulse, drifting, peeling out before
/// the cut.
#[allow(clippy::too_many_arguments)]
fn big_card(b: &str, seed: usize, side: Side, subject: &Subject, frame: &Frame, at: f64, len: f64) -> String {
    let (edge, free, head) = column(side, subject, frame);
    let s = side.sign();
    let mut h = (free / 0.8 * 1.15).clamp(0.14, 0.24);
    // never over the features: shrink until the inner edge clears them
    if let Some(f) = subject.face {
        let lim = match side {
            Side::Left => f[0] - 0.01,
            Side::Right => f[2] + 0.01,
        };
        while h > 0.12 && ((edge - s * (h * 0.8 + 0.012)) - lim) * s < 0.0 {
            h -= 0.005;
        }
    }
    let w = h * 0.8;
    let x = edge - s * (w / 2.0 + 0.012);
    let y = ((head[1] + head[3]) / 2.0 - 0.05).clamp(frame.bottom + h / 2.0, frame.top - h / 2.0);
    let res = (seed * 3 + 3) % 7 + 1;
    let mut kids = vec![
        "animate prop=\"scale\" from=0.6 to=1 curve=\"smart-overshoot\" over=\"0.45s\"".to_owned(),
        format!("animate prop=\"position\" from=\"{:+.3},+0.250\" to=\"+0.000,+0.000\" curve=\"expo-out\" over=\"0.45s\"", s * 0.3),
        format!("animate prop=\"rotation\" from={:.1} to=0 curve=\"expo-out\" over=\"0.45s\"", -s * 18.0),
        "animate prop=\"opacity\" from=0 to=1 curve=\"expo-out\" over=\"0.1s\"".to_owned(),
    ];
    kids.extend(impact(b, at + 0.36, 3.0));
    kids.extend(drift(0.0035));
    kids.extend(peel(b, side, len - 0.42));
    let line = format!(
        "    prop \"{b}.big\" res=\"@res:cards/c{res}\" shadow=\"auto\" anchor=\"frame.center\" offset=\"{x:+.4},{y:+.4}\" size={h:.3} rotation={:.1} glow=0.05 z=0.45 at=\"{b}+{}\"",
        -s * 4.0,
        secs(at)
    );
    with_kids(line, &kids)
}

/// Framed live crops (rounded, a hairline paper border, a soft shadow) stacked in the free
/// column beside the face, each its own depth, drifting, fading before the cut.
fn loupes(b: &str, cut: &[String], side: Side, subject: &Subject, frame: &Frame) -> String {
    let (edge, _, head) = column(side, subject, frame);
    let cy = (head[1] + head[3]) / 2.0;
    let h = 0.085;
    let w = h * 1.9;
    let x = edge - side.sign() * (w / 2.0 + 0.01);
    let mut s = String::new();
    for (i, c) in cut.iter().enumerate() {
        let y = cy + 0.07 - i as f64 * (h + 0.04);
        let zoom = match c.as_str() {
            "eye.l" | "eye.r" => 2.6,
            "eyes" => 1.6,
            "mouth" => 2.2,
            "face" => 1.2,
            _ => 1.8,
        };
        let at = 0.12 + i as f64 * 0.22;
        let line = format!(
            "    view \"{b}.cut{}\" of=\"subject.{c}\" zoom={zoom} radius=0.14 border=\"paper\" border-width=0.012 size={h:.3} anchor=\"frame.center\" offset=\"{x:+.4},{y:+.4}\" z={:.2} in=\"blur-pop\" out=\"fade\" at=\"{b}+{}\"",
            i + 1,
            0.10 + 0.02 * i as f64,
            secs(at)
        );
        s.push_str(&with_kids(line, &drift(0.005)));
    }
    s
}

/// Hairline doodles set from the hero run's ink box.
#[allow(clippy::too_many_arguments)]
fn marks(b: &str, marks: &[String], ink: [f64; 4], color: &str, at: f64, frame: &Frame, frame_px: f64) -> String {
    let mut s = String::new();
    let right_room = frame.aspect / 2.0 - frame.side - ink[2];
    for m in marks {
        match m.as_str() {
            "underline" => {
                let w = ink[2] - ink[0];
                let size = w * 0.15;
                let width = hairline(2.4, frame_px, size, [400.0, 60.0]);
                let line = format!(
                    "    shape \"{b}.under\" import=\"@res:doodles/underline\" stroke=\"{color}\" width={width:.2} anchor=\"frame.center\" offset=\"{:+.4},{:+.4}\" size={size:.4} z=0.5 out=\"fade\" at=\"{b}+{}\"",
                    (ink[0] + ink[2]) / 2.0,
                    ink[1] - 0.016,
                    secs(at + 0.35)
                );
                s.push_str(&with_kids(line, &["animate prop=\"reveal\" from=0 to=1 curve=\"expo-in-out\" over=\"0.45s\"".to_owned()]));
            }
            "burst" => {
                let size = 0.08;
                let width = hairline(2.2, frame_px, size, [200.0, 200.0]);
                let (x, rot) = if right_room > 0.07 { (ink[2] + 0.03, 12.0) } else { (ink[0] - 0.03, -78.0) };
                let line = format!(
                    "    shape \"{b}.burst\" import=\"@res:doodles/burst\" stroke=\"{color}\" width={width:.2} anchor=\"frame.center\" offset=\"{x:+.4},{:+.4}\" size={size} rotation={rot:.0} z=0.5 out=\"fade\" at=\"{b}+{}\"",
                    ink[3] + 0.012,
                    secs(at + 0.2)
                );
                s.push_str(&with_kids(
                    line,
                    &[
                        "animate prop=\"reveal\" from=0 to=1 curve=\"expo-out\" over=\"0.3s\"".to_owned(),
                        "animate prop=\"scale\" from=0.7 to=1 curve=\"smart-overshoot\" over=\"0.4s\"".to_owned(),
                    ],
                ));
            }
            "arrow" => {
                // the art's tip is low left; a frame height is `size / 260` viewBox units
                let size = 0.15;
                let u = size / 260.0;
                let width = hairline(2.2, frame_px, size, [200.0, 260.0]);
                let (tip, d, rot) = if right_room > 0.10 {
                    ([ink[2] - 0.01, ink[3] + 0.012], [-40.0 * u, -107.0 * u], 0.0)
                } else {
                    // turned a quarter so the tip points down and right, onto the run's start
                    ([ink[0] + 0.01, ink[3] + 0.012], [107.0 * u, -40.0 * u], 90.0)
                };
                let line = format!(
                    "    shape \"{b}.arrow\" import=\"@res:doodles/arrow-curve\" stroke=\"{color}\" width={width:.2} anchor=\"frame.center\" offset=\"{:+.4},{:+.4}\" size={size} rotation={rot:.0} z=0.5 out=\"fade\" at=\"{b}+{}\"",
                    tip[0] - d[0],
                    tip[1] - d[1],
                    secs(at + 0.3)
                );
                s.push_str(&with_kids(line, &["animate prop=\"reveal\" from=0 to=1 curve=\"expo-in-out\" over=\"0.5s\"".to_owned()]));
            }
            _ => {} // brackets are the hero's own selection finish
        }
    }
    s
}

/// A bar over a run's measured ink (plus a hair of padding, so nothing peeks), sliding off.
fn redact_bar(b: &str, i: usize, k: usize, ink: [f64; 4], z: f64, at: f64) -> String {
    // tight to the line's ink, so stacked lines read as separate bars, not one slab
    let (w, h) = (ink[2] - ink[0] + 0.022, ink[3] - ink[1] + 0.008);
    let side = w * 1.04;
    let dir = if k.is_multiple_of(2) { 0.75 } else { -0.75 };
    let line = format!(
        "    shape \"{b}.bar{}\" generator=\"rect\" length={:.4} radius={:.4} fill=\"shadow\" anchor=\"frame.center\" offset=\"{:+.4},{:+.4}\" size={side:.4} z={:.3} at=\"{b}+{}\"",
        i + 1,
        w / side,
        h / side,
        (ink[0] + ink[2]) / 2.0,
        (ink[1] + ink[3]) / 2.0,
        z + 0.01,
        secs(at)
    );
    with_kids(
        line,
        &[format!(
            "animate prop=\"position\" to=\"{dir:+.2},+0.00\" curve=\"expo-in-out\" over=\"0.45s\" at=\"{b}+{}\"",
            secs(at + 0.45 + k as f64 * 0.3)
        )],
    )
}

fn area(r: [f64; 4]) -> f64 {
    (r[2] - r[0]).max(0.0) * (r[3] - r[1]).max(0.0)
}

fn overlap(a: [f64; 4], b: [f64; 4]) -> f64 {
    area([a[0].max(b[0]), a[1].max(b[1]), a[2].min(b[2]), a[3].min(b[3])])
}

/// The behind-the-head hero: the biggest run alone, huge, centred on the crown so the head
/// hides its middle and its ends stand clear either side; every other run is stacked in front,
/// below it. `None` when the head would hide most of the hero (the shot is too tight).
fn behind_hero(
    fonts: &cue_core::fonts::FontLibrary,
    runs: &[RunIn],
    subject: &Subject,
    hair: Option<[f64; 4]>,
    frame: &Frame,
) -> Result<Option<lockup::Solved>, lockup::LockupError> {
    let hero = runs
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.scale.total_cmp(&b.1.scale))
        .map_or(0, |(i, _)| i);
    let one = lockup::solve(fonts, std::slice::from_ref(&runs[hero]), Mode::BehindHero, subject, frame)?;
    let Some(mut h) = one.runs.into_iter().next() else { return Ok(None) };
    let Some(head) = hair.or(subject.head) else { return Ok(None) };
    let ih = h.ink[3] - h.ink[1];
    // the crown: the head track's box runs loose above the hair (and clamps at the frame top),
    // so take the face's box up by a third of its height when that is lower
    let crown = subject.face.map_or(head[3], |f| head[3].min(f[3] + (f[3] - f[1]) * 0.34));
    let head = [head[0], head[1], head[2], crown];
    let cy = crown.min(frame.top - ih / 2.0 - 0.005);
    let dy = cy - (h.ink[1] + h.ink[3]) / 2.0;
    h.offset[1] += dy;
    h.ink[1] += dy;
    h.ink[3] += dy;
    // how much of the hero the head covers: its width share times the share below the crown
    let iw = h.ink[2] - h.ink[0];
    let xs = ((h.ink[2].min(head[2]) - h.ink[0].max(head[0])).max(0.0)) / iw.max(1e-6);
    let ys = ((head[3].min(h.ink[3]) - h.ink[1]).max(0.0)) / ih.max(1e-6);
    if xs * ys > 0.5 {
        return Ok(None);
    }
    let rest: Vec<RunIn> = runs.iter().enumerate().filter(|(i, _)| *i != hero).map(|(_, r)| r.clone()).collect();
    let mut out = Vec::with_capacity(runs.len());
    let mut collisions = Vec::new();
    let mut face_hits = Vec::new();
    let mut out_of_frame = Vec::new();
    let mut others = Vec::new();
    if !rest.is_empty() {
        // the front stack keeps below the hero's ink
        let below = Frame { top: frame.top.min(h.ink[1] - 0.015), ..*frame };
        let s = lockup::solve(fonts, &rest, Mode::MixedStack, subject, &below)?;
        let map = |k: usize| if k >= hero { k + 1 } else { k };
        collisions.extend(s.collisions.iter().map(|(a, b)| (map(*a), map(*b))));
        face_hits.extend(s.face_hits.iter().map(|k| map(*k)));
        out_of_frame.extend(s.out_of_frame.iter().map(|k| map(*k)));
        others = s.runs;
    }
    let mut it = others.into_iter();
    for i in 0..runs.len() {
        if i == hero {
            out.push(h.clone());
        } else if let Some(o) = it.next() {
            if overlap(o.ink, h.ink) > 0.0 {
                collisions.push((hero, i));
            }
            out.push(o);
        }
    }
    Ok(Some(lockup::Solved { runs: out, collisions, face_hits, out_of_frame }))
}

/// Compile `plan` on `smoke`'s clip into a whole scene: a cut keeping only the beats the plan
/// names (in index order), each staged by its archetype on a moving camera.
///
/// # Errors
/// A beat the index does not have, a word of the plan's vocabulary it does not know, a role the
/// template lacks, a run with no ink, or the compiler's diagnostics on a framing pass.
#[allow(clippy::too_many_lines)]
pub fn compile(smoke: &Smoke, style: &StyleCue, plan: &Plan) -> Result<(String, Report), String> {
    let recs: BTreeMap<&str, &BeatRecord> = smoke.records.iter().map(|r| (r.beat.as_str(), r)).collect();
    for b in &plan.beats {
        if !recs.contains_key(b.beat.as_str()) {
            return Err(format!("{} is not a beat of this clip", b.beat));
        }
        check(b)?;
    }
    let keep: Vec<&str> = plan.beats.iter().map(|b| b.beat.as_str()).collect();
    let header = smoke.header_keep(&keep);
    let tracks = smoke.tracks();
    let find = |ir: &cue_doc::ir::Ir, b: &str| -> Result<cue_doc::ir::IrBeat, String> {
        ir.beats.iter().find(|x| x.id.as_str() == b).cloned().ok_or_else(|| format!("{b} fell out of the cut"))
    };
    // pass 0, the bare cut: which side each beat leaves free (the truck heads that way)
    let bare: String = plan.beats.iter().map(|b| format!("beat \"{}\" {{\n}}\n", b.beat)).collect();
    let ir0 = smoke.compile_scene(&format!("{header}{bare}"))?;
    let aspect = f64::from(ir0.canvas[0]) / f64::from(ir0.canvas[1]);
    let frame_px = f64::from(ir0.canvas[1]);
    let solver = Solver { lib: smoke.library(), aspect };
    let frame = Frame::reels(aspect);
    let mut sides = Vec::with_capacity(plan.beats.len());
    let mut rigs = Vec::with_capacity(plan.beats.len());
    for (i, pb) in plan.beats.iter().enumerate() {
        let irb = find(&ir0, &pb.beat)?;
        let bare_subject = subject_in(&solver, &irb, tracks, aspect, 0.0);
        let head = track_box(&solver, &irb, tracks, aspect, 0.0, "subject.head").or(bare_subject.head);
        sides.push(free_side(head, bare_subject.face, &frame, i));
        rigs.push(rig_of(pb)?);
    }
    // pass 1, each beat's camera move: the solver sees the face where the camera puts it (a
    // rack moves no plate, and its runs do not exist yet)
    let framing: String = plan
        .beats
        .iter()
        .enumerate()
        .map(|(i, b)| {
            let cam = if rigs[i] == "rack" { String::new() } else { camera(&b.beat, rigs[i], sides[i], None, None) };
            format!("beat \"{}\" {{\n{cam}}}\n", b.beat)
        })
        .collect();
    let ir1 = smoke.compile_scene(&format!("{header}{framing}"))?;
    let fonts = &smoke.engine.fonts;
    let mut body = String::new();
    let mut report = Report::default();
    let mut prev: Option<&str> = None;
    for (bi, pb) in plan.beats.iter().enumerate() {
        let rec = recs[pb.beat.as_str()];
        let irb = find(&ir1, &pb.beat)?;
        let len = (irb.span.end - irb.span.start).as_secs_f64();
        let side = sides[bi];
        let b = pb.beat.as_str();
        let seed = b.trim_start_matches('b').parse::<usize>().unwrap_or(bi);
        // entrance times: each run on its spoken word, in order through the beat
        let mut cursor = 0usize;
        let mut ats = Vec::with_capacity(pb.runs.len());
        let mut unmatched = Vec::new();
        for r in &pb.runs {
            // a silent clip has no words: `at` may give the entrance as seconds into the beat
            if let Some(secs) = r.at.as_deref().and_then(|a| a.strip_suffix('s')).and_then(|a| a.parse::<f64>().ok()) {
                ats.push(secs.max(0.0));
                continue;
            }
            let key = norm(r.at.as_deref().unwrap_or_else(|| r.w.split_whitespace().next().unwrap_or("")));
            let found = rec.words.iter().enumerate().skip(cursor).find(|(_, w)| norm(&w.text) == key);
            let t = match found {
                Some((k, w)) => {
                    cursor = k + 1;
                    (w.t.start - rec.t.start - 0.03).max(0.0)
                }
                None => {
                    unmatched.push(r.w.clone());
                    ats.last().copied().unwrap_or(0.0)
                }
            };
            ats.push(t);
        }
        // the face only has to stay clear while type is up: from the first entrance on
        let from = ats.iter().copied().fold(f64::INFINITY, f64::min);
        let from = if from.is_finite() { from } else { 0.0 };
        let subject = subject_in(&solver, &irb, tracks, aspect, from);
        // the whole head (hair, the back of the head): what cards and arcs must clear
        let hair = track_box(&solver, &irb, tracks, aspect, from, "subject.head").or(subject.head);
        let around = Subject { head: hair, ..subject };
        let mut mode = mode_of(&pb.arch);
        let breathe = pb.arch == "breathe";
        let role_of = |r: &PlanRun| -> String {
            if breathe && r.r == "display" { "sans-bold".to_owned() } else { r.r.clone() }
        };
        // runs bound to the head ride its tracked box; the rest go to the lockup solver
        let on_head = |r: &PlanRun| matches!(r.p.as_deref(), Some("arc-head" | "wrap"));
        let mut solve_ix = Vec::new();
        let mut runs_in = Vec::new();
        for (i, r) in pb.runs.iter().enumerate() {
            if on_head(r) {
                continue;
            }
            let role = role_of(r);
            runs_in.push(RunIn {
                text: r.w.clone(),
                font: role_font(style, &role)?,
                fallbacks: vec![],
                scale: r.s.clamp(0.55, 3.2) * if breathe { 0.5 } else { 1.0 },
                tracking: match role.as_str() {
                    "display" | "sans-bold" => -0.045,
                    "condensed" => -0.02,
                    _ => -0.01,
                },
                line: r.l.unwrap_or(i),
                z: r.z.unwrap_or(0.0),
            });
            solve_ix.push(i);
        }
        let face_box = subject.face.or(subject.head);
        let mut fell_forward = false;
        // a selection frame's handles sit outside the ink: keep that ink off the frame edges
        let frame = if pb.runs.iter().any(|r| r.x.as_deref() == Some("selection")) {
            Frame { side: frame.side + 0.04, ..frame }
        } else {
            frame
        };
        let solved = if runs_in.is_empty() {
            None
        } else if mode == Mode::BehindHero {
            match behind_hero(fonts, &runs_in, &subject, hair, &frame).map_err(|e| format!("{b}: {e}"))? {
                Some(s) => Some(s),
                None => {
                    // a hero the head would mostly hide reads as nothing: set it all in front
                    fell_forward = true;
                    mode = Mode::MixedStack;
                    Some(lockup::solve(fonts, &runs_in, mode, &subject, &frame).map_err(|e| format!("{b}: {e}"))?)
                }
            }
        } else {
            Some(lockup::solve(fonts, &runs_in, mode, &subject, &frame).map_err(|e| format!("{b}: {e}"))?)
        };
        let mut placed: Vec<Option<lockup::RunOut>> = vec![None; pb.runs.len()];
        if let Some(s) = &solved {
            for (k, o) in solve_ix.iter().zip(&s.runs) {
                placed[*k] = Some(o.clone());
            }
        }
        let any_behind = placed.iter().flatten().any(|o| o.behind);
        let flash = mode == Mode::WordFlash;
        // depth: rack from the deepest run to the nearest
        let ids: Vec<String> = (0..pb.runs.len()).map(|i| format!("{b}.w{}", i + 1)).collect();
        let rack = {
            let mut by_z: Vec<(usize, f64)> = placed.iter().enumerate().filter_map(|(i, o)| o.as_ref().map(|o| (i, o.z))).collect();
            by_z.sort_by(|a, b| a.1.total_cmp(&b.1));
            match (by_z.first(), by_z.last()) {
                (Some(f), Some(n)) if n.1 - f.1 > 0.05 => Some((ids[f.0].as_str(), ids[n.0].as_str())),
                _ => None,
            }
        };
        body.push_str(&format!("\nbeat \"{b}\" archetype=\"{}\" {{\n", pb.arch));
        body.push_str(&camera(b, rigs[bi], side, rack, pb.ramp));
        if any_behind {
            body.push_str(&format!("    matte \"{b}.subject\" of=\"clip.person\" z=0\n"));
        }
        if pb.look.as_deref() == Some("mono") {
            // fx stack by z under the type: the background greys first, then the rim lights
            body.push_str(&format!("    fx \"{b}.mono\" kind=\"bw-grain\" amount=1.0 on=\"background\" z=0.05\n"));
            body.push_str(&format!("    fx \"{b}.rim\" kind=\"silhouette-glow\" amount=0.8 params=\"1 0.96 0.88 2.2 0.55 0.35\" z=0.1\n"));
        } else if pb.arch == "impact-cut" {
            body.push_str(&format!("    fx \"{b}.bw\" kind=\"bw-grain\" amount=1 z=0.02\n"));
        }
        // the hero: the biggest front run set by the solver
        let hero = placed
            .iter()
            .enumerate()
            .filter_map(|(i, o)| o.as_ref().filter(|o| !o.behind).map(|o| (i, area(o.ink))))
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(i, _)| i);
        let mut redacted = 0usize;
        for (i, r) in pb.runs.iter().enumerate() {
            let id = &ids[i];
            let role = role_of(r);
            let tint = r.c.as_deref().unwrap_or("ink");
            let at = ats[i];
            let until = if flash { ats.get(i + 1).copied().filter(|n| *n > at) } else { None };
            let words = r.w.split_whitespace().count();
            let script = role == "script";
            let finish = r.x.as_deref().or((Some(i) == hero && pb.marks.iter().any(|m| m == "brackets")).then_some("selection"));
            let tracking = match role.as_str() {
                "display" | "sans-bold" => -0.045,
                "condensed" => -0.02,
                _ => -0.01,
            };
            let mut kids: Vec<String> = Vec::new();
            let Some(o) = placed[i].as_ref() else {
                // round the head (or, when the head sits too high for the crown, a free arc
                // over it, inside the title-safe band)
                let head = hair.or(subject.face).unwrap_or([-0.12, -0.05, 0.12, 0.25]);
                let size = 0.045 * r.s.clamp(0.55, 3.2);
                let (hw, hh) = (head[2] - head[0], head[3] - head[1]);
                let crown = (head[1] + head[3]) / 2.0 + (hw * 0.62).max(hh * 0.5);
                let wrap = r.p.as_deref() == Some("wrap");
                let top = if wrap { head[3] + size * 0.7 } else { crown } + size;
                let geo = if top < frame.top {
                    format!(
                        "anchor=\"subject.head\" path=\"{}\" around=\"subject.head\"{}",
                        if wrap { "silhouette" } else { "arc" },
                        if wrap { "" } else { " sweep=125" }
                    )
                } else {
                    format!(
                        "anchor=\"frame.center\" offset=\"{:+.4},{:+.4}\" path=\"arc\" radius=0.32 sweep=80",
                        ((head[0] + head[2]) / 2.0).clamp(-0.2, 0.2),
                        frame.top - size * 1.2
                    )
                };
                let mut line = format!(
                    "    text \"{id}\" role=\"{role}\" slot=\"{}\" {geo} per=\"word\" stagger=0.07 size={size:.4} tint=\"{tint}\" tracking={tracking:.3} z=0.300 shadow-blur=0.018 shadow-alpha=0.55 out=\"float\"",
                    r.w.replace('"', "")
                );
                if let Some(g) = r.g.filter(|g| *g > 0.0) {
                    line.push_str(&format!(" glow={g:.2} bloom-tint=\"{tint}\""));
                }
                if at > 0.0 {
                    line.push_str(&format!(" at=\"{b}+{}\"", secs(at)));
                }
                kids.extend(drift(0.0025));
                body.push_str(&with_kids(line, &kids));
                continue;
            };
            let behind = o.behind;
            let glow = r.g.unwrap_or(if behind { 0.9 } else { 0.0 });
            // kinetic: the glyph paths carry the snap-in (a raised, defocused drop per unit)
            let kinetic: Option<(&str, &str, f64)> = if flash || behind || script || o.rotation != 0.0 {
                None
            } else {
                let path = r.p.as_deref().unwrap_or("line");
                Some(if words > 1 { (path, "word", 0.07) } else { (path, "glyph", 0.035) })
            };
            let mono = pb.look.as_deref() == Some("mono");
            let z = match (behind, o.z == 0.0) {
                // over the mono look's rim pass, which redraws the speaker
                (false, _) if mono => 0.30 + 0.002 * i as f64,
                // behind the subject's matte (z 0): the type has to sit deeper than it
                (true, true) => -0.05 - 0.001 * i as f64,
                (true, false) => o.z.min(-0.02),
                (false, true) => 0.05 + 0.001 * i as f64,
                (false, false) => if any_behind { o.z.max(0.02) } else { o.z },
            };
            let mut line = format!(
                "    text \"{id}\" role=\"{role}\" slot=\"{}\" anchor=\"frame.center\" side=\"{}\" size={:.4} offset=\"{:+.4},{:+.4}\" z={z:.3} tint=\"{tint}\" tracking={tracking:.3}",
                r.w.replace('"', ""),
                if behind { "behind" } else { "front" },
                o.size,
                o.offset[0],
                o.offset[1],
            );
            if let Some((path, per, stagger)) = kinetic {
                line.push_str(&format!(" path=\"{path}\" per=\"{per}\" stagger={stagger}"));
                if path == "arc" {
                    let w = o.ink[2] - o.ink[0];
                    line.push_str(&format!(" radius={:.3} sweep=110", (w * 1.1).max(0.25)));
                }
                if let Some(e) = r.e.as_deref() {
                    line.push_str(&format!(" in=\"{e}\""));
                }
            } else if !behind && !script {
                line.push_str(&format!(" in=\"{}\"", r.e.as_deref().unwrap_or("blur-pop")));
            }
            if let Some(f) = finish
                && kinetic.is_some()
            {
                line.push_str(&format!(" finish=\"{f}\""));
            }
            if o.rotation != 0.0 {
                line.push_str(&format!(" rotation={:.1}", o.rotation));
            }
            if glow > 0.0 {
                line.push_str(&format!(" glow={glow:.2}"));
                if tint != "ink" {
                    line.push_str(&format!(" bloom-tint=\"{tint}\""));
                }
            }
            if !behind {
                line.push_str(" shadow-blur=0.016 shadow-alpha=0.55");
            }
            if at > 0.0 {
                line.push_str(&format!(" at=\"{b}+{}\"", secs(at)));
            }
            match until {
                Some(next) => line.push_str(&format!(" until=\"{b}+{}\"", secs(next))),
                // everything held leaves before the cut
                None if !flash => line.push_str(if behind { " out=\"rack-focus\"" } else { " out=\"float\"" }),
                None => {}
            }
            if behind {
                // the hero behind the head: a defocused, white-hot pop that settles into place
                kids.push("animate prop=\"glow\" from=3.5 to=0 curve=\"expo-out\" over=\"0.7s\"".to_owned());
                kids.push("animate prop=\"blur\" from=1.6 to=0 curve=\"expo-out\" over=\"0.5s\"".to_owned());
                kids.push("animate prop=\"scale\" from=0.9 to=1 curve=\"smart-overshoot\" over=\"0.6s\"".to_owned());
                kids.push("animate prop=\"opacity\" from=0 to=1 curve=\"expo-out\" over=\"0.15s\"".to_owned());
            } else if script {
                // a script writes itself on
                kids.push("animate prop=\"reveal\" from=0 to=1 curve=\"expo-in-out\" over=\"0.7s\"".to_owned());
                if glow > 0.0 {
                    kids.push("animate prop=\"glow\" from=2.2 to=0 curve=\"glide\" over=\"1.1s\"".to_owned());
                }
            } else if pb.redact {
                // under a redact bar the glow would bleed past it: hold it dark until the bar
                // has slid off, then flare as the word is revealed
                let reveal = at + 0.45 + redacted as f64 * 0.3 + 0.3;
                if glow > 0.0 {
                    kids.push(format!(
                        "animate prop=\"glow\" from={:.2} to=0 curve=\"expo-out\" over=\"0.1s\" at=\"{b}+{}\"",
                        -glow,
                        secs(reveal)
                    ));
                }
                if Some(i) == hero {
                    kids.extend(impact(b, reveal, 2.5));
                }
            } else if Some(i) == hero && !flash {
                kids.push("animate prop=\"glow\" from=2.5 to=0 curve=\"expo-out\" over=\"0.6s\"".to_owned());
            }
            // held type keeps living: a slow push of its own and a wander
            let hold = until.unwrap_or(len) - at;
            if !flash && hold > 1.2 {
                kids.extend(drift(0.0025));
                kids.push(format!(
                    "animate prop=\"scale\" to=1.035 curve=\"glide\" over=\"{}\" at=\"{b}+{}\"",
                    secs((hold - 0.9).max(0.3)),
                    secs(at + 0.5)
                ));
            }
            body.push_str(&with_kids(line, &kids));
            if pb.redact && !behind {
                body.push_str(&redact_bar(b, i, redacted, o.ink, z, at));
                redacted += 1;
            }
        }
        // marks off the hero's ink
        if let Some(h) = hero
            && let Some(o) = &placed[h]
        {
            let tint = pb.runs[h].c.as_deref().unwrap_or("ink");
            let color = if ["accent", "gold", "blue"].contains(&tint) { tint } else { "gold" };
            body.push_str(&marks(b, &pb.marks, o.ink, color, ats[h], &frame, frame_px));
        }
        // cards into the free column: the deck deals, peels out, and the big card slams in
        let deck_until = if pb.big { len * 0.5 } else { len };
        if pb.cards > 0 {
            let start = (len * 0.12).clamp(0.15, 0.5);
            body.push_str(&deck(b, pb.cards, seed, side, &around, &frame, start, deck_until).0);
        }
        if pb.big {
            let at = if pb.cards > 0 { deck_until + 0.02 } else { (len * 0.3).clamp(0.3, 0.9) };
            body.push_str(&big_card(b, seed, side, &around, &frame, at, len));
        }
        if !pb.cut.is_empty() {
            body.push_str(&loupes(b, &pb.cut, side, &around, &frame));
        }
        body.push_str("}\n");
        if let (Some(p), Some(tr)) = (prev, pb.tr.as_deref()) {
            let motive = if tr == "bloom-flash" { "exposure" } else { "camera" };
            body.push_str(&format!("transition \"{b}.in\" kind=\"{tr}\" from=\"{p}\" to=\"{b}\" motive=\"{motive}\"\n"));
        }
        prev = Some(b);
        report.beats.push(BeatReport {
            beat: b.to_owned(),
            mode: format!("{mode:?}{}", if fell_forward { " (behind hero fell forward)" } else { "" }),
            camera: rigs[bi].to_owned(),
            side: side.name().to_owned(),
            collisions: solved.as_ref().map_or(0, |s| s.collisions.len()),
            face_hits: solved.as_ref().map_or(0, |s| s.face_hits.len()),
            out_of_frame: solved.as_ref().map_or(0, |s| s.out_of_frame.len()),
            unmatched,
            face: face_box.map(|f| f.map(|v| (v * 1000.0).round() / 1000.0)),
            head: hair.map(|f| f.map(|v| (v * 1000.0).round() / 1000.0)),
        });
    }
    Ok((format!("{header}{body}"), report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hairlines_hold_their_pixel_weight_at_any_size() {
        for size in [0.06, 0.1, 0.2] {
            let w = hairline(2.2, 1920.0, size, [200.0, 200.0]);
            // back through the compositor's own scaling: width / 900 of the drawn art's frame
            let px = w / 900.0 * 1920.0 * size / cue_core::kit::ART_SPAN;
            assert!((px - 2.2).abs() < 1e-6, "{size}: {px}");
        }
    }

    #[test]
    fn every_archetype_moves_the_camera() {
        for arch in ["hero-behind", "mixed-stack", "depth-3d", "word-flash", "impact-cut", "breathe", "detail-cutouts"] {
            let pb = PlanBeat {
                beat: "b01".into(),
                arch: arch.into(),
                runs: vec![],
                tr: None,
                cut: vec![],
                ramp: None,
                cam: None,
                cards: 0,
                big: false,
                marks: vec![],
                look: None,
                redact: false,
            };
            let rig = rig_of(&pb).unwrap_or("none");
            let line = camera("b01", rig, Side::Left, None, None);
            assert!(!line.contains("follow"), "{arch}: {line}");
            assert!(line.contains("rig=\"push\"") || line.contains("pull") || line.contains("truck") || line.contains("tilt"), "{arch}: {line}");
        }
    }

    #[test]
    fn raw_crops_and_unknown_words_are_refused() {
        let mut pb = PlanBeat {
            beat: "b01".into(),
            arch: "detail-cutouts".into(),
            runs: vec![],
            tr: None,
            cut: vec!["eyeball".into()],
            ramp: None,
            cam: None,
            cards: 0,
            big: false,
            marks: vec![],
            look: None,
            redact: false,
        };
        assert!(check(&pb).is_err());
        pb.cut = vec!["eyes".into()];
        assert!(check(&pb).is_ok());
        let s = loupes("b01", &pb.cut, Side::Right, &Subject::default(), &Frame::reels(9.0 / 16.0));
        assert!(s.contains("radius=0.14") && s.contains("border-width=0.012"), "{s}");
        pb.marks = vec!["scribble".into()];
        assert!(check(&pb).is_err());
    }
}
