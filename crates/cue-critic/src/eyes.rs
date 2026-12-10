//! Gate 2 (09 §3): pairwise, never absolute. Which beats are reviewed, the request each gets,
//! and how an answer becomes a finding. The eyes see only pixels, the words and the reference:
//! never the model's storyboard reasoning.

use cue_contracts::codes::Code;
use cue_contracts::critic::{ClipRef, CompareAnswer, CompareRequest, Finding, GateNo};
use cue_contracts::ids::BeatId;
use cue_contracts::traits::CriticInput;
use cue_doc::ir::{Ir, IrKind};

use crate::{Scene, finding};

/// The eyes prompt version (bumping it re-reviews cached comparisons).
pub const PROMPT_VERSION: u32 = 1;
/// The review proxy: 8 fps with ±0.5 s of context.
const PROXY_FPS: f64 = 8.0;
const CONTEXT_S: f64 = 0.5;
/// Hook beats always reviewed, then this share of the rest.
const HOOK: usize = 3;
const SAMPLE_PCT: u64 = 30;

/// A raw beat shows only the footage: nothing to judge.
fn is_raw(ir: &Ir, beat: &BeatId) -> bool {
    !ir.walk().iter().any(|n| &n.beat == beat && !matches!(n.kind, IrKind::Matte { .. } | IrKind::Fx { .. }))
}

/// The beats gate 2 reviews this round: every beat touched in the last fix round, the hook's
/// non-raw beats, and a seeded 30 % of the remaining non-raw beats (reproducible).
#[must_use]
pub fn select(ir: &Ir, touched: &[BeatId], seed: u64) -> Vec<BeatId> {
    let mut out: Vec<BeatId> = Vec::new();
    let non_raw: Vec<&BeatId> = ir.beats.iter().map(|b| &b.id).filter(|b| !is_raw(ir, b)).collect();
    for (i, b) in non_raw.iter().enumerate() {
        let sampled = cue_doc::ir::seed(b.as_str(), "critic.eyes") ^ seed;
        if touched.contains(b) || i < HOOK || sampled % 100 < SAMPLE_PCT {
            out.push((*b).clone());
        }
    }
    for b in touched {
        if !out.contains(b) && ir.beats.iter().any(|x| &x.id == b) {
            out.push(b.clone());
        }
    }
    out
}

/// The comparison requests for this round. A beat whose archetype has no template reference
/// cannot be compared and is left out (the card lists it as unreviewed).
#[must_use]
pub fn requests(
    s: &Scene<'_>,
    input: &CriticInput,
    seed: u64,
    reference: &dyn Fn(Option<&str>) -> Option<ClipRef>,
) -> Vec<CompareRequest> {
    let path = input.render_path.display().to_string();
    let mut out = Vec::new();
    for id in select(s.ir, &input.touched, seed) {
        let Some(b) = s.ir.beats.iter().find(|b| b.id == id) else { continue };
        let Some(ref_clip) = reference(b.archetype.as_deref()) else { continue };
        let speech = s
            .records
            .iter()
            .find(|r| r.beat == id)
            .map(|r| {
                r.words
                    .iter()
                    .map(|w| if w.stress_st.is_some() { w.text.to_uppercase() } else { w.text.clone() })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        out.push(CompareRequest {
            beat: id.clone(),
            beat_clip: ClipRef {
                path: path.clone(),
                fps: PROXY_FPS,
                start_s: (b.span.start.as_secs_f64() - CONTEXT_S).max(0.0),
                end_s: b.span.end.as_secs_f64() + CONTEXT_S,
            },
            ref_clip,
            speech,
            prompt_version: PROMPT_VERSION,
        });
    }
    out
}

/// An answer's verdict (09 §3): weak → one finding carrying the eyes' fix, at the weakest moment.
#[must_use]
pub fn verdict(beat: &BeatId, clip_start: f64, a: &CompareAnswer) -> Option<Finding> {
    if !a.is_weak() {
        return None;
    }
    let mut why = Vec::new();
    if a.alive == cue_contracts::critic::Relative::Weaker {
        why.push("less alive than the reference");
    }
    if a.craft == cue_contracts::critic::Relative::Weaker {
        why.push("weaker craft than the reference");
    }
    if a.idea == cue_contracts::critic::IdeaGrade::Lazy {
        why.push("a lazy or literal idea");
    }
    if !a.matches_style {
        why.push("off the template's style");
    }
    let t = clip_start + a.weakest_moment_s.max(0.0);
    Some(finding(
        GateNo::Eyes,
        Code::FWeak,
        beat,
        None,
        Some([t, t + 0.5]),
        format!("{beat}: {}", why.join(", ")),
        a.fix.clone(),
    ))
}
