//! # cue-critic
//!
//! The done gate (09). Gate 1 reads the compiled IR exactly as the engine renders it (the same
//! solver, the same text placement) and samples rendered pixels only for contrast. Gate 2 asks
//! the eyes pairwise questions against the template's references. Gate 3 checks every committed
//! taste patch survived into the IR. No statistical distance-to-reference exists here.
//!
//! The harness lends the gates a [`Scene`] through [`Stage`]; the critic never writes the
//! document (09 §5): it reports, and the model fixes through verbs.
#![deny(clippy::todo, clippy::unimplemented)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod analytic;
pub mod eyes;
pub mod taste;

use std::sync::Arc;

use async_trait::async_trait;
use cue_contracts::codes::Code;
use cue_contracts::critic::{ClipRef, Finding, FindingSeverity, GateNo};
use cue_contracts::doc::taste::Patch;
use cue_contracts::ids::{BeatId, NodeId, PatchId};
use cue_contracts::index::BeatRecord;
use cue_contracts::time::Ticks;
use cue_contracts::traits::{CriticError, CriticGate, CriticInput, EyesProvider};
use cue_core::fonts::FontLibrary;
use cue_core::solver::Tracks;
use cue_doc::ir::Ir;
use cue_doc::library::Library;
use cue_doc::patch::PatchOutcome;

/// One rendered frame, sRGB RGBA8, row-major.
#[derive(Debug, Clone)]
pub struct Frame {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

/// The pixels of the render under review (gate 1 samples them for contrast only).
pub trait FrameSource {
    /// The frame shown at output time `t`, or `None` when it cannot be read.
    fn frame(&self, t: Ticks) -> Option<Frame>;
}

/// What the gates read in one review: the compiled document and its world.
pub struct Scene<'a> {
    pub ir: &'a Ir,
    pub lib: &'a Library,
    pub fonts: &'a FontLibrary,
    pub tracks: &'a dyn Tracks,
    pub records: &'a [BeatRecord],
    pub frames: Option<&'a dyn FrameSource>,
    /// Every taste patch in force and what re-applying each did.
    pub patches: &'a [Patch],
    pub outcomes: &'a [(PatchId, PatchOutcome)],
}

/// The harness side of a review: compile the document under review and lend it to a gate.
pub trait Stage: Send + Sync {
    /// Compile `input.doc` with its taste patches and call `f` with the scene.
    ///
    /// # Errors
    /// The render or the index is missing, or the document does not compile.
    fn with_scene(&self, input: &CriticInput, f: &mut dyn FnMut(&Scene<'_>)) -> Result<(), CriticError>;
    /// The closest template reference for a beat's archetype (gate 2's other half), when the
    /// template has one.
    fn reference(&self, input: &CriticInput, archetype: Option<&str>) -> Option<ClipRef>;
}

/// Build a finding; the severity follows the gate (fail for 1 and 3, weak for 2).
#[must_use]
pub fn finding(
    gate: GateNo,
    code: Code,
    beat: &BeatId,
    node: Option<&NodeId>,
    span: Option<[f64; 2]>,
    reason: String,
    fix_hint: String,
) -> Finding {
    let severity = if gate == GateNo::Eyes { FindingSeverity::Weak } else { FindingSeverity::Fail };
    Finding { gate, code, beat: beat.clone(), node: node.cloned(), span, reason, fix_hint, severity }
}

/// Gate 1 over a harness stage.
pub struct AnalyticGate {
    pub stage: Arc<dyn Stage>,
}

#[async_trait]
impl CriticGate for AnalyticGate {
    fn gate(&self) -> GateNo {
        GateNo::Analytic
    }
    async fn review(&self, input: &CriticInput) -> Result<Vec<Finding>, CriticError> {
        let mut out = Vec::new();
        self.stage.with_scene(input, &mut |s| out = analytic::review(s))?;
        Ok(out)
    }
}

/// Gate 3 over a harness stage.
pub struct TasteGate {
    pub stage: Arc<dyn Stage>,
}

#[async_trait]
impl CriticGate for TasteGate {
    fn gate(&self) -> GateNo {
        GateNo::Taste
    }
    async fn review(&self, input: &CriticInput) -> Result<Vec<Finding>, CriticError> {
        let mut out = Vec::new();
        self.stage.with_scene(input, &mut |s| out = taste::review(s))?;
        Ok(out)
    }
}

/// Gate 2 over a harness stage and the user's eyes provider. Without eyes (or with eyes that
/// fail every call) the gate is skipped: it returns no findings, and the card says so (09 §3).
pub struct EyesGate {
    pub stage: Arc<dyn Stage>,
    pub eyes: Arc<dyn EyesProvider>,
    /// Seeds the 30 % sample, so a review is reproducible.
    pub seed: u64,
}

#[async_trait]
impl CriticGate for EyesGate {
    fn gate(&self) -> GateNo {
        GateNo::Eyes
    }
    async fn review(&self, input: &CriticInput) -> Result<Vec<Finding>, CriticError> {
        let mut reqs = Vec::new();
        let stage = &self.stage;
        self.stage.with_scene(input, &mut |s| {
            reqs = eyes::requests(s, input, self.seed, &|a| stage.reference(input, a));
        })?;
        let mut out = Vec::new();
        for r in reqs {
            let beat = r.beat.clone();
            let start = r.beat_clip.start_s;
            match self.eyes.compare_beats(r).await {
                Ok(a) => out.extend(eyes::verdict(&beat, start, &a)),
                // a failed comparison is not a pass: the beat stays unreviewed (queued)
                Err(_) => continue,
            }
        }
        Ok(out)
    }
}

macro_rules! opaque_debug {
    ($($t:ident $(<$l:lifetime>)?),*) => {$(
        impl std::fmt::Debug for $t $(<$l>)? {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($t)).finish_non_exhaustive()
            }
        }
    )*};
}
opaque_debug!(Scene<'_>, AnalyticGate, TasteGate, EyesGate);
