//! The moving-captions choreography harness (`cue-edit`): an indexed talking head becomes a
//! compact Director Sheet the model reads, the model answers with a short declarative plan
//! (one entry per beat: an archetype and its runs of type), and the harness compiles the plan
//! into a scene: cameras, mattes, cut-outs, transitions and text nodes placed by the
//! typography-aware layout solver against the speaker's tracked face and head.
//!
//! The plan never carries coordinates: where every word goes is solved here, from shaped ink
//! and the tracks, so a plan stays 40 to 80 lines and cannot put type on a face.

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
    pub collisions: usize,
    pub face_hits: usize,
    pub out_of_frame: usize,
    /// Runs whose `at` word was not found in the beat (entered at the beat's start).
    pub unmatched: Vec<String>,
    /// The face box the solver avoided (scene units), rounded.
    pub face: Option<[f64; 4]>,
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

/// Where the speaker's face and head land on the output frame over a beat (union of samples),
/// with the beat's camera framing applied.
fn subject_in(solver: &Solver<'_>, b: &cue_doc::ir::IrBeat, tracks: &dyn Tracks, aspect: f64, from_secs: f64) -> Subject {
    let src_aspect = source_aspect(tracks, aspect);
    let rect = |anchor: &str| -> Option<[f64; 4]> {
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
    };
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

/// The camera every beat runs: an operator following the face (late, part way), breathing.
fn camera(beat: &str, arch: &str, focus: Option<&str>, ramp: Option<f64>) -> String {
    let mut s = format!(
        "    camera \"{beat}.cam\" rig=\"follow\" anchor=\"subject.face\" lag=0.18 stiffness=200 drift=\"breath\""
    );
    if arch == "depth-3d"
        && let Some(f) = focus
    {
        s.push_str(&format!(" aperture=2.6 focus=\"{f}\""));
    }
    if let Some(r) = ramp.filter(|r| *r > 1.0) {
        s.push_str(&format!(" ramp={r:.2} ramp-len=0.35"));
    }
    s.push('\n');
    s
}

/// Compile `plan` on `smoke`'s clip into a whole scene: a cut keeping only the beats the plan
/// names (in index order), each staged by its archetype.
///
/// # Errors
/// A beat the index does not have, a role the template lacks, a run with no ink, or the
/// compiler's diagnostics on the framing pass.
pub fn compile(smoke: &Smoke, style: &StyleCue, plan: &Plan) -> Result<(String, Report), String> {
    let recs: BTreeMap<&str, &BeatRecord> = smoke.records.iter().map(|r| (r.beat.as_str(), r)).collect();
    for b in &plan.beats {
        if !recs.contains_key(b.beat.as_str()) {
            return Err(format!("{} is not a beat of this clip", b.beat));
        }
    }
    // framing pass: cameras only, so the solver sees the face where each beat's camera puts it
    let mut framing = String::new();
    for b in &plan.beats {
        framing.push_str(&format!("beat \"{}\" {{\n{}}}\n", b.beat, camera(&b.beat, "", None, None)));
    }
    let keep: Vec<&str> = plan.beats.iter().map(|b| b.beat.as_str()).collect();
    let header = smoke.header_keep(&keep);
    let ir0 = smoke.compile_scene(&format!("{header}{framing}"))?;
    let aspect = f64::from(ir0.canvas[0]) / f64::from(ir0.canvas[1]);
    let solver = Solver { lib: smoke.library(), aspect };
    let frame = Frame::reels(aspect);
    let fonts = &smoke.engine.fonts;
    let mut body = String::new();
    let mut report = Report::default();
    let mut prev: Option<&str> = None;
    for pb in &plan.beats {
        let rec = recs[pb.beat.as_str()];
        let Some(irb) = ir0.beats.iter().find(|x| x.id.as_str() == pb.beat) else {
            return Err(format!("{} fell out of the cut", pb.beat));
        };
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
        let subject = subject_in(&solver, irb, smoke.tracks(), aspect, if from.is_finite() { from } else { 0.0 });
        let mode = mode_of(&pb.arch);
        let b = pb.beat.as_str();
        let mut runs_in = Vec::with_capacity(pb.runs.len());
        for (i, r) in pb.runs.iter().enumerate() {
            let role = if pb.arch == "breathe" && r.r == "display" { "sans-bold" } else { r.r.as_str() };
            runs_in.push(RunIn {
                text: r.w.clone(),
                font: role_font(style, role)?,
                fallbacks: vec![],
                scale: r.s.clamp(0.55, 3.2) * if pb.arch == "breathe" { 0.5 } else { 1.0 },
                tracking: match role {
                    "display" | "sans-bold" => -0.045,
                    "condensed" => -0.02,
                    _ => -0.01,
                },
                line: r.l.unwrap_or(i),
                z: r.z.unwrap_or(0.0),
            });
        }
        let face_box = subject.face.or(subject.head);
        let solved = if runs_in.is_empty() {
            None
        } else {
            Some(lockup::solve(fonts, &runs_in, mode, &subject, &frame).map_err(|e| format!("{b}: {e}"))?)
        };
        body.push_str(&format!("\nbeat \"{b}\" archetype=\"{}\" {{\n", pb.arch));
        let focus_id = (pb.arch == "depth-3d").then(|| format!("{b}.w1"));
        body.push_str(&camera(b, &pb.arch, focus_id.as_deref(), pb.ramp));
        let any_behind = solved.as_ref().is_some_and(|s| s.runs.iter().any(|o| o.behind));
        if any_behind {
            body.push_str(&format!("    matte \"{b}.subject\" of=\"clip.person\" z=0\n"));
        }
        if pb.arch == "impact-cut" {
            body.push_str(&format!("    fx \"{b}.bw\" kind=\"bw-grain\" amount=1 z=0.02\n"));
        }
        if let Some(s) = &solved {
            for (i, (r, o)) in pb.runs.iter().zip(&s.runs).enumerate() {
                let role = &runs_in[i];
                let role_name = if pb.arch == "breathe" && r.r == "display" { "sans-bold" } else { r.r.as_str() };
                let behind = o.behind;
                let tint = r.c.as_deref().unwrap_or("ink");
                let enter = r.e.as_deref().unwrap_or("blur-pop");
                let glow = r.g.unwrap_or(if behind { 0.9 } else { 0.0 });
                let mut line = format!(
                    "    text \"{b}.w{}\" role=\"{role_name}\" slot=\"{}\" anchor=\"frame.center\" side=\"{}\" size={:.4} offset=\"{:+.4},{:+.4}\" z={:.3} tint=\"{tint}\" tracking={:.3} in=\"{enter}\"",
                    i + 1,
                    r.w.replace('"', ""),
                    if behind { "behind" } else { "front" },
                    o.size,
                    o.offset[0],
                    o.offset[1],
                    match (behind, o.z == 0.0) {
                        // behind the subject's matte (z 0): the type has to sit deeper than it
                        (true, true) => -0.05 - 0.001 * i as f64,
                        (true, false) => o.z.min(-0.02),
                        (false, true) => 0.05 + 0.001 * i as f64,
                        (false, false) => if any_behind { o.z.max(0.02) } else { o.z },
                    },
                    role.tracking,
                );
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
                let at = ats[i];
                if at > 0.0 {
                    line.push_str(&format!(" at=\"{b}+{at:.3}s\""));
                }
                if mode == Mode::WordFlash
                    && let Some(next) = ats.get(i + 1)
                    && *next > at
                {
                    line.push_str(&format!(" until=\"{b}+{next:.3}s\""));
                }
                line.push('\n');
                body.push_str(&line);
            }
        }
        if pb.arch == "detail-cutouts" {
            body.push_str(&cutouts(b, &pb.cut, &subject, &frame));
        }
        body.push_str("}\n");
        if let (Some(p), Some(tr)) = (prev, pb.tr.as_deref()) {
            let motive = match tr {
                "zoom-blur" => "camera",
                "bloom-flash" => "exposure",
                _ => "camera",
            };
            body.push_str(&format!("transition \"{b}.in\" kind=\"{tr}\" from=\"{p}\" to=\"{b}\" motive=\"{motive}\"\n"));
        }
        prev = Some(b);
        report.beats.push(BeatReport {
            beat: b.to_owned(),
            mode: format!("{mode:?}"),
            collisions: solved.as_ref().map_or(0, |s| s.collisions.len()),
            face_hits: solved.as_ref().map_or(0, |s| s.face_hits.len()),
            out_of_frame: solved.as_ref().map_or(0, |s| s.out_of_frame.len()),
            unmatched,
            face: face_box.map(|f| f.map(|v| (v * 1000.0).round() / 1000.0)),
        });
    }
    Ok((format!("{header}{body}"), report))
}

/// Borderless live crops floating beside the face, alternating sides, each with a soft
/// shadow (the view's own) and a slow float.
fn cutouts(b: &str, cut: &[String], subject: &Subject, frame: &Frame) -> String {
    let f = subject.face.unwrap_or([-0.1, 0.0, 0.1, 0.25]);
    let cy = (f[1] + f[3]) / 2.0;
    let mut s = String::new();
    for (i, c) in cut.iter().enumerate() {
        // live crops pinned to the frame edges at eye and mouth height, overlapping the face's
        // edge a little, like prints laid on the shot; each its own depth, drifting
        let left = i % 2 == 0;
        let h = 0.105;
        let w = h * 1.9;
        let x = if left { -frame.aspect / 2.0 + frame.side + w / 2.0 } else { frame.aspect / 2.0 - frame.side - w / 2.0 };
        let y = match c.as_str() {
            "mouth" => cy - 0.09,
            "eye.l" | "eye.r" | "eyes" => cy + 0.10,
            _ => cy - (i as f64) * 0.13,
        };
        let zoom = match c.as_str() {
            "eye.l" | "eye.r" => 2.6,
            "eyes" => 1.6,
            "mouth" => 2.2,
            "face" => 1.2,
            _ => 1.8,
        };
        let at = 0.12 + i as f64 * 0.22;
        s.push_str(&format!(
            "    view \"{b}.cut{}\" of=\"subject.{c}\" zoom={zoom} radius=0 size={h:.3} anchor=\"frame.center\" offset=\"{x:+.4},{y:+.4}\" z={:.2} in=\"blur-pop\" at=\"{b}+{at:.2}s\" {{\n        wiggle prop=\"position\" freq=0.4 amp=0.006\n    }}\n",
            i + 1,
            0.10 + 0.02 * i as f64,
        ));
    }
    s
}
