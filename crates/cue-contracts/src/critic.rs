//! The critic's contracts (09): findings, the gate-2 pairwise rubric, and the eyes requests
//! for index stage 7. No statistical distance-to-reference exists anywhere in these types.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, CodeKind};
use crate::ids::{BeatId, NodeId};

/// Which gate produced a finding.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(rename_all = "lowercase")]
pub enum GateNo {
    /// Analytic, from the document + index.
    Analytic,
    /// Pairwise eyes review.
    Eyes,
    /// Taste patches re-applied and verified.
    Taste,
}

/// `fail` (gates 1 and 3) or `weak` (gate 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum FindingSeverity {
    Fail,
    Weak,
}

/// One finding (09 §6). Always addressed by beat, with a fix hint naming a verb.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Finding {
    pub gate: GateNo,
    pub code: Code,
    pub beat: BeatId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub node: Option<NodeId>,
    /// Seconds on the output timeline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub span: Option<[f64; 2]>,
    pub reason: String,
    /// e.g. `tune b07.keyword {zone: top-right}`.
    pub fix_hint: String,
    pub severity: FindingSeverity,
}

impl Finding {
    /// A finding must use a finding code.
    #[must_use]
    pub fn is_well_formed(&self) -> bool {
        self.code.kind() == CodeKind::Finding
            && !self.reason.is_empty()
            && !self.fix_hint.is_empty()
            && matches!(
                (self.gate, self.severity),
                (GateNo::Analytic | GateNo::Taste, FindingSeverity::Fail) | (GateNo::Eyes, FindingSeverity::Weak)
            )
    }
}

/// A gate's verdict on a render round.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum GateVerdict {
    Pass,
    Fail,
    /// Gate 2 without eyes: visible note on the card, queued for review.
    Skipped,
}

/// The whole critic outcome for one round.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CriticReport {
    /// 1..=3 fix rounds (09 §1).
    pub round: u8,
    pub analytic: GateVerdict,
    pub eyes: GateVerdict,
    pub taste: GateVerdict,
    pub findings: Vec<Finding>,
}

impl CriticReport {
    /// done = gate 1 zero fails ∧ gate 2 no weak ∧ gate 3 every patch applied.
    #[must_use]
    pub fn done(&self) -> bool {
        self.analytic == GateVerdict::Pass && self.eyes != GateVerdict::Fail && self.taste == GateVerdict::Pass
    }
}

/// A relative judgement versus the reference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Relative {
    Weaker,
    Equal,
    Stronger,
}

/// Is the idea lazy or literal?
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum IdeaGrade {
    Lazy,
    Fine,
    Inspired,
}

/// A media handle the eyes provider can read (a proxy clip in a temp folder or a Files API upload).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ClipRef {
    /// Absolute local path of the proxy clip.
    pub path: String,
    pub fps: f64,
    pub start_s: f64,
    pub end_s: f64,
}

/// Gate 2: one pairwise comparison (09 §3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CompareRequest {
    pub beat: BeatId,
    /// The rendered beat, 480p proxy, 8 fps, ±0.5 s context.
    pub beat_clip: ClipRef,
    /// The closest template ref by archetype. Never shown to the main model.
    pub ref_clip: ClipRef,
    /// The beat's words with stressed words upper-cased.
    pub speech: String,
    pub prompt_version: u32,
}

/// Gate 2's JSON answer, schema-enforced.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CompareAnswer {
    pub alive: Relative,
    pub craft: Relative,
    pub idea: IdeaGrade,
    pub matches_style: bool,
    pub weakest_moment_s: f64,
    pub fix: String,
}

impl CompareAnswer {
    /// The verdict rule (09 §3).
    #[must_use]
    pub fn is_weak(&self) -> bool {
        self.alive == Relative::Weaker
            || self.craft == Relative::Weaker
            || self.idea == IdeaGrade::Lazy
            || !self.matches_style
    }
}

/// Index stage 7: one structured call per shot (02 §7).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ShotsRequest {
    pub shot: String,
    /// Proxy clip at 2 fps, low media resolution.
    pub clip: ClipRef,
    /// `b07 12.40-14.95 "the problem is attention"` per beat in the shot.
    pub beats: Vec<String>,
    pub prompt_version: u32,
}

/// A gesture seen on a word.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Gesture {
    pub kind: String,
    pub beat: BeatId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub word: Option<String>,
}

/// A prop held or shown, with a box on one named frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PropSighting {
    pub name: String,
    pub beat: BeatId,
    pub frame_s: f64,
    /// Normalised [x, y, w, h].
    pub rect: [f64; 4],
}

/// Per-beat eyes notes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BeatEyes {
    pub beat: BeatId,
    #[serde(default)]
    pub gestures: Vec<Gesture>,
    #[serde(default)]
    pub expressions: Vec<String>,
    #[serde(default)]
    pub on_screen_text: Vec<String>,
}

/// Stage 7's JSON answer, schema-enforced.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ShotsAnswer {
    pub beats: Vec<BeatEyes>,
    #[serde(default)]
    pub props: Vec<PropSighting>,
    /// ≤ 12 words.
    pub scene: String,
}

impl ShotsAnswer {
    /// Structural checks beyond the JSON schema (the repair retry gets this message).
    pub fn validate(&self) -> Result<(), String> {
        if self.scene.split_whitespace().count() > 12 {
            return Err("scene is at most 12 words".into());
        }
        for p in &self.props {
            if p.rect.iter().any(|v| !(0.0..=1.0).contains(v)) {
                return Err(format!("prop {} has a box outside 0..1", p.name));
            }
        }
        Ok(())
    }
}

/// Provider health for the fallback chain (03 §6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Health {
    Ok,
    Quota { retry_after_s: u32 },
    AuthExpired,
    Offline,
    Unavailable { reason: String },
}
