//! The Toolsmith, `/reverse` (08): what a run is asked, the tools it forges with, what each
//! tool proves, and the sequenced events a multi-hour run streams to the interface. Every
//! forged artifact (a shader, an effect, a curve, a craft resource) comes back with the checks
//! it passed: validation, a 64×64 dry run and a real-pixel render (00 invariant 10).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::craft::{CraftJob, CraftResult, FitCurveSpec, FittedCurve, LutSpec};
use crate::ids::Name;

/// What the user dropped (08 §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ReverseMode {
    /// Finished edits: one template.
    Finished,
    /// Raw + edit pairs or before/after showcases.
    Pairs,
    /// An editing tutorial: native components, curves and gap entries.
    Tutorial,
    /// A creator's breakdown pack.
    Pack,
}

/// One input: a local file (a URL is fetched to disk before the run).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ReverseInput {
    pub path: String,
    /// "ignore the outro CTA".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub note: Option<String>,
}

/// A `/reverse` run request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ReverseRequest {
    pub mode: ReverseMode,
    pub inputs: Vec<ReverseInput>,
    /// The template the run writes (`templates/<target>/`); a new slug when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub target: Option<Name>,
    /// Tool calls the run may make before it must synthesise (a multi-hour run is long, not
    /// unbounded). 0 = the default, 400.
    #[serde(default)]
    pub budget: u32,
}

/// The pipeline stages (08 §2), plus `forge` (the Toolsmith building what the style needs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ReverseStage {
    Detect,
    Decompose,
    Measure,
    Vocabulary,
    Judgment,
    Forge,
    Synthesise,
    Prove,
    Present,
}

/// A burnt-in text event read from a reference (OCR tracks): when, where and how tall.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TypeEvent {
    /// Seconds in the reference.
    pub t: [f64; 2],
    /// Normalised `[x, y, w, h]` where it settled.
    pub rect: [f64; 4],
    /// The entrance, fitted to a curve (none when it cut in).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub entrance: Option<FittedCurve>,
}

/// What stage 3 measured in one reference (08 §5). Measured, never described.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Measured {
    pub input: String,
    pub duration_s: f64,
    /// Shots per minute and the mean shot length (s).
    pub cuts_per_min: f64,
    pub shot_mean_s: f64,
    /// Recurring colours of the picture, most frequent first (`#rrggbb`), and the accent: the
    /// most saturated recurring one.
    pub palette: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub accent: Option<String>,
    /// The grade, fitted against a neutral prior; bakes to a `.cube` with the craft lab.
    pub grade: LutSpec,
    pub type_events: Vec<TypeEvent>,
}

/// One Toolsmith tool call (08, v1 §5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "tool", rename_all = "snake_case", deny_unknown_fields)]
pub enum ToolsmithCall {
    /// Measure a reference video (it must be indexed).
    Measure { input: String },
    /// A WGSL `@plugin:` shader: `fn effect(uv, px) -> vec4<f32>` over the plugin prelude.
    CreateShader {
        name: Name,
        wgsl: String,
        /// Parameters for the proof render.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[specta(optional)]
        params: Vec<f64>,
    },
    /// An effect manifest (a component with an `effect` block, 07) and a scene body to prove it
    /// with on the reference clip.
    CreateEffect { name: Name, kdl: String, sample: String },
    /// Forge an offline, frame-locked web scene and prove its alpha and rendered frames twice.
    CreateWebEffect { name: Name, manifest: String, html: String, sample: String },
    /// Fit a motion curve from samples or a track; saved when no library curve fits.
    CreateCurve { spec: FitCurveSpec },
    /// Any procedural craft job (v1 §2.6).
    Craft { job: CraftJob },
    /// Render a scene body on the reference clip at beat fractions (`b03:0.6`), beside the
    /// reference's own frames at `reference_s` when given: a pair for the eyes.
    RenderCompare {
        scene: String,
        frames: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[specta(optional)]
        reference_s: Vec<f64>,
    },
    /// Write the template: the measured header is cue's; the body (≤ 250 words, every line
    /// backed by evidence) and the archetype list are the model's.
    WriteStyle { body: String, archetypes: Vec<String>, components: Vec<Name> },
    /// File a gap in `missing-capabilities.md` (08 §12).
    FileGap { gap: Gap },
}

impl ToolsmithCall {
    /// The tool's wire name.
    #[must_use]
    pub fn tool(&self) -> &'static str {
        match self {
            ToolsmithCall::Measure { .. } => "measure",
            ToolsmithCall::CreateShader { .. } => "create_shader",
            ToolsmithCall::CreateWebEffect { .. } => "create_web_effect",
            ToolsmithCall::CreateEffect { .. } => "create_effect",
            ToolsmithCall::CreateCurve { .. } => "create_curve",
            ToolsmithCall::Craft { .. } => "craft",
            ToolsmithCall::RenderCompare { .. } => "render_compare",
            ToolsmithCall::WriteStyle { .. } => "write_style",
            ToolsmithCall::FileGap { .. } => "file_gap",
        }
    }
}

/// One check a forged artifact passed or failed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ForgeCheck {
    /// `naga`, `dry-run-64`, `renders`, `changes-the-frame`, `deterministic`, `registry`,
    /// `compiles`, `critic-gate-1`, `curve-fit`.
    pub check: String,
    pub pass: bool,
    pub detail: String,
}

/// What a Toolsmith call returns: the artifact, its proof and the frames to look at.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ToolsmithResult {
    pub tool: String,
    pub ok: bool,
    /// The artifact's reference: `@plugin:<name>`, `<name>` (effect), `curve:<name>`, `@res:…`,
    /// or the written template folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub artifact: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub checks: Vec<ForgeCheck>,
    /// Rendered PNGs (absolute paths) for the eyes or the user.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub frames: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub diagnostics: Vec<Diagnostic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub measured: Option<Box<Measured>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub crafted: Option<CraftResult>,
}

/// One entry of `missing-capabilities.md` (08 §12): a visual problem and the one primitive
/// that would make it effortless. Never a host-app recipe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Gap {
    pub name: Name,
    pub effect: String,
    pub hack: String,
    pub primitive: String,
    pub checked: Vec<String>,
    pub unlocks: Vec<String>,
    /// Where it was seen (`<input>@<time>`).
    pub seen: Vec<String>,
}

/// Where a stage stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ReverseStageState {
    Started,
    Done,
    Skipped,
}

/// What a run reports (08 §9, 10): the interface folds these into the run card.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReverseEvent {
    Started { mode: ReverseMode, inputs: u32, budget: u32 },
    Stage { stage: ReverseStage, state: ReverseStageState },
    Progress { stage: ReverseStage, done: u32, total: u32, note: String },
    Measured { measured: Box<Measured> },
    /// One Toolsmith call and its proof.
    Tool { result: Box<ToolsmithResult> },
    Gap { gap: Gap },
    /// The model's own words between calls (its reasoning stays in the run log).
    Note { text: String },
    Done { template: String },
    Failed { code: Code, message: String },
}

/// One event in a run's append-only journal: sequenced so a reconnecting interface resumes
/// from the last `seq` it saw, and a resumed run skips the stages already done.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ReverseEnvelope {
    pub run: String,
    #[specta(type = specta_typescript::Number)]
    pub seq: u64,
    /// Milliseconds since the run started.
    #[specta(type = specta_typescript::Number)]
    pub t_ms: u64,
    pub event: ReverseEvent,
}

/// `reverse_replay`'s arguments: the run and the last `seq` the card saw (0 for all).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ReverseReplayArgs {
    pub run: String,
    #[serde(default)]
    #[specta(type = specta_typescript::Number)]
    pub since: u64,
}
